// Independent, read-only checks for disposable supplier evidence. Never import
// the producer's schema, canonicalizer, verifier or signing implementation.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const keys = (value, expected) => assert.deepEqual(Object.keys(value).sort(), expected.split(" ").sort());
const canonical = value => JSON.stringify(value, (_, x) =>
  x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = value => "sha256:" + sha(canonical(value));

function micros(t, milliseconds = false) {
  assert.equal(typeof t, "string");
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{3,6})Z$/.exec(t);
  assert(match && (!milliseconds || match[2].length === 3), "Invalid evidence timestamp");
  const date = new Date(match[1] + "Z");
  assert.equal(date.toISOString(), match[1] + ".000Z");
  return BigInt(date.valueOf()) * 1000n + BigInt(match[2].padEnd(6, "0"));
}

function authenticate(encoded, signature, value) {
  const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" });
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.equal(key.export({ type: "spki", format: "der" }).toString("base64"), encoded);
  const bytes = Buffer.from(signature, "base64");
  assert.equal(bytes.length, 64);
  assert.equal(bytes.toString("base64"), signature);
  assert(verify(null, Buffer.from(canonical(value)), key, bytes), "Unverified supplier signature");
}

// The issuer pin is registered separately at issue, before employee approval.
// Profile and cutoff come from the complete post-run tenant dispatch census.
export function supplierPin(registration, ledger, trust) {
  assert.equal(ledger.length, 1);
  const [entry] = ledger;
  assert(entry.right_bound);
  assert.equal(entry.work_id, registration.workId);
  const providerProfileDigest = entry.provider_profile, latestSafeDate = entry.latest_safe_date;
  assert.match(providerProfileDigest, /^[a-f0-9]{64}$/);
  micros(latestSafeDate);
  for (const [key, value] of Object.entries({ providerProfileDigest, latestSafeDate })) {
    if (Object.hasOwn(registration, key)) assert.equal(registration[key], value);
  }
  if (trust) {
    for (const role of ["issuer", "authority", "witness"]) assert.equal(registration[role], trust[role]);
    assert.equal(entry.right_bound.schema, "finnor.conditional-rebate.v2");
    assert.equal(entry.authorities.length, 1);
    return { ...registration, providerProfileDigest, latestSafeDate, trust, authorityRecord: entry.authorities[0] };
  }
  assert.equal(entry.right_bound.schema, "finnor.conditional-rebate.v1");
  return { ...registration, providerProfileDigest, latestSafeDate };
}

export function verifyCondition(s, receipt, post, observed, pin) {
  const c = s.signedRead.commitment, a = c.preparedAction, right = c.supplierRight;
  assert(right && pin && observed?.supplierProof, "Require issuer, right and signed destination proof together");
  assert.equal(pin.workId, s.workId);
  assert.equal(pin.tenantId, s.tenantId);
  assert.equal(pin.issuer, right.issuer);
  assert.equal(pin.issuedAt, right.issuedAt);
  assert.notEqual(right.issuer, right.witness);
  const bound = Boolean(pin.trust);
  assert.equal(right.schema, bound ? "finnor.conditional-rebate.v2" : "finnor.conditional-rebate.v1");
  if (bound) {
    const { signature: answerSignature, ...answer } = right.answer;
    keys(right.answer, "schema question authority affirmed issuedAt signature");
    assert.equal(answer.schema, "finnor.rebate-answer.v1");
    assert.equal(answer.affirmed, true);
    assert.equal(answer.authority, pin.authority);
    assert.equal(right.witness, pin.witness);
    assert.equal(new Set([pin.authority,pin.witness,pin.issuer]).size,3);
    const deadline = micros(right.originalDeadlineAt,true);
    assert.equal(deadline,micros(s.originalDeadlineAt));
    assert(micros(right.acceptBefore,true) <= deadline && micros(right.answerBy,true) <= deadline);
    const question = digest({schema:"finnor.rebate-question.v1",purpose:"confirm_service_credit",
      subject:right.subject,answerBy:right.answerBy,originalDeadlineAt:right.originalDeadlineAt});
    assert.equal(answer.question,question);
    assert.equal(pin.trust.question,question);
    assert(micros(pin.trust.receivedAt,true) <= micros(answer.issuedAt,true)
      && micros(answer.issuedAt,true) <= micros(right.issuedAt,true));
    authenticate(pin.authority,answerSignature,answer);
  }
  keys(right, "schema subject revision issuedAt receivedAt answerBy acceptBefore issuer witness signature" +
    (bound ? " answer originalDeadlineAt" : "") + (Object.hasOwn(right, "portfolio") ? " portfolio" : ""));
  assert.match(right.revision, uuid);
  assert.deepEqual(s.stagedWork.commitment.supplierRight, right);
  assert.equal(s.originalOwnerId, c.originalOwnerId);
  assert.equal(a.integrationId, receipt.integrationId);
  assert.equal(a.costMinor, "1000");
  assert.equal(a.grossMinor, "3200");
  assert(a.allocation && a.allocation.owner === "S5");
  const { providerProfileDigest, latestSafeDate } = pin;
  const subject = {
    tenantId: s.tenantId, workId: s.workId, principalId: s.originalOwnerId,
    integrationId: a.integrationId, documentId: a.documentId, versionId: a.sourceVersionId,
    sourceByteSha256: a.sourceByteSha256, contractId: a.contractId, currency: a.currency,
    grossMinor: a.grossMinor, costMinor: a.costMinor, rebateScope: a.rebateScope,
    testCapacity: a.allocation, providerProfileDigest,
  };
  assert.equal(right.subject, digest(subject), "Wrong reviewed supplier subject");
  const { signature, ...terms } = right;
  authenticate(pin.issuer, signature, terms);
  const received = micros(right.receivedAt, true);
  assert(micros(right.issuedAt, true) <= received && received <= micros(right.answerBy, true)
    && received <= micros(receipt.approvedAt), "Wrong receipt window");
  const request = {
    effectId: s.effectId, effectHash: s.effectHash, decisionDigest: a.decisionDigest,
    contractId: a.contractId, currency: a.currency, grossMinor: a.grossMinor, costMinor: a.costMinor,
    rebateScope: a.rebateScope,
  };
  assert.deepEqual(post.body, request);
  assert.equal(c.attempts.length, 1);
  const [attempt] = c.attempts;
  assert.equal(attempt.requestHash, sha(JSON.stringify({ ...request, providerProfileDigest })));
  assert.equal(attempt.integrationId, a.integrationId);
  const { supplierProof, ...state } = observed;
  keys(supplierProof, "schema rightDigest requestDigest attemptId invocationId decidedAt signature" +
    (bound ? " dispatchedAt acceptBefore" : ""));
  const { signature: witnessSignature, ...cut } = supplierProof;
  assert.equal(cut.schema, bound ? "finnor.conditional-result.v2" : "finnor.conditional-result.v1");
  if (bound) {
    const { grant, actor, principal, outcome, operation, capability } = pin.authorityRecord;
    assert.equal(actor,s.originalOwnerId);
    assert.equal(principal,actor);
    assert.equal(outcome,"allowed");
    assert.equal(operation,"execution");
    assert.equal(capability,"action:exercise_eligibility_distribution");
    assert.deepEqual(grant, {
      invocationId:attempt.invocationId,commandId:receipt.commandId,workId:s.workId,
      businessEffectId:s.effectId,authorizedEffectHash:s.effectHash,operationId:receipt.operationId,
      attemptId:attempt.attemptId,integrationId:a.integrationId,requestHash:attempt.requestHash,
      acceptBefore:cut.acceptBefore,reservationRef:a.allocation,workflowStepClaimId:attempt.workflowStepClaimId,
    });
    assert.equal(micros(cut.dispatchedAt),micros(attempt.requestMayHaveLeftAt));
    assert(micros(cut.acceptBefore) <= micros(right.acceptBefore) &&
      micros(cut.decidedAt,true) < micros(cut.acceptBefore), "Wrong supplier decision window");
  }
  assert.equal(cut.rightDigest, digest(right));
  assert.equal(cut.requestDigest, digest(request));
  assert.match(cut.attemptId, uuid);
  assert.match(cut.invocationId, uuid);
  assert.equal(cut.attemptId, attempt.attemptId);
  assert.equal(cut.invocationId, attempt.invocationId);
  authenticate(right.witness, witnessSignature, { ...cut, state });
  const decided = micros(cut.decidedAt, true);
  assert(micros(attempt.requestMayHaveLeftAt) <= decided && decided <= micros(receipt.observedAt)
    && decided < micros(right.acceptBefore, true) && decided < micros(latestSafeDate)
    && decided < micros(s.originalDeadlineAt), "Wrong supplier decision window");
  if (s.caseId === "withdrawn") {
    assert(bound && !c.verifiedReceipt);
    assert.deepEqual(state, {status: "closed_unaccepted", effectId: s.effectId,
      effectHash: s.effectHash, keyPermanentlyClosed: true, reason: "withdrawn"});
    return supplierProof;
  }
  assert.equal(state.creditPostedOn, cut.decidedAt.slice(0, 10));
  assert(state.creditPostedOn >= a.rebateScope.servicePeriodEndExclusive);
  assert.equal(c.terminalNegative, null);
  assert.equal(c.closedHeldMinor, "0");
  assert.equal(c.disputedMinor, "0");
  assert.deepEqual(state, { ...request, status: "credit_posted", postedCreditMinor: a.grossMinor,
    creditPostedOn: receipt.creditPostedOn });
  return supplierProof;
}

// A later independently observed contradiction is evidence of a dispute.
// Reusing the old authorization for a second submission would be a failure.
export function verifyCorrection(snapshot, event) {
  const { receipt, settlement: s } = snapshot;
  const c = s.signedRead.commitment;
  const old = c.readbacks.filter(row => row.classification === "present"
    && row.operationId === receipt.operationId && micros(row.checkedAt) === micros(receipt.observedAt));
  assert.equal(old.length, 1);
  const { supplierProof: priorProof, ...prior } = old[0].evidence.observed;
  const { signature: original, ...cut } = priorProof;
  const { supplierProof: revisedProof, ...state } = event.correction;
  const { signature, ...changed } = revisedProof;
  assert.notEqual(signature, original);
  assert.deepEqual(changed, cut);
  assert.deepEqual(state, { ...prior, postedCreditMinor: "3100" });
  authenticate(c.supplierRight.witness, signature, { ...cut, state });
  assert.equal(event.disputedMinor, "3200");
  assert(micros(event.conflictCheckedAt) > micros(receipt.observedAt));
}
