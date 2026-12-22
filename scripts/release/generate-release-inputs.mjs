import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { availableParallelism } from "node:os"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../..", import.meta.url))
const backend = join(root, "finnor-os")
const check = process.argv.includes("--check")
assert(process.argv.slice(2).every(argument => argument === "--check"), "Unknown release input option")
const toolchain = JSON.parse(readFileSync(join(root, "infra/deployment/release-toolchain.json"), "utf8"))
assert.equal(process.version, `v${toolchain.nodeVersion}`, "Use the pinned release Node version")
const startedAt = new Date().toISOString()
const steps = []
const command = (id, path, cwd = root, generateArguments = [], loader = false) => ({
  id, cwd, args: [...(loader ? ["--import=tsx"] : []), path, ...(check ? ["--check"] : generateArguments)],
})
const plan = [
  command("workspace", "scripts/generate-workspace-contract.mjs"),
  command("migrations", "scripts/bundle-migrations.ts", backend),
  command("authorization", "scripts/generate-authz-matrix.ts", backend, [], true),
  command("openapi", "scripts/generate-openapi.ts", backend, [], true),
  command("action-manifest", "scripts/release/verify-action-manifest.ts", backend, ["--write"], true),
  command("frontend-clients", "scripts/centropy/generate-openapi-client.mjs"),
  command("capabilities", "scripts/centropy/generate-capability-manifest.mjs"),
  command("owner-inputs", "scripts/centropy-owner-inputs.mts", backend, [], true),
  command("human-forms", "scripts/centropy/generate-human-forms.mjs"),
]
const api = join(backend, "apps/api")
const stages = JSON.parse(readFileSync(join(api, "package.json"), "utf8")).scripts.build.split(/\s*&&\s*/)
assert.equal(stages.pop(), "next build", "Review changed API build stages")
for (const [index, stage] of stages.entries()) {
  assert.match(stage, /^tsx [^\s]+$/, "Review changed API source stamping command")
  plan.push(command(`api-stamp-${index}`, stage.slice(4), api, [], true))
}
plan.push(command("frontend-coverage", "scripts/centropy/audit-capability-coverage.mjs"))
plan.push(command("uniform-algorithm-source", "scripts/postx/y5/generate-source.mts", backend, [], true))
plan.push(command("planner-replay", "scripts/release/generate-planner-replay-manifest.mts", backend, [], true))
plan.push({ id: "product-boundary", cwd: backend,
  args: ["--import=tsx", "scripts/release/verify-pe-domain-boundary.ts"] })
plan.push({ id: "release-provenance", cwd: root, args: ["scripts/release/validate-deployment-truth.mjs"] })

if (!check) {
  const head = readdirSync(join(backend, "packages/db/migrations")).filter(name => name.endsWith(".sql")).sort().at(-1)
  assert(head, "Complete migration population required")
  const contractPath = join(root, "infra/deployment/production.contract.json")
  const contract = JSON.parse(readFileSync(contractPath, "utf8"))
  assert.equal(typeof contract.release.requiredMigrationHead, "string")
  contract.release.requiredMigrationHead = head
  writeFileSync(contractPath, JSON.stringify(contract, null, 2) + "\n")
  const canaryPath = join(backend, "apps/supplier-canary/api/index.mjs")
  const canary = readFileSync(canaryPath, "utf8")
  const pattern = /^const CURRENT_MIGRATION_HEAD = "[^"\n]+";$/gm
  assert.equal([...canary.matchAll(pattern)].length, 1, "Exact isolated supplier head required")
  writeFileSync(canaryPath, canary.replace(pattern, `const CURRENT_MIGRATION_HEAD = ${JSON.stringify(head)};`))
}
function execute(step) {
  const began = performance.now()
  return new Promise(resolve => {
    execFile(process.execPath, step.args, {
      cwd: step.cwd, encoding: "utf8", timeout: 120000, killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=2048" },
    }, (error, stdout, stderr) => {
      resolve({
        observed: { id: step.id, command: [process.execPath, ...step.args], cwd: step.cwd,
          exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0,
          signal: error?.signal ?? null, durationMs: performance.now() - began, error: error?.message ?? null },
        stdout, stderr,
      })
    })
  })
}

function retain({ observed, stdout, stderr }) {
  steps.push(observed)
  process.stdout.write(JSON.stringify(observed) + "\n")
  if (observed.exitCode !== 0) process.stderr.write(stdout + stderr)
  return observed.exitCode === 0
}

if (check) {
  // Check mode reads the same tracked inputs for every command. Start the
  // longest reader immediately. Use the second slot to detect cheap structural
  // failures first. Retain every result in the original receipt order.
  const firstChecks = ["frontend-coverage", "migrations", "workspace", "release-provenance", "openapi", "uniform-algorithm-source", "capabilities", "planner-replay"]
  const jobs = [...firstChecks.map(id => plan.find(step => step.id === id)).filter(Boolean),
    ...plan.filter(step => !firstChecks.includes(step.id))]
  const results = new Map()
  let next = 0
  await Promise.all(Array.from({ length: Math.min(2, availableParallelism()) }, async () => {
    for (;;) {
      const step = jobs[next++]
      if (!step) break
      const result = await execute(step)
      results.set(step.id, result)
      if (result.observed.exitCode !== 0) {
        // Stream the reproducible command now, even when a longer peer is still
        // working. Only the complete ordered receipt below can certify success.
        process.stderr.write(JSON.stringify({ failedCheck: step.id, args: step.args,
          cwd: step.cwd === backend ? "finnor-os" : step.cwd === api ? "finnor-os/apps/api" : ".",
          elapsedMs: result.observed.durationMs, signal: result.observed.signal }) + "\n")
      }
    }
  }))
  for (const step of plan) retain(results.get(step.id))
} else {
  for (const step of plan) {
    if (!retain(await execute(step))) break
  }
}
const passed = steps.length === plan.length && steps.every(step => step.exitCode === 0)
process.stdout.write(JSON.stringify({ schema: "finnor.release-input-chain.v1", status: passed ? "PASS" : "FAIL",
  mode: check ? "READ_ONLY_CHECK" : "GENERATE", startedAt, finishedAt: new Date().toISOString(),
  steps: steps.length, requiredSteps: plan.length, failed: steps.filter(step => step.exitCode !== 0).map(step => step.id),
  qualification: "SOURCE_CONSISTENCY_ONLY_NO_RUNTIME_DEPLOYMENT_OR_ADMISSION" }) + "\n")
process.exitCode = passed ? 0 : 1
