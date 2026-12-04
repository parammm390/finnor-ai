import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, createReadStream, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout } from "node:timers/promises"
import { authorizeProductionMutation, canonicalJson } from "./production-mutation-guard.mjs"
import { CONTRACT_PATH, expectedRelease, loadContract } from "./release-policy.mjs"

const fullSha = /^[0-9a-f]{64}$/
const documentName = "Finnor-Stage-Certified-Web"
const operation = "ec2-stage-certified-web"

function requireMatch(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid " + label)
  return value
}

function aws(region, ...args) {
  return JSON.parse(execFileSync("aws", [
    "--region", region, "--no-cli-pager", "--cli-connect-timeout", "8",
    "--cli-read-timeout", "45", "--output", "json", ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000, env: {
    ...process.env, AWS_MAX_ATTEMPTS: "2",
  } }))
}

async function digest(path) {
  const hash = createHash("sha256")
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest("hex")
}

function requireHealthyTarget(region, account, instance) {
  const identity = aws(region, "sts", "get-caller-identity")
  if (identity.Account !== account) throw new Error("AWS session belongs to a different production project")
  const plan = aws(region, "freetier", "get-account-plan-state")
  if (plan.accountPlanType !== "FREE" || plan.accountPlanStatus !== "ACTIVE") {
    throw new Error("The production AWS project needs a verified active Free plan before artifact storage")
  }
  const reservations = aws(region, "ec2", "describe-instances", "--instance-ids", instance).Reservations
  const [machine] = reservations.flatMap(entry => entry.Instances)
  if (reservations.length !== 1 || machine?.InstanceId !== instance ||
      machine.State?.Name !== "running" || machine.Architecture !== "arm64") {
    throw new Error("The verified EC2 target must be a running ARM64 instance")
  }
  const nodes = aws(region, "ssm", "describe-instance-information", "--filters",
    "Key=InstanceIds,Values=" + instance).InstanceInformationList
  if (nodes.length !== 1 || nodes[0].InstanceId !== instance || nodes[0].PingStatus !== "Online") {
    throw new Error("The production EC2 target is offline in Systems Manager")
  }
}

function pinnedDocument(region, version) {
  const description = aws(region, "ssm", "describe-document", "--name", documentName,
    "--document-version", version).Document
  const document = aws(region, "ssm", "get-document", "--name", documentName,
    "--document-version", version, "--document-format", "JSON")
  const expected = JSON.parse(readFileSync(new URL("../../infra/aws/finnor-ec2-stage.json", import.meta.url), "utf8"))
  if (description.Status !== "Active" || description.HashType !== "Sha256" ||
      description.DocumentVersion !== version || document.DocumentVersion !== version ||
      canonicalJson(JSON.parse(document.Content)) !== canonicalJson(expected)) {
    throw new Error("The installed EC2 stage document differs from the certified source")
  }
  return requireMatch(description.Hash, fullSha, "SSM document hash")
}

async function waitForStage(region, instance, commandId) {
  const deadline = Date.now() + 7 * 60_000
  while (Date.now() < deadline) {
    await setTimeout(5_000)
    let invocation
    try {
      invocation = aws(region, "ssm", "get-command-invocation", "--command-id", commandId,
        "--instance-id", instance)
    } catch (error) {
      if (!String(error.stderr).includes("InvocationDoesNotExist")) throw error
      continue
    }
    if (invocation.Status === "Success" && invocation.ResponseCode === 0) {
      return JSON.parse(invocation.StandardOutputContent)
    }
    if (!["Pending", "InProgress", "Delayed"].includes(invocation.Status)) {
      throw new Error("EC2 staging command failed with status " + invocation.Status)
    }
  }
  throw new Error("EC2 staging did not return a receipt before the deadline")
}

async function main() {
  const region = "us-east-1"
  const env = process.env
  const account = requireMatch(env.FINNOR_EC2_STAGE_ACCOUNT, /^\d{12}$/, "AWS account ID")
  const instance = requireMatch(env.FINNOR_EC2_STAGE_INSTANCE, /^i-[0-9a-f]{17}$/, "EC2 instance ID")
  const bucket = requireMatch(env.FINNOR_EC2_STAGE_BUCKET, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, "artifact bucket")
  const version = requireMatch(env.FINNOR_EC2_STAGE_DOCUMENT_VERSION, /^[1-9]\d*$/, "SSM document version")
  const frontendDirectory = resolve(env.RUNNER_TEMP, "finnor-arm64-frontend")
  const { commitSha } = await authorizeProductionMutation(operation)
  const release = expectedRelease(commitSha)
  const site = loadContract().topology.frontend
  const response = await fetch(new URL(site.releasePath, site.productionUrl), {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000),
  })
  const live = response.ok ? await response.json() : null
  if (live?.service !== "finnor-frontend" || live.environment !== "production" ||
      live.traceable !== true || live.deploymentId !== instance + "-frontend") {
    throw new Error("The live FINNOR frontend does not identify the configured EC2 host")
  }

  requireHealthyTarget(region, account, instance)
  const location = aws(region, "s3api", "get-bucket-location", "--bucket", bucket,
    "--expected-bucket-owner", account)
  if (location.LocationConstraint !== null) throw new Error("The artifact bucket is outside the production Region")
  const documentHash = pinnedDocument(region, version)
  const frontendName = "frontend-" + commitSha + ".tar.gz"
  const frontendPath = join(frontendDirectory, frontendName)
  const checksumRecord = readFileSync(join(frontendDirectory, "frontend-" + commitSha + ".sha256"), "utf8").trim()
  const frontendHash = await digest(frontendPath)
  if (checksumRecord !== frontendHash + "  " + frontendName) {
    throw new Error("ARM64 frontend artifact differs from the certified build")
  }

  const temporary = mkdtempSync(join(env.RUNNER_TEMP, "finnor-ec2-stage-"))
  try {
    const sourcePath = join(temporary, "source.tar.gz")
    execFileSync("git", ["archive", "--format=tar.gz", "--output=" + sourcePath, commitSha])
    const manifest = {
      schema: "finnor.ec2-web-bundle.v1",
      architecture: "linux-arm64",
      commitSha,
      buildId: release.buildId,
      contractSha256: await digest(CONTRACT_PATH),
      sourceSha256: await digest(sourcePath),
      frontendSha256: frontendHash,
    }
    writeFileSync(join(temporary, "release.json"), JSON.stringify(manifest) + "\n")
    const archive = join(temporary, "bundle.tar")
    execFileSync("tar", ["--format=ustar", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-cf", archive, "-C", temporary, "release.json", "source.tar.gz",
      "-C", frontendDirectory, frontendName])
    const archiveHash = await digest(archive)
    const contentLength = statSync(archive).size
    const checksum = Buffer.from(archiveHash, "hex").toString("base64")
    const key = "production-candidates/" + commitSha + "/" + archiveHash + ".tar"
    await authorizeProductionMutation(operation)
    try {
      aws(region, "s3api", "put-object", "--bucket", bucket, "--key", key, "--body", archive,
        "--expected-bucket-owner", account, "--if-none-match", "*", "--server-side-encryption", "AES256",
        "--checksum-sha256", checksum)
    } catch (error) {
      if (!String(error.stderr).includes("PreconditionFailed")) throw error
    }
    const saved = aws(region, "s3api", "head-object", "--bucket", bucket, "--key", key,
      "--expected-bucket-owner", account, "--checksum-mode", "ENABLED")
    if (saved.ChecksumSHA256 !== checksum || saved.ContentLength !== contentLength ||
        saved.ServerSideEncryption !== "AES256") {
      throw new Error("The stored release archive differs from the verified build")
    }
    await authorizeProductionMutation(operation)
    const { Command } = aws(region, "ssm", "send-command", "--document-name", documentName,
      "--document-version", version, "--document-hash", documentHash, "--document-hash-type", "Sha256",
      "--instance-ids", instance, "--timeout-seconds", "120", "--parameters", JSON.stringify({
        Account: [account], Bucket: [bucket], CommitSha: [commitSha],
        ArtifactSha256: [archiveHash], ArtifactBytes: [String(contentLength)],
        ContractSha256: [manifest.contractSha256],
      }))
    const commandId = requireMatch(Command?.CommandId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, "SSM command ID")
    const receipt = await waitForStage(region, instance, commandId)
    if (receipt.state !== "STAGED" || receipt.commitSha !== commitSha || receipt.artifactSha256 !== archiveHash ||
        receipt.contractSha256 !== manifest.contractSha256 || receipt.artifactBytes !== contentLength) {
      throw new Error("Systems Manager returned a different staging receipt")
    }
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `command_id=${commandId}\nweb_sha256=${archiveHash}\n`)
    console.log(JSON.stringify({ ...receipt, instance, commandId }))
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
