// L9. Re-read ancillary observations with their original populations.
// A different revision or an administratively bypassed role cannot qualify.
import assert from "node:assert/strict";
import { checkPopulation } from "./history-oracle.mjs";
import { verifyWatch } from "./watch-oracle.mjs";
import { createHash } from "node:crypto";
const original = "6a72308aafe7aba7a08cdc62be5830dfaf23c48e";
const retained = "e032602e4e234377589f714c4a434968f0efb4234380049b26862b46b09980da";
export function verifySupport(read, commit, integrated, inspect = (_, fn) => fn()) {
  if (integrated) inspect("privateWatch", () => verifyWatch(read("watch.json"), commit));
  inspect("sites", () => {
    const sites = read("sites.json");
    assert.equal(sites.revision, commit);
    assert.equal(new Set(sites.sites.map((r) => r.systemId)).size, 2);
    assert.equal(new Set(sites.sites.map((r) => r.site.tenant)).size, 2);
    const operators = sites.sites.flatMap((r) => [r.reviewer, r.requester]);
    assert.equal(new Set(operators).size, 4);
    for (const operator of operators) assert.match(operator, /^[0-9a-f-]{36}$/);
    for (const [i, r] of sites.sites.entries()) {
      assert.match(r.systemId, /^[0-9]+$/);
      const { site, source, observations } = r;
      const currency = i ? "INR" : "USD";
      assert.deepEqual(
        [site.currency, site.connector, site.fiscalStartMonth, site.finality, r.permission],
        [
          currency,
          i ? "fixture-statement" : "fixture-ledger",
          i ? 4 : 1,
          i ? "settled-statement" : "terminal-read",
          i ? "participant" : "owner",
        ],
      );
      assert.deepEqual(source, {
        tenant: site.tenant,
        account: site.account,
        grantRevision: 1,
        purpose: "closing",
        currency,
        ...(i
          ? { statementId: "s-2", valueDate: "2026-03-31", credit: "32.00", cleared: true, reversible: false }
          : { ledgerId: "l-1", day: "2026-03-31", minor: "3200", terminal: true }),
      });
      assert.deepEqual(r.mapped, { reference: i ? "s-2" : "l-1", minor: "3200", period: r.period });
      assert.deepEqual(r.held, [null, null, null, null, null]);
      assert.deepEqual(r.restored, { ...site, grantRevision: 3 });
      assert.deepEqual(r.recovery, [null, null, r.mapped]);
      const missing = ["actor", "not_configured", "missing", true, ["SOURCE_NOT_CONFIGURED"]];
      const ready = ["actor", "preview_ready", "ready", true, []];
      const deniedRead = who => [who, 404, { error: "Not found" }, "private, no-store"];
      assert.deepEqual(observations, [
        missing,
        missing,
        missing,
        ready,
        i ? deniedRead("other") : ["other", "preview_ready", "ready", true, []],
        ["actor", "preflight_blocked", "blocked", true, ["CONNECTION_SCOPE_MISSING"]],
        ["actor", "preflight_blocked", "blocked", true, ["SOURCE_STALE"]],
        ready,
        ["actor", "preflight_blocked", "ready", true, []],
        missing,
        ...(i ? [
          deniedRead("actor"),
          deniedRead("other"),
          ["other", "preflight_blocked", "ready", true, []],
          ["other", "preview_ready", "ready", true, []],
        ] : [ready]),
      ]);
      assert(r.setupMs > 0);
      assert(r.firstActionMs > 0 && r.firstActionMs <= r.provisionMs);
      assert.notEqual(r.reviewer, r.requester);
      const accepted = (who, enabled, revision) => ({
        who, requested: enabled, status: 200, enabled, revision,
        updated_by: who === "actor" ? r.reviewer : r.requester,
      });
      const refusedRestore = who => ({
        ...accepted("actor", false, 2), who, requested: true, status: 403,
      });
      assert.deepEqual(r.controls, [
        accepted("actor", true, 1),
        ...(i ? [{...accepted("actor", true, 1), who: "other", requested: false, status: 403}] : []),
        accepted(i ? "actor" : "other", false, 2),
        ...(i ? ["actor", "other", "actor"].map(refusedRestore) : []),
        accepted(i ? "other" : "actor", true, 3),
      ]);
    }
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
  });
  inspect("canvas", () => {
    const canvas = read("canvas.json");
    assert.equal(canvas.revision, commit);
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
  });
  inspect("history", () => {
    const history = read("history.json");
    assert.equal(history.revision, commit);
    checkPopulation(history);
    assert.equal(history.original, 58);
    assert.deepEqual(history.coverage, [
      { submitted: 16, missing: 42, accepted: false },
      { submitted: 58, missing: 0, accepted: false },
      { submitted: 58, missing: 0, accepted: true },
    ]);
    assert.deepEqual(history.statuses, ["VIABLE", "UNREALIZABLE", "VIABLE", "REJECTED"]);
  });
  inspect("upgrade", () => {
    const s8 = read("upgrade/results.json");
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
    const [refusal, old, neg, next, held, reboot, rollback, pause] = s8.cases.map((r) => r.value);
    assert.equal(refusal.status, "REFUSED_BEFORE_ANY_LOCAL_OR_PROTECTED_JOURNAL_WRITE");
    assert.equal(old.predecessorRef, null);
    assert.deepEqual(next.predecessorRef, old.candidateRef);
    assert.equal(old.retained.verified.length, 3);
    assert.equal(next.retained.verified.length, 4);
    assert.deepEqual(next.retained.verified.slice(0, 3), old.retained.verified);
    assert.equal(old.choices[0].candidate.choice.objective, "32");
    assert.deepEqual(old.choices[0].candidate.choice, next.choices[0].candidate.choice);
    assert.equal(neg.role.status, 403);
    assert.deepEqual(
      [neg.receipt.code, neg.stalePlan.code, neg.handoff.code],
      [
        "S8_FRONTIER_ORIGINAL_RECEIPT_CHANGED",
        "S8_FRONTIER_PROTOCOL_CUT_CHANGED",
        "S8_FRONTIER_HANDOFF_WOULD_DROP_HISTORY",
      ],
    );
    assert.equal(neg.registeredCorpus, next.retained.corpusDigest);
    assert.deepEqual(reboot.corpus, { corpusDigest: neg.registeredCorpus, cutCount: 4 });
    assert.equal(held.decision.candidateRef.id, reboot.active);
    assert.equal(held.lease, rollback.unresolvedOriginalUse);
    assert.equal(pause.unresolved, held.lease);
    assert.deepEqual(rollback.restoredUse, { generation: 4, revisionRef: next.candidateRef });
    for (const [r, g, kind, active] of [
      [rollback, 4, "rollback", next.candidateRef.id],
      [pause, 5, "hold", null],
    ]) {
      const p = r.postCommitRecovery;
      assert.deepEqual(
        [
          p.kind,
          p.generation,
          p.active,
          p.lostAfterOriginal200,
          p.originalClientConfirmed,
          p.oneJournalTransition,
          p.ownerEpochsChecked,
        ],
        [kind, g, active, true, false, true, 2],
      );
      assert.deepEqual(r.rejectedDeliveries, [
        "missing_receipt",
        "different_signed_receipt",
        "different_reference",
        "changed_signed_fields",
      ]);
    }
    assert.deepEqual([pause.confirmed, pause.active, pause.generation], ["RECORDED_HOLD", null, 5]);
  });
  if (integrated)
    inspect("authority", () => {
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
        for (const [i, r] of rows.entries()) {
          assert.deepEqual(
            r.observed,
            kind === "grant"
              ? { status: 200, eligible: i % 2 === 1 }
              : { status: 200, version: i + 1, requiresConfirmation: i % 2 === 0, threshold: i + 1 },
          );
          assert(r.correct && r.observationElapsedMs >= 0);
          const us = (t) => Date.parse(t) * 1000 + Number(t.substring(23, 26).replace("Z", "") || 0);
          const elapsed = us(r.observedAt) - Math.max(us(r.effectiveAt), us(r.committedAt));
          // Observed wall time is truncated to milliseconds by the signed fixture.
          const claimed = Math.round(r.observationElapsedMs * 1000);
          assert(claimed >= elapsed && claimed < elapsed + 1000);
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
    });
}
