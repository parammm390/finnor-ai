import {
  CURRENT_MIGRATION_HEAD,
  getPool,
  PHASE5_CUTOVER_PROTOCOL,
  readProductRuntimeAuthoritySnapshot,
  recordCutoverCompatibleHeartbeat,
  type ProductRuntimeAuthoritySnapshot,
} from "@finnor/db";
import { ensureSecretsLoaded, secretProviderStatus } from "@finnor/security";
import { verifyLLMReadiness } from "@finnor/tools/llm";
import { productionAiCapacityDisabled } from "../../../lib/ai-capacity";
import { evaluateFinalPeReadiness, explicitDeploymentEnvironment } from "../../../lib/product-readiness";
import { getReleaseMetadata } from "../../../lib/release";
import { readWorkerFleetReadiness, type WorkerFleetReadiness } from "../../../lib/worker-readiness";

type ReadinessCheck = { ok: boolean; state?: "disabled"; detail?: unknown };

/** Dependency readiness, deliberately separate from /api/health liveness. Optional
 * provider connections are tenant-level degradation and never make the whole API
 * unready; Postgres, migrations, current workers, platform model routes, and the
 * configured secret backend are process-level dependencies. */
export async function GET(): Promise<Response> {
  const checks: Record<string, ReadinessCheck> = {};
  const aiDisabled = productionAiCapacityDisabled();
  const release = getReleaseMetadata("finnor-api");
  const expectedReleaseSha = release.traceable ? release.commitSha : null;
  let authority: ProductRuntimeAuthoritySnapshot | null = null;
  let fleet: WorkerFleetReadiness | null = null;

  try {
    await ensureSecretsLoaded();
    const status = secretProviderStatus();
    checks.secrets = {
      ok: status.loaded && (process.env.NODE_ENV !== "production" || status.provider !== "env"),
      detail: status.provider,
    };
    if (!aiDisabled && explicitDeploymentEnvironment() === "production") {
      const modelRoutes = await verifyLLMReadiness();
      const providerProfile = process.env.FINNOR_LLM_TRANSPORT === "bedrock-mantle"
        ? "bedrock-mantle"
        : process.env.AWS_BEDROCK_AUTH_MODE === "iam" ? "bedrock-iam" : "other";
      checks.modelRoutes = { ok: modelRoutes.configured, detail: { ...modelRoutes, providerProfile } };
    }
  } catch {
    checks.secrets = { ok: false, detail: "unavailable" };
  }

  try {
    authority = await readProductRuntimeAuthoritySnapshot();
    checks.database = { ok: true };
  } catch {
    checks.database = { ok: false, detail: "unavailable" };
  }

  if (
    authority
    && authority.epoch >= PHASE5_CUTOVER_PROTOCOL
    && authority.minimumCutoverProtocol >= PHASE5_CUTOVER_PROTOCOL
    && authority.activeProductVertical === "private_equity"
    && ["preparing", "water_intake_frozen", "water_retired"].includes(authority.state)
  ) {
    try {
      await recordCutoverCompatibleHeartbeat({
        service: "api",
        instanceId: process.env.VERCEL_DEPLOYMENT_ID ?? process.env.FINNOR_API_INSTANCE_ID ?? `api:${process.pid}`,
        releaseSha: release.commitSha,
        buildId: release.buildId,
        version: release.version,
        releaseSource: release.source,
        coreCertificationId: release.coreCertificationId,
        migrationHead: CURRENT_MIGRATION_HEAD,
        deploymentId: release.deploymentId,
        capabilities: ["api", "private-equity", "historical-read"],
        environment: release.environment,
      });
      checks.runtimeHeartbeat = { ok: true };
    } catch {
      checks.runtimeHeartbeat = { ok: false, detail: "unavailable" };
    }
  } else {
    checks.runtimeHeartbeat = { ok: false, detail: "product authority is not executable" };
  }

  if (checks.database.ok) {
    try {
      fleet = await readWorkerFleetReadiness(expectedReleaseSha);
      checks.migrations = { ok: fleet.migrationHead === CURRENT_MIGRATION_HEAD, detail: fleet.migrationHead ?? "none" };
      checks.workerFleet = {
        ok: fleet.computeCutoverState === "authoritative"
          ? fleet.computeReady === true
          : (fleet.legacyCompatibleWorkers ?? 0) > 0 || fleet.computeReady === true,
        detail: { compatibleWorkers: fleet.healthyWorkers, freshRuntimes: fleet.freshRuntimes,
          legacyCompatibleWorkers: fleet.legacyCompatibleWorkers,
          computeCutoverState: fleet.computeCutoverState, computeClassCounts: fleet.computeClassCounts,
          computePlacements: fleet.computePlacements, oldestComputeHeartbeatAt: fleet.oldestComputeHeartbeatAt },
      };
    } catch {
      checks.migrations = { ok: false, detail: "unknown" };
      checks.workerFleet = { ok: false, detail: { compatibleWorkers: 0, freshRuntimes: 0 } };
    }
  } else {
    checks.migrations = { ok: false, detail: "unknown" };
    checks.workerFleet = { ok: false, detail: { compatibleWorkers: 0, freshRuntimes: 0 } };
  }

  if (!aiDisabled && process.env.FINNOR_LLM_TRANSPORT === "bedrock-mantle" && checks.database.ok) {
    try {
      const { rows: [ledger] } = await getPool().query(`
        SELECT (SELECT max(name COLLATE "C") FROM finnor_os._migrations) AS head,
          count(*) = 2 AND bool_and(
            has_table_privilege(oid,'finnor_os._migrations','SELECT')
            AND NOT has_table_privilege(oid,'finnor_os._migrations','INSERT,UPDATE,DELETE,TRUNCATE')
            AND NOT has_any_column_privilege(oid,'finnor_os._migrations','INSERT,UPDATE')
          ) AS restricted
        FROM pg_roles WHERE rolname IN ('finnor_app','finnor_worker')`);
      checks.migrationLedgerAcl = { ok: ledger?.restricted === true && ledger.head === CURRENT_MIGRATION_HEAD, detail: ledger };
    } catch {
      checks.migrationLedgerAcl = { ok: false, detail: "unavailable" };
    }
  }

  const finalPe = evaluateFinalPeReadiness({
    explicitEnvironment: explicitDeploymentEnvironment(),
    authority,
    fleet,
    expectedReleaseSha,
    releaseTraceable: release.traceable,
  });
  checks.productAuthority = {
    ok: finalPe.productAuthority,
    detail: {
      state: authority?.state ?? null,
      activeProductVertical: authority?.activeProductVertical ?? null,
      epoch: authority?.epoch ?? null,
      minimumCutoverProtocol: authority?.minimumCutoverProtocol ?? null,
      waterIntakeFrozenAt: authority?.waterIntakeFrozenAt ?? null,
      waterRetiredAt: authority?.waterRetiredAt ?? null,
      finalPeGateRequired: finalPe.finalPeGateRequired,
    },
  };
  checks.runtimeEpoch = {
    ok: finalPe.runtimeEpoch,
    detail: {
      productEpochs: fleet?.productEpochs ?? [],
      mixedRuntimes: fleet?.mixedProductEpochRuntimes ?? null,
      expectedEpoch: authority?.epoch ?? null,
    },
  };
  checks.runtimeRelease = {
    ok: finalPe.runtimeRelease,
    detail: {
      releaseShas: fleet?.releaseShas ?? [],
      mixedRuntimes: fleet?.mixedReleaseRuntimes ?? null,
      mixedMigrationRuntimes: fleet?.mixedMigrationRuntimes ?? null,
      incompatibleProtocolRuntimes: fleet?.incompatibleProtocolRuntimes ?? null,
      expectedReleaseSha,
    },
  };

  if (aiDisabled) {
    checks.modelRoutes = { ok: false, state: "disabled" };
    checks.workerFleet = { ok: false, state: "disabled" };
  }
  const ok = Object.values(checks).every((check) => check.ok);
  const state = aiDisabled
    ? Object.values(checks).every((check) => check.ok || check.state === "disabled")
      ? "degraded-ai-disabled" : "not-ready"
    : undefined;
  return Response.json(
    { ok, state, service: "finnor-api", checks, provenance: release },
    { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } },
  );
}
