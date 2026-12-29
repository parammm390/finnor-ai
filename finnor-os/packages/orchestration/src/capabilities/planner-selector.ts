import type { ConstraintSet, GoalSpec, PlanningWorldSnapshot, CandidatePlan } from "@finnor/planning";
import { digest } from "../../../governed-execution/src/canonical";
import { Catalog, Example, Schedule, Terms, schemaDigest, taskIntent } from "../../../capability-evolution/src/planner-skills";
import { runPlannerMethodProcess } from "../../../capability-evolution/src/search-process";
import { verifyMethodOutput } from "../../../capability-evolution/src/planner-verifier";
import type { PluginRegistry } from "../plugin-registry";
import compatibility from "./planner-skill-catalog.json";

export interface SelectionInput {
  goal: GoalSpec;
  constraints: ConstraintSet;
  snapshot: PlanningWorldSnapshot;
  principalId: string;
  example: Example;
  registry: PluginRegistry;
  allowed: readonly string[];
  failure?: string;
  availableBytes?: number;
  deadlineAt: number;
  signal?: AbortSignal;
}

export interface MethodDecision {
  reason: string;
  methods: Array<{ id: string; version: string; score: number }>;
  bytes: number;
  activationRevision?: number;
  runId?: string;
  scheduleDigest?: string;
  family?: string;
  scope?: string;
  answerDigest?: string;
  sourceVersionId?: string;
  sourceDocumentId?: string;
  authorityRevision?: number;
  expiresAt?: string;
}

export const noMethod = (reason: string): MethodDecision => ({ reason, methods: [], bytes: 0 });

export function actionDigest(registry: PluginRegistry) {
  const schema = registry.resolve("create_task")?.payloadSchemas?.create_task;
  if (!schema) return null;
  const current = schemaDigest(schema);
  return current === compatibility.actions.create_task ? current : null;
}

/** Pure selection is also used by the offline evaluator. There is deliberately
 * no catalog parameter on PlannerOptions. Live admission is owned by activation. */
export function selectMethods(catalog: Catalog, input: SelectionInput, now = Date.now()): MethodDecision {
  const { goal, snapshot, constraints, example, principalId } = input;
  const task = taskIntent(goal.objective);
  if (!task || goal.explicitNonGoals.length || task.title !== example.title) return noMethod("NO_SINGLE_TASK");
  if (catalog.tenantId !== snapshot.tenantId || catalog.tenantId !== constraints.tenantId ||
      catalog.principalId !== principalId || snapshot.authority.employeeId !== principalId ||
      catalog.vertical !== snapshot.verticalKey || catalog.vertical !== constraints.verticalKey ||
      catalog.authorityRevision !== snapshot.authority.revision || catalog.authorityRevision !== constraints.authorityRevision ||
      goal.workId !== snapshot.workId || goal.workInputId !== snapshot.workInputId) return noMethod("SCOPE_CHANGED");
  if (snapshot.businessRoot?.entityType !== example.subject.entityType || snapshot.businessRoot.entityId !== example.subject.entityId ||
      snapshot.sourceHealth.status !== "complete" || snapshot.currentEffects.length || snapshot.outstandingEffects.length)
    return noMethod("UNVERIFIED_CONTEXT");
  if (!Number.isFinite(input.deadlineAt) || now >= input.deadlineAt || input.signal?.aborted ||
      (goal.deadline && Date.parse(goal.deadline) <= now) || constraints.budgets.maxActions < 1 ||
      constraints.budgets.maxNodes < goal.criteria.length + 1 || constraints.budgets.maxCandidates < 1)
    return noMethod("BUDGET");
  const action = snapshot.capabilities.find(c => c.kind === "action" && c.capability === "create_task");
  if (!action?.modelProposable || !action.available || action.health !== "available" || action.externalSideEffect ||
      !input.allowed.includes(action.capability) || !constraints.allowedCapabilities.includes(action.capability) ||
      constraints.humanOnlyCapabilities.includes(action.capability) || constraints.prohibitedCapabilities.includes(action.capability) ||
      actionDigest(input.registry) !== catalog.actionSchemaDigest) return noMethod("CONTRACT_UNAVAILABLE");
  if (task.schedule && (schemaDigest(Terms) !== compatibility.operations.canonical_volume_schedule.input ||
      schemaDigest(Schedule) !== compatibility.operations.canonical_volume_schedule.output)) return noMethod("TOOL_CONTRACT_CHANGED");
  if (task.schedule && (!catalog.tool || !example.terms || example.subject.entityId !== example.terms.companyId ||
      digest(catalog.tool.columns) !== digest(example.terms.columns))) return noMethod("NO_COMPATIBLE_OPERATION");
  if (!task.schedule && example.terms) return noMethod("UNREQUESTED_SOURCE");

  const needed = new Set(task.schedule ? ["bind_subject", "reconcile_terms"] : ["bind_subject"]);
  const ranked = catalog.methods.filter(m => needed.has(m.id) && Date.parse(m.expiresAt) > now &&
    m.allowedActions.includes("create_task")).map(m => ({
      id: m.id, version: m.version,
      score: (m.id === "bind_subject" ? 2 : 3) +
        (input.failure === (m.id === "bind_subject" ? "PAYLOAD_SCHEMA_INVALID" : "UNKNOWN_CAPABILITY") ? 2 : 0),
    })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const methods = ranked.filter(m => needed.delete(m.id));
  if (needed.size || methods.length > 2) return noMethod("INCOMPLETE_OR_EXPIRED");
  // Budget the whole UTF-8 projection including the typed program. No Markdown
  // or source rows enter the prompt or crowd out the model's required context.
  const bytes = Buffer.byteLength(JSON.stringify({ methods, program: task.schedule ? catalog.tool!.program : null,
    action: action.capability, task: example }));
  if (!Number.isFinite(input.availableBytes ?? 1536) || bytes > Math.min(input.availableBytes ?? 1536,1536)) return noMethod("CONTEXT_BUDGET");
  return { methods, reason: "COVERS_REQUESTED_INPUTS", bytes, authorityRevision: catalog.authorityRevision,
    expiresAt: catalog.methods.map(m => m.expiresAt).sort()[0]! };
}

export async function proposeWithMethods(catalog: Catalog, input: SelectionInput): Promise<{
  decision: MethodDecision; plan: CandidatePlan | null; schedule?: Schedule | null;
}> {
  const decision = selectMethods(catalog, input);
  if (!decision.methods.length) return { decision, plan: null };
  const { goal, example } = input;
  const output = await runPlannerMethodProcess(example, example.terms ? catalog.tool!.program : null, input.deadlineAt, input.signal);
  const verified = verifyMethodOutput(example, output);
  if (!verified) return { decision: noMethod("SEMANTIC_CHECK_FAILED"), plan: null };
  const { subjectRef, title, schedule } = verified;
  // Do not disclose the private document or rate values into the task.
  if (schedule) decision.scheduleDigest = digest(schedule);
  const payload = { subjectRef, title: schedule ? title + " (" + schedule.length + " verified bands)" : title };
  const plan: CandidatePlan = { version: 1, candidateKey: "reviewed-company-task", nodes: [
    { kind: "action", key: "task", actionType: "create_task", payload, supports: goal.criteria.map(c => c.id) },
    ...goal.criteria.map((c, i) => ({ kind: "check" as const, key: "verify_" + i, criterionId: c.id, dependsOn: ["task"] })),
  ] };
  return { decision, plan, schedule };
}
