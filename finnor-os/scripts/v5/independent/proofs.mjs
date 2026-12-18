// Offline, built-ins only. The S6 and L6 encodings use DIFFERENT key orders.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function encode(x, s6 = false, level = 0) {
  assert(level < 64);
  if (x === null || typeof x !== "object") {
    if (typeof x === "number") assert(Number.isSafeInteger(x));
    return JSON.stringify(x);
  }
  const next = (v) => encode(v, s6, level + 1);
  if (Array.isArray(x)) return "[" + x.map(next).join(",") + "]";
  const keys = Object.keys(x).sort(s6 ? (a, b) => a.localeCompare(b) : undefined);
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + next(x[k])).join(",") + "}";
}
const digest = (v) => "sha256:" + sha(encode(v));
function signed(key, message, signature, s6 = false) {
  const bytes = Buffer.from(encode(message, s6));
  const sig = Buffer.from(signature, "base64");
  assert.equal(sig.length, 64);
  assert.equal(sig.toString("base64"), signature);
  assert(bytes.length <= 8388608);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert(verify(null, bytes, key, sig), "Unverified owner signature");
}
function parseKey(encoded) {
  const key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" });
  assert.equal(key.export({ format: "der", type: "spki" }).toString("base64"), encoded);
  return key;
}
function time(t) {
  assert.match(t, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}(?:\d{3})?Z$/);
  const stamp = Date.parse(t);
  assert.equal(new Date(stamp).toISOString(), t.slice(0, 23) + "Z");
  return BigInt(stamp) * 1000n + BigInt(t.slice(23, -1) || 0);
}

export function verifyConditional(s, request, result, observedAt) {
  const values = s.signedRead.effect.effect.delta.values;
  const a = s.signedRead.commitment.preparedAction;
  const right = values.supplierRight;
  assert(right && right.issuer !== right.witness);
  const { signature, ...terms } = right;
  assert.deepEqual(Object.keys(terms).sort(), [
    "acceptBefore",
    "answer",
    "answerBy",
    "issuedAt",
    "issuer",
    "originalDeadlineAt",
    "portfolio",
    "receivedAt",
    "revision",
    "schema",
    "subject",
    "witness",
  ]);
  assert.equal(right.schema, "finnor.conditional-rebate.v2");
  assert.deepEqual(right, s.signedRead.commitment.supplierRight);
  assert.equal(time(right.originalDeadlineAt), time(s.originalDeadlineAt));
  signed(parseKey(right.issuer), terms, signature);
  const subject = {
    tenantId: s.tenantId,
    workId: s.workId,
    principalId: s.originalOwnerId,
    integrationId: a.integrationId,
    documentId: a.documentId,
    versionId: s.sourceVersionId,
    sourceByteSha256: a.sourceByteSha256,
    contractId: a.contractId,
    currency: a.currency,
    grossMinor: a.grossMinor,
    costMinor: a.costMinor,
    rebateScope: a.rebateScope,
    testCapacity: a.allocation,
    providerProfileDigest: values.providerProfileDigest,
  };
  assert.equal(right.subject, digest(subject));
  assert(time(right.issuedAt) <= time(right.receivedAt) && time(right.receivedAt) <= time(right.answerBy));
  assert(time(right.receivedAt) <= time(s.signedRead.commitment.approvedAt));
  assert.equal(time(right.acceptBefore), time(s.originalDeadlineAt));
  assert.equal(s.providerAttempts.length, 1);
  const [marker] = s.providerAttempts;
  const { supplierProof, ...state } = result;
  const { signature: witness, ...cut } = supplierProof;
  assert.deepEqual(cut, {
    schema: "finnor.conditional-result.v2",
    dispatchedAt: cut.dispatchedAt,
    acceptBefore: cut.acceptBefore,
    attemptId: marker.attempt_id,
    invocationId: marker.invocation_id,
    rightDigest: digest(right),
    requestDigest: digest(request),
    decidedAt: cut.decidedAt,
  });
  assert.equal(cut.requestDigest, a.requestDigest);
  signed(parseKey(right.witness), { ...cut, state }, witness);
  const decided = time(cut.decidedAt);
  assert.equal(time(cut.dispatchedAt), time(marker.request_may_have_left_at));
  assert(decided < time(cut.acceptBefore) && time(cut.acceptBefore) <= time(right.acceptBefore));
  assert(time(marker.request_may_have_left_at) <= decided && decided <= time(observedAt));
  if (s.caseId === "withdrawn") {
    assert.deepEqual(state, {
      status: "closed_unaccepted",
      effectId: s.effectId,
      effectHash: s.effectHash,
      keyPermanentlyClosed: true,
      reason: "withdrawn",
    });
  } else {
    assert(["conditional", "healthy", "acknowledgement-lost"].includes(s.caseId));
    assert(decided < time(right.acceptBefore) && decided < time(values.latestSafeDate));
    assert.deepEqual(state, {
      ...request,
      status: "credit_posted",
      postedCreditMinor: "3200",
      creditPostedOn: cut.decidedAt.slice(0, 10),
    });
  }
  return subject;
}

// Reference receipts are read back from the separate S6 reader after posting.
// The caller supplies the pre-registered public key in an adjudicated run.
export function verifyProtected(book, d, lines, expectedKey) {
  const key = createPublicKey(expectedKey);
  assert.equal(book.key, expectedKey);
  const s = d.settlement;
  const needed = ["supplier-ap-" + d.workId, "basis-" + d.workId];
  if (d.receipt)
    needed.push(
      "supplier-approval-" + s.effectId,
      "supplier-readback-" + s.effectId,
      "supplier-credit-unit:" + s.effectId,
      ...lines.map((row) => row.entry.sourceRef.id),
    );
  assert.deepEqual(
    book.reads.map((x) => x.reference.id),
    needed,
  );
  let previous = 0;
  for (const { reference, receipt } of book.reads) {
    const { signature, ...message } = receipt;
    const { checkpointDigest, ...body } = message;
    assert.equal(receipt.schema, "finnor.s6.ledger-receipt.v1");
    assert.equal(receipt.kind, "REFERENCE");
    assert.equal(receipt.tenantId, s.tenantId);
    assert.equal(receipt.semanticOwner, reference.owner);
    assert.equal(receipt.identity, reference.id);
    assert(receipt.sequence > previous);
    previous = receipt.sequence;
    assert.equal(checkpointDigest, sha(encode(body, true)));
    signed(key, message, signature, true);
    const { content, ...descriptor } = reference;
    assert.deepEqual(receipt.references, [descriptor]);
    assert.equal(sha(encode(content)), reference.contentDigest);
    if (reference.owner === "FINANCIAL_SOURCE" && d.posting)
      assert.equal(receipt.principalId, d.posting.financeSourceIssuer);
    for (const ref of [d.posting?.projection.claimBindingRef, ...lines.map((row) => row.entry.sourceRef)])
      if (ref && ref.id === reference.id) assert.deepEqual(descriptor, ref);
  }
  const basis = book.reads[1].reference.content.claim;
  assert.equal(basis.workId, s.workId);
  assert.equal(basis.tenantId, s.tenantId);
  assert.equal(time(basis.originalDeadlineAt), time(s.originalDeadlineAt));
  assert.equal(basis.gl.amount, "32.00");
  return needed.length;
}
