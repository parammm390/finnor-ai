import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { activateEc2Traffic } from "./activate-ec2-traffic.mjs"
import { evaluateProductionReadiness } from "./production-readiness-policy.mjs"
import { loadContract } from "./release-policy.mjs"
import { publicEc2Origins, readEc2OriginJson, requestEc2Origin, verifyEc2Origins } from "./verify-ec2-origins.mjs"

// The database considers a heartbeat fresh for 90 seconds.
const heartbeatDrainMs = 100_000
const readinessPollMs = 2_000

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

export async function activatePreparedEc2Release({ plan, adminSocket, journalPath, previousReadiness, previousReadinessStatus = 200,
  readPublic, ec2AiCapacity, ec2BootstrapRollbackSha, recoveryMigrationHead }) {
  const policy = slot => ({
    ec2AiCapacity,
    bootstrapRollback: slot === plan.previous && slot.commitSha === ec2BootstrapRollbackSha,
  })
  const verifyReady = async (slot, waitForHeartbeatDrain = false) => {
    const origin = loopback(slot.api)
    const deadline = performance.now() + (waitForHeartbeatDrain ? heartbeatDrainMs : 20_000)
    const read = async () => {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
      const response = await requestEc2Origin(origin, "/api/ready", Math.min(20_000, remaining))
      const readinessSlot = recoveryMigrationHead === undefined ? slot : { ...slot, migrationHead: recoveryMigrationHead }
      return assessSlotReadiness(await response.json().catch(() => null), readinessSlot, response, policy(slot))
    }
    let result = await read()
    while (waitForHeartbeatDrain && result.retryable && deadline - performance.now() > readinessPollMs) {
      await setTimeout(readinessPollMs)
      result = await read()
    }
    assertReady(result, slot)
  }
  return activateEc2Traffic({
    plan, adminSocket, journalPath, recoverOnly: recoveryMigrationHead !== undefined,
    verifyPrepared: async slot => {
      const read = readEc2OriginJson({ frontend: loopback(slot.frontend), realtime: loopback(slot.realtime) })
      await verifyEc2Origins(slot.commitSha, read, { certified: !policy(slot).bootstrapRollback && (slot === plan.candidate || ec2AiCapacity === "disabled"), ec2AiCapacity })
      if (slot === plan.previous) {
        assertReady(assessSlotReadiness(previousReadiness, slot,
          { ok: previousReadinessStatus === 200, status: previousReadinessStatus }, policy(slot)), slot)
        if (recoveryMigrationHead !== undefined) await verifyReady(slot)
      } else await verifyReady(slot, true)
    },
    verifyPublic: async slot => {
      await verifyEc2Origins(slot.commitSha, readPublic, { certified: !policy(slot).bootstrapRollback && (slot === plan.candidate || ec2AiCapacity === "disabled"), ec2AiCapacity })
      await verifyReady(slot, ec2AiCapacity === "disabled")
    },
  })
}

async function recoverInterruptedActivation() {
  if (process.platform !== "linux" || process.arch !== "arm64" || process.getuid() !== 0) {
    throw new Error("Traffic recovery requires the Linux ARM64 release host")
  }
  const prepared = await readControlFile("/etc/finnor-release/prepared-activation.json")
  const { release } = loadContract()
  const origins = publicEc2Origins()
  if (release.ec2AiCapacity !== "disabled" || !/^[0-9a-f]{64}$/.test(prepared.artifactIdentity ?? "") ||
      Object.entries(origins).some(([name, url]) => new URL(url).hostname !== prepared.plan?.hosts?.[name])) {
    throw new Error("Interrupted transaction does not describe the declared EC2 origin")
  }
  await activatePreparedEc2Release({
    ...prepared,
    ec2AiCapacity: release.ec2AiCapacity,
    ec2BootstrapRollbackSha: release.ec2BootstrapRollbackSha,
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

async function main() {
  const [commit, webSha256, imageDigest, imageId, frontendSha256, frontendTreeSha256] = process.argv.slice(2)
  if (process.platform !== "linux" || process.arch !== "arm64" || process.getuid() !== 0 ||
      !/^[0-9a-f]{40}$/.test(commit ?? "") ||
      ![webSha256, frontendSha256, frontendTreeSha256].every(value => /^[0-9a-f]{64}$/.test(value ?? "")) ||
      ![imageDigest, imageId].every(value => /^sha256:[0-9a-f]{64}$/.test(value ?? ""))) {
    throw new Error("Activation requires the exact certified artifacts on the Linux ARM64 release host")
  }
  const { plan, previousReadiness, previousReadinessStatus, staged, adminSocket, apiContainer, realtimeContainer,
    artifactIdentity } = await readControlFile("/etc/finnor-release/prepared-activation.json")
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
  const [localId, platform] = inspect("image", "{{.Id}} {{.Os}}/{{.Architecture}}", imageRef).split(" ")
  const { ec2AiCapacity, ec2BootstrapRollbackSha } = contract.release
  const artifact = createHash("sha256").update([commit, webSha256, imageDigest, imageId, frontendSha256, frontendTreeSha256].join(":")).digest("hex")
  if (ec2AiCapacity === "disabled" && artifactIdentity !== artifact) {
    throw new Error("Prepared traffic transaction differs from the exact certified artifacts")
  }
  const containers = ec2AiCapacity === "disabled" ? [apiContainer, realtimeContainer] : [apiContainer]
  if (localId !== imageId || platform !== "linux/arm64" ||
      containers.some(container => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container ?? "") ||
        inspect("container", "{{.Image}} {{.State.Running}}", container) !== localId + " true")) {
    throw new Error("Prepared origins are not running the certified Linux ARM64 image")
  }
  const receipts = "/var/lib/finnor-release/activation"
  await mkdir(receipts, { mode: 0o700, recursive: true })
  const result = await activatePreparedEc2Release({
    plan, adminSocket, previousReadiness, previousReadinessStatus, ec2AiCapacity, ec2BootstrapRollbackSha,
    journalPath: receipts + "/" + (ec2AiCapacity === "disabled" ? artifact : commit) + ".json",
    readPublic: readEc2OriginJson(origins),
  })
  console.log(JSON.stringify({ ...result, webSha256, imageDigest, imageId, frontendTreeSha256 }))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const task = process.argv.length === 3 && process.argv[2] === "--recover-interrupted" ? recoverInterruptedActivation : main
  await task().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
