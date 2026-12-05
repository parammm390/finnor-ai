import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { withTenantClientTransaction } from "@finnor/db";
import type { PoolClient } from "pg";
import type { CompanyBrainEdge, CompanyBrainNode } from "./company-brain-types";
import type { PeMutationContext, PeWorldRootRef } from "./types";
import { companyBrainProjectionKey, saveCurrentDealCut, type CurrentDealSeed } from "./company-brain-current-cut";

// Bump when the builder, support predicate, or fragment encoding changes incompatibly.
const FORMAT = "deal-document-graph-v1";
const trace = channel("centropy.company-brain.revision");

export interface CompanyBrainGraph {
  nodes: CompanyBrainNode[];
  edges: CompanyBrainEdge[];
}

export interface GraphAuthorizationInputs {
  resources: Array<{ type: string; id: string }>;
  evidenceSourceIds: string[];
}

export interface GraphPart {
  input: string;
  graph: CompanyBrainGraph;
  /** Source record or revision → exact node/edge keys, including absent endpoint dependencies. */
  reverse: Record<string, string[]>;
}

type SourceCut = { snapshot: string; validAt: string; knowledgeAt: string };
interface VerifiedRevision {
  parts: Map<string, GraphPart>;
  authorization: GraphAuthorizationInputs;
}
interface Manifest {
  format: string;
  scope: string;
  cut: SourceCut;
  parts: Array<[string, string]>;
  authorization: GraphAuthorizationInputs;
}
interface StoredFragment { fragment_key: string; fingerprint: string; body: string }

export function graphFingerprint(value: unknown): string {
  return hash(JSON.stringify(value, (_key, field: unknown) => typeof field === "bigint" ? field.toString() : field));
}

function hash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function session(ctx: PeMutationContext) {
  return { userId: ctx.auth.userId, isolation: "repeatable read" as const };
}

export async function observeCompanyBrainSnapshot(ctx: PeMutationContext): Promise<string | null> {
  if (process.env.FINNOR_COMPANY_BRAIN_REVISION_STORE === "off") return null;
  try {
    return await withTenantClientTransaction(ctx.auth.tenantId, { ...session(ctx), readOnly: true }, async client =>
      (await client.query<{ cut: string }>("SELECT pg_current_snapshot()::text AS cut")).rows[0]!.cut);
  } catch {
    trace.publish({ path: "full", reason: "source-snapshot-unavailable" });
    return null;
  }
}

async function readRevision(client: PoolClient, scope: string[], key: string): Promise<{
  revision: VerifiedRevision | null;
  pointer: string | null;
  stored: Map<string, StoredFragment>;
}> {
  const { rows: [head] } = await client.query<{ revision: string; manifest: string }>(
    `SELECT revision,manifest FROM finnor_os.company_brain_graph_heads
     WHERE (tenant_id,subject,projection_key)=($1,$2,$3)`, scope);
  const invalid = { revision: null, pointer: null, stored: new Map<string, StoredFragment>() };
  if (!head || hash(head.manifest) !== head.revision) return invalid;
  const manifest = JSON.parse(head.manifest) as Manifest;
  if (manifest.format !== FORMAT || manifest.scope !== key) return invalid;
  const { rows } = await client.query<StoredFragment>(
    `SELECT fragment_key,fingerprint,body FROM finnor_os.company_brain_graph_fragments
     WHERE (tenant_id,subject,projection_key)=($1,$2,$3)`, scope);
  const expected = new Map(manifest.parts);
  if (rows.length !== expected.size) return invalid;
  const parts = new Map<string, GraphPart>();
  for (const row of rows) {
    if (expected.get(row.fragment_key) !== row.fingerprint || hash(row.body) !== row.fingerprint) return invalid;
    parts.set(row.fragment_key, JSON.parse(row.body) as GraphPart);
  }
  return {
    revision: { parts, authorization: manifest.authorization },
    pointer: head.revision,
    stored: new Map(rows.map(row => [row.fragment_key, row])),
  };
}

/** Source owners use multiple read transactions. Publish only when a fresh
 * repeatable-read snapshot matches the one taken before any owner was read. A
 * commit that changes MVCC visibility, including one delivered late, forces
 * the canonical route. A per-scope lock prevents overlapping publications. */
export async function maintainCompanyBrainRevision(
  ctx: PeMutationContext,
  root: PeWorldRootRef,
  cut: SourceCut,
  build: (previous: VerifiedRevision | null) => {
    path: "seed" | "incremental" | "reused";
    revision: VerifiedRevision;
    graph: CompanyBrainGraph;
    currentDeal?: CurrentDealSeed;
  },
): Promise<{ graph: CompanyBrainGraph; authorization: GraphAuthorizationInputs } | null> {
  const key = companyBrainProjectionKey(ctx, root);
  const scope = [ctx.auth.tenantId, ctx.auth.userId, key];
  try {
    return await withTenantClientTransaction(ctx.auth.tenantId, session(ctx), async client => {
      const { rows: [fence] } = await client.query<{ cut: string; locked: boolean }>(
        "SELECT pg_current_snapshot()::text AS cut,pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked",
        [JSON.stringify(scope)]);
      if (!fence?.locked || fence.cut !== cut.snapshot) {
        trace.publish({ path: "full", reason: fence?.locked ? "source-snapshot-changed" : "publisher-busy" });
        return null;
      }
      const previous = await readRevision(client, scope, key);
      const { path, revision, graph, currentDeal } = build(previous.revision);
      const removed = [...previous.stored.keys()].filter(key => !revision.parts.has(key));
      const changed: StoredFragment[] = [];
      const parts: Manifest["parts"] = [];
      for (const [fragmentKey, part] of revision.parts) {
        const prior = previous.stored.get(fragmentKey);
        const body = previous.revision?.parts.get(fragmentKey) === part ? prior!.body : JSON.stringify(part);
        const fingerprint = body === prior?.body ? prior.fingerprint : hash(body);
        parts.push([fragmentKey, fingerprint]);
        if (fingerprint !== prior?.fingerprint) changed.push({ fragment_key: fragmentKey, fingerprint, body });
      }
      const authorizationChanged = JSON.stringify(revision.authorization) !== JSON.stringify(previous.revision?.authorization);
      let pointer = previous.pointer;
      if (!previous.revision || removed.length || changed.length || authorizationChanged) {
        if (!previous.revision || removed.length) {
          await client.query(
            `DELETE FROM finnor_os.company_brain_graph_fragments
             WHERE (tenant_id,subject,projection_key)=($1,$2,$3) AND ($4 OR fragment_key=ANY($5::text[]))`,
            [...scope, !previous.revision, removed]);
        }
        if (changed.length) {
          await client.query(
            `INSERT INTO finnor_os.company_brain_graph_fragments
               (tenant_id,subject,projection_key,fragment_key,fingerprint,body,dependencies)
             SELECT $1,$2,$3,f.fragment_key,f.fingerprint,f.body,
                    ARRAY(SELECT jsonb_object_keys((f.body::jsonb)->'reverse'))
             FROM jsonb_to_recordset($4::jsonb) f(fragment_key text,fingerprint text,body text)
             ON CONFLICT (tenant_id,subject,projection_key,fragment_key) DO UPDATE
               SET fingerprint=EXCLUDED.fingerprint,body=EXCLUDED.body,dependencies=EXCLUDED.dependencies`,
            [...scope, JSON.stringify(changed)]);
        }
        const manifest = JSON.stringify({
          format: FORMAT, scope: key, cut, parts: parts.sort(([a], [b]) => a.localeCompare(b)), authorization: revision.authorization,
        } satisfies Manifest);
        pointer = hash(manifest);
        await client.query(
          `INSERT INTO finnor_os.company_brain_graph_heads (tenant_id,subject,projection_key,revision,manifest)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id,subject,projection_key) DO UPDATE
           SET revision=EXCLUDED.revision,manifest=EXCLUDED.manifest`, [...scope, pointer, manifest]);
      }
      if (pointer && currentDeal) {
        await client.query("SAVEPOINT current_deal_compile");
        try {
          await saveCurrentDealCut(client, ctx, root, key, pointer, cut.knowledgeAt, currentDeal);
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT current_deal_compile");
          trace.publish({ path: "current-cut-not-compiled", code: (error as { code?: string })?.code });
        }
        await client.query("RELEASE SAVEPOINT current_deal_compile");
      }
      return {
        graph, authorization: revision.authorization,
        measurement: { path, written: changed.length, removed: removed.length, revision: pointer, observedCut: cut },
      };
    }).then(result => {
      if (result) trace.publish(result.measurement);
      return result && { graph: result.graph, authorization: result.authorization };
    });
  } catch (error) {
    trace.publish({ path: "full", reason: "revision-unavailable", code: (error as { code?: string })?.code });
    return null;
  }
}
