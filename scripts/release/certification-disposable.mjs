#!/usr/bin/env node
// Exercise built public release routes and the original queue/handler on a new
// loopback-only database. This is a local deployment receipt, not release authority.
import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, lstatSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, values) => {
  if (i % 2 === 0) { assert.ok(value.startsWith("--") && values[i + 1], "Use --repository, --sha, --frontend and --output"); pairs.push([value.slice(2), values[i + 1]]) }
  return pairs
}, []))
const repository = resolve(args.repository ?? ".")
const frontend = resolve(args.frontend ?? "")
const output = resolve(args.output ?? "")
assert.match(args.sha ?? "", /^[a-f0-9]{40}$/)
assert.ok(args.frontend && args.output)
const sha = args.sha
const git = (...values) => execFileSync("git", ["-C", repository, ...values], { encoding: "utf8" }).trim()
assert.equal(git("rev-parse", "HEAD"), sha)
assert.equal(git("status", "--porcelain", "--untracked-files=no"), "", "Deploy only a clean tracked source tree")
const backend = join(repository, "finnor-os")
const expectedBuildId = "finnor-" + sha.slice(0, 12)
assert.equal(readFileSync(join(frontend, ".next/BUILD_ID"), "utf8").trim(), expectedBuildId)
assert.equal(readFileSync(join(backend, "apps/api/.next/BUILD_ID"), "utf8").trim(), expectedBuildId)
for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "VERCEL_TOKEN", "FINNOR_PROTECTED_DATABASE_ENV", "AUTH_DEV_BYPASS"])
  assert.ok(!process.env[key], "Disposable deployment must not receive " + key)
for (const name of [".env", ".env.local", ".env.production", ".env.production.local"])
  for (const directory of [repository, backend, join(backend, "apps/api")])
    assert.ok(!existsSync(join(directory, name)), "Disposable deployment must not load environment files")

const require = createRequire(join(backend, "package.json"))
const { default: EmbeddedPostgres } = require("embedded-postgres")
const pg = require("pg")
const loader = pathToFileURL(require.resolve("tsx")).href
mkdirSync(output, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), "finnor-certification-origin-"))
const receipt = { schema: "finnor.disposable-release-readback.v1", sha, tree: git("rev-parse", "HEAD^{tree}"),
  status: "FAIL", startedAt: new Date().toISOString(), environment: "ordinary_disposable",
  builtFrontend: true, builtApi: true, originalWorkerQueueAndHandler: false,
  providerDeploymentProof: false, certifiedRelease: false, externalAuthUsed: false, externalProviderCallsRequested: false,
  frontendArtifactUnchanged: false, apiArtifactUnchanged: false,
  probes: [], cleanup: { childrenStopped: false, postgresStopped: false } }
const persist = () => writeFileSync(join(output, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 })
persist()
// A pending startup/cleanup promise must never become a successful early exit
// through embedded-postgres's beforeExit hook.
process.prependOnceListener("beforeExit", () => process.exit(receipt.status === "PASS" && receipt.finishedAt &&
  receipt.cleanup.childrenStopped && receipt.cleanup.postgresStopped && receipt.cleanup.scratchRemoved &&
  receipt.frontendRuntimeCopyVerified && receipt.frontendArtifactUnchanged && receipt.apiArtifactUnchanged &&
  receipt.artifactIdentityCheckedAfterStop ? 0 : 1))
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
function treeDigest(root) {
  const entries = []
  const walk = (directory, prefix = "") => {
    for (const name of readdirSync(directory).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name
      const path = join(directory, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) walk(path, relative)
      else if (stat.isFile()) entries.push({ path: relative, mode: stat.mode & 0o777, sha256: hash(readFileSync(path)) })
      else if (stat.isSymbolicLink()) {
        const resolved = realpathSync(path)
        assert.ok(resolved.startsWith(realpathSync(root) + "/"), "Standalone symlink escaped its artifact")
        const target = readlinkSync(path)
        assert.equal(isAbsolute(target), false, "Standalone symlink is not relocatable")
        entries.push({ path: relative, mode: stat.mode & 0o777, link: target })
      }
      else throw Error("Built package contains unsupported filesystem entry: " + relative)
    }
  }
  walk(root)
  return { sha256: hash(JSON.stringify(entries)), files: entries.length }
}
async function unusedPort() {
  const server = createServer()
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done) })
  const port = server.address().port
  await new Promise(done => server.close(done))
  return port
}
const children = []
function child(label, command, values, cwd, env) {
  const log = createWriteStream(join(output, `${label}.log`), { mode: 0o600 })
  const process = spawn(command, values, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  process.stdout.pipe(log); process.stderr.pipe(log)
  process.completed = new Promise((done, reject) => { process.once("error", reject); process.once("close", (code, signal) => done({ code, signal })) })
  children.push(process)
  return process
}
async function readback(origin, service, process) {
  const deadline = Date.now() + 90_000
  let problem = "Not started"
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw Error(service + " stopped before readback")
    try {
      const response = await fetch(origin + "/api/release", { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(1000) })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.service, service)
      assert.equal(body.commitSha, sha)
      assert.equal(body.buildId, expectedBuildId)
      assert.equal(body.environment, "ordinary_disposable")
      assert.equal(body.traceable, true)
      assert.equal(response.headers.get("x-finnor-commit-sha"), sha)
      assert.match(response.headers.get("cache-control"), /no-store/)
      receipt.probes.push({ service, path: "/api/release", status: response.status, body })
      return
    } catch (error) { problem = error.message; await delay(250) }
  }
  throw Error(service + " did not read back the expected SHA: " + problem)
}

const workerProgram = String.raw`
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
const root=process.env.FINNOR_DISPOSABLE_REPOSITORY;
const own=(path)=>pathToFileURL(join(root,'finnor-os',path)).href;
const { createWorker }=await import(own('apps/worker/src/index.ts'));
const { getPool, COMPUTE_CUTOVER_EPOCH }=await import(own('packages/db/index.ts'));
const { getRuntimeReleaseMetadata }=await import(own('packages/tools/src/release.ts'));
const require=createRequire(join(root,'finnor-os/package.json'));
const { Client }=require('pg');
const oracle=new Client({connectionString:process.env.FINNOR_DISPOSABLE_ADMIN_URL});
await oracle.connect();
try {
  await oracle.query("UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$2,activated_at=clock_timestamp() WHERE singleton=true",[COMPUTE_CUTOVER_EPOCH,process.env.FINNOR_COMMIT_SHA]);
  const queue=createWorker();
  assert.ok(queue.registeredTypes().includes('release_probe'));
  const key='certification:'+process.env.FINNOR_DISPOSABLE_NONCE;
  await queue.enqueue('release_probe',{commitSha:process.env.FINNOR_COMMIT_SHA},key);
  assert.equal(await queue.tick(),true);
  const rows=(await oracle.query("SELECT j.id,j.status,j.payload,j.attempts,j.claim_fence,j.workload_class,a.outcome,a.worker_id,a.protocol_version FROM finnor_os.jobs j JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id WHERE j.idempotency_key=$1",[key])).rows;
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,'completed');
  assert.equal(rows[0].outcome,'completed');
  assert.equal(rows[0].payload.commitSha,process.env.FINNOR_COMMIT_SHA);
  assert.equal(rows[0].workload_class,'REALTIME');
  assert.equal(rows[0].attempts,1);
  const release=getRuntimeReleaseMetadata('finnor-worker');
  assert.equal(release.commitSha,process.env.FINNOR_COMMIT_SHA);
  assert.equal(release.traceable,true);
  // The wrong revision must be refused by the same production handler.
  const wrong='0'.repeat(40), negative=key+':wrong-sha';
  await queue.enqueue('release_probe',{commitSha:wrong},negative);
  assert.equal(await queue.tick(),true);
  const failed=(await oracle.query("SELECT status,last_error,attempts FROM finnor_os.jobs WHERE idempotency_key=$1",[negative])).rows[0];
  assert.notEqual(failed.status,'completed');
  assert.match(failed.last_error,/release probe expected/);
  writeFileSync(process.env.FINNOR_DISPOSABLE_WORKER_RECEIPT,JSON.stringify({nonce:process.env.FINNOR_DISPOSABLE_NONCE,release,job:rows[0],wrongShaRefused:true,negative:{status:failed.status,attempts:failed.attempts}})+'\n');
} finally { await getPool().end(); await oracle.end(); }
`

let database
let admin
let failed = false
let probesSucceeded = false
try {
  receipt.frontendContent = treeDigest(frontend)
  receipt.apiContent = treeDigest(join(backend, "apps/api/.next"))
  receipt.lockDigests = { frontend: hash(readFileSync(join(repository, "package-lock.json"))), backend: hash(readFileSync(join(backend, "package-lock.json"))) }
  receipt.apiBuildId = readFileSync(join(backend, "apps/api/.next/BUILD_ID"), "utf8").trim()
  // Next may write route caches while serving. Keep those writes in an owned
  // runtime copy, preserving the actual packaged input and its content identity.
  const runtimeFrontend = join(scratch, "frontend")
  cpSync(frontend, runtimeFrontend, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  assert.deepEqual(treeDigest(runtimeFrontend), receipt.frontendContent, "Staged frontend differs from its artifact")
  receipt.frontendRuntimeCopyVerified = true
  receipt.stage = "DATABASE_INITIALIZATION"; persist()
  const ports = { database: await unusedPort(), website: await unusedPort(), api: await unusedPort() }
  const password = randomBytes(20).toString("hex")
  database = new EmbeddedPostgres({ databaseDir: join(scratch, "postgres"), user: "certification_admin", password,
    port: ports.database, persistent: false,
    postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "track_commit_timestamp=on"],
    onLog() {}, onError() {} })
  await database.initialise()
  receipt.stage = "DATABASE_START"; persist()
  await database.start(); await database.createDatabase("certification")
  const adminUrl = `postgres://certification_admin:${password}@127.0.0.1:${ports.database}/certification`
  const env = { ...process.env, NODE_ENV: "test", NEXT_TELEMETRY_DISABLED: "1", FINNOR_COMMIT_SHA: sha,
    FINNOR_BUILD_ID: expectedBuildId, FINNOR_VERSION: "0.1.0+" + sha.slice(0, 12),
    FINNOR_ENVIRONMENT: "ordinary_disposable", FINNOR_RELEASE_SOURCE: "disposable-certification",
    FINNOR_DEPLOYMENT_ID: "disposable-" + randomUUID(), FINNOR_OS_API_URL: `http://127.0.0.1:${ports.api}`,
    SECRETS_PROVIDER: "env", ALLOW_PLAINTEXT_ENV_SECRETS: "1", FINNOR_DB_POOL_MAX: "2" }
  const migration = child("migrations", process.execPath, ["--import", loader, "packages/db/migrate.ts"], backend,
    { ...env, DATABASE_URL: adminUrl, FINNOR_TEST_MANAGED_EXTENSIONS: "omit" })
  receipt.stage = "MIGRATIONS"; persist()
  assert.equal((await migration.completed).code, 0, "Disposable migrations failed; see migrations.log")
  admin = new pg.Client({ connectionString: adminUrl }); await admin.connect()
  // Roles and the epoch fixture are confined to this newly created database.
  await admin.query(`CREATE ROLE certification_worker LOGIN PASSWORD '${password}' IN ROLE finnor_worker`)
  await admin.query("ALTER ROLE certification_worker SET search_path = finnor_os, public")
  await admin.query("ALTER ROLE certification_worker SET statement_timeout = '10s'")
  const workerUrl = `postgres://certification_worker:${password}@127.0.0.1:${ports.database}/certification`
  const website = child("website", process.execPath, [join(runtimeFrontend, "server.js")], runtimeFrontend,
    { ...env, NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: String(ports.website) })
  const api = child("api", process.execPath, [join(backend, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(ports.api)],
    join(backend, "apps/api"), { ...env, NODE_ENV: "production", DATABASE_URL: workerUrl })
  receipt.stage = "PUBLIC_READBACK"; persist()
  await readback(`http://127.0.0.1:${ports.website}`, "finnor-frontend", website)
  await readback(`http://127.0.0.1:${ports.api}`, "finnor-api", api)
  const page = await fetch(`http://127.0.0.1:${ports.website}/centropy`, { redirect: "error", signal: AbortSignal.timeout(20_000) })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /Centropy/)
  receipt.probes.push({ service: "finnor-frontend-page", path: "/centropy", status: page.status, sha256: hash(html), bytes: Buffer.byteLength(html) })
  const workerReceipt = join(output, "worker.json")
  receipt.stage = "WORKER_READBACK"; persist()
  const workerNonce = randomUUID()
  const worker = child("worker", process.execPath, ["--import", loader, "--input-type=module", "-e", workerProgram], backend,
    { ...env, DATABASE_URL: workerUrl, FINNOR_WORKLOAD_CLASS: "REALTIME", FINNOR_WORKER_INSTANCE_ID: "disposable-certification-worker",
      FINNOR_DISPOSABLE_REPOSITORY: repository, FINNOR_DISPOSABLE_ADMIN_URL: adminUrl,
      FINNOR_DISPOSABLE_NONCE: workerNonce, FINNOR_DISPOSABLE_WORKER_RECEIPT: workerReceipt })
  const outcome = await Promise.race([worker.completed, delay(60_000).then(() => { throw Error("Worker probe deadline exceeded") })])
  assert.equal(outcome.code, 0, "Real worker queue probe failed; see worker.log")
  const workerObservation = JSON.parse(readFileSync(workerReceipt, "utf8"))
  assert.equal(workerObservation.nonce, workerNonce, "Worker evidence must come from this invocation")
  assert.equal(workerObservation.release.commitSha, sha)
  receipt.probes.push({ service: "finnor-worker", ...workerObservation })
  receipt.originalWorkerQueueAndHandler = true
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "", "Deployment changed tracked source")
  probesSucceeded = true
  receipt.stage = "CLEANUP"
} catch (error) {
  failed = true
  receipt.failure = error?.message ?? String(error ?? "PostgreSQL startup rejected without an error")
  console.error(receipt.failure)
} finally {
  for (const process of children) if (process.exitCode === null) process.kill("SIGTERM")
  for (const process of children) {
    await Promise.race([process.completed.catch(() => {}), delay(5000)])
    if (process.exitCode === null) { process.kill("SIGKILL"); await process.completed.catch(() => {}) }
  }
  receipt.cleanup.childrenStopped = children.every(process => process.exitCode !== null || process.signalCode !== null)
  await admin?.end().catch(() => {})
  try {
    // A startup failure may already have emitted exit. The package's stop()
    // otherwise waits forever for that past event.
    if (database?.process && database.process.exitCode === null && database.process.signalCode === null) await database.stop()
    if (database) database.process = undefined
    receipt.cleanup.postgresStopped = true
    rmSync(scratch, { recursive: true, force: false })
    receipt.cleanup.scratchRemoved = true
  }
  catch (error) { failed = true; receipt.cleanup.error = error?.message ?? String(error) }
  // Observe artifact identity only after every serving child has stopped, so a
  // deferred runtime write cannot land after the immutability assertion.
  if (receipt.frontendContent && receipt.apiContent) {
    try {
      assert.deepEqual(treeDigest(frontend), receipt.frontendContent, "Serving changed the frontend artifact")
      receipt.frontendArtifactUnchanged = true
      assert.deepEqual(treeDigest(join(backend, "apps/api/.next")), receipt.apiContent, "Serving changed the API artifact")
      receipt.apiArtifactUnchanged = true
      receipt.artifactIdentityCheckedAfterStop = true
    } catch (error) { failed = true; receipt.artifactIdentityFailure = error?.message ?? String(error) }
  }
  receipt.status = probesSucceeded && !failed && receipt.cleanup.childrenStopped && receipt.cleanup.postgresStopped &&
    receipt.cleanup.scratchRemoved && receipt.frontendRuntimeCopyVerified && receipt.frontendArtifactUnchanged &&
    receipt.apiArtifactUnchanged && receipt.artifactIdentityCheckedAfterStop ? "PASS" : "FAIL"
  if (receipt.status === "PASS") receipt.stage = "COMPLETED"
  receipt.finishedAt = new Date().toISOString()
  persist()
  console.log(JSON.stringify({ status: receipt.status, sha, services: receipt.probes.map(probe => probe.service), certifiedRelease: false }))
  // embedded-postgres installs an exit hook; preserve this driver's verdict.
  process.exit(receipt.status === "PASS" ? 0 : 1)
}
