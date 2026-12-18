import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { pgConnectionConfig } from "../../finnor-os/packages/db/postgres-connection.mjs"
import { activateEc2Traffic } from "./activate-ec2-traffic.mjs"
import { evaluateProductionReadiness, observedRuntimeReadiness } from "./production-readiness-policy.mjs"
import { loadContract } from "./release-policy.mjs"
import { publicEc2Origins, readEc2OriginJson, requestEc2Origin, verifyEc2Origins } from "./verify-ec2-origins.mjs"

// The database considers a heartbeat fresh for 90 seconds.
const heartbeatDrainMs = 100_000
const readinessPollMs = 2_000

export function readHostLedgerProof(contract, execute = execFileSync) {
  let directory
  try {
    const url = new URL(execute("aws", ["secretsmanager", "get-secret-value", "--region", "us-east-1",
      "--secret-id", contract.topology.worker.secretMap.DATABASE_URL, "--query", "SecretString", "--output", "text"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim())
    const database = contract.topology.database
    const project = new URL(database.supabaseUrl).hostname.split(".")[0]
    if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== database.host ||
      url.port !== "5432" || url.pathname !== "/postgres" || url.username !== `finnor_worker.${project}` ||
      url.search !== "?sslmode=verify-full" || !url.password) throw new Error("Invalid worker credential")
    const ca = pgConnectionConfig(url.href).ssl?.ca
    if (!ca) throw new Error("Missing pinned worker database CA")
    directory = mkdtempSync(join(tmpdir(), "finnor-ledger-ca-"))
    const certificate = join(directory, "root.crt")
    writeFileSync(certificate, ca, { flag: "wx", mode: 0o600 })
    const result = execute("psql", ["--no-psqlrc", "--no-password", "--quiet", "--tuples-only", "--no-align",
      "--set", "ON_ERROR_STOP=1", "--command", `
      BEGIN READ ONLY;
      SELECT json_build_object('head', (SELECT max(name COLLATE "C") FROM finnor_os._migrations),
        'restricted', current_user = 'finnor_worker' AND count(*) = 2 AND bool_and(
          has_table_privilege(oid, 'finnor_os._migrations', 'SELECT')
          AND NOT has_table_privilege(oid, 'finnor_os._migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
          AND NOT has_any_column_privilege(oid, 'finnor_os._migrations', 'INSERT,UPDATE')
          AND NOT has_schema_privilege(oid, 'finnor_os', 'CREATE')
          AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)))
      FROM pg_roles WHERE rolname IN ('finnor_app', 'finnor_worker');
      ROLLBACK;`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
      env: { PATH: process.env.PATH, PGHOST: url.hostname, PGPORT: url.port, PGDATABASE: "postgres",
        PGUSER: url.username, PGPASSWORD: decodeURIComponent(url.password), PGSSLMODE: "verify-full",
        PGSSLROOTCERT: certificate, PGCONNECT_TIMEOUT: "5" } })
    return JSON.parse(result.trim())
  } catch {
    throw new Error("The host could not probe the rollback migration ledger and runtime ACL")
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true })
  }
}

function loopback(address) {
  const port = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(address ?? "")?.[1]
  if (!port || Number(port) > 65535) throw new Error("Prepared release requires a loopback origin")
  return "http://" + address
}

function assessSlotReadiness(body, slot, { ok, status }, policy) {
  return evaluateProductionReadiness({
    responseOk: ok, status, body, expectedSha: slot.commitSha, expectedMigrationHead: slot.migrationHead,
    ...policy,
  })
}

function assertReady(result, slot) {
  const failures = Object.keys(result.checks).filter(name => !result.checks[name])
  if (failures.length) throw new Error("Release " + slot.commitSha + " failed readiness: " + failures.join(", "))
}

export function assertFallbackReadiness({ body, status, slot }, proof, migrationHead) {
  if (slot?.commitSha !== "4de9a533f4e5862dd869fcbd980b234996915df5" ||
      slot.migrationHead !== migrationHead || migrationHead !== "postz_zzzzzzzzzzzzzzzzzz_0230_ic_artifact_packets.sql" ||
      proof?.head !== migrationHead || proof.restricted !== true || status !== 200) {
    throw new Error("Unverified fallback identity, readiness or ledger permissions")
  }
  const runtime = observedRuntimeReadiness(body, status)
  const ledger = body?.checks?.migrationLedgerAcl
  if (!runtime?.apiReady || !runtime.workerReady || !runtime.policyReady || !runtime.providerReady ||
      body.provenance.buildId !== "finnor-" + slot.commitSha.slice(0, 12) ||
      body.provenance.version !== "0.1.0+" + slot.commitSha.slice(0, 12) ||
      body.checks.database?.ok !== true || body.checks.runtimeHeartbeat?.ok !== true ||
      ledger?.ok !== true || ledger.detail?.restricted !== true || ledger.detail.head !== migrationHead ||
      !Object.values(body.checks).every(check => check?.ok === true)) {
    throw new Error("The fallback has not demonstrated full production readiness")
  }
  assertReady(assessSlotReadiness(body, slot, { ok: true, status }, {}), slot)
}

async function verifyFallback() {
  const capture = await readControlFile("/etc/finnor-release/previous-readiness.json")
  const contract = loadContract()
  assertFallbackReadiness(capture, readHostLedgerProof(contract), contract.release.requiredMigrationHead)
  const { slot } = capture
  await verifyEc2Origins(slot.commitSha, readEc2OriginJson({
    frontend: loopback(slot.frontend), realtime: loopback(slot.realtime),
  }), { certified: true })
}

export async function activatePreparedEc2Release({ plan, adminSocket, journalPath, previousReadiness, previousReadinessStatus = 200,
  readPublic, ec2AiCapacity, ec2BootstrapRollbackSha, ec2AiDisabledRollbackSha, recoveryMigrationHead,
  verifyCandidateContainers = () => {},
  readLedgerProof,
  restoreWorkers = async () => {},
  observeReadiness = () => {} }) {
  let rollbackLedgerProof
  const policy = slot => ({
    ec2AiCapacity: slot === plan.previous && [ec2AiDisabledRollbackSha, ec2BootstrapRollbackSha].includes(slot.commitSha)
      ? "disabled" : ec2AiCapacity,
    bootstrapRollback: slot === plan.previous && slot.commitSha === ec2BootstrapRollbackSha,
    rollbackLedgerProof,
  })
  const needsLedgerProof = Boolean(plan.displaced) || plan.previous.commitSha === ec2AiDisabledRollbackSha
  const certified = slot => slot === plan.candidate || needsLedgerProof || !policy(slot).bootstrapRollback && ec2AiCapacity === "disabled"
  if (needsLedgerProof) {
    rollbackLedgerProof = await readLedgerProof?.()
    if (rollbackLedgerProof?.head !== plan.migrationHead || rollbackLedgerProof?.restricted !== true) {
      throw new Error("The host could not independently verify the rollback migration ledger and runtime ACL")
    }
  }
  const verifyReady = async (slot, waitForHeartbeatDrain = false) => {
    const origin = loopback(slot.api)
    const deadline = performance.now() + (waitForHeartbeatDrain ? heartbeatDrainMs : 20_000)
    const read = async () => {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
      const observedAt = new Date().toISOString()
      const response = await requestEc2Origin(origin, "/api/ready", Math.min(20_000, remaining))
      const readinessSlot = recoveryMigrationHead === undefined ? slot : { ...slot, migrationHead: recoveryMigrationHead }
      const body = await response.json().catch(() => null)
      const result = assessSlotReadiness(body, readinessSlot, response, policy(slot))
      if (plan.displaced && slot === plan.previous && result.ok) {
        assertFallbackReadiness({ body, status: response.status, slot }, await readLedgerProof(), plan.migrationHead)
      }
      return { ...result,
        observation: observedRuntimeReadiness(body, response.status, observedAt) }
    }
    let result = await read()
    const retry = () => result.retryable || result.release?.mixedRuntimes > 0
      || ((slot === plan.candidate || plan.displaced) && result.checks.workerFleet === false)
    while (waitForHeartbeatDrain && retry() && deadline - performance.now() > readinessPollMs) {
      await setTimeout(readinessPollMs)
      result = await read()
    }
    assertReady(result, slot)
    return result.observation
  }
  let restoring = false
  return activateEc2Traffic({
    plan, adminSocket, journalPath, recoverOnly: recoveryMigrationHead !== undefined,
    beforeRollback: async () => {
      await restoreWorkers()
      restoring = true
    },
    verifyPrepared: async slot => {
      const read = readEc2OriginJson({ frontend: loopback(slot.frontend), realtime: loopback(slot.realtime) })
      try {
        if (slot === plan.candidate) verifyCandidateContainers()
        await verifyEc2Origins(slot.commitSha, read, { certified: certified(slot), ec2AiCapacity: policy(slot).ec2AiCapacity })
        if (slot === plan.previous) {
          if (plan.displaced) {
            assertFallbackReadiness({ body: previousReadiness, status: previousReadinessStatus, slot },
              rollbackLedgerProof, plan.migrationHead)
          }
          assertReady(assessSlotReadiness(previousReadiness, slot,
            { ok: previousReadinessStatus === 200, status: previousReadinessStatus }, policy(slot)), slot)
          if (recoveryMigrationHead !== undefined || (plan.displaced && restoring)) await verifyReady(slot, true)
          observeReadiness({ priorCompatible: { commitSha: slot.commitSha, migrationHead: slot.migrationHead } })
        } else await verifyReady(slot, true)
      } catch (error) {
        await restoreWorkers()
        throw error
      }
    },
    verifyPublic: async slot => {
      if (slot === plan.candidate) verifyCandidateContainers()
      await verifyEc2Origins(slot.commitSha, readPublic, { certified: certified(slot), ec2AiCapacity: policy(slot).ec2AiCapacity })
      const observation = await verifyReady(slot, policy(slot).ec2AiCapacity === "disabled" || slot === plan.previous)
      if (slot === plan.candidate) observeReadiness({ runtime: observation })
    },
  })
}

async function recoverInterruptedActivation() {
  if (process.platform !== "linux" || process.arch !== "arm64" || process.getuid() !== 0) {
    throw new Error("Traffic recovery requires the Linux ARM64 release host")
  }
  const prepared = await readControlFile("/etc/finnor-release/prepared-activation.json")
  const contract = loadContract()
  const { release } = contract
  const origins = publicEc2Origins()
  if (!/^[0-9a-f]{64}$/.test(prepared.artifactIdentity ?? "") ||
      Object.entries(origins).some(([name, url]) => new URL(url).hostname !== prepared.plan?.hosts?.[name])) {
    throw new Error("Interrupted transaction does not describe the declared EC2 origin")
  }
  await activatePreparedEc2Release({
    ...prepared,
    ec2AiCapacity: release.ec2AiCapacity,
    ec2BootstrapRollbackSha: release.ec2BootstrapRollbackSha,
    ec2AiDisabledRollbackSha: release.ec2AiDisabledRollbackSha,
    restoreWorkers: workerRestorer(prepared),
    readLedgerProof: () => readHostLedgerProof(contract),
    recoveryMigrationHead: release.requiredMigrationHead,
    journalPath: "/var/lib/finnor-release/activation/" + prepared.artifactIdentity + ".json",
    readPublic: readEc2OriginJson(origins),
  })
}

async function readControlFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const information = await file.stat()
    if (!information.isFile() || information.uid !== 0 || (information.mode & 0o022) !== 0 || information.size > 64_000) {
      throw new Error("Invalid root-owned prepared release record")
    }
    return JSON.parse(await file.readFile("utf8"))
  } finally { await file.close() }
}

function workerRestorer({ plan, candidateWorkers = [], previousWorkers = [] }) {
  const commands = ["realtime", "interactive", "background", "heavy"]
  for (const [slot, names] of [[plan.candidate, candidateWorkers], [plan.previous, previousWorkers]]) {
    if (!Array.isArray(names) || (names.length !== 0 && (names.length !== commands.length || names.some((name, index) =>
      !new RegExp(`^finnor-${slot.commitSha.slice(0, 12)}-[0-9a-f]{16}-worker-${commands[index]}$`).test(name))))) {
      throw new Error("Invalid prepared worker container identities")
    }
  }
  return async () => {
    const running = candidateWorkers.length
      ? execFileSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 5_000 }).split("\n")
      : []
    const toStop = candidateWorkers.filter(name => running.includes(name))
    if (toStop.length) execFileSync("docker", ["stop", "--time", "120", ...toStop], { stdio: "ignore", timeout: 135_000 })
    if (previousWorkers.length) execFileSync("docker", ["start", ...previousWorkers], { stdio: "ignore", timeout: 135_000 })
  }
}

async function main() {
  const [commit, webSha256, imageDigest, imageId, frontendSha256, frontendTreeSha256] = process.argv.slice(2)
  if (process.platform !== "linux" || process.arch !== "arm64" || process.getuid() !== 0 ||
      !/^[0-9a-f]{40}$/.test(commit ?? "") ||
      ![webSha256, frontendSha256, frontendTreeSha256].every(value => /^[0-9a-f]{64}$/.test(value ?? "")) ||
      ![imageDigest, imageId].every(value => /^sha256:[0-9a-f]{64}$/.test(value ?? ""))) {
    throw new Error("Activation requires the exact certified artifacts on the Linux ARM64 release host")
  }
  const { plan, previousReadiness, previousReadinessStatus, staged, adminSocket, apiContainer, realtimeContainer,
    artifactIdentity, candidateWorkers, previousWorkers } = await readControlFile("/etc/finnor-release/prepared-activation.json")
  const directory = `frontend-slots/${commit}-${frontendSha256}`
  const frontend = await readControlFile(`/var/lib/finnor-release/${directory}/receipt.json`)
  if (frontend.commitSha !== commit || frontend.sha256 !== frontendSha256 || frontend.treeSha256 !== frontendTreeSha256 ||
      frontend.relativeDirectory !== `${directory}/standalone` ||
      staged?.frontendSlot?.relativeDirectory !== frontend.relativeDirectory ||
      staged?.frontendSlot?.treeSha256 !== frontendTreeSha256) {
    throw new Error("Prepared frontend does not reference the verified standalone slot")
  }
  const contract = loadContract()
  const origins = publicEc2Origins()
  if (plan?.candidate?.commitSha !== commit || staged?.webSha256 !== webSha256 ||
      staged?.imageDigest !== imageDigest || staged?.imageId !== imageId ||
      plan.migrationHead !== contract.release.requiredMigrationHead ||
      Object.entries(origins).some(([name, url]) => new URL(url).hostname !== plan.hosts?.[name])) {
    throw new Error("Prepared host slot differs from the exact certified release inputs")
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(apiContainer ?? "")) {
    throw new Error("Prepared host API container is missing")
  }
  const imageRef = "ghcr.io/" + contract.canonicalGit.repository + "/runtime@" + imageDigest
  const inspect = (kind, format, target) => execFileSync("docker", [kind, "inspect", "--format", format, target], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
  }).trim()
  const { ec2AiCapacity, ec2BootstrapRollbackSha, ec2AiDisabledRollbackSha } = contract.release
  const artifact = createHash("sha256").update([commit, webSha256, imageDigest, imageId, frontendSha256, frontendTreeSha256].join(":")).digest("hex")
  if (artifactIdentity !== artifact || (ec2AiCapacity !== "disabled" && candidateWorkers?.length !== 4)) {
    throw new Error("Prepared traffic transaction differs from the exact certified artifacts")
  }
  const containers = [apiContainer, realtimeContainer, ...(candidateWorkers ?? [])]
  const restoreWorkers = workerRestorer({ plan, candidateWorkers, previousWorkers })
  const verifyCandidateContainers = () => {
    const [localId, platform] = inspect("image", "{{.Id}} {{.Os}}/{{.Architecture}}", imageRef).split(" ")
    if (localId !== imageId || platform !== "linux/arm64" ||
      containers.some(container => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container ?? "") ||
        inspect("container", "{{.Image}} {{.State.Running}}", container) !== localId + " true")) {
      throw new Error("Prepared origins are not running the certified Linux ARM64 image")
    }
  }
  const receipts = "/var/lib/finnor-release/activation"
  await mkdir(receipts, { mode: 0o700, recursive: true })
  const observed = {}
  const result = await activatePreparedEc2Release({
    plan, adminSocket, previousReadiness, previousReadinessStatus, ec2AiCapacity, ec2BootstrapRollbackSha, ec2AiDisabledRollbackSha,
    restoreWorkers, verifyCandidateContainers, readLedgerProof: () => readHostLedgerProof(contract),
    journalPath: receipts + "/" + artifact + ".json",
    readPublic: readEc2OriginJson(origins),
    observeReadiness: evidence => Object.assign(observed, evidence),
  }).catch(error => {
    if (error.rollback) {
      console.log(JSON.stringify({ ...error.rollback, attemptedCommitSha: commit }))
    }
    throw error
  })
  console.log(JSON.stringify({ ...result, webSha256, imageDigest, imageId, frontendTreeSha256, observed }))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const task = process.argv.length === 3 && process.argv[2] === "--verify-fallback" ? verifyFallback
    : process.argv.length === 3 && process.argv[2] === "--recover-interrupted" ? recoverInterruptedActivation : main
  await task().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
