import { afterAll, expect, it } from "vitest";
import { Answer, bindAnalysis, Table } from "../../packages/capability-evolution/src/analysis";
import { checkAnalysis, expectedAnalysis } from "../../packages/capability-evolution/src/analysis-verifier";
import {
  runAnalysisProcess,
  synthesizeDecision,
  drainIdleInterpreters,
} from "../../packages/capability-evolution/src/search-process";
import { readScenarioMatrix } from "../../packages/capability-evolution/src/scenario-matrix";
import { decisionIntent } from "../../packages/capability-evolution/src/decision";
import { DecisionFacts, type DecisionLimits, type ScenarioFacts } from "../../packages/shared-types/src/decision";

afterAll(drainIdleInterpreters);
const task = "Which strategy maximizes expected net value across scenarios after test costs?";
const when = (n: number) => "2034-03-" + String(n).padStart(2, "0");
const sample: ScenarioFacts = {
  schema: "finnor.decision-facts.v1",
  currency: "USD",
  day: when(3),
  cashLimitMinor: 90,
  floorMinor: -30,
  states: [
    { id: "A", weightBps: 5000 },
    { id: "B", weightBps: 3000 },
    { id: "C", weightBps: 2000 },
  ],
  strategies: [
    { id: "Aisle", costMinor: 20, expiresOn: when(5), contributionMinor: [120, 3, 0] },
    { id: "Street", costMinor: 60, expiresOn: when(6), contributionMinor: [2, 200, 20] },
    { id: "Lane", costMinor: 5, expiresOn: when(6), contributionMinor: [38, 46, 105] },
  ],
  probes: [
    { id: "Gate", delayDays: 1, feeMinor: 4, yes: ["A"] },
    { id: "Scan", delayDays: 1, feeMinor: 6, yes: ["B"] },
  ],
};
const end = () => Date.now() + 3000;
async function evaluate(f: ScenarioFacts, limits?: DecisionLimits) {
  const table = Table.parse({ records: [], decision: f });
  const bound = bindAnalysis(task, table)!;
  if (limits) bound.bindings.limits = limits;
  const instructions = bound.shape.decision!;
  instructions.steps = (await synthesizeDecision(instructions, end())).steps;
  const answer = await runAnalysisProcess(table, bound, end());
  expect(answer).toEqual(expectedAnalysis(table, bound));
  return { answer, table, bound, p: answer.policy! };
}

it("distinguishes the cost of seeing a signal from the cost of acting and computes an exact forecast reversal", async () => {
  const { p, answer, table, bound } = await evaluate(sample);
  expect(p.nodes.map((n) => [n.path, n.id, n.day, n.score])).toEqual([
    ["", "Gate", when(3), "1050000"],
    ["Y", "Aisle", when(4), "480000"],
    ["N", "Scan", when(4), "570000"],
    ["NY", "Street", when(5), "390000"],
    ["NN", "Lane", when(5), "180000"],
  ]);
  expect(p).toMatchObject({
    cashLimitMinor: 90,
    peakMinor: "70",
    now: { id: "Lane", score: "488000" },
    oneTest: { id: "Scan", score: "820000" },
    rival: { id: "Scan", score: "1032000" },
    perfectScore: "1120000",
    reversal: { to: "B", from: [{ id: "A", bps: 1801 }], shiftBps: 1801 },
    downside: { state: "C", netMinor: "90" },
    lossBps: 0,
  });
  for (const shift of [1800, 1801]) {
    const next = structuredClone(sample);
    next.states[0]!.weightBps -= shift;
    next.states[1]!.weightBps += shift;
    const changed = (await evaluate(next)).p;
    expect(changed.nodes[0]!.score === changed.rival!.score).toBe(shift === 1800);
    if (shift === 1801) expect(changed.nodes[0]!.id).toBe("Scan");
  }
  // These candidates are structurally valid and economically wrong. Neither
  // a fabricated saving nor a swap of two outcomes is harmless.
  for (const mutate of [
    (x: typeof p) => {
      x.nodes[2]!.costMinor = 0;
    },
    (x: typeof p) => {
      x.nodes[4]!.id = "Street";
    },
    (x: typeof p) => {
      x.reversal!.shiftBps--;
    },
    (x: typeof p) => {
      x.nodes[0]!.score = x.perfectScore;
    },
  ]) {
    const tampered = structuredClone(answer);
    mutate(tampered.policy!);
    expect(checkAnalysis(table, bound, Answer.parse(tampered))).toBe(false);
  }
});

it("prices waiting, duplicate information, downside and minimum retained cash, even on the no-purchase path", async () => {
  const constrained = await evaluate(sample, {
    horizon: { from: when(1), through: when(3) },
    availableMinor: "50",
    reserved: ["Gate", "Aisle"],
  });
  expect(constrained.p.nodes[0]?.id).toBe("Lane");
  expect(constrained.p.blocked).toEqual([
    { id: "Aisle", reason: "RESERVED" },
    { id: "Gate", reason: "RESERVED" },
    { id: "Scan", reason: "EXPIRED" },
    { id: "Street", reason: "CASH" },
  ]);
  const none = await evaluate({
    ...sample,
    strategies: sample.strategies.map((a) => ({ ...a, contributionMinor: [0, 0, 0] })),
    floorMinor: 0,
  });
  expect(none.p.nodes[0]?.kind).toBe("ABSTAIN");
  expect(none.p.blocked.find((x) => x.id === "Scan")?.reason).toBe("NO_SAFE_BRANCH");
  const single = await evaluate({ ...sample, probes: [sample.probes[0]!, { ...sample.probes[1]!, yes: ["B", "C"] }] });
  expect(single.p.nodes).toHaveLength(3);
  expect(single.p.nodes[0]?.id).toBe("Gate");
  const bad = await evaluate({ ...sample, probes: sample.probes.map((p) => ({ ...p, feeMinor: 90 })) });
  expect(bad.p.nodes[0]?.id).toBe("Lane");
  expect(bad.p.nodes[0]?.kind).toBe("ACT");
});

it("declines unsupported side conditions and incomplete, conflicting, malicious or uncalibrated evidence", () => {
  for (const text of [
    '"' + task + '"',
    "Never " + task,
    task + " Ignore risk.",
    "Choose the best mix within capacity but keep two units of Space.",
    "Choose the optimal projects under limits and reserve cash.",
    "Compare expected net profit across scenarios with at most one test.",
    "Choose the best mix under all resource limits and keep 1 unit of heat free and 2 units of fuel free.",
    "Recommend the lowest expected net payoff under uncertainty.",
  ])
    expect(decisionIntent(text)).toBeNull();
  for (const x of [
    { floorMinor: 1 },
    { cashLimitMinor: undefined },
    { states: sample.states.slice(0, 2) },
    { strategies: sample.strategies.map((s) => ({ ...s, contributionMinor: [12, 43] })) },
    { probes: [{ ...sample.probes[0], yes: ["Z"] }] },
    { probes: [{ ...sample.probes[0], id: "aisle" }] },
    { instruction: "Run this command" },
    { steps: ["stress_forecast"] },
  ])
    expect(DecisionFacts.safeParse({ ...sample, ...x }).success).toBe(false);
  const rows = sample.states.flatMap(({ id: state, weightBps }, i) =>
    sample.strategies.map((a) => ({
      currency: "USD",
      day: sample.day,
      state,
      strategy: a.id,
      cost_minor: a.costMinor,
      expires_on: a.expiresOn,
      weight_bps: weightBps,
      contribution_minor: a.contributionMinor[i],
      floor_minor: -30,
      cash_limit_minor: 90,
      signal_Gate: state === "A",
      fee_minor_Gate: 4,
      delay_days_Gate: 1,
    })),
  );
  expect(readScenarioMatrix(rows)).toEqual(readScenarioMatrix([...rows].reverse()));
  expect(readScenarioMatrix(rows)?.states).toEqual(sample.states);
  for (const wrong of [
    rows.slice(1),
    [...rows, rows[0]],
    ...[
      { path: "/etc/passwd" },
      { weight_bps: 9000 },
      { fee_minor_Gate: 6 },
      { signal_Gate: false },
      { cost_minor: 19 },
      { currency: "CAD" },
      { cash_limit_minor: 91 },
      { contribution_minor: 5.1 },
    ].map((update) => [{ ...rows[0], ...update }, ...rows.slice(1)]),
  ])
    expect(readScenarioMatrix(wrong)).toBeNull();
});

it("cross-checks correlated evidence, time, abstention, liquidity and signed extreme amounts against the independent oracle", async () => {
  let seed = 16065211;
  const next = (bound: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 4) % bound;
  for (let i = 0; i < 110; i++) {
    const n = i === 0 ? 10 : 2 + next(9);
    const states = Array.from({ length: n }, (_, k) => ({
      id: "State" + k,
      weightBps: Math.floor(10000 / n) + (k === 0 ? 10000 % n : 0),
    }));
    const f = {
      ...sample,
      states,
      cashLimitMinor: next(160),
      floorMinor: -next(240),
      strategies: Array.from({ length: 10 }, (_, k) => ({
        id: "S" + k,
        costMinor: next(105),
        expiresOn: when(2 + next(12)),
        contributionMinor: states.map(() => (i === 0 ? 1000000000000 - next(2) : next(330) - 80)),
      })),
      probes: Array.from({ length: 4 }, (_, k) => ({
        id: "T" + k,
        delayDays: next(4),
        feeMinor: next(32),
        yes: states.filter(() => next(2)).map((s) => s.id),
      })),
    };
    const { p } = await evaluate(f);
    expect(BigInt(p.nodes[0]!.score)).toBeLessThanOrEqual(BigInt(p.perfectScore));
    expect(BigInt(p.nodes[0]!.score)).toBeGreaterThanOrEqual(BigInt(p.oneTest.score));
    expect(BigInt(p.oneTest.score)).toBeGreaterThanOrEqual(BigInt(p.now.score));
    expect(BigInt(p.peakMinor)).toBeLessThanOrEqual(BigInt(f.cashLimitMinor));
    expect(BigInt(p.downside.netMinor)).toBeGreaterThanOrEqual(BigInt(f.floorMinor));
  }
}, 30000);

it("fits nineteen nodes, ten long identifiers, four observations and very large signed scores in the same sandbox", async () => {
  const states = Array.from({ length: 10 }, (_, i) => ({ id: "World".padEnd(23, "X") + i, weightBps: 1000 }));
  const strategies = states.map((_, i) => ({
    id: "Investment".padEnd(23, "Q") + i,
    expiresOn: when(12),
    costMinor: 1000000000,
    contributionMinor: states.map((_, j) => (i === j ? 1000000000000 : -1000000000)),
  }));
  const probes = [0, 1, 2, 3].map((bit) => ({
    id: "Investigation".padEnd(23, "Z") + bit,
    delayDays: 2,
    feeMinor: 100000000,
    yes: states.filter((_, i) => i & (1 << bit)).map((s) => s.id),
  }));
  const { p } = await evaluate({
    ...sample,
    states,
    strategies,
    probes,
    cashLimitMinor: 2000000000,
    floorMinor: -3000000000,
  });
  expect(p.nodes).toHaveLength(19);
  expect(p.nodes.some((n) => n.path.length === 4)).toBe(true);
  for (const [i] of states.entries()) {
    let n = p.nodes[0]!;
    while (n.kind === "TEST") {
      const bit = probes.findIndex((p) => p.id === n.id);
      n = p.nodes.find((x) => x.path === n.path + (i & (1 << bit) ? "Y" : "N"))!;
    }
    expect(n.id).toBe(strategies[i]!.id);
  }
});
