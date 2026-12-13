import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verifyJoined } from "./verify-supplier-journey.mjs";

const [path, ...extra] = process.argv.slice(2);
assert(path && !extra.length, "Pass one genuine adverse or successor joined receipt");
const original = JSON.parse(readFileSync(path, "utf8"));
assert.notEqual(original.mode, "ordinary", "Use evidence with a lost acknowledgement and recovery");
const settlement = d => d.settlement;
const okGet = d => settlement(d).providerCalls.find(call => call.method === "GET" && call.status === 200);
const canonical = value => JSON.stringify(value, (_, node) =>
  node && typeof node === "object" && !Array.isArray(node)
    ? Object.fromEntries(Object.entries(node).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : node);
const cases = [
  ["an unreported second invocation exists", d => {
    const rows = settlement(d).providerAttempts;
    rows.push({...rows[0], invocation_id:crypto.randomUUID()});
  }, /one durable attempt/],
  ["dispatch evidence is missing", d => { settlement(d).providerAttempts[0].request_may_have_left_at = null; }, /dispatch marker/],
  ["the signed invocation was replaced", d => { settlement(d).signedRead.commitment.attempts[0].invocationId = crypto.randomUUID(); }, /invocation identity/],
  ["settlement is from a dirty tree", d => { settlement(d).sourceCut.workingPatchSha256 = "0".repeat(64); }, /source cut/],
  ["signed Work rejected the read", d => { settlement(d).signedRead.httpStatus = 403; }, /Signed Work HTTP status/],
  ["provider returned the wrong posting date", d => { okGet(d).body.creditPostedOn = "2025-07-01"; }, /Destination GET does not match/],
  ["provider returned different reviewed terms", d => { okGet(d).body.costMinor = "1001"; }, /Destination GET does not match/],
  ["provider failure belonged to another effect", d => {
    settlement(d).providerCalls.find(call => call.status === 503).effectId = "different-effect";
  }, /Missing failed GET for the original effect/],
  ["finance matched a different currency", d => { d.posting.projection.currency = "EUR"; }, /Finance currency/],
  ["finance projection was not matched", d => { d.posting.projection.status = "RECONCILIATION_REQUIRED"; }, /Finance posting status/],
  ["receipt cited different destination evidence even after rehashing", d => {
    d.receipt.readbackDigest = "sha256:" + "0".repeat(64);
    const { receiptDigest: _, ...body } = d.receipt;
    d.receipt.receiptDigest = "sha256:" + createHash("sha256").update(canonical(body)).digest("hex");
    d.posting.projection.settlementReceiptDigest = d.receipt.receiptDigest;
    d.posting.projection.destinationReadbackDigest = d.receipt.readbackDigest;
    settlement(d).signedRead.commitment.verifiedReceipt = d.receipt;
  }, /Retained readback digest/],
  ["paired delivery was before original admission", d => {
    for (const field of ["postingCommittedAt", "firstFinanceObservedAt", "finalSignedWorkAt"]) {
      d.clocks[field] = "2025-01-01T00:00:00Z";
    }
  }, /Work read must precede the paired finance delivery/],
];
test("accepts the genuine signed journey", () => {
  assert.equal(verifyJoined(original).workId, original.workId);
});
for (const [name, change, expected] of cases) {
  test("rejects evidence when " + name, () => {
    const changed = structuredClone(original);
    change(changed);
    assert.throws(() => verifyJoined(changed), expected);
  });
}
