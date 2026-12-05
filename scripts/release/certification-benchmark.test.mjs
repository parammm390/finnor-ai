import assert from "node:assert/strict"
import { test } from "node:test"
import { COST_SCHEMA, PHASES, compareCosts, cpuScopeDelta, measureCommand, summarize } from "./certification-benchmark.mjs"

test("CPU evidence rejects counters from a different or reset runner", () => {
  const start = { path: "/sys/fs/cgroup", device: 1, inode: 2, bootId: "same", usageUsec: "3000000", userUsec: "2000000", systemUsec: "1000000" }
  const end = { ...start, usageUsec: "7000000", userUsec: "5000000", systemUsec: "2000000" }
  assert.deepEqual(cpuScopeDelta(start, end), { cpuSeconds: 4, userCpuSeconds: 3, systemCpuSeconds: 1 })
  assert.throws(() => cpuScopeDelta(start, { ...end, bootId: "rebooted" }), /scope changed/)
  assert.throws(() => cpuScopeDelta(start, { ...end, usageUsec: "1" }), /counter reset/)
})

test("a cheap child-process run cannot be reported as 100x certified packaging", () => {
  const basis = { schema: COST_SCHEMA, scenario: "warm-incremental", revision: "a".repeat(40), tree: "b".repeat(40), change: "web", runnerProfile: "fixed" }
  const rows = PHASES.map(phase => ({ ...basis, kind: "command", phase, exitCode: 0, cpuSeconds: 0.01, elapsedSeconds: 0.02 }))
  const [result] = summarize(rows)
  assert.equal(result.complete, false)
  assert.equal(result.runnerCpuSeconds, null)
  assert.equal(result.targetMet, null)
  assert.match(result.incomplete.join("; "), /Certified package identity/)
  assert.match(result.incomplete.join("; "), /exclusive runner/)
})

test("a failed dependency install remains in the denominator and blocks completeness", () => {
  const [result] = summarize([{ schema: COST_SCHEMA, scenario: "cold-full", revision: "a".repeat(40), change: "web",
    runnerProfile: "fixed", kind: "command", phase: "install", exitCode: 1, cpuSeconds: 4.25, elapsedSeconds: 7 }])
  assert.equal(result.processCpuSeconds, 4.25)
  assert.match(result.incomplete.join("; "), /command failed/)
  assert.match(result.incomplete.join("; "), /Unaccounted phases:.*install/)
})

test("meter measures actual CPU and preserves child failure", async () => {
  const observed = await measureCommand([process.execPath, "-e", "const end=Date.now()+100; while(Date.now()<end) Math.sqrt(Math.random()); process.exit(7)"])
  assert.equal(observed.exitCode, 7)
  assert.ok(observed.userCpuSeconds + observed.systemCpuSeconds > 0)
  assert.ok(observed.elapsedSeconds > 0)
})

test("warm work cannot be compared with another revision or an incomplete full run", () => {
  const warm = { scenario: "warm-incremental", revision: "a".repeat(40), tree: "b".repeat(40), change: "web", runnerProfiles: ["fixed"], complete: true, runnerCpuSeconds: 1,
    verifiedPackaging: ["frontend", "runtime"].map(kind => ({ kind, architecture: "linux-arm64" })) }
  const full = { ...warm, scenario: "cold-full", runnerCpuSeconds: 200 }
  assert.equal(compareCosts([warm, full])[0].targetMet, true)
  assert.equal(compareCosts([warm, { ...full, complete: false }])[0].targetMet, null)
  assert.equal(compareCosts([warm, { ...full, revision: "c".repeat(40) }])[0].targetMet, null)
  assert.equal(compareCosts([warm, { ...full, runnerProfiles: ["different"] }])[0].targetMet, null)
})

test("the same runner profile cannot compare different target package architectures", () => {
  const full = { scenario: "cold-full", revision: "a".repeat(40), tree: "b".repeat(40), change: "web", runnerProfiles: ["cross-builder"], complete: true, runnerCpuSeconds: 200,
    verifiedPackaging: ["frontend", "runtime"].map(kind => ({ kind, architecture: "linux-arm64" })) }
  const warm = { ...full, scenario: "warm-incremental", runnerCpuSeconds: 1,
    verifiedPackaging: ["frontend", "runtime"].map(kind => ({ kind, architecture: "linux-x64" })) }
  const [result] = compareCosts([full, warm])
  assert.equal(result.targetMet, null)
  assert.equal(result.ratio, null)
  assert.match(result.reason, /architecture sets differ/)
})

function completeRows() {
  const basis = { schema: COST_SCHEMA, scenario: "cold-full", revision: "a".repeat(40), tree: "b".repeat(40), change: "web", runnerProfile: "fixed", runnerIdentity: "one-runner" }
  const command = { ...basis, kind: "command", exitCode: 0, cpuSeconds: 1, elapsedSeconds: 1,
    recordedAt: "2026-01-01T00:00:01.000Z", finishedAt: "2026-01-01T00:00:02.000Z" }
  return [
    ...PHASES.map(phase => ({ ...command, phase })),
    ...["frontend", "runtime"].map(kind => ({ ...command, phase: "verification", verifiedPackaging: true, packageKind: kind, targetArchitecture: "linux-arm64" })),
    { ...basis, kind: "runner-scope", exclusiveRunner: true, servicesInScope: true, cpuSeconds: 30, elapsedSeconds: 10,
      counter: { time: "2026-01-01T00:00:00.000Z" }, endCounter: { time: "2026-01-01T00:00:10.000Z" } },
  ]
}

test("overlapping runner intervals cannot inflate the full-run denominator", () => {
  const rows = completeRows()
  assert.equal(summarize(rows)[0].complete, true)
  const [result] = summarize([...rows, { ...rows.at(-1), counter: { time: "2026-01-01T00:00:05.000Z" }, endCounter: { time: "2026-01-01T00:00:15.000Z" } }])
  assert.equal(result.complete, false)
  assert.match(result.incomplete.join("; "), /intervals overlap/)
})

test("a complete interval must include at least its measured command CPU", () => {
  const rows = completeRows()
  rows.at(-1).cpuSeconds = 0.1
  const [result] = summarize(rows)
  assert.equal(result.complete, false)
  assert.match(result.incomplete.join("; "), /less CPU than its covered commands/)
})

test("one exact-SHA case cannot contain inconsistent source trees", () => {
  const rows = completeRows()
  rows[0].tree = "c".repeat(40)
  assert.throws(() => summarize(rows), /Inconsistent source trees/)
})
