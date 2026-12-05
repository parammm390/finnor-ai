import { COMPUTE_CLASSES } from "./compute-plane-policy.mjs"

function isHeartbeatCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function evaluateProductionReadiness({ responseOk, status, body, expectedSha, expectedMigrationHead }) {
  const authority = body?.checks?.productAuthority?.detail
  const release = body?.checks?.runtimeRelease?.detail
  const provenance = body?.provenance
  const workerCounts = body?.checks?.workerFleet?.detail?.computeClassCounts
  const secrets = body?.checks?.secrets
  const modelRoutes = body?.checks?.modelRoutes

  const checks = {
    http: responseOk === true,
    ready: body?.ok === true,
    finalPeGateRequired: authority?.finalPeGateRequired === true,
    authorityState: authority?.state === "water_retired",
    activeProductVertical: authority?.activeProductVertical === "private_equity",
    authorityCheck: body?.checks?.productAuthority?.ok === true,
    runtimeEpoch: body?.checks?.runtimeEpoch?.ok === true,
    runtimeRelease: body?.checks?.runtimeRelease?.ok === true,
    expectedRelease: release?.expectedReleaseSha === expectedSha,
    provenanceRelease: provenance?.commitSha === expectedSha && provenance?.traceable === true,
    migration: body?.checks?.migrations?.ok === true
      && (expectedMigrationHead === undefined || body.checks.migrations.detail === expectedMigrationHead),
    workerFleet: body?.checks?.workerFleet?.ok === true
      && COMPUTE_CLASSES.every((workload) => Number.isInteger(workerCounts?.[workload]) && workerCounts[workload] > 0),
    managedSecrets: secrets?.ok === true && ["aws-secrets-manager", "mounted-files"].includes(secrets.detail),
    modelRoutes: modelRoutes?.ok === true && modelRoutes?.detail?.configured === true,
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
  ]
  const releaseShas = Array.isArray(release?.releaseShas) ? release.releaseShas : []
  const mixedReleaseRuntimes = release?.mixedRuntimes
  const mixedMigrationRuntimes = release?.mixedMigrationRuntimes
  const retryable = !ok
    && status === 503
    && stableChecks.every(Boolean)
    && checks.runtimeRelease === false
    && releaseShas.includes(expectedSha)
    && isHeartbeatCount(mixedReleaseRuntimes)
    && isHeartbeatCount(mixedMigrationRuntimes)
    && (mixedReleaseRuntimes > 0 || mixedMigrationRuntimes > 0)
    && release?.incompatibleProtocolRuntimes === 0

  return { ok, retryable, checks, authority, release, provenance }
}
