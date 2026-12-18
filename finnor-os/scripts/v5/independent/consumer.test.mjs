// L9. Regression probes on a supplied private original. These tests never
// persist the original record, pass it to the network or print its contents.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCase, verifyBook } from "./verify-candidate.mjs";
import { verifyDispatch } from "./dispatch.mjs";
import { verifyJoined, verifyReversal } from "../verify-supplier-journey.mjs";

test("an empty case book keeps all failures in the denominator", () => {
  const dir = mkdtempSync(join(tmpdir(), "empty-test-"));
  try {
    for (const [integrated, n] of [
      [false, 5],
      [true, 15],
    ]) {
      const results = verifyBook(dir, "missing", integrated);
      assert.equal(results.length, n);
      assert(results.every((r) => r.status === "OPEN"));
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
const book = process.env.FINNOR_READBACK_BOOK;
if (book) {
  const dir = join(book, "ordinary");
  const read = (name) => JSON.parse(readFileSync(join(dir, name)));
  const original = read("v5-ordinary.json");
  const { ledger, arrivals, revision } = read("dispatch.json");
  test("a valid signed record still needs a consistent complete destination ledger", () => {
    verifyCase(dir, "ordinary", revision);
    assert.throws(() => verifyCase(dir, "ordinary", "other"));
    assert.throws(() => verifyDispatch(original, [...ledger, ...ledger], arrivals, 1));
    assert.throws(() => verifyDispatch(original, ledger, [...arrivals, { kind: "submission" }], 1));
    assert.throws(() => verifyDispatch(original, [], arrivals, 1));
    assert.throws(() =>
      verifyDispatch(
        original,
        ledger,
        arrivals.filter((r) => r.kind !== "work-read"),
        1,
      ),
    );
    const copy = structuredClone(original);
    const a = copy.settlement.providerAttempts[0];
    copy.settlement.providerAttempts.push({ ...a, invocation_id: "second" });
    assert.throws(() => verifyJoined(copy));
    copy.settlement.providerAttempts.pop();
    a.request_may_have_left_at = null;
    assert.throws(() => verifyJoined(copy));
  });
  test("correction preserves the exact original receipt, line, source and tenant", () => {
    const adverse = (name) => JSON.parse(readFileSync(join(book, "adverse", name)));
    const source = adverse("v5-adverse.json"),
      after = adverse("later-reversal.json");
    verifyReversal(source, after);
    for (const mutate of [
      (c) => c.rows.pop(),
      (c) => (c.receipt.receiptDigest = "wrong"),
      (c) => (c.reversal.line.amount.lower = "0"),
      (c) => (c.reversal.line.priceLeakageBasis.reversesLineId = "unrelated"),
      (c) => (c.reversal.oldAssessment = "AS_RECONCILED"),
      (c) => (c.tenantId = "other"),
      (c) => c.rows.push(c.rows[1]),
    ]) {
      const trial = structuredClone(after);
      mutate(trial);
      assert.throws(() => verifyReversal(source, trial));
    }
  });
  if (process.env.FINNOR_REQUIRE_FIELD === "1") {
    test("the funding owner must reject all four substitutions on the same Work", () => {
      assert.equal(verifyCase(dir, "ordinary", revision, true).fieldStatus, "CHECKED");
    });
  }
}
