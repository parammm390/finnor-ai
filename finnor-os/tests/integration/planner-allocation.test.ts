import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { actor, tenantId, userId } from "./planner-native-fixture";
import { admit, prepare, revision } from "./planner-review-fixture";
import { changePlannerActivation } from "../../packages/orchestration/src/capabilities/planner-activation";
import { selectPlanRevision } from "../../packages/orchestration/src/plan-runtime";
import { executeTenantOperationalQuery } from "../../packages/orchestration/src/operational-query-runtime";
import { AnalysisQuerySchema } from "../../packages/shared-types/src/operational-queries";
import { operationalQueryPresentation } from "../../packages/shared-types/src/operational-query-presentation";

const dock = {
  schema: "finnor.decision-facts.v1",
  day: "2034-05-26",
  currency: "EUR",
  resources: [
    { id: "Berths", units: 4 },
    { id: "Tugs", units: 3 },
  ],
  projects: [
    { id: "Longhaul", costMinor: 4, contributionMinor: 23, uses: [4, 2] },
    { id: "Feeder", costMinor: 2, contributionMinor: 14, uses: [2, 2] },
    { id: "Shuttle", costMinor: 2, contributionMinor: 10, uses: [2, 1] },
  ],
};

it("learns from shipping, allocates two scarce resources in a different market and respects withdrawal", async () => {
  await admit("Choose the most profitable combination within both limits.", dock);
  const task = "Which mix gives the highest net contribution under all resource caps?";
  const records = {
    ...dock,
    resources: [
      { id: "Crew", units: 6 },
      { id: "Fuel", units: 4 },
      { id: "Space", units: 5 },
    ],
    projects: [
      { id: "Rig", costMinor: 5, contributionMinor: 35, uses: [6, 3, 4] },
      { id: "Stage", costMinor: 2, contributionMinor: 17, uses: [3, 2, 2] },
      { id: "Sound", costMinor: 4, contributionMinor: 21, uses: [3, 1, 2] },
      { id: "Grid", costMinor: 1, contributionMinor: 14, uses: [1, 1, 1] },
    ],
  };
  const current = await prepare(task, records);
  for (const [text, doc] of [
    ["Never " + task, records],
    ['"' + task + '"', records],
    [task, { ...records, method: "/etc/passwd" }],
    ["Choose the best mix to maximize gross revenue under all resource caps.", records],
  ] as const) {
    expect((await (await prepare(text, doc)).plan()).compilation.methodDecision?.methods ?? []).toHaveLength(0);
  }
  expect((await current.plan(true)).compilation.methodDecision).toBeUndefined();
  expect((await current.plan(false, 16)).compilation.methodDecision?.reason).toBe("CONTEXT_BUDGET");
  const planning = await current.plan();
  expect(planning.compilation.methodDecision?.reason).toBe("REVIEWED_ANALYSIS");
  const request = AnalysisQuerySchema.parse(
    planning.compilation.selected?.graph?.nodes.find((n) => n.kind === "query")?.request,
  );
  await selectPlanRevision({ planning, tenantContext: actor, ...current.binding });
  const dispatch = () =>
    executeTenantOperationalQuery(tenantId, request, { ...current.binding, userId, employeeId: userId });
  const receipt = await dispatch();
  if (receipt.intent !== "reviewed_analysis_v1") throw Error("missing readback");
  expect(receipt.execution?.status).toBe("succeeded");
  expect(receipt.data.decision).toMatchObject({
    bestNow: { selected: ["Sound", "Stage"], netMinor: "32" },
    outlayMinor: "6",
    allocation: {
      runnerUp: { selected: ["Rig"], netMinor: "30" },
      expansion: {
        resource: "Crew",
        extra: 1,
        proposal: { selected: ["Grid", "Sound", "Stage"], netMinor: "45" },
        upsideBeforeFeeMinor: "13",
      },
    },
    verifiedCashMinor: null,
    recognizedProfitMinor: null,
  });
  expect(operationalQueryPresentation(receipt).summary).toContain("1 more unit of Crew");
  await changePlannerActivation(actor, {
    operation: "disable",
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
    reviewNote: "Retire the portfolio method after this independent review.",
  });
  await expect(dispatch()).rejects.toThrow(/WITHDRAWN/);
  expect((await current.plan()).compilation.methodDecision?.methods ?? []).toHaveLength(0);
}, 120_000);
