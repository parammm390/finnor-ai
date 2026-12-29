import { describe, expect, it } from "vitest";
import type { FulfillmentFacts } from "../../packages/shared-types/src/fulfillment-discovery";
import { reviewFulfillment, searchFulfillment } from "../../packages/orchestration/src/fulfillment-discovery";

// No individual lot can cover the large request. The two together can, if the
// protected reserve survives and the incremental cost is funded before delivery.
const base: FulfillmentFacts = {
  source: "Orders at opening", asOf: "2026-01-01T09:00:00Z", currency: "USD",
  lots: [
    { id: "a", site: "a", sku: "p", units: 4, held: 2, readyDay: 0, unitCostCents: 100 },
    { id: "b", site: "b", sku: "p", units: 3, held: 0, readyDay: 1, unitCostCents: 200 },
  ],
  lanes: [
    { id: "ax", from: "a", to: "x", capacity: 2, days: 2, unitCostCents: 25 },
    { id: "bx", from: "b", to: "x", capacity: 5, days: 1, unitCostCents: 10 },
  ],
  requests: [
    { id: "big", sku: "p", destination: "x", units: 5, dueDay: 2, unitPriceCents: 300, splitAllowed: true },
    { id: "small", sku: "p", destination: "x", units: 2, dueDay: 2, unitPriceCents: 350, splitAllowed: false },
  ],
};

describe("Unfilled orders", () => {
  it("finds a joint shipment with no supplied plan and accounts for displaced demand", () => {
    const r = reviewFulfillment(base, 880);
    expect(r).toMatchObject({ status: "candidate", exhaustive: true, costCents: 880, revenueCents: 1500,
      contributionCents: 620, singleSourceCents: 450, verifiedCash: null, verifiedProfit: null, executionAuthorityGranted: false });
    expect(r.plan).toEqual([
      { requestId: "big", lotId: "a", laneId: "ax", units: 2 },
      { requestId: "big", lotId: "b", laneId: "bx", units: 3 },
    ]);
    expect(reviewFulfillment(base, 879).contributionCents).toBe(450);
  });
  it("respects time, reserves, complete delivery and explicit split consent", () => {
    for (const change of ["time", "reserve", "consent", "sku"]) {
      const input = structuredClone(base);
      input.requests.pop();
      if (change === "time") input.lanes[1]!.days++;
      if (change === "reserve") input.lots[1]!.held = 1;
      if (change === "consent") input.requests[0]!.splitAllowed = false;
      if (change === "sku") input.lots[1]!.sku = "q";
      expect(reviewFulfillment(input, 5000)).toMatchObject({ status: "no_gain", exhaustive: true, plan: [] });
    }
  });
  it("does not spend the entire budget assigning the same ten units to thirty customers", () => {
    const input = structuredClone(base);
    input.lots = Array.from({ length: 10 }, (_, k) => ({ ...base.lots[0]!, id: "l" + k, held: 0, units: 1 }));
    input.lanes = Array.from({ length: 12 }, (_, k) => ({ ...base.lanes[0]!, id: "x" + k, capacity: 29 }));
    input.requests[0]!.units = 30;
    input.requests[1]!.units = 1;
    expect(reviewFulfillment(input, 15000)).toMatchObject({ exhaustive: true, contributionCents: 225 });
  });
  it("never calls a truncated search proof of no gain", () => {
    expect(searchFulfillment(base, 880, "peer", 1)).toMatchObject({ exhaustive: false, steps: 1 });
  });
  it("rejects duplicate IDs, fractional cents, spurious grants and forecasts supplied as answers", () => {
    for (const input of [{ ...base, lots: base.lots.concat(base.lots) }, { ...base, authority: true },
      { ...base, contributionCents: 999 }]) expect(() => reviewFulfillment(input, 9999)).toThrow();
    for (const cost of [2.1, NaN, Infinity, -1]) expect(() => reviewFulfillment(base, cost)).toThrow();
  });
});

it("detects a bottleneck inside each origin instead of starving the next feasible order", () => {
  const facts = structuredClone(base);
  facts.lots = Array.from({ length: 5 }, (_, i) => ({
    ...base.lots[0]!, id: "l" + i, site: i ? "a" : "b", units: i ? 3 : 1, held: 0,
  }));
  facts.lanes = facts.lots.map(({site}, i) => ({
    ...base.lanes[0]!, id: "f" + i, from: site, unitCostCents: 0, capacity: i ? 2 : 4,
  }));
  facts.requests = facts.requests.map(r => ({ ...r, units: r.splitAllowed ? 10 : 2, unitPriceCents: 200 }));
  expect(reviewFulfillment(facts, 10000)).toMatchObject({
    contributionCents: 200, exhaustive: true, plan: [{ requestId: "small", units: 2 }],
  });
});

it("stops enumerating equivalent routings when an incumbent reaches the market ceiling", () => {
  const facts = structuredClone(base);
  facts.lots = [2101,1921,1954,2045,1821].map((unitCostCents,i) => ({
    ...base.lots[0]!, id: "l" + i, units: i === 4 ? 1 : 3, held: 0, unitCostCents,
  }));
  facts.lanes = [504,198].map((unitCostCents,i) => ({
    ...base.lanes[0]!, id: "f" + i, capacity: i ? 4 : 9, unitCostCents,
  }));
  facts.requests = facts.requests.map(r => ({...r, units: r.splitAllowed ? 13 : 2, unitPriceCents: r.splitAllowed ? 3242 : 2630}));
  expect(reviewFulfillment(facts,34190)).toMatchObject({exhaustive:true, contributionCents:10934});
});
