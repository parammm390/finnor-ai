import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { test } from "node:test";
import { supplierPin, verifyCondition, verifyCorrection } from "./conditional.mjs";
import { verifyDownload } from "./verify-candidate.mjs";
import { verifyDispatch } from "./dispatch.mjs";

const sha = data => createHash("sha256").update(data).digest("hex");
const spki = key => key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const canonical = x => x === null || typeof x !== "object" ? JSON.stringify(x)
  : "{" + Object.keys(x).sort().map(k => JSON.stringify(k) + ":" + canonical(x[k])).join(",") + "}";
const digest = x => "sha256:" + sha(canonical(x));
const signed = (key,x) => sign(null, Buffer.from(canonical(x)), key.privateKey).toString("base64");
const t = ms => new Date(Date.UTC(2026, 0, 2) + ms).toISOString();

function fixture(decided = t(30), bound = false) {
  const issuer = generateKeyPairSync("ed25519"), witness = generateKeyPairSync("ed25519");
  const workId = randomUUID(), tenantId = randomUUID(), principalId = randomUUID();
  const effectId = randomUUID(), effectHash = sha("effect"), integrationId = randomUUID();
  const providerProfileDigest = sha("profile"), decisionDigest = digest("decision");
  const documentId = randomUUID(), versionId = randomUUID(), sourceByteSha256 = sha("XLSX");
  const testCapacity = { owner: "S5", id: "allocation", contentDigest: sha("booking"), version: "1" };
  const grant = { contractId: "vendor-service-rebate", currency: "USD", grossMinor: "3200",
    costMinor: "1000", rebateScope: { operatingEntityId: "portfolio-co", servicePeriodStart: "2025-01-01",
      servicePeriodEndExclusive: "2025-04-01" } };
  const request = { effectId, effectHash, decisionDigest, ...grant };
  const body = { tenantId, workId, principalId, integrationId, documentId, versionId,
    sourceByteSha256, ...grant, testCapacity, providerProfileDigest };
  const terms = { schema: "finnor.conditional-rebate.v1", subject: digest(body), revision: randomUUID(),
    issuedAt: t(1), receivedAt: t(2), answerBy: t(3), acceptBefore: t(32),
    issuer: spki(issuer), witness: spki(witness) };
  let trust;
  if (bound) {
    const owner = generateKeyPairSync("ed25519");
    terms.schema = "finnor.conditional-rebate.v2";
    terms.originalDeadlineAt = t(28000);
    const question = digest({schema:"finnor.rebate-question.v1",purpose:"confirm_service_credit",
      subject:terms.subject,answerBy:terms.answerBy,originalDeadlineAt:terms.originalDeadlineAt});
    const answer = {schema:"finnor.rebate-answer.v1",question,authority:spki(owner),affirmed:true,issuedAt:t(1)};
    terms.answer = { ...answer, signature:signed(owner,answer) };
    trust = {issuer:terms.issuer,authority:answer.authority,witness:terms.witness,question,receivedAt:t(0)};
  }
  const right = { ...terms, signature: signed(issuer, terms) };
  const attempt = { attemptId: randomUUID(), invocationId: randomUUID(), integrationId,
    requestMayHaveLeftAt: t(29).slice(0, -1) + "955Z",
    requestHash: sha(JSON.stringify({ ...request, providerProfileDigest })) };
  const cut = { schema: "finnor.conditional-result.v1", attemptId: attempt.attemptId,
    invocationId: attempt.invocationId, decidedAt: decided, rightDigest: digest(right), requestDigest: digest(request) };
  if (bound) {
    cut.schema = "finnor.conditional-result.v2";
    cut.dispatchedAt = attempt.requestMayHaveLeftAt;
    cut.acceptBefore = t(31).slice(0,-1) + "000Z";
    attempt.workflowStepClaimId = randomUUID();
  }
  const creditPostedOn = decided.slice(0,10);
  function proof(postedCreditMinor) {
    const state = { ...request, status: "credit_posted", postedCreditMinor, creditPostedOn };
    return { ...state, supplierProof: { ...cut, signature: signed(witness, { ...cut, state }) } };
  }
  const receipt = { integrationId, creditPostedOn, approvedAt: t(15), observedAt: t(44), operationId: randomUUID() };
  const observed = proof("3200");
  const commitment = { originalOwnerId: principalId, supplierRight: right, attempts: [attempt],
    terminalNegative: null, closedHeldMinor: "0", disputedMinor: "0",
    readbacks: [{ classification: "present", operationId: receipt.operationId,
      checkedAt: receipt.observedAt, evidence: {observed} }],
    preparedAction: { ...grant, documentId, integrationId, decisionDigest, sourceVersionId: versionId,
      sourceByteSha256, allocation: testCapacity } };
  const post = { method: "POST", at: decided, body: request };
  const s = { workId, tenantId, originalOwnerId: principalId, effectId, effectHash,
    stagedWork: { commitment: structuredClone(commitment) }, signedRead: { commitment },
    originalDeadlineAt: t(28000), providerAttempts: [{ operation_id: receipt.operationId, operation_key: "key",
      attempt_id: attempt.attemptId, invocation_id: attempt.invocationId, request_hash: attempt.requestHash,
      request_may_have_left_at: attempt.requestMayHaveLeftAt }],
    providerCalls: [post,{ method: "GET" }] };
  const registration = { issuer: terms.issuer, issuedAt: terms.issuedAt, workId, tenantId };
  const ledger = [{ work_id: workId, effect_id: effectId, semantic_hash: effectHash, right_bound: right,
    latest_safe_date: t(40), provider_profile: providerProfileDigest, ...s.providerAttempts[0] }];
  if (bound) {
    Object.assign(registration,{ authority:trust.authority, witness:trust.witness });
    receipt.commandId = randomUUID();
    ledger[0].authorities = [{
      actor:principalId,principal:principalId,outcome:"allowed",operation:"execution",
      capability:"action:exercise_eligibility_distribution",
      grant:{invocationId:attempt.invocationId,commandId:receipt.commandId,workId,businessEffectId:effectId,
        authorizedEffectHash:effectHash,operationId:receipt.operationId,attemptId:attempt.attemptId,
        integrationId,requestHash:attempt.requestHash,acceptBefore:cut.acceptBefore,reservationRef:testCapacity,
        workflowStepClaimId:attempt.workflowStepClaimId}
    }];
  }
  const pin = supplierPin(registration, ledger, trust);
  const event = { correction: proof("3100"), disputedMinor: "3200", conflictCheckedAt: t(60) };
  const arrivals = [{ kind: "work-read" }, { kind: "submission", at: decided, conditional: true },
    { kind: "observation", effect: effectId, conditional: true },
    { kind: "observation", effect: effectId, conditional: true }];
  return { s, receipt, post, observed, pin, ledger, event, arrivals };
}

test("separate issuer and destination attest the same signed Work, dispatch, correction and exact clock", () => {
  const check = ({s,receipt,post,observed,pin,event,ledger,arrivals}) => {
    verifyCondition(s,receipt,post,observed,pin);
    verifyCorrection({receipt,settlement:s},event);
    verifyDispatch({mode:"adverse",settlement:s},ledger,arrivals,1);
  };
  const v2 = fixture(t(30),true);
  check(v2);
  assert.throws(() => check(fixture(t(31),true)),/decision window/);
  for (const mutate of [
    x=>delete x.pin.trust, x=>x.pin.trust.question = digest("substitute"),
    x=>x.pin.authorityRecord.grant.acceptBefore=t(32), x=>x.pin.authorityRecord.outcome="denied",
    x=>x.pin.authorityRecord.grant.workflowStepClaimId=randomUUID(),
    x=>x.pin.authorityRecord.grant.reservationRef=null, x=>x.pin.authority=x.pin.issuer,
    x=>x.pin.trust.receivedAt=t(5),
  ]) {
    const changed = structuredClone(v2);
    mutate(changed);
    assert.throws(() => check(changed));
  }
  const sample = fixture();
  check(sample);
  assert.throws(() => check(fixture(t(29))), /decision window/);
  assert.throws(() => check(fixture(t(32))), /decision window/);
  for (const mutate of [
    x => delete x.observed.supplierProof, x => delete x.pin,
    x => x.pin.issuer = x.s.signedRead.commitment.supplierRight.witness,
    x => x.s.signedRead.commitment.supplierRight.answerBy = t(1),
    x => x.s.signedRead.commitment.preparedAction.allocation.id = "sibling",
    x => x.s.signedRead.commitment.preparedAction.sourceByteSha256 = sha("other"),
    x => x.observed.supplierProof.invocationId = randomUUID(),
    x => x.observed.supplierProof.signature = x.event.correction.supplierProof.signature,
    x => x.event.correction.supplierProof.signature = x.observed.supplierProof.signature,
    x => x.s.originalOwnerId = randomUUID(),
    x => x.event.disputedMinor = "0", x => x.event.correction.postedCreditMinor = "3200",
    x => x.arrivals[1].conditional = false, x => x.arrivals.pop(), x => x.arrivals.push(x.arrivals[1]),
    x => x.ledger.push(x.ledger[0]), x => x.ledger[0].right_bound = null,
  ]) {
    const changed = structuredClone(sample);
    mutate(changed);
    assert.throws(() => check(changed));
  }
});

test("count separate byte and access requests and both signed denials", () => {
  const d = { source: { documentId: "d", versionId: "v" }, workId: "w", settlement: { currentOwnerId: "e" } };
  const bytes = "/api/centropy/documents/d?versionId=v", check = bytes + "&view=version-access";
  const call = (path, status = 200, corrupted = false) => ({ path, status, corrupted });
  const ui = { downloads: 1, calls: [call(bytes), call(check), call(check), call(bytes,200,true), call(bytes),
    call(bytes), call(check,403), call("/api/centropy/works/w",404)],
    remoteRevocation: { status: 404, artifactRefusalStatus: 403, sessionStillPresent: true, employeeId: "e",
      committedAt: t(45), artifactRefusalAt: t(47), observedAt: t(48) } };
  verifyDownload(ui, d, true);
  for (let i = 0; i < ui.calls.length; i++)
    assert.throws(() => verifyDownload({ ...ui, calls: ui.calls.toSpliced(i,1) }, d, true));
});
