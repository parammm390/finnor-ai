import { randomUUID, randomInt } from "node:crypto";
import { expect, it } from "vitest";
import { actor, tenantId, userId, database, nativeInput } from "./planner-native-fixture";
import { admit, prepare, revision, report, planner } from "./planner-review-fixture";
import { changePlannerActivation } from "../../packages/orchestration/src/capabilities/planner-activation";
import { selectPlanRevision } from "../../packages/orchestration/src/plan-runtime";
import { executeTenantOperationalQuery } from "../../packages/orchestration/src/operational-query-runtime";
import { AnalysisQuerySchema } from "../../packages/shared-types/src/operational-queries";
import { operationalQueryPresentation } from "../../packages/shared-types/src/operational-query-presentation";
import { appendDocumentVersion } from "@finnor/data-platform";
import { PolicyResult } from "../../packages/shared-types/src/decision";
const mandate =
  "Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.";
const day = (n: number) => new Date(Date.now() + 86400000 * n).toISOString().slice(0, 10);
const header = { schema: "finnor.decision-facts.v1", currency: "USD", day: day(10) };
const incident = {
  ...header,
  cashLimitMinor: 250,
  floorMinor: -50,
  states: [
    { id: "Rush", weightBps: 4000 },
    { id: "Quiet", weightBps: 6000 },
  ],
  strategies: [
    { id: "Express", costMinor: 150, expiresOn: day(13), contributionMinor: [450, 20] },
    { id: "Standard", costMinor: 40, expiresOn: day(14), contributionMinor: [75, 92] },
  ],
  probes: [{ id: "Survey", feeMinor: 25, delayDays: 1, yes: ["Rush"] }],
};
const task = "Which capacity plan has the greatest expected net contribution under uncertainty?";
const resources = {
  ...header,
  resources: [{ id: "Crew", units: 6 }],
  projects: [
    { id: "Full", costMinor: 5, contributionMinor: 100, uses: [6] },
    { id: "Small", costMinor: 3, contributionMinor: 63, uses: [4] },
  ],
};
function profile(opportunity: unknown) {
  return {
    schema: "finnor.profit-planning.v1",
    ownerId: userId,
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    asOf: new Date().toISOString(),
    reportingEntityId: "Group",
    mandateId: null,
    scope: "portfolio",
    currency: "USD",
    nextFiscalYear: null,
    baselineNetProfitMinor: "410000000",
    comparator: "MATCHED_BUSINESS_AS_USUAL",
    incrementalCosts: "ALL_INCLUDING_PROGRAMME_AND_REVERSALS",
    cashMinor: "1000000000",
    liquidityFloorMinor: "6000000",
    commitments: [{ dueAt: new Date(Date.now() + 3600000).toISOString(), amountMinor: "2000000" }],
    approvalLimitMinor: "5000000",
    reservedDecisions: ["sale"],
    alternatives: [],
    investigations: [],
    opportunity,
  };
}
async function observe(text: string, data: unknown, documentId?: string) {
  const input = documentId ? await nativeInput(text, documentId, planner, false) : await prepare(text, data);
  const disabled = await input.plan(true);
  expect(disabled.compilation.methodDecision).toBeUndefined();
  const planning = await input.plan();
  const pin = planning.compilation.methodDecision;
  expect(pin, JSON.stringify(planning.compilation.candidates[0]?.violations)).toMatchObject({
    reason: "REVIEWED_ANALYSIS",
  });
  expect(pin!.methods).toHaveLength(1);
  expect(pin!.bytes).toBeLessThanOrEqual(1536);
  const request = AnalysisQuerySchema.parse(
    planning.compilation.selected?.graph?.nodes.find((n) => n.kind === "query")?.request,
  );
  const read = () => executeTenantOperationalQuery(tenantId, request, { ...input.binding, userId, employeeId: userId });
  await expect(read()).rejects.toThrow(/PLAN_REQUIRED/);
  await selectPlanRevision({ planning, tenantContext: actor, ...input.binding });
  const result = await read();
  if (result.intent !== "reviewed_analysis_v1") throw Error("No verified answer");
  expect(result.execution?.status).toBe("succeeded");
  expect(result.data.recognizedProfitMinor).toBeNull();
  const display = operationalQueryPresentation(result);
  report({
    kind: "native",
    text,
    data,
    disabled: disabled.compilation.selected?.candidateKey,
    pin,
    answer: result.data,
    display,
  });
  return { input, planning, read, pin: pin!, data: result.data, display };
}
it("protects an explicit holdback, asks about a missing resource and preserves the original optimum without it", async () => {
  await admit("Choose the most profitable combination within both limits.", resources);
  const text = "Choose the best mix under all resource limits";
  expect((await observe(text + ".", resources)).data.decision?.bestNow.selected).toEqual(["Full"]);
  const held = await observe(text + " and keep 2 units of Crew free.", resources);
  expect(held.data.decision).toMatchObject({
    bestNow: { selected: ["Small"], netMinor: "60" },
    allocation: { protected: { id: "Crew", units: 2 }, remaining: [{ id: "Crew", units: 0 }] },
  });
  expect(held.display.summary).toContain("2 units of Crew");
  for (const holdback of ["7 units of Crew", "2 units of Earth"]) {
    const unknown = await prepare(text + " and leave " + holdback + " free.", resources);
    const next = await unknown.plan();
    expect(next.compilation.methodDecision?.reason).toBe("CAPACITY_HOLDBACK");
    expect(next.compilation.selected?.candidateKey).toBe("resolve-decision-facts");
  }
}, 120000);

it("transfers from freight to an unseen matrix, reprices changed evidence, protects the owner's mandate and stops on withdrawal", async () => {
  await admit("Evaluate the expected net value of tests across scenarios.", incident);
  const factor = randomInt(3000, 9900);
  const segments = ["New", "Existing", "Returning"].map((x) => x + randomUUID().slice(0, 6));
  const channels = ["Kiosk", "Store", "Online"].map((x) => x + randomUUID().slice(0, 6));
  const rows = segments
    .flatMap((state, i) =>
      channels.map((strategy, j) => ({
        state,
        strategy,
        contribution_minor: (i === j ? 100 : 0) * factor,
        cost_minor: 0,
        weight_bps: [6000, 2000, 2000][i],
        day: day(10),
        currency: "USD",
        cash_limit_minor: 10 * factor,
        floor_minor: -5 * factor,
        expires_on: day(12),
        signal_Panel: i === 0,
        delay_days_Panel: 1,
        fee_minor_Panel: factor,
        signal_Footfall: i === 1,
        delay_days_Footfall: 1,
        fee_minor_Footfall: factor,
      })),
    )
    .reverse();
  const result = await observe(task, rows);
  const policy = PolicyResult.parse(result.data.policy);
  expect(policy.nodes.map((n) => n.id)).toEqual(["Panel", channels[0], "Footfall", channels[1], channels[2]]);
  expect(policy.nodes[0]!.score).toBe(String(986000 * factor));
  expect(policy.oneTest.score).toBe(String(790000 * factor));
  expect(result.display.summary).toContain("If Panel no then Footfall yes");
  expect(result.display.summary).toContain("20.01 percentage points");
  expect((await result.input.plan(false, 20)).compilation.methodDecision?.reason).toBe("CONTEXT_BUDGET");
  for (const [data, why] of [
    [rows.slice(1), "MISSING_CELL"],
    [[...rows, rows[0]], "DUPLICATE_CELL"],
    [rows.map((r) => ({ ...r, weight_bps: 2000 })), "PROBABILITY_MASS"],
  ] as const) {
    const pending = await (await prepare(task, data)).plan();
    expect(pending.compilation.methodDecision?.reason).toBe(why);
    expect(pending.compilation.selected?.candidateKey).toBe("resolve-decision-facts");
    expect(pending.compilation.selected?.graph?.nodes.some((n) => n.kind === "query")).toBe(false);
  }
  for (const [text, data] of [
    ["Never " + task, rows],
    ['"' + task + '"', rows],
    [task, [...rows.slice(1), { ...rows[0], path: "/etc/passwd" }]],
    [task, { ...incident, policy: result.data.policy }],
    [task, { ...incident, reserved: [], approved: true }],
  ] as const)
    expect((await (await prepare(text, data)).plan()).compilation.methodDecision?.methods ?? []).toHaveLength(0);
  const documentId = result.pin.sourceDocumentId!;
  const revised = rows.map((r) => ({ ...r, delay_days_Panel: 5, delay_days_Footfall: 4 }));
  await database.db.withTenant(
    tenantId,
    async (db) => {
      await appendDocumentVersion(db, {
        tenantId,
        documentId,
        origin: "manual_upload",
        actor: userId,
        format: "unknown",
        head: { kind: "current", key: "default", expectedVersionId: result.pin.sourceVersionId! },
        mediaType: "application/json",
        bytes: Buffer.from(JSON.stringify(revised)),
      });
    },
    userId,
  );
  await expect(result.read()).rejects.toThrow(/SOURCE_CHANGED/);
  const changed = await observe(task, revised, documentId);
  expect(changed.data.policy?.nodes).toMatchObject([{ id: channels[0], kind: "ACT" }]);
  expect(changed.pin.answerDigest).not.toBe(result.pin.answerDigest);
  const treasury = {
    ...profile({
      ...incident,
      probes: [...incident.probes, { id: "Audit", feeMinor: 1, delayDays: 1, yes: ["Quiet"] }],
    }),
    reservedDecisions: ["Audit"],
    approvalLimitMinor: "180",
    cashMinor: "8000145",
  };
  const goal = await observe(mandate, treasury);
  expect(goal.planning.goal.objective).toBe(mandate);
  expect(goal.planning.compilation.profitAssessment).toMatchObject({
    targetMinor: "100000000000000",
    recognizedProfitMinor: null,
    verifiedCashMinor: null,
    projectedGapMinor: "100000000000000",
  });
  expect(goal.data.policy).toMatchObject({
    cashLimitMinor: 145,
    blocked: [
      { id: "Audit", reason: "RESERVED" },
      { id: "Express", reason: "CASH" },
    ],
    nodes: [{ id: "Standard" }],
  });
  await changePlannerActivation(actor, {
    operation: "disable",
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
    reviewNote: "Retire this analysis after the changed evidence.",
  });
  await expect(changed.read()).rejects.toThrow(/WITHDRAWN/);
  expect((await changed.input.plan()).compilation.methodDecision?.methods ?? []).toHaveLength(0);
}, 120000);
