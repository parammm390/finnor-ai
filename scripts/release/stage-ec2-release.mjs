import { certifySuppliers, credentials } from "./ec2-suppliers.mjs"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, createReadStream, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { authorizeProductionMutation, canonicalJson } from "./production-mutation-guard.mjs"
import { CONTRACT_PATH, expectedRelease, loadContract } from "./release-policy.mjs"

const fullSha = /^[0-9a-f]{64}$/
export const stageDocument = {
  name: "Finnor-Stage-Certified-Web",
  source: new URL("../../infra/aws/finnor-ec2-stage.json", import.meta.url),
}
const operation = "ec2-stage-certified-web"

// Never forward arbitrary command stderr, which can contain deployment credentials.
export function activationMemoryDiagnostic(stderr) {
  const line = String(stderr ?? "").split("\n", 1)[0].trim()
  const match = /^EC2 activation needs (\d{1,8}) MiB available for candidate limits and host headroom, observed (\d{1,8}) MiB$/.exec(line)
  return match ? ` (host memory required ${match[1]} MiB, available ${match[2]} MiB)` : ""
}

export function requireMatch(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid " + label)
  return value
}

export function requireFrontendSlot(receipt, commitSha) {
  const slot = receipt?.frontendSlot
  const artifactSha = requireMatch(slot?.sha256, fullSha, "materialized frontend checksum")
  requireMatch(slot?.treeSha256, fullSha, "materialized frontend tree checksum")
  if (slot.commitSha !== commitSha || slot.buildId !== expectedRelease(commitSha).buildId ||
      slot.relativeDirectory !== `frontend-slots/${commitSha}-${artifactSha}/standalone`) {
    throw new Error("The staged standalone frontend differs from the certified release")
  }
  return slot
}

export function aws(region, ...args) {
  return JSON.parse(execFileSync("aws", [
    "--region", region, "--no-cli-pager", "--cli-connect-timeout", "8",
    "--cli-read-timeout", "45", "--output", "json", ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000, env: {
    ...process.env, AWS_MAX_ATTEMPTS: "2",
  } }))
}

export async function digest(path) {
  const hash = createHash("sha256")
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest("hex")
}

// A missing record says nothing about eligibility. Match one complete AWS CLI
// diagnostic for this operation and project, never fragments across errors.
function missingPlan(stderr, account) {
  if (!/^\d{12}$/.test(account)) return false
  const message = String(stderr).trim().replace(/^aws: \[ERROR\]: /, "")
  return message === "An error occurred (ResourceNotFoundException) when calling the GetAccountPlanState operation: Missing data for account: " + account
}

export function verifyStageAccountPlan(region, account, {
  existingOriginOnly = false, readAws = aws,
} = {}) {
  let plan
  try {
    plan = readAws(region, "freetier", "get-account-plan-state")
  } catch (error) {
    if (!existingOriginOnly || !missingPlan(error?.stderr, account)) throw error
    return "member-plan-unavailable"
  }
  if ((plan?.accountId !== undefined && plan.accountId !== account) ||
      plan?.accountPlanType !== "FREE" || plan?.accountPlanStatus !== "ACTIVE") {
    throw new Error("The production AWS project needs a verified active Free plan before artifact storage")
  }
  return "free-active"
}

export const EXISTING_ORIGIN_ARTIFACT_LIMIT = 1024 ** 3

// Called after the production guard authenticates the workflow, event, exact
// main SHA and contract digest. Only staging writes to the bucket. Activation
// verifies the staging command, artifact and that same contract digest.
function allowsMissingPlan(region, account, instance, phase, env) {
  if (env.GITHUB_REF !== "refs/heads/main") return false
  const profile = loadContract().release.deliveryProfiles.ec2
  const target = profile.missingPlanPushTarget
  if (!target?.bucket || profile.accountId !== account || target.region !== region || target.instanceId !== instance) return false
  if (phase === "stage" && target.bucket !== env.FINNOR_EC2_STAGE_BUCKET) return false
  if (env.GITHUB_EVENT_NAME === "push") return phase === "stage" || phase === "activate"
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") return false
  return (phase === "stage" && env.FINNOR_EC2_EXISTING_ORIGIN_ONLY === "true")
    || (phase === "activate" && env.FINNOR_EC2_RECOVER_EXISTING_ORIGIN === "true")
}

export function requireArtifactSize(contentLength, plan, env = process.env) {
  if (plan === "member-plan-unavailable" || env.FINNOR_EC2_EXISTING_ORIGIN_ONLY === "true"
      || env.FINNOR_EC2_RECOVER_EXISTING_ORIGIN === "true") {
    if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > EXISTING_ORIGIN_ARTIFACT_LIMIT) {
      throw new Error("Existing-origin archive must be between 1 byte and 1 GiB")
    }
  }
}

export function requireHealthyTarget(region, account, instance, {
  phase, env = process.env, readAws = aws,
} = {}) {
  const identity = readAws(region, "sts", "get-caller-identity")
  if (identity.Account !== account) throw new Error("AWS session belongs to a different production project")
  const plan = verifyStageAccountPlan(region, account, {
    existingOriginOnly: allowsMissingPlan(region, account, instance, phase, env), readAws,
  })
  const reservations = readAws(region, "ec2", "describe-instances", "--instance-ids", instance).Reservations
  const machines = reservations.flatMap(entry => entry.Instances)
  const [machine] = machines
  if (reservations.length !== 1 || machines.length !== 1 || machine?.InstanceId !== instance ||
      machine.State?.Name !== "running" || machine.Architecture !== "arm64") {
    throw new Error("The verified EC2 target must be a running ARM64 instance")
  }
  const nodes = readAws(region, "ssm", "describe-instance-information", "--filters",
    "Key=InstanceIds,Values=" + instance).InstanceInformationList
  if (nodes.length !== 1 || nodes[0].InstanceId !== instance || nodes[0].PingStatus !== "Online") {
    throw new Error("The production EC2 target is offline in Systems Manager")
  }
  return plan
}

export function pinnedDocument(region, version, { name, source }) {
  const description = aws(region, "ssm", "describe-document", "--name", name,
    "--document-version", version).Document
  const document = aws(region, "ssm", "get-document", "--name", name,
    "--document-version", version, "--document-format", "JSON")
  const expected = JSON.parse(readFileSync(source, "utf8"))
  if (description.Status !== "Active" || description.HashType !== "Sha256" ||
      description.DocumentVersion !== version || document.DocumentVersion !== version ||
      canonicalJson(JSON.parse(document.Content)) !== canonicalJson(expected)) {
    throw new Error("The installed " + name + " document differs from the certified source")
  }
  return requireMatch(description.Hash, fullSha, "SSM document hash")
}

// SSM stderr can contain command arguments or secrets. Only emit fixed labels
// for known failures, along with the verified command ID for host inspection.
export function activationFailureReason(stderr) {
  const lines = typeof stderr === "string" ? stderr.split(/\r?\n/) : []
  const reasons = [
    [/^Docker exhausted host disk space$/, "host disk space"],
    [/^Docker pull failed; inspect the release host for details$/, "runtime image pull"],
    [/^Pulled runtime config does not match the certified ARM64 image$/, "runtime image identity"],
    [/^Missing certified standalone slot$|^The certified fallback frontend has changed$/, "standby frontend verification"],
    [/^Fallback slot is not available for a fresh rehearsal$/, "standby slot unavailable"],
    [/^Live failure is not confined to the obsolete schema$/, "live readiness outside schema transition"],
    [/^EC2 activation needs [0-9]+ MiB available for candidate limits and host headroom(?:, observed [0-9]+ MiB)?$/, "host memory headroom"],
    [/^(?:Cannot verify available host memory|EC2 memory availability is unknown)$/, "host memory reading"],
    [/^Caddy changed before retiring obsolete listeners$/, "concurrent routing change"],
    [/^Loopback release origin did not start$/, "origin startup timeout"],
    [/^Loopback origin returned an unexpected status$/, "origin HTTP status"],
    [/^Unrecognized displaced release$/, "unexpected live release"],
    [/^The host could not probe the rollback migration ledger and runtime ACL$/, "rollback ledger probe"],
    [/^Candidate API failed dependency readiness before worker start$/, "API dependency readiness"],
    [/^The fallback never reached full readiness$/, "standby readiness timeout"],
    [/^The fallback has not demonstrated full production readiness$/, "standby readiness evidence"],
    [/^Previous slot did not prove the same production migration head$/, "rollback schema mismatch"],
    [/^Docker (?:run|stop|start|container|image) failed; inspect the release host for details$/, "container operation"],
    [/^\[Errno 28\] No space left on device(?:$|:)/, "host disk space"],
  ]
  return reasons.find(([pattern]) => lines.some(line => pattern.test(line)))?.[1] ?? "inspect Systems Manager command output"
}

export async function waitForCommand(region, instance, commandId, documentName, documentVersion, timeoutMs = 7 * 60_000,
  observeFailure) {
  const deadline = Date.now() + timeoutMs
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
      if (invocation.InstanceId !== instance || invocation.CommandId !== commandId ||
          invocation.DocumentName !== documentName || invocation.DocumentVersion !== documentVersion) {
        throw new Error("Systems Manager returned a different command invocation")
      }
      return JSON.parse(invocation.StandardOutputContent)
    }
    if (!["Pending", "InProgress", "Delayed"].includes(invocation.Status)) {
      if (invocation.Status === "Failed" && invocation.InstanceId === instance && invocation.CommandId === commandId &&
          invocation.DocumentName === documentName && invocation.DocumentVersion === documentVersion) {
        observeFailure?.(invocation.StandardOutputContent)
        if (documentName === "Finnor-Activate-Certified-Release") {
          const reason = activationFailureReason(invocation.StandardErrorContent)
          throw new Error(documentName + " failed with status Failed (" + reason + ")" + activationMemoryDiagnostic(invocation.StandardErrorContent) + ", command " + commandId)
        }
      }
      throw new Error(documentName + " failed with status " + invocation.Status)
    }
  }
  throw new Error(documentName + " did not return a receipt before the deadline")
}

export function verifyLiveEc2Frontend(live, instance) {
  if (live?.service !== "finnor-frontend" || live.environment !== "production" ||
      live.traceable !== true || live.deploymentId !== instance + "-frontend") {
    throw new Error("The live FINNOR frontend does not identify the configured EC2 host")
  }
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
  verifyLiveEc2Frontend(live, instance)

  const plan = requireHealthyTarget(region, account, instance, { phase: "stage" })
  if (plan === "member-plan-unavailable") {
    console.warn("::warning::AWS returned no plan record. Staging on the verified existing origin with a 1 GiB archive limit. Billing status is unknown.")
  }
  const location = aws(region, "s3api", "get-bucket-location", "--bucket", bucket,
    "--expected-bucket-owner", account)
  if (location.LocationConstraint !== null) throw new Error("The artifact bucket is outside the production Region")
  const documentHash = pinnedDocument(region, version, stageDocument)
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
    requireArtifactSize(contentLength, plan)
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
    const { receipt, commandId } = await certifySuppliers(archiveHash, commitSha, credentials(env), async supplierParameters => {
      await authorizeProductionMutation(operation)
      const { Command } = aws(region, "ssm", "send-command", "--document-name", stageDocument.name,
        "--document-version", version, "--document-hash", documentHash, "--document-hash-type", "Sha256",
        "--instance-ids", instance, "--timeout-seconds", "120", "--parameters", JSON.stringify({
          ...supplierParameters, Account: [account], Bucket: [bucket], CommitSha: [commitSha],
          ArtifactSha256: [archiveHash], ArtifactBytes: [String(contentLength)],
          ContractSha256: [manifest.contractSha256],
        }))
      const commandId = requireMatch(Command?.CommandId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, "SSM command ID")
      const receipt = await waitForCommand(region, instance, commandId, stageDocument.name, version)
      if (receipt.state !== "STAGED" || receipt.commitSha !== commitSha || receipt.artifactSha256 !== archiveHash ||
          receipt.contractSha256 !== manifest.contractSha256 || receipt.artifactBytes !== contentLength) {
        throw new Error("Systems Manager returned a different staging receipt")
      }
      if (requireFrontendSlot(receipt, commitSha).sha256 !== frontendHash) {
        throw new Error("Systems Manager materialized a different standalone archive")
      }
      return { receipt, commandId }
    })
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `command_id=${commandId}\nweb_sha256=${archiveHash}\n`)
    console.log(JSON.stringify({ ...receipt, instance, commandId }))
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
