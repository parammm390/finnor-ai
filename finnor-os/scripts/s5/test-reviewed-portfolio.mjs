import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { disposablePortfolio } from "./reviewed-portfolio-fixture.ts";
import { verifyReviewedPortfolio, checkReviewedCash } from "../../packages/private-equity/src/reviewed-portfolio.ts";
import { portfolioWire } from "./held-portfolio-fixture.mjs";

const start = Date.parse("2026-01-01T00:00:00.000Z");
const {resources:[resource],outstanding} = portfolioWire({periods:4,held:1,ordinary:true});
const hash = "f".repeat(64), tenantId=resource.tenantId, principalId=randomUUID(), entityId=randomUUID();
const vote = {workId:randomUUID(),objectiveLoopId:randomUUID(),documentId:randomUUID(),versionId:randomUUID(),
  sourceByteSha256:hash,reviewId:randomUUID(),dealId:randomUUID(),originalDeadlineAt:new Date(start+28000).toISOString(),
  resourceRef:resource.ref,icCaseId:randomUUID(),packetRevisionId:"sha256:"+hash,decisionId:randomUUID()};
const cashRef={...resource.ref,id:"cash",contentDigest:hash};
const proof={runId:randomUUID(),inputHash:"sha256:"+hash,resultHash:"sha256:"+hash};
const fixture=disposablePortfolio({vote,actorId:principalId,entityId,cashRef,tenantId,start,rights:"cash",...proof});
const inputs={...proof,portfolio:fixture.memo,memoId:randomUUID(),memoAt:start+100,remaining:{steps:1,actions:1,queries:1,revision:4}};
const identity={tenantId,principalId,entityId};
const review=(source=inputs,v=vote,actor=identity,now=start+1000)=>verifyReviewedPortfolio(source,v,actor,now);
process.env.NODE_ENV="test";
process.env.DATABASE_URL="postgres://localhost/fixture";
delete process.env.FINNOR_TEST_PORTFOLIO_KEYS;
assert.throws(()=>review());
process.env.FINNOR_TEST_PORTFOLIO_KEYS=JSON.stringify(fixture.keys);
const admitted=review();
assert.equal(admitted.plan.assessment.selected.worst.balance,"102");
assert.equal(admitted.plan.proof.worst.units,1);
assert.equal(admitted.plan.executionAuthorityGranted,false);
const cash={...resource,ref:cashRef,unit:"USD",currency:"USD",resourceClass:"CASH",kind:"STOCK",safetyMargin:"100",
  rightsRef:"cash",existingUse:["39","0","0","0","0"],availability:Array.from({length:5},()=>({basis:"REPORTED_AVAILABLE",amount:"180"})),
  ownerRef:{...resource.ownerRef,id:principalId},legalEntityRef:{...resource.legalEntityRef,id:entityId},
  scopeRef:{...resource.scopeRef,id:entityId},
  horizon:{...resource.horizon,periodMs:60000},permittedRoots:[{entityType:"pe_deal",entityId:vote.dealId}]};
const funding=checkReviewedCash(admitted,cash,[],start+1000);
assert.equal(funding.amount,"39");assert.equal(funding.witnesses[4].margin,"2");
const unknown={...outstanding[0],envelopes:[funding.envelope],status:"UNKNOWN_OUTCOME"};
assert.throws(()=>checkReviewedCash(admitted,cash,[unknown],start+1000));
assert.throws(()=>checkReviewedCash(admitted,cash,[{...unknown,envelopes:[]}],start+1000));
for(const field of ["ownerRef","legalEntityRef","scopeRef"]) {
  const other={...cash,[field]:{...cash[field],id:randomUUID()}};
  assert.throws(()=>checkReviewedCash(admitted,other,[],start+1000),field);
}
const reduced=structuredClone(admitted);
reduced.plan.assessment.selected.funding[0]="3";
assert.throws(()=>checkReviewedCash(reduced,cash,[],start+1000));
assert.throws(()=>review({...inputs,memoAt:start+1001}));
assert.throws(()=>review(inputs,{...vote,versionId:randomUUID()}));
for (const edit of [i=>i.inputHash="changed",i=>i.portfolio.cut.basis.lossLimit="500",
  i=>i.portfolio.cut.book.programmes[0].nominations.pop(),i=>i.portfolio.selected="fixed",
  i=>i.portfolio.signatures.demand=i.portfolio.signatures.supplier]) {
  const tamper=structuredClone(inputs);edit(tamper);
  assert.throws(()=>review(tamper));
}
assert.throws(()=>review(inputs,{...vote,workId:randomUUID()}));
assert.throws(()=>review(inputs,vote,{...identity,tenantId:randomUUID()}));
assert.throws(()=>review(inputs,vote,identity,start+28000));
process.env.NODE_ENV="production";
assert.throws(()=>review());
console.log("Reviewed vote, two independent budgets, stale proof and no live grants passed");
