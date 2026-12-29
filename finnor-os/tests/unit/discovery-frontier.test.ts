import { expect, it } from "vitest";
import { investigate } from "../../scripts/discovery-lab/frontier";
import { optimum, evaluate } from "../../scripts/discovery-lab/oracle";
import { type FulfillmentFacts } from "../../packages/shared-types/src/fulfillment-discovery";

const f: FulfillmentFacts = {
  source:"Quotes", asOf:"2026-01-01T09:00:00Z", currency:"USD",
  lots: ["a","b"].map(site => ({id:site,sku:"p",site,units:5,held:2,unitCostCents:100,readyDay:0})),
  lanes: ["a","b"].map((from,i) => ({id:from,from,to:"x",capacity:3-i,days:0,unitCostCents:10})),
  requests:[{ id:"r",sku:"p",destination:"x",units:6,unitPriceCents:200,dueDay:0,splitAllowed:false }],
};
it("finds interacting constraints with zero individual value and accounts for funding and break-even", () => {
  const original = structuredClone(f);
  const r = investigate(f, 720);
  expect(r).toMatchObject({permitsComparison:true,tested:6,unfinished:0,possible:6,
    best:{onlyTogether:true,gainCents:540,maxFeeCents:60,changes:["r accepts split delivery","b offers one more freight slot"]}});
  expect(f).toEqual(original);
  expect(investigate(f,659).best).toBeNull();
  expect(investigate(f,660).best?.maxFeeCents).toBe(0);
  expect(investigate(f,1200).best?.maxFeeCents).toBe(539);
  const counter = structuredClone(f);
  counter.lanes[1]!.capacity++;
  expect(optimum(counter,720)).toBe(0);
  counter.requests[0]!.splitAllowed = true;
  expect(evaluate(counter,720,r.best!.plan)).toBe(optimum(counter,720));
  expect(investigate(counter,720).best).toBeNull();
  counter.lanes[1]!.capacity--;
  expect(optimum(counter,720)).toBe(0);
  expect(investigate(counter,720).best?.onlyTogether).toBe(false);
});
