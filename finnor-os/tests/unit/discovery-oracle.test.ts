import { describe, expect, it } from "vitest";
import { FulfillmentFacts, type Allocation } from "../../packages/shared-types/src/fulfillment-discovery";
import { evaluate, optimum } from "../../scripts/discovery-lab/oracle";
import { worlds } from "../../scripts/discovery-lab/worlds";

const facts: FulfillmentFacts = {
  source: "test", currency: "USD", asOf: "2026-01-01T00:00:00Z",
  lots: [
    { id: "A", site: "S", sku: "X", units: 3, held: 1, unitCostCents: 20, readyDay: 0 },
    { id: "B", site: "S", sku: "X", units: 1, held: 0, unitCostCents: 110, readyDay: 1 },
  ],
  lanes: [{ id: "L", from: "S", to: "D", days: 1, unitCostCents: 5, capacity: 3 }],
  requests: [
    { id: "big", sku: "X", destination: "D", units: 3, unitPriceCents: 100, dueDay: 2, splitAllowed: true },
    { id: "small", sku: "X", destination: "D", units: 2, unitPriceCents: 85, dueDay: 1, splitAllowed: false },
  ],
};
const first = { lotId: "A", laneId: "L", requestId: "big", units: 2 };
const last = { ...first, lotId: "B", units: 1 };
const small = { ...first, requestId: "small" };

describe("independent fulfillment judge", () => {
  it("keeps a loss-making final unit when completing the order earns more", () => {
    // The big order yields 300 - 2 * 25 - 115. The small one yields 170 - 2 * 25.
    expect(evaluate(facts, 165, [last, first])).toBe(135);
    expect(optimum(facts, 165)).toBe(135);
    expect(evaluate(facts, 164, [small])).toBe(120);
    expect(optimum(facts, 164)).toBe(120);
    expect(() => evaluate(facts, 164, [first, last])).toThrow(/cash/);
    const indivisible = structuredClone(facts);
    indivisible.requests[0]!.splitAllowed = false;
    expect(optimum(indivisible, 165)).toBe(120);
    expect(() => evaluate(indivisible, 165, [first, last])).toThrow(/split/);
  });

  it("shares carrier capacity across products and counts held stock across requests", () => {
    const shared = structuredClone(facts);
    shared.lots.push({ ...shared.lots[0]!, id: "C", sku: "Y" });
    shared.requests.push({ ...shared.requests[1]!, id: "other", sku: "Y", units: 1, unitPriceCents: 45 });
    const other = { ...small, lotId: "C", requestId: "other", units: 1 };
    expect(optimum(shared, 500)).toBe(140);
    expect(evaluate(shared, 500, [small, other])).toBe(140);
    expect(() => evaluate(shared, 500, [first, last, other])).toThrow(/capacity/);
    shared.lanes[0]!.capacity = 5;
    expect(optimum(shared, 500)).toBe(155);
    expect(() => evaluate(shared, 500, [first, last, small])).toThrow(/stock/);
  });

  it("distinguishes a second explicit lane from a repeated allocation", () => {
    const parallel = structuredClone(facts);
    parallel.lots[0]!.held = 0;
    parallel.lanes[0]!.capacity = 2;
    parallel.lanes.push({ ...parallel.lanes[0]!, id: "M", unitCostCents: 10 });
    const second = { ...first, laneId: "M", units: 1 };
    expect(optimum(parallel, 80)).toBe(220);
    expect(evaluate(parallel, 80, [first, second])).toBe(220);
    expect(() => evaluate(facts, 165, [{ ...first, units: 1 }, { ...first, units: 1 }, last])).toThrow(/repeat/);
  });

  it("rejects bad quantities, unfilled orders and incompatible references", () => {
    const bad: Allocation[][] = [
      [first], [{ ...first, units: 3 }],
      [{ ...small, lotId: "missing" }], [{ ...small, requestId: "missing" }], [{ ...small, laneId: "missing" }],
      ...[NaN, Infinity, 0, -1, 1.5].map(units => [{ ...small, units }]),
    ];
    for (const plan of bad) expect(() => evaluate(facts, 500, plan)).toThrow();
    for (const change of [{ from: "elsewhere" }, { to: "elsewhere" }, { days: 2 }]) {
      const cut = { ...facts, lanes: [{ ...facts.lanes[0]!, ...change }] };
      expect(() => evaluate(cut, 500, [small])).toThrow();
      expect(optimum(cut, 500)).toBe(0);
    }
    const mismatch = { ...facts, lots: facts.lots.map(lot => ({ ...lot, sku: "Y" })) };
    expect(() => evaluate(mismatch, 500, [small])).toThrow();
    expect(optimum(mismatch, 500)).toBe(0);
  });

  it("charges losses on submitted plans while the optimum may abstain", () => {
    const losses = { ...facts, requests: facts.requests.map(r => ({ ...r, unitPriceCents: 24 })) };
    expect(evaluate(losses, 500, [small])).toBe(-2);
    expect(evaluate(losses, 0, [])).toBe(0);
    expect(optimum(losses, 500)).toBe(0);
  });

  it("matches direct scoring of every allocation matrix on a tiny market", () => {
    const market = structuredClone(facts);
    market.requests[0]!.units = 2;
    market.requests[1]!.units = 1;
    market.lanes[0]!.capacity = 1;
    market.lanes.push({ ...market.lanes[0]!, id: "express", unitCostCents: 8, days: 0, capacity: 2 });

    // 8 triples. Each can independently carry zero through the order quantity.
    // This deliberately includes invalid matrices, with no DP or route pruning.
    let plans: Allocation[][] = [[]];
    for (const request of market.requests) {
      for (const lot of market.lots) {
        for (const lane of market.lanes) {
          plans = plans.flatMap(plan => Array.from({ length: request.units + 1 }, (_, units) =>
            units ? [...plan, { requestId: request.id, lotId: lot.id, laneId: lane.id, units }] : plan));
        }
      }
    }
    expect(plans).toHaveLength(3 ** 4 * 2 ** 4);
    for (const budget of [0, 25, 52, 53, 167, 171]) {
      let best = 0;
      for (const plan of plans) {
        try {
          best = Math.max(best, evaluate(market, budget, plan));
        } catch {
          // Infeasible matrix.
        }
      }
      expect(optimum(market, budget)).toBe(best);
    }
  });
});

describe("seeded opportunity cohorts", () => {
  it("replays the same prefix, rotates opaque labels and produces well-formed cases", () => {
    const cohort = worlds(31, 48);
    expect(worlds(31, 5)).toEqual(cohort.slice(0, 5));
    expect(worlds(32, 5)).not.toEqual(cohort.slice(0, 5));
    expect(new Set(cohort.map(row => row.id)).size).toBe(cohort.length);
    for (const { facts, cashCents } of cohort) {
      FulfillmentFacts.parse(facts);
      expect(Number.isSafeInteger(cashCents) && cashCents >= 0).toBe(true);
    }
  });

  it("retains controls and tests interaction effects regardless of row order", () => {
    const cohort = worlds(0, 24);
    const groups = cohort.map(row => row.family);
    expect(groups).toEqual(expect.arrayContaining(["unavailable", "loss-only", "shared-carrier", "costly-top-up"]));
    for (const family of new Set(groups)) expect(groups.filter(f => f === family)).toHaveLength(2);
    for (const { family, facts, cashCents } of cohort) {
      const best = optimum(facts, cashCents);
      const flipped = {
        ...facts, lots: [...facts.lots].reverse(), lanes: [...facts.lanes].reverse(),
        requests: [...facts.requests].reverse(),
      };
      expect(optimum(flipped, cashCents)).toBe(best);
      if (family === "unavailable" || family === "loss-only") expect(best).toBe(0);
      if (family === "shared-carrier" || family === "costly-top-up") {
        const single = facts.requests.map(r => ({ ...r, splitAllowed: false }));
        expect(optimum({ ...facts, requests: single }, cashCents)).toBeLessThan(best);
      }
    }
  });
});
