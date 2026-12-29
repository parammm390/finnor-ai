import { sql } from "drizzle-orm";
import { z } from "zod";
import { currentPlannerBasisTx, wakeReviewedCalculationTx } from "./planner-basis";
import { withTenant, transactionClient, withTenantClientTransaction, lockTenantMaterialCutTx, type Db } from "@finnor/db";
import { wakeDocumentReadable } from "../../../private-equity/src/economic-orchestration/document-wake";
import { drizzle } from "drizzle-orm/node-postgres";
import { evaluateAuthority, lockCurrentAuthorityTx } from "@finnor/authority";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { readCapabilityRun, appendCapabilityEvent } from "./repository";
import { capabilityDigest, requireActiveCapabilityPrincipal, assertCapabilityAuthorityRevision } from "./policy";
import type { MethodDecision } from "./planner-selector";
import type { CapabilityActor, CapabilityRun } from "./contracts";
import { plannerCandidateEnvironment, plannerCandidateEnvironmentDigest } from "./planner-environment";

const fields = { expectedRevision: z.number().int().nonnegative(), idempotencyKey: z.string().min(1).max(128), reviewNote: z.string().trim().min(16).max(4000) };
export const PlannerActivationRequestSchema = z.discriminatedUnion("operation", [
  z.object({ ...fields, operation: z.literal("activate"), runId: z.string().uuid(), reviewedResultDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ ...fields, operation: z.literal("disable") }).strict(),
]);
const rowSchema = z.object({ id: z.string().uuid(), revision: z.coerce.number().int().positive(), operation: z.enum(["activate", "disable"]), run_id: z.string().uuid().nullable(),
  result_digest: z.string().nullable(), request_digest: z.string(), authority_revision: z.coerce.number().int().nonnegative(), review_note: z.string(), created_at: z.coerce.date() });
const qualifiedCandidate = z.object({ schema: z.literal("finnor.gepa-planner-candidate.v1"), candidate: z.object({ instruction: z.string().min(1).max(12_000) }).strict(), candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
  plannerEnvironmentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  holdout: z.object({ baseline: z.number().finite().min(0).max(1), candidate: z.number().finite().min(0).max(1), tasks: z.number().int().min(2), disposition: z.literal("IMPROVED_ON_THIS_HELDOUT_CUT") }),
  holdoutAvailableToOptimizer: z.literal(false), executionAuthorityGranted: z.literal(false) }).passthrough();
async function latest(db: Pick<Db, "execute">, actor: CapabilityActor) {
  const result = await db.execute(sql`SELECT * FROM finnor_os.capability_planner_activations WHERE tenant_id=${actor.tenantId}::uuid AND principal_id=${actor.userId}::uuid ORDER BY revision DESC LIMIT 1`);
  return result.rows[0] ? rowSchema.parse(result.rows[0]) : null;
}
async function checkedCandidate(run: CapabilityRun, revision: number) {
  if (run.request.kind === "gepa_optimize" && "plannerAttemptId" in run.request.dataset && run.request.dataset.analysis)
    return (await import("./analysis-evaluation")).checkAnalysisQualification(run, revision);
  if (run.request.kind === "gepa_optimize" && "plannerAttemptId" in run.request.dataset)
    return (await import("./planner-evaluation")).checkSkillQualification(run, revision);
  const result = qualifiedCandidate.parse(run.result);
  if (result.holdout.candidate <= result.holdout.baseline) throw new CapabilityEngineError("PLANNER_CANDIDATE_QUALIFICATION_FAILED");
  return result;
}

// Persist the first selected activation with the immutable plan. A newer
// activation cannot migrate active Work. Disable is a barrier even if followed
// by reactivation, and also applies to pinned historical revisions.
async function forWork(db: Pick<Db, "execute">, actor: CapabilityActor, workId?: string, family?: string, scope?: string) {
  if (!workId) return latest(db, actor);
  const result = await db.execute(sql`WITH pin AS (
    SELECT validation->'methodDecision' AS decision FROM finnor_os.work_plan_revisions
    WHERE tenant_id=${actor.tenantId}::uuid AND work_id=${workId}::uuid AND validation->'methodDecision' ? 'runId'
      AND coalesce(validation->'methodDecision'->>'family','')=${family ?? ""}
    ORDER BY revision LIMIT 1)
    SELECT a.* FROM finnor_os.capability_planner_activations a
    JOIN finnor_os.capability_runs r ON r.tenant_id=a.tenant_id AND r.id=a.run_id AND r.principal_id=a.principal_id
    WHERE a.tenant_id=${actor.tenantId}::uuid AND a.principal_id=${actor.userId}::uuid
      AND coalesce(r.result->'candidate'->>'family','')=${family ?? ""}
      AND (r.result #>> '{candidate,study,scope}' IS NULL OR r.result #>> '{candidate,study,scope}'=${scope ?? ""})
      AND (NOT EXISTS (SELECT FROM pin) OR EXISTS (SELECT FROM pin WHERE
        decision->>'activationRevision'=a.revision::text AND decision->>'runId'=a.run_id::text))
      AND NOT EXISTS (SELECT FROM finnor_os.capability_planner_activations d WHERE d.tenant_id=a.tenant_id
        AND d.principal_id=a.principal_id AND d.operation='disable' AND d.revision>a.revision)
    ORDER BY a.revision DESC LIMIT 1`);
  return result.rows[0] ? rowSchema.parse(result.rows[0]) : null;
}

export async function assertMethodPinTx(db: Db, actor: CapabilityActor, workId: string, inputId: string, pin: MethodDecision) {
  // Take the same Work fence as persistSelectedWorkPlanTx. A handoff or a
  // replacement input invalidates an in-flight proposal even within one tenant.
  await lockTenantMaterialCutTx(db, actor.tenantId);
  const work = await db.execute(sql`SELECT 1 FROM finnor_os.works w
    WHERE w.tenant_id=${actor.tenantId}::uuid AND w.id=${workId}::uuid
      AND coalesce(w.current_owner_id,w.created_by)=${actor.userId}::uuid
      AND finnor_os.current_work_input_id(w.tenant_id,w.id)=${inputId}::uuid
      AND w.status NOT IN ('completed','cancelled') FOR NO KEY UPDATE`);
  if (work.rows.length !== 1) throw new CapabilityEngineError("PLANNER_METHOD_WORK_CHANGED");
  await requireActiveCapabilityPrincipal(db, actor);
  if (pin.authorityRevision == null || actor.employeeId && actor.employeeId !== actor.userId)
    throw new CapabilityEngineError("PLANNER_METHOD_PRINCIPAL_CHANGED");
  await assertCapabilityAuthorityRevision(db, actor.tenantId, pin.authorityRevision);
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`planner-activation:${actor.tenantId}:${actor.userId}`},0))`);
  const current = await forWork(db, actor, workId, pin.family, pin.scope);
  if (!current || current.operation !== "activate" || current.revision !== pin.activationRevision || current.run_id !== pin.runId ||
      process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED !== "1") throw new CapabilityEngineError("PLANNER_METHOD_WITHDRAWN");
  if (current.authority_revision !== pin.authorityRevision || !pin.expiresAt || !(Date.parse(pin.expiresAt) > Date.now()))
    throw new CapabilityEngineError("PLANNER_METHOD_EXPIRED");
  if (pin.sourceVersionId) {
    if (!pin.sourceDocumentId) throw new CapabilityEngineError("PLANNER_METHOD_SOURCE_CHANGED");
    const version = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
    const head = await db.execute(sql`SELECT 1 FROM finnor_os.document_version_heads h
      JOIN finnor_os.documents d ON d.tenant_id=h.tenant_id AND d.id=h.document_id
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
      WHERE h.tenant_id=${actor.tenantId}::uuid AND h.version_id=${pin.sourceVersionId}::uuid
        AND h.kind='current' AND h.head_key='default'
        AND ${wakeDocumentReadable(actor.tenantId, pin.sourceDocumentId, actor.userId, version, version)}
      FOR SHARE OF h, d`);
    if (head.rows.length !== 1)
      throw new CapabilityEngineError("PLANNER_METHOD_SOURCE_CHANGED");
  }
  const basis = current.run_id && current.result_digest &&
    await currentPlannerBasisTx(transactionClient(db), actor, current.run_id, current.result_digest);
  if (!basis || basis === "binding_only" && (pin.family || pin.sourceVersionId || pin.scheduleDigest ||
      pin.methods.length !== 1 || pin.methods[0]?.id !== "bind_subject"))
    throw new CapabilityEngineError("PLANNER_METHOD_BASIS_WITHDRAWN");
}

async function authority(actor: CapabilityActor) {
  const decision = await evaluateAuthority(actor, { operation: "execution", capability: "capability:gepa_activate", resource: { type: "planner", id: "background" }, risk: "high" });
  if (decision.outcome !== "allowed") throw new CapabilityEngineError("PLANNER_ACTIVATION_DENIED"); return decision;
}
function projection(row: z.infer<typeof rowSchema> | null) {
  return row ? { id: row.id, revision: row.revision, operation: row.operation, runId: row.run_id, reviewedResultDigest: row.result_digest, reviewNote: row.review_note, createdAt: row.created_at.toISOString() }
    : { id: null, revision: 0, operation: "disable" as const, runId: null, reviewedResultDigest: null, reviewNote: null, createdAt: null };
}
export async function readPlannerActivation(actor: CapabilityActor) {
  const decision = await authority(actor);
  const environment = await plannerCandidateEnvironment();
  return withTenant(actor.tenantId, async db => {
    await requireActiveCapabilityPrincipal(db, actor);
    await assertCapabilityAuthorityRevision(db, actor.tenantId, decision.authorityRevision);
    const current = await latest(db, actor);
    const basis = current?.run_id && current.result_digest && current.authority_revision === decision.authorityRevision
      ? await currentPlannerBasisTx(transactionClient(db), actor, current.run_id, current.result_digest) : false;
    return { activation: projection(current), channel: "background", environment, environmentDigest: capabilityDigest(environment),
      evidenceStatus: basis === true ? "CURRENT" : basis === "binding_only" ? "BINDING_ONLY" : "UNAVAILABLE",
      businessAuthorityGranted: false };
  }, actor.userId);
}
export async function changePlannerActivation(actor: CapabilityActor, input: unknown) {
  const request = PlannerActivationRequestSchema.parse(input), decision = await authority(actor);
  const digest = capabilityDigest(request);
  const receipt = async (db: Db) => {
    const { rows: [row] } = await db.execute(sql`SELECT * FROM finnor_os.capability_planner_activations
      WHERE tenant_id=${actor.tenantId}::uuid AND principal_id=${actor.userId}::uuid
        AND idempotency_key=${request.idempotencyKey}`);
    if (!row) return null;
    const prior = rowSchema.parse(row);
    if (prior.request_digest !== digest) throw new CapabilityEngineError("PLANNER_ACTIVATION_IDEMPOTENCY_CONFLICT");
    return { activation: projection(prior), replayed: true };
  };
  // A successful review can complete the originating Work before its HTTP
  // response arrives. A retry returns the receipt without reactivating it.
  const existing = await withTenant(actor.tenantId, async db => {
    await requireActiveCapabilityPrincipal(db, actor);
    await assertCapabilityAuthorityRevision(db, actor.tenantId, decision.authorityRevision);
    return receipt(db);
  }, actor.userId);
  if (existing) return existing;
  if (request.operation === "activate") {
    if (process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED !== "1") throw new CapabilityEngineError("PLANNER_CANDIDATE_ACTIVATION_NOT_ENABLED");
    const run = await readCapabilityRun(actor, request.runId);
    if (!run || run.kind !== "gepa_optimize" || run.status !== "SUCCEEDED" || run.resultDigest !== request.reviewedResultDigest || capabilityDigest(run.result) !== request.reviewedResultDigest)
      throw new CapabilityEngineError("PLANNER_CANDIDATE_RESULT_MISMATCH");
    const result = await checkedCandidate(run, decision.authorityRevision);
    if (result.schema === "finnor.planner-analysis-evaluation.v1" && run.request.kind === "gepa_optimize" && "plannerAttemptId" in run.request.dataset) {
      const current = await (await import("./analysis-runtime")).verifiedAnalysisGap(actor, run.request.dataset);
      if (current?.incident.incidentDigest !== result.candidate.incidentDigest ||
          current?.incident.study?.scope !== result.candidate.study?.scope ||
          (current?.input.historyCut && capabilityDigest(current.input.historyCut) !== capabilityDigest(result.comparison?.cut)))
        throw new CapabilityEngineError("ANALYSIS_INCIDENT_CHANGED");
      if (result.comparison) {
        const parent = await loadActivePlannerHeuristic(actor, run.request.dataset.workId, result.candidate.family, result.candidate.study?.scope);
        if ((parent?.analysis?.version ?? null) !== (result.comparison.parent?.version ?? null))
          throw new CapabilityEngineError("ANALYSIS_COMPARISON_CHANGED");
      }
    }
    if (result.schema === "finnor.planner-method-evaluation.v1" && run.request.kind === "gepa_optimize" && "plannerAttemptId" in run.request.dataset) {
      const current = await (await import("./planner-incident")).readVerifiedIncident(actor, run.request.dataset);
      if (current?.incident.incidentDigest !== result.candidate.incidentDigest)
        throw new CapabilityEngineError("PLANNER_INCIDENT_CHANGED");
    }
    if (capabilityDigest(result.candidate) !== result.candidateDigest || result.holdout.candidate <= result.holdout.baseline) throw new CapabilityEngineError("PLANNER_CANDIDATE_QUALIFICATION_FAILED");
    if (result.plannerEnvironmentDigest !== await plannerCandidateEnvironmentDigest()) throw new CapabilityEngineError("PLANNER_CANDIDATE_ENVIRONMENT_MISMATCH");
  }
  return withTenant(actor.tenantId, async db => {
    await lockTenantMaterialCutTx(db, actor.tenantId);
    await requireActiveCapabilityPrincipal(db, actor); await assertCapabilityAuthorityRevision(db, actor.tenantId, decision.authorityRevision);
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`planner-activation:${actor.tenantId}:${actor.userId}`},0))`);
    const replay = await receipt(db);
    if (replay) return replay;
    const current = await latest(db, actor);
    if ((current?.revision ?? 0) !== request.expectedRevision) throw new CapabilityEngineError("PLANNER_ACTIVATION_REVISION_CONFLICT");
    if (request.operation === "activate" && await currentPlannerBasisTx(transactionClient(db), actor, request.runId, request.reviewedResultDigest) !== true)
      throw new CapabilityEngineError("PLANNER_METHOD_BASIS_WITHDRAWN");
    const inserted = await db.execute(sql`INSERT INTO finnor_os.capability_planner_activations(tenant_id,principal_id,revision,operation,run_id,result_digest,request_digest,idempotency_key,authority_revision,review_note)
      VALUES(${actor.tenantId}::uuid,${actor.userId}::uuid,${request.expectedRevision + 1},${request.operation},${request.operation === "activate" ? request.runId : null}::uuid,
      ${request.operation === "activate" ? request.reviewedResultDigest : null},${digest},${request.idempotencyKey},${decision.authorityRevision},${request.reviewNote}) RETURNING *`);
    if (request.operation === "activate") await appendCapabilityEvent(db, actor.tenantId, request.runId, "PROVIDER_OBSERVED", { plannerActivation: { revision: request.expectedRevision + 1, reviewedResultDigest: request.reviewedResultDigest, channel: "background", reviewerPrincipalId: actor.userId, scope: "PROPOSAL_HEURISTIC_ONLY", businessAuthorityGranted: false } });
    if (request.operation === "activate") await wakeReviewedCalculationTx(db, actor, request.runId);
    return { activation: projection(rowSchema.parse(inserted.rows[0])), replayed: false };
  }, actor.userId);
}

/** Only an explicit reviewed preference can affect production proposals. An
 * authority change makes the preference inactive until an owner reviews again. */
export async function loadActivePlannerHeuristic(actor: CapabilityActor, workId?: string, family?: string, scope?: string) {
  if (process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED !== "1") return null;
  // Read the active owner and authority revision under the canonical
  // joint fence. Repeat after qualification on a fresh scoped transaction.
  const setting = await withTenantClientTransaction(actor.tenantId, {userId:actor.userId}, async client => {
    const revision = await lockCurrentAuthorityTx(actor, client);
    const row = await forWork(drizzle(client), actor, workId, family, scope);
    return row?.operation === "activate" && row.authority_revision === Number(revision) ? row : null;
  });
  if (!setting?.run_id) return null;
  // The release scan has no dependency on the run or tenant data. Start
  // it only after finding a live activation. Neither result is usable alone.
  const [loaded, integrity, permission] = await Promise.allSettled([
    readCapabilityRun(actor, setting.run_id), plannerCandidateEnvironmentDigest(), authority(actor),
  ]);
  if (loaded.status === "rejected") throw loaded.reason;
  if (integrity.status === "rejected") throw integrity.reason;
  if (permission.status === "rejected") throw permission.reason;
  const run = loaded.value, environment = integrity.value, decision = permission.value;
  if (!run || run.kind !== "gepa_optimize" || run.status !== "SUCCEEDED" || run.resultDigest !== setting.result_digest) throw new CapabilityEngineError("PLANNER_ACTIVE_RESULT_MISMATCH");
  const result = await checkedCandidate(run, setting.authority_revision);
  if (capabilityDigest(run.result) !== setting.result_digest || capabilityDigest(result.candidate) !== result.candidateDigest) throw new CapabilityEngineError("PLANNER_ACTIVE_DIGEST_MISMATCH");
  if (result.plannerEnvironmentDigest !== environment || decision.authorityRevision !== setting.authority_revision) return null;
  return withTenantClientTransaction(actor.tenantId, {userId:actor.userId}, async client => {
    const revision=await lockCurrentAuthorityTx(actor,client);
    if(Number(revision)!==decision.authorityRevision) throw new CapabilityEngineError("CAPABILITY_AUTHORITY_REVOKED_OR_CHANGED");
    const current = await forWork(drizzle(client), actor, workId, family, scope); if (current?.id !== setting.id || current.authority_revision !== decision.authorityRevision) return null;
    const basis = current.result_digest && await currentPlannerBasisTx(client, actor, run.id, current.result_digest);
    if (!basis) return null;
    let method = result.schema === "finnor.planner-method-evaluation.v1" ? result.candidate : null;
    if (basis === "binding_only") {
      if (!method) return null;
      method = { ...method, tool: null, methods: method.methods.filter(m => m.id === "bind_subject"),
        artifacts: method.artifacts.filter(a => a.method === "bind_subject") };
    }
    const analysis = result.schema === "finnor.planner-analysis-evaluation.v1" ? result.candidate : null;
    if (analysis && analysis.family !== family) return null;
    return { catalog: method, analysis, instruction: result.schema === "finnor.gepa-planner-candidate.v1" ? result.candidate.instruction : null, runId: run.id, candidateDigest: result.candidateDigest, activationRevision: setting.revision };
  });
}
