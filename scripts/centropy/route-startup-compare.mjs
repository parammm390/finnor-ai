/** Convert the file-job inventory to the single tested comparison owner. */
import assert from "node:assert/strict"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { compareReports } from "./compare-route-startup.mjs"

const option = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const input = resolve(option("input") ?? "")
const output = option("output")
assert(option("input") && output, "Supply the stack directory and comparison JSON path")
const manifestFile = resolve(option("manifest") ?? join(dirname(output), "route-startup-run-inventory.json"))
const runs = []
for (const name of (await readdir(input)).filter(name => /^job-[\w-]+\.done\.json$/.test(name)).sort()) {
  const finished = JSON.parse(await readFile(join(input, name), "utf8"))
  const plan = JSON.parse(await readFile(join(input, name.replace(".done.json", ".json")), "utf8"))
  const file = join(finished.output, "measurements.json")
  const report = await readFile(file, "utf8").then(JSON.parse).catch(() => ({
    arm: plan.arm, source: {}, status: "INCOMPLETE", journeys: [], diagnostics: [],
    failures: [{ stage: "runner", error: "The offered job did not produce a measurements document", code: finished.code }],
  }))
  const kind = plan.qualification === "SCORED" ? "scored" : plan.qualification === "DIAGNOSTIC" ? "diagnostic" : "setup"
  runs.push({ file: relative(dirname(manifestFile), file), arm: plan.arm, kind, pair: plan.pair ?? null,
    qualification: plan.qualification, report })
}
const minimumSamples = Number(option("minimum-samples") ?? 3)
await writeFile(manifestFile, JSON.stringify({ minimumSamples, runs: runs.map(({ report, ...run }) => run) }, null, 2) + "\n")
const comparison = compareReports(runs, minimumSamples)
await writeFile(output, JSON.stringify(comparison, null, 2) + "\n")
console.log(JSON.stringify({ output, manifest: manifestFile, status: comparison.status, qualityPassed: comparison.qualityPassed,
  cpuTargetMet: comparison.cpuTargetMet, offeredRuns: runs.length,
  failedChecks: comparison.assertions.filter(check => !check.pass).map(check => check.name) }))
if (!comparison.qualityPassed || (option("require-target") === "1" && !comparison.cpuTargetMet)) process.exitCode = 1
