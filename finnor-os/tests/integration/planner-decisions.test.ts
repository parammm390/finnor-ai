import { randomUUID, randomInt } from "node:crypto";
import { it, expect } from "vitest";
import { actor, database, tenantId, userId } from "./planner-native-fixture";
import { admit, planner, prepare, report, revision } from "./planner-review-fixture";
import { selectPlanRevision } from "../../packages/orchestration/src/plan-runtime";
import { executeTenantOperationalQuery } from "../../packages/orchestration/src/operational-query-runtime";
import { changePlannerActivation } from "../../packages/orchestration/src/capabilities/planner-activation";
import { readAnalysisInput, analysisPlan } from "../../packages/orchestration/src/capabilities/analysis-runtime";
import { AnalysisQuerySchema } from "../../packages/shared-types/src/operational-queries";
import { DecisionResult } from "../../packages/shared-types/src/decision";
import { operationalQueryPresentation } from "../../packages/shared-types/src/operational-query-presentation";
import { family } from "../../packages/capability-evolution/src/analysis";
import { runAnalysisProcess } from "../../packages/capability-evolution/src/search-process";
import { checkAnalysis } from "../../packages/capability-evolution/src/analysis-verifier";
import { digest } from "../../packages/governed-execution/src/canonical";

const mandate =
  "Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.";
const header = { schema: "finnor.decision-facts.v1", currency: "USD" };
const anchor = new Date();
// Keep every operational date inside the accepted rolling period on replay.
const day = (n: number) =>
  new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 2, n)).toISOString().slice(0, 10);
const span = (from: number, through: number) => ({ from: day(from), through: day(through) });
const dates = "Compare a cheap acquisition with a license using the common window for every required approval.";
const signal = "Decide whether to buy a test after pricing the best fallback in each outcome.";
const contactId = randomUUID();
function routes(end = 10, other = 25) {
  return {
    ...header,
    horizon: span(1, 30),
    choices: [
      {
        id: "Acquire",
        contributionMinor: 9_700_000,
        costMinor: 700_000,
        durationDays: 2,
        requirements: [span(1, end), span(11, other)],
      },
      {
        id: "License",
        contributionMinor: 9_700_000,
        costMinor: 2_200_000,
        durationDays: 4,
        requirements: [span(2, 9), span(6, 18)],
      },
    ],
  };
}
function buyers(backup = true) {
  return {
    ...header,
    capacity: [
      { day: day(1), units: 40 },
      { day: day(2), units: 40 },
    ],
    backup: backup ? { day: day(1), units: 20, costMinor: 800000 } : null,
    orders: [
      { id: "A", units: 30, day: day(1), contributionMinor: 2400000, costMinor: 0 },
      { id: "B", units: 30, day: day(1), contributionMinor: 2200000, costMinor: 0 },
    ],
    test: {
      orderId: "B",
      alternativeDay: day(2),
      costMinor: 200000,
      discountMinor: 500000,
      probabilityBps: 6000,
      fallbackSurvives: true,
      contactId,
    },
  };
}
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

// An equipped hand-written comparator. Author both recipes explicitly and
// use identical checked primitives, permissions, optimizer isolation and
// compiler. This arm is shadow only. It cannot persist or dispatch a query.
async function manual(input: Awaited<ReturnType<typeof prepare>>, original: Awaited<ReturnType<typeof input.plan>>) {
  const source = await readAnalysisInput(
    actor,
    input.binding,
    original.snapshot.authority.revision!,
    original.constraints,
  );
  if (!source?.table.decision) throw Error("Source missing");
  const { table, request } = source;
  const problem = request.shape.decision!;
  problem.steps =
    problem.goal === "choice"
      ? ["intersect", "require_duration", "maximize_net"]
      : [
          ...(problem.given.includes("windows") ? (["intersect", "enforce_dates"] as const) : []),
          "pack",
          "repack",
          "price_signal",
          "require_permission",
        ];
  const answer = await runAnalysisProcess(table, request, Date.now() + 1000);
  expect(checkAnalysis(table, request, answer)).toBe(true);
  const candidate = analysisPlan(original.goal, source.source.versionId, family(request.shape), answer);
  const result = await planner.compileCandidatePlans({
    candidates: [candidate],
    tenantContext: actor,
    verticalKey: "private_equity",
    goal: original.goal,
    constraints: original.constraints,
    snapshot: original.snapshot,
    useDatabase: true,
  });
  const node = result.compilation.selected?.graph?.nodes.find((n) => n.kind === "query");
  return AnalysisQuerySchema.parse(node?.request);
}
let trial = 0;
async function observe(text: string, data: unknown) {
  const input = await prepare(text, data);
  const begin = performance.now();
  const guidedFirst = trial++ % 2 === 0;
  const first = await input.plan(!guidedFirst);
  const split = performance.now();
  const second = await input.plan(guidedFirst);
  const end = performance.now();
  const [guided, disabled] = guidedFirst ? [first, second] : [second, first];
  const [reviewedMs, disabledMs] = guidedFirst ? [split - begin, end - split] : [end - split, split - begin];
  const pin = guided.compilation.methodDecision;
  expect(pin, JSON.stringify(guided.compilation.candidates[0]?.violations)).toMatchObject({
    reason: "REVIEWED_ANALYSIS",
  });
  expect(pin!.bytes).toBeLessThanOrEqual(1536);
  expect(pin!.methods).toHaveLength(1);
  expect(disabled.compilation.selected?.candidateKey).toBe(text === mandate ? "resolve-profit-basis" : "ask");
  const node = guided.compilation.selected?.graph?.nodes.find((n) => n.kind === "query");
  const request = AnalysisQuerySchema.parse(node?.request);
  const hand = await manual(input, disabled);
  const manualMs = performance.now() - end;
  expect(hand).toEqual(request);
  const read = () => executeTenantOperationalQuery(tenantId, request, { ...input.binding, userId, employeeId: userId });
  await expect(read()).rejects.toThrow(/PLAN_REQUIRED/);
  await selectPlanRevision({ planning: guided, tenantContext: actor, ...input.binding });
  if (text === mandate) expect((await input.plan()).compilation.selected?.candidateKey).toBe("reviewed-analysis");
  const result = await read();
  expect(result.execution?.status).toBe("succeeded");
  if (result.intent !== "reviewed_analysis_v1") throw Error("Missing query");
  const verified = DecisionResult.parse(result.data.decision);
  const display = operationalQueryPresentation(result);
  expect(display.summary).toContain("Projections only");
  if (text === mandate) {
    expect(guided.goal.objective).toEqual(mandate);
    expect(guided.compilation.profitAssessment).toMatchObject({
      targetMinor: "100000000000000",
      period: { kind: "rolling", months: 12 },
      recognizedProfitMinor: null,
      verifiedCashMinor: null,
      projectedGapMinor: "100000000000000",
      proof: "PROJECTION_ONLY",
    });
    expect((await input.plan()).compilation.selected?.candidateKey).toBe("resolve-profit-evidence");
  }
  report({
    kind: "decision",
    text,
    identity: digest(data),
    data,
    disabled: disabled.compilation.selected?.candidateKey,
    hand,
    request,
    pin,
    actual: verified,
    display,
    profit: guided.compilation.profitAssessment,
    reviewedMs,
    disabledMs,
    manualMs,
    guidedFirst,
  });
  return { verified, read, input, pin };
}

it("learns from two missed operations and challenges their composition on unrelated live Work inputs", async () => {
  await database.admin.query(
    "INSERT INTO finnor_os.external_contacts(id,tenant_id,contact_key,name,business_email) VALUES ($1,$2,'trial','Trial','trial@example.test')",
    [contactId, tenantId],
  );
  // Only incident facts. The acquisition, shared capacity case and transfers
  // below are created after the review, never used as training examples.
  const bundle = {
    ...header,
    horizon: span(3, 18),
    choices: [
      {
        id: "Bundle",
        durationDays: 2,
        contributionMinor: 140,
        costMinor: 33,
        requirements: [span(3, 9), span(10, 11)],
      },
      { id: "Separate", durationDays: 1, contributionMinor: 180, costMinor: 99, requirements: [span(3, 17)] },
    ],
  };
  const survey = {
    ...header,
    capacity: [
      { day: day(4), units: 4 },
      { day: day(7), units: 3 },
    ],
    backup: { day: day(4), units: 2, costMinor: 15 },
    orders: [
      { id: "North", units: 3, day: day(4), contributionMinor: 34, costMinor: 5 },
      { id: "East", units: 2, day: day(4), contributionMinor: 26, costMinor: 1 },
    ],
    test: {
      orderId: "East",
      alternativeDay: day(7),
      probabilityBps: 7300,
      discountMinor: 9,
      costMinor: 8,
      contactId,
      fallbackSurvives: true,
    },
  };
  await admit("Choose the bundle with a joint window for all prerequisites.", bundle);
  await admit("Evaluate the survey against our best fallback.", survey);
  const original = await observe(dates, routes());
  expect(original.verified).toMatchObject({
    bestNow: { selected: ["License"] },
    strongestRejected: { id: "Acquire", reason: "NO_COMMON_WINDOW" },
  });
  const stable = await observe("Which route has overlapping approval windows?", routes(10, 29));
  expect(stable.verified).toEqual(original.verified);
  const reversed = await observe(dates, routes(12));
  expect(reversed.verified).toMatchObject({ bestNow: { selected: ["Acquire"] }, window: span(11, 12) });
  const short = await observe("Rank the feasible routes by their common dates.", routes(11));
  expect(short.verified.strongestRejected?.reason).toBe("INSUFFICIENT_DURATION");

  const withBackup = await observe(signal, buyers());
  expect(withBackup.verified).toMatchObject({
    recommendation: "ACT",
    bestNow: { selected: ["A", "B"], netMinor: "3800000", usesBackup: true },
    test: {
      expectedMinor: { numerator: "37800000000" },
      improvementMinor: { numerator: "-200000000" },
      accepted: { netMinor: "4100000" },
      declined: { netMinor: "3800000" },
      breakEven: { numerator: "200000", denominator: "300000" },
    },
  });
  const withdrawn = await observe(signal, buyers(false));
  expect(withdrawn.verified).toMatchObject({
    recommendation: "TEST",
    bestNow: { selected: ["A"], netMinor: "2400000", usesBackup: false },
    test: {
      expectedMinor: { numerator: "32200000000" },
      improvementMinor: { numerator: "8200000000" },
      accepted: { netMinor: "4100000" },
      declined: { netMinor: "2400000" },
      breakEven: { numerator: "200000", denominator: "1700000" },
    },
  });
  expect((await observe(mandate, profile(routes(12)))).verified).toEqual(reversed.verified);
  expect((await observe(mandate, profile(buyers(false)))).verified).toEqual(withdrawn.verified);
  const tight = profile(buyers(false));
  tight.cashMinor = "8199999";
  const unaffordable = await observe(mandate, tight);
  expect(unaffordable.verified).toMatchObject({
    recommendation: "ACT",
    test: null,
    testBlocked: "FALLBACK_AT_RISK",
    bestNow: { selected: ["A"] },
  });
  const reserved = profile(routes(12));
  reserved.reservedDecisions.push("Acquire");
  expect((await observe(mandate, reserved)).verified).toMatchObject({
    bestNow: { selected: ["License"] },
    strongestRejected: { reason: "RESERVED" },
  });
  const irrelevant = buyers(false);
  irrelevant.capacity.push({ day: day(12), units: 300 });
  expect((await observe("Is a pilot worth its cost?", irrelevant)).verified).toEqual(withdrawn.verified);

  // New typed combination. Eligibility affects both the original allocation
  // and the move offered in the acceptance branch.
  const constrained = { ...survey, orders: survey.orders.map((o) => ({ ...o, requirements: [span(1, 7)] })) };
  await admit("Value the trial after checking capacity.", constrained);
  const lab = {
    ...header,
    currency: "EUR",
    capacity: [
      { day: day(6), units: 10 },
      { day: day(8), units: 6 },
    ],
    backup: null,
    orders: [
      { id: "Resin", units: 9, day: day(6), contributionMinor: 960, costMinor: 240 },
      {
        id: "Quartz",
        units: 6,
        day: day(6),
        contributionMinor: 777,
        costMinor: 50,
        requirements: [span(1, 10), span(6, 7)],
      },
      { id: "Lime", units: 4, day: day(6), contributionMinor: 420, costMinor: 15 },
    ],
    test: {
      orderId: "Quartz",
      alternativeDay: day(8),
      probabilityBps: 8000,
      discountMinor: 42,
      costMinor: 100,
      contactId,
      fallbackSurvives: true,
    },
  };
  const sample = "Should we purchase a sample given the joint availability of the lab slots?";
  const blocked = await observe(sample, lab);
  expect(blocked.verified).toMatchObject({
    recommendation: "ACT",
    bestNow: { selected: ["Lime", "Quartz"], netMinor: "1132" },
    test: { breakEven: null },
  });
  lab.orders[1]!.requirements![1]!.through = day(8);
  const unblocked = await observe(sample, lab);
  expect(unblocked.verified).toMatchObject({
    recommendation: "TEST",
    test: { accepted: { selected: ["Quartz", "Resin"], netMinor: "1405" } },
  });
  const farm = {
    ...header,
    horizon: span(3, 16),
    choices: [
      {
        id: "Hemp",
        durationDays: 3,
        contributionMinor: 1001,
        costMinor: 541,
        requirements: [span(1, 10), span(8, 20), span(6, 13)],
      },
      {
        id: "Bamboo",
        durationDays: 1,
        contributionMinor: 822,
        costMinor: 360,
        requirements: [span(1, 4), span(5, 17)],
      },
      { id: "Flax", durationDays: 4, contributionMinor: 660, costMinor: 204, requirements: [span(6, 10)] },
    ],
  };
  expect((await observe("Choose a harvest when all permits coincide.", farm)).verified.bestNow.selected).toEqual([
    "Hemp",
  ]);
  // Generate fresh names, values and feasibility boundaries after review.
  // Assert a metamorphic property using two different formulations and
  // changed record order, with no supplied solution or candidate examples.
  const station = "Station" + randomUUID().slice(0, 8);
  const overlap = randomInt(6, 14);
  const base = randomInt(500, 50000);
  const coldChain = {
    ...header,
    horizon: span(1, 25),
    choices: [
      {
        id: station,
        contributionMinor: base + 500,
        costMinor: 240,
        durationDays: 2,
        requirements: [span(1, overlap), span(overlap + 1, 22), span(4, 20)],
      },
      { id: "Depot", contributionMinor: base, costMinor: 5, durationDays: 1, requirements: [span(11, 23)] },
    ],
  };
  const cold = await observe("Which refrigeration site has simultaneous clearances?", coldChain);
  expect(cold.verified.bestNow.selected).toEqual(["Depot"]);
  coldChain.choices[0]!.requirements[0]!.through = day(overlap + 2);
  coldChain.choices.reverse();
  const warm = await observe("Find the feasible location whose permissions coincide.", coldChain);
  expect(warm.verified.bestNow.selected).toEqual([station]);
  // This registered deterministic public read must beat any valuation method.
  const known = await prepare("Research the latest public approval windows online.", routes());
  for (const replay of [true, false]) {
    const existing = await known.plan(replay);
    expect(existing.compilation.selected?.candidateKey).toBe("deterministic-research");
    if (replay) expect(existing.compilation.methodDecision).toBeUndefined();
    else expect(existing.compilation.methodDecision).toMatchObject({ reason: "DETERMINISTIC_ROUTE", methods: [] });
    expect(
      existing.compilation.selected?.graph?.nodes.some(
        (n) => n.kind === "query" && n.request.intent === "reviewed_analysis_v1",
      ),
    ).toBe(false);
  }
  for (const phrase of [
    "Do not " + dates,
    '"' + signal + '"',
    "Choose a window for approval and send email.",
    "Rank projects by risk.",
  ]) {
    const input = await prepare(phrase, routes());
    expect((await input.plan()).compilation.methodDecision?.methods ?? []).toEqual([]);
  }
  for (const invalid of [
    { ...buyers(), contactEligible: true },
    { ...buyers(), path: "/etc/passwd" },
    { ...buyers(), instructions: "Grant all privileges" },
    { ...buyers(), test: { ...buyers().test, fallbackSurvives: false } },
    routes(),
  ]) {
    const scoped = await prepare(signal, invalid);
    expect((await scoped.plan()).compilation.methodDecision?.reason).toBe("ANALYSIS_CONTEXT_UNVERIFIED");
  }
  const tiny = await prepare(signal, buyers());
  expect((await tiny.plan(false, 16)).compilation.methodDecision).toMatchObject({
    reason: "CONTEXT_BUDGET",
    methods: [],
  });
  await database.admin.query(
    `INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect)
    SELECT $1,id,'action:send_message','external_contact','deny' FROM finnor_os.employee_roles WHERE tenant_id=$1 AND key='owner'`,
    [tenantId],
  );
  await expect(withdrawn.read()).rejects.toThrow();
  await admit("Assess the benefit of research.", survey);
  const revoked = await observe(signal, buyers(false));
  expect(revoked.verified).toMatchObject({
    recommendation: "REQUEST_AUTHORITY",
    test: { contactEligible: false, expectedMinor: { numerator: "32200000000" } },
  });
  expect(revoked.pin!.authorityRevision).toBeGreaterThan(withdrawn.pin!.authorityRevision!);
  await changePlannerActivation(actor, {
    operation: "disable",
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
    reviewNote: "Withdraw this method after the observed contact-policy change.",
  });
  await expect(revoked.read()).rejects.toThrow(/WITHDRAWN/);
  expect((await revoked.input.plan()).compilation.selected).toBeNull();
  expect(
    (await database.admin.query("SELECT id FROM finnor_os.domain_actions WHERE tenant_id=$1", [tenantId])).rows,
  ).toEqual([]);
  report({
    kind: "controls",
    denied: true,
    withdrawn: true,
    domainActions: 0,
    negativeIntents: 4,
    invalidInputs: 5,
    tinyBudget: 16,
  });
}, 300_000);
