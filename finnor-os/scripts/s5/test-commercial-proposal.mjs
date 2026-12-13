// Run against a separate reviewed checkout of the planner, or a composed tree.
// Nothing in this fixture grants authority outside the local comparison.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "@finnor/planning";
import { verifyCommercialProposal } from "../../packages/private-equity/src/supplier-underwriting.ts";
import { testEvidence, testState } from "../../packages/epistemic-runtime/src/test-support.ts";
import { consumeActionBudget } from "../../packages/epistemic-runtime/src/information-actions.ts";

const planner = file=>import(pathToFileURL(resolve(process.argv[2]??"..","finnor-os",file)).href);
const {proposeCommercialChoices} = await planner("packages/orchestration/src/commercial-choices.ts");
const {commercialFixture} = await planner("tests/helpers/commercial-choices.ts");
for (const amendment of ["0","3"]) {
  const {scope,terms,at} = commercialFixture();
  terms.dueNow=amendment;
  scope.basis=amendment==="0"?"v17":"v18";
  const rights={current:()=>true,inquire:()=>({authorizationRefs:["release"],independentlyVerified:false}),boundTerm:()=>null};
  const pending=proposeCommercialChoices(terms,scope,rights);
  const action=pending.methods[1].action;
  const usage=consumeActionBudget(scope.usage,action,1000);
  const now=Date.parse(at(2));
  const receipt=testEvidence({state:testState(),tenantId:scope.scope.tenantId,id:"receipt",propositionId:"routing",
    observedAt:at(1),ingestedAt:at(1),value:1,kind:"PROVIDER_OBSERVATION",confidence:"VERIFIED"});
  // Original signed terms and the mandate snapshot are built independently
  // of planner output. The supplier binds exact keys for eligible structures.
  const b={...scope.scope,entityId:"company",rights:"cash",originalDeadline:Date.parse(at(28)),evidence:scope.basis,
    revision:scope.basis,currency:"USD",dates:[2,30,40,50,60].map(n=>Date.parse(at(n))),
    opening:"180",prior:"36",floor:"100",amendment,collection:"62",lossLimit:"45",
    answer:{ref:"receipt",recipient:"analyst",availableAt:Date.parse(at(1)),expiresAt:Date.parse(at(25)),allowed:true,route:"B",fee:"0"},
    offers:[["whole","both","60","0","NONE"],["spot","one","44","0","NONE"],["fixed","one","39","6","FIXED"],
      ["conditional","one","39","6","ONLY_AGAINST_IRREVOCABLE_COLLECTION"]].map(([id,routes,upfront,deferred,obligation])=>({
      id,routes,upfront,deferred,obligation,termRef:"term-"+id,availableAt:now,bindingUntil:Date.parse(at(61)),enforceable:true}))};
  delete b.decisionId;
  const {basis:source,scope:identity,purpose,rightsRevision,budget}=scope;
  const assumptionsDigest=sha256({source,scope:identity,purpose,rightsRevision,terms,budget,usage});
  const basis=sha256({source,terms,scope:identity,purpose,rights:rightsRevision,deadline:budget.deadline});
  const bindings=new Map(b.offers.map(o=>[sha256({basis,offer:o.routes==="one"?"shared":"whole",
    method:o.routes==="one"?"routing":null,now:o.upfront,deferred:o.deferred,
    trigger:o.obligation==="FIXED"?"fixed":o.deferred==="0"?"at-entry":"on-collection",
    triggerRef:o.obligation==="FIXED"?at(40):o.deferred==="0"?null:"invoice"}),o]));
  const proposed=proposeCommercialChoices(terms,{...scope,now,usage},{...rights,
    boundTerm:(key,through)=>through===Date.parse(at(10))?bindings.get(key)?.termRef:null,
    inquire:()=>({authorizationRefs:["release"],independentlyVerified:true,observation:{
      actionId:action.id,adapterId:action.adapterId,tenantId:identity.tenantId,observedAt:at(1),
      outcome:"OBSERVED",propositionIds:["routing"],evidence:[receipt]}})});
  const ownerOfferId=bindings.get(proposed.proposal)?.id;
  assert.equal(ownerOfferId,amendment==="0"?"spot":"conditional");
  const pins={assumptionsDigest,boundKey:proposed.proposal,ownerOfferId};
  const check=(p,atTime=now)=>verifyCommercialProposal(b,p,atTime,pins);
  assert.equal(check(pending).status,"UNRESOLVED");
  const result=check(proposed);
  assert.equal(result.status,"CHECKED",result.reason);
  assert.equal(result.selected.id,ownerOfferId);
  assert.equal(result.selected.worst.balance,amendment==="0"?"100":"102");
  assert.equal(result.executionAuthorityGranted,false);
  assert.equal(result.recognitionGranted,false);
  assert.equal(check(proposed,Date.parse(at(10))).status,"UNRESOLVED");
  for(const edit of [p=>p.assumptions.usage.actions=0,p=>p.assumptions.rightsRevision="other",
    p=>p.assumptions.scope.workId="other",p=>p.methods[1].selectedAnswer=0,p=>p.methods[1].observedAt=at(3),
    p=>p.methods[1].evidence=[],
    p=>p.methods[1].evidence=["receipt","not-the-answer"],
    p=>p.methods[1].cutoff=now+1,
    p=>p.methods[1].selectedAnswer=null,
    p=>p.methods[1].state="conditional",
    p=>p.alternatives.find(a=>a.key===p.proposal).latest=now+1,
    p=>p.assumptions.terms.dueNow="1",p=>p.alternatives.push(p.alternatives.find(a=>a.key===p.proposal)),
    (_,v)=>v.termRef=null,(_,v)=>v.histories.pop(),(_,v)=>v.histories[1].points[2].balance="1000",
    (_,v)=>v.histories[2].surplus="23",(_,v)=>v.fee="1",(_,v)=>v.deferred="0.1",(_,v)=>v.missingRights.push("verified-answer")]){
    const altered=structuredClone(proposed);
    edit(altered,altered.alternatives.find(a=>a.key===altered.proposal));
    assert.equal(check(altered).status,"UNRESOLVED",String(edit));
  }
  console.log(scope.basis,result.selected.id,result.selected.worst.balance,"review only, 20 mutations refused");
}
