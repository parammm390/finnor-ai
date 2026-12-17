// Mutate only in memory, after first checking a genuine unmodified capture.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { verifyMount, verifyOwners } from "./owner-audit.mjs";
import { verifyJoined } from "../verify-supplier-journey.mjs";
import { verifyCommercial } from "./commercial-oracle.mjs";
import { checkPopulation } from "./history-oracle.mjs";
const book = process.env.FINNOR_READBACK_BOOK;
const read = (mode, file) => JSON.parse(readFileSync(join(book, mode, file + ".json")));
function original(mode) {
  const world = readdirSync(join(book, mode))
    .find((n) => n.startsWith("world-scope-"))
    .slice(0, -5);
  return [
    mode,
    ...[
      "v5-" + mode,
      world,
      "owners",
      "dispatch",
      "protected",
      ...(["adverse","conditional"].includes(mode) ? ["later-reversal"] : []),
    ].map((f) => f === "protected"
      ? { ...read(mode, f), financeOwner: read(mode, "finance-owner") }
      : read(mode, f)),
  ];
}
if (book) {
  test("producer and local checker both omit a real later event, complete independent journal catches it", () => {
    const parts = original("adverse");
    const audit = verifyOwners(...parts);
    assert.equal(audit.lines, 2);
    // Use the real earlier snapshot and verifier, both unaware of a reversal.
    const [, result, , , , signatures] = parts;
    assert.equal(verifyJoined(result).postedCreditMinor, "3200");
    const submission = { pass: true, original: result, journals: parts[3].entries.slice(0, 1) };
    const localChecker = (s) =>
      s.journals.length === 1 && verifyJoined(s.original).postedCreditMinor === "3200";
    assert(localChecker(submission));
    const omitted = structuredClone(parts);
    omitted[5].reads.pop();
    omitted[6].rows.pop();
    assert.throws(() => verifyOwners(...omitted));
    assert.equal(signatures.reads.length, 7);
    for (const mutate of [
      (a) => a[3].entries.push(a[3].entries[0]),
      (a) => a[3].markers.push(a[3].markers[0]),
      (a) => a[3].actions.pop(),
      (a) => (a[3].entries[1].entry.amount.lower = "0"),
      (a) => a[3].readings.pop(),
      (a) => a[3].commitments.pop(),
      (a) => a[3].sources.pop(),
      (a) => (a[3].custody[0].settlements = 2),
      (a) => a[5].reads[0].receipt.sequence++,
      (a) => (a[3].entries[0].tenant_id = "elsewhere"),
    ]) {
      const changed = structuredClone(parts);
      mutate(changed);
      assert.throws(() => verifyOwners(...changed));
    }
  });
  if (process.env.FINNOR_REQUIRE_FIELD === "1") test("separate Work and document denials while successor stays signed in", () => {
    const d = read("successor", "v5-successor"),
      ui = read("successor", "mounted-supplier-receipt");
    verifyMount(d, ui, true);
    for (const edit of [
      (r) => r.transitions.pop(),
      (r) => (r.transitions.at(-1).session = false),
      (r) => (r.transitions[2].visible = 1),
      (r) => (r.downloads = 2),
      (r) =>
        r.calls.splice(
          r.calls.findIndex((x) => x.path.includes("version-access")),
          1,
        ),
      (r) => (r.calls.find((x) => x.status === 403 && x.path.includes("documents")).status = 200),
      (r) => (r.calls.find((x) => x.status === 403 && x.path.includes("works")).status = 200),
    ]) {
      const altered = structuredClone(ui);
      edit(altered);
      assert.throws(() => verifyMount(d, altered, true));
    }
  });
  if (process.env.FINNOR_EXTENDED === "1") {
    test("native planner and checker agree on the same omitted v18 payable", () => {
      const packet = read("", "commercial");
      const identity = { commit: read("ordinary", "run-input").revision, tree: process.env.FINNOR_TREE };
      const report = verifyCommercial(packet, identity);
      assert.equal(report.results[2].disposition, "REJECT");
      assert.equal(report.results[2].independent, 97);
      packet.rows[1].alternatives.at(-1).paths.pop();
      assert.throws(() => verifyCommercial(packet, identity));
    });
    test("a valid release verdict cannot hide missing masks, signer swaps or withdrawal", () => {
      assert.equal(checkPopulation(read("", "history"))[0].missing, 42);
      for (const mode of ["conditional", "withdrawn"]) {
        const parts = original(mode);
        verifyOwners(...parts);
        for (const edit of [
          (a) => a[3].decisions.push(a[3].decisions[0]),
          (a) => (a[3].decisions[0].revision = "other"),
          (a) =>
            (a[2].observations.find(
              (x) => x.step === "conditional-issuer-before-staging",
            ).value.right.issuer = "bad"),
          (a) => (a[3].withdrawals = mode === "withdrawn" ? [] : [{ revision: "other" }]),
          (a) => (a[3].decisions[0].receipt = "{}"),
        ]) {
          const copy = structuredClone(parts);
          edit(copy);
          assert.throws(() => verifyOwners(...copy));
        }
      }
    });
  }
}

if (book && process.env.FINNOR_EXTENDED === "1") {
  test("the lost delivery must join the original SQL job, operation, step and effect", () => {
    const parts = original("conditional");
    assert.equal(verifyOwners(...parts).compoundWindow.jobToWorkflowStep, "VERIFIED");
    for (const edit of [
      (s, o) => o.lostObservations.pop(),
      (s, o) => o.lostObservations.push(o.lostObservations[0]),
      (s, o) => (o.lostObservations[0].tenant_id = s.workId),
      (s, o) => (o.lostObservations[0].operation_effect_id = s.workId),
      (s, o) => (o.lostObservations[0].workflow_step_id = s.effectId),
      (s, o, link) => s.faults.splice(s.faults.indexOf(link), 1),
      (s, o, link) => s.faults.push(link),
      (s, o, link) => (link.at = s.originalDeadlineAt),
      ...["job_id", "integration_operation_id", "workflow_step_id", "effect_id"].map(
        (key) => (s, o, link) => (link.detail[key] = s.workId),
      ),
      (s, o, link) => {
        const [lost] = s.faults.find((e) => e.fault === "observation_delivery_lost").detail;
        lost.payload.integrationOperationId = link.detail.integration_operation_id = s.workId;
      },
      (s) => (s.faults.find((e) => e.fault === "queue_consumer_replaced").detail.stepId = s.workId),
    ]) {
      const changed = structuredClone(parts);
      const s = changed[1].settlement;
      edit(s, changed[3], s.faults.find((e) => e.fault === "observation_job_workflow_step"));
      assert.throws(() => verifyOwners(...changed), assert.AssertionError);
    }
  });

  test("same-target pressure requires distinct source material and original dispatch custody", () => {
    for (const mode of ["post-acceptance-kill", "post-acceptance-kill-100", "conditional"]) {
      const parts = original(mode);
      const window = verifyOwners(...parts).compoundWindow;
      assert.equal(window.selected, mode.endsWith("-100") ? 100 : 1);
      assert.equal(window.secondCapacityReference, false);
      for (const edit of [
        ([, d, , ,]) => (d.review.first.manifest.checkedAt = d.review.after.manifest.checkedAt),
        ([, d, , o]) =>
          (o.commitments.find((r) => r.work_id === d.competingWork.workId).terms.contractId = "other"),
        ([, d]) =>
          (d.settlement.faults.find(
            (e) => e.fault === "post_acceptance_role_assignment_withdrawn",
          ).detail.active = true),
        ([, d, , o]) =>
          (o.sources.find((r) => r.document_id === d.review.burst.documentId).committed = d.clocks.cutoff),
      ]) {
        const changed = structuredClone(parts);
        edit(changed);
        assert.throws(() => verifyOwners(...changed));
      }
    }
  });
}
