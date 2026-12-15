// Build the standalone web bundle and the exact API build stage used on EC2.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { readGit } from "./worktree-state.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const evidence = process.env.FINNOR_ARTIFACT_EVIDENCE_DIR
assert.ok(evidence && resolve(evidence) === evidence, "An absolute evidence directory is required")
mkdirSync(evidence, { recursive: true })
for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "VERCEL_TOKEN", "FINNOR_PROTECTED_DATABASE_ENV", "AUTH_DEV_BYPASS"]) {
  assert.ok(!process.env[key], `Artifact E2E must not receive ${key}`)
}
const git = (...args) => {
  return readGit(args, root).trim()
}
const sha = git("rev-parse", "HEAD")
const metadata = {
  FINNOR_COMMIT_SHA: sha, FINNOR_BUILD_ID: `finnor-${sha.slice(0, 12)}`,
  FINNOR_VERSION: `0.1.0+${sha.slice(0, 12)}`, FINNOR_ENVIRONMENT: "production",
  FINNOR_RELEASE_SOURCE: "github-actions", NEXT_TELEMETRY_DISABLED: "1",
}
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const receipt = {
  schema: "finnor.production-artifact-e2e.v1", commitSha: sha,
  node: process.version, platform: process.platform, status: "FAIL",
  startedAt: new Date().toISOString(), sourceDiffSha256: hash(git("diff", "HEAD")),
  commands: [], probes: [], providerDeploymentProof: false,
  rerun: "FINNOR_ARTIFACT_EVIDENCE_DIR=/absolute/new/evidence node scripts/release/production-artifact.e2e.mjs",
}
const persist = () => writeFileSync(join(evidence, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
function emittedApiCustody(image) {
  run("docker", ["run", "--rm", "--network=none", "--workdir=/app", image, "node", "--input-type=module", "-e", `
    if (process.version !== 'v22.22.3' || process.arch !== 'arm64') throw Error('Wrong EC2 runtime');
    import { createRequire } from 'node:module';
    import { pathToFileURL } from 'node:url';
    import { resolve } from 'node:path';
    const require = createRequire(pathToFileURL(resolve('finnor-os/packages/source-custody/index.cjs')));
    const custody = require('./index.cjs');
    const evidence = await import(custody.sourceURL('finnor-os/packages/private-equity/src/evidence-execution/store.ts'));
    const challenge = await import(custody.sourceURL('finnor-os/packages/private-equity/src/counterexample-search/service.ts'));
    const adapters = await import(custody.sourceURL('finnor-os/packages/private-equity/src/branch-fabric/producer-adapters.ts'));
    const p4 = await evidence.codeIdentity(), m4 = await challenge.codeIdentity();
    const ports = await adapters.initializeAuthenticProducerPorts();
    if (ports.length !== 2 || p4.files.length < 700 || m4.files.length < 700) throw Error('INCOMPLETE_NATIVE_SOURCE_CUSTODY');
    const application = await import(custody.sourceURL('finnor-os/packages/private-equity/src/enterprise-applications/source-cut.ts'));
    const learning = await import(custody.sourceURL('finnor-os/packages/private-equity/src/policy-learning/source-cut.ts'));
    const identification = await import(custody.sourceURL('finnor-os/packages/private-equity/src/system-identification/source-cut.ts'));
    const x3 = await application.currentApplicationEnvironment();
    const x5 = await learning.currentLearningEnvironment();
    const x4 = await identification.currentIdentificationEnvironment();
    console.log(JSON.stringify({p4Sources:p4.files.length,m4Sources:m4.files.length,x3Sources:x3.files.length,x5Sources:x5.files.length,x4Sources:x4.files.length,producerOwners:ports.map(p=>p.owner),onlyImageInputs:true}));
  `], root, "api-emitted-native-custody")
  receipt.probes.push({ emittedNativeImage: image, originalCheckoutDependencies: false })
}
function run(command, args, cwd, name, component) {
  console.log(`Artifact E2E: ${name}`)
  const result = spawnSync(command, args, { cwd, env: { ...process.env, ...metadata }, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 600_000 })
  const log = (result.stdout || "") + (result.stderr || "")
  writeFileSync(join(evidence, `${name}.log`), log)
  receipt.commands.push({ command, args, cwd: cwd.startsWith(root) ? cwd.slice(root.length) || "." : cwd, exitCode: result.status, logSha256: hash(log) })
  persist()
  assert.equal(result.status, 0, `${name} failed, see ${join(evidence, `${name}.log`)}\n${log.slice(-5000)}`)
}
function buildArtifacts(dir) {
  const initialDiff = git("diff", "HEAD")
  assert.equal(process.version, "v22.22.3")
  assert.equal(process.arch, "arm64")
  const frontend = join(dir, "web")
  run("npm", ["ci", "--no-audit", "--no-fund"], root, "frontend-install")
  run("npm", ["ci", "--prefix", "finnor-os", "--no-audit", "--no-fund"], root, "workspace-install")
  run("bash", ["scripts/release/build-standalone-frontend.sh", frontend], root, "frontend-standalone")
  assert.equal(readFileSync(join(frontend, ".next/BUILD_ID"), "utf8").trim(), metadata.FINNOR_BUILD_ID)
  for (const path of ["server.js", ".next/static", "public"]) assert.ok(existsSync(join(frontend, path)), path)
  receipt.probes.push({ component: "frontend", serverSha256: hash(readFileSync(join(frontend, "server.js"))) })
  run(process.execPath, ["--test", "scripts/release/ec2-suppliers.test.mjs"], root, "supplier-app-auth")
  for (const role of ["app", "auth"]) receipt.probes.push({ component: "supplier-" + role, authenticated: true })
  const id = join(dir, "image-id")
  run("docker", ["build", "--platform=linux/arm64", "--file", "finnor-os/Dockerfile.worker", "--target", "dependencies",
    "--build-arg", "FINNOR_BUILD_ID=" + metadata.FINNOR_BUILD_ID, "--iidfile", id, "."], root, "api-arm64-build")
  const image = readFileSync(id, "utf8").trim()
  assert.match(image, /^sha256:[a-f0-9]{64}$/)
  emittedApiCustody(image)
  assert.equal(git("diff", "HEAD"), initialDiff, "Artifact build changed tracked source")
  return image
}
async function apiRuntime(image) {
  const name = "finnor-api-proof-" + sha.slice(0, 12)
  const child = spawn("docker", ["run", "--rm", "--name", name, "--publish", "127.0.0.1:3198:3198",
    ...Object.entries(metadata).flatMap(([key, value]) => ["--env", key + "=" + value]),
    "--env", "NODE_ENV=production", image, "node_modules/.bin/next", "start", "apps/api", "--hostname", "0.0.0.0", "--port", "3198"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
  let log = ""
  child.stdout.on("data", bytes => { log += bytes })
  child.stderr.on("data", bytes => { log += bytes })
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })))
  try {
    let ready = false
    for (let n = 0; n < 60; n++) {
      if (child.exitCode !== null) throw new Error(`Compiled API exited early: ${log}`)
      try {
        const response = await fetch("http://127.0.0.1:3198/api/release", { signal: AbortSignal.timeout(1000) })
        if (response.ok) {
          const body = await response.json()
          assert.equal(body.commitSha, sha)
          assert.equal(body.buildId, metadata.FINNOR_BUILD_ID)
          receipt.probes.push({ path: "/api/release", status: response.status, body })
          ready = true
          break
        }
      } catch { /* poll until bounded startup deadline */ }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    assert.ok(ready, `Compiled API never served exact release metadata: ${log}`)
    for (const [path, method] of [
      ["/api/actions/human", "POST"], ["/api/company-brain/evidence_query", "POST"],
      ["/api/branches/query", "POST"], ["/api/policies/00000000-0000-4000-8000-000000000001/general", "GET"],
      ["/api/policies/00000000-0000-4000-8000-000000000001/general/simulate", "POST"],
    ]) {
      const response = await fetch(`http://127.0.0.1:3198${path}`, { method, headers: { "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}), signal: AbortSignal.timeout(10_000) })
      assert.ok([401, 403].includes(response.status), `${path} must fail closed, not fail importing native runtime (${response.status})`)
      receipt.probes.push({ path, status: response.status })
    }
    assert.doesNotMatch(log, /ENOENT|ERR_MODULE_NOT_FOUND|Cannot find module|LOADED_RUNTIME_SOURCE_IDENTITY_CHANGED/)
  } finally {
    if (child.exitCode === null) spawnSync("docker", ["stop", "--time", "10", name], { timeout: 20000 })
    await closed
    writeFileSync(join(evidence, "api-runtime.log"), log)
    persist()
  }
}
const dir = mkdtempSync(join(tmpdir(), "finnor-ec2-artifacts-"))
try {
  await apiRuntime(buildArtifacts(dir))
  receipt.status = "PASS"
} finally {
  rmSync(dir, { force: true, recursive: true })
  receipt.finishedAt = new Date().toISOString()
  persist()
}
