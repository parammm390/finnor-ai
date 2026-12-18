import { appendFileSync, writeFileSync } from "node:fs"
import { authorizeProductionMutation } from "./production-mutation-guard.mjs"
import { CONTRACT_PATH, loadContract } from "./release-policy.mjs"
import { aws, digest, pinnedDocument, requireArtifactSize, requireFrontendSlot, requireHealthyTarget, requireMatch, stageDocument, waitForCommand } from "./stage-ec2-release.mjs"
import { publicEc2Origins, readEc2OriginJson, verifyEc2Origins } from "./verify-ec2-origins.mjs"

const operation = "ec2-activate-certified-release"
const activationDocument = {
  name: "Finnor-Activate-Certified-Release",
  source: new URL("../../infra/aws/finnor-ec2-activate.json", import.meta.url),
}
const commandPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

async function main() {
  const { env } = process
  const region = "us-east-1"
  const account = requireMatch(env.FINNOR_EC2_STAGE_ACCOUNT, /^147192460071$/, "Virginia production project")
  const instance = requireMatch(env.FINNOR_EC2_STAGE_INSTANCE, /^i-[0-9a-f]{17}$/, "Virginia instance")
  const stageVersion = requireMatch(env.FINNOR_EC2_STAGE_DOCUMENT_VERSION, /^[1-9]\d*$/, "SSM staging document version")
  const version = requireMatch(env.FINNOR_EC2_ACTIVATE_DOCUMENT_VERSION, /^[1-9]\d*$/, "SSM activation document version")
  const stageCommand = requireMatch(env.FINNOR_EC2_STAGE_COMMAND_ID, commandPattern, "staging command ID")
  const webSha256 = requireMatch(env.FINNOR_EC2_WEB_SHA256, /^[0-9a-f]{64}$/, "certified web SHA256")
  const imageId = requireMatch(env.FINNOR_RUNTIME_IMAGE_ID, /^sha256:[0-9a-f]{64}$/, "certified runtime image ID")
  const imageRepository = "ghcr.io/" + loadContract().canonicalGit.repository + "/runtime@"
  if (!env.FINNOR_RUNTIME_IMAGE_REF?.startsWith(imageRepository)) {
    throw new Error("Runtime image must come from the canonical release registry")
  }
  const imageDigest = requireMatch(env.FINNOR_RUNTIME_IMAGE_REF.slice(imageRepository.length), /^sha256:[0-9a-f]{64}$/, "certified runtime digest")
  const { commitSha } = await authorizeProductionMutation(operation)
  const plan = requireHealthyTarget(region, account, instance, { phase: "activate" })

  const contractSha256 = await digest(CONTRACT_PATH)
  const stage = await waitForCommand(region, instance, stageCommand, stageDocument.name, stageVersion)
  if (stage?.state !== "STAGED" || stage.commitSha !== commitSha ||
      !["promote", "current"].includes(stage.supplier?.phase) || !/^[0-9a-f]{24}$/.test(stage.supplier?.slot) ||
      stage.artifactSha256 !== webSha256 || stage.contractSha256 !== contractSha256) {
    throw new Error("The host did not stage the certified web release from this run")
  }
  requireArtifactSize(stage.artifactBytes, plan)
  const frontendSlot = requireFrontendSlot(stage, commitSha)
  const documentHash = pinnedDocument(region, version, activationDocument)
  const [mode, output, ...extra] = process.argv.slice(2)
  if (mode !== undefined) {
    if (mode !== "--preflight-only" || !output || extra.length) throw new Error("Invalid EC2 preflight arguments")
    writeFileSync(output, JSON.stringify({
      ok: true, target: "ec2", commitSha, remoteMain: commitSha, contractSha256,
      checkedAt: new Date().toISOString(), aws: { accountId: account, region, instance },
    }), { mode: 0o600, flag: "wx" })
    return
  }
  await authorizeProductionMutation(operation)
  const { Command } = aws(region, "ssm", "send-command", "--document-name", activationDocument.name,
    "--document-version", version, "--document-hash", documentHash, "--document-hash-type", "Sha256",
    "--instance-ids", instance, "--timeout-seconds", "120", "--parameters", JSON.stringify({
      CommitSha: [commitSha], ArtifactSha256: [webSha256], ImageDigest: [imageDigest], ImageId: [imageId],
      FrontendSha256: [frontendSlot.sha256], FrontendTreeSha256: [frontendSlot.treeSha256],
    }))
  const commandId = requireMatch(Command?.CommandId, commandPattern, "activation command ID")
  const migrationHead = loadContract().release.requiredMigrationHead
  const receipt = await waitForCommand(region, instance, commandId, activationDocument.name, version, 16 * 60_000, stdout => {
    let rollback
    try { rollback = JSON.parse(stdout) } catch { return }
    if (env.GITHUB_OUTPUT && rollback?.schema === "finnor.ec2-traffic-receipt.v1" && rollback.state === "reverted" &&
        rollback.attemptedCommitSha === commitSha && /^[0-9a-f]{40}$/.test(rollback.commitSha) &&
        rollback.commitSha !== commitSha && rollback.migrationHead === migrationHead) {
      const priorCompatible = { commitSha: rollback.commitSha, migrationHead }
      appendFileSync(env.GITHUB_OUTPUT, "delivery_readback=" + JSON.stringify({ priorCompatible }) + "\n")
    }
  })
  if (receipt?.schema !== "finnor.ec2-traffic-receipt.v1" || receipt.state !== "active" ||
      receipt.commitSha !== commitSha || receipt.webSha256 !== webSha256 ||
      receipt.imageDigest !== imageDigest || receipt.imageId !== imageId ||
      receipt.frontendTreeSha256 !== frontendSlot.treeSha256 ||
      receipt.migrationHead !== migrationHead) {
    throw new Error("The host did not activate the same certified release and schema")
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "delivery_readback=" + JSON.stringify(receipt.observed ?? null) + "\n")
  await verifyEc2Origins(commitSha, readEc2OriginJson(publicEc2Origins()),
    { certified: true, ec2AiCapacity: loadContract().release.ec2AiCapacity })
  console.log(JSON.stringify({ ...receipt, instance, commandId }))
}

await main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
