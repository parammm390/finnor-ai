import { expect, it } from "vitest";
import { availableHeadroom, challengeStrategies } from "../../packages/orchestration/src/mandate-strategy";
import { productionProposal } from "../../packages/orchestration/src/strategy-production";
import { readOperations } from "../../packages/orchestration/src/strategy-operations";
import { Proposal } from "../../packages/shared-types/src/mission-ports";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";

const at = (d: number) => new Date(Date.UTC(2031,1,d)).toISOString();
const now = Date.parse(at(1)), companyId = "6662641f-60d9-4bed-bd0d-845118ab44c1";
const terms = { party:"west", status:"indicative", inspector:"keeper", batch:"run",
  debit:"90", minimumCash:"18", inspectionCost:"3", until:at(3) };
const m = { root:{entityType:"external_organization",entityId:companyId}, reportingCurrency:"EUR",
  period:{startAt:at(1),endAt:at(25)},basis:{companyId,currency:"EUR",availableCash:"100",liquidityFloor:"50",
    fundingCap:"150",approvalLimit:"149",commitments:[{amount:"20",dueAt:at(8)}], reservedDecisions:[]}
} as unknown as AcceptedMandate;
function lab() {
  const orders = [45,40,31,10].map((proceeds,i)=>({id:"n"+i,sku:"returnable",term:"T",units:1,cost:"1",outlay:"1",
    proceeds:String(proceeds),ship:at(5),settle:at(10)}));
  return {companyId,currency:"EUR",validUntil:at(20),stock:[{sku:"returnable",free:4},{sku:"bench",free:1}],
    movements:[{batch:"run",sku:"bench",quantity:-1},{batch:"run",sku:"check",quantity:1}],
    batches:[{term:"T",id:"run",start:at(7),finish:at(9),cost:"90",outlay:"90"}],
    orders:[...orders,{id:"test",term:"R",sku:"check",proceeds:"130",ship:at(11),settle:at(12),cost:"1",outlay:"1",units:1}],
    terms:[{id:"T",expires:at(15),status:"open",dealing:{...terms}},{id:"R",expires:at(15),status:"open"}]};
}
function run(snapshot:unknown, mandate=m, limit?:number) {
  const data=readOperations(mandate,[{version:"35ad4fa4-557f-455c-b85e-d9d5418e7eb6",snapshot}],now)!;
  return Proposal.parse(productionProposal(data,mandate,now,availableHeadroom(mandate),limit));
}

it("chooses whole receivables jointly and prices the reservation before conceding",()=>{
  const result=run(lab());
  expect(result.projectedNet).toBe("122");
  expect(result.production?.exchange).toMatchObject({stage:"draft",offset:"71",payable:"19",cash:"27",gross:"98",
    remaining:"3",conditionalNet:"158",orders:["n1","n2"],schedule:{orders:["n0","n1","n2","n3","test"]}});
  const terms=structuredClone(m);
  terms.basis!.approvalLimit="97";
  // One fewer order covers the gross cap even though it reduces margin.
  expect(run(lab(),terms).production?.exchange).toMatchObject({gross:"97",conditionalNet:"149",
    schedule:{orders:["n0","n1","n2","test"]}});
  terms.basis!.approvalLimit="95";
  expect(run(lab(),terms).production?.exchange).toBeUndefined();
  terms.basis!.approvalLimit="149";
  for (const reserved of ["pricing","contact","procurement","capacity","unclear"]) {
    terms.basis!.reservedDecisions=[reserved];
    expect(challengeStrategies(terms,[result],"200",[],undefined,new Date(now)).proposals[0]?.production?.exchange).toBeUndefined();
  }
  const better={...result,key:"separate",production:undefined,projectedNet:"160",exposure:"other"};
  expect(challengeStrategies(m,[result,better],"200",[],undefined,new Date(now)).proposals[0]?.production?.exchange).toBeUndefined();
  expect(run(lab(),m,20).production?.exchange).toBeUndefined();
});

it("compares exact concessions against every subset under distinct cash and delivery limits",()=>{
  for(const balance of [10,20,30,41]) for(const floor of [0,15,20,25,37]) {
    const test=lab(), mandate=structuredClone(m);
    mandate.basis!.availableCash=String(balance+70);
    test.terms[0]!.dealing!.minimumCash=String(floor);
    const result=run(test,mandate).production?.exchange;
    let best=122;
    // Each of four small orders can be dropped, sold separately or offset.
    for (let k=0;k<81;k++) {
      let proceeds=0, offset=0, used=0;
      for(let i=0;i<4;i++) {
        const mode=Math.floor(k/3**i)%3;
        const amount=Number(test.orders[i]!.proceeds);
        if(mode) {proceeds+=amount;used++}
        if(mode===2) offset+=amount;
      }
      if(!offset || offset>90) continue;
      const charge=Math.max(90,offset+floor)+used+4;
      if(charge-offset<=balance) best=Math.max(best,proceeds+130-charge);
    }
    expect(result?.conditionalNet).toBe(best>122 ? String(best) : undefined);
  }
});

it("will not recycle a consumed invoice, infer permission from silence or evade refusal through an alias",()=>{
  const f=lab();
  f.terms.push({id:"OTHER",status:"open",expires:at(16)});
  const refused={id:"alias",expires:at(16),status:"open",dealing:{party:"west",status:"refused"}};
  expect(run({...f,terms:[...f.terms,refused]}).production?.exchange).toBeUndefined();
  for (const change of [{until:at(1)},{inspector:"west"},{debit:"91"},{batch:"x"},{minimumCash:"30"}]) {
    Object.assign(f.terms[0]!,{dealing:{...terms,...change}});
    expect(run(f).production?.exchange).toBeUndefined();
  }
  f.terms[0]!.dealing={...terms};
  f.orders.forEach(o=>o.settle=o.ship);
  expect(run(f).production?.exchange).toBeUndefined();
});

it("keeps fewer titles exposed when the same margin fits either arrangement",()=>{
  const m2=structuredClone(m);
  m2.basis!.availableCash="135";
  const draft=run(lab(),m2).production?.exchange;
  expect(draft).toMatchObject({conditionalNet:"158",orders:["n0"],cash:"53",remaining:"12"});
  m2.basis!.availableCash="100";
  expect(run(lab(),m2).production?.exchange).toMatchObject({conditionalNet:"158",orders:["n1","n2"],cash:"27"});
});
