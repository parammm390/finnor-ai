import { expect, it } from "vitest";
import { marketFixture } from "../../scripts/w4/market-fixture";
import { compileOperatingProgram } from "../../packages/private-equity/src/demand-to-business/compiler";
import { checkOperatingProgram } from "../../packages/private-equity/src/demand-to-business/checker";
import { W4_BOUNDS, type GrowthInput } from "../../packages/private-equity/src/demand-to-business/contracts";

const now = Date.parse("2027-02-01T00:00:00Z");
function market() {
  const f = marketFixture(now), { input, buyers } = f;
  for (const c of input.capabilities) {
    c.capacityUnits = c.supportCapacityUnits = 2;
    c.prerequisites = [];
  }
  input.demands = input.capabilities.map((c, i) => ({
    ...input.demands[0]!, id: c.id, outcomeIds: c.outcomeIds, buyerIds: i === 0 ? buyers : [buyers[0]!],
  }));
  return f;
}

// Exhaust every skip or assignment on small, single-capability markets independently
// of the compiler. The test limit applies to both delivery and aftercare.
function oracle(input: GrowthInput) {
  const used = new Map<string, number>();
  let best = { buyers: 0, cost: 0n };
  function walk(i: number, buyers: number, cost: bigint) {
    if (cost > BigInt(input.test.maxMoney.minor) || buyers > input.test.maxContacts) return;
    if (i === input.population.length) {
      if (buyers > best.buyers || buyers === best.buyers && cost < best.cost) best = { buyers, cost };
      return;
    }
    walk(i + 1, buyers, cost);
    const buyer = input.population[i]!;
    if (Date.parse(buyer.consentValidUntil) <= Date.parse(input.test.closesAt)) return;
    for (const demand of input.demands.filter(d => d.buyerIds.includes(buyer.buyerId))) {
      const cap = input.capabilities.find(c => c.outcomeIds.includes(demand.outcomeIds[0]!))!;
      const prior = used.get(cap.id) ?? 0, units = input.terms.maximumUnitsPerBuyer;
      if (prior + units > cap.capacityUnits - cap.committedUnits
        || prior + units > cap.supportCapacityUnits - cap.committedSupportUnits) continue;
      used.set(cap.id, prior + units);
      walk(i + 1, buyers + 1, cost + BigInt(units) * (BigInt(cap.unitCost!.minor) + BigInt(cap.unitSupportCost!.minor)));
      used.set(cap.id, prior);
    }
  }
  walk(0, 0, 0n);
  return best;
}

it("moves the flexible buyer to reconciliation so both get served, in every input order", () => {
  const { input, identity, buyers } = market();
  for (let order = 0; order < 8; order++) {
    const cut = structuredClone(input);
    if (order & 1) cut.population.reverse();
    if (order & 2) cut.demands.reverse();
    if (order & 4) cut.capabilities.reverse();
    const p = compileOperatingProgram(cut, identity, now);
    expect(p.assignedExposure).toHaveLength(oracle(cut).buyers);
    expect(p.assignedExposure.map(a => [a.buyerId, p.offers.find(o => o.id === a.offerId)!.demandId]).sort())
      .toEqual([[buyers[0], "reconcile"], [buyers[1], "ingest"]].sort());
    expect(checkOperatingProgram(cut, p, identity, now).disposition).toBe("CHECKED_DEVELOPMENT");
  }
});

it("checks the entire package before ranking it and respects the last possible acceptance", () => {
  const { input, identity, iso, money } = marketFixture(now);
  input.capabilities.push({ ...input.capabilities[0]!, id: "express", outcomeIds: input.demands[0]!.outcomeIds,
    unitCost: money("800") });
  input.permittedCapabilityIds.push("express");
  input.capabilities[0]!.deliveryLeadHours = input.capabilities[1]!.deliveryLeadHours = 115;
  const p = compileOperatingProgram(input, identity, now);
  expect(p.offers[0]?.capabilityIds).toEqual(["express"]);
  input.capabilities[0]!.deliveryLeadHours = input.capabilities[1]!.deliveryLeadHours = 12;
  input.capabilities[0]!.validUntil = iso(70); // 36h close + 24h delivery + 24h support
  expect(compileOperatingProgram(input, identity, now).offers[0]?.capabilityIds).toEqual(["express"]);
  input.capabilities[0]!.validUntil = iso(-1);
  input.capabilities.pop();
  expect(compileOperatingProgram(input, identity, now).offers).toHaveLength(0);
});

it("keeps a more expensive cover when the cheap capability is needed elsewhere", () => {
  const { input, identity, buyers, money } = market();
  input.capabilities[0]!.outcomeIds = ["accepted-input", "checked-reconciliation"];
  input.demands[0]!.buyerIds = [buyers[1]!];
  const p = compileOperatingProgram(input, identity, now);
  expect(p.assignedExposure).toHaveLength(2);
  input.test.maxMoney = money("500");
  const limited = compileOperatingProgram(input, identity, now);
  expect(limited.assignedExposure).toHaveLength(1);
  expect(limited.search.complete).toBe(true);
});

it("matches exhaustive legal assignments including cost ties, refusals, and budget changes", () => {
  const { input, identity, buyers, money, iso } = market();
  for (let mask = 1; mask <= 3; mask++) for (let n = 0; n < 12; n++) {
    input.demands[1]!.buyerIds = buyers.filter((_, i) => (mask & (1 << i)) !== 0);
    input.capabilities[0]!.unitCost = money(String(100 * (n % 5)));
    input.test.maxMoney = money(String(n * 100));
    input.population[0]!.consentValidUntil = iso(n % 4 ? 250 : 36);
    const p = compileOperatingProgram(input, identity, now);
    const cost = p.assignedExposure.reduce((s, a) =>
      s + BigInt(p.offers.find(o => o.id === a.offerId)!.unitLifecycleCost.minor), 0n);
    expect({ buyers: p.assignedExposure.length, cost }).toEqual(oracle(input));
    expect(p.search.complete).toBe(true);
  }
});

it("retains a checked incumbent and an explicit unresolved tail under the native node cap", () => {
  const { input, identity } = market();
  input.capabilities = Array.from({ length: 30 }, (_, n) => ({ ...input.capabilities[0]!,
    id: String(n), outcomeIds: [String(n % 10)] }));
  input.permittedCapabilityIds = input.capabilities.map(c => c.id);
  input.demands = [{ ...input.demands[0]!, outcomeIds: input.capabilities.slice(0, 10).map(c => c.id) }];
  input.terms.maximumUnitPrice.minor = "9000";
  const p = compileOperatingProgram(input, identity, now);
  expect(p.search.complete).toBe(false);
  expect(p.search.visited).toBeLessThanOrEqual(W4_BOUNDS.searchNodes);
  expect(p.assignedExposure.length).toBeGreaterThan(0);
  expect(checkOperatingProgram(input, p, identity, now).reasons).toEqual([]);
  expect(checkOperatingProgram(input, { ...p, gaps: [] }, identity, now).reasons).toContain("SEARCH_UNCERTAINTY_HIDDEN");
});

it("does not mistake safety of the submitted subset for a proof about the original market",async()=>{
  const {deadlineMarket}=await import("../../scripts/w4/market-fixture");
  const {input,identity,iso}=deadlineMarket(now);
  const compile=()=>compileOperatingProgram(input,identity,now);
  const check=(p:ReturnType<typeof compile>)=>checkOperatingProgram(input,p,identity,now).reasons;
  input.originalDeadlineAt=iso(8);
  const fast=compile();
  expect(fast.offers[0]?.unitLifecycleCost.minor).toBe("400");
  input.originalDeadlineAt=iso(11);
  const slow=compile();
  expect(slow.offers[0]?.unitLifecycleCost.minor).toBe("300");
  expect(check(slow)).toEqual([]);
  expect(check({...slow,offers:[],assignedExposure:[]})).toContain("FEASIBLE_OFFER_OMITTED");
  expect(check({...slow,assignedExposure:slow.assignedExposure.slice(1)})).toContain("FEASIBLE_BUYER_OMITTED");
  expect(check({...slow,offers:fast.offers,assignedExposure:fast.assignedExposure})).toContain("INFERIOR_LIFECYCLE_EXPOSURE");
  expect(check({...slow,search:{...slow.search,visited:W4_BOUNDS.searchNodes}})).toContain("UNCERTIFIED_SEARCH_EXHAUSTION");
  input.demands[0]!.validUntil=input.test.closesAt;
  expect(compile().offers).toHaveLength(0);
});

it("charges the shared support resource across buyers even when delivery is abundant",()=>{
  const { input,identity }=marketFixture(now);
  input.capabilities[0]!.supportCapacityUnits=2;
  const p=compileOperatingProgram(input,identity,now);
  expect(p.assignedExposure).toHaveLength(1);
  const inflated={...p,assignedExposure:[...p.assignedExposure,{...p.assignedExposure[0]!,
    buyerId:input.population.find(x=>x.buyerId!==p.assignedExposure[0]!.buyerId)!.buyerId}]};
  expect(checkOperatingProgram(input,inflated,identity,now).reasons).toContain("ORIGINAL_JOINT_CAPACITY_OR_COST_EXCEEDED");
  expect(checkOperatingProgram(input,p,identity,now).reasons).toEqual([]);
});
