import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { canExerciseAuthorityBatchTx, lockCurrentAuthorityTx } from "@finnor/authority";
import {
  currentWorkInputMatch, employeeVisibleWork, lockTenantMaterialCutTx, transactionClient, withTenant,
  workInputs, works, type Db,
} from "@finnor/db";
import {
  asksForDecisionHistory, MissionNoteSchema, selectMissionEvidence, type MissionCommitment, type MissionEvidence,
  type CapacityFacts, type CapacityDecision, type MissionDecisionReceipt,
  type MissionNote, type MissionRecall, type MissionSource,
} from "@finnor/memory";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import type { AuthorityRequest, PeWorldRootRef, TenantContext } from "@finnor/shared-types";
import { assessCapacity, explainCapacity } from "./mission-capacity";
import { readMissionBasis, readMissionDemand, readMissionQuote } from "@finnor/private-equity/src/mission-basis";
import { economicCommitment } from "./economic-mission";
import { interactionBusinessRoot } from "./interaction-context";

export interface MissionScope {
  ctx: TenantContext;
  workId: string;
  workInputId: string;
  requireCurrentOwner?: boolean;
}
type Cut = { revision: number; entity: PeWorldRootRef | null; commitment: MissionCommitment; decision: string; creator: string | null };
const unavailable = () => new Error("mission_unavailable");
const promotion = (id: string): AuthorityRequest => ({
  operation: "action", capability: "workforce:promote_learning", risk: "medium",
  resource: { type: "learning_proposal", id },
});
const sourceRead = (workId: string, source: MissionSource): AuthorityRequest => ({
  operation: "query", capability: "query:pe_world_state", workId, risk: "low",
  resources: [{ type: "work", id: workId }, { type: "document", id: source.documentId },
    { type: "document_version", id: source.versionId }],
});

function human(ctx: TenantContext) {
  return ctx.role === "owner" && ctx.employeeId === ctx.userId && z.uuid().safeParse(ctx.userId).success
    && (!ctx.deliverySession || Date.parse(ctx.deliverySession.expiresAt) > Date.now());
}

/** Neither a Work id, the words in a note nor a job payload select an entity.
 * Use the current, validated WorkInput. A handoff transfers Work, never a thread. */
async function resolveCut(db: Db, { ctx, workId, workInputId, requireCurrentOwner }: MissionScope): Promise<Cut | null> {
  if (!human(ctx)) return null;
  const client = transactionClient(db);
  const [input] = await db.select({ text: workInputs.instructionText, creator: workInputs.createdBy,
    snapshot: workInputs.contextSnapshot, captured: workInputs.contextCapturedAt, owner: works.currentOwnerId,
    original: works.initialInstruction, createdBy: works.createdBy,
  }).from(works).innerJoin(workInputs, and(eq(workInputs.workId, works.id), eq(workInputs.tenantId, works.tenantId)))
    .where(and(eq(works.tenantId, ctx.tenantId), eq(works.id, workId), employeeVisibleWork(ctx.userId),
      eq(workInputs.id, workInputId), currentWorkInputMatch(ctx.tenantId, workId))).limit(1);
  if (!input || requireCurrentOwner && (input.owner ?? input.createdBy) !== ctx.employeeId) return null;
  if (ctx.deliverySession) {
    const session = ctx.deliverySession;
    const invalid = await client.query(`SELECT 1 FROM finnor_os.auth_delivery_sessions d
      WHERE d.tenant_id=$1 AND d.principal_id=$2 AND d.session_id=$3
        AND (d.subject IS DISTINCT FROM $4 OR d.revoked_at IS NOT NULL OR d.expires_at<=statement_timestamp())`,
    [ctx.tenantId, ctx.userId, session.sessionId, session.subject]);
    if (invalid.rowCount) return null;
  }
  const revision = await lockCurrentAuthorityTx(ctx, client).catch(error => {
    if (error instanceof Error && error.message === "CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE") return null;
    throw error;
  });
  if (!revision) return null;
  if (ctx.authorityRevision !== undefined && ctx.authorityRevision !== revision) return null;
  const parsed = OperatingInteractionContextSchema.safeParse(input.snapshot);
  const entity = parsed.success && input.captured ? interactionBusinessRoot(parsed.data) : null;
  const reads: AuthorityRequest[] = [{ operation: "query", capability: "query:work", risk: "low",
    workId, resource: { type: "work", id: workId } }];
  if (entity) reads.push({ operation: "query", capability: "query:pe_world_state", workId,
    resource: { type: entity.entityType, id: entity.entityId }, risk: "low" });
  if (!(await canExerciseAuthorityBatchTx(ctx, reads, client)).every(Boolean)) return null;
  // The original "received" event has no WorkInput receipt. Only later
  // redirects have input_received sequence numbers. Never substitute one
  // of those timestamps or contexts for acceptance of the original text.
  const [initial] = (await client.query<{ id: string; accepted: Date; deadline: Date | null; context_snapshot: unknown }>(`
    SELECT i.id,i.created_at accepted,l.deadline_at deadline,i.context_snapshot FROM finnor_os.work_inputs i
    LEFT JOIN finnor_os.work_objective_loops l ON l.tenant_id=i.tenant_id AND l.work_id=i.work_id
    LEFT JOIN finnor_os.work_input_intakes r ON r.tenant_id=i.tenant_id AND r.work_input_id=i.id AND r.work_id=i.work_id
    WHERE i.tenant_id=$1 AND i.work_id=$2 AND i.instruction_text=$3 AND i.created_by IS NOT DISTINCT FROM $4
    ORDER BY r.seq ASC NULLS FIRST,i.created_at,i.id LIMIT 1`,
  [ctx.tenantId, workId, input.original, input.createdBy])).rows;
  if (!initial) return null;
  const original = OperatingInteractionContextSchema.safeParse(initial.context_snapshot);
  const originalEntity = original.success ? interactionBusinessRoot(original.data) : null;
  if (originalEntity && !isDeepStrictEqual(originalEntity, entity)) {
    // A redirect cannot confer access to an earlier business.
    const [allowed] = await canExerciseAuthorityBatchTx(ctx, [{ operation: "query", capability: "query:pe_world_state",
      workId, risk: "low", resource: { type: originalEntity.entityType, id: originalEntity.entityId } }], client);
    if (!allowed) return null;
  }
  return { revision, entity, creator: input.creator, decision: input.text, commitment: {
    kind: "original_commitment", inputId: initial.id, originalInput: input.original,
    acceptedAt: initial.accepted.toISOString(), observer: input.createdBy, entity: originalEntity,
    deadlineAt: initial.deadline?.toISOString() ?? null, economic: economicCommitment(input.original, initial.accepted),
  } };
}

// Only native, independently checked outcomes qualify. An arbitrary cited id,
// a successful provider acknowledgement or a self-reported flag is insufficient.
async function checkedOutcome(db: Db, tenant: string, work: string, input: string, entity: PeWorldRootRef, note: MissionNote) {
  if (!("proof" in note)) return true;
  const { type, id, planRevisionId } = note.proof;
  const result = await transactionClient(db).query(`
    SELECT 1 FROM finnor_os.work_plan_revisions p
    WHERE p.tenant_id=$1 AND p.work_id=$2 AND p.work_input_id=$3 AND p.id=$4 AND p.status='completed'
      AND p.completion_proof->>'verified'='true' AND p.completion_proof->>'planRevisionId'=p.id::text
      AND p.completion_proof->>'planSemanticHash'=p.graph_hash AND p.completion_proof#>>'{verification,state}'='verified'
      AND (p.completion_proof->>'verifiedAt')::timestamptz <= $5::timestamptz
      AND p.completion_proof->'evidenceRefs' @> $6::jsonb
      AND (${type === "work_query_execution" ? `EXISTS (
        SELECT 1 FROM finnor_os.work_query_executions q
        WHERE q.tenant_id=p.tenant_id AND q.work_id=p.work_id AND q.id=$7 AND q.status='succeeded'
          AND (q.work_input_id=p.work_input_id OR q.work_input_id IS NULL)
          AND q.execution_key LIKE 'objective:'||p.objective_loop_id::text||':step:%:success:criterion:%'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.completion_proof#>'{verification,results}') item
            WHERE item->>'kind'='canonical_query' AND item->>'satisfied'='true'
              AND item->'evidenceRefs' @> $6::jsonb
              AND item#>'{observed,path}'='["root","entityId"]'::jsonb AND item#>>'{observed,operator}'='eq'
              AND item#>>'{observed,expected}'=$8::jsonb->>'entityId'
              AND item#>>'{observed,actual}'=$8::jsonb->>'entityId')
          AND q.intent='pe_world_state' AND q.request->'root' @> $8::jsonb
          AND q.completed_at IS NOT NULL AND q.completed_at <= $5::timestamptz
      )` : `EXISTS (
        SELECT 1 FROM finnor_os.business_effects b
        JOIN finnor_os.domain_actions a ON a.tenant_id=b.tenant_id AND a.id=b.domain_action_id AND a.work_id=p.work_id
        JOIN finnor_os.external_operations x ON x.tenant_id=b.tenant_id AND x.business_effect_id=b.id AND x.domain_action_id=a.id
        WHERE b.tenant_id=p.tenant_id AND b.id=$7 AND b.status='verified' AND b.verification->>'state'='verified'
          AND a.status='completed' AND x.execution_state='verified' AND x.status='succeeded'
          AND NOT EXISTS (SELECT 1 FROM finnor_os.business_effects changed WHERE changed.tenant_id=b.tenant_id
            AND (changed.replacement_for_effect_id=b.id OR changed.compensation_for_effect_id=b.id))
          AND x.verification_status='verified' AND x.observation->>'classification'='present'
          AND x.observation->>'businessEffectId'=b.id::text AND x.observation->'evidence'->>'mechanism'='read_after_write'
          AND x.verified_at <= $5::timestamptz AND a.plan_revision_id=p.id
          AND b.effect#>>'{delta,values,versionId}'=ANY($8::text[])
      )`})`, [tenant, work, input, planRevisionId, note.decisionAt, JSON.stringify([{ type, id }]), id,
    type === "work_query_execution" ? JSON.stringify(entity) : note.sources.map(s => s.versionId)]);
  return result.rowCount === 1;
}

type SourceState = { version_id: string; created_at: Date; review_id: string | null; reviewer: string | null; approved: boolean; author: string };

/** Call after grant filtering. Fetch original bytes on every read, also after
 * reauthorization. Exclude generated, private retention and unsupported sources.
 * No hit, identifier, hash, or even rank is projected from a failed dependency. */
async function readSources(db: Db, tenantId: string, refs: MissionSource[], lock: boolean, asKnownAt?: string) {
  const client = transactionClient(db);
  const ids = [...new Set(refs.map(s => s.versionId))].sort();
  if (!ids.length) return new Map<string, SourceState>();
  if (lock) for (const id of ids) {
    await client.query("SELECT pg_advisory_xact_lock_shared(finnor_os.artifact_review_cut_key($1,$2))", [tenantId, id]);
  }
  const rows = await client.query<SourceState & { document_id: string }>(`
    SELECT v.document_id,v.id version_id,v.created_at,r.id review_id,r.actor_id reviewer,r.state='approved' AND ($3::timestamptz IS NULL OR r.created_at<=$3) approved,v.created_by author
    FROM finnor_os.document_version_heads h
    JOIN finnor_os.documents d ON d.tenant_id=h.tenant_id AND d.id=h.document_id AND d.archived_at IS NULL
    JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=ANY($2::uuid[])
    JOIN finnor_os.document_version_contents c ON c.tenant_id=v.tenant_id AND c.version_id=v.id
    JOIN finnor_os.document_versions first ON first.tenant_id=d.tenant_id AND first.document_id=d.id AND first.version_ordinal=1
    LEFT JOIN LATERAL (SELECT id,state,actor_id,created_at FROM finnor_os.artifact_reviews a
      WHERE a.tenant_id=h.tenant_id AND a.version_id=v.id ORDER BY a.created_at DESC,a.id DESC LIMIT 1) r ON true
    WHERE h.tenant_id=$1 AND h.kind='current' AND h.head_key='default'
      AND (v.id=h.version_id OR ($3::timestamptz IS NOT NULL AND EXISTS (
        SELECT 1 FROM finnor_os.mission_source_invalidations i
        WHERE i.tenant_id=v.tenant_id AND i.version_id=v.id AND i.invalidated_at>$3)))
      AND ($3::timestamptz IS NULL OR v.created_at<=$3)
      AND c.storage_backend='postgres' AND octet_length(c.bytes)=v.size_bytes AND encode(sha256(c.bytes),'hex')=v.byte_sha256
      AND (r.state IS NULL OR r.state NOT IN ('withdrawn','changes_requested'))
      AND first.origin IN ('manual_upload','provider_observation') AND first.source_system IS DISTINCT FROM 'work_retention_v1'
      AND (v.origin='manual_upload' AND d.external_id IS NULL OR v.origin='provider_observation' AND EXISTS (
        SELECT 1 FROM finnor_os.external_refs x WHERE x.tenant_id=d.tenant_id AND x.internal_id=d.id AND x.entity='document'
        AND x.provider=d.source_system AND x.provider=v.source_system AND x.external_id=d.external_id AND x.external_id=v.source_ref
        AND x.mapping_status='mapped' AND NOT x.provider_deleted))
      AND NOT EXISTS (SELECT 1 FROM finnor_os.mission_source_invalidations i
        WHERE i.tenant_id=h.tenant_id AND i.version_id=v.id AND ($3::timestamptz IS NULL OR i.invalidated_at<=$3))
    ${lock ? "FOR SHARE OF h,d" : ""}`, [tenantId, ids, asKnownAt ?? null]);
  return new Map(rows.rows.map(row => [row.document_id + ":" + row.version_id, row]));
}

const key = (s: MissionSource) => s.documentId + ":" + s.versionId;
const sourceKeys = (note: MissionNote) => note.sources.map(key).sort();
const proofRead = (note: MissionNote, workId: string): AuthorityRequest[] => "proof" in note ? [{
  operation: "query", capability: "query:pe_world_state", risk: "low", workId,
  resource: { type: note.proof.type, id: note.proof.id },
}] : [];

async function entitled(db: Db, scope: MissionScope, notes: MissionNote[]) {
  const checks = notes.map(note => [...note.sources.map(s => sourceRead(scope.workId, s)), ...proofRead(note, scope.workId)]);
  const allowed = await canExerciseAuthorityBatchTx(scope.ctx, checks.flat(), transactionClient(db));
  let offset = 0;
  return checks.map(batch => {
    const result = allowed.slice(offset, offset + batch.length);
    offset += batch.length;
    return result.length === batch.length && result.every(Boolean);
  });
}

export async function rememberMission(scope: MissionScope, recordId: string, raw: unknown) {
  const note = MissionNoteSchema.parse(raw);
  const { ctx, workId, workInputId } = scope;
  if (!human(ctx) || !z.uuid().safeParse(recordId).success) throw unavailable();
  return withTenant(ctx.tenantId, async db => {
    await lockTenantMaterialCutTx(db, ctx.tenantId);
    const cut = await resolveCut(db, scope);
    if (!cut?.entity || cut.creator !== ctx.userId || !(await entitled(db, scope, [note]))[0]) throw unavailable();
    const { entity } = cut;
    const client = transactionClient(db);
    const [write] = await canExerciseAuthorityBatchTx(ctx, [{ operation: "action", capability: "action:record_mission",
      resource: { type: "work", id: workId }, risk: "medium", workId }], client);
    if (!write || Date.parse(note.decisionAt) < Date.parse(cut.commitment.acceptedAt)
      || !await checkedOutcome(db, ctx.tenantId, workId, workInputId, entity, note)) throw unavailable();
    const sources = await readSources(db, ctx.tenantId, note.sources, true);
    if (note.sources.some(ref => !sources.has(key(ref)) || sources.get(key(ref))!.created_at.getTime() > Date.parse(note.decisionAt))) throw unavailable();
    if (note.supersedes) {
      const previous = await client.query(`SELECT body FROM finnor_os.mission_records
        WHERE tenant_id=$1 AND id=$2 AND work_id=$3 AND entity_type=$4 AND entity_id=$5 AND subject=$6 AND kind=$7 AND purpose=$8`,
      [ctx.tenantId, note.supersedes, workId, entity.entityType, entity.entityId, note.subject, note.kind, note.purpose]);
      const prior = MissionNoteSchema.safeParse(previous.rows[0]?.body);
      if (!prior.success || !(await entitled(db, scope, [prior.data]))[0]
        || !isDeepStrictEqual(note.sources.map(s => s.documentId).sort(), prior.data.sources.map(s => s.documentId).sort())
        || Date.parse(note.decisionAt) < Date.parse(prior.data.decisionAt)
        || note.kind === "obligation" && prior.data.kind === "obligation" && Date.parse(note.dueAt) > Date.parse(prior.data.dueAt)) throw unavailable();
    }
    const created = await client.query(`INSERT INTO finnor_os.mission_records
      (tenant_id,id,work_id,input_id,observer_id,entity_type,entity_id,kind,purpose,subject,decision_at,effective_at,expires_at,supersedes,body)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
    [ctx.tenantId, recordId, workId, workInputId, ctx.userId, entity.entityType, entity.entityId, note.kind, note.purpose,
      note.subject, note.decisionAt, note.effectiveAt ?? note.decisionAt, note.expiresAt, note.supersedes ?? null, JSON.stringify(note)]);
    if (!created.rowCount) {
      const existing = await client.query(`SELECT body FROM finnor_os.mission_records
        WHERE tenant_id=$1 AND id=$2 AND work_id=$3 AND input_id=$4 AND observer_id=$5`,
      [ctx.tenantId, recordId, workId, workInputId, ctx.userId]);
      if (!isDeepStrictEqual(existing.rows[0]?.body, note)) throw unavailable();
    } else {
      for (const ref of note.sources) await client.query(`INSERT INTO finnor_os.mission_sources
        (tenant_id,record_id,document_id,version_id) VALUES ($1,$2,$3,$4)`, [ctx.tenantId, recordId, ref.documentId, ref.versionId]);
    }
    return { recordId, kind: note.kind };
  }, ctx.userId);
}

type Stored = { id: string; input_id: string; work_id: string; observer_id: string; known_at: Date;
  body: unknown; pins: string[]; reviewed_by: string | null; review_ids: string[] | null };
type Current = { row: Stored; note: MissionNote };

/** Review is an explicit action against the immutable note AND every current
 * source. Independent P3 approval is necessary but cannot itself share a note. */
export async function promoteMissionLesson(scope: MissionScope, recordId: string) {
  const { ctx, workId, workInputId } = scope;
  if (!human(ctx)) throw unavailable();
  return withTenant(ctx.tenantId, async db => {
    await lockTenantMaterialCutTx(db, ctx.tenantId);
    const cut = await resolveCut(db, scope);
    const client = transactionClient(db);
    if (!cut?.entity || !(await canExerciseAuthorityBatchTx(ctx, [promotion(recordId)], client))[0]) throw unavailable();
    const [record] = (await client.query<Stored>(`SELECT m.* FROM finnor_os.mission_records m
      WHERE m.tenant_id=$1 AND m.id=$2 AND m.work_id=$3 AND m.input_id=$4 AND m.entity_type=$5 AND m.entity_id=$6
        AND m.kind='lesson' AND m.observer_id<>$7 AND m.expires_at>clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM finnor_os.mission_records n WHERE n.tenant_id=m.tenant_id AND n.supersedes=m.id)`, [ctx.tenantId, recordId, workId, workInputId, cut.entity.entityType, cut.entity.entityId, ctx.userId])).rows;
    const parsed = MissionNoteSchema.safeParse(record?.body);
    if (!record || !parsed.success || parsed.data.kind !== "lesson" || !(await entitled(db, scope, [parsed.data]))[0]
      || !await checkedOutcome(db, ctx.tenantId, workId, workInputId, cut.entity, parsed.data)) throw unavailable();
    const current = await readSources(db, ctx.tenantId, parsed.data.sources, true);
    const reviews = parsed.data.sources.map(ref => {
      const source = current.get(key(ref));
      if (!source?.approved || !source.review_id || source.reviewer !== ctx.userId || source.author === ctx.userId) throw unavailable();
      return source.review_id;
    });
    const result = await client.query(`INSERT INTO finnor_os.mission_lesson_promotions(tenant_id,record_id,reviewed_by,review_ids)
      VALUES ($1,$2,$3,$4::uuid[]) ON CONFLICT DO NOTHING RETURNING record_id`, [ctx.tenantId, recordId, ctx.userId, reviews]);
    if (!result.rowCount) {
      const replay = await client.query(`SELECT 1 FROM finnor_os.mission_lesson_promotions
        WHERE tenant_id=$1 AND record_id=$2 AND reviewed_by=$3 AND review_ids=$4::uuid[]`, [ctx.tenantId, recordId, ctx.userId, reviews]);
      if (!replay.rowCount) throw unavailable();
    }
    return { recordId, status: "promoted" as const };
  }, ctx.userId);
}

async function currentRecords(db: Db, scope: MissionScope, cut: Cut, purpose: "planning" | "learning" | "review", asKnownAt?: string, lock = false) {
  const { ctx, workId } = scope;
  const entity = cut.entity;
  if (!entity) return [];
  const client = transactionClient(db);
  const candidates = await client.query<Stored>(`
    SELECT m.id,m.input_id,m.work_id,m.observer_id,m.known_at,m.body,p.reviewed_by,p.review_ids,
      ARRAY(SELECT s.document_id::text||':'||s.version_id::text FROM finnor_os.mission_sources s
        WHERE s.tenant_id=m.tenant_id AND s.record_id=m.id ORDER BY s.document_id) pins
    FROM finnor_os.mission_records m
    LEFT JOIN finnor_os.mission_lesson_promotions p ON p.tenant_id=m.tenant_id AND p.record_id=m.id
    WHERE m.tenant_id=$1 AND m.entity_type=$2 AND m.entity_id=$3
      AND (m.expires_at IS NULL OR m.expires_at>coalesce($6::timestamptz,statement_timestamp()))
      AND m.known_at<=coalesce($6,statement_timestamp()) AND m.effective_at<=coalesce($6,statement_timestamp())
      AND (p.promoted_at IS NULL OR p.promoted_at<=coalesce($6,statement_timestamp()))
      AND CASE WHEN $5='review' THEN m.work_id=$4 AND m.kind='lesson' AND p.record_id IS NULL
        ELSE (m.purpose=$5 OR m.purpose='planning_and_learning')
          AND CASE WHEN m.kind='lesson' THEN p.record_id IS NOT NULL ELSE m.work_id=$4 END END
      AND NOT EXISTS (SELECT 1 FROM finnor_os.mission_records newer WHERE newer.tenant_id=m.tenant_id AND newer.supersedes=m.id
        AND newer.known_at<=coalesce($6,statement_timestamp()) AND newer.effective_at<=coalesce($6,statement_timestamp())
        AND (newer.kind<>'lesson' OR $5='review' OR EXISTS (SELECT 1 FROM finnor_os.mission_lesson_promotions accepted
          WHERE accepted.tenant_id=newer.tenant_id AND accepted.record_id=newer.id AND accepted.promoted_at<=coalesce($6,statement_timestamp()))))`,
  [ctx.tenantId, entity.entityType, entity.entityId, workId, purpose, asKnownAt ?? null]);
  const parsed = candidates.rows.flatMap((row): Current[] => {
    const note = MissionNoteSchema.safeParse(row.body);
    return note.success && isDeepStrictEqual(sourceKeys(note.data), row.pins) ? [{ row, note: note.data }] : [];
  });
  const allowed = await entitled(db, scope, parsed.map(c => c.note));
  const visible = parsed.filter((_, i) => allowed[i]);
  const sources = await readSources(db, ctx.tenantId, visible.flatMap(c => c.note.sources), lock, asKnownAt);
  const rows: MissionEvidence[] = [];
  for (const { row, note } of visible) {
    if (!note.sources.every(s => sources.has(key(s)))) continue;
    if (purpose === "review") {
      if (row.observer_id === ctx.userId || !(await canExerciseAuthorityBatchTx(ctx, [promotion(row.id)], client))[0]) continue;
    } else if (note.kind === "lesson") {
      if (!row.reviewed_by || row.reviewed_by === row.observer_id || !note.sources.every((ref, i) => {
        const state = sources.get(key(ref));
        return state?.approved && state.review_id === row.review_ids?.[i] && state.reviewer === row.reviewed_by;
      })) continue;
      const reviewer: TenantContext = { tenantId: ctx.tenantId, role: "owner", userId: row.reviewed_by, employeeId: row.reviewed_by };
      const checks = [promotion(row.id), ...note.sources.map(s => sourceRead(row.work_id, s)), ...proofRead(note, row.work_id)];
      if (!(await canExerciseAuthorityBatchTx(reviewer, checks, client)).every(Boolean)) continue;
    }
    if (!await checkedOutcome(db, ctx.tenantId, row.work_id, row.input_id, entity, note)) continue;
    if (note.expiresAt && Date.parse(note.expiresAt) <= (asKnownAt ? Date.parse(asKnownAt) : Date.now())) continue;
    // Supersession is immutable audit history, never a citation to a
    // potentially withdrawn or otherwise concealed predecessor.
    delete note.supersedes;
    note.effectiveAt ??= note.decisionAt;
    rows.push({ id: row.id, knownAt: row.known_at.toISOString(), observer: row.observer_id,
      inputId: row.input_id, entity, note, ...(row.reviewed_by ? { reviewedBy: row.reviewed_by } : {}) });
  }
  if (purpose === "planning" && cut.commitment.economic) {
    await resolveReviewedBasis(db, scope, cut.commitment, rows, sources);
  }
  return rows;
}

async function resolveReviewedBasis(db: Db, scope: MissionScope, commitment: MissionCommitment,
  rows: MissionEvidence[], sources: Map<string, SourceState>) {
  const mandate = commitment.economic;
  const claims = rows.filter(row => row.note.kind === "obligation" && row.note.basisVersionId);
  // Multiple current bases are unresolved. Preserve the obligations for comparison.
  if (!mandate || !commitment.entity || claims.length !== 1 || !isDeepStrictEqual(claims[0]!.entity, commitment.entity)) return;
  const note = claims[0]!.note;
  if (note.kind !== "obligation") return;
  const ref = note.sources.find(s => s.versionId === note.basisVersionId);
  if (!ref) return;
  const review = sources.get(key(ref));
  if (!review?.approved || !review.reviewer || review.author === review.reviewer) return;
  const reviewer: TenantContext = { tenantId: scope.ctx.tenantId, role: "owner", userId: review.reviewer, employeeId: review.reviewer };
  if (!(await canExerciseAuthorityBatchTx(reviewer, note.sources.map(s => sourceRead(scope.workId, s)), transactionClient(db))).every(Boolean)) return;
  const fields = await readMissionBasis(db, { ...ref, tenantId: scope.ctx.tenantId, inputId: commitment.inputId,
    entityId: commitment.entity.entityId });
  if (!fields || mandate.currency && fields.reporting_currency !== mandate.currency) return;
  const resolved = new Set(["reporting_currency"]);
  const ledgerVersions: Record<string, string> = {};
  for (const field of ["reporting_perimeter", "matched_baseline", "comparator", "incremental_costs", "dated_commitments", "reserved_decisions"] as const) {
    // A pointer is useful only when that exact current approved version is
    // independently pinned and authorized as part of the same record.
    const version = note.sources.find(s => s.versionId === fields[field] && s.versionId !== ref.versionId);
    const state = version && sources.get(key(version));
    if (version && state?.approved && state.reviewer === review.reviewer && state.author !== review.reviewer) {
      ledgerVersions[field] = version.versionId;
      resolved.add(field);
    }
  }
  if (fields.liquidity_floor !== undefined) resolved.add("liquidity_floor");
  if (fields.approval_limits !== undefined) resolved.add("approval_limits");
  if (mandate.period.kind === "next_financial_year" && fields.fiscalStart && fields.fiscalEndExclusive
    && Date.parse(fields.fiscalStart) > Date.parse(commitment.acceptedAt)
    && Date.parse(fields.fiscalStart) < Date.parse(fields.fiscalEndExclusive)) {
    mandate.period = { ...mandate.period, start: fields.fiscalStart, endExclusive: fields.fiscalEndExclusive };
    resolved.add("fiscal_calendar");
  }
  mandate.currency = fields.reporting_currency;
  mandate.reviewedBasis = { source: ref, reviewedBy: review.reviewer, currency: fields.reporting_currency,
    liquidityFloorMinor: fields.liquidity_floor, spendingCeilingMinor: fields.approval_limits, ledgerVersions };
  mandate.missingBasis = mandate.missingBasis.filter(field => !resolved.has(field));
}

type DecisionRow = {
  plan_id: string; input_id: string; observer_id: string; record_id: string; decided_at: Date;
  quote_document_id: string; quote_version_id: string; decision: { facts: CapacityFacts; result: CapacityDecision };
};

async function independentReview(db: Db, scope: MissionScope, ref: MissionSource, state?: SourceState) {
  if (!state?.approved || !state.review_id || !state.reviewer || state.author === state.reviewer) return;
  const reviewer: TenantContext = { tenantId: scope.ctx.tenantId, role: "owner", userId: state.reviewer, employeeId: state.reviewer };
  if ((await canExerciseAuthorityBatchTx(reviewer, [sourceRead(scope.workId, ref)], transactionClient(db)))[0]) return state.review_id;
}

/** The demand table names one quote document, never its current price. A
 * missing, stale, unreadable or unreviewed quote is NOT a withdrawal. Only
 * the reviewed withdrawal version supports use of a no-backup fallback. */
async function capacityFacts(db: Db, scope: MissionScope, cut: Cut, rows: MissionEvidence[],
  historical?: DecisionRow, lock = false): Promise<CapacityFacts | undefined> {
  const { ctx, workId } = scope;
  const { entity, commitment } = cut;
  if (!entity || !commitment.economic || !isDeepStrictEqual(entity, commitment.entity)) return;
  const claims = rows.filter(r => r.note.kind === "obligation" && r.note.demandVersionId);
  const record = claims[0];
  if (claims.length !== 1 || !record || record.note.kind !== "obligation" || (historical && record.id !== historical.record_id)) return;
  const { demandVersionId, dueAt } = record.note;
  const demandSource = record.note.sources.find(s => s.versionId === demandVersionId);
  const at = historical?.decided_at.toISOString();
  const time = at ? Date.parse(at) : Date.now();
  if (!demandSource || Date.parse(dueAt) <= time || (commitment.deadlineAt && Date.parse(commitment.deadlineAt) <= time)) return;
  const binding = { tenantId: ctx.tenantId, inputId: commitment.inputId, entityId: entity.entityId };
  const demandState = (await readSources(db, ctx.tenantId, [demandSource], lock, at)).get(key(demandSource));
  const demandReviewId = await independentReview(db, scope, demandSource, demandState);
  if (!demandReviewId) return;
  const fields = await readMissionDemand(db, { ...binding, ...demandSource });
  if (!fields || Date.parse(fields.dueAt) !== Date.parse(dueAt)
    || (commitment.economic.currency && fields.currency !== commitment.economic.currency)) return;
  const { quoteDocumentId, ...demand } = fields;
  const client = transactionClient(db);
  const resources = [demand.firstBuyerId, demand.secondBuyerId].map(id => ({ type: "external_organization", id }));
  const [visible] = await canExerciseAuthorityBatchTx(ctx, [{ operation: "query", risk: "low", workId,
    capability: "query:pe_world_state", resources: [...resources, { type: "document", id: quoteDocumentId }] }], client);
  if (!visible || quoteDocumentId === demandSource.documentId || historical && historical.quote_document_id !== quoteDocumentId) return;
  const buyers = await client.query("SELECT id FROM finnor_os.external_organizations WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
    [ctx.tenantId, resources.map(r => r.id)]);
  if (buyers.rowCount !== 2) return;
  const versionId = historical?.quote_version_id ?? (await client.query(`SELECT version_id FROM finnor_os.document_version_heads
    WHERE tenant_id=$1 AND document_id=$2 AND kind='current' AND head_key='default'`, [ctx.tenantId, quoteDocumentId])).rows[0]?.version_id;
  if (!versionId) return;
  const quoteSource = { documentId: quoteDocumentId, versionId };
  if (!(await canExerciseAuthorityBatchTx(ctx, [sourceRead(workId, quoteSource)], client))[0]) return;
  const quoteState = (await readSources(db, ctx.tenantId, [quoteSource], lock, at)).get(key(quoteSource));
  const quoteReviewId = await independentReview(db, scope, quoteSource, quoteState);
  if (!quoteReviewId) return;
  const quote = await readMissionQuote(db, { ...binding, ...quoteSource }, demand.opportunityId);
  if (!quote || quote.status === "available" && Date.parse(quote.expiresAt) <= time) return;
  const cents = demand.testCostMinor;
  // Eligibility to propose an inquiry only. All real effects still require
  // policy, approvals, funding, assignment and execution-time checks.
  const [eligible] = await canExerciseAuthorityBatchTx(ctx, [{
    operation: "action", capability: "action:send_message", workId, risk: "high",
    exactAmountUsd: Math.floor(cents / 100) + "." + String(cents % 100).padStart(2, "0"),
    resources: [{ type: "work", id: workId }, resources[1]!],
  }], client);
  return { ...demand, recordId: record.id, demandSource, demandReviewId, quoteSource, quoteReviewId, quote,
    mayProposeTest: historical ? historical.decision.facts.mayProposeTest : eligible === true };
}

// Store the assessment in the exact selected plan transaction, never in the
// public plan, its hash or a retry prompt. Re-read under source and policy locks.
export async function recordMissionDecisionTx(db: Db, scope: MissionScope, planId: string,
  proposal: { facts: CapacityFacts; result: CapacityDecision }) {
  const { ctx, workId, workInputId } = scope;
  const cut = await resolveCut(db, { ...scope, requireCurrentOwner: true });
  if (!cut) throw unavailable();
  const rows = await currentRecords(db, scope, cut, "planning", undefined, true);
  const facts = await capacityFacts(db, scope, cut, rows, undefined, true);
  if (!facts || !isDeepStrictEqual(facts, proposal.facts) || !isDeepStrictEqual(assessCapacity(facts), proposal.result)) throw unavailable();
  const result = await transactionClient(db).query(`INSERT INTO finnor_os.mission_decisions
    (tenant_id,plan_id,work_id,input_id,observer_id,policy_revision,record_id,quote_document_id,quote_version_id,decision)
    SELECT tenant_id,id,work_id,work_input_id,$5,$6,$7,$8,$9,$10::jsonb FROM finnor_os.work_plan_revisions
    WHERE tenant_id=$1 AND id=$2 AND work_id=$3 AND work_input_id=$4 AND status='active' AND clock_timestamp()<$11::timestamptz
    ON CONFLICT DO NOTHING RETURNING plan_id`, [ctx.tenantId, planId, workId, workInputId, ctx.userId, cut.revision,
    facts.recordId, facts.quoteSource.documentId, facts.quoteSource.versionId, JSON.stringify(proposal), proposal.result.dueAt]);
  if (!result.rowCount) {
    const replay = await transactionClient(db).query(`SELECT 1 FROM finnor_os.mission_decisions
      WHERE tenant_id=$1 AND plan_id=$2 AND work_id=$3 AND input_id=$4 AND observer_id=$5
        AND decision=$6::jsonb AND policy_revision=$7`, [ctx.tenantId, planId, workId, workInputId, ctx.userId, JSON.stringify(proposal), cut.revision]);
    if (!replay.rowCount) throw unavailable();
  }
}

/** For the human explanation, walk past inaccessible entries before choosing
 * distinct comparisons. Reconstruct every returned receipt from pinned bytes
 * and current permissions. A historic permission is never used for a read. */
async function decisionHistory(db: Db, scope: MissionScope, cut: Cut, asKnownAt?: string) {
  const receipts: MissionDecisionReceipt[] = [];
  const client = transactionClient(db);
  if (!cut.entity) return receipts;
  const result = await client.query<DecisionRow>(`SELECT * FROM (
    SELECT DISTINCT ON (d.record_id,d.quote_version_id,d.decision->'facts') d.*
    FROM finnor_os.mission_decisions d
    JOIN finnor_os.mission_records m ON m.tenant_id=d.tenant_id AND m.id=d.record_id
    WHERE d.tenant_id=$1 AND d.work_id=$2 AND m.entity_id=$3 AND m.entity_type=$4
      AND d.decided_at<=coalesce($5::timestamptz,statement_timestamp())
    ORDER BY d.record_id,d.quote_version_id,d.decision->'facts',d.decided_at DESC,d.plan_id DESC
    ) distinct_decisions ORDER BY decided_at DESC,plan_id DESC`,
  [scope.ctx.tenantId, scope.workId, cut.entity?.entityId, cut.entity?.entityType, asKnownAt ?? null]);
  const allowed = await canExerciseAuthorityBatchTx(scope.ctx, result.rows.map(row => sourceRead(scope.workId, {
    documentId: row.quote_document_id, versionId: row.quote_version_id,
  })), client);
  for (const [index, row] of result.rows.entries()) {
    if (!allowed[index]) continue;
    const decidedAt = row.decided_at.toISOString();
    const prior = { ...cut, commitment: { ...cut.commitment, economic: economicCommitment(cut.commitment.originalInput, new Date(cut.commitment.acceptedAt)) } };
    const rows = await currentRecords(db, scope, prior, "planning", decidedAt);
    const facts = await capacityFacts(db, scope, prior, rows, row);
    if (!facts || !isDeepStrictEqual(facts, row.decision.facts) || !isDeepStrictEqual(assessCapacity(facts), row.decision.result)) continue;
    if (receipts.length && isDeepStrictEqual(facts, receipts[0]!.facts)) continue;
    receipts.push({ planId: row.plan_id, inputId: row.input_id, observer: row.observer_id, decidedAt, facts, decision: row.decision.result });
    if (receipts.length === 2) break;
  }
  return receipts;
}

/** The reader never consults Redis, Zep, vector hits or an earlier worker's
 * projection. Required commitments and deadlines are outside the optional cap. */
type RecallOptions = { decision?: string; optionalBytes?: number; asKnownAt?: string; includeDecisions?: boolean };
export async function recallMission(scope: MissionScope, options: RecallOptions = {}): Promise<MissionRecall | null> {
  if (!human(scope.ctx)) return null;
  return withTenant(scope.ctx.tenantId, db => recallMissionTx(db, scope, options), scope.ctx.userId);
}

async function recallMissionTx(db: Db, scope: MissionScope, options: RecallOptions, lock = false): Promise<MissionRecall | null> {
  const cut = await resolveCut(db, scope);
  if (!cut) return null;
  const at = options.asKnownAt;
  if (at !== undefined && (!z.iso.datetime({ offset: true }).safeParse(at).success
    || Date.parse(at) < Date.parse(cut.commitment.acceptedAt) || Date.parse(at) > Date.now())) return null;
  const rows = await currentRecords(db, scope, cut, "planning", at, lock);
  const capacity = !at && await capacityFacts(db, scope, cut, rows, undefined, lock);
  const historical = !!at || asksForDecisionHistory(options.decision ?? cut.decision);
  const explain = options.includeDecisions ?? historical;
  const receipts = explain && (capacity || historical) ? await decisionHistory(db, scope, cut, at) : [];
  const decisions = !explain ? undefined : historical ? receipts
    : receipts.slice(0, 1).filter(r => isDeepStrictEqual(r.facts, capacity));
  return {
    ...(at ? { asKnownAt: at } : {}),
    ...(capacity ? { capacity } : {}),
    ...(decisions ? { decisions, explanation: explainCapacity(decisions, !!at || !isDeepStrictEqual(capacity, decisions[0]?.facts)) } : {}),
    commitment: cut.commitment,
    obligations: rows.filter(r => r.note.kind === "obligation").sort((a, b) => a.id.localeCompare(b.id)),
    evidence: selectMissionEvidence(rows.filter(r => r.note.kind !== "obligation"),
      options.decision ?? (at ? cut.commitment.originalInput : cut.decision), Math.min(options.optionalBytes ?? 16384, 65536)),
  };
}

export async function reviewableMissionLessons(scope: MissionScope) {
  return withTenant(scope.ctx.tenantId, async db => {
    const cut = await resolveCut(db, scope);
    return cut ? currentRecords(db, scope, cut, "review") : [];
  }, scope.ctx.userId);
}

/** Learning receives only fixed classifications. Free text (including
 * subject, private quotes, source identifiers and arbitrary tools) stays out. */
export async function learnableMissionIncidents(scope: MissionScope) {
  return withTenant(scope.ctx.tenantId, async db => {
    const cut = await resolveCut(db, scope);
    if (!cut) return [];
    const rows = await currentRecords(db, scope, cut, "learning");
    return rows.map(({ note }) => ({ kind: note.kind, independentlyChecked: "proof" in note,
      reviewed: note.kind === "lesson", hasAlternative: note.kind === "rejected_alternative" || note.kind === "lesson",
      hasDiscriminatingObservation: Boolean(note.discriminate), executionAuthorityGranted: false as const }));
  }, scope.ctx.userId);
}

/** Request-local only. Never persist the recalled values in a planning
 * snapshot, candidate feedback, provider cache or authority hash. */
export async function plannerMission(scope: MissionScope, decision: string) {
  if (!scope.ctx.employeeId) return undefined;
  const bound = { ...scope, requireCurrentOwner: true };
  const options = { decision, includeDecisions: false };
  const read = (db?: Db) => db ? recallMissionTx(db, bound, options, true) : recallMission(bound, options);
  const value = await read();
  if (!value) throw unavailable();
  return { value, async assertCurrent(db?: Db) {
    if (!isDeepStrictEqual(value, await read(db))) throw unavailable();
  } };
}
export type PlannerMission = Awaited<ReturnType<typeof plannerMission>>;
