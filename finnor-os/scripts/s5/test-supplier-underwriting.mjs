import assert from "node:assert/strict";
import { evaluateSupplierScenarios, verifySupplierScenarios } from "../../packages/private-equity/src/supplier-underwriting.ts";
const offers = [
  ["both","both","60","0","NONE"],
  ["one","one","44","0","NONE"],
  ["fixed","one","39","6","FIXED"],
  ["contingent","one","39","6","ONLY_AGAINST_IRREVOCABLE_COLLECTION"],
].map(([id,routes,upfront,deferred,obligation]) => ({id,routes,upfront,deferred,obligation,termRef:"receipt-"+id,
  enforceable:true,availableAt:10,bindingUntil:51}));
const original = { tenantId:"tenant",workId:"work",principalId:"buyer",entityId:"entity",rights:"rights",
  originalDeadline:19,evidence:"source-17",revision:"17",currency:"USD",dates:[10,20,30,40,50],opening:"180",
  prior:"36",floor:"100",amendment:"0",collection:"62",lossLimit:"60",offers,
  answer:{ref:"classification",recipient:"buyer",availableAt:10,expiresAt:19,allowed:true,route:"B",fee:"0"} };
const current = {...original,amendment:"3",revision:"18",evidence:"source-18"};
const evaluate = (b,id="contingent") => evaluateSupplierScenarios(b,id,11);
const old = evaluate(original,"one"), revised = evaluate(current);
assert.equal(old.status,"CHECKED");
assert.equal(revised.status,"CHECKED");
assert.notEqual(old.basisDigest,revised.basisDigest);
assert.equal(revised.executionAuthorityGranted,false);
assert.equal(revised.recognitionGranted,false);
for (const [b,expected] of [[original,[84,100,99,105]],[current,[81,97,96,102]]]) {
  const result = evaluate(b);
  assert.deepEqual(result.alternatives.map(a=>Number(a.worst.balance)),expected);
  for (const [i,a] of result.alternatives.entries()) {
    const up = [60,44,39,39][i]+Number(b.amendment);
    for (const [j,s] of a.scenarios.entries()) {
      const receipt = [1,3,5][j], due = [5,5,2,receipt][i];
      assert.deepEqual(s.dates.map(x=>Number(x.balance)),[0,1,2,3,4].map(t=>144-up+(t>=receipt?62:0)-(t>=due?6:0)));
      assert.equal(s.contingentOutstanding,(i===3 && j===2)?"6":"0");
    }
    const tamper=structuredClone(a.scenarios);
    tamper[1].dates[2].balance="1000";
    assert(!verifySupplierScenarios(b,b.offers[i],tamper));
    assert(!verifySupplierScenarios(b,b.offers[i],a.scenarios.slice(0,2)));
  }
}
assert.equal(evaluate(current,"one").status,"REJECTED");
assert.deepEqual(evaluate(current,"fixed").selected.worst,{event:"late",date:30,balance:"96"});
assert.equal(revised.selected.downside.loss,"39");
assert.deepEqual(revised.selected.funding,["42","0","0","0","0"]);
for (const change of [b=>b.answer=null,b=>b.answer.availableAt++,b=>b.answer.allowed=false,b=>b.answer.recipient="someone",
  b=>b.answer.expiresAt=11,b=>b.offers[3].enforceable=false,b=>b.offers[3].bindingUntil=50,b=>b.answer.fee="3",
  b=>b.lossLimit="38",b=>b.collection="5",b=>b.prior="42",b=>b.offers[3].obligation="FIXED"]) {
  const b=structuredClone(current);
  change(b);
  assert.equal(evaluate(b).status,"REJECTED");
}
assert.equal(evaluateSupplierScenarios(current,"contingent",19).status,"UNRESOLVED");
assert.equal(evaluate(current,"proposal-only").status,"UNRESOLVED");
assert.equal(evaluate({...current,opening:"1e9"}).status,"UNSUPPORTED");
console.log("24 dated scenarios and refusal controls passed");
