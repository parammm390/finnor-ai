import { describe, expect, it } from "vitest";
import { designOfferTest, evaluateOfferTest } from "../../packages/orchestration/src/operating-offers";

const terms = { unit: "USD", offers: ["weekday", "weekend"], capacity: 30000, lower: 0, upper: 1000,
  days: 28, outcome: { basis: "contribution", contactCost: 1, fixedCost: 10000 } };
const panel = (n: number, last = 650) => {
  const cell = (key: string, means: number[]) => ({ key, arms: means.map(v => ({ n, total: n * v })) });
  return { kind: "parallel-randomized", cohort: "group" + n, population: n * 6,
    cells: [cell("frequent", [800,820,790]), cell("rare", [100,110,last])] };
};
const h = panel(10000), a = panel(11000), b = panel(12000);
const plan = designOfferTest(terms, h)!;
describe("randomized offers", () => {
  it("prices the difference from not contacting, including every nonbuyer and both costs", () => {
    expect(plan.cost).toBe(40000);
    expect(plan.policy.map(c => c.mix)).toEqual([[30000,0,0], [0,0,30000]]);
    expect(plan.rivals.response.map(c => c.mix)).toEqual([[0,30000,0], [30000,0,0]]);
    const result = evaluateOfferTest(plan, a, b)!;
    expect(result.left.hold.point).toBe(30000 * 550 - 40000);
    expect(result.right.response.point).toBe(30000 * (550 - 20));
    expect(result.forecastCents).toBe(result.left.hold.lower);
    expect(result.forecastCents).toBeGreaterThan(0);
    expect(result.left.hold.lower).toBeLessThan(result.left.hold.point);
  });
  it("withholds spend-only results, unprofitable contacts, weak samples and reversals", () => {
    const spend = designOfferTest({ ...terms, outcome: { basis: "spend" } }, h)!;
    expect(evaluateOfferTest(spend, a, b)).toMatchObject({ clears: true, forecastCents: null });
    for (const outcome of [{ ...terms.outcome, fixedCost: 1e8 }, { ...terms.outcome, contactCost: 800 }])
      expect(evaluateOfferTest(designOfferTest({ ...terms, outcome }, h)!, a, b)?.forecastCents).toBeNull();
    expect(evaluateOfferTest(plan, panel(3), b)?.forecastCents).toBeNull();
    expect(evaluateOfferTest(plan, b, panel(11000, 20))?.forecastCents).toBeNull();
  });
  it("respects a partial lottery, different group sizes, shared controls and cell order", () => {
    const small = designOfferTest({ ...terms, capacity: 123 }, h)!;
    expect(small.policy[1]?.mix).toEqual([29877,0,123]);
    expect(small.rivals.first[0]?.mix[1]).toBe(61.5);
    const altered = panel(11000);
    altered.cells.reverse();
    altered.cells[0]!.arms[2] = { n: 18001, total: 18001 * 650 };
    altered.population += 7001;
    const result = evaluateOfferTest(small, altered, b)!;
    expect(result.left.hold.point).toBe(123 * 549 - 10000);
    expect(result.left.second.point).toBe(61.5 * (550 - (-10)));
  });
  it("rejects changed support, duplicate evidence, missing arms, impossible totals and unknown fields", () => {
    for (const bad of [{ ...a, cohort: h.cohort }, { ...b, cohort: "new" },
      { ...a, population: 7 }, { ...a, cells: [a.cells[0],a.cells[0]] },
      { ...a, cells: [a.cells[0], { ...a.cells[1], key: "new" }] }])
      expect(evaluateOfferTest(plan, bad, b)).toBeNull();
    for (const invalid of [{ n: 2, total: -1 }, { n: 2, total: 2001 }, { n: 2, total: 1.1 }, { n: 2, total: 0, extra: true }]) {
      const damaged = panel(2);
      damaged.cells[0]!.arms[0] = invalid;
      expect(designOfferTest(terms, damaged)).toBeNull();
    }
    const missing = panel(200);
    missing.cells[0]!.arms.shift();
    expect(designOfferTest(terms, missing)).toBeNull();
    for (const v of [{ capacity: 60001 }, { unit: "CAD" }, { offers: ["a","a"] }, { outcome: { basis: "contribution" } }])
      expect(designOfferTest({ ...terms, ...v }, h)).toBeNull();
  });
});
