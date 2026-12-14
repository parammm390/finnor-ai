// Compare two actual disposable Work receipts. The matching ordinary world trace
// contains the separately executed later S7 read, not another copy of the projection.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyConflict, verifyJoined } from "./verify-supplier-journey.mjs";
const files = process.argv.slice(2);
assert.equal(files.length, 3, "Supply ordinary joined, another genuine joined, and first ordinary world trace");
const [a, b, world] = files.map(f => JSON.parse(readFileSync(f, "utf8")));
assert.equal(a.mode, "ordinary");
assert.notEqual(a.workId, b.workId);
assert.notEqual(a.posting.postingRef.id, b.posting.postingRef.id);
assert.equal(a.posting.projection.grossCreditMinor, b.posting.projection.grossCreditMinor);
const donor = b.posting;
const later = trace => trace.observations.find(o => o.step === "joined-finance-later-conflict").value;
const check = (packet, trace) => { verifyJoined(packet); verifyConflict(packet, trace); };

test("genuine independent Work receipts are not conflated by their identical gross amount", () => {
  assert.equal(verifyJoined(b).workId, b.workId);
  check(a, world);
});
const originalRow = d => d.settlement.signedRead.commitment.readbacks.find(v =>
  v.operationId === d.receipt.operationId && v.classification === "present" && v.checkedAt === d.receipt.observedAt);
function rowAt(d, t, classification = "present") {
  const row = structuredClone(originalRow(d));
  row.checkedAt = t; row.evidence.observedAt = t; row.classification = classification;
  if (classification === "divergent") row.evidence.observed.postedCreditMinor = "3100";
  return row;
}
const final = (d, rows) => { d.finalReadbackEvidence = {
  workId:d.workId, effectId:d.receipt.effectId, receiptDigest:d.receipt.receiptDigest, rows,
}; };
const between = (a,b) => {
  const left = Date.parse(a), right = Date.parse(b), ms = Math.floor((left + right) / 2);
  assert(ms > left && ms < right, "Genuine reference times must be distinct"); return new Date(ms).toISOString();
};
test("a later same-facts confirmation can legitimately arrive between the two signed reads", () => {
  const d = structuredClone(a);
  final(d,[rowAt(d,between(d.clocks.firstFinanceObservedAt,d.clocks.finalSignedWorkAt))]);
  check(d, world);
});
const cases = [
  ["a different written posting than the signed read", d => { d.posting.postingRef = donor.postingRef; }, /Signed posting reference/],
  ["mutually consistent posting references borrowed from a different Work", d => {
    d.posting.postingRef = donor.postingRef; d.posting.projection.postingRecordRef = donor.projection.postingRecordRef;
  }, /Reconciled posting reference/],
  ["another independent journal and its own protected line", d => {
    for (const k of ["journalId", "journalLineId", "financeSourceRef", "independentFinanceReceiptRef"]) d.posting.projection[k] = donor.projection[k];
  }, /Original fixture journal/],
  ["a mismatched journal claim under the correct stable key", d => {
    d.posting.projection.financeSourceRef.contentDigest = donor.projection.financeSourceRef.contentDigest;
  }, /Independent journal claim/],
  ["a mismatched unit claim under the correct stable key", d => {
    d.posting.projection.claimBindingRef.contentDigest = donor.projection.claimBindingRef.contentDigest;
  }, /Original receipt unit claim/],
  ["another operation's current readback", d => { d.posting.projection.currentDestination = donor.projection.currentDestination; }, /Current destination operation/],
  ["a different matched destination digest at the original check", d => {
    d.posting.projection.currentDestination.readbackDigest = donor.projection.currentDestination.readbackDigest;
  }, /Current destination digest/],
  ["an internally matched field assessment for a different intervention", d => {
    d.posting.assessmentRef = donor.assessmentRef; d.posting.fieldValue = donor.fieldValue;
  }, /Field assessment original intervention/],
  ["an older match while the earlier signed view already had a newer conflicting read", d => {
    d.settlement.signedRead.commitment.readbacks.push(rowAt(d, between(d.receipt.observedAt, d.clocks.firstSignedWorkAt), "divergent"));
  }, /Superseded current destination/],
  ["an unresolved tied head in the earlier signed view", d => {
    d.settlement.signedRead.commitment.readbacks.push(rowAt(d, originalRow(d).checkedAt, "divergent"));
  }, /Ambiguous current destination/],
  ["a claimed final view with no retained operation", d => { final(d, []); }, /Final signed readback scope/],
  ["a contradictory confirmation in the final signed view", d => {
    final(d, [rowAt(d,between(d.clocks.firstFinanceObservedAt,d.clocks.finalSignedWorkAt),"divergent")]);
  }, /Current destination classification/],
  ["the original finance reader as its own independent issuer", d => {
    d.posting.financeSourceIssuer = d.financePrincipalId;
  }, /Independent retained finance source issuer/],
  ["a conflict which already existed before this paired employee delivery", (d, trace) => {
    later(trace).conflictCheckedAt = d.clocks.firstSignedWorkAt;
  }, /Later conflict preceded paired signed delivery/],
  ["the later signed hold from a different posting record", (_, trace) => {
    later(trace).postingRef = donor.postingRef;
  }, /Reconciled posting reference/],
];
for (const [name, swap, expected] of cases) test("refuses " + name, () => {
  const packet = structuredClone(a), trace = structuredClone(world);
  swap(packet, trace);
  assert.throws(() => check(packet, trace), expected);
});
