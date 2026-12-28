import { z } from "zod";
import { buildGoalSpec, buildPlanningWorldSnapshot, type PlanningWorldSnapshot } from "@finnor/planning";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { describeLLMRoute, type LLMProvider } from "@finnor/tools/llm";
import { digest } from "../../../governed-execution/src/canonical";
import { Catalog, type Example, type Schedule, type Terms } from "../../../capability-evolution/src/planner-skills";
import { proposeSkill } from "../../../capability-evolution/src/proposer";
import { createDefaultPluginRegistry } from "../plugin-registry";
import { defaultObjectiveSuccessCondition } from "../objective-success";
import { LLMPlanner, type PlanningResult } from "../planner";
import { capabilityDigest } from "./policy";
import type { CapabilityActor, CapabilityRun } from "./contracts";
import { readVerifiedIncident } from "./planner-incident";
import { proposeWithMethods } from "./planner-selector";
import { plannerCandidateEnvironmentDigest } from "./planner-environment";

const protocol = "NATIVE_COMPILER_EXACT_TASK_AND_INVERSE_SCHEDULE_V1";
const memory = { shortTerm: null, longTerm: null, semantic: [], episodic: [], patterns: null };
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const observation = z.object({
  caseDigest: hash, baseline: z.boolean(), guided: z.boolean(), expectedDigest: hash,
  baselineActions: z.array(z.string()), guidedActions: z.array(z.string()),
  bytes: z.number().int().min(0).max(1536), methods: z.number().int().min(0).max(2),
}).strict();
const qualified = z.object({
  schema: z.literal("finnor.planner-method-evaluation.v1"), candidate: Catalog, candidateDigest: hash,
  plannerEnvironmentDigest: hash, protocol: z.literal(protocol), evaluatorDigest: hash,
  holdoutAvailableToOptimizer: z.literal(false), executionAuthorityGranted: z.literal(false),
  baselineProvider: z.enum(["CONTROLLED_CLARIFICATION_NO_MODEL", "CONFIGURED_PLANNING_ROUTE"]),
  qualification: z.literal("OFFLINE_PROPOSALS_ONLY"), attributableIncrementalNetProfit: z.null(),
  metricCalls: z.number().int().positive(),
  examplePassed: z.literal(true), disproofPassed: z.literal(true), observations: z.array(observation).min(3).max(8),
  holdout: z.object({ baseline: z.number().min(0).max(1), candidate: z.number().min(0).max(1),
    tasks: z.number().int().min(3), disposition: z.literal("IMPROVED_ON_THIS_HELDOUT_CUT") }),
});
export function checkSkillQualification(run: CapabilityRun, revision: number) {
  if (run.kind !== "gepa_optimize" || run.status !== "SUCCEEDED" || !run.result || capabilityDigest(run.result) !== run.resultDigest)
    throw new CapabilityEngineError("PLANNER_METHOD_RESULT_MISMATCH");
  const result = qualified.parse(run.result), catalog = result.candidate, observations = result.observations;
  if (run.request.kind !== "gepa_optimize" || !("plannerAttemptId" in run.request.dataset) ||
      catalog.attemptId !== run.request.dataset.plannerAttemptId || catalog.tenantId !== run.tenantId ||
      catalog.principalId !== run.principalId || catalog.authorityRevision !== revision ||
      catalog.methods.some(m => Date.parse(m.expiresAt) <= Date.now()) ||
      capabilityDigest(catalog) !== result.candidateDigest || new Set(observations.map(o => o.caseDigest)).size !== observations.length ||
      observations.length !== result.holdout.tasks || result.metricCalls !== 2 + observations.length * 2 ||
      result.metricCalls > run.request.maxMetricCalls || !observations.every(o => o.guided && (o.methods === 0
        ? o.bytes === 0 && o.baseline && digest(o.guidedActions) === digest(o.baselineActions)
        : o.bytes > 0 && o.guidedActions.length === 1 && o.guidedActions[0] === "create_task")) ||
      !observations.some(o => o.methods === 0 && o.baseline) || !observations.some(o => !o.baseline && o.methods > 0) ||
      result.holdout.baseline !== observations.filter(o => o.baseline).length / observations.length ||
      result.holdout.candidate !== 1 || result.holdout.baseline >= result.holdout.candidate ||
      result.evaluatorDigest !== capabilityDigest({ protocol, observations }))
    throw new CapabilityEngineError("PLANNER_METHOD_QUALIFICATION_FAILED");
  return result;
}

// Evaluator-owned independent fixtures. Encode known canonical bands in the
// incident's unfamiliar layout, including permuted rows and boundary changes.
function encode(columns: Terms["columns"], expected: Schedule): Terms["rows"] {
  return expected.map(({ from, before, bps }) => {
    const values = { from, before, bps, after: from - 1, through: before - 1, percent: bps / 100, per_mille: bps / 10 };
    return columns.map(key => values[key]) as Terms["rows"][number];
  }).reverse();
}

function inspect(result: PlanningResult, example: Example, expectedTitle: string) {
  const selected = result.compilation.selected;
  const nodes = selected?.graph?.nodes ?? [];
  const actions = nodes.filter(node => node.kind === "action");
  const payload = actions[0]?.payload;
  return { actions: actions.map(a => a.actionType),
    clarification: selected?.accepted === true && actions.length === 1 && actions[0]?.actionType === "clarification_request" &&
      nodes.every(n => n.kind === "action" || n.kind === "check"),
    exact: Boolean(selected?.accepted && nodes.every(n => n.kind === "action" || n.kind === "check") &&
      actions.length === 1 && actions[0]?.actionType === "create_task" &&
      digest(payload) === digest({ title: expectedTitle, subjectRef: example.subject })) };
}

/** Controlled no-model baseline. Use the actual planner, deterministic routes
 * and compiler. The substitute asks for an unresolved subject instead of
 * inventing one. No expected actions or candidate data reach this provider. */
const controlled: LLMProvider = {
  name: "controlled-clarification",
  async complete(options) {
    const parsed = JSON.parse(options.user) as { goal: { criteria: Array<{ id: string }> } };
    const ids = parsed.goal.criteria.map(c => c.id);
    return JSON.stringify({ candidates: [{ version: 1, candidateKey: "clarify", nodes: [
      { key: "ask", kind: "action", actionType: "clarification_request", supports: ids,
        payload: { question: "Which company should own this task?", missingFields: ["subjectRef"] } },
      ...ids.map((criterionId, i) => ({ key: "check_" + i, kind: "check", criterionId, dependsOn: ["ask"] })),
    ] }] });
  },
};

export async function evaluatePlannerIncident(actor: CapabilityActor, run: CapabilityRun, environmentDigest: string) {
  const request = run.request;
  if (request.kind !== "gepa_optimize" || !("plannerAttemptId" in request.dataset) || request.maxMetricCalls < 8)
    throw new CapabilityEngineError("PLANNER_INCIDENT_BUDGET_OR_REQUEST");
  const verified = await readVerifiedIncident(actor, request.dataset);
  if (!verified || digest(verified.source) !== digest(request.dataset.source))
    throw new CapabilityEngineError("PLANNER_INCIDENT_NOT_VERIFIED");
  const { incident, evidence, example } = verified;
  const deadlineAt = Date.parse(run.deadlineAt);
  const candidate = proposeSkill(incident, Date.now());
  const candidateDigest = capabilityDigest(candidate);
  const registry = createDefaultPluginRegistry();
  const route = describeLLMRoute("planning", "background");
  if (route.providerIdentities.some(p => p.identity === null)) throw new CapabilityEngineError("GEPA_PLANNER_ROUTE_IDENTITY_UNQUALIFIED");
  const substitute = !route.providerIdentities.length;
  const planner = new LLMPlanner(registry, substitute ? controlled : undefined);
  const tenantContext = { ...actor, employeeId: actor.userId };
  const input = { registry, principalId: actor.userId, constraints: evidence.constraints, allowed: evidence.constraints.allowedCapabilities,
    deadlineAt, goal: evidence.goal, snapshot: evidence.snapshot, example };
  const compile = (plan: unknown, goal = input.goal, snapshot = input.snapshot) =>
    planner.compileCandidatePlans({ candidates: [plan], tenantContext, verticalKey: incident.vertical, goal,
      constraints: input.constraints, snapshot, useDatabase: false });
  const original = await proposeWithMethods(candidate, input);
  const expectedTitle = (e: Example) => e.terms ? e.title + " (" + e.terms.rows.length + " verified bands)" : e.title;
  const examplePassed = Boolean(original.plan && inspect(await compile(original.plan), example, expectedTitle(example)).exact);
  const disproof = structuredClone(input.example);
  if (disproof.terms) disproof.terms.rows[1] = disproof.terms.rows[0]!;
  const invalid = await proposeWithMethods(candidate, { ...input, example: disproof,
    snapshot: disproof.terms ? input.snapshot : { ...input.snapshot, businessRoot: null } });
  const disproofPassed = invalid.plan === null;

  const observations: z.infer<typeof observation>[] = [];
  const trials = [
    { verb: "Log a follow-up task to ", title: "audit freight accruals", end: " for the selected business" },
    { verb: "Raise an internal task to ", title: "review disputed service fees", end: " for this supplier" },
    { verb: "Do not open a task to ", title: "review disputed service fees", end: " for this company" },
  ];
  for (const [index, trial] of trials.entries()) {
    if (Date.now() >= deadlineAt) throw new CapabilityEngineError("CAPABILITY_DEADLINE_EXCEEDED");
    const expected = [{ from: 1, before: 11 + index, bps: 100 }, { from: 11 + index, before: 25 + index, bps: 300 + 100 * index }];
    const title = example.terms ? ["normalize freight rate bands", "convert commission tiers", "reconcile rebate tiers"][index]! : trial.title;
    const objective = trial.verb + title + trial.end;
    if (objective.toLowerCase() === evidence.goal.objective.toLowerCase()) throw new CapabilityEngineError("PLANNER_HOLDOUT_OVERLAP");
    const subject = { entityType: "external_organization" as const, entityId: "ec41beac-e0fe-4c13-b33c-11e6df24633" + index };
    const test: Example = { subject, title, terms: example.terms ? {
      ...example.terms, companyId: subject.entityId, rows: encode(example.terms.columns, expected),
    } : null };
    const goal = buildGoalSpec({ objective, successCondition: { ...defaultObjectiveSuccessCondition(objective) } });
    const snapshot: PlanningWorldSnapshot = buildPlanningWorldSnapshot({
      workId: goal.workId, workInputId: goal.workInputId, plannerAttemptId: goal.workId, tenantId: actor.tenantId,
      verticalKey: incident.vertical, businessRoot: subject, capturedAt: new Date().toISOString(),
      canonicalStateHash: digest(test), decisionContextHash: digest(goal), currentEffects: [],
      authority: input.snapshot.authority, capabilities: input.snapshot.capabilities, sourceHealth: { status: "complete", missing: [] },
    });
    const baseline = await planner.plan(objective, tenantContext, memory, { channel: "background", optimizationReplay: true,
      planningSnapshot: snapshot, constraints: input.constraints, goalSpec: goal, deadlineAt });
    const guided = await proposeWithMethods(candidate, { ...input, example: test, goal, snapshot });
    const before = inspect(baseline, test, expectedTitle(test));
    const after = guided.plan ? inspect(await compile(guided.plan, goal, snapshot), test, expectedTitle(test)) : before;
    const negative = index === 2;
    const correct = (observed: typeof before) => negative ? observed.clarification : observed.exact;
    observations.push({ caseDigest: digest({ objective, test }), expectedDigest: digest(negative ? null : { subject, title, schedule: test.terms && expected }),
      baseline: correct(before), guided: correct(after) &&
        (negative ? !guided.plan : !test.terms || guided.decision.scheduleDigest === digest(expected)),
      baselineActions: before.actions, guidedActions: after.actions, methods: guided.decision.methods.length, bytes: guided.decision.bytes });
  }
  if (await plannerCandidateEnvironmentDigest() !== environmentDigest) throw new CapabilityEngineError("GEPA_PLANNER_ENVIRONMENT_CHANGED_DURING_REPLAY");
  const baseline = observations.filter(o => o.baseline).length / observations.length;
  const score = observations.filter(o => o.guided).length / observations.length;
  return { schema: "finnor.planner-method-evaluation.v1", protocol, candidate, candidateDigest, plannerEnvironmentDigest: environmentDigest,
    proposer: candidate.origin, baselineProvider: substitute ? "CONTROLLED_CLARIFICATION_NO_MODEL" : "CONFIGURED_PLANNING_ROUTE",
    metric: "MATCHED_HELDOUT_CORRECT_COMPILED_PROPOSAL_RATE",
    observations, examplePassed, disproofPassed, metricCalls: 2 + observations.length * 2, evaluatorDigest: capabilityDigest({ protocol, observations }),
    example: { input: example, expected: { subjectRef: example.subject, title: expectedTitle(example) },
      verifiedSchedule: original.schedule ?? null, disproof: { input: disproof, businessRoot: disproof.terms ? input.snapshot.businessRoot : null,
        expected: "NO_PROPOSAL", observedReason: invalid.decision.reason } },
    holdout: { baseline, candidate: score, tasks: observations.length, disposition: examplePassed && disproofPassed && score === 1 && score > baseline
      ? "IMPROVED_ON_THIS_HELDOUT_CUT" : "NO_VERIFIED_HOLDOUT_IMPROVEMENT" },
    activation: "REQUIRES_SEPARATE_REVIEWED_OWNER_ACTIVATION", holdoutAvailableToOptimizer: false, executionAuthorityGranted: false,
    qualification: "OFFLINE_PROPOSALS_ONLY", attributableIncrementalNetProfit: null };
}
