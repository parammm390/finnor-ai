import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { scoreWeek } from "./score-week.mjs";

const entries = [true, true, true, false].map((expected, workId) => ({
  workId, expected, packId: "fixture", admission: 0, deadline: 1, clearance: expected ? .5 : null,
}));
const frozen = JSON.stringify({ hourMs: 1000, entries });
const week = () => ({
  freezeSha256: createHash("sha256").update(frozen).digest("hex"),
  epoch: 0, faults: [], retries: [], providerCalls: [], employeeReads: [], dbWork: { SELECT: 12 },
  timelines: entries.map(input => ({
    ...input, readStatus: 200, independentlySatisfied: input.workId !== 2,
    scheduledAdmissionAt: 0, scheduledDeadlineAt: 1000,
    facts: { pack_status: "completed", completed_at: new Date(input.workId === 1 ? 1001 : 1000).toISOString() },
  })),
});

test("counts one verified deadline hit and retains late, unverified and false-positive outcomes", () => {
  const run = week();
  const result = scoreWeek(frozen, run);
  assert.equal(result.offered, 4);
  assert.equal(result.eligible, 3);
  assert.equal(result.verifiedByDeadline.n, 1);
  assert.equal(result.missed, 2);
  assert.equal(result.late, 1);
  assert.equal(result.unverified, 1);
  assert.equal(result.controlsCompleted, 1);
  assert.equal(result.sqlCallsPerVerifiedResult, 12);
  run.timelines[0].readStatus = 403;
  const denied = scoreWeek(frozen, run);
  assert.equal(denied.verifiedByDeadline.p95Ms, null);
  assert.equal(denied.sqlCallsPerVerifiedResult, null);
});

test("rejects lost, repeated, relabeled or retimed Work and mismatched evidence", () => {
  for (const change of [
    run => run.timelines.pop(),
    run => { run.timelines[0] = run.timelines[1]; },
    run => { run.timelines[0].expected = false; },
    run => { run.timelines[1].scheduledDeadlineAt++; },
    run => { run.freezeSha256 = "wrong"; },
  ]) {
    const run = week();
    change(run);
    assert.throws(() => scoreWeek(frozen, run), assert.AssertionError);
  }
});
