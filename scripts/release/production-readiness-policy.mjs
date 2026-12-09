import { COMPUTE_CLASSES } from "./compute-plane-policy.mjs"

export function observedRuntimeReadiness(body, status, observedAt) {
  const { provenance, checks } = body ?? {}
  if (provenance?.service !== "finnor-api" || provenance?.environment !== "production" ||
      provenance?.traceable !== true || provenance?.source !== "github-actions") return null
  const fleet = checks?.workerFleet?.detail
  const release = checks?.runtimeRelease?.detail
  const provider = checks?.modelRoutes?.detail
  return {
    observedAt,
    commitSha: provenance.commitSha,
    deploymentId: provenance.deploymentId,
    apiReady: status === 200 && body.ok === true,
    workerReady: status === 200 && checks?.workerFleet?.ok === true && checks?.runtimeRelease?.ok === true &&
      release?.releaseShas?.length === 1 && release.releaseShas[0] === provenance.commitSha &&
      COMPUTE_CLASSES.every(name => Number.isInteger(fleet?.computeClassCounts?.[name]) && fleet.computeClassCounts[name] > 0),
    workerPlacement: fleet?.computePlacements?.length === 1 ? fleet.computePlacements[0] : null,
    oldestComputeHeartbeatAt: fleet?.oldestComputeHeartbeatAt ?? null,
    migrationHead: checks?.migrations?.detail ?? null,
    policyReady: checks?.migrations?.ok === true && checks?.productAuthority?.ok === true &&
      checks?.productAuthority?.detail?.finalPeGateRequired === true &&
      checks?.runtimeEpoch?.ok === true,
    providerProfile: provider?.providerProfile ?? null,
    providerReady: checks?.modelRoutes?.ok === true && provider?.configured === true &&
      (provider?.providerProfile !== "bedrock-mantle" ||
        Array.isArray(provider.mantleModels) && provider.mantleModels.length > 0 &&
        provider.mantleModels.every(model => model?.ok === true)),
  }
}

const ledgerTransitionSha = "f572d3e185d95c6ff15603e307ba4ce090cea16d"
const ledgerTransitionHead = "postz_zzzzzzz_migration_ledger_runtime_acl.sql"

export function evaluateProductionReadiness({ responseOk, status, body, expectedSha, expectedMigrationHead, ec2AiCapacity, bootstrapRollback = false, rollbackLedgerProof }) {
  const authority = body?.checks?.productAuthority?.detail
  const release = body?.checks?.runtimeRelease?.detail
  const provenance = body?.provenance
  const workerCounts = body?.checks?.workerFleet?.detail?.computeClassCounts
  const secrets = body?.checks?.secrets
  const modelRoutes = body?.checks?.modelRoutes
  const workerFleet = body?.checks?.workerFleet
  const aiDisabled = ec2AiCapacity === "disabled"
  const marksDisabled = check => check?.ok === false && check.state === "disabled"
  const transition = aiDisabled && !bootstrapRollback && expectedSha === ledgerTransitionSha
    && expectedMigrationHead === ledgerTransitionHead && rollbackLedgerProof?.head === ledgerTransitionHead
    && rollbackLedgerProof?.restricted === true && body?.checks?.migrations?.ok === false
    && body.checks.migrations.detail === ledgerTransitionHead && body.state === "not-ready"
    && Object.entries(body.checks).every(([name, check]) => name === "migrations" || check?.ok === true
      || (["modelRoutes", "workerFleet"].includes(name) && marksDisabled(check)))
  const degraded = body?.ok === false && (bootstrapRollback
    ? body?.state === undefined : body?.state === "degraded-ai-disabled" || transition)
  const shortSha = expectedSha?.slice(0, 12)

  const checks = {
    http: aiDisabled ? responseOk === false && status === 503 : responseOk === true,
    ready: aiDisabled ? degraded : body?.ok === true,
    finalPeGateRequired: authority?.finalPeGateRequired === true,
    authorityState: authority?.state === "water_retired",
    activeProductVertical: authority?.activeProductVertical === "private_equity",
    authorityCheck: body?.checks?.productAuthority?.ok === true,
    runtimeEpoch: body?.checks?.runtimeEpoch?.ok === true,
    runtimeRelease: body?.checks?.runtimeRelease?.ok === true,
    expectedRelease: release?.expectedReleaseSha === expectedSha,
    provenanceRelease: provenance?.commitSha === expectedSha && provenance?.traceable === true,
    migration: (body?.checks?.migrations?.ok === true || transition)
      && (expectedMigrationHead === undefined || body.checks.migrations.detail === expectedMigrationHead),
    workerFleet: aiDisabled ? (bootstrapRollback
      ? workerFleet?.ok === false && COMPUTE_CLASSES.every(workload => workerCounts?.[workload] === 0)
      : marksDisabled(workerFleet)) : workerFleet?.ok === true
      && COMPUTE_CLASSES.every((workload) => Number.isInteger(workerCounts?.[workload]) && workerCounts[workload] > 0),
    managedSecrets: secrets?.ok === true && ["aws-secrets-manager", "mounted-files"].includes(secrets.detail),
    modelRoutes: aiDisabled ? (bootstrapRollback
      ? modelRoutes?.ok === false && modelRoutes.detail?.configured === false
      : marksDisabled(modelRoutes)) : modelRoutes?.ok === true && modelRoutes?.detail?.configured === true,
    ...(aiDisabled ? {
      database: body?.checks?.database?.ok === true,
      runtimeHeartbeat: body?.checks?.runtimeHeartbeat?.ok === true,
      exactMigrationHead: typeof expectedMigrationHead === "string" && body?.checks?.migrations?.detail === expectedMigrationHead,
      certifiedBuild: provenance?.service === "finnor-api" && provenance.environment === "production"
        && provenance.source === (bootstrapRollback ? "aws-bootstrap-uncertified" : "github-actions")
        && provenance.buildId === `finnor-${shortSha}`
        && provenance.version === `0.1.0+${shortSha}`,
    } : {}),
  }
  const ok = Object.values(checks).every(Boolean)
  const stableChecks = [
    checks.finalPeGateRequired,
    checks.authorityState,
    checks.activeProductVertical,
    checks.authorityCheck,
    checks.runtimeEpoch,
    checks.expectedRelease,
    checks.provenanceRelease,
    checks.migration,
    checks.workerFleet,
    checks.managedSecrets,
    checks.modelRoutes,
    ...(aiDisabled ? [checks.database, checks.runtimeHeartbeat, checks.exactMigrationHead, checks.certifiedBuild] : []),
  ]
  const releaseShas = Array.isArray(release?.releaseShas) ? release.releaseShas : []
  const mixedReleaseRuntimes = release?.mixedRuntimes
  const mixedMigrationRuntimes = release?.mixedMigrationRuntimes
  const incompatibleProtocolRuntimes = release?.incompatibleProtocolRuntimes
  const hasCompleteFleetCounts = [mixedReleaseRuntimes, mixedMigrationRuntimes, incompatibleProtocolRuntimes]
    .every(count => Number.isSafeInteger(count) && count >= 0)
  const retryable = !ok
    && status === 503
    && stableChecks.every(Boolean)
    && (!aiDisabled || (body?.ok === false && body?.state === "not-ready" && !bootstrapRollback))
    && body?.checks?.runtimeRelease?.ok === false
    && releaseShas.includes(expectedSha)
    && hasCompleteFleetCounts
    && (mixedReleaseRuntimes > 0 || mixedMigrationRuntimes > 0)
    && incompatibleProtocolRuntimes === 0

  return { ok, retryable, checks, authority, release, provenance }
}
