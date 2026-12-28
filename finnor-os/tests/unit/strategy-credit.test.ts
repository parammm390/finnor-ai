import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { creditProposal, marginalInvoice, volumeChange } from "../../packages/orchestration/src/strategy-credit";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";
import { Proposal } from "../../packages/shared-types/src/mission-ports";
import { unrelatedTable } from "../../packages/orchestration/src/strategy-operations";

const companyId = randomUUID();
const m = { intent: { horizon:"next_fiscal_year" }, reportingCurrency:"EUR", basis:{currency:"EUR", companyId},
  period:{startAt:"2034-01-01T00:00:00Z",endAt:"2035-01-01T00:00:00Z"},
  root:{entityType:"external_organization",entityId:companyId} } as AcceptedMandate;
const now = Date.parse("2033-12-01T00:00:00Z");
const records = [
  "Tariff P7. Next fiscal year, the combined invoice price is EUR 14 per unit. At least 50 panels earn a rebate of EUR 1.25 per unit retroactive to all units. Guaranteed settlement within the same fiscal year.",
  "Next fiscal year tariff P7, complete list of firm orders. Factory A 28 panels. Factory B 20 panels.",
  "Tariff P7. Handling costs are EUR 3 per unit. No other incremental costs.",
  "Next fiscal year on tariff P7. Request for two extra panels, prepaid EUR 9 per unit nonrefundable. Two spare slots. Accept before 2034-03-02T14:00:00Z. Delivery 2034-03-04T00:00:00Z.",
].map(content => ({ versionId:randomUUID(), content }));

// Regression property
it("reprices the existing obligation once, holds gross cash and does not credit a prospective tier retrospectively", () => {
  const q = volumeChange(m,records,now)!;
  expect(q).toMatchObject({standalone:"-16",gain:"62.5",cost:"34",net:"46.5"});
  expect(Proposal.parse(creditProposal(q))).toMatchObject({cashRequired:"34",projectedNet:"46.5"});
  const change = (a:string,b:string) => volumeChange(m,records.map(r => ({...r,content:r.content.replace(a,b)})),now);
  expect(change("on tariff P7","under P7")).toMatchObject({net:"46.5"});
  expect(change("on tariff P7","under P8")).toBeUndefined();
  expect(change("retroactive to all units","from unit 50 onward")).toMatchObject({gain:"1.25",net:"-14.75"});
  expect(change("28 panels","32 panels")).toMatchObject({gain:"2.5",net:"-13.5"});
  expect(change("two extra","three extra")).toBeUndefined();
  expect(change("Handling costs","Tentative handling costs")).toBeUndefined();
  expect(change("Request for","Revoked request for")).toBeUndefined();
  expect(change("prepaid EUR","prepaid USD")).toBeUndefined();
  expect(change("retroactive to all units","with an unspecified basis")).toBeUndefined();
  expect(volumeChange(m,[...records,records[1]!],now)).toBeUndefined();
  expect(volumeChange(m,records,Date.parse(q.deadline))).toBeUndefined();
  expect(volumeChange(m,records.slice(1),now)).toBeUndefined();
});

// Regression property
it("matches the change in the complete invoice on either side of each price boundary", () => {
  for(let threshold=1;threshold<=12;threshold++) for(let committed=0;committed<=15;committed++)
    for(let additional=1;additional<=4;additional++) for(const firstEligible of new Set([1,threshold])) {
      const invoice=(n:number) => Array.from({length:n},(_,index)=>
        1000 - (n>=threshold && index+1>=firstEligible ? 175 : 0)).reduce((a,b)=>a+b,0);
      const answer=marginalInvoice({committed,threshold,additional,firstEligible,price:"9.5",unitCost:"10",serviceCost:"0.5",credit:"1.75"});
      expect(Number(answer!.net)*100).toBe(900*additional+invoice(committed)-invoice(committed+additional));
    }
});

// Regression property
it("separates unrelated spreadsheets without throwing away an invalid operating row", () => {
  expect(unrelatedTable({rows:[{color:"red",aisle:"N"}]})).toBe(true);
  expect(unrelatedTable({rows:[{color:"red"},{gross_outlay:"unknown"}]})).toBe(false);
  expect(unrelatedTable({rows:[{color:"red"}],orders:[]})).toBe(false);
});
