import { jobRows } from "./job-economics";
import { correctionRegister, discoverRepair } from "./venture-repair";
import { createHash, randomInt } from "node:crypto";
import { canExerciseAuthorityTx } from "../../authority/src/index";
import { shopNotes } from "./strategy-shop-notes";
import { serviceNotes } from "./strategy-service-notes";
import { readStatements, type StatementBook } from "./strategy-meter";
import { volumeChange } from "./strategy-credit";
import { unrelatedTable, type OperatingSource } from "./strategy-operations";
import type { PoolClient } from "pg";
import { z } from "zod";
import { connectedEvidenceAvailable } from "../../security/src/connections";
import { authorizeBeliefCandidateCut } from "../../private-equity/src/belief-authorization";
import { PeDomainError } from "../../private-equity/src/types";
import { canExerciseAuthorityBatchTx, lockCurrentAuthorityTx } from "../../authority/src/index";
import type { TenantContext } from "../../shared-types/src/index";
import { Instant, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { PE_WORLD_ROOT_TYPES } from "../../shared-types/src/private-equity";
import type { InspectionCost } from "./mandate-perimeter";
import type { EvidenceCut, Origin, Journey } from "../../shared-types/src/mission-evidence";
import type { MandateRevision, ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import { sha256 } from "../../planning/src/canonical";
import { largestExposureLoss } from "./mission-allocation";
import { decimal, fixed } from "./mandate-intake";
import type { SplitContext } from "./mandate-split";
import { compareJourneys, type ActivitySource, type IntakeGuard } from "./mandate-journeys";

const flags = {
  price: /\b(invoice|billing|discount|refund|pricing|invoiced)\b/i,
  cost: /\b(procurement|suppl(?:ier|y)|rebate|purchasing|freight)\b/i,
  capacity: /\b(capacity|vacancy|idle|downtime|utilization)\b/i,
  renewal: /\b(retention|churn|renewal|cancellation)\b/i,
};
const dates = z.object({ validFrom: Instant.optional(), validTo: Instant.optional(), validUntil: Instant.optional(),
  expiresAt: Instant.optional(), occurredAt: Instant.optional() });
const parents = z.array(z.string().uuid()).max(16);
const links = z.array(z.object({ type: z.string(), id: z.string().optional() }));
const prefix = "evidence_source_version:";
type Candidate = {
  source_id: string; source_type: string; version_id: string; content_hash: string;
  original_sheet: boolean; version_number: number; committed_at: Date | null; as_of: Date; known_at: Date; checked_at: Date;
  entity_refs: unknown; time_refs: unknown; snapshot: Record<string, unknown>; metadata: Record<string, unknown>;
};
type Recall = { statements?: StatementBook; books?: import("./job-investigation").JobSource[]; research: ResearchSignal[]; fieldEvidence?: EvidenceCut };
const empty = (): Recall => ({ research: [] });

function windowFor(row: Candidate) {
  if (!Array.isArray(row.time_refs) || !row.snapshot || !row.metadata) return;
  const refs = z.array(dates).max(66).safeParse([...row.time_refs, row.snapshot, row.metadata]);
  if (!refs.success) return;
  let start = -Infinity, end = Infinity;
  for (const ref of refs.data) {
    if (ref.occurredAt) start = Math.max(start, Date.parse(ref.occurredAt));
    if (ref.validFrom) start = Math.max(start, Date.parse(ref.validFrom));
    if (ref.validUntil) end = Math.min(end, Date.parse(ref.validUntil));
    if (ref.validTo) end = Math.min(end, Date.parse(ref.validTo));
    if (ref.expiresAt) end = Math.min(end, Date.parse(ref.expiresAt));
  }
  return { start, end };
}

function original(row: Candidate, workId: string, until: number): Origin | undefined {
  const from = parents.safeParse(row.snapshot.derivedFrom ?? []);
  if (!from.success || (row.snapshot.workId !== undefined && row.snapshot.workId !== workId) ||
      !Number.isFinite(+row.as_of) || !Number.isFinite(+row.known_at)) return;
  return { sourceId: row.source_id, versionId: row.version_id, contentHash: row.content_hash,
    asOf: row.as_of.toISOString(), knownAt: row.known_at.toISOString(),
    expiresAt: Number.isFinite(until) ? new Date(until).toISOString() : null, derivedFrom: from.data };
}

// A permission to inspect a single source is narrower than permission to
// scan the tenant-wide PE candidate set. Never turn a scoped denial into a
// failing paid query, or weaken the existing world reader to get around it.
export async function worldScanAllowed(client: PoolClient, ctx: TenantContext, m: AcceptedMandate) {
  if (!m.root) return false;
  try {
    await authorizeBeliefCandidateCut({ auth: ctx }, client);
  } catch (error) {
    if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND") return false;
    throw error;
  }
  return connectedEvidenceAvailable({ tenantId: ctx.tenantId, actorId: ctx.userId, root: m.root, sourceIds: [] }, client);
}

// Keep only the newest business snapshot observable at the decision. A late
// older posting cannot displace it. An expired or moved winner cannot bring a
// superseded version back. Fetch bodies only after the scoped authority check.
async function candidates(client: PoolClient, ctx: TenantContext, m: AcceptedMandate, sealed: string[]) {
  const root = JSON.stringify([{ type: m.root!.entityType, id: m.root!.entityId }]);
  const { rows: ids } = await client.query<{ source_id: string }>(`
    SELECT DISTINCT c.source_id FROM finnor_os.evidence_chunks c
    JOIN finnor_os.evidence_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id
    WHERE c.tenant_id=$1 AND c.scope='tenant' AND s.scope='tenant' AND s.source_type <> 'primary_record'
      AND NOT (c.source_id=ANY($3::uuid[]))
      AND c.entity_refs @> $2::jsonb ORDER BY c.source_id LIMIT 4097`, [ctx.tenantId, root, sealed]);
  if (!ids.length) return [];
  if (ids.length > 4096) return null;
  await lockCurrentAuthorityTx(ctx, client);
  const permits = await canExerciseAuthorityBatchTx(ctx, ids.map(r => ({
    operation: "query", capability: "query:evidence_source", workId: m.workId, risk: "low",
    resource: { type: "evidence_source", id: r.source_id },
  })), client);
  const scoped = ids.flatMap((r,i) => permits[i] ? [r.source_id] : []);
  const connected = (sourceIds: string[], versionIds?: string[]) => connectedEvidenceAvailable({
    tenantId: ctx.tenantId, actorId: ctx.userId, root: m.root!, sourceIds, versionIds,
  }, client);
  if (!scoped.length || !await connected([])) return [];
  // Most cuts pass in one batch. Subdivide only when a connected source
  // lost access and other sources within this root are still available.
  async function readableSources(batch: string[]): Promise<string[]> {
    if (await connected(batch)) return batch;
    if (batch.length === 1) return [];
    const split = Math.floor(batch.length / 2);
    return [...await readableSources(batch.slice(0,split)), ...await readableSources(batch.slice(split))];
  }
  const allowed = await readableSources(scoped);
  if (!allowed.length) return [];
  const { rows } = await client.query<Candidate>(`
    WITH latest AS (
      SELECT DISTINCT ON (source_id) source_id, id, as_of, greatest(retrieved_at,created_at) AS known_at
      FROM finnor_os.evidence_source_versions
      WHERE tenant_id=$1 AND scope='tenant' AND source_id=ANY($2::uuid[])
        AND as_of<=statement_timestamp() AND retrieved_at<=statement_timestamp() AND created_at<=statement_timestamp()
      ORDER BY source_id,as_of DESC,version_number DESC
    ), scoped AS (
      SELECT l.*, c.entity_refs,c.time_refs
      FROM latest l JOIN finnor_os.evidence_chunks c ON c.tenant_id=$1 AND c.scope='tenant'
        AND c.source_id=l.source_id AND c.version_id=l.id AND c.ordinal=1
      WHERE c.entity_refs @> $3::jsonb
        AND NOT EXISTS (SELECT 1 FROM finnor_os.evidence_chunks x WHERE x.tenant_id=$1 AND x.version_id=c.version_id
          AND (x.entity_refs IS DISTINCT FROM c.entity_refs OR x.time_refs IS DISTINCT FROM c.time_refs))
      ORDER BY l.as_of DESC,l.source_id LIMIT 129
    )
    SELECT c.source_id,c.id AS version_id,c.as_of,c.known_at,statement_timestamp() AS checked_at,v.version_number,
      CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(v.xmin) END AS committed_at,
      c.entity_refs,c.time_refs,v.content_hash,s.source_type,
      v.version_number=1 AND NOT EXISTS(SELECT FROM finnor_os.evidence_source_versions nv
        WHERE nv.tenant_id=v.tenant_id AND nv.source_id=v.source_id AND nv.version_number>v.version_number)
        AND s.created_at<=statement_timestamp() AND s.updated_at<=statement_timestamp()
        AND coalesce(v.snapshot->'derivedFrom','[]'::jsonb)='[]'::jsonb
        AND coalesce(s.metadata->'derivedFrom','[]'::jsonb)='[]'::jsonb
        AND NOT EXISTS (SELECT FROM finnor_os.evidence_chunks x WHERE x.tenant_id=v.tenant_id
          AND x.version_id=v.id AND (x.created_at>statement_timestamp() OR x.scope IS DISTINCT FROM 'tenant'
            OR x.source_id IS DISTINCT FROM v.source_id)) AS original_sheet,
      jsonb_strip_nulls(jsonb_build_object('validFrom',v.snapshot->'validFrom','validTo',v.snapshot->'validTo',
        'expiresAt',v.snapshot->'expiresAt','occurredAt',v.snapshot->'occurredAt','derivedFrom',v.snapshot->'derivedFrom',
        'workId',v.snapshot->'workId','validUntil',v.snapshot->'validUntil')) AS snapshot,
      jsonb_strip_nulls(jsonb_build_object('validFrom',s.metadata->'validFrom','validTo',s.metadata->'validTo',
        'expiresAt',s.metadata->'expiresAt','validUntil',s.metadata->'validUntil','occurredAt',s.metadata->'occurredAt')) AS metadata
    FROM scoped c JOIN finnor_os.evidence_source_versions v ON v.tenant_id=$1 AND v.source_id=c.source_id AND v.id=c.id
    JOIN finnor_os.evidence_sources s ON s.tenant_id=$1 AND s.scope='tenant' AND s.id=c.source_id
    ORDER BY c.as_of DESC,c.source_id`, [ctx.tenantId, allowed, root]);
  if (rows.length > 128) return null;
  if (!await connected(rows.map(r => r.source_id), rows.map(r => r.version_id))) return [];
  return rows;
}

function company(row: Candidate, m: AcceptedMandate) {
  const refs = links.safeParse(row.entity_refs);
  if (!refs.success || refs.data.some(x => x.type !== "external_organization" &&
      PE_WORLD_ROOT_TYPES.some(t => t === x.type) && (x.type !== m.root?.entityType || x.id !== m.root?.entityId))) return false;
  const ids = new Set(refs.data.filter(x => x.type === "external_organization").map(x => x.id));
  if (ids.size !== 1) return;
  const id = [...ids][0];
  if (!id || !z.string().uuid().safeParse(id) || (m.basis && id !== m.basis.companyId)) return;
  return id;
}

function truncated(): Recall {
  return { research: [], fieldEvidence: { origins: [], journeys: [], limited: true, recheckAt: null } };
}

export async function recallMissionEvidenceTx(client: PoolClient, ctx: TenantContext, m: AcceptedMandate,
  head: MandateRevision, profile: MissionRecords | null, recordSplit = false, operatingSources?: OperatingSource[], sealed: string[] = [],
  inspect?: (journey: Journey) => InspectionCost | undefined): Promise<Recall> {
  if (!m.root || ctx.tenantId !== m.tenantId) return empty();
  // Exclude reserved experiments before limits and availability checks.
  const rows = await candidates(client, ctx, m, sealed);
  if (!rows) return truncated();
  const origins = new Map<string, Origin>();
  const companies = new Map<string, string>();
  const future = new Map<string,number>();
  let next = Infinity;
  for (const row of rows) {
    const window = windowFor(row);
    if (!window || window.end <= +row.checked_at || window.start >= window.end) continue;
    const ref = original(row, m.workId, window.end);
    if (!ref) continue;
    const id = company(row, m);
    if (id === false) continue;
    if (id) companies.set(ref.versionId, id);
    else if (Array.isArray(row.entity_refs) && row.entity_refs.some(x => x?.type === "external_organization")) continue;
    if (window.start > +row.checked_at) future.set(ref.versionId, window.start);
    else origins.set(ref.versionId, ref);
  }
  const ids = [...new Set(companies.values())];
  if (ids.length) {
    const known = new Set((await client.query<{ id: string }>(
      "SELECT id FROM finnor_os.external_organizations WHERE tenant_id=$1 AND active AND id=ANY($2::uuid[])", [ctx.tenantId,ids])).rows.map(r => r.id));
    const grants = await canExerciseAuthorityBatchTx(ctx, ids.map(id => ({
      operation: "query", capability: "query:company_context", workId: m.workId, risk: "low",
      resource: { type: "external_organization", id },
    })), client);
    for (const [version, id] of companies) if (!known.has(id) || !grants[ids.indexOf(id)]) {
      origins.delete(version);
      future.delete(version);
    }
  }
  for (const at of future.values()) next = Math.min(next, at);

  // A declared copy contributes no independent vote. Require all ancestors
  // to remain current, in scope and readable, including on a quiet expiry.
  const usable = new Set<string>();
  for (let i = 0; i < origins.size; i++) {
    const before = usable.size;
    for (const ref of origins.values()) if (ref.derivedFrom.every(p => usable.has(p))) usable.add(ref.versionId);
    if (usable.size === before) break;
  }
  // Neither temporal exclusion nor a company denial may fetch the text.
  // A partial scan must not select a route by dropping contrary observations.
  const bodies = new Map<string,string>();
  if (usable.size) {
    const { rows: texts } = await client.query<{ id: string; body: string | null }>(`
      SELECT id, CASE WHEN octet_length(content)<=262144 AND sum(octet_length(content)) OVER ()<=4194304
        THEN content END AS body
      FROM finnor_os.evidence_source_versions
      WHERE tenant_id=$1 AND scope='tenant' AND id=ANY($2::uuid[])`, [ctx.tenantId, [...usable]]);
    for (const { id, body } of texts) {
      if (!body || createHash("sha256").update(body).digest("hex") !== origins.get(id)?.contentHash) return truncated();
      bodies.set(id, body);
    }
    if (bodies.size !== usable.size) return truncated();
  }
  const books: NonNullable<Recall["books"]> = [];
  const research: ResearchSignal[] = [], activity: ActivitySource[] = [];
  const used = new Set<string>(), covered = new Set<string>();
  for (const row of rows) {
    if (!usable.has(row.version_id)) continue;
    const origin = origins.get(row.version_id)!;
    const companyId = companies.get(origin.versionId);
    const body = bodies.get(row.version_id)!;
    const header=body.split("\n",1)[0]!;
    const tabular=header.length<=960 && /\bjobId\b/.test(header) && header.includes("input.") &&
      !/^[\[{]/.test(header.trimStart());
    if (row.source_type === "tenant_observation" && (tabular || /^[\[{]/.test(body.trimStart()))) {
      if (companyId && companyId===m.basis?.companyId && ctx.role==="owner" && ctx.employeeId===ctx.userId &&
          (tabular || body.includes('"jobId"') && body.includes('"inputs"'))) {
        // Reuse the exact owner-, company-, time- and hash-checked body.
        // Include malformed, corrected and derived sheets in the change
        // digest. They must withdraw an old decision, never add a vote.
        const parsed=jobRows(body);
        const first=Array.isArray(parsed) ? parsed[0] : null;
        const expires=origin.expiresAt ? Date.parse(origin.expiresAt) : Date.parse(m.grant.controllerDeadline);
        const until=Math.min(expires,Date.parse(m.grant.controllerDeadline),
          m.period ? Date.parse(m.period.endAt) : Infinity);
        const cutoff=until-(Number.isSafeInteger(first?.leadTimeMs) ? first.leadTimeMs : 0);
        if (cutoff>+row.checked_at) next=Math.min(next,cutoff);
        used.add(origin.versionId);
        books.push({ id:origin.sourceId,version:origin.versionId,digest:origin.contentHash,content:body,
          process:typeof first?.process==="string" ? first.process : "", expires,
          original:row.original_sheet && !origin.derivedFrom.length && row.entity_refs instanceof Array &&
            row.entity_refs.length===2 && Array.isArray(row.time_refs) &&
            row.time_refs.every(v=>v && typeof v==="object" && (!("derivedFrom" in v) || Array.isArray(v.derivedFrom) && v.derivedFrom.length===0)),
          known:+row.known_at,asOf:+row.as_of,committed:row.committed_at?.getTime() ?? NaN });
      }
      if (!tabular && companyId && !origin.derivedFrom.length) activity.push({ companyId, origin, content: body,
        versionNumber: row.version_number, committedAt: row.committed_at?.toISOString() });
      continue;
    }
    if (origin.derivedFrom.length) continue;
    const topics = Object.entries(flags).flatMap(([topic, pattern]) => pattern.test(body) ? [topic] : []);
    if (topics.some(t => !covered.has(t))) {
      topics.forEach(t => covered.add(t));
      used.add(origin.versionId);
      research.push({ sourceId: origin.sourceId, versionId: origin.versionId, contentHash: origin.contentHash, topics });
    }
  }
  if (books.length) {
    // A separately filed settlement can reverse the apparent margin.
    // Keep the entire authorized companion cut, even if its vocabulary
    // missed every topic. Unresolved documents cannot silently cost zero.
    const included=new Set(books.map(b=>b.version));
    for (const row of rows) {
      if (!usable.has(row.version_id) || included.has(row.version_id)) continue;
      const origin=origins.get(row.version_id)!;
      used.add(origin.versionId);
      books.push({id:origin.sourceId,version:origin.versionId,digest:origin.contentHash,process:"",
        content:bodies.get(row.version_id)!,expires:Date.parse(origin.expiresAt ?? m.grant.controllerDeadline),
        original:row.original_sheet && companies.get(row.version_id)===m.basis?.companyId &&
          !origin.derivedFrom.length && Array.isArray(row.entity_refs) && row.entity_refs.length===2 &&
          Array.isArray(row.time_refs) && row.time_refs.every(v=>v && typeof v==="object" && !("derivedFrom" in v)),
        known:+row.known_at,asOf:+row.as_of,committed:row.committed_at?.getTime() ?? NaN});
    }
  }
  // Keep pricing on the very same authorized, dated evidence cut as the
  // service comparison. Never export a partially examined operating book.
  const book: OperatingSource[] = [];
  const statements: StatementBook[] = [];
  if (operatingSources) {
    const pricing = await recallPricingTx(client, ctx, m, book, bodies,
      rows.filter(r => usable.has(r.version_id) && !origins.get(r.version_id)!.derivedFrom.length), statements);
    for (const signal of pricing) {
      if (!signal.repair && !signal.volume && !book.length && !statements.length) continue;
      used.add(signal.versionId);
      const prior = research.find(s => s.versionId === signal.versionId);
      if (!prior) research.push(signal);
      else if (signal.meterReading) prior.meterReading = signal.meterReading;
      else if (signal.volume) prior.volume = signal.volume;
      else if (signal.repair) {
        // A supplier column heading is not evidence of a purchasing opportunity.
        prior.topics = [];
        prior.repair = signal.repair;
      }
    }
  }
  const previous = head.ownerId === ctx.userId ? head.fieldEvidence?.journeys ?? [] : [];
  const locks: SplitContext["locks"] = new Map();
  const intake = new Map<string, IntakeGuard>();
  if (activity.length) {
    // An empty or narrower inspection cannot erase an existing coverage
    // duty. Read this Work’s source identities, roster digests and lane counts.
    // Do not load old evidence bodies, customer keys, amounts or choices.
    const companiesInView = [...new Set(activity.map(a => a.companyId))];
    const required = await client.query<{ company: string; process: string; route: string; minimum: number; sources: string[];
      roster: string | null; checkpoint: boolean | null; assignment: boolean | null; service: boolean | null; admissions: IntakeGuard["admissions"] | null }>(`
      SELECT j->>'companyId' AS company, j->>'process' AS process, lane->>'route' AS route,
        bool_or(jsonb_array_length(j#>'{perimeter,frames}')>0) AS checkpoint,
        bool_or(jsonb_array_length(j#>'{perimeter,anchors}')>0) AS assignment,
        bool_or(j#>>'{perimeter,service}'='true') AS service,
        (array_agg(j#>>'{perimeter,roster}' ORDER BY r.revision DESC)
          FILTER (WHERE j#>>'{perimeter,roster}' IS NOT NULL))[1] AS roster,
        max((lane->>'arrivals')::int) AS minimum, array_agg(DISTINCT o->>'sourceId') AS sources,
        (array_agg(j->'admissions' ORDER BY r.revision DESC) FILTER (WHERE j->'admissions' IS NOT NULL))[1] AS admissions
      FROM finnor_os.work_mandate_revisions r
      CROSS JOIN LATERAL jsonb_array_elements(r.body#>'{fieldEvidence,journeys}') j
      CROSS JOIN LATERAL jsonb_array_elements(j->'routes') lane
      CROSS JOIN LATERAL jsonb_array_elements(r.body#>'{fieldEvidence,origins}') o
      WHERE r.tenant_id=$1 AND r.work_id=$2 AND j->>'companyId'=ANY($3::text[])
        AND (j->'registers') ? (o->>'versionId') AND lane->>'arrivals' IS NOT NULL
      GROUP BY 1,2,3`, [ctx.tenantId, m.workId, companiesInView]);
    for (const r of required.rows) {
      const key = r.company + "/" + r.process;
      const prior: IntakeGuard = intake.get(key) ?? { sources: [], minimum: new Map<string, number>() };
      if (r.roster) prior.roster = r.roster;
      if (r.checkpoint) prior.checkpoint = true;
      if (r.assignment) prior.assignment = true;
      if (r.service) prior.service = true;
      if (r.admissions) prior.admissions = r.admissions;
      prior.sources = [...new Set([...prior.sources, ...r.sources])];
      prior.minimum.set(r.route, r.minimum);
      intake.set(key, prior);
    }
    // Keep the one-shot assignment fence across the same interruptions.
    const prior = await client.query<{ company: string; process: string; revision: number; committed_at: Date | null;
      dispatch: string | null; result: string | null }>(`
      WITH recorded AS (
        SELECT j->>'companyId' AS company, j->>'process' AS process, r.revision,
          CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(r.xmin) END AS committed_at,
          j#>>'{split,dispatches,0}' AS dispatch, j#>>'{split,returns,0}' AS result
        FROM finnor_os.work_mandate_revisions r
        CROSS JOIN LATERAL jsonb_array_elements(r.body#>'{fieldEvidence,journeys}') j
        WHERE r.tenant_id=$1 AND r.work_id=$2 AND j->>'companyId'=ANY($3::text[])
          AND j#>'{split,plan}' IS NOT NULL
      ) SELECT company, process, min(revision) AS revision,
        (array_agg(committed_at ORDER BY revision))[1] AS committed_at,
        (array_agg(dispatch ORDER BY revision) FILTER (WHERE dispatch IS NOT NULL))[1] AS dispatch,
        (array_agg(result ORDER BY revision) FILTER (WHERE result IS NOT NULL))[1] AS result
      FROM recorded GROUP BY company, process`, [ctx.tenantId, m.workId, companiesInView]);
    for (const r of prior.rows) locks.set(r.company+"/"+r.process, { revision: Number(r.revision),
      committedAt: r.committed_at?.toISOString() ?? null, dispatch: r.dispatch, result: r.result });
  }
  const until = [m.grant.controllerDeadline, m.period?.endAt, ...(m.basis?.commitments?.map(c => c.dueAt) ?? [])]
    .filter((d): d is string => !!d).reduce((a,b) => Date.parse(a) < Date.parse(b) ? a : b);
  const comparison = compareJourneys(activity, m.reportingCurrency, previous, head.revision, {
    workId: m.workId, now: rows[0]?.checked_at.toISOString() ?? head.observedAt, until, locks, intake, inspect,
    draw: recordSplit ? () => randomInt(2) === 1 : undefined,
  });
  if (comparison.limited || research.length > 8) return truncated();
  for (const j of comparison.journeys) {
    if (j.perimeter) for (const version of [...j.perimeter.frames,...j.perimeter.witnesses,...j.perimeter.anchors ?? []]) used.add(version);
    if (j.split?.plan) next = Math.min(next, Date.parse(j.split.plan.until), Date.parse(until));
    for (const id of [...j.tickets, ...j.registers, ...j.outcomes, ...j.controls ?? [], ...j.disputed ?? [],
      ...j.split?.queues ?? [], ...j.split?.dispatches ?? [], ...j.split?.returns ?? []]) used.add(id);
  }
  const citations = profile?.opportunities?.map(p => p.evidence) ?? [];
  if (profile?.capacity) citations.push(profile.capacity.source);
  for (const citation of citations) {
    const id = citation.slice(prefix.length);
    if (citation.startsWith(prefix) && usable.has(id)) used.add(id);
  }
  for (const id of used) for (const parent of origins.get(id)!.derivedFrom) used.add(parent);
  if (used.size > 64) return truncated();
  if (!used.size && !Number.isFinite(next)) return { research };
  operatingSources?.push(...book);
  const sources = [...used].sort().map(id => origins.get(id)!);
  for (const ref of sources) if (ref.expiresAt) next = Math.min(next, Date.parse(ref.expiresAt));
  return { research, books, statements: statements[0], fieldEvidence: { ...comparison, origins: sources,
    recheckAt: Number.isFinite(next) ? new Date(next).toISOString() : null } };
}

// A version citation binds the decision to the actual input, even when the
// version has no lexical hit. Free text never establishes a version binding.
export function currentRecords(profile: MissionRecords | null, cut?: EvidenceCut) {
  if (!profile) return null;
  const valid = new Set(cut?.origins.map(o => prefix + o.versionId));
  const current = (source: string) => !source.startsWith(prefix) || valid.has(source);
  return { ...profile, opportunities: profile.opportunities?.filter(p => current(p.evidence)),
    capacity: profile.capacity && current(profile.capacity.source) ? profile.capacity : undefined };
}

// Work-scoped, lexical recall. Keep untrusted document text out of decision
// instructions. No external embedding, cross-employee thread or model call.
async function recallPricingTx(client: PoolClient, ctx: TenantContext, m: AcceptedMandate,
  exports: OperatingSource[], bodies: ReadonlyMap<string, string>, rows: Candidate[], statements: StatementBook[]): Promise<ResearchSignal[]> {
  if (!m.root) return [];
  // A partial register might omit the withdrawal of a right or a cost.
  // Preserve lexical recall but withhold the comparison on a truncated cut.
  const signals: ResearchSignal[] = [];
  // Pricing needs the entire book. A self-contained correction register
  // can still be examined when unrelated observations fill the book.
  // Recognize it only in previously authorized and hash-checked bodies.
  const complete = rows.length <= 8;
  if (!complete) {
    rows = rows.filter(row => correctionRegister(bodies.get(row.version_id)!, m.basis?.companyId));
    if (rows.length > 8) return [];
  }
  const canPrice = complete && m.basis && ctx.role === "owner" && ctx.employeeId === ctx.userId;
  // Share authorization reads only inside this locked inspection. Never combine
  // evidence versions or learn from a source tagged to another business.
  const checked = new Map<string, boolean>();
  const visible = async (id: string) => {
    if (!checked.has(id)) {
      if (checked.size >= 32) return false;
      checked.set(id, await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:company_context",
        resource: { type: "external_organization", id }, risk: "low", workId: m.workId }, client));
    }
    return checked.get(id)!;
  };
  const counts: ResearchSignal[] = [];
  const meters: ResearchSignal[] = [];
  const contracts: (ResearchSignal & { content: string })[] = [];
  // Authorize each exact source in the same locked transaction. Plan the
  // bounded read once. Zip the three identifiers, never take their product.
  // The caller excludes expired, denied, sealed and derived versions.
  if (!rows.length) return [];
  await lockCurrentAuthorityTx(ctx, client);
  const permitted = await canExerciseAuthorityBatchTx(ctx, rows.map(row => ({
    operation: "query", capability: "query:evidence_source",
    resource: { type: "evidence_source", id: row.source_id }, risk: "low", workId: m.workId,
  })), client);
  const allowed = rows.filter((_,i) => permitted[i]);
  if (!allowed.length) return [];
  const { rows: versions } = await client.query<{ version_id: string; source_id: string; excerpt: string;
    single_root: boolean; original: boolean; register: unknown; count_source: boolean; refused: boolean; billed_source: string[] | null; }>(`
      SELECT v.id AS version_id, v.source_id, left(v.content,8192) AS excerpt, scope.single_root,
        ($5 AND s.source_type='tenant_observation' AND s.scope='tenant' AND v.scope='tenant'
          AND s.metadata = '{}'::jsonb AND v.snapshot='{}'::jsonb AND v.retrieved_at<=statement_timestamp()
          AND v.created_at<=statement_timestamp() AND scope.single_root AND scope.undated) AS original,
        CASE WHEN $5 AND s.source_type='tenant_observation' THEN EXISTS (
          SELECT 1 FROM finnor_os.pe_metric_observations o
          JOIN finnor_os.pe_metric_series series ON series.tenant_id=o.tenant_id AND series.id=o.metric_series_id
          WHERE o.tenant_id=v.tenant_id AND o.evidence_source_id=v.source_id AND o.evidence_version_id=v.id
            AND series.subject_type='external_organization' AND series.subject_id::text=$6 AND series.active
            AND series.unit='available_units' AND series.frequency='instant' AND o.superseded_at IS NULL
            AND o.period_start=o.period_end AND o.period_end<=statement_timestamp()
          ) ELSE false END AS count_source,
        -- A later edition can omit a refusal without withdrawing it.
        -- Keep the negative constraint on this authorized company register.
        -- Only a veto crosses versions, never a price or a historical grant.
        CASE WHEN $5 AND s.source_type='tenant_observation' THEN EXISTS (
          SELECT FROM finnor_os.evidence_source_versions old
          WHERE old.tenant_id=v.tenant_id AND old.source_id=v.source_id AND old.scope='tenant'
            AND old.snapshot->>'companyId'=$6 AND old.created_at<=statement_timestamp()
            AND old.retrieved_at<=statement_timestamp()
            AND (old.snapshot @> '{"terms":[{"dealing":{"status":"refused"}}]}'::jsonb OR
                 old.snapshot @> '{"rows":[{"status":"refused"}]}'::jsonb OR
                 -- The flat reader folds case and removes spaces, underscores
                 -- and hyphens from column headings. A dealing can be refused
                 -- even when the underlying contract is still open.
                 EXISTS (
                   SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(old.snapshot->'rows')='array'
                     THEN old.snapshot->'rows' ELSE '[]'::jsonb END) AS sheet(item)
                   CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(sheet.item)='object'
                     THEN sheet.item ELSE '{}'::jsonb END) AS cell(heading, body)
                   WHERE translate(lower(cell.heading),' _-','')='dealing'
                     AND cell.body->>'status'='refused'
                 ))
            AND NOT EXISTS (SELECT FROM finnor_os.evidence_chunks x WHERE x.tenant_id=old.tenant_id
              AND x.source_id=old.source_id AND x.version_id=old.id AND x.entity_refs IS DISTINCT FROM $7::jsonb)
        ) ELSE false END AS refused,
        CASE WHEN $5 AND s.source_type='tenant_observation' THEN ARRAY(
          SELECT o.id FROM finnor_os.pe_metric_observations o
          JOIN finnor_os.pe_metric_series series ON series.tenant_id=o.tenant_id AND series.id=o.metric_series_id
          WHERE o.tenant_id=v.tenant_id AND o.evidence_source_id=v.source_id AND o.evidence_version_id=v.id
            AND series.subject_type='external_organization' AND series.subject_id::text=$6 AND series.active
            AND series.unit='billed_units' AND series.frequency='instant' AND o.superseded_at IS NULL
            AND o.period_start=o.period_end AND o.period_end<=statement_timestamp()
          ORDER BY o.id LIMIT 2
          ) END AS billed_source,
        CASE WHEN $5 AND s.source_type='tenant_observation' AND v.snapshot->>'companyId'=$6
          AND v.snapshot ?| ARRAY['stock','orders','movements','batches','terms','rows','operatingReadings']
          AND scope.single_root
          THEN CASE WHEN octet_length(v.snapshot::text)<=65536 THEN v.snapshot ELSE '{}'::jsonb END END AS register
      FROM unnest($2::uuid[], $3::uuid[], $4::text[]) AS request(source_id, version_id, digest)
      JOIN finnor_os.evidence_source_versions v ON v.tenant_id=$1 AND v.scope='tenant' AND v.source_id=request.source_id
        AND v.id=request.version_id AND v.content_hash=request.digest
      JOIN finnor_os.evidence_sources s ON s.tenant_id=v.tenant_id AND s.id=v.source_id AND s.scope='tenant'
      CROSS JOIN LATERAL (
        SELECT coalesce(bool_and(x.entity_refs IS NOT DISTINCT FROM $7::jsonb),true) AS single_root,
          coalesce(bool_and(x.time_refs IS NOT DISTINCT FROM '[]'::jsonb),true) AS undated
        FROM finnor_os.evidence_chunks x WHERE x.tenant_id=v.tenant_id
          AND x.source_id=v.source_id AND x.version_id=v.id
        HAVING count(*)>0
      ) scope`,
    [m.tenantId, allowed.map(r => r.source_id), allowed.map(r => r.version_id), allowed.map(r => r.content_hash),
      Boolean(canPrice), m.basis?.companyId ?? null, JSON.stringify([{ type: m.root.entityType, id: m.root.entityId }])]);
  // A missing tuple could conceal a withdrawal. Reject partial reads and
  // restore the authorized order even when the database reorders rows.
  const byId = new Map(versions.map(v => [v.version_id, v]));
  if (byId.size !== allowed.length || allowed.some(row =>
    byId.get(row.version_id)?.source_id !== row.source_id)) return [];
  for (const row of allowed) {
    const version = byId.get(row.version_id)!;
    const register = correctionRegister(version.excerpt, m.basis?.companyId);
    if (register) {
      if (!m.basis || m.reportingCurrency !== m.basis.currency || !version.single_root ||
        createHash("sha256").update(version.excerpt).digest("hex") !== row.content_hash) continue;
      const ids = [...new Set(register.flatMap(r => [r.payer, r.controller, r.supplier]))].sort();
      if (ids.length > 32) continue;
      const permitted = new Set<string>();
      for (const id of ids) if (await visible(id)) permitted.add(id);
      const active = await client.query<{ id: string }>(`SELECT id FROM finnor_os.external_organizations
        WHERE tenant_id=$1 AND active AND id=ANY($2::uuid[])`, [m.tenantId, [...permitted]]);
      const allowed = new Set(active.rows.map(r => r.id));
      // A missing link can hide common control or a cheaper incumbent.
      // Keep only the local repair in that case. Never pool partial groups.
      const usable = allowed.size === ids.length ? register : register.filter(r => r.payer === m.basis!.companyId
        && allowed.has(r.payer) && allowed.has(r.controller) && allowed.has(r.supplier));
      const repair = discoverRepair(usable, m.basis.companyId, m.basis.currency);
      if (repair) signals.push({ sourceId: row.source_id, versionId: row.version_id,
        contentHash: row.content_hash, topics: [], repair });
      continue;
    }
    if (!complete) continue;
    const flags = {
      price: /\b(invoice|billing|discount|refund|pricing|invoiced)\b/i,
      cost: /\b(procurement|suppl(?:ier|y)|rebate|purchasing|freight)\b/i,
      capacity: /\b(capacity|vacancy|idle|downtime|utilization)\b/i,
      renewal: /\b(retention|churn|renewal|cancellation)\b/i,
    };
    const topics = Object.entries(flags).filter(([, rx]) => rx.test(version.excerpt)).map(([key]) => key);
    const operating = version.register && !unrelatedTable(version.register);
    if (operating) exports?.push({ source: row.source_id, version: row.version_id, snapshot: version.register, exchangeRefused: version.refused });
    const signal = { sourceId: row.source_id, versionId: row.version_id, contentHash: row.content_hash, topics };
    // Use the complete hash-checked content. A long correction must veto
    // a partial tariff comparison even when it falls beyond the excerpt.
    if (version.original) {
      contracts.push({ ...signal, content: bodies.get(row.version_id)! });
      // Bind the read to a single current observation, including a
      // correction posted against the same evidence version. Leave its
      // value behind the authorized world query.
      if (version.billed_source?.length === 1)
        meters.push({ ...signal, meterReading: sha256(version.billed_source[0]).slice(7) });
    }
    if (topics.length || operating) signals.push(signal);
    else if (version.count_source) counts.push(signal);
  }
  const statementsOnly = contracts.filter(s => !meters.some(v => v.versionId === s.versionId));
  if (canPrice && m.basis && statementsOnly.length === 3 && contracts.length === rows.length &&
      m.root.entityType === "external_organization" && m.root.entityId === m.basis.companyId &&
      await visible(m.basis.companyId)) {
    const book = readStatements(m, statementsOnly, Date.now());
    if (book) {
      statements.push(book);
      return [...statementsOnly.map(({content: _content, ...s}) => s), ...meters];
    }
  }
  if (canPrice && m.basis && contracts.length === rows.length && !exports.length && !meters.length &&
      m.root.entityType === "external_organization" && m.root.entityId === m.basis.companyId &&
      await visible(m.basis.companyId)) {
    const now = Date.now();
    const notes = shopNotes(m, contracts, now) ?? serviceNotes(m, contracts, now);
    if (notes) {
      exports.push(...notes);
      return contracts.map(({ content: _body, ...signal }) => signal);
    }
  }
  const volume = volumeChange(m, contracts, Date.now());
  if (volume) for (const row of contracts) {
    if (!volume.versions.includes(row.versionId)) continue;
    const { content: _content, ...signal } = row;
    if (!signals.some(x => x.versionId === row.versionId)) signals.push(signal);
    if (row.versionId === volume.versions[0]) signals.find(x => x.versionId === row.versionId)!.volume = volume;
  }
  // Only the observation identity wakes an active comparison. Read the
  // measured value through the authorized, metered world-state query.
  return exports?.length ? [...signals, ...counts] : signals;
}

// Exact break-even sensitivity, computed independently from each proposed
// estimate. Losing the most valuable exposure is a stress, never a forecast.
export function stressBundle(proposals: StrategyProposal[], selected: string[], gap: string | null) {
  const chosen = proposals.filter(p => selected.includes(p.key) && p.projectedNet !== null && !p.objections.length);
  const amounts = chosen.map(p => fixed(p.projectedNet!));
  const contribution = amounts.reduce((a,b) => a+b, 0n);
  const worstLoss = largestExposureLoss(chosen);
  const after = contribution - worstLoss;
  const required = gap === null ? null : fixed(gap) - after;
  return { version: 1 as const, scenario: "largest_exposure_lost" as const,
    contribution: decimal(contribution), afterLoss: decimal(after),
    remaining: required === null ? null : decimal(required > 0n ? required : 0n) };
}

export function draftInvestigationMethod(inputId: string, constraint: string, evidenceDigest: string,
  input?: NonNullable<StrategyProposal["production"]>["missingInput"]) {
  const content = [
    "---", "name: verify-eligible-population", "version: 1", "status: draft", "---",
    "# Establish the eligible population", "",
    "1. Require current read access and bind the perimeter and comparator to the original input " + inputId + ".",
    "2. Check the recorded constraint. " + constraint + ".",
    ...(input ? [
      "   Test whether " + input.extra + " additional units of " + input.sku + " can be released before " + input.by + ".",
      "   Verify the usable yield, current rights and displaced work. Keep existing obligations covered.",
      "   Stop if total incremental cost reaches " + input.costToTie + " or gross cash exceeds " + input.availableOutlay +
        " in the reporting currency. Reprice the orders before any commitment.",
    ] : []),
    "3. Reconcile a sample of delivered units, reversals and costs to a separate control source.",
    "4. Test displacement and the loss of the largest exposure against every dated obligation.",
    "5. Return source identities and gaps. Leave unsupported amounts unavailable. Do not dispatch effects.",
    "", "Evidence revision " + evidenceDigest, "",
  ].join("\n");
  return { file: "SKILL.md" as const, version: 1 as const, content, digest: sha256(content), status: "draft" as const };
}

// Only an explicitly cited service log and its exact route may condition a
// capacity estimate. A favorable comparison permits a review, never credit.
export function serviceObjection(proposal: StrategyProposal, cut?: EvidenceCut) {
  if (proposal.activity !== "capacity" || !proposal.key.startsWith("record/") || !proposal.source.startsWith(prefix)) return;
  const id = proposal.source.slice(prefix.length);
  const journeys = cut?.journeys.filter(j => j.tickets.includes(id) && j.forecast.faster === proposal.exposure) ?? [];
  if (journeys.length !== 1) return "No unique current comparison for this route and source.";
  if (journeys[0]!.choice !== "test_faster") return journeys[0]!.reason;
}
