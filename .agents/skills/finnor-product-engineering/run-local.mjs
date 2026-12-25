// Run the non-browser starting points in validation.md. The status here says
// which tests ran. Human/field review and the missing original rubric stay open.
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import assert from "node:assert/strict"

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
const json = path => JSON.parse(readFileSync(path, "utf8"))
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
const name = process.argv[2]
assert(process.argv.length === 3 && /^[a-z0-9-]{1,48}$/.test(name), "Supply a fresh local run name")
assert.equal(process.version, "v" + json(join(root, "infra/deployment/release-toolchain.json")).nodeVersion)
for (const [variable, protocols] of [["DATABASE_URL", ["postgres:", "postgresql:"]], ["REDIS_URL", ["redis:"]]]) {
  const url = new URL(process.env[variable])
  assert(protocols.includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.search,
    "Use dedicated loopback fixtures only")
}
const revision = git("rev-parse", "HEAD")
assert(!git("status", "--porcelain"), "Use a clean committed revision for a reproducible run")
const base = join(root, ".centropy-certification")
mkdirSync(base, { recursive: true, mode: 0o700 })
const out = join(base, name)
mkdirSync(out, { mode: 0o700 })
const groups = [
  ["frontend", "src/components/centropy", ["lib/api", "canvas/price-sensitivity", "canvas/investigation-progress"]],
  ["unit", "tests/unit", [
    "production-research", "web-research-discovery", "underwriting-golden", "underwriting-failures",
    "underwriting-return-domain", "underwriting-branch-comparison", "underwriting-property", "closing-review",
    "commercial-choices", "operating-profit-allocation", "price-leakage-attribution", "revenue-profit-target",
    "economic-notice-visibility", "instruction-routing-policy",
  ]],
  ["integration", "tests/integration", [
    "capability-discovery-http", "company-brain-tenant-isolation", "source-truth-loop", "recovery-authority",
    "recovery-queue", "decision-receipts", "scoped-research-tools", "sourcing-public-inputs",
  ]],
  ["ledger", "tests/integration", ["field-test-attribution-ledger.e2e", "economic-attribution-owner.e2e"]],
]
const runs = []
for (const [group, dir, names] of groups) {
  const cwd = group === "frontend" ? root : join(root, "finnor-os")
  const paths = names.map(file => join(dir, file + ".test.ts"))
  const report = join(out, group + ".json")
  const database = dir === "tests/integration"
  const proc = spawnSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", ...paths,
    "--reporter=default", "--reporter=json", "--outputFile.json=" + report,
  ], {
    cwd, stdio: "inherit",
    // No developer cloud credentials. The browser launcher has its own real
    // local sign-in. Only integration fixtures use the CI test identity.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: out, NEXT_TELEMETRY_DISABLED: "1",
      FINNOR_RENDER_OFFICE: "1", FINNOR_S7_CI_EVIDENCE_DIR: join(out, "s7"),
      FINNOR_SOURCING_PUBLIC_EVIDENCE_DIR: join(out, "filings"),
      ...(database ? { DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL,
        AUTH_DEV_BYPASS: "1", FINNOR_TEST_MANAGED_EXTENSIONS: "omit" } : {}) },
  })
  let results = []
  try { results = json(report).testResults } catch { /* missing reports fail the run */ }
  const assertions = results.flatMap(suite => suite.assertionResults)
  const passed = proc.status === 0 && results.length === paths.length &&
    paths.every(path => results.some(suite => suite.name === join(cwd, path) &&
      suite.status === "passed" && suite.assertionResults.length)) && assertions.every(test => test.status === "passed")
  runs.push({ group, paths, exitCode: proc.status, signal: proc.signal, passed, assertions: assertions.length })
  const unchanged = git("rev-parse", "HEAD") === revision && !git("status", "--porcelain")
  const complete = unchanged && runs.length === groups.length && runs.every(run => run.passed)
  writeFileSync(join(out, "validation.json"), JSON.stringify({ revision, unchanged, complete, runs }, null, 2) + "\n")
  if (!passed || !unchanged) process.exitCode = 1
  if (!unchanged) break
}
