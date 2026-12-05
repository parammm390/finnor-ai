import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { getPool } from "@finnor/db";
import { queryWithExecutionDeadline } from "../../db/execution-deadline";
import { compileCanonicalBeliefClock } from "../../epistemic-runtime/src/belief-view";
import type { PoolClient } from "pg";
import type { CompanyBrainProjection } from "./company-brain-types";
import type { CompanyBrainGraph } from "./company-brain-revisions";
import type { PeMutationContext, PeWorldRootRef } from "./types";

const trace = channel("centropy.company-brain.revision");
const MAX_LOCAL_CUTS = 32;
type CompiledCut = { hash: string; body: CurrentDealBody; beliefClock: ReturnType<typeof compileCanonicalBeliefClock> };
const localCuts = new Map<string, CompiledCut>();

export type CompanyBrainHeader = Omit<CompanyBrainProjection, "nodes" | "edges" | "bounds">;
interface CurrentDealBody {
  header: CompanyBrainHeader;
  graph: CompanyBrainGraph;
  documents: Record<string, unknown>[];
}

export interface CurrentDealSeed {
  body: CurrentDealBody;
  documentIds: string[];
  workIds: string[];
  rightsRevision: number;
  // The cut is only reusable when the canonical claim commit times are known.
  claimRevisionIds: string[];
}
interface DocumentHead {
  id: string;
  currentVersionId: string;
  currentVersionNumber: number;
  currentContentHash: string;
  currentVersionCreatedAt: string;
}

export interface CurrentDealCutRow {
  body: string | null;
  body_hash: string;
  observed_at: Date;
  heads: DocumentHead[];
  changed: boolean;
  revision: string;
}
export interface CurrentDealRead {
  body: CurrentDealBody;
  beliefClock: CompiledCut["beliefClock"];
  heads: DocumentHead[];
  asOf: string;
}

export function companyBrainProjectionKey(ctx: PeMutationContext, root: PeWorldRootRef): string {
  return sha(JSON.stringify([root.entityType, root.entityId, ctx.auth.employeeId ?? null]));
}

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function format() {
  const build = process.env.FINNOR_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.RELEASE_SHA ?? "development";
  return `company-brain-current-deal-v1:${build}`;
}

export function currentDealCutsEnabled(): boolean {
  return process.env.FINNOR_COMPANY_BRAIN_REVISION_STORE !== "off" && process.env.FINNOR_COMPANY_BRAIN_CURRENT_CUT !== "off";
}

export function canUseCurrentDealCut(ctx: PeMutationContext): boolean {
  return currentDealCutsEnabled() && ctx.auth.role === "owner" && ctx.auth.employeeId === ctx.auth.userId;
}

export async function saveCurrentDealCut(
  client: PoolClient, ctx: PeMutationContext, root: PeWorldRootRef, key: string,
  baseRevision: string, cutAt: string, seed: CurrentDealSeed,
): Promise<void> {
  if (!canUseCurrentDealCut(ctx)) return;
  const body = JSON.stringify(seed.body);
  // A missing commit timestamp makes the canonical renderer use its request
  // clock inside the claim itself. Such a claim cannot be reused as stable.
  await client.query(
    `INSERT INTO finnor_os.company_brain_deal_cuts (
       tenant_id,subject,projection_key,deal_id,format,base_revision,source_stamp,rights_revision,
       recognized_at,recheck_at,document_ids,work_ids,body,expected_body_hash)
     SELECT $1::uuid,$2::text,$3,$4::uuid,$5,$6,finnor_os.company_brain_source_stamp($1),$7,
       $8::timestamptz,finnor_os.company_brain_next_boundary($1,$2::text::uuid,$8),$9::uuid[],$10::uuid[],$11,$12
     WHERE current_setting('track_commit_timestamp')='on'
       AND current_setting('server_encoding')='UTF8'
       AND finnor_os.company_brain_seal_deal_rights($1,$2::text::uuid,$4,$8,$10)
       AND NOT EXISTS (
       SELECT 1 FROM finnor_os.canonical_entity_versions v
       WHERE v.tenant_id=$1
         AND 'canonical:'||v.entity_type||':'||v.entity_id::text||':'||v.entity_version=ANY($13::text[])
         AND pg_xact_commit_timestamp(v.xmin) IS NULL)
     ON CONFLICT (tenant_id,subject,projection_key) DO UPDATE SET
       format=EXCLUDED.format,base_revision=EXCLUDED.base_revision,source_stamp=EXCLUDED.source_stamp,
       rights_revision=EXCLUDED.rights_revision,recognized_at=EXCLUDED.recognized_at,recheck_at=EXCLUDED.recheck_at,
       document_ids=EXCLUDED.document_ids,work_ids=EXCLUDED.work_ids,body=EXCLUDED.body,
       expected_body_hash=EXCLUDED.expected_body_hash,document_cut=NULL,current_revision=NULL`,
    [ctx.auth.tenantId, ctx.auth.userId, key, root.entityId, format(), baseRevision, seed.rightsRevision, cutAt,
      seed.documentIds, seed.workIds, body, sha(body), seed.claimRevisionIds]);
}

function acceptCut(key: string, cut: CurrentDealCutRow): CurrentDealRead | null {
  let cached = localCuts.get(key);
  if (cached?.hash !== cut.body_hash) {
    if (!cut.body || sha(cut.body) !== cut.body_hash) return null;
    const body = JSON.parse(cut.body) as CurrentDealBody;
    cached = { hash: cut.body_hash, body, beliefClock: body.header.beliefView ? compileCanonicalBeliefClock(body.header.beliefView) : null };
    if (cut.body.length < 262_144) {
      if (localCuts.size >= MAX_LOCAL_CUTS) localCuts.delete(localCuts.keys().next().value!);
      localCuts.set(key, cached);
    }
  }
  trace.publish({
    path: cut.changed ? "current-cut-advanced" : "current-cut-reused",
    revision: cut.revision, observedAt: cut.observed_at.toISOString(),
  });
  return { body: cached.body, beliefClock: cached.beliefClock, heads: cut.heads, asOf: cut.observed_at.toISOString() };
}

export function prepareSignedCurrentDealCut(verifiedEmail: string, dealId: string) {
  const key = sha(JSON.stringify([verifiedEmail.toLowerCase(), dealId.toLowerCase()]));
  return { format: format(), knownBody: localCuts.get(key)?.hash ?? null,
    accept: (cut: CurrentDealCutRow) => acceptCut(key, cut) };
}

export async function readCurrentDealCut(ctx: PeMutationContext, root: PeWorldRootRef): Promise<CurrentDealRead | null> {
  if (!canUseCurrentDealCut(ctx)) return null;
  const key = companyBrainProjectionKey(ctx, root);
  const localKey = `${ctx.auth.tenantId}:${ctx.auth.userId}:${key}`;
  const cached = localCuts.get(localKey);
  try {
    const { rows: [cut] } = await queryWithExecutionDeadline<CurrentDealCutRow>(
      getPool(), "SELECT * FROM finnor_os.read_company_brain_deal_cut($1,$2,$3,$4,$5,$6)",
      [ctx.auth.tenantId, ctx.auth.userId, root.entityId, key, format(), cached?.hash ?? null]);
    return cut ? acceptCut(localKey, cut) : null;
  } catch (error) {
    trace.publish({ path: "current-cut-unavailable", code: (error as { code?: string })?.code });
    return null;
  }
}
