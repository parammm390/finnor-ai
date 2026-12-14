// L9. Re-read ancillary observations with their original populations.
// A different revision or an administratively bypassed role cannot qualify.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const original = "6a72308aafe7aba7a08cdc62be5830dfaf23c48e";
const retained = "e032602e4e234377589f714c4a434968f0efb4234380049b26862b46b09980da";
export function verifySupport(read, commit, integrated) {
  const sites = read("sites.json"),
    canvas = read("canvas.json"),
    history = read("history.json"),
    s8 = read("upgrade/results.json");
  for (const entry of [sites, canvas, history]) assert.equal(entry.revision, commit);
  assert.equal(sites.qualification, "DISPOSABLE_ONLY");
  assert.equal(sites.sites.length, 2);
  for (const key of ["connector", "permission", "finality"])
    assert.equal(new Set(sites.sites.map((s) => s[key])).size, 2);
  assert.deepEqual(
    sites.sites.map((s) => s.period),
    [
      { year: 2026, period: 3 },
      { year: 2025, period: 12 },
    ],
  );
  for (const s of sites.sites) {
    assert.equal(s.interrupted, 1);
    assert([403, 404].includes(s.refused));
    assert.equal(s.liveAccepted, 0);
    assert.equal(s.supportHours, null);
    assert(s.provisionMs > 0 && s.elapsedMs >= s.provisionMs && s.followUpMs > 0 && s.requests >= 11);
  }
  assert.equal(canvas.status, "PASS");
  assert.deepEqual(canvas.orders, { current: 24, mixedRejected: 24 });
  assert.equal(canvas.boundedRead.visibleRuns, 200);
  assert(canvas.boundedRead.exactPin);
  assert.equal(canvas.staleVoteStatus, 409);
  assert.equal(canvas.durableVotes, 0);
  assert.notEqual(canvas.pin.currentContentHash, canvas.pin.pinnedContentHash);
  assert.notEqual(canvas.pin.currentVersionId, canvas.pin.pinnedVersionId);
  assert.notEqual(canvas.packetBefore, canvas.packetAfter);
  assert.deepEqual(canvas.partial, ["ic"]);
  assert.equal(history.original, 58);
  assert.deepEqual(history.coverage, [
    { submitted: 16, missing: 42, accepted: false },
    { submitted: 58, missing: 0, accepted: false },
    { submitted: 58, missing: 0, accepted: true },
  ]);
  assert.deepEqual(history.statuses, ["VIABLE", "UNREALIZABLE", "VIABLE", "REJECTED"]);
  assert.equal(s8.original, original);
  assert.equal(s8.challenger, commit);
  assert.equal(s8.status, "PASS");
  assert.equal(s8.node, "v22.22.3");
  assert.equal(
    createHash("sha256")
      .update(JSON.stringify(s8.cases.map((c) => c.id)))
      .digest("hex"),
    retained,
  );
  assert(s8.cases.every((c) => c.status === "PASS"));
  if (integrated) {
    const auth = read("authority/authority-transitions.json");
    assert.equal(auth.revision, commit);
    assert.equal(auth.status, "PASS");
    assert.equal(auth.profile.offeredPerKind, 100);
    assert.equal(auth.observations.length, 200);
    assert.equal(auth.profile.pool, 8);
    assert.equal(auth.profile.connections, 28);
    for (const kind of ["grant", "policy"]) {
      const rows = auth.observations.filter((o) => o.kind === kind);
      assert.equal(rows.length, 100);
      for (const r of rows) {
        assert(r.correct && r.observationElapsedMs >= 0);
        assert(Date.parse(r.observedAt) >= Math.max(Date.parse(r.effectiveAt), Date.parse(r.committedAt)));
        assert.deepEqual(r.observed, r.expected);
      }
    }
    assert.deepEqual(
      auth.controls.map((r) => [r.control, r.observed]),
      [
        ["exact_review_binding", [false, true]],
        ["timed_grant_without_second_commit", [true, false, true]],
        ["signed_handoff", [404, 200]],
      ],
    );
  }
}
