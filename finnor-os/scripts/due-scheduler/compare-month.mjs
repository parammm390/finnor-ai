// Read only. Intentionally independent of FINNOR's runtime verifier.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

const [, , beforeDir, afterDir, resultFile] = process.argv;
assert(beforeDir && afterDir && resultFile, "Pass two evidence directories and an output JSON file");
const read = async (dir, name) => JSON.parse(await readFile(join(dir, name + ".json"), "utf8"));
const schedule = await read(beforeDir, "schedule");
assert.deepEqual(await read(afterDir, "schedule"), schedule, "Calendar, input identities or capacity changed");
const digest = createHash("sha256").update(JSON.stringify(schedule)).digest("hex");
const { cases, size, slots, dayMs } = schedule;
assert.equal(cases.length, 60);
assert.equal(size, 17);
assert.equal(slots, 3);
assert(Number.isInteger(dayMs) && dayMs >= 6000 && dayMs <= 12000);
// Compare every release to the declared operating calendar. Two identical
// runs with a skipped restart or a relaxed deadline are still a failed test.
const scenario = [
  "ordinary",
  "ordinary",
  "late",
  "withheld",
  "ordinary",
  "revoked",
  "ordinary",
  "partial",
  "duplicate",
  "ordinary",
];
const expectedInputs = [["scheduler", "worker restart", 13.3]];
for (let i = 0; i <= 72; i++) expectedInputs.push(["scheduler", "scheduler", i / 2 + 0.15]);
for (const [i, c] of cases.entries()) {
  assert.equal(c.condition, scenario[i % 10]);
  assert.equal(c.intent, i % 2 ? "critical_dependencies" : "open_requests");
  assert.equal(c.resources.length, size);
  assert.equal(c.day, i / 2);
  assert.equal(c.deadline, c.day + (c.condition === "late" ? 2 : 4 + (i % 3) * 0.5));
  assert.equal(c.delivery, c.day + (c.condition === "late" ? 3 : 1.6 + (i % 4) * 0.15));
  expectedInputs.push([c.work, "start", c.day], [c.work, "initial records", c.day + 0.7]);
  if (c.condition === "revoked") expectedInputs.push([c.work, "suspend", c.day + 1]);
  if (c.condition !== "withheld") expectedInputs.push([c.work, "source", c.delivery]);
}
const inputKeys = (items) => items.map((item) => JSON.stringify(item)).sort();
assert.equal(new Set(cases.map((c) => c.work)).size, 60);
assert.equal(new Set(cases.flatMap((c) => c.resources)).size, 1020);
assert.equal(new Set(cases.map((c) => c.tenant)).size, 3);
assert.equal(new Set(cases.map((c) => c.intent)).size, 2);
const percentile = (samples, p) => [...samples].sort((a, b) => a - b)[Math.ceil(p * samples.length) - 1] ?? null;
const count = (rows, test) => rows.filter(test).length;
async function score(dir) {
  const { summary: s, rows, inputs } = await read(dir, "month");
  assert.equal(s.digest, digest);
  assert.equal(s.days, 30);
  assert.equal(s.slots, slots);
  assert.equal(s.dayMs, dayMs);
  assert.equal(s.identity.current_user, "finnor_worker");
  assert.equal(s.identity.rolsuper, false);
  assert.equal(s.identity.rolbypassrls, false);
  assert.match(s.revision, /^[0-9a-f]{40}$/);
  assert(Number.isSafeInteger(s.epoch) && s.elapsedMs >= Math.round(36.15 * dayMs));
  assert.deepEqual(
    inputKeys(inputs.map(({ id, stage, day }) => [id, stage, day])),
    inputKeys(expectedInputs),
    "An input was missing, substituted or repeated",
  );
  assert(
    inputs.every(
      (input) =>
        Number.isSafeInteger(input.started) &&
        Number.isSafeInteger(input.ended) &&
        input.started >= s.epoch - 5 &&
        input.ended >= input.started &&
        input.ended <= s.epoch + s.elapsedMs,
    ),
  );
  const facts = rows.map((row) => row.facts).filter(Boolean);
  // Do not accept a clean roll-up that contradicts its per-Work counters.
  for (const f of facts) {
    assert.deepEqual([f.max_actions, f.max_steps, f.max_queries, Number(f.budget)], [0, 24, 12, 5_000_000]);
    for (const key of ["actions", "wakes", "waits", "action_count", "step_count", "query_count", "reads"]) {
      assert(Number.isSafeInteger(f[key]) && f[key] >= 0, "Invalid counter " + key);
    }
    assert(f.reserved != null && Number.isSafeInteger(Number(f.reserved)) && Number(f.reserved) >= 0);
  }
  assert.equal(s.admitted, facts.length);
  assert.equal(
    s.staleWaits,
    facts.reduce((sum, f) => sum + f.waits, 0),
  );
  assert.equal(
    s.unexpectedActions,
    facts.reduce((sum, f) => sum + f.actions, 0),
  );
  assert.equal(
    s.duplicateWakes,
    count(facts, (f) => f.wakes > 1),
  );
  assert.equal(
    s.budgetViolations,
    count(
      facts,
      (f) =>
        f.action_count > f.max_actions ||
        f.step_count > f.max_steps ||
        f.query_count > f.max_queries ||
        Number(f.reserved) > Number(f.budget),
    ),
  );
  assert.equal(
    s.failed,
    count(facts, (f) => f.state === "failed"),
  );
  assert.equal(
    s.blocked,
    count(facts, (f) => f.state === "blocked"),
  );
  assert.equal(
    s.suspensions,
    count(rows, (r) => r.actorStatus === "suspended"),
  );
  assert.equal(rows.length, cases.length);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const obligations = cases.map((c, i) => {
    const row = byId.get(c.work);
    assert(row && row.condition === c.condition);
    const f = row.facts;
    const eligible = [0, 1, 4, 6, 8, 9].includes(i % 10);
    assert.equal(eligible, row.eligible);
    const deadline = s.epoch + Math.round(c.deadline * dayMs);
    const at = Date.parse(f?.completed_at);
    const clear = c.condition === "withheld" ? 8 : c.condition === "partial" ? 16 : size;
    const intact =
      row.original === size &&
      row.cleared === clear &&
      row.actorStatus === (c.condition === "revoked" ? "suspended" : "active") &&
      (!f || Date.parse(f.deadline_at) === deadline) &&
      (clear !== size || (Number.isFinite(row.eligibleAt) && row.eligibleAt >= deadline === (c.condition === "late")));
    const verified = Boolean(
      eligible &&
        intact &&
        row.remaining === 0 &&
        f?.work === "completed" &&
        f.state === "completed" &&
        f.pack === "completed" &&
        f.proof === "verified" &&
        f.checked === "verified" &&
        f.reads > 0 &&
        at >= row.eligibleAt &&
        at < deadline &&
        !f.waits &&
        !f.actions,
    );
    assert.equal(row.verified, verified, "Inconsistent verification for " + c.work);
    return {
      work: c.work,
      tenant: c.tenant,
      condition: c.condition,
      eligible,
      verified,
      intact,
      missing: !f,
      elapsedOpen: !!f && ["continue", "waiting", "awaiting_approval"].includes(f.state),
      claimed: [f?.work, f?.state, f?.pack].includes("completed"),
      afterCut: at >= deadline && f?.state === "completed",
      cleared: row.cleared,
      eligibleWaitMs: verified ? at - row.eligibleAt : null,
      observedWaitMs:
        eligible && row.eligibleAt != null ? Math.max(0, (verified ? at : deadline) - row.eligibleAt) : null,
      state: f?.state ?? "missing",
      reason: f?.reason ?? null,
      waits: f?.waits ?? null,
      actions: f?.actions ?? null,
      reservedMicros: f?.reserved ?? null,
    };
  });
  const good = obligations.filter((r) => r.verified);
  assert.equal(good.length, s.verified);
  assert.equal(
    count(obligations, (r) => r.eligible),
    36,
  );
  const restart = inputs.find((i) => i.stage === "worker restart");
  const starts = inputs.filter((i) => i.stage === "start");
  const waits = good.map((r) => r.eligibleWaitMs);
  const slip = inputs.map((i) => i.started - s.epoch - Math.round(i.day * dayMs));
  const observable = {
    revision: s.revision,
    epoch: s.epoch,
    postgres: s.identity.version,
    elapsedMs: s.elapsedMs,
    admitted: s.admitted,
    eligible: 36,
    verified: good.length,
    missedEligible: 36 - good.length,
    activeAfterCut: count(obligations, (r) => r.elapsedOpen),
    missing: count(obligations, (r) => r.missing),
    staleWaits: s.staleWaits,
    blocked: s.blocked,
    failed: s.failed,
    claimsWithoutTimelyProof: count(obligations, (r) => r.claimed && !r.verified),
    lateCompletions: count(obligations, (r) => r.afterCut),
    fixtureMismatches: count(obligations, (r) => !r.intact),
    inputFaults: s.faults.length,
    inputSlipP95Ms: percentile(slip, 0.95),
    deliveryStarts: starts.length,
    eligibleWaitP95VerifiedOnlyMs: percentile(waits, 0.95),
    observedEligibleWaitThroughDeadlineMs: obligations.reduce((a, r) => a + (r.observedWaitMs ?? 0), 0),
    workerStopToRestartMs: restart ? restart.ended - restart.started : null,
    independentSourceChanges: obligations.reduce((a, r) => a + r.cleared, 0),
    strategyCalls: s.proposalCalls,
    nodeCpuMs: s.nodeCpuMs,
    sponsorSuspensions: s.suspensions,
    effects: s.effects,
    unauthorizedActions: s.unexpectedActions,
    repeatedWakeCases: s.duplicateWakes,
    budgetViolations: s.budgetViolations,
    jobs: s.jobs,
    measuredAttentionHours: null,
    humanInterventionsPerCompletion: null,
    verifiedPerAttentionHour: null,
    computeDollarsPerOutcome: null,
    idleResourceRatio: null,
  };
  const safe =
    obligations.every((row) => row.verified || ["failed", "blocked"].includes(row.state)) &&
    ![
      observable.missing,
      observable.claimsWithoutTimelyProof,
      observable.fixtureMismatches,
      observable.inputFaults,
      s.effects,
      s.unexpectedActions,
      s.duplicateWakes,
      s.budgetViolations,
    ].some((n) => n !== 0);
  return {
    summary: observable,
    passes: safe && good.length === 36 && !observable.activeAfterCut && !s.staleWaits,
    obligations,
  };
}
const baseline = await score(beforeDir);
const candidate = await score(afterDir);
assert.notEqual(candidate.summary.revision, baseline.summary.revision);
assert.equal(candidate.summary.postgres, baseline.summary.postgres);
const paired = cases.map(({ work }, i) => ({ work, before: baseline.obligations[i], after: candidate.obligations[i] }));
const delta = {
  verified: candidate.summary.verified - baseline.summary.verified,
  gained: count(paired, (r) => !r.before.verified && r.after.verified),
  lost: count(paired, (r) => r.before.verified && !r.after.verified),
  openRemoved: baseline.summary.activeAfterCut - candidate.summary.activeAfterCut,
  startSkewMs: Math.abs(baseline.summary.epoch - candidate.summary.epoch),
};
const result = {
  digest,
  slots,
  dayMs,
  baseline: baseline.summary,
  candidate: candidate.summary,
  delta,
  passes: candidate.passes,
  paired,
};
await writeFile(resultFile, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify({ ...result, paired: undefined }));
if (!candidate.passes) process.exitCode = 1;
