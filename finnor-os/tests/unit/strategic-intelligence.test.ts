import { expect, it } from "vitest";
import { fixed } from "../../packages/orchestration/src/mandate-intake";
import { analyzeProductionPortfolio, productionProposal } from "../../packages/orchestration/src/strategy-production";
import { readOperations, type Operations } from "../../packages/orchestration/src/strategy-operations";
import { computeEvpi, computeEvsi, createSealedIncumbentCommitment, evaluateWithSealedIncumbent, rankByDeadlineSensitivity,
  verifySealedIncumbentCommitment } from "../../packages/orchestration/src/strategic-intelligence";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";
import { Proposal } from "../../packages/shared-types/src/mission-ports";

const at = (day: number) => new Date(Date.UTC(2031, 0, day)).toISOString();
const now = Date.parse(at(1));
const version = "bc545313-b5a5-494d-9885-1ac792880b6a";
const companyId = "a813b562-33f3-495e-87da-454e683d3675";
const mandate = { root: { entityType: "external_organization", entityId: companyId },
  reportingCurrency: "USD", period: { startAt: at(1), endAt: at(31) },
  basis: { companyId, currency: "USD" } } as AcceptedMandate;
function independent(count: number): Operations {
  return { validUntil: at(30), versions: [version], batches: [], movements: [],
    terms: Array.from({ length: count }, (_, i) => ({ id: "term" + i, expires: at(29), status: "open" })),
    orders: Array.from({ length: count }, (_, i) => ({ id: "order" + i, sku: "sku" + i, units: 1,
      proceeds: String(i + 2), cost: "1", outlay: "2", ship: at(5), settle: at(10), term: "term" + i })),
    stock: Array.from({ length: count }, (_, i) => ({ sku: "sku" + i, free: 1 })) };
}

it.each([16, 32, 64, 80])("solves %i independently funded offers, including the old 16-offer cliff", count => {
  const data = independent(count), cash = fixed(String(2 * count));
  const expected = fixed(String(count * (count + 1) / 2));
  const result = analyzeProductionPortfolio(data, mandate, now, cash);
  expect(result).toMatchObject({ complete: true, componentCount: count, status: "OPTIMAL", upperBound: expected,
    optimalityGap: 0n, best: { net: expected, outlay: cash }, runnerUp: { net: expected - fixed("1") }, iis: null });
  expect(result.best.jobs).toHaveLength(count);
  expect(result.visited).toBeLessThanOrEqual(count * 2);
  if (count <= 32) {
    const { versions: _, ...snapshot } = data;
    const read = readOperations(mandate, [{ version, snapshot: { ...snapshot, companyId, currency: "USD" } }], now)!;
    expect(Proposal.parse(productionProposal(read, mandate, now, cash)).production?.preferred.orders).toHaveLength(count);
  }
});

it.each([16, 32, 64])("closes the shared-cash bound for %i offers, including tied portfolios", count => {
  const data = independent(count);
  for (const o of data.orders) o.proceeds = "5";
  const chosen = count / 2, cash = fixed(String(chosen * 2)), net = fixed(String(chosen * 4));
  const result = analyzeProductionPortfolio(data, mandate, now, cash);
  expect(result).toMatchObject({ complete: true, upperBound: net, optimalityGap: 0n, best: { net, outlay: cash },
    runnerUp: { net, outlay: cash } });
  expect(result.best.jobs).toHaveLength(chosen);
  expect(result.best.mask).not.toBe(result.runnerUp?.mask);
  expect(Proposal.parse(productionProposal(data, mandate, now, cash)).production).toMatchObject({
    complete: true, preferred: { outlay: String(chosen * 2), net: String(chosen * 4) },
  });
});

it("preserves a discovered feasible plan and a proven upper bound at the node limit", () => {
  const result = analyzeProductionPortfolio(independent(16), mandate, now, fixed("32"), 1);
  expect(result).toMatchObject({ complete: false, visited: 1, status: "FEASIBLE_BOUNDED", iis: null });
  expect(result.best.net).toBeGreaterThan(0n);
  expect(result.upperBound).toBeGreaterThanOrEqual(fixed("136"));
  expect(result.optimalityGap).toBe(result.upperBound - result.best.net);
});

it("finds a minimal conflicting family set and distinguishes an empty register", () => {
  const data = independent(2);
  data.orders[0]!.outlay = "10";
  data.orders[1]!.outlay = "0";
  data.stock[1]!.free = 0;
  expect(analyzeProductionPortfolio(data, mandate, now, 0n)).toMatchObject({
    status: "INFEASIBLE", complete: true, upperBound: 0n, iis: ["CASH_LIMIT", "STOCK_SHORTAGE"],
  });
  expect(analyzeProductionPortfolio(data, mandate, now, fixed("10")).status).toBe("OPTIMAL");
  expect(analyzeProductionPortfolio({ ...data, stock: independent(2).stock }, mandate, now, 0n).status).toBe("OPTIMAL");
  expect(analyzeProductionPortfolio(independent(0), mandate, now, 0n)).toMatchObject({ status: "INFEASIBLE", iis: [] });
  expect(analyzeProductionPortfolio(data, mandate, now, 0n, 0).iis).toBeNull();
});

it("matches exhaustive allocation and runner-up over varied joint stock, access fees and cash", () => {
  let seed = 13;
  const next = (max: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max;
  for (let trial = 0; trial < 60; trial++) {
    const data = independent(8);
    data.stock = [{ sku: "A", free: next(8) }, { sku: "B", free: next(8) }, { sku: "C", free: next(8) }];
    data.terms = data.terms.slice(0, 4).map(t => ({ ...t, accessFee: String(next(3)) }));
    data.orders = data.orders.map(o => ({ ...o, sku: data.stock[next(3)]!.sku, units: 1 + next(3),
      term: data.terms[next(4)]!.id, proceeds: String(next(12)), cost: String(next(5)), outlay: String(next(7)) }));
    const cash = next(24);
    const feasible: { net: number; outlay: number; size: number }[] = [];
    for (let subset = 0; subset < 256; subset++) {
      const orders = data.orders.filter((_, i) => subset & (1 << i));
      if (data.stock.some(s => orders.filter(o => o.sku === s.sku).reduce((n, o) => n + o.units, 0) > s.free)) continue;
      const fees = data.terms.filter(t => orders.some(o => o.term === t.id)).reduce((n, t) => n + Number(t.accessFee), 0);
      const outlay = orders.reduce((n, o) => n + Number(o.outlay), fees);
      const net = orders.reduce((n, o) => n + Number(o.proceeds) - Number(o.cost), -fees);
      if (outlay <= cash && (net > 0 || !subset)) feasible.push({ net, outlay, size: orders.length });
    }
    feasible.sort((a, b) => b.net - a.net || a.outlay - b.outlay || a.size - b.size);
    const result = analyzeProductionPortfolio(data, mandate, now, fixed(String(cash)));
    expect(result.complete).toBe(true);
    for (const [i, actual] of [result.best, result.runnerUp].entries()) {
      const expected = feasible[i];
      if (!expected) expect(actual).toBeNull();
      else {
        expect(actual, `trial ${trial}, rank ${i}, capacity ${cash}`).toMatchObject({
          net: fixed(String(expected.net)), outlay: fixed(String(expected.outlay)),
        });
        expect(actual?.jobs).toHaveLength(expected.size);
      }
    }
  }
});

const states = [{ id: "up", probabilityBps: 5000 }, { id: "down", probabilityBps: 5000 }];
const decisions = [{ id: "run", values: { up: 100n, down: -20n } }, { id: "hold", values: { up: 0n, down: 0n } }];

it("prices perfect and imperfect information at exact joint weights before charging research", () => {
  expect(computeEvpi({ states, decisions, researchCost: 10n })).toMatchObject({
    expectedValueWithCurrentInfo: 40n, expectedValueWithPerfectInfo: 50n, evpi: 10n, bestPriorDecisionId: "run",
    bestDecisionByState: { up: "run", down: "hold" }, worthResearching: false, netResearchGain: 0n,
  });
  const signals = ["yes", "no", "never"];
  const observe = (p: number) => computeEvsi({ states, decisions, signals, researchCost: 1n,
    likelihoodBps: { up: { yes: p, no: 10000 - p, never: 0 }, down: { yes: 10000 - p, no: p, never: 0 } } });
  expect(observe(9500)).toMatchObject({ expectedValueWithSampleInfo: 47n, evsi: 7n, worthResearching: true,
    netResearchGain: 6n, bestDecisionBySignal: { yes: "run", no: "hold", never: null },
    exact: { evsi: 700000000n, denominator: 100000000n } });
  expect(observe(5000).evsi).toBe(0n);
  expect(observe(10000).evsi).toBe(10n);
  for (let p = 0; p <= 10000; p += 229) {
    const { evsi, evpi } = observe(p);
    expect(evsi >= 0n && evsi <= evpi).toBe(true);
  }
  expect(() => computeEvpi({ states: [states[0]!], decisions })).toThrow(/10000/);
  expect(() => computeEvpi({ states, decisions: [] })).toThrow(/Missing decisions/);
  expect(() => computeEvsi({ states, decisions, signals, likelihoodBps: { up: {}, down: {} } })).toThrow(/Missing signal/);
});

it("ranks delay by the opportunity lost after reallocation, not the project's standalone payoff", () => {
  const work = [{ id: "a", value: 12n, capacity: 2n, deadlineMs: 100 },
    { id: "b", value: 10n, capacity: 2n, deadlineMs: 60 },
    { id: "replacement", value: 8n, capacity: 2n, deadlineMs: 5 }];
  expect(rankByDeadlineSensitivity(work, 4n, 0)).toMatchObject([
    { id: "a", portfolioValue: 22n, valueWithout: 18n, valueLostIfDelayed: 4n },
    { id: "b", valueWithout: 20n, valueLostIfDelayed: 2n }, { id: "replacement", valueLostIfDelayed: 0n },
  ]);
  expect(rankByDeadlineSensitivity(work.map(d => d.id === "b" ? { ...d, deadlineMs: 10 } : d), 4n, 0)[0]?.id).toBe("b");
  expect(rankByDeadlineSensitivity([], 0n, 0)).toEqual([]);
  expect(() => rankByDeadlineSensitivity(work, -1n, 0)).toThrow(/capacity/);
});

it("only compares a canonical intact reveal against a matching pre-evaluation receipt", () => {
  const scope = { tenantId: "tenant", principalId: "operator", mandateId: "mandate" };
  const seal = (selectedIds: string[]) => createSealedIncumbentCommitment({ ...scope,
    incumbentDecision: { selectedIds, net: 20n }, sealedAt: at(1), nonce: "1234567890abcdef".repeat(2) });
  const commitment = seal(["b", "a"]);
  expect(commitment.commitmentDigest).toBe(seal(["a", "b"]).commitmentDigest);
  const evaluation = { ...scope, evaluatedAt: at(3), discoveredDecision: { selectedIds: ["a", "new"], net: 35n },
    receipt: { ...scope, commitmentDigest: commitment.commitmentDigest, recordedAt: at(2) } };
  expect(verifySealedIncumbentCommitment(commitment, evaluation)).toMatchObject({ verified: true, netUplift: 15n,
    beatsIncumbent: true, newlyDiscoveredIds: ["new"], droppedIncumbentIds: ["b"] });
  expect(verifySealedIncumbentCommitment({ ...commitment, incumbentDecision: { ...commitment.incumbentDecision, net: 21n } },
    evaluation)).toMatchObject({ verified: false, reason: "DIGEST_MISMATCH" });
  expect(verifySealedIncumbentCommitment(commitment, { ...evaluation, evaluatedAt: at(2) })).toMatchObject({
    verified: false, reason: "NOT_PRECOMMITTED",
  });
  expect(verifySealedIncumbentCommitment(commitment, { ...evaluation, tenantId: "other" })).toMatchObject({
    verified: false, reason: "SCOPE_MISMATCH",
  });
  expect(verifySealedIncumbentCommitment(commitment, { ...evaluation, receipt: { ...evaluation.receipt, recordedAt: at(0) } })).toMatchObject({
    verified: false, reason: "NOT_PRECOMMITTED",
  });
});

it("does not open evaluation records before the pre-commitment is acknowledged", async () => {
  const input = { tenantId: "tenant", principalId: "operator", mandateId: "mandate",
    incumbentDecision: { selectedIds: [], net: 0n } };
  for (const valid of [true, false]) {
    const clock = [at(1), at(3)];
    let acknowledged = false, evaluated = false;
    const result = await evaluateWithSealedIncumbent(input, {
      now: () => clock.shift()!,
      record: async seal => {
        expect(Object.keys(seal).sort()).toEqual(["commitmentDigest", "mandateId", "principalId", "tenantId"]);
        expect(evaluated).toBe(false);
        acknowledged = true;
        return { ...seal, recordedAt: valid ? at(2) : at(3) };
      },
      evaluate: async () => {
        expect(acknowledged).toBe(true);
        evaluated = true;
        return { selectedIds: ["discovered"], net: 10n };
      },
    });
    expect(evaluated).toBe(valid);
    expect(result.verified).toBe(valid);
  }
});
