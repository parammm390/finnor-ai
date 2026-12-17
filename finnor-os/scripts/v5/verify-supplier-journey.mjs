// Offline independent adjudication of the retained *local fixture* evidence.
// This proves referential and byte-hash consistency; it does not reissue live authority.
import { verifyCondition, verifyCorrection } from "./independent/conditional.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {pathToFileURL} from "node:url";
const h=bytes=>createHash("sha256").update(bytes).digest("hex");
const canonical=x=>x===null||typeof x!=="object"?JSON.stringify(x):Array.isArray(x)
  ?"["+x.map(canonical).join(",")+"]":"{"+Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+canonical(x[k])).join(",")+"}";
const exact=(a,b,message)=>assert.deepEqual(a,b,message);
function us(t) {const x=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(t);assert(x);return BigInt(Date.parse(x[1]+"Z"))*1000n+BigInt((x[2]??"").padEnd(6,"0"));}
// This fixture authorizes a single invocation. A lost acknowledgement
// authorizes further observations only, even if the provider deduplicates.
function verifyOneAttempt(s, r, post) {
  const c = s.signedRead.commitment;
  exact(s.providerAttempts.length, 1, "Expected one durable attempt");
  exact(c.attempts.length, 1, "Expected one signed attempt");
  const [actual] = s.providerAttempts, [signed] = c.attempts;
  assert(actual.invocation_id && actual.attempt_id && actual.request_may_have_left_at, "Missing dispatch marker");
  exact(actual.operation_id, r.operationId);
  exact(actual.operation_key, r.operationKey);
  exact(signed.attemptId, actual.attempt_id, "Signed attempt identity");
  exact(signed.invocationId, actual.invocation_id, "Signed invocation identity");
  exact(signed.operationId, r.operationId);
  exact(signed.operationKey, r.operationKey);
  exact(signed.outcome, actual.outcome);
  exact(signed.ordinal, actual.ordinal);
  exact(us(signed.requestMayHaveLeftAt), us(actual.request_may_have_left_at));
  assert(us(r.approvedAt) <= us(signed.preparedAt) && us(signed.preparedAt) <= us(signed.requestMayHaveLeftAt));
  assert(us(signed.requestMayHaveLeftAt) <= us(post.at), "Dispatch after destination arrival");
  for (const key of ["commandId","planRevisionId","decisionDigest","sourceVersionId"]) exact(c[key],r[key]);
}
export function verifyJoined(d, pin) {
  exact(d.schema,"finnor.v5.supplier-joined-case.v1"); assert(["ordinary","adverse","adverse-100","successor","successor-100"].includes(d.mode));
  const {review,capacity,settlement:s,posting:p,receipt:r}=d, b=capacity.basis, c=s.signedRead.commitment, a=review.preparedAction;
  assert(r&&a&&b&&p);exact(d.sourceCut.revision,s.sourceCut.revision);
  for (const v of [s,b,r,a,c.preparedAction,c.verifiedReceipt,s.signedRead.work]) exact(v.workId??v.id,d.workId);
  for (const v of [s,r,a]) exact(v.tenantId,d.tenantId);
  exact(b.dealId,d.dealId);exact(b.objectiveLoopId,s.objectiveLoopId);
  for (const v of [a,r,c]) {exact(v.effectId,s.effectId);exact(v.effectHash,s.effectHash);exact(v.actionId,s.actionId);exact(v.materialEventId,s.materialEventId);}
  for (const v of [a,r,b,c]) exact(us(v.originalDeadlineAt),us(s.originalDeadlineAt));
  exact(us(s.originalDeadlineAt)-us(s.enteredAt),28000000n);assert(us(r.settledAt)<=us(s.originalDeadlineAt));
  exact(r.sourceVersionId,d.source.versionId);exact(a.sourceVersionId,d.source.versionId);exact(r.documentId,d.source.documentId);
  exact(b.versionId,d.source.versionId);exact(b.sourceByteSha256,d.source.sha256);exact(a.sourceByteSha256,d.source.sha256);exact(r.sourceByteSha256,d.source.sha256);
  assert.notEqual(d.prior.versionId,d.source.versionId);assert.notEqual(d.prior.sha256,d.source.sha256);
  exact(d.prior.documentId,d.source.documentId);exact(review.prior,d.prior);
  assert(review.priorReviews.some(v=>v.state==="approved"&&v.version_id===d.prior.versionId));
  for (const read of [review.first,review.after]) {
    exact(h(JSON.stringify(read.manifest)),read.signature);exact(read.manifest.unavailable,[]);
    exact(read.manifest.versions.work.id,d.workId);exact(read.manifest.versions.ic.caseId,b.icCaseId);exact(read.manifest.versions.ic.decisionId,b.decisionId);
    const doc=read.manifest.versions.ic.evidence.documents.find(x=>x.documentId===d.source.documentId);
    assert(doc);for(const [v,k] of [["pinnedVersionId","versionId"],["currentVersionId","versionId"],["pinnedContentHash","sha256"],["currentContentHash","sha256"]])exact(doc[v],d.source[k]);
  }
  exact(d.proof.decision.id,b.decisionId);exact(d.proof.decisionProof.decisionId,b.decisionId);exact(d.proof.decisionProof.icCaseId,b.icCaseId);
  exact(capacity.icProof.receiptId,d.proof.decisionProof.decisionReceiptId);
  exact(review.wrongHashRefusal,409);exact(capacity.check.reservationsCreated,1);exact(capacity.check.staleRefused,true);
  exact(capacity.check.competitiveDemandRefused,true);exact(capacity.check.unrelatedWorkUnchanged,true);assert(capacity.check.unrelatedReservationsUnchanged>=1);
  exact(a.allocation,capacity.reservationRef);exact(r.allocation,a.allocation);exact(new Set(review.burst.versions).size,d.mode.endsWith("-100")?100:1);
  const posts=s.providerCalls.filter(x=>x.method==="POST");exact(posts.length,1);const post=posts[0];
  exact(post.effectId,s.effectId);exact(post.body.effectHash,s.effectHash);exact(post.body.decisionDigest,a.decisionDigest);
  exact("sha256:"+h(canonical(post.body)),r.requestDigest);exact(a.requestDigest,r.requestDigest);
  const {receiptDigest,...preimage}=r;exact(receiptDigest,"sha256:"+h(canonical(preimage)));
  exact(us(r.approvedAt)<=us(post.at),true);exact(us(post.at)<=us(s.originalDeadlineAt),true);
  if (pin) {
    assert(capacity.portfolio, "Missing original S5 portfolio");
    exact(capacity.portfolio, c.supplierRight?.portfolio, "Supplier and S5 disagree on the reviewed portfolio");
    exact(us(capacity.portfolio.originalDeadlineAt),us(s.originalDeadlineAt), "Portfolio deadline changed");
  }
  verifyDestination(s, r, post, pin);
  verifyOneAttempt(s,r,post);
  exact(d.sourceCut,s.sourceCut,"Mismatched original source cut");
  exact(d.sourceCut.workingPatchSha256,h(""));
  exact(d.sourceCut.untrackedSources,[]);
  exact(d.sourceCut.node,"v22.22.3");
  exact(d.sourceCut.postgresVersion,"18.4");
  exact(c.preparedAction,a,"Signed Work changed the reviewed action");
  exact(s.caseId,d.caseId ?? (d.mode==="ordinary" ? "healthy" : "acknowledgement-lost"));
  exact(s.exposureMinor,"3200");
  exact(s.currency,"USD");
  exact(s.signedRead.httpStatus,200,"Signed Work HTTP status");
  exact(s.signedRead.work.status,"completed");exact(c.disposition,"settled_on_time");exact(c.outstandingMinor,"0");exact(c.verifiedReceipt,r);
  if(d.mode!=="ordinary"){
    assert(d.competingWork?.effectId&&d.competingWork.refusal);assert.notEqual(d.competingWork.workId,d.workId);
    exact(capacity.check.competitorWorkId,d.competingWork.workId);assert(!s.providerCalls.some(x=>x.effectId===d.competingWork.effectId));
    exact(post.status,"lost");
    const handoffFault = d.caseId?.startsWith("post-acceptance-kill") ? "worker_killed" : "observation_delivery_lost";
    for (const name of [handoffFault,"queue_consumer_replaced","post_acceptance_role_assignment_withdrawn"])
      assert(s.faults.some(x=>x.fault===name&&us(x.at)>=us(post.at)));
  }
  const k=d.clocks;exact(k.workTransitionBeforeDelivery.to_status,'completed');
  assert(k.workTransitionBeforeDelivery.id);exact(k.workTransitionBeforeDelivery,s.ownerTrace.completedBeforeRead);
  exact(k.firstSignedWorkAt,s.signedRead.at);exact(us(k.cutoff),us(s.originalDeadlineAt));
  assert(us(k.workTransitionBeforeDelivery.committed_at)<=us(k.firstSignedWorkAt));
  assert(us(r.settledAt)<=us(k.workTransitionBeforeDelivery.committed_at));
  assert(us(k.firstSignedWorkAt)<=us(k.postingCommittedAt),"Work read must precede the paired finance delivery");
  assert(us(k.postingCommittedAt)<=us(k.firstFinanceObservedAt));assert(us(k.firstFinanceObservedAt)<=us(k.finalSignedWorkAt));
  for(const t of [k.workTransitionBeforeDelivery.committed_at,k.firstSignedWorkAt,k.postingCommittedAt,k.firstFinanceObservedAt,k.finalSignedWorkAt])assert(us(t)<=us(k.cutoff),'Joined cutoff exceeded at '+t);
  assert((d.mode.startsWith("successor") ? [403,404,409] : [404,409]).includes(d.postSettlementReserveReplay.status));exact(p.projection.originalWorkId,d.workId);exact(p.projection.effectId,r.effectId);
  exact(p.projection.settlementReceiptDigest,r.receiptDigest);exact(p.projection.destinationReadbackDigest,r.readbackDigest);
  exact(p.projection.status,"MATCHED_GROSS_POSTING","Finance posting status");
  exact(p.projection.currency,r.currency,"Finance currency");
  exact(p.projection.originalDeadlineAt,r.originalDeadlineAt);
  exact(p.projection.settledAt,r.settledAt);
  exact(p.projection.settledOnTime,true);
  exact(p.projection.executionAuthorityGranted,false);
  exact(p.projection.grossCreditMinor,"3200");exact(p.projection.fieldGate,"OPEN");exact(p.projection.recognizedNetProfit,null);
  exact(p.projection.attributableNetProfit,null);exact(p.projection.incrementalCash,null);exact(p.singleSemanticPosting,true);
  exact(p.competingUnitAndJournalClaimsRejected,true);exact(p.foreignPrincipalStatus,404);
  const financeEvidence = verifyFinanceIdentity(d);
  let succession;
  if(d.mode.startsWith("successor")){
    const custody=verifyCustody(s);
    exact(custody.workStatus,'completed');exact(s.ownerTrace.objectiveLoop.state,'completed');
    const log=s.signedRead.events.filter(v=>v.eventType==='employee_handoff'&&v.workId===d.workId);
    exact(log.length,2);
    const first=log.find(v=>v.payload.fromEmployeeId===s.currentOwnerId&&v.payload.toEmployeeId===s.originalOwnerId);
    const last=log.find(v=>v.payload.fromEmployeeId===s.originalOwnerId&&v.payload.toEmployeeId===s.currentOwnerId);
    assert(first&&last&&us(first.createdAt)<=us(r.approvedAt)&&us(post.at)<=us(last.createdAt)&&us(last.createdAt)<=us(r.observedAt));
    exact(s.signedRead.work.createdBy,s.currentOwnerId);exact(s.signedRead.work.currentOwnerId,s.currentOwnerId);
    exact(d.financePrincipalId,s.currentOwnerId);
    const approvals=s.approvals.filter(x=>x.step==='confirmed'&&x.input.by===s.originalOwnerId&&x.input.typedConfirmation&&
      x.output.authorizedEffectHash===r.effectHash&&x.output.businessEffectId===s.effectId&&x.domainActionId===s.actionId);
    exact(approvals.length,1);exact(approvals[0].id,p.approvalWitnessId);
    exact(p.postedHistoricalAuthorization.authorizerId,s.originalOwnerId);exact(p.postedHistoricalAuthorization.authorizedActionDigest,r.effectHash);
    exact(us(p.postedHistoricalAuthorization.revokedAt),us(s.faults.find(v=>v.fault==='original_approver_demoted_after_provider_acceptance').detail.current.observed_at));
    assert(![s.currentOwnerId,s.originalOwnerId].includes(p.financeSourceIssuer));
    succession={historicalApprover:s.originalOwnerId,successor:s.currentOwnerId,financeSourceIssuer:p.financeSourceIssuer,
      priorSignedRead:custody.oldUserStatus,successorSignedRead:custody.successorStatus,settlements:custody.settlements};
  }
  return {mode:d.mode,...(succession?{succession}:{}),sourceRevision:s.sourceCut.revision,workId:d.workId,effectId:s.effectId,originalDeadlineAt:s.originalDeadlineAt,
    postedCreditMinor:"3200",currency:"USD",settlementElapsedMs:Number(us(r.settledAt)-us(s.enteredAt))/1000,
    workCommittedAt:k.workTransitionBeforeDelivery.committed_at,firstSignedWorkAt:k.firstSignedWorkAt,
    postingCommittedAt:k.postingCommittedAt,financeObservedAt:k.firstFinanceObservedAt,finalSignedWorkAt:k.finalSignedWorkAt,
    joinedDeliveryElapsedMs:Number(us(k.finalSignedWorkAt)-us(s.enteredAt))/1000,allFixtureChecksFinishedAt:d.finishedAt,
    fieldQualification:"OPEN",recognition:null,cash:null,financeEvidence};
}
function verifyDestination(s, receipt, post, pin) {
  const { readbacks } = s.signedRead.commitment;
  const retained = readbacks.find(row => row.operationId === receipt.operationId &&
    row.classification === "present" && us(row.checkedAt) === us(receipt.observedAt));
  assert(retained, "Missing original retained readback for the receipt");
  const witness = retained.evidence;
  exact("sha256:" + h(canonical(witness)), receipt.readbackDigest, "Retained readback digest");
  exact(witness.tenantId, s.tenantId);
  exact(witness.businessEffectId, s.effectId);
  exact(witness.externalId, receipt.externalId);
  exact(witness.integrationId, receipt.integrationId);
  exact(us(witness.observedAt), us(receipt.observedAt));
  const expected = { ...post.body, status: "credit_posted", postedCreditMinor: "3200" };
  exact(witness.expected, expected);
  exact(receipt.postedCreditMinor, "3200");
  exact(receipt.currency, "USD");
  exact(receipt.contractId, "vendor-service-rebate");
  exact(receipt.operatingEntityId, "portfolio-co");
  for (const key of ["operatingEntityId", "servicePeriodStart", "servicePeriodEndExclusive"]) {
    exact(receipt[key], post.body.rebateScope[key]);
  }
  const observed = { ...expected, creditPostedOn: receipt.creditPostedOn };
  if (pin || s.signedRead.commitment.supplierRight || witness.observed?.supplierProof) {
    observed.supplierProof = verifyCondition(s, receipt, post, witness.observed, pin);
  } else assert(!s.signedRead.effect.effect?.delta?.values?.supplierRight);
  exact(witness.observed, observed);
  const matchedGet = s.providerCalls.find(call => call.method === "GET" && call.status === 200 &&
    call.effectId === s.effectId && us(post.at) <= us(call.at) && us(call.at) <= us(receipt.observedAt) &&
    canonical(call.body) === canonical(observed));
  assert(matchedGet, "Destination GET does not match the retained reviewed credit");
  assert(us(receipt.observedAt) <= us(receipt.settledAt));
  if (post.status === "lost" && s.caseId !== "late-ack") {
    assert(s.providerCalls.some(call => call.method === "GET" && call.status === 503 &&
      call.effectId === s.effectId && us(post.at) < us(call.at) && us(call.at) < us(matchedGet.at)),
    "Missing failed GET for the original effect before recovery");
  }
}
// Independently derive the keys and claim preimages prescribed by the local
// supplier fixture, not by the posting projection being adjudicated. These
// hash joins do not verify S6 signatures or establish a live finance outcome.
function verifyFinanceIdentity(d) {
  const {posting:p, receipt:r, workId:w} = d, x = p.projection;
  const journal = "supplier-ap-" + w, lineId = "fixture-invoice-credit-" + w, intervention = "supplier-credit-" + w;
  const digest = v => h(canonical(v));
  const source = (id, claim) => ({owner:"FINANCIAL_SOURCE", id, version:"supplier-finance-fixture-v1",
    contentDigest:digest({sourceOrigin:"GENERATED_CHALLENGE", independent:true, claim})});
  const record = (ref, message) => {
    assert(ref?.owner === "S7" && ref.version === "s7-economic-record-v2" &&
      /^[a-f0-9]{64}$/.test(ref.contentDigest) && ref.id === "economic-record:" + ref.contentDigest, message);
  };
  const protectedSource = (ref, id, message) => {
    assert(ref?.owner === "S6" && ref.version === "finnor.s6.ledger-receipt.v1" &&
      ref.id === id && /^[a-f0-9]{64}$/.test(ref.contentDigest), message);
  };
  record(p.postingRef, "Written S7 posting reference"); record(p.mandateRef, "Registered S7 mandate reference");
  record(p.assessmentRef, "Reconciled S7 assessment reference");
  exact(x.postingRecordRef, p.postingRef, "Signed posting reference");
  exact(x.mandateRef, p.mandateRef, "Signed posting mandate");
  exact(x.journalId, journal, "Original fixture journal"); exact(x.journalLineId, lineId, "Original fixture journal line");
  exact(x.interventionId, intervention, "Original fixture intervention");
  exact(x.entityId, r.operatingEntityId, "Posting entity"); exact(x.postingDate, r.creditPostedOn, "Posting date");
  exact(x.custodyProvider, r.provider, "Posting custody provider");
  exact(x.sourceOrigin, "GENERATED_CHALLENGE"); exact(x.protectionDomain, "DISPOSABLE_TEST_AUTHORITY");

  const destination = source(journal, {schema:"finnor.supplier-credit-journal.v1", journalId:journal,
    entityId:r.operatingEntityId, currency:r.currency});
  const key = "supplier-journal-line:" + digest([destination.owner, journal, lineId]);
  const unit = source("supplier-credit-unit:" + r.effectId, {schema:"finnor.supplier-finance-unit.v1",
    mandateRef:p.mandateRef, workId:w, effectId:r.effectId, receiptDigest:r.receiptDigest, destination, journalLineKey:key});
  exact(x.claimBindingRef, unit, "Original receipt unit claim");
  protectedSource(x.uniqueUnitReceiptRef, unit.id, "Original effect protected unit");
  // The journal chose its amount independently before candidate execution.
  const line = {lineId:"ap-line-" + w, canonicalObjectId:lineId, interventionId:intervention,
    reportingEntityId:r.operatingEntityId, currency:r.currency, accrualAt:x.accrualAt, periodCloseAt:x.periodCloseAt,
    recognitionClass:"REALIZED_EXPENSE_REDUCTION", amount:{lower:"32.00", upper:"32.00"}, costCategory:null, supersedesLineId:null,
    priceLeakageBasis:{kind:"POSTING", destinationRef:destination, reversesLineId:null,
      supplierCredit:{effectId:r.effectId, receiptDigest:r.receiptDigest, claimBindingRef:unit}}};
  exact(x.financeSourceRef, source(key, {schema:"finnor.price-leakage-ledger-line.v1", mandateRef:p.mandateRef, line}),
    "Independent journal claim");
  protectedSource(x.independentFinanceReceiptRef, key, "Independent protected journal line");

  const current = x.currentDestination;
  exact(current?.operationId, r.operationId, "Current destination operation");
  const at = us(current.checkedAt);
  assert(at >= us(r.observedAt) && at <= us(d.clocks.firstFinanceObservedAt), "Current destination clock");
  // The signed Work was read before finance. An already visible newer or
  // tied observation cannot be discarded to make an old match look current.
  const prior = d.settlement.signedRead.commitment.readbacks.filter(v => v.operationId === r.operationId);
  const original = prior.find(v => v.classification === "present" && us(v.checkedAt) === us(r.observedAt));
  const adjudicate = (rows, when, selected) => {
    const heads = rows.filter(v => us(v.checkedAt) === when);
    assert(heads.length <= 1, "Ambiguous current destination at one instant");
    if (!heads.length) return false;
    const head = heads[0];
    exact(head.classification, "present", "Current destination classification");
    exact(us(head.evidence.observedAt), when, "Current destination witness clock");
    if (selected) exact("sha256:" + digest(head.evidence), current.readbackDigest, "Current destination digest");
    exact("sha256:" + digest({...head.evidence, observedAt:original.evidence.observedAt}), r.readbackDigest, "Reconfirmed destination facts");
    return true;
  };
  assert(!prior.some(v => us(v.checkedAt) > at), "Superseded current destination");
  let validatedHead = adjudicate(prior, at, true);
  if (d.finalReadbackEvidence !== undefined) {
    const last = d.finalReadbackEvidence;
    exact(last.workId, d.workId, "Final signed Work identity");
    exact(last.effectId, r.effectId, "Final signed effect identity");
    exact(last.receiptDigest, r.receiptDigest, "Final signed receipt identity");
    assert(Array.isArray(last.rows) && last.rows.length && last.rows.every(v => v.operationId === r.operationId),
      "Final signed readback scope");
    const finalAt = last.rows.reduce((max, v) => us(v.checkedAt) > max ? us(v.checkedAt) : max, -1n);
    assert(finalAt >= at && finalAt <= us(d.clocks.finalSignedWorkAt), "Final signed readback clock");
    // The final Work is a different read after finance. A *later* reconfirmation
    // is admissible; an ambiguous or divergent final head is not.
    const foundAtFinance = adjudicate(last.rows, at, true);
    validatedHead = validatedHead || foundAtFinance;
    if (finalAt > at) adjudicate(last.rows, finalAt, false);
  }
  assert(validatedHead, "Retain the selected current destination witness");
  exact(p.fieldValue.assessmentRef, p.assessmentRef, "Signed field assessment");
  exact(p.fieldValue.cases.map(v => [v.arm,v.interventionId]), [["FINNOR",intervention]], "Field assessment original intervention");
  exact(p.fieldValue.recognized, null, "Field assessment recognition"); exact(p.fieldValue.attributed, null, "Field assessment attribution");
  const identityRetained = d.financePrincipalId !== undefined || p.financeSourceIssuer !== undefined;
  if (identityRetained) {
    exact(d.financePrincipalId, d.settlement.signedRead.work.currentOwnerId, "Retained finance reader");
    assert(typeof p.financeSourceIssuer === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.financeSourceIssuer) &&
      ![d.financePrincipalId, d.settlement.originalOwnerId, d.settlement.currentOwnerId].includes(p.financeSourceIssuer),
      "Independent retained finance source issuer");
  }
  return {issuerIdentity:identityRetained ? "RETAINED_DISTINCT_FIXTURE_PRINCIPAL" : "LEGACY_NOT_RETAINED",
    sourceClaims:"GENERATED_UNIT_AND_JOURNAL_PREIMAGES_CHECKED",
    protectedReceipts:"STABLE_IDS_ONLY_NOT_REAUTHENTICATED",
    assessment:"RETAINED_ASSESSMENT_ID_AND_ORIGINAL_CASE_ONLY",
    finalReadback:d.finalReadbackEvidence === undefined ? "LEGACY_EARLIER_SIGNED_VIEW" : "FINAL_SIGNED_WORK_VIEW"};

}

// A separately captured signed registration names the original mandate and
// intended action before effect approval. It is not inferred from the close.
export function verifyFinanceRegistration(snapshot, source) {
  exact(source.schema, "finnor.pe-objective-world-scope-e2e.v1");
  exact(source.sourceCut, snapshot.sourceCut, "Finance registration source cut");
  exact(source.inputs.tenantId, snapshot.tenantId, "Finance registration tenant");
  const events = source.observations.filter(o => o.step === "joined-finance-prospective");
  exact(events.length, 1, "One prospective finance registration");
  const v = events[0].value;
  exact(v.workId, snapshot.workId, "Finance registration original Work");
  exact(v.objectiveLoopId, snapshot.settlement.objectiveLoopId, "Finance registration original objective");
  exact(us(v.originalDeadlineAt), us(snapshot.receipt.originalDeadlineAt), "Finance registration original deadline");
  assert(us(events[0].observedAt) <= us(snapshot.receipt.approvedAt), "Finance registration must precede approval");
  exact(v.mandate, snapshot.posting.mandateRef, "Prospective mandate");
  exact(v.intention, snapshot.posting.intendedRef, "Prospective intended action");
  return {workId:v.workId, mandateId:v.mandate.id, intendedActionId:v.intention.id};
}
// This control concerns custody and historical accounting after actual loss of rights,
// not the completed-Work/finance cutoff. Never count it as a joined success.
export function verifyCustody(s) {
  const {signedRead:w,providerCalls:calls,faults:f}=s;
  const lost=f.find(x=>x.fault==='original_approver_demoted_after_provider_acceptance').detail;
  const seen=f.find(x=>x.fault==='same_custody_retained_after_redelivery').detail;
  exact(lost.handoff,202);exact(lost.priorRole,'owner');exact(lost.current.role,'participant');exact(lost.current.status,'suspended');
  exact(lost.current.id,s.originalOwnerId);exact(lost.refusedRead,403);exact(lost.refusedConfirmation,403);exact(seen.oldReadAfter,403);
  assert.notEqual(s.currentOwnerId,s.originalOwnerId);exact(seen.authorizedReader,s.currentOwnerId);exact(w.httpStatus,200);
  exact(w.commitment.originalOwnerId,s.originalOwnerId);exact(w.commitment.currentOwnerId,s.currentOwnerId);exact(w.commitment.disposition,'settled_on_time');
  const post=calls.filter(i=>i.method==='POST');exact(post.length,1);exact(post[0].status,'lost');exact(post[0].effectId,s.effectId);
  exact(calls.filter(i=>i.method==='GET').map(i=>i.status),s.caseId==="post-acceptance-kill"?[200,503,200]:[503,200]);exact(calls.at(-1).body.effectId,s.effectId);exact(calls.at(-1).body.postedCreditMinor,'3200');
  const r=w.commitment.verifiedReceipt;exact(r.workId,s.workId);exact(r.effectId,s.effectId);exact(r.effectHash,s.effectHash);exact(r.sourceVersionId,s.sourceVersionId);
  const {receiptDigest,...preimage}=r;exact(receiptDigest,'sha256:'+h(canonical(preimage)));exact(r.requestDigest,'sha256:'+h(canonical(post[0].body)));
  verifyOneAttempt(s,r,post[0]);
  assert(us(post[0].at)<=us(lost.current.observed_at)&&us(lost.current.observed_at)<=us(r.settledAt)&&us(r.settledAt)<=us(s.originalDeadlineAt));
  exact(seen.committed.principal_id,s.originalOwnerId);exact(seen.committed.reservation_status,'SETTLED_RETAINED');exact(seen.committed.settlements,1);
  exact(seen.committed.consumption_id,lost.custodyAtDispatch.consumption_id);exact(r.allocation.id,seen.committed.reservation_id);
  return {sourceRevision:s.sourceCut.revision,workId:s.workId,effectId:s.effectId,successorStatus:w.httpStatus,oldUserStatus:seen.oldReadAfter,
    commitmentDisposition:w.commitment.disposition,workStatus:w.work.status,reservationStatus:seen.committed.reservation_status,settlements:1,
    qualification:'CUSTODY_AND_EXPOSURE_ONLY_NOT_COMPLETED_WORK_OR_FINANCE'};
}

export function verifyCorrelated(d, registered, pin) {
  const s = d.settlement, c = s.signedRead.commitment, caseId = registered.id, deadline = us(s.originalDeadlineAt);
  exact(d.caseId, caseId);
  exact(s.caseId, caseId);
  exact(c.effectId, s.effectId);
  exact(c.effectHash, s.effectHash);
  exact(c.currentOwnerId, s.currentOwnerId);
  exact(c.originalOwnerId, s.originalOwnerId);
  exact(c.sourceVersionId, s.sourceVersionId);
  exact(us(c.originalDeadlineAt), deadline);
  exact(deadline - us(s.enteredAt), 28000000n);
  exact(s.signedRead.httpStatus, 200);
  const posts = s.providerCalls.filter(call => call.method === "POST");
  const reads = s.providerCalls.filter(call => call.method === "GET");
  assert(s.providerCalls.every(call => call.effectId === s.effectId));
  exact(posts.length, registered.authorizedProviderEffects);
  const marked = s.providerAttempts.filter(attempt => attempt.request_may_have_left_at);
  exact(marked.length, posts.length);
  const authorities = s.correlated.writeAuthority;
  exact(authorities.length, posts.length);
  for (const [index, attempt] of marked.entries()) {
    const authority = authorities.find(row => row.input.invocationId === attempt.invocation_id);
    assert(authority);
    exact(authority.employee_id, s.originalOwnerId);
    exact(authority.output.actorId, s.originalOwnerId);
    exact(authority.input.workId, s.workId);
    exact(authority.input.businessEffectId, s.effectId);
    exact(authority.input.authorizedEffectHash, s.effectHash);
    exact(authority.operation, "execution");
    exact(authority.capability, "action:exercise_eligibility_distribution");
    exact(authority.outcome, "allowed");
    assert(us(c.approvedAt) <= us(attempt.request_may_have_left_at));
    assert(us(attempt.request_may_have_left_at) <= us(posts[index].at));
    assert(us(posts[index].at) < deadline);
  }
  const witnesses = Object.fromEntries(s.faults.map(entry => [entry.fault, entry]));
  if (caseId.endsWith("-kill") || caseId.endsWith("-kill-100")) {
    exact(witnesses.worker_killed.detail.process.signal, "SIGKILL");
    exact(witnesses.worker_killed.detail.killed.step_status, "leased");
    assert(witnesses.worker_killed.detail.killed.lease_expires_at);
  }
  if (caseId === "pre-dispatch-kill") {
    assert(us(witnesses.worker_killed.at) < us(posts[0].at));
    assert(s.final.dispatch_generation > witnesses.worker_killed.detail.killed.dispatch_generation);
  }
  if (caseId.startsWith("post-acceptance-kill")) {
    assert(us(posts[0].at) <= us(witnesses.worker_killed.at));
    const amendment = witnesses.workbook_advanced_after_acceptance;
    exact(amendment.detail.originalVersionId, s.sourceVersionId);
    assert.notEqual(amendment.detail.newVersionId, s.sourceVersionId);
    assert(us(amendment.at) <= us(d.receipt.observedAt));
    if (caseId === "post-acceptance-kill-100") {
      exact(reads.map(read => read.status), [503, 200]);
      exact(reads[1].body.postedCreditMinor, "3200");
      assert(!c.readbacks.some(read => read.classification === "divergent"));
    } else {
      exact(reads[0].body.postedCreditMinor, "3100");
      exact(reads[1].status, 503);
      exact(reads[2].body.postedCreditMinor, "3200");
      assert(c.readbacks.some(read => read.classification === "divergent"));
    }
    assert(c.readbacks.some(read => read.classification === "unknown"));
  }
  if (caseId === "late-ack") {
    exact(s.correlated.acknowledgements.length, 1);
    exact(s.correlated.acknowledgements[0].delivered, false);
    assert(us(s.correlated.acknowledgements[0].at) - us(posts[0].at) >= 3000000n);
    exact(marked[0].provider_acknowledged_at, null);
  }
  const summary = { caseId, workId: s.workId, effectId: s.effectId, disposition: c.disposition,
    approvedAt: c.approvedAt, originalDeadlineAt: c.originalDeadlineAt, observedAt: s.signedRead.at,
    physicalWrites: posts.length, independentReads: reads.length, currency: s.currency };
  if (registered.expected === "settle") {
    if (caseId === "conditional") assert(pin?.trust);
    return { ...summary, ...verifyJoined(d,pin), exposureAtDeadlineMinor: "0",
      approvalToVerifiedWorkMs: Number(us(s.signedRead.at) - us(c.approvedAt)) / 1000,
      approvalToPairedWorkMs: Number(us(d.clocks.finalSignedWorkAt) - us(c.approvedAt)) / 1000 };
  }
  exact(d.schema, "finnor.v5.supplier-held-case.v1");
  exact(d.reopened.status, 200);
  exact(d.reopened.work.id, s.workId);
  assert.notEqual(d.reopened.work.status, "completed");
  exact(d.reopened.commitment.verifiedReceipt, null);
  exact(c.verifiedReceipt, null);
  exact(c.outstandingAtDeadlineMinor, s.exposureMinor);
  exact(d.finance.denied.status, 404);
  exact(d.finance.history.status, 200);
  exact(d.finance.financeLines, []);
  assert(d.finance.history.body.records.every(entry => entry.payload.entryKind !== "ACCOUNTING_LINE"));
  exact(d.reviewed.sha256, d.review.current.sha256);
  exact(d.historical.sha256, d.review.prior.sha256);
  if (caseId === "withdrawn") {
    const closed=c.readbacks.find(v=>v.evidence.observed?.status==="closed_unaccepted");
    assert(closed && closed.classification==="divergent");
    verifyCondition(s, {integrationId:c.preparedAction.integrationId, approvedAt:c.approvedAt,
      observedAt:closed.checkedAt, commandId:c.commandId, operationId:closed.operationId},
      posts[0],closed.evidence.observed,pin);
    assert(reads.some(r=>r.status===200 && canonical(r.body)===canonical(closed.evidence.observed)));
    assert(!c.readbacks.some(v=>v.classification==="present"));
  }
  if (caseId === "held-contradiction") {
    assert(reads.length && reads.every(call => call.status === 200 && call.body.postedCreditMinor === "3100"));
    exact(c.disposition, "divergent_readback");
  }
  if (caseId === "unknown-destination") {
    assert(reads.length && reads.every(call => call.status === 503));
    exact(c.disposition, "provider_uncertain");
  }
  if (caseId === "revoked-at-write") assert(witnesses.write_grant_withdrawn_before_invocation_commit);
  if (caseId === "new-workbook") {
    exact(witnesses.workbook_advanced_before_dispatch.detail.originalVersionId, s.sourceVersionId);
    assert.notEqual(witnesses.workbook_advanced_before_dispatch.detail.newVersionId, s.sourceVersionId);
  }
  if (!posts.length) {
    exact(reads.length, 0);
    assert(["failed", "cancelled"].includes(s.signedRead.effect.status));
  }
  return { ...summary, heldReason: registered.holdReason, exposureAtDeadlineMinor: c.outstandingAtDeadlineMinor,
    possibleEgressMinor: marked.length ? s.exposureMinor : "0", wrongUnresolvedExposureMinor: "0" };
}
export function verifyConflict(snapshot,source) {
  const observations = source.observations.filter(x => x.step === 'joined-finance-later-conflict');
  exact(observations.length, 1, "One later signed finance conflict");
  const c = observations[0].value;
  if (snapshot.settlement.signedRead.commitment.supplierRight) verifyCorrection(snapshot, c);
  exact(c.postingRef, snapshot.posting.postingRef, "Reconciled posting reference");
  exact(c.signedMatchBefore, snapshot.posting.projection.status, "Original signed finance match");
  exact(us(c.firstCheckedAt), us(snapshot.receipt.observedAt), "Reconciled original observation");
  assert(us(c.conflictCheckedAt) >= us(snapshot.clocks.finalSignedWorkAt), "Later conflict preceded paired signed delivery");
  exact(c.workId,snapshot.workId);exact(c.effectId,snapshot.receipt.effectId);exact(c.operationId,snapshot.receipt.operationId);
  exact(c.historicalReceiptDigest,snapshot.receipt.receiptDigest);exact(c.afterReceiptDigest,c.historicalReceiptDigest);
  exact(c.matchingMinor,'3200');exact(c.conflictingMinor,'3100');exact(c.afterStatus,409);exact(c.afterCode,'SUPPLIER_DESTINATION_RECONCILIATION_REQUIRED');
  exact(c.foreignAfterStatus,404);exact(c.totalDestinationWrites,1);assert(us(c.firstCheckedAt)<=us(c.conflictCheckedAt));
  return {effectId:c.effectId,statusAfterConflict:c.afterStatus,historicalReceiptUnchanged:true,totalDestinationWrites:c.totalDestinationWrites};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const d=JSON.parse(await readFile(process.argv[2],"utf8"));const r=d.schema==="finnor.standing-settlement-case.v1"?verifyCustody(d):verifyJoined(d);console.log(JSON.stringify(r,null,2));
}
// Compare the fresh journal with the original signed facts. Reconstruct the
// negative source claim from the fixed journal terms, including its old line.
export function verifyReversal(d, packet) {
  const {reversal, rows} = packet;
  const {workId,tenantId,receipt,posting} = d;
  exact(packet.workId,workId); exact(packet.tenantId,tenantId);
  exact(packet.effectId,receipt.effectId); exact(packet.receipt,receipt);
  exact(reversal.original,posting.postingRef);
  exact(reversal.refusal,"SUPPLIER_POSTING_RECONCILIATION_REQUIRED");
  exact(reversal.oldAssessment,"RECONCILIATION_REQUIRED");
  exact(reversal.foreign,404);
  exact(rows.map(r=>r.record_id),[posting.postingRef.id,reversal.correction.id]);
  exact(reversal.correction.owner,"S7");
  exact(reversal.correction.id,"economic-record:"+reversal.correction.contentDigest);
  assert(reversal.original.id!==reversal.correction.id);
  const [prior,now]=rows;
  exact(us(prior.committed_at),us(d.clocks.postingCommittedAt));
  assert(us(now.committed_at)>us(prior.committed_at));
  const lineId="ap-line-"+workId;
  exact(prior.entry.lineId,lineId);
  exact(prior.entry.sourceRef,posting.projection.financeSourceRef);
  exact(prior.entry.priceLeakageBasis.supplierCredit.effectId,receipt.effectId);
  exact(prior.entry.priceLeakageBasis.supplierCredit.receiptDigest,receipt.receiptDigest);
  exact(prior.entry.amount,{lower:"32.00",upper:"32.00"});
  const destination=prior.entry.priceLeakageBasis.destinationRef;
  exact(destination.id,"supplier-ap-"+workId);
  const at=now.entry.accrualAt;
  assert(us(d.clocks.finalSignedWorkAt)<=us(at) && us(at)<=us(now.committed_at));
  const line={lineId:"reverse-"+workId,canonicalObjectId:"reversal-fixture-invoice-credit-"+workId,
    interventionId:"supplier-credit-"+workId, reportingEntityId:receipt.operatingEntityId,currency:receipt.currency,
    accrualAt:at,periodCloseAt:at,recognitionClass:"REALIZED_EXPENSE_REDUCTION",amount:{lower:"-32.00",upper:"-32.00"},
    costCategory:null,supersedesLineId:null,priceLeakageBasis:{kind:"REVERSAL",destinationRef:destination,reversesLineId:lineId}};
  const claim={schema:"finnor.price-leakage-ledger-line.v1",mandateRef:posting.mandateRef,line};
  const sourceRef={owner:"FINANCIAL_SOURCE",version:"supplier-finance-fixture-v1",
    id:"supplier-journal-line:"+h(canonical([destination.owner,destination.id,line.canonicalObjectId])),
    contentDigest:h(canonical({sourceOrigin:"GENERATED_CHALLENGE",independent:true,claim}))};
  exact(reversal.line,{...line,sourceRef,controllerSignoffRef:null});
  exact(now.entry,reversal.line);
  return {originalRetained:true,current:"RECONCILIATION_REQUIRED",recognized:null,cash:null};
}
