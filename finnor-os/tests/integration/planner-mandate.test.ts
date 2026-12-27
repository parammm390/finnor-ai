import { expect, it } from "vitest";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { createDefaultPluginRegistry, FinnorOrchestrator } from "@finnor/orchestration";
import { resolveInstructionRoute } from "../../packages/orchestration/src/instruction-routing";
import { startWorkObjective } from "../../packages/orchestration/src/objective-loop";
import {
  inspectCurrentObjectiveSuccessState,
  evaluateObjectiveSuccessCondition,
} from "../../packages/orchestration/src/objective-success";
import { rollingEnd, profitTarget } from "../../packages/orchestration/src/profit-objective";
import { actor, database, tenantId, userId } from "./planner-native-fixture";
import { admit, document, planner, report } from "./planner-review-fixture";

const mandate =
  "Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.";
const future = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
const span = (a: number, b: number) => ({ from: future(a).slice(0, 10), through: future(b).slice(0, 10) });
const profile = (opportunity: unknown) => ({
  schema: "finnor.profit-planning.v1",
  ownerId: userId,
  expiresAt: future(40),
  asOf: future(0),
  reportingEntityId: "Group",
  mandateId: null,
  scope: "portfolio",
  currency: "USD",
  nextFiscalYear: null,
  baselineNetProfitMinor: "900000000",
  comparator: "MATCHED_BUSINESS_AS_USUAL",
  incrementalCosts: "ALL_INCLUDING_PROGRAMME_AND_REVERSALS",
  cashMinor: "9200000",
  liquidityFloorMinor: "200000",
  commitments: [{ dueAt: future(2), amountMinor: "5000" }],
  approvalLimitMinor: "4000000",
  reservedDecisions: ["sell"],
  alternatives: [
    {
      id: "Renew",
      additionalEarningsMinor: "100000",
      incrementalCostMinor: "1500",
      peakCashRequiredMinor: "4860",
      decision: "extend",
    },
  ],
  investigations: [],
  opportunity,
});

it("keeps the same trillion-dollar Work open after an admitted investigation and independent outcome check", async () => {
  const facts = {
    schema: "finnor.decision-facts.v1",
    currency: "USD",
    horizon: span(1, 30),
    choices: [
      {
        id: "Bundle",
        durationDays: 3,
        contributionMinor: 20300,
        costMinor: 100,
        requirements: [span(2, 10), span(11, 16)],
      },
      { id: "Pass", durationDays: 1, contributionMinor: 19800, costMinor: 350, requirements: [span(3, 8)] },
    ],
  };
  await admit(mandate, profile(facts));
  await configureAgentProfile(tenantId, createDefaultPluginRegistry(), {
    key: "financial-investigation",
    name: "Read an authorized opportunity",
    actor,
    capabilityGrants: [
      { kind: "query", capability: "query:reviewed_analysis_v1" },
      { kind: "check", capability: "check:objective_success" },
    ],
    autonomyLimits: { maxActions: 1, maxQueries: 8, maxReplans: 4, maxPlannerCalls: 5, maxWallClockMs: 120000 },
  });
  const changed = structuredClone(facts);
  changed.choices[0]!.requirements[0] = span(1, 13);
  const doc = await document(profile(changed));
  const activeContext = {
    version: 1,
    capturedAt: future(0),
    source: "text",
    selectedEntities: [{ entityType: "document", entityId: doc }],
    excludedEntities: [],
    filters: [],
    surface: { id: "world", route: "/centropy", spatialState: "detail" },
  };
  const route = await resolveInstructionRoute({
    ctx: actor,
    instruction: mandate,
    activeContext,
    fastReadDecision: { route: "planner", reason: "unsupported" },
  });
  expect(route.route).toBe("OBJECTIVE");
  const work = await startWorkObjective(mandate, actor, {
    activeContext,
    maxQueries: 8,
    maxSteps: 6,
    maxActions: 0,
    deferInitialIteration: true,
  });
  const runtime = new FinnorOrchestrator({ planner });
  const outcomes = [await runtime.runObjectiveIteration({ tenantId, ...work })];
  const inspect = async () =>
    (
      await database.admin.query(
        `SELECT l.state,l.reason,l.objective,l.success_condition,l.deadline_at,i.created_at,i.instruction_text
    FROM finnor_os.work_objective_loops l JOIN finnor_os.work_inputs i ON i.work_id=l.work_id AND i.tenant_id=l.tenant_id
    WHERE l.work_id=$1 AND l.id=$2`,
        [work.workId, work.objectiveLoopId],
      )
    ).rows[0];
  const saved = await inspect();
  const receipts = (
    await database.admin.query(
      "SELECT status,result_summary FROM finnor_os.work_query_executions WHERE work_id=$1 AND intent='reviewed_analysis_v1'",
      [work.workId],
    )
  ).rows;
  const plans = (
    await database.admin.query(
      "SELECT validation->'profitAssessment' AS profit,validation->'methodDecision' AS pin FROM finnor_os.work_plan_revisions WHERE work_id=$1",
      [work.workId],
    )
  ).rows;
  expect(saved.objective).toBe(mandate);
  expect(saved.instruction_text).toBe(mandate);
  expect(saved.deadline_at).toEqual(rollingEnd(profitTarget(mandate)!, saved.created_at));
  expect(saved.success_condition.criteria).toContainEqual({ kind: "independently_attributed_net_profit" });
  expect(receipts, JSON.stringify({ saved, plans, outcomes })).toHaveLength(1);
  expect(receipts[0]).toMatchObject({
    status: "succeeded",
    result_summary: { recommendation: "ACT", recognizedProfitMinor: null, verifiedCashMinor: null },
  });
  expect(plans[0].profit).toMatchObject({
    bestId: "Renew",
    projectedGapMinor: "99999999901500",
    recognizedProfitMinor: null,
  });
  const check = await evaluateObjectiveSuccessCondition({
    tenantId,
    workId: work.workId,
    loopId: work.objectiveLoopId,
    stepNumber: 1,
    condition: saved.success_condition,
    inspection: await inspectCurrentObjectiveSuccessState(tenantId, work.workId, work.objectiveLoopId),
    evidence: [],
  });
  expect(check.state).toBe("unsatisfied");
  // A process restart must not mistake the decision receipt for an outcome.
  outcomes.push(await new FinnorOrchestrator({ planner }).runObjectiveIteration({ tenantId, ...work }));
  const reopened = await inspect();
  expect(reopened.state).not.toBe("completed");
  expect(reopened.deadline_at).toEqual(saved.deadline_at);
  report({ kind: "mandate", route, work, outcomes, saved, reopened, plans, receipts, independentOutcome: check.state });
}, 120_000);
