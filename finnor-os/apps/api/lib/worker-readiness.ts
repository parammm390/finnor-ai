import { CURRENT_MIGRATION_HEAD, PHASE5_CUTOVER_PROTOCOL, getPool } from "@finnor/db";

export interface WorkerFleetReadiness {
  migrationHead: string | null;
  healthyWorkers: number;
  legacyCompatibleWorkers?: number;
  computeCutoverState?: "preparing" | "authoritative";
  computeClassCounts?: Record<"REALTIME" | "INTERACTIVE" | "BACKGROUND" | "HEAVY", number>;
  computePlacements?: string[];
  oldestComputeHeartbeatAt?: string | null;
  computeReady?: boolean;
  freshRuntimes: number;
  releaseShas: string[];
  productEpochs: number[];
  mixedReleaseRuntimes: number;
  mixedProductEpochRuntimes: number;
  mixedMigrationRuntimes: number;
  incompatibleProtocolRuntimes: number;
}

const CUTOVER_RUNTIME_SERVICES = ["api", "worker", "orchestrator", "supplier-canary", "scheduler-owner", "compute-realtime", "compute-interactive", "compute-background", "compute-heavy"] as const;

/** The API and worker use one release/migration identity for readiness. */
export async function readWorkerFleetReadiness(expectedReleaseSha = process.env.FINNOR_COMMIT_SHA?.trim() || null): Promise<WorkerFleetReadiness> {
  const result = await getPool().query<{
    migration_head: string | null;
    compute_cutover_state: "preparing" | "authoritative";
    healthy_workers: number;
    legacy_compatible_workers: number;
    realtime_workers: number;
    interactive_workers: number;
    background_workers: number;
    heavy_workers: number;
    compute_placements: string[] | null;
    oldest_compute_heartbeat_at: Date | null;
    fresh_runtimes: number;
    release_shas: string[] | null;
    product_epochs: number[] | null;
    mixed_release_runtimes: number;
    mixed_product_epoch_runtimes: number;
    mixed_migration_runtimes: number;
    incompatible_protocol_runtimes: number;
  }>(
    `WITH authority AS (
       SELECT epoch,minimum_cutover_protocol
         FROM finnor_os.product_runtime_authority
        WHERE authority_key='product'
     ), compute_cutover AS (
       SELECT state FROM finnor_os.compute_plane_cutover WHERE singleton=true
     ), fresh AS (
       SELECT h.*
         FROM finnor_os.service_release_heartbeats h
        WHERE h.service=ANY($4::text[])
          AND h.last_beat_at>now()-interval '90 seconds'
     )
     SELECT
       (SELECT max(name COLLATE "C") FROM finnor_os._migrations) AS migration_head,
       (SELECT state FROM compute_cutover) AS compute_cutover_state,
       count(*) FILTER (
         WHERE ((SELECT state FROM compute_cutover)='preparing' AND service='worker'
             OR (SELECT state FROM compute_cutover)='authoritative' AND service IN ('compute-realtime','compute-interactive','compute-background','compute-heavy'))
           AND migration_head=$1
           AND ($2::text IS NULL OR release_sha=$2)
           AND cutover_protocol>=greatest($3,(SELECT minimum_cutover_protocol FROM authority))
           AND product_epoch=(SELECT epoch FROM authority)
       )::int AS healthy_workers,
       count(*) FILTER (WHERE service='worker'
         AND migration_head>='0137_scope2_durable_runtime.sql'
         AND product_epoch=(SELECT epoch FROM authority)
         AND cutover_protocol>=greatest($3,(SELECT minimum_cutover_protocol FROM authority)))::int AS legacy_compatible_workers,
       count(*) FILTER (WHERE service='compute-realtime' AND migration_head=$1
         AND ($2::text IS NULL OR release_sha=$2) AND product_epoch=(SELECT epoch FROM authority)
         AND cutover_protocol>=greatest($3,(SELECT minimum_cutover_protocol FROM authority)))::int AS realtime_workers,
       count(*) FILTER (WHERE service='compute-interactive' AND migration_head=$1
         AND ($2::text IS NULL OR release_sha=$2) AND product_epoch=(SELECT epoch FROM authority)
         AND cutover_protocol>=greatest($3,(SELECT minimum_cutover_protocol FROM authority)))::int AS interactive_workers,
       count(*) FILTER (WHERE service='compute-background' AND migration_head=$1
         AND ($2::text IS NULL OR release_sha=$2) AND product_epoch=(SELECT epoch FROM authority)
         AND cutover_protocol>=greatest($3,(SELECT minimum_cutover_protocol FROM authority)))::int AS background_workers,
       count(*) FILTER (WHERE service='compute-heavy' AND migration_head=$1
         AND ($2::text IS NULL OR release_sha=$2) AND product_epoch=(SELECT epoch FROM authority)
         AND cutover_protocol>=greatest($3,(SELECT minimum_cutover_protocol FROM authority)))::int AS heavy_workers,
       array_agg(DISTINCT CASE
         WHEN instance_id LIKE 'ec2:%' THEN substring(instance_id from '^ec2:[^:]+:[^:]+:[^:]+')
         WHEN instance_id LIKE 'ecs:arn:aws:ecs:%' THEN
           'ecs:' || split_part(instance_id, ':', 5) || ':' || split_part(instance_id, ':', 6)
         ELSE 'unknown' END)
         FILTER (WHERE service IN ('compute-realtime','compute-interactive','compute-background','compute-heavy')) AS compute_placements,
       min(last_beat_at) FILTER (WHERE service IN ('compute-realtime','compute-interactive','compute-background','compute-heavy'))
         AS oldest_compute_heartbeat_at,
       count(*)::int AS fresh_runtimes,
       coalesce(array_agg(DISTINCT release_sha ORDER BY release_sha)
         FILTER (WHERE release_sha IS NOT NULL),ARRAY[]::text[]) AS release_shas,
       coalesce(array_agg(DISTINCT product_epoch ORDER BY product_epoch)
         FILTER (WHERE product_epoch IS NOT NULL),ARRAY[]::integer[]) AS product_epochs,
       count(*) FILTER (WHERE $2::text IS NOT NULL AND release_sha IS DISTINCT FROM $2)::int AS mixed_release_runtimes,
       count(*) FILTER (WHERE product_epoch IS DISTINCT FROM (SELECT epoch FROM authority))::int AS mixed_product_epoch_runtimes,
       count(*) FILTER (WHERE migration_head IS DISTINCT FROM $1)::int AS mixed_migration_runtimes,
       count(*) FILTER (
         WHERE cutover_protocol<greatest($3,coalesce((SELECT minimum_cutover_protocol FROM authority),$3))
       )::int AS incompatible_protocol_runtimes
       FROM fresh`,
    [CURRENT_MIGRATION_HEAD, expectedReleaseSha, PHASE5_CUTOVER_PROTOCOL, CUTOVER_RUNTIME_SERVICES],
  );
  const row = result.rows[0];
  const computeClassCounts = {
    REALTIME: Number(row?.realtime_workers ?? 0),
    INTERACTIVE: Number(row?.interactive_workers ?? 0),
    BACKGROUND: Number(row?.background_workers ?? 0),
    HEAVY: Number(row?.heavy_workers ?? 0),
  };
  return {
    migrationHead: row?.migration_head ?? null,
    healthyWorkers: Number(row?.healthy_workers ?? 0),
    legacyCompatibleWorkers: Number(row?.legacy_compatible_workers ?? 0),
    computeCutoverState: row?.compute_cutover_state ?? "preparing",
    computeClassCounts,
    computePlacements: row?.compute_placements ?? [],
    oldestComputeHeartbeatAt: row?.oldest_compute_heartbeat_at?.toISOString() ?? null,
    computeReady: Object.values(computeClassCounts).every((count) => count >= 1),
    freshRuntimes: Number(row?.fresh_runtimes ?? 0),
    releaseShas: row?.release_shas ?? [],
    productEpochs: (row?.product_epochs ?? []).map(Number),
    mixedReleaseRuntimes: Number(row?.mixed_release_runtimes ?? 0),
    mixedProductEpochRuntimes: Number(row?.mixed_product_epoch_runtimes ?? 0),
    mixedMigrationRuntimes: Number(row?.mixed_migration_runtimes ?? 0),
    incompatibleProtocolRuntimes: Number(row?.incompatible_protocol_runtimes ?? 0),
  };
}

function workerUnavailable(message: string): Error & { status: number; code: string } {
  const error = new Error(message) as Error & { status: number; code: string };
  error.status = 503;
  error.code = "worker_fleet_unavailable";
  return error;
}

/** Admit Work only when the worker that takes its first queued step is available. */
export async function requireInteractiveWorkerReady(): Promise<void> {
  let readiness: WorkerFleetReadiness;
  try {
    readiness = await readWorkerFleetReadiness();
  } catch {
    throw workerUnavailable("Interactive worker readiness could not be verified");
  }
  const eligible = readiness.computeCutoverState === "authoritative"
    ? (readiness.computeClassCounts?.INTERACTIVE ?? 0) >= 1
    : (readiness.legacyCompatibleWorkers ?? 0) >= 1;
  if (readiness.migrationHead !== CURRENT_MIGRATION_HEAD || !eligible) {
    throw workerUnavailable(
      "FINNOR cannot start this work because its interactive workers are unavailable. Try again when they recover.",
    );
  }
}
