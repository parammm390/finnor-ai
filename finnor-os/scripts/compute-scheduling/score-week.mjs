// Diagnostic companion to outcome-pack-week.test.ts. Read the original
// evidence even when the gate failed. Never print customer or fixture rows.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function distribution(ms) {
  assert(ms.every(Number.isFinite));
  ms.sort((a, b) => a - b);
  const percentile = p => ms[Math.ceil(ms.length * p) - 1] ?? null;
  return { n: ms.length, p50Ms: percentile(.5), p95Ms: percentile(.95) };
}

function scoreDirectory(directory) {
  const frozen = readFileSync(join(directory, "freeze.json"));
  const week = JSON.parse(readFileSync(join(directory, "week.json"), "utf8"));
  assert.equal(readFileSync(join(directory, "freeze.sha256"), "utf8").trim(), week.freezeSha256);
  return scoreWeek(frozen, week);
}

export function scoreWeek(frozen, week) {
  assert.equal(createHash("sha256").update(frozen).digest("hex"), week.freezeSha256);
  const { entries, hourMs, workerSlots, workerPollMs } = JSON.parse(frozen);
  const offered = new Map(entries.map(item => [item.workId, item]));
  assert.equal(offered.size, entries.length, "Duplicate offered Work");
  assert.equal(week.timelines.length, entries.length);
  const onTime = [], accepted = [];
  const byPack = new Map();
  let controlsCompleted = 0, unverified = 0, late = 0, workReads = 0, truthMismatches = 0;
  const time = hour => week.epoch + Math.round(hour * hourMs);
  for (const row of week.timelines) {
    const input = offered.get(row.workId);
    assert(input && offered.delete(row.workId), "Unknown or repeated Work");
    for (const key of Object.keys(input)) assert.deepEqual(row[key], input[key], "Changed Work fixture");
    assert.equal(row.scheduledDeadlineAt, time(input.deadline));
    assert.equal(row.scheduledAdmissionAt, time(input.admission));
    const pack = byPack.get(input.packId) ?? { offered: 0, eligible: 0, verifiedByDeadline: 0 };
    byPack.set(input.packId, pack);
    pack.offered++;
    if (input.expected) pack.eligible++;
    if (row.independentlySatisfied !== (input.clearance !== null)) truthMismatches++;
    if (row.readStatus === 200) workReads++;
    if (row.acceptedAt != null) accepted.push(row.acceptedAt - row.scheduledAdmissionAt);
    if (row.facts?.pack_status !== "completed") continue;
    if (!input.expected) { controlsCompleted++; continue; }
    const end = Date.parse(row.facts.completed_at);
    if (row.readStatus !== 200 || row.independentlySatisfied !== true ||
        !Number.isFinite(end) || end < row.scheduledAdmissionAt) { unverified++; continue; }
    if (end > row.scheduledDeadlineAt) { late++; continue; }
    pack.verifiedByDeadline++;
    onTime.push(end - row.scheduledAdmissionAt);
  }
  const eligible = entries.filter(e => e.expected).length;
  const calls = Object.values(week.dbWork).reduce((n, count) => n + count, 0);
  const employee = week.employeeReads.filter(e => e.status === 200);
  // The fixture captures jobs with the original workId in their payload.
  // These are diagnostic counts, never extra assignments or completions.
  const jobs = week.timelines.flatMap(row => row.facts?.jobs ?? []);
  const failures = jobs.filter(job => job.status === "failed");
  return {
    revision: week.revision, freeze: week.freezeSha256, probe: week.probe, node: week.node,
    database: week.pgSettings, workerSlots, workerPollMs,
    offered: entries.length, eligible, missed: eligible - onTime.length, unverified, late,
    controls: entries.length - eligible, controlsCompleted, workReads, truthMismatches,
    byPack: Object.fromEntries(byPack), faults: week.faults.length,
    intakeFaults: week.faults.filter(fault => fault.stage === "signed intake").length,
    linkedJobs: { total: jobs.length, failed: failures.length,
      deadlineExpired: failures.filter(job => job.last_error === "Objective deadline expired").length },
    scheduledToIntake: distribution(accepted), verifiedByDeadline: distribution(onTime),
    employeeReads: week.employeeReads.length,
    successfulEmployeeReads: distribution(employee.map(e => e.finishedAt - e.startedAt)),
    deliveryRetries: week.retries.length, plannerProposals: week.providerCalls.length,
    instrumentedSqlCalls: calls, sqlCallsPerVerifiedResult: onTime.length ? calls / onTime.length : null,
  };
}

if (import.meta.main) {
  const results = process.argv.slice(2).map(scoreDirectory);
  assert(results.length, "Supply one or more Outcome Pack week evidence directories");
  assert(results.every(result => result.freeze === results[0].freeze), "Different offered workloads");
  console.log(JSON.stringify(results, null, 2));
}
