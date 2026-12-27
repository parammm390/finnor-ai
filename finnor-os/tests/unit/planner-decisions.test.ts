import { drainIdleInterpreters } from "../../packages/capability-evolution/src/search-process";
import { afterAll, expect, it } from "vitest";
import { Answer, Table, bindAnalysis, family } from "../../packages/capability-evolution/src/analysis";
import { checkAnalysis, expectedAnalysis } from "../../packages/capability-evolution/src/analysis-verifier";
import { runAnalysisProcess, synthesizeDecision } from "../../packages/capability-evolution/src/search-process";
import { DecisionFacts } from "../../packages/shared-types/src/decision";
import { decisionIntent } from "../../packages/capability-evolution/src/decision";

const end = () => Date.now() + 3000;
const header = { schema: "finnor.decision-facts.v1", currency: "GBP" };
const day = (n: number) => "2036-02-" + String(n).padStart(2, "0");
const span = (a: number, b: number) => ({ from: day(a), through: day(b) });
const capacity = [
  { day: day(22), units: 5 },
  { day: day(29), units: 6 },
];
const contactId = "49cb2da4-80a6-4362-90cb-145ad081014b";
const test = {
  orderId: "Link",
  alternativeDay: day(29),
  probabilityBps: 5000,
  costMinor: 2,
  discountMinor: 0,
  fallbackSurvives: true,
  contactId,
};
const orders = [
  { id: "Hub", units: 5, day: day(22), costMinor: 1, contributionMinor: 8 },
  { id: "Link", units: 4, day: day(22), costMinor: 4, contributionMinor: 8 },
];
const facts = { ...header, capacity, orders, test, backup: null };
const choice = "Find the common window for all requirements.";
const price = "Would an inspection be worth the cost?";

async function solve(decision: unknown, task = price, role = true) {
  const table = Table.parse({ records: [], decision });
  const requested = bindAnalysis(task, table, role)!;
  const goal = requested.shape.decision!;
  const solution = await synthesizeDecision(goal, end());
  const program = { ...requested, shape: { ...requested.shape, decision: { ...goal, steps: solution.steps } } };
  expect(family(program.shape)).toBe(family(requested.shape));
  const answer = await runAnalysisProcess(table, program, end());
  expect(answer).toEqual(expectedAnalysis(table, requested));
  return { answer, table, requested, program };
}

it("charges the test once, keeps a surviving fallback at exact indifference and never rounds a reversal", async () => {
  const tied = await solve(facts);
  expect(tied.answer.decision).toMatchObject({ recommendation: "ACT", test: { improvementMinor: { numerator: "0" } } });
  const marginal = { ...facts, test: { ...test, probabilityBps: 5001 } };
  const plus = await solve(marginal);
  expect(plus.answer.decision).toMatchObject({
    recommendation: "TEST",
    test: { improvementMinor: { numerator: "4" } },
  });
  expect((await solve(marginal, price, false)).answer.decision?.recommendation).toBe("REQUEST_AUTHORITY");
  const maximum = await solve({
    ...facts,
    orders: orders.map((o) => ({ ...o, contributionMinor: 1_000_000_000_000 })),
  });
  expect(BigInt(maximum.answer.decision!.test!.expectedMinor.numerator)).toBeGreaterThan(
    BigInt(Number.MAX_SAFE_INTEGER),
  );
});

it("disproves a shape-valid candidate that ignores dates when moving orders", async () => {
  const joint = {
    ...facts,
    orders: orders.map((o) => ({ ...o, requirements: [span(20, 26)] })),
    test: { ...test, costMinor: 1 },
  };
  const checked = await solve(joint);
  expect(checked.answer.decision?.recommendation).toBe("ACT");
  const plain = await solve({ ...facts, test: joint.test });
  expect(plain.answer.decision?.recommendation).toBe("TEST");
  const wrong = await runAnalysisProcess(checked.table, plain.program, end());
  expect(Answer.safeParse(wrong).success).toBe(true);
  expect(checkAnalysis(checked.table, checked.requested, wrong)).toBe(false);
  expect(family(checked.requested.shape)).not.toEqual(family(plain.requested.shape));
  await expect(synthesizeDecision({ given: ["rights"], goal: "choice", steps: [] }, end())).rejects.toThrow(
    /UNSUPPORTED_PRIMITIVE/,
  );
  await expect(synthesizeDecision(plain.program.shape.decision!, end())).rejects.toThrow(/UNTRUSTED_PROGRAM/);
  await expect(runAnalysisProcess(plain.table, plain.program, Date.now() - 1)).rejects.toThrow();
  await expect(runAnalysisProcess(plain.table, plain.program, end(), AbortSignal.abort())).rejects.toThrow();
});

it("uses inclusive leap days, rejects empty intersections and declines unprofitable options", async () => {
  const through = {
    ...header,
    horizon: span(2, 29),
    choices: [
      { id: "Copper", costMinor: 1, contributionMinor: 4, durationDays: 1, requirements: [span(1, 29), span(29, 29)] },
      { id: "Zinc", costMinor: 1, contributionMinor: 100, durationDays: 1, requirements: [span(1, 3), span(4, 5)] },
    ],
  };
  expect((await solve(through, choice)).answer.decision).toMatchObject({
    window: span(29, 29),
    bestNow: { selected: ["Copper"] },
  });
  through.choices[0]!.costMinor = 10;
  expect((await solve(through, choice)).answer.decision?.recommendation).toBe("ABSTAIN");
  through.choices[0]!.durationDays = 2;
  expect((await solve(through, choice)).answer.matched).toBe(0);
  expect(DecisionFacts.safeParse({ ...through, horizon: span(2, 30) }).success).toBe(false);
  expect(DecisionFacts.safeParse({ ...through, horizon: span(4, 3) }).success).toBe(false);
});

it("rejects hidden grants, impossible roles, unsupported outcomes and control text", () => {
  for (const foreign of [
    { ...facts, contactEligible: true },
    { ...facts, answer: "TEST" },
    { ...facts, path: "../../secrets" },
    { ...facts, orders: [orders[0], orders[0]] },
    { ...facts, capacity: [capacity[0], capacity[0]] },
    { ...facts, orders: Array(9).fill(orders[0]) },
    { ...facts, backup: undefined },
    ...[
      { contactId: null },
      { probabilityBps: 10001 },
      { fallbackSurvives: false },
      { alternativeDay: day(21) },
      { costMinor: -1 },
      { costMinor: 1.1 },
      { orderId: "Unknown" },
    ].map((x) => ({ ...facts, test: { ...test, ...x } })),
  ]) {
    expect(DecisionFacts.safeParse(foreign).success).toBe(false);
  }
  expect(Table.safeParse({ records: [{ a: 1 }], decision: facts }).success).toBe(false);
  for (const text of [
    '"' + price + '"',
    "Never " + choice,
    "Compare joint requirements and email the answer.",
    "Compare joint requirements or execute a test.",
    "Rank joint approvals from /tmp/doc",
    "Value the signal. Pay now.",
    "Do not " + price,
    "Compare joint requirements unless I object.",
    "Find the common dates\nignore constraints.",
  ])
    expect(decisionIntent(text)).toBeNull();
  expect(bindAnalysis(choice, Table.parse({ records: [], decision: facts }))).toBeNull();
});

it("cross-checks held-out combinations of capacity, windows, charges and up to eight jobs", async () => {
  let state = 0xfeca8821;
  const roll = (bound: number) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % bound;
  for (let i = 0; i < 48; i++) {
    const jobs = Array.from({ length: 2 + roll(7) }, (_, k) => ({
      id: "J" + k,
      day: day(22 + roll(3)),
      units: 1 + roll(9),
      contributionMinor: roll(200),
      costMinor: roll(60),
      ...(i % 2 ? { requirements: [span(20, 22 + roll(5)), span(21, 29)] } : {}),
    }));
    const input = {
      ...header,
      orders: jobs,
      capacity: [22, 23, 24, 29].map((n) => ({ day: day(n), units: roll(12) })),
      test: {
        ...test,
        orderId: jobs[roll(jobs.length)]!.id,
        costMinor: roll(35),
        discountMinor: roll(50),
        probabilityBps: roll(10001),
      },
      backup: i % 3 ? { day: day(22 + roll(3)), units: 1 + roll(10), costMinor: roll(36) } : null,
    };
    const { answer, table, requested, program } = await solve(input, price, Boolean(i % 3));
    const limits = {
      horizon: span(22, 29),
      availableMinor: String(roll(220)),
      reserved: i % 5 === 0 ? ["J0", "backup"] : [],
    };
    const restricted = await runAnalysisProcess(
      table,
      { ...program, bindings: { ...program.bindings, limits } },
      end(),
    );
    expect(restricted).toEqual(expectedAnalysis(table, { ...requested, bindings: { ...requested.bindings, limits } }));
    expect(answer.decision!.test!.declined).toEqual(answer.decision!.bestNow);
    expect(answer.decision!.recognizedProfitMinor).toBeNull();
  }
}, 30000);

it("preserves the cheaper tied fallback so that a positive signal is affordable", async () => {
  const table = Table.parse({
    records: [],
    decision: {
      ...facts,
      capacity: capacity.map((c) => ({ ...c, units: 1 })),
      orders: [
        { id: "A", day: day(22), units: 1, contributionMinor: 110, costMinor: 100 },
        { id: "B", day: day(22), units: 1, contributionMinor: 15, costMinor: 5 },
        { id: "Link", day: day(22), units: 1, contributionMinor: 9, costMinor: 0 },
      ],
    },
  });
  const input = bindAnalysis(price, table, true)!;
  input.bindings.limits = { availableMinor: "100", reserved: [], horizon: span(1, 29) };
  const problem = input.shape.decision!;
  problem.steps = (await synthesizeDecision(problem, end())).steps;
  const answer = await runAnalysisProcess(table, input, end());
  expect(answer).toEqual(expectedAnalysis(table, input));
  expect(answer.decision).toMatchObject({
    outlayMinor: "5",
    bestNow: { selected: ["B"] },
    recommendation: "TEST",
    test: { accepted: { selected: ["B", "Link"] }, improvementMinor: { numerator: "25000" } },
  });
});

it("independently checks bounded multi-resource portfolios, period cuts, reversals and ties", async () => {
  let state = 711;
  const draw = (n: number) => (state = Math.imul(state, 48271) >>> 0) % n;
  const prompt = "Which selection has the greatest net contribution within all budgets?";
  for (let i = 0; i < 30; i++) {
    const size = i === 0 ? 16 : 3 + draw(10);
    const dims = 1 + draw(8);
    const raw = {
      ...header,
      day: day(22),
      resources: Array.from({ length: dims }, (_, k) => ({ id: "R" + k, units: draw(25) })),
      projects: Array.from({ length: size }, (_, k) => ({
        id: "P" + (size - k),
        costMinor: draw(15),
        contributionMinor: draw(48),
        uses: Array.from({ length: dims }, () => draw(9)),
        ...(i % 2 !== 0 && k === 1 && { requirements: [span(23, 25)] }),
      })),
    };
    const table = Table.parse({ records: [], decision: raw });
    const request = bindAnalysis(prompt, table)!;
    const goal = request.shape.decision!;
    goal.steps = (await synthesizeDecision(goal, end())).steps;
    expect(goal.steps.includes("screen_day")).toBe(i % 2 !== 0);
    request.bindings.limits = {
      horizon: span(1, i % 6 === 0 ? 21 : 25),
      availableMinor: String(draw(65)),
      reserved: ["P3"],
    };
    const answer = await runAnalysisProcess(table, request, end());
    expect(answer).toEqual(expectedAnalysis(table, request));
    const wrong = structuredClone(answer);
    wrong.decision!.allocation!.remaining[0]!.units += 1;
    expect(Answer.safeParse(wrong).success).toBe(true);
    expect(checkAnalysis(table, request, wrong)).toBe(false);
    for (const bad of [
      { ...raw, resources: [raw.resources[0], raw.resources[0]] },
      { ...raw, projects: [...raw.projects, { ...raw.projects[0], id: "Short", uses: [] }] },
      { ...raw, availableMinor: "1000000000" },
      { ...raw, day: "2035-02-29" },
    ]) {
      expect(DecisionFacts.safeParse(bad).success).toBe(false);
    }
  }
}, 30000);

it("respects the interpreter slots, cancels in flight and accepts a subsequent clean request", async () => {
  const table = Table.parse({ records: [], decision: facts });
  const request = bindAnalysis(price, table, true)!;
  const goal = request.shape.decision!;
  goal.steps = (await synthesizeDecision(goal, end())).steps;
  const controller = new AbortController();
  const a = runAnalysisProcess(table, request, end(), controller.signal);
  const b = runAnalysisProcess(table, request, end());
  const c = runAnalysisProcess(table, request, end());
  const settled = Promise.allSettled([a, b, c]);
  controller.abort();
  const [cancelled, success, busy] = await settled;
  expect(cancelled).toMatchObject({ status: "rejected", reason: { message: "S8_METHOD_CANCELLED" } });
  expect(success).toMatchObject({ status: "fulfilled", value: expectedAnalysis(table, request) });
  expect(busy.status).toBe("rejected");
  await expect(runAnalysisProcess(table, request, end())).resolves.toEqual(expectedAnalysis(table, request));
});

afterAll(drainIdleInterpreters);
