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
  expect(change("Accept before","New request. Accept before")).toMatchObject({net:"46.5"});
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

// Regression property
it("withdraws the estimate on contradictory terms even if the earlier wording remains in the same document", () => {
  for (const [at, correction] of [
    [0,"The credit is not guaranteed."], [1,"Factory B cancelled."], [2,"An additional fee applies."],
    [3,"The customer withdrew."], [3,"Payment was refunded."], [3,"The hold is no longer valid."],
    [3,"The customer is not committed."], [3,"The order was canceled."], [3,"All slots are unavailable."],
  ] as const) {
    const changed = records.map((r,i) => i !== at ? r : {versionId:randomUUID(), content:r.content+" "+correction});
    expect(volumeChange(m,changed,now),correction).toBeUndefined();
  }
  const changed = (s:string,t:string) => records.map(r=>({...r,content:r.content.replace(s,t)}));
  expect(volumeChange(m,changed("2034-03-02","2034-02-30"),now)).toBeUndefined();
  expect(volumeChange(m,changed("tariff P7,","tariff P7 and contract A92,"),now)).toBeUndefined();
  expect(volumeChange(m,changed("20 panels.","20 panels. Total 48 panels."),now)).toBeUndefined();
});

// Regression property
it("requires the complete set of disjoint locations before pooling orders", () => {
  const order = (location:string,n:number) => ({versionId:randomUUID(),
    content:"Next fiscal year on tariff P7. Factory "+location+" complete list of firm orders. "+n+" panels."});
  const rates = {...records[0]!, content:records[0]!.content+" Both factories count together."};
  const a=order("A",28), b=order("B",20), rest=[rates,...records.slice(2)];
  const split = [b,...rest,a];
  const combined=volumeChange(m,split,now)!;
  expect(combined).toMatchObject({net:"46.5",cost:"34",committed:48});
  expect(new Set(combined.versions)).toEqual(new Set(split.map(x=>x.versionId)));
  expect(Proposal.parse(creditProposal(combined)).source).toContain(a.versionId);
  expect(volumeChange(m,[...rest,order("A",49)],now)).toBeUndefined();
  expect(volumeChange(m,[...rest,a,order("A",20)],now)).toBeUndefined();
  expect(volumeChange(m,[...rest,a,b,order("C",1)],now)).toBeUndefined();
  expect(volumeChange(m,[...rest,a,{...b,content:b.content.replace("P7","P8")}],now)).toBeUndefined();
  expect(volumeChange(m,[...records.slice(2), records[0]!, a,b],now)).toBeUndefined();
});

// Regression property
it("recognizes noncommercial activity columns without ignoring a malformed position or a status correction", () => {
  expect(unrelatedTable({rows:[{member:"guest",status:"present",start:"noon"}]})).toBe(true);
  expect(unrelatedTable({rows:[{status:"revoked"}]})).toBe(false);
  expect(unrelatedTable({rows:[{member:"guest",status:"present"},{order:"A"}]})).toBe(false);
  expect(unrelatedTable({rows:[{contract:"A",status:"unknown"}]})).toBe(false);
});

// Regression property
it("resolves the common contract identity independently of label order and distinguishes firm prices from refusal", () => {
  const forms = ["P7 contract", "P7", "reference P7", "P7 agreement"];
  const byCode = records.map((r,i)=>({...r,content:r.content.replace(/tariff P7/i,forms[i]!) +
    (i===3 ? " The price is not negotiable." : "")}));
  expect(volumeChange(m,byCode,now)).toMatchObject({net:"46.5"});
  const update=(i:number,text:string) => volumeChange(m,byCode.map((r,k)=>k===i?{...r,content:r.content+text}:r),now);
  expect(update(1," Also under tariff AB9.")).toBeUndefined();
  expect(update(3," This buyer will not pay.")).toBeUndefined();
  expect(update(3," Payment is not guaranteed.")).toBeUndefined();
  expect(update(2," Payment was withdrawn.")).toBeUndefined();
  expect(volumeChange(m,byCode.map(r=>({...r,content:r.content.replace(/P7/g,"P7 or A1")})),now)).toBeUndefined();
});

it("withholds the comparison on an uncovered qualification while preserving an explicit fixed offer", () => {
  const changed = (index:number,qualifier:string) => volumeChange(m,records.map((r,i)=>i===index ?
    {versionId:randomUUID(),content:r.content+" "+qualifier}:r),now);
  for (const [index,clause] of [
    [0,"Eligibility is calculated per plant."], [0,"A countersignature is required."],
    [0,"Rebates apply solely to wholesale buyers."], [1,"A second registration controls the northern lot."],
    [2,"A $12 premium is payable."], [3,"The transfer was reversed."],
    [3,"The purchaser declines."], [3,"All available places are occupied."],
  ] as const) expect(changed(index,clause),clause).toBeUndefined();
  expect(changed(3,"The stated price is not negotiable.")).toMatchObject({net:"46.5"});
  // Settlement timing alone does not establish a pooled tariff.
  expect(volumeChange(m,records.map(r=>({...r,content:r.content.replace("combined invoice","invoice")})),now))
    .toBeUndefined();
});

// Regression property
it("requires the whole clause to support the price even when the quote and dates are intact", () => {
  const append = (at:number, note:string) => volumeChange(m,records.map((row,i)=>i!==at ? row :
    {versionId:randomUUID(),content:row.content.slice(0,-1)+note+"."}),now);
  for (const [index,qualification] of [
    [0,", aggregate invoicing omits one location"], [0,", provided dispatch signs"],
    [1,", firm orders only for Factory A"], [2," and all service costs exclude installation"],
    [3,", with delivery rights held by another party"],
    [3,", "+"and ".repeat(1500)+"fulfillment awaits a signature"],
  ] as const) expect(append(index,qualification)).toBeUndefined();
  expect(append(0,". Both factories count together")).toMatchObject({net:"46.5"});
  const alternate = records.map(r => ({ ...r,content:r.content.replace("At least","If purchases reach")
    .replace("retroactive to all units","from the first unit").replace("Factory A","A factory")
    .replace("Request for","The buyer offers") }));
  expect(volumeChange(m,alternate,now)).toMatchObject({net:"46.5"});
});
