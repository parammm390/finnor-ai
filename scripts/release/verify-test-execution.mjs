import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { isAbsolute, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const backend = fileURLToPath(new URL("../../finnor-os/", import.meta.url))

// These suites already belong to dedicated, opt-in environments. A missing
// database or service in the ordinary shard does not qualify for an exception.
const optionalSuites = new Map([
  ["tests/integration/p2-postgres-transient.test.ts", "FINNOR_CHAOS_TEST_CONTEXT"],
  ["tests/integration/scope3-compute-plane.test.ts", "FINNOR_SCOPE3_CERTIFICATION"],
  ["tests/integration/scope3-compute-load.test.ts", "FINNOR_SCOPE3_CERTIFICATION"],
  ["tests/live/microsoft-artifact-os.live.test.ts", "P3_OFFICE_LIVE_CERTIFICATION"],
  ["tests/live/microsoft365-nervous-system.live.test.ts", "P2_M365_LIVE_CERTIFICATION"],
  ["tests/live/steel-provider.live.test.ts", "STEEL_LIVE"],
])
const evidenceDirectorySuites = new Map([
  ["tests/integration/microsoft365-sync-replay.test.ts", "D01_REPLAY_OUTPUT"],
  ["tests/integration/outcome-pack-month.test.ts", "FINNOR_MONTH_EVIDENCE"],
  ["tests/integration/outcome-pack-week.test.ts", "FINNOR_OUTCOME_WEEK_EVIDENCE"],
])

export function verifyTestExecution({ report, inventory, shard, directory = backend, env = process.env }) {
  assert.equal(inventory?.schema, "finnor.ci-shard-coverage.v1", "Expected the installed Vitest shard inventory")
  assert.equal(inventory.status, "PASS", "Test inventory did not pass")
  const planned = inventory.lists.find(entry => entry.shard === shard)?.files
  assert.ok(Array.isArray(planned) && planned.length > 0 && new Set(planned).size === planned.length, `Invalid plan for test shard ${shard}`)
  assert.equal(report?.success, true, "Vitest did not report success")
  assert.ok(Array.isArray(report.testResults), "Vitest report is missing file results")

  const observedFiles = new Set()
  const failures = []
  const optional = []
  let passed = 0
  let skipped = 0
  for (const result of report.testResults) {
    assert.ok(typeof result?.name === "string" && isAbsolute(result.name), "Vitest result has no absolute file path")
    const file = relative(directory, result.name).replaceAll("\\", "/")
    assert.ok(!observedFiles.has(file), `Multiple Vitest results for ${file}`)
    observedFiles.add(file)

    const cases = result.assertionResults
    if (result.status !== "passed" || !Array.isArray(cases) || cases.length === 0) {
      failures.push(`${file}: no successful assertion evidence`)
      continue
    }
    const evidenceDirectory = evidenceDirectorySuites.get(file)
    const optIn = evidenceDirectory ?? optionalSuites.get(file)
    const requested = evidenceDirectory ? Boolean(env[evidenceDirectory]) : optIn && env[optIn] === "1"
    if (optIn && !requested && cases.every(test => test.status === "skipped")) {
      optional.push({ file, optIn, cases: cases.length })
      skipped += cases.length
      continue
    }
    for (const test of cases) {
      if (test.status === "passed") passed++
      else failures.push(`${file}: ${test.fullName ?? test.title ?? "(unnamed case)"} was ${test.status}`)
    }
  }

  assert.deepEqual([...observedFiles].sort(), [...planned].sort(), `Vitest files differ from the execution plan for shard ${shard}`)
  assert.equal(failures.length, 0, `Required backend checks did not pass:\n${failures.join("\n")}`)
  assert.ok(passed > 0, `No assertions ran on shard ${shard}`)
  assert.equal(report.numPassedTests, passed, "Vitest passed count disagrees with file results")
  assert.equal(report.numPendingTests, skipped, "Vitest pending count disagrees with file results")
  assert.equal(report.numTotalTests, passed + skipped, "Vitest total count disagrees with file results")
  return { schema: "finnor.backend-test-execution.v1", status: "PASS", shard, files: observedFiles.size, passed, skipped, optional }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inventoryPath, reportPath, shard] = process.argv.slice(2)
  assert.ok(inventoryPath && reportPath && /^[1-3]\/3$/.test(shard), "Usage: verify-test-execution.mjs <shard inventory> <Vitest report> <shard>")
  const read = path => JSON.parse(readFileSync(path, "utf8"))
  console.log(JSON.stringify(verifyTestExecution({ inventory: read(inventoryPath), report: read(reportPath), shard })))
}
