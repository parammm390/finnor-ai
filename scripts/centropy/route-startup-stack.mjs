/** One process tree owns every loopback service and browser measurement.
 * Jobs are file based because isolated executors may not share a network namespace.
 * Nothing in an earlier fixture directory is overwritten or removed.
 */
import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const candidate = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const baseline = resolve(argument("baseline") ?? "")
const backendRepo = resolve(argument("backend") ?? "")
const apiReadyFile = resolve(argument("api-ready") ?? "")
const state = resolve(argument("state") ?? "")
const authBinary = argument("auth-binary")
const chrome = argument("chrome")
const reuseSigner = argument("reuse-signer")
assert(argument("state") && argument("baseline") && argument("backend") && argument("api-ready") && authBinary && chrome,
  "Supply baseline, pinned backend, API-ready receipt, fresh state, pinned Auth and Chrome paths")
const backendCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: backendRepo, encoding: "utf8" }).trim()
assert.equal(backendCommit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: baseline, encoding: "utf8" }).trim(), "Backend must be the exact pinned baseline commit")
assert(!existsSync(state), "Use a new state directory; no deletion or replacement is performed")
await mkdir(state, { mode: 0o700 })
const children = []
let stopping = false
const write = (file, value) => writeFileSync(join(state, file), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 })
function child(label, repo, args, env = process.env) {
  const log = createWriteStream(join(state, `${label}.private.log`), { flags: "wx", mode: 0o600 })
  const proc = spawn(process.execPath, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] })
  proc.stdout.pipe(log); proc.stderr.pipe(log)
  proc.done = new Promise((done, fail) => { proc.once("error", fail); proc.once("exit", done) })
  children.push(proc)
  return proc
}
async function waitUntil(check, proc, timeout = 180_000) {
  const limit = Date.now() + timeout
  while (!stopping) {
    if (await check()) return
    assert(proc.exitCode === null, "Owned service exited; inspect its private log")
    assert(Date.now() < limit, "Owned service readiness deadline")
    await delay(200)
  }
  throw Error("Stack stopping")
}
async function finish(proc) {
  if (proc?.exitCode === null) { proc.kill("SIGTERM"); await Promise.race([proc.done, delay(3000)]) }
}
process.once("SIGINT", () => { stopping = true })
process.once("SIGTERM", () => { stopping = true })
let frontend
try {
  const authState = join(state, "auth")
  // The maintained fixture launcher adds private signer recovery; production
  // API, migrations and canonical data owners remain the pinned backend tree.
  const auth = child("auth", candidate, ["scripts/project-z/start-isolated-auth.mjs", `--state=${authState}`, `--auth-binary=${authBinary}`,
    ...(reuseSigner ? [`--reuse-signer=${reuseSigner}`] : [])])
  await waitUntil(() => {
    try { return JSON.parse(readFileSync(join(authState, "state.json"), "utf8")).status === "READY_REAL_LOCAL_AUTH_AND_DATABASE" } catch { return false }
  }, auth)
  const privateEnvFile = join(authState, "environment.private.json")
  const env = JSON.parse(readFileSync(privateEnvFile, "utf8"))
  write("auth.ready.json", { privateEnvFile, authBypass: false, mode: "REAL_LOCAL_SUPABASE_AUTH" })
  console.log(JSON.stringify({ status: "AUTH_READY_FOR_BUILD", privateEnvFile }))
  const backend = join(backendRepo, "finnor-os")
  for (const [label, source] of [["migrate", "packages/db/migrate.ts"], ["seed", "packages/db/seed.ts"], ["atlas", "scripts/seed-phase9-e2e.ts"]]) {
    const step = child(label, backend, ["--import", "tsx", source], { ...env, NODE_ENV: "test", LOG_LEVEL: "silent" })
    assert.equal(await step.done, 0, `${label} failed; inspect its private log`)
    console.log(JSON.stringify({ status: "FIXTURE_STEP_COMPLETE", label }))
  }
  const app = new URL(env.DATABASE_URL)
  app.username = "finnor_app"; app.password = "finnor_app"
  const fixtureFile = join(state, "fixture.private.json")
  const runtime = { ...env, DATABASE_URL: app.toString(), NODE_ENV: "production", LOG_LEVEL: "silent",
    TSX_TSCONFIG_PATH: join(backend, "tsconfig.json"), CENTROPY_ROUTE_FIXTURE: fixtureFile,
    CENTROPY_ROUTE_BACKEND_ROOT: backend, CENTROPY_ROUTE_BACKEND_COMMIT: backendCommit,
    CENTROPY_ROUTE_API_MODE: "next_production",
    CENTROPY_ROUTE_API_LOG: join(state, "api-requests.ndjson"),
    FINNOR_Z1_INSTALLED_DEVELOPMENT: "1", FINNOR_ENVIRONMENT: "ordinary_disposable", FINNOR_Z1_PROFILE: "ordinary_disposable" }
  const seed = child("inspection", backend, ["--import", "tsx", join(candidate, "scripts/centropy/route-startup-seed.mts"), privateEnvFile, fixtureFile], runtime)
  assert.equal(await seed.done, 0, "Inspection fixture failed")
  console.log(JSON.stringify({ status: "FIXTURE_READY_WAITING_FOR_PRODUCTION_API", backendCommit, apiReadyFile }))
  await waitUntil(() => existsSync(apiReadyFile), auth, 30 * 60_000)
  const apiReady = JSON.parse(readFileSync(apiReadyFile, "utf8"))
  assert.equal(apiReady.status, "READY_PRODUCTION_API")
  assert.equal(apiReady.commit, backendCommit)
  const apiDirectory = join(backend, "apps/api")
  assert.equal(readFileSync(join(apiDirectory, ".next/BUILD_ID"), "utf8").trim(), apiReady.buildId)
  assert.match(apiReady.artifactSha256, /^[a-f0-9]{64}$/)
  const api = child("api-production", apiDirectory,
    [join(backend, "node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", "3102"],
    { ...runtime, FINNOR_COMMIT_SHA: backendCommit, FINNOR_BUILD_ID: apiReady.buildId,
      FINNOR_DEPLOYMENT_ID: "route-startup-disposable-local", FINNOR_RELEASE_SOURCE: "centropy-route-startup-local-fixture" })
  await waitUntil(async () => { try { return (await fetch("http://127.0.0.1:3102/api/me")).status === 401 } catch { return false } }, api)
  const proxyFile = join(candidate, "scripts/centropy/route-startup-api-proxy.mjs")
  const measurementProxy = child("measurement-proxy", candidate, [proxyFile], runtime)
  await waitUntil(async () => { try { return (await fetch("http://127.0.0.1:3101/__route_startup_stats")).ok } catch { return false } }, measurementProxy)
  const release = await fetch("http://127.0.0.1:3101/api/release")
  assert.equal(release.status, 200)
  const releaseBody = await release.json()
  assert.equal(releaseBody.commitSha, backendCommit)
  assert.equal(releaseBody.buildId, apiReady.buildId)
  const unsignedMe = await fetch("http://127.0.0.1:3101/api/me")
  assert.equal(unsignedMe.status, 401, "Actual production API refuses an unsigned identity read")
  const backendProvenance = { mode: "next_production", commit: backendCommit, buildId: apiReady.buildId,
    artifactSha256: apiReady.artifactSha256, proxy: "transparent_loopback",
    proxyScriptSha256: createHash("sha256").update(readFileSync(proxyFile)).digest("hex"),
    release: { status: release.status, body: releaseBody,
      headers: Object.fromEntries([...release.headers].filter(([name]) => name.startsWith("x-finnor-"))) },
    probes: { unsignedMeStatus: unsignedMe.status },
    sourceVerification: { sourcePatchSha256: apiReady.sourcePatchSha256, changedTrackedFiles: apiReady.changedTrackedFiles,
      generatedSources: apiReady.generatedSources, stampChecks: apiReady.stampChecks, sourceCustody: apiReady.sourceCustody },
    dependencyVerification: { backendLockSha256: apiReady.backendLockSha256, installedPackageVersions: apiReady.installedPackageVersions,
      omittedOptional: apiReady.omittedOptional, nodeVersion: apiReady.nodeVersion, nextVersion: apiReady.nextVersion } }
  const backendProvenanceFile = join(state, "backend-provenance.json")
  write("backend-provenance.json", backendProvenance)
  const authReceipt = JSON.parse(readFileSync(join(authState, "state.json"), "utf8"))
  write("stack.ready.json", { fixtureFile, privateEnvFile, apiPid: api.pid, measurementProxyPid: measurementProxy.pid, authPids: authReceipt.pids,
    candidate, baseline, backendRepo, chrome, serverMode: "next_production_frontend_and_api", backend: backendProvenance })
  console.log(JSON.stringify({ status: "READY_FOR_JOBS", state }))
  const seen = new Set()
  let number = 0
  while (!stopping) {
    if (existsSync(join(state, "stop.json"))) { stopping = true; break }
    for (const name of readdirSync(state).filter(name => /^job-[\w-]+\.json$/.test(name)).sort()) {
      if (seen.has(name)) continue
      seen.add(name); number++
      const job = JSON.parse(readFileSync(join(state, name), "utf8"))
      assert(["baseline", "candidate"].includes(job.arm), "Unknown measurement arm")
      const repo = job.arm === "baseline" ? baseline : candidate
      await finish(frontend)
      assert(existsSync(join(repo, ".next/BUILD_ID")), "The selected production build is absent")
      frontend = child(`frontend-${number}-${job.arm}`, repo,
        [join(repo, "node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", "3001"], runtime)
      await waitUntil(async () => { try { return (await fetch("http://127.0.0.1:3001/centropy/login")).ok } catch { return false } }, frontend)
      const output = join(state, `${name.slice(0, -5)}-evidence`)
      const measure = child(`measure-${number}-${job.arm}`, candidate,
        [join(candidate, "scripts/centropy/route-startup-measure.mjs"), `--fixture=${fixtureFile}`, `--output=${output}`,
          `--arm=${job.arm}`, `--repo=${repo}`, `--chrome=${chrome}`, `--repeat=${job.repetitions ?? 3}`,
          ...(job.only ? [`--only=${job.only}`] : [])],
        { ...runtime, CENTROPY_ROUTE_FRONTEND_PID: String(frontend.pid), CENTROPY_ROUTE_API_PID: String(api.pid),
          CENTROPY_ROUTE_PROXY_PID: String(measurementProxy.pid), CENTROPY_ROUTE_BACKEND_PROVENANCE: backendProvenanceFile,
          CENTROPY_ROUTE_AUTH_TRANSPORT_PID: String(authReceipt.pids.harness),
          CENTROPY_ROUTE_AUTH_PID: String(authReceipt.pids.auth) })
      const code = await measure.done
      write(name.replace(/\.json$/, ".done.json"), { arm: job.arm, code, output, complete: code === 0 })
      console.log(JSON.stringify({ status: "JOB_FINISHED", name, arm: job.arm, code, output }))
    }
    await delay(300)
  }
} finally {
  for (const proc of [...children].reverse()) await finish(proc)
  write("stopped.json", { stoppedAt: new Date().toISOString(), deletedFiles: 0 })
}
