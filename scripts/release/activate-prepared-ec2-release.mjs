import { execFileSync } from "node:child_process"
import { constants } from "node:fs"
import { mkdir, open } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { activateEc2Traffic, rollbackEc2Traffic, writeReleaseRecord } from "./activate-ec2-traffic.mjs"
import { evaluateProductionReadiness } from "./production-readiness-policy.mjs"
import { loadContract } from "./release-policy.mjs"
import { publicEc2Origins, readEc2OriginJson, verifyEc2Origins } from "./verify-ec2-origins.mjs"

function loopback(address) {
  const port = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(address ?? "")?.[1]
  if (!port || Number(port) > 65535) throw new Error("Prepared release requires a loopback origin")
  return "http://" + address
}

function assertReady(body, slot) {
  const result = evaluateProductionReadiness({ responseOk: true, status: 200, body, expectedSha: slot.commitSha })
  const failures = Object.keys(result.checks).filter(name => !result.checks[name])
  if (body?.checks?.migrations?.detail !== slot.migrationHead) failures.push("observed migration head")
  if (failures.length) throw new Error("Release " + slot.commitSha + " failed readiness: " + failures.join(", "))
}

async function verifyReady(slot) {
  const read = readEc2OriginJson({ api: loopback(slot.api) })
  assertReady(await read("api", "/api/ready"), slot)
}

function verifyLocalOrigins(slot) {
  const read = readEc2OriginJson({ frontend: loopback(slot.frontend), realtime: loopback(slot.realtime) })
  return verifyEc2Origins(slot.commitSha, read)
}

function verifyServing(slot, read) {
  return Promise.all([verifyEc2Origins(slot.commitSha, read), verifyReady(slot)])
}

function verifyRollbackSlot(slot) {
  return Promise.all([verifyLocalOrigins(slot), verifyReady(slot)])
}

export async function activatePreparedEc2Release({ plan, adminSocket, journalPath, previousReadiness, readPublic }) {
  return activateEc2Traffic({
    plan, adminSocket, journalPath,
    verifyPrepared: async slot => {
      if (slot !== plan.previous) return verifyRollbackSlot(slot)
      assertReady(previousReadiness, slot)
      return verifyLocalOrigins(slot)
    },
    verifyRollback: verifyRollbackSlot,
    verifyPublic: slot => verifyServing(slot, readPublic),
  })
}

export async function rollbackPreparedEc2Release({ plan, adminSocket, journalPath, readPublic }) {
  return rollbackEc2Traffic({
    plan, adminSocket, journalPath,
    verifyPrepared: verifyRollbackSlot,
    verifyPublic: slot => verifyServing(slot, readPublic),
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
  const args = process.argv.slice(2)
  const rollback = args[0] === "--rollback"
  const [commit, webSha256, imageDigest, imageId] = rollback ? args.slice(1) : args
  if (process.platform !== "linux" || process.arch !== "arm64" || process.getuid() !== 0 ||
      !/^[0-9a-f]{40}$/.test(commit ?? "") || (rollback ? args.length !== 2 : args.length !== 4 ||
      !/^[0-9a-f]{64}$/.test(webSha256 ?? "") ||
      ![imageDigest, imageId].every(value => /^sha256:[0-9a-f]{64}$/.test(value ?? "")))) {
    throw new Error("The release controller requires root on the Linux ARM64 host and exact release identifiers")
  }
  const receipts = "/var/lib/finnor-release/activation"
  const controlPath = receipts + "/" + commit + ".plan.json"
  const journalPath = receipts + "/" + commit + ".json"
  const { plan, previousReadiness, staged, adminSocket, apiContainer } = await readControlFile(
    rollback ? controlPath : "/etc/finnor-release/prepared-activation.json",
  )
  const contract = loadContract()
  const origins = publicEc2Origins()
  if (plan?.candidate?.commitSha !== commit ||
      plan.migrationHead !== contract.release.requiredMigrationHead ||
      Object.entries(origins).some(([name, url]) => new URL(url).hostname !== plan.hosts?.[name])) {
    throw new Error("Prepared host slot differs from the exact certified release inputs")
  }
  const readPublic = readEc2OriginJson(origins)
  if (rollback) {
    const result = await rollbackPreparedEc2Release({ plan, adminSocket, journalPath, readPublic })
    console.log(JSON.stringify(result))
    return
  }
  if (staged?.webSha256 !== webSha256 || staged?.imageDigest !== imageDigest || staged?.imageId !== imageId) {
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
  if (!/^sha256:[0-9a-f]{64}$/.test(localId) || platform !== "linux/arm64" ||
      inspect("container", "{{.Image}} {{.State.Running}}", apiContainer) !== localId + " true") {
    throw new Error("Prepared API is not running the certified Linux ARM64 image")
  }
  await mkdir(receipts, { mode: 0o700, recursive: true })
  const control = { plan, adminSocket }
  const retained = await readControlFile(controlPath).catch(error => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (retained === null) await writeReleaseRecord(controlPath, control)
  else if (!isDeepStrictEqual(retained, control)) throw new Error("The retained activation control record differs from this plan")
  const result = await activatePreparedEc2Release({
    plan, adminSocket, previousReadiness, journalPath, readPublic,
  })
  console.log(JSON.stringify({ ...result, webSha256, imageDigest, imageId }))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
