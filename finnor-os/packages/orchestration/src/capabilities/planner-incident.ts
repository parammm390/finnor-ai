import { sql } from "drizzle-orm";
import { z } from "zod";
import { createHash } from "node:crypto";
import { withTenant, transactionClient } from "@finnor/db";
import { canExerciseAuthorityBatchTx, lockCurrentAuthorityTx } from "@finnor/authority";
import { CandidatePlanSchema, type ConstraintSet, type GoalSpec, type PlanningWorldSnapshot, type PlanCompilationResult } from "@finnor/planning";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import { wakeDocumentReadable } from "../../../private-equity/src/economic-orchestration/document-wake";
import { Example, Terms, Subject, taskIntent, type Incident } from "../../../capability-evolution/src/planner-skills";
import { effectiveInteractionTargets, interactionBusinessRoot } from "../interaction-context";
import { createDefaultPluginRegistry } from "../plugin-registry";
import { actionDigest } from "./planner-selector";
import { capabilityDigest } from "./policy";
import { createCapabilityRun } from "./repository";
import type { CapabilityActor, PlannerIncidentSource } from "./contracts";

export interface PlanningEvidence {
  goal: GoalSpec; constraints: ConstraintSet; snapshot: PlanningWorldSnapshot;
  candidates: unknown[]; compilation: PlanCompilationResult & { methodDecision?: { reason: string } };
}
type Binding = Omit<PlannerIncidentSource, "source">;

/** A capability miss is a finding of the real compiler on this request. An
 * authorization refusal, unattested model feedback or rejected credential
 * never supplies a training example. */
export function diagnosedFailure(evidence: PlanningEvidence): Incident["failure"] | null {
  const { compilation, candidates, snapshot, constraints, goal } = evidence;
  const intent = taskIntent(goal.objective);
  if (!intent || compilation.selected !== null || goal.explicitNonGoals.length || snapshot.currentEffects.length ||
      snapshot.outstandingEffects.length || (goal.deadline && Date.parse(goal.deadline) <= Date.now()) ||
      !constraints.allowedCapabilities.includes("create_task") || constraints.prohibitedCapabilities.includes("create_task") ||
      constraints.humanOnlyCapabilities.includes("create_task") || !constraints.budgets.maxActions ||
      !snapshot.capabilities.some(c => c.capability === "create_task" && c.modelProposable && c.available && c.health === "available"))
    return null;
  if (candidates.length === 0 && compilation.candidates.length === 0 &&
      compilation.methodDecision?.reason === "NO_MODEL_UNRESOLVED_TASK") {
    if (!intent.schedule) return "NO_MODEL_TASK_BINDING";
    return snapshot.capabilities.some(c => c.capability === "canonical_volume_schedule") ? null : "NO_MODEL_SCHEDULE_OPERATION";
  }
  if (candidates.length !== 1 || compilation.candidates.length !== 1) return null;
  const rejected = compilation.candidates[0]!;
  const parsed = CandidatePlanSchema.safeParse(candidates[0]);
  if (!parsed.success || rejected.accepted || parsed.data.candidateKey !== rejected.candidateKey) return null;
  const actions = parsed.data.nodes.filter(n => n.kind === "action");
  if (actions.length !== 1) return null;
  const action = actions[0]!;
  const unknown = intent.schedule && /^(normalize|reconcile|canonicalize)_(volume|tiered|rate)_(terms|bands|schedule)$/.test(action.actionType) &&
    !snapshot.capabilities.some(c => c.capability === action.actionType);
  const allowedCodes = ["PAYLOAD_SCHEMA_INVALID", "UNGROUNDED_REFERENCE", "COMPLETION_COVERAGE_MISSING",
    ...(unknown ? ["UNKNOWN_CAPABILITY", "CAPABILITY_NOT_ALLOWED", "INTEGRATION_UNAVAILABLE"] : [])];
  if (rejected.violations.some(v => !allowedCodes.includes(v.code))) return null;
  const failed = (code: string) => rejected.violations.some(v => v.code === code && v.nodeKey === action.key);
  if (unknown && failed("UNKNOWN_CAPABILITY")) return "UNKNOWN_SCHEDULE_OPERATION";
  if (!intent.schedule && action.actionType === "create_task" && failed("PAYLOAD_SCHEMA_INVALID") &&
      action.payload.title === intent.title && Object.keys(action.payload).length === 1) return "MISSING_TASK_SUBJECT";
  return null;
}

/** Re-resolve the exact input, subject and (only if requested) one document
 * head. A typed document supplies numbers and units, never instructions. */
export async function readMethodInput(actor: CapabilityActor, binding: Binding, objective: string, revision: number) {
  const intent = taskIntent(objective);
  if (!intent || actor.role !== "owner" || actor.employeeId && actor.employeeId !== actor.userId) return null;
  const { tenantId, userId } = actor;
  return withTenant(tenantId, async db => {
    const client = transactionClient(db);
    if (Number(await lockCurrentAuthorityTx(actor, client)) !== revision) return null;
    const rows = await db.execute(sql`SELECT i.context_snapshot FROM finnor_os.work_inputs i
      JOIN finnor_os.works w ON w.tenant_id=i.tenant_id AND w.id=i.work_id
      JOIN finnor_os.work_planner_attempts a ON a.tenant_id=i.tenant_id AND a.work_id=w.id AND a.work_input_id=i.id
      WHERE i.tenant_id=${tenantId}::uuid AND w.id=${binding.workId}::uuid AND i.id=${binding.workInputId}::uuid
        AND a.id=${binding.plannerAttemptId}::uuid AND i.created_by=${userId}::uuid
        AND coalesce(w.current_owner_id,w.created_by)=${userId}::uuid AND btrim(i.instruction_text)=${objective}
        AND i.id=finnor_os.current_work_input_id(i.tenant_id,i.work_id) AND w.status NOT IN ('completed','cancelled')`);
    const context = OperatingInteractionContextSchema.safeParse(rows.rows[0]?.context_snapshot);
    if (!context.success) return null;
    const selection = effectiveInteractionTargets(context.data);
    const subject = Subject.safeParse(interactionBusinessRoot(context.data));
    if (!subject.success || context.data.excludedEntities.some(ref => ref.entityId === subject.data.entityId) ||
        selection.some(ref => ref.entityType !== "document" && ref.entityId !== subject.data.entityId)) return null;
    const company = subject.data.entityId;
    const documents = selection.filter(t => t.entityType === "document");
    if (documents.length !== (intent.schedule ? 1 : 0)) return null;
    const documentId = documents[0]?.entityId;
    const resources = [{ type: "work", id: binding.workId }, { type: "external_organization", id: company }];
    const checks = await canExerciseAuthorityBatchTx(actor, [
      { operation: "action", capability: "action:create_task", risk: "medium", resources, workId: binding.workId },
      { operation: "query", capability: "query:pe_world_state", risk: "low", workId: binding.workId,
        resources: [...resources, ...(documentId ? [{ type: "document", id: documentId }] : [])] },
    ], client);
    if (!checks.every(Boolean)) return null;
    const org = await db.execute(sql`SELECT active AS valid FROM finnor_os.external_organizations
      WHERE tenant_id=${tenantId}::uuid AND id=${company}::uuid`);
    if (!org.rows[0]?.valid) return null;
    let terms: Terms | null = null, source: PlannerIncidentSource["source"] = null;
    if (documentId) {
      const head = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
      const result = await db.execute(sql`SELECT v.id, v.byte_sha256, c.bytes FROM finnor_os.documents d
        JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
        JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
        JOIN finnor_os.document_version_contents c ON c.tenant_id=d.tenant_id AND c.version_id=v.id
        WHERE ${wakeDocumentReadable(tenantId, documentId, userId, head, head)}
          AND h.kind='current' AND h.head_key='default' AND c.media_type='application/json' AND octet_length(c.bytes)<=4096`);
      const row = result.rows[0];
      if (result.rows.length !== 1 || !row || createHash("sha256").update(row.bytes as Buffer).digest("hex") !== row.byte_sha256) return null;
      terms = Terms.parse(JSON.parse((row.bytes as Buffer).toString("utf8")));
      if (terms.companyId !== company) return null;
      source = { documentId, versionId: z.uuid().parse(row.id) };
    }
    return { example: Example.parse({ subject: subject.data, title: intent.title, terms }), source };
  }, userId);
}

export async function readVerifiedIncident(actor: CapabilityActor, binding: Binding) {
  const evidence = await withTenant(actor.tenantId, async db => {
    const row = (await db.execute(sql`SELECT a.goal_spec AS goal, a.constraint_set AS constraints, a.planning_snapshot AS snapshot,
      a.candidate_plans AS candidates, a.compilation_result AS compilation FROM finnor_os.work_planner_attempts a
      JOIN finnor_os.work_inputs i ON i.tenant_id=a.tenant_id AND i.id=a.work_input_id AND i.work_id=a.work_id
      WHERE a.id=${binding.plannerAttemptId}::uuid AND a.work_id=${binding.workId}::uuid AND a.tenant_id=${actor.tenantId}::uuid
        AND a.work_input_id=${binding.workInputId}::uuid AND i.created_by=${actor.userId}::uuid
        AND a.compilation_result->'selected'='null'::jsonb AND a.selected_plan_revision_id IS NULL`)).rows[0];
    return row as unknown as PlanningEvidence | undefined;
  }, actor.userId);
  if (!evidence) return null;
  const { goal, snapshot, constraints } = evidence;
  const failure = diagnosedFailure(evidence), revision = snapshot.authority.revision;
  if (!failure || revision == null || constraints.authorityRevision !== revision || snapshot.authority.employeeId !== actor.userId ||
      snapshot.tenantId !== actor.tenantId || snapshot.workId !== binding.workId || snapshot.workInputId !== binding.workInputId ||
      snapshot.plannerAttemptId !== binding.plannerAttemptId || goal.workId !== binding.workId || goal.workInputId !== binding.workInputId ||
      (snapshot.verticalKey !== "private_equity" && snapshot.verticalKey !== "none") || snapshot.sourceHealth.status !== "complete") return null;
  const input = await readMethodInput(actor, binding, goal.objective, revision);
  const actionSchemaDigest = actionDigest(createDefaultPluginRegistry());
  if (!input || !actionSchemaDigest || snapshot.businessRoot?.entityId !== input.example.subject.entityId) return null;
  const incident: Incident = { tenantId: actor.tenantId, principalId: actor.userId, authorityRevision: revision,
    attemptId: binding.plannerAttemptId, incidentDigest: capabilityDigest({ evidence, input }), actionSchemaDigest,
    vertical: snapshot.verticalKey, failure, columns: input.example.terms?.columns ?? null };
  return { incident, evidence, ...input };
}

export async function discoverPlannerGap(actor: CapabilityActor, binding: Binding) {
  const verified = await readVerifiedIncident(actor, binding);
  if (!verified) return null;
  const result = await createCapabilityRun(actor, { kind: "gepa_optimize", dataset: { ...binding, source: verified.source },
    idempotencyKey: "planner-gap:" + binding.workInputId + ":" + verified.incident.failure, timeoutMs: 60_000, maxMetricCalls: 16 });
  return result.run.id;
}
