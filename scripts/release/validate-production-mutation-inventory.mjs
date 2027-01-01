import { requireReleaseActionPin } from "./release-action-pin.mjs"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { verifyCiProcess, workflowJob } from "./ci-process-policy.mjs"

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const read = (path) => readFileSync(resolve(repoRoot, path), "utf8")
const inventory = JSON.parse(read("infra/deployment/production-mutation-inventory.json"))
const contract = JSON.parse(read("infra/deployment/production.contract.json"))
const fail = (message) => { throw new Error(message) }
const requireInvariant = (condition, message) => { if (!condition) fail(message) }
const processFailures = verifyCiProcess(repoRoot, { productionConcurrencyGroup: contract.release.concurrencyGroup }).failures
requireInvariant(processFailures.length === 0, processFailures.join("\n"))

requireInvariant(inventory.schema === "finnor-production-mutation-inventory.v1", "unsupported production mutation inventory schema")
requireInvariant(inventory.breakGlassRetained === false, "an unreviewed BREAK_GLASS path is retained")
requireInvariant(inventory.globalConcurrencyGroup === contract.release.concurrencyGroup, "inventory lock differs from the deployment contract")

const paths = new Map()
for (const entry of inventory.entries) {
  requireInvariant(["READ_ONLY", "PRODUCTION_MUTATOR", "ONE_TIME_MUTATOR", "BREAK_GLASS"].includes(entry.classification), `invalid classification for ${entry.id}`)
  const classifiedPaths = [...(entry.paths ?? [entry.path]), ...(entry.supportingPaths ?? [])]
  for (const path of classifiedPaths) {
    requireInvariant(!paths.has(path), `${path} is classified more than once`)
    paths.set(path, entry)
    if (entry.state === "RETIRED") requireInvariant(!existsSync(resolve(repoRoot, path)), `retired writer still exists: ${path}`)
    else requireInvariant(existsSync(resolve(repoRoot, path)), `inventory path is missing: ${path}`)
  }
}

const auditRoots = [".github/workflows", "scripts/release", "finnor-os/scripts/release", "infra/deployment", "infra/aws"]
function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? filesUnder(path) : [relative(repoRoot, path)]
  })
}
for (const path of auditRoots.flatMap((root) => filesUnder(resolve(repoRoot, root)))) {
  requireInvariant(paths.has(path), `release/governance dependency closure contains unclassified path: ${path}`)
}

const activeMutators = inventory.entries.filter((entry) => entry.classification === "PRODUCTION_MUTATOR" && entry.state === "ACTIVE")
requireInvariant(activeMutators.length === 9, "active production writer inventory changed; classify and authorize the new mechanism")
for (const entry of activeMutators.filter((candidate) => candidate.path.endsWith(".mjs") || candidate.path.endsWith(".ts"))) {
  const source = read(entry.path)
  requireInvariant(source.includes("authorizeProductionMutation"), `${entry.path} does not consume the common production mutation guard`)
  for (const operation of entry.operations) requireInvariant(source.includes(operation), `${entry.path} omits declared operation ${operation}`)
}

const workflow = read(".github/workflows/production-release.yml")
const workflowName = /^name:[ \t]*["']?([^"'\r\n]+)["']?$/m.exec(workflow)?.[1]?.trim()
requireInvariant(workflowName === contract.release.mutationAuthorization.workflowName, "production workflow name differs from its signed OIDC claim policy")
requireInvariant(workflow.includes("post-merge-certification"), "production release lacks exact post-merge certification")
requireInvariant(workflow.includes("production-mutation-guard.mjs issue"), "production release does not issue common mutation authorization")
const mutationGuard = read("scripts/release/production-mutation-guard.mjs")
requireInvariant(mutationGuard.includes("verifyGitHubOidcJwtSignature") && mutationGuard.includes("ref_protected"), "production guard lacks cryptographic protected-ref OIDC identity")
requireInvariant(mutationGuard.includes("productionMutationCapabilities = new WeakMap") && mutationGuard.includes("assertProductionMutationCapability"), "production helper authorization is forgeable or unbranded")
requireInvariant(read("scripts/release/p8-water-retirement-store.mjs").includes("assertProductionMutationCapability"), "product-authority write helpers do not consume the common authorization capability")
requireInvariant(read("finnor-os/scripts/release/workspace-v3-repair.ts").includes("assertProductionMutationCapability"), "database repair helper does not consume the common authorization capability")
requireInvariant(contract.release.mutationAuthorization.oidcAudience === "finnor-production-mutation.v1", "production mutation OIDC audience changed")
for (const operation of contract.release.mutationAuthorization.allowedOperations) {
  requireInvariant(inventory.entries.some((entry) => entry.operations?.some((candidate) => candidate === operation || candidate.endsWith(":*") && operation.startsWith(candidate.slice(0, -1)))), `contract operation is not inventoried: ${operation}`)
}

for (const file of ["deploy-production.mjs", "configure-vercel-realtime.mjs", "deploy-aws-compute-plane.mjs", "run-p8-production-water-retirement.mjs"]) {
  requireInvariant(!read(`scripts/release/${file}`).includes("process.loadEnvFile"), `${file} loads every protected secret into its process environment`)
}
requireInvariant(!workflow.includes("codex-governed-release"), "silent local production release source remains")
requireInvariant(!read("scripts/release/deploy-production.mjs").includes("codex-governed-release"), "local Vercel production deployment fallback remains")
const vercelDeploy = read("scripts/release/deploy-production.mjs")
requireInvariant(vercelDeploy.includes("function withVercelToken(sourceEnv)") && vercelDeploy.includes("VERCEL_TOKEN: vercelToken") && vercelDeploy.includes("runAuthenticatedVercel(args, { cwd, env })") && !vercelDeploy.includes("--token"), "Vercel authentication must use the private CLI credential broker, never token-valued process arguments")
requireInvariant(vercelDeploy.includes('run("vercel", ["pull", "--yes", "--environment=production"], pullDir, withVercelToken(withoutSecrets(env)))'), "Vercel pull receives unrelated release credentials or writes full secrets into the build workspace")
requireInvariant(vercelDeploy.includes('run("vercel", deployArgs, buildDir, withVercelToken(withoutSecrets(env)))'), "Vercel deploy lacks isolated environment authentication or leaks unrelated release credentials")
requireInvariant(!vercelDeploy.includes('withoutSecrets(env, ["VERCEL_TOKEN"])'), "Vercel token remains in a child-process environment outside an authenticated CLI call")
requireInvariant(!/deploy-production\.mjs|deploy-aws-compute-plane\.mjs|VERCEL_TOKEN|vercel-auth\.mjs/.test(workflow), "retired publication path in EC2 workflow")
const vercelAuth = read("scripts/release/vercel-auth.mjs")
requireInvariant(vercelAuth.includes('"--global-config", privateConfig') && vercelAuth.includes('mode: 0o600') && vercelAuth.includes('chmodSync(privateConfig, 0o700)') && vercelAuth.includes('finally {') && vercelAuth.includes('cleanup()'), "Vercel CLI credentials lack private ephemeral configuration and deterministic cleanup")
requireInvariant(vercelDeploy.includes('sanitizeVercelBuildEnvironment(join(pullDir, ".vercel", ".env.production.local")') && vercelDeploy.includes('cpSync(join(pullDir, ".vercel"), join(buildDir, ".vercel"), { recursive: true })'), "Vercel build configuration is copied before production secrets are sanitized")
requireInvariant((workflowJob(workflow, "ec2-deploy").match(/inline-session-policy:/g) ?? []).length === 2, "EC2 preflight and owner secret retrieval are not independently scoped")
const preflightSessionAt = workflow.indexOf("Assume the Virginia activation role for read-only preflight")
const preflightStepAt = workflow.indexOf("Preflight the staged Virginia release", preflightSessionAt)
const preflightSession = workflow.slice(preflightSessionAt, preflightStepAt)
requireInvariant(preflightSessionAt >= 0 && preflightStepAt > preflightSessionAt && preflightSession.includes("inline-session-policy:") && !/secretsmanager:|iam:|ec2:(?!Describe)/.test(preflightSession), "EC2 preflight requires an independent read-only session")
requireInvariant(!workflow.includes("finnor-os/apps/api/.vercel/.env.production.local") && !workflow.includes("apps/api/.vercel/.env.production.local"), "the full production database environment is stored inside a build workspace")

const workflowFiles = [...paths.entries()].filter(([path, entry]) => path.startsWith(".github/workflows/") && path !== ".github/workflows/production-release.yml" && entry.state !== "RETIRED")
for (const [path] of workflowFiles) {
  const source = read(path)
  requireInvariant(!/^\s*environment:\s*production\s*$/m.test(source), `${path} independently holds production environment authority`)
  requireInvariant(!/^\s*id-token:\s*write\s*$/m.test(source), `${path} independently holds AWS OIDC authority`)
  requireInvariant(!/(deploy-production\.mjs|deploy-aws-compute-plane\.mjs|migrate-production|configure-vercel-realtime\.mjs --apply|run-p8-production-water-retirement\.mjs)/.test(source), `${path} contains an unclassified production mutation path`)
}
for (const workflowName of ["production-release.yml", "marketing-ci.yml", "security.yml", "tenant-isolation-nightly.yml", "dealer-zero-replay.yml"]) {
  for (const line of read(`.github/workflows/${workflowName}`).split("\n").filter((candidate) => candidate.includes("${{ secrets."))) {
    requireInvariant(/^\s{10,}[A-Z0-9_]+:\s*\$\{\{ secrets\./.test(line), `${workflowName} exposes a live secret above an exact step environment`)
  }
}

const verdict = read(".github/workflows/pr-verdict.yml")
requireInvariant(/^on:\n\s+pull_request:\n\s+branches: \[main(?:,\s*"codex\/frozen-\*")?\]/m.test(verdict), "universal PR verdict must cover main and the explicit frozen-scope review stack")
requireInvariant(!/^\s+paths(?:-ignore)?:/m.test(verdict.split("jobs:")[0]), "universal PR verdict has a top-level path filter")
requireInvariant(verdict.includes("name: required-pr-verdict"), "stable required-pr-verdict check is missing")
requireInvariant(read("scripts/release/pr-verdict-policy.mjs").includes('applicability: "N/A"'), "non-applicable PR scopes do not produce structured N/A")
requireInvariant(read(".github/workflows/security.yml").includes("workflow_call:"), "security gates are not composed by the universal verdict")
requireInvariant(verdict.includes("uses: ./.github/workflows/security.yml"), "universal verdict does not run gitleaks on every PR")

for (const path of [
  "finnor-os/packages/db/migrate.ts",
  "finnor-os/packages/db/drizzle.config.ts",
  "finnor-os/packages/db/seed.ts",
  "finnor-os/packages/orchestration/src/graph/setup.ts",
  "finnor-os/scripts/configure-a5-preview-app-role.ts",
  "finnor-os/scripts/create-user.ts",
  "finnor-os/scripts/install-vertical-fixture-seam.ts",
  "finnor-os/scripts/guard-staging.ts",
  "finnor-os/scripts/seed-phase9-e2e.ts",
  "finnor-os/scripts/restore-drill-from-backup.ts",
]) requireInvariant(read(path).includes("Production") || read(path).includes("production-target-guard") || read(path).includes("assertDisposableDatabaseTarget"), `${path} lacks a canonical production-target guard`)
const retiredHttpMigration = read("finnor-os/apps/api/app/api/admin/migrate/route.ts")
requireInvariant(retiredHttpMigration.includes("status: 410") && !/(\bmigrate\(|\bseed\(|\.setup\()/.test(retiredHttpMigration), "retired HTTP migration endpoint regained write capability")

const secretLines = workflow.split("\n").filter((line) => line.includes("${{ secrets."))
requireInvariant(secretLines.length > 0, "production secret wiring unexpectedly disappeared")
requireInvariant(secretLines.every((line) => /^\s{10,}[A-Z0-9_]+:\s*\$\{\{ secrets\./.test(line)), "a production secret is not scoped to a step environment")
const releaseStepBlock = (stepName) => {
  const at = workflow.lastIndexOf(`- name: ${stepName}`)
  requireInvariant(at >= 0, `missing release step ${stepName}`)
  const next = workflow.indexOf("\n      - ", at + 1)
  return workflow.slice(at, next < 0 ? undefined : next)
}
const frontend = workflowJob(workflow, "frontend-artifact")
requireInvariant(!/secrets\.|id-token: write|environment: production/.test(frontend), "frontend build has production authority")
for (const unprivilegedStep of ["Install production migration dependencies", "Observe production and verify the delivery receipt"]) {
  const block = releaseStepBlock(unprivilegedStep)
  requireInvariant(block.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN: ""') && block.includes('ACTIONS_ID_TOKEN_REQUEST_URL: ""'), `${unprivilegedStep} can mint a production OIDC identity`)
}
const toolchain = JSON.parse(read("infra/deployment/release-toolchain.json"))
for (const name of ["actions/checkout", "actions/setup-node"]) {
  requireReleaseActionPin(workflow, name, toolchain)
  const action = name + "@" + toolchain.actions.find(pin => pin.uses === name).sha
  const at = workflow.lastIndexOf(`- uses: ${action}`)
  requireInvariant(at >= 0, `missing pinned release action ${action}`)
  const next = workflow.indexOf("\n      - ", at + 1)
  const block = workflow.slice(at, next < 0 ? undefined : next)
  requireInvariant(block.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN: ""') && block.includes('ACTIONS_ID_TOKEN_REQUEST_URL: ""'), `${action} can mint a production OIDC identity`)
}

console.log(JSON.stringify({
  ok: true,
  schema: inventory.schema,
  classifiedMechanisms: inventory.entries.length,
  activeProductionMutators: activeMutators.map((entry) => entry.id),
  retiredOneTimeMutators: inventory.entries.filter((entry) => entry.classification === "ONE_TIME_MUTATOR").map((entry) => entry.id),
  breakGlassRetained: inventory.breakGlassRetained,
  globalConcurrencyGroup: inventory.globalConcurrencyGroup,
}, null, 2))
