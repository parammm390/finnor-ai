import type pg from "pg";
import { createHash } from "node:crypto";
import {
  COMPUTE_CLASS_SCALE_TARGETS,
  COMPUTE_CUTOVER_EPOCH,
  contractsForClass,
  type WorkloadClass,
} from "./compute-contract";

export const TELEMETRY_MAX_DUE_ROWS = 4_096;
export const TELEMETRY_PROOF_MAX_AGE_MS = 5_000;

export interface ComputeTelemetryInputs {
  workloadClass: WorkloadClass;
  eligibleQueued: number;
  oldestEligibleAgeSeconds: number;
  runningJobs: number;
  activeSseConnections: number;
  freshRunningTasks: number;
}

export interface ComputeTelemetrySnapshot extends ComputeTelemetryInputs {
  backlogPerTask: number;
  scalePressure: number;
  /** The exact PostgreSQL source cut, including microseconds, not Node's clock. */
  observedAt: string;
  proof: {
    version: 1;
    source: "maintained" | "canonical-reconciled";
    generation: string;
    validUntil: string;
    validForMs: number;
    promotedJobRows: number;
    /** Positive connection evidence outside release-qualified ready capacity.
     * Readiness expiry is not proof that a socket disconnected. */
    unqualifiedSseConnections: number;
  };
}

export interface ComputeTelemetryRequest {
  workloadClass: WorkloadClass;
  releaseSha: string;
  migrationHead: string;
}

export function deriveComputeScalePressure(input: ComputeTelemetryInputs): {
  backlogPerTask: number; scalePressure: number;
} {
  const backlogPerTask = input.eligibleQueued / Math.max(1, input.freshRunningTasks);
  const target = COMPUTE_CLASS_SCALE_TARGETS[input.workloadClass];
  return {
    backlogPerTask,
    scalePressure: Math.max(
      input.oldestEligibleAgeSeconds / target.ageSeconds,
      backlogPerTask / target.backlogPerTask,
      input.freshRunningTasks === 0 && input.eligibleQueued > 0 ? 2 : 0,
      input.runningJobs > 0 || input.activeSseConnections > 0 ? 1 : 0,
    ),
  };
}

/** Frozen canonical predicates from the original collector. The sixth argument
 * replaces now() with an exact source cut so an independent query can compare
 * both implementations inside ONE PostgreSQL snapshot. It does not consult any
 * maintained table, trigger output, sequence or publisher-local cache. */
export const CANONICAL_COMPUTE_TELEMETRY_SQL = `
  WITH supported AS (
    SELECT type, "protocolVersion" AS protocol_version
      FROM jsonb_to_recordset($2::jsonb) AS row(type text,"protocolVersion" integer)
  ), eligible AS (
    SELECT j.run_at FROM jobs j JOIN supported s
      ON s.type=j.type AND s.protocol_version=j.protocol_version
     WHERE j.workload_class=$1 AND j.status='queued' AND j.run_at<=$6::timestamptz
       AND j.tenant_key<>'__missing_tenant__' AND j.required_compute_epoch<=$5
       AND EXISTS (SELECT 1 FROM compute_plane_cutover WHERE singleton=true AND state='authoritative')
  ), active AS (
    SELECT count(*) AS running FROM jobs WHERE workload_class=$1 AND status='running'
  ), capacity AS (
    SELECT w.meta FROM service_release_heartbeats h
      JOIN worker_heartbeat w ON w.id=h.instance_id
     WHERE h.service='compute-'||lower($1) AND h.release_sha=$3
       AND h.migration_head=$4 AND h.last_beat_at>$6::timestamptz-interval '45 seconds'
       AND w.last_beat_at>$6::timestamptz-interval '45 seconds'
       AND w.meta->>'serviceClass'=$1 AND w.meta->>'draining'='false'
       AND w.meta->>'taskArn' IS NOT NULL
  ), connections AS (
    SELECT coalesce(sum(CASE WHEN jsonb_typeof(meta->'activeSseConnections')='number'
      THEN (meta->>'activeSseConnections')::int ELSE 0 END),0) AS active_connections
      FROM capacity WHERE $1='REALTIME'
  )
  SELECT (SELECT count(*) FROM eligible)::text AS queued,
         (SELECT greatest(0,extract(epoch FROM $6::timestamptz-min(run_at))) FROM eligible)::text AS oldest_age,
         (SELECT running FROM active)::text AS running,
         (SELECT count(*) FROM capacity)::text AS task_count,
         (SELECT active_connections FROM connections)::text AS active_connections`;

/** Only the bounded contribution keys are read here; due work has already
 * advanced through the canonical time index in the transition owner.
 * Heartbeat evidence is deliberately read at this snapshot, not cached across
 * releases, drains, reconnects or the strict 45-second readiness boundary. */
export const MAINTAINED_COMPUTE_TELEMETRY_SQL = `
  WITH supported AS (
    SELECT type, "protocolVersion" AS protocol_version
      FROM jsonb_to_recordset($2::jsonb) AS row(type text,"protocolVersion" integer)
  ), eligible AS (
    SELECT coalesce(sum(r.eligible_queued),0) AS queued,min(r.oldest_run_at) AS oldest,
           min(r.next_due_at) AS next_due_at
      FROM compute_telemetry_job_rollups r JOIN supported s
        ON s.type=r.job_type AND s.protocol_version=r.protocol_version
     WHERE r.workload_class=$1 AND r.required_compute_epoch<=$5
       AND EXISTS (SELECT 1 FROM compute_plane_cutover WHERE singleton=true AND state='authoritative')
  ), active AS (
    SELECT coalesce(sum(running_jobs),0) AS running FROM compute_telemetry_job_rollups
     WHERE workload_class=$1
  ), capacity AS MATERIALIZED (
    SELECT w.id,w.meta,least(h.last_beat_at,w.last_beat_at)+interval '45 seconds' AS expires_at
      FROM service_release_heartbeats h JOIN worker_heartbeat w ON w.id=h.instance_id
     WHERE h.service='compute-'||lower($1) AND h.release_sha=$3 AND h.migration_head=$4
       AND h.last_beat_at>$6::timestamptz-interval '45 seconds'
       AND w.last_beat_at>$6::timestamptz-interval '45 seconds'
       AND w.meta->>'serviceClass'=$1 AND w.meta->>'draining'='false'
       AND w.meta->>'taskArn' IS NOT NULL
  ), connections AS (
    SELECT coalesce(sum(CASE WHEN jsonb_typeof(meta->'activeSseConnections')='number'
      THEN (meta->>'activeSseConnections')::int ELSE 0 END),0) AS active_connections
      FROM capacity WHERE $1='REALTIME'
  ), unqualified_connections AS (
    SELECT coalesce(sum((w.meta->>'activeSseConnections')::numeric),0) AS connections
      FROM worker_heartbeat w
     WHERE $1='REALTIME' AND w.meta->>'serviceClass'='REALTIME'
       AND CASE WHEN jsonb_typeof(w.meta->'activeSseConnections')='number'
           THEN (w.meta->>'activeSseConnections')::numeric>0 ELSE false END
       AND NOT EXISTS (SELECT 1 FROM capacity c WHERE c.id=w.id)
  ), continuity AS (
    SELECT count(*)=4 AND bool_and(initialized AND format_version=1 AND eligible_through=$6::timestamptz)
             AND min(generation)=max(generation) AS proven,
           min(generation)::text AS generation
      FROM compute_telemetry_shards WHERE workload_class=$1
  ), boundary AS (
    SELECT least($6::timestamptz+interval '5 seconds',
      (SELECT min(expires_at) FROM capacity),
      (SELECT next_due_at FROM eligible)) AS valid_until
  )
  SELECT (SELECT queued FROM eligible)::text AS queued,
         (SELECT greatest(0,extract(epoch FROM $6::timestamptz-oldest)) FROM eligible)::text AS oldest_age,
         (SELECT running FROM active)::text AS running,
         (SELECT count(*) FROM capacity)::text AS task_count,
         (SELECT active_connections FROM connections)::text AS active_connections,
         (SELECT connections FROM unqualified_connections)::text AS unqualified_connections,
         (SELECT proven FROM continuity) AS proven,
         (SELECT generation FROM continuity) AS generation,
         to_char($6::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
         (SELECT to_char(valid_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM boundary) AS valid_until,
         (SELECT (extract(epoch FROM valid_until-$6::timestamptz)*1000)::text FROM boundary) AS valid_for_ms`;

// Cache the registered query program per backend. Bind the name to its bytes so
// a changed program cannot accidentally reuse a prepared statement after reload.
export const COMPUTE_TELEMETRY_QUERY_NAME = "compute_telemetry_"
  + createHash("sha256").update(MAINTAINED_COMPUTE_TELEMETRY_SQL).digest("hex").slice(0, 20);

export interface ComputeTelemetryRow {
  queued: string;
  oldest_age: string | null;
  running: string;
  task_count: string;
  active_connections: string;
  unqualified_connections: string;
  proven: boolean;
  generation: string;
  observed_at: string;
  valid_until: string;
  valid_for_ms: string;
}

export class ComputeTelemetryContinuityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComputeTelemetryContinuityError";
  }
}

export class ComputeTelemetryUnsafeScaleInError extends Error {
  constructor() {
    super("Realtime connection evidence outside ready capacity prevents safe scale-in");
    this.name = "ComputeTelemetryUnsafeScaleInError";
  }
}

/** A normal timed boundary crossed while collecting or fencing publication.
 * Retry from a fresh database cut; rebuilding the queue would add no evidence. */
export class ComputeTelemetryProofExpiredError extends Error {
  constructor() {
    super("Compute telemetry publisher lease or source proof expired");
    this.name = "ComputeTelemetryProofExpiredError";
  }
}

export function computeTelemetryQueryParameters(input: ComputeTelemetryRequest, cut: string): unknown[] {
  const compatibility = contractsForClass(input.workloadClass).flatMap(([type, contract]) =>
    contract.protocolVersions.map(protocolVersion => ({ type, protocolVersion })));
  return [input.workloadClass, JSON.stringify(compatibility), input.releaseSha,
    input.migrationHead, COMPUTE_CUTOVER_EPOCH, cut];
}

function count(value: string, label: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new ComputeTelemetryContinuityError(`Invalid compute telemetry ${label}`);
  }
  return result;
}

export function computeTelemetrySnapshotFromRow(
  workloadClass: WorkloadClass,
  row: ComputeTelemetryRow,
  promotedJobRows: number,
  source: ComputeTelemetrySnapshot["proof"]["source"] = "maintained",
): ComputeTelemetrySnapshot {
  if (!row.proven || !row.generation || !row.observed_at || !row.valid_until) {
    throw new ComputeTelemetryContinuityError("Compute telemetry continuity is not proven");
  }
  const inputs: ComputeTelemetryInputs = {
    workloadClass,
    eligibleQueued: count(row.queued, "eligible count"),
    oldestEligibleAgeSeconds: Number(row.oldest_age ?? 0),
    runningJobs: count(row.running, "running count"),
    activeSseConnections: count(row.active_connections, "connection count"),
    freshRunningTasks: count(row.task_count, "ready count"),
  };
  if (!Number.isFinite(inputs.oldestEligibleAgeSeconds) || inputs.oldestEligibleAgeSeconds < 0) {
    throw new ComputeTelemetryContinuityError("Invalid compute telemetry oldest age");
  }
  const validForMs = Number(row.valid_for_ms);
  if (!Number.isFinite(validForMs) || validForMs <= 0 || validForMs > TELEMETRY_PROOF_MAX_AGE_MS) {
    throw new ComputeTelemetryContinuityError("Invalid compute telemetry proof lifetime");
  }
  return {
    ...inputs,
    ...deriveComputeScalePressure(inputs),
    observedAt: row.observed_at,
    proof: {
      version: 1, source, generation: row.generation, validUntil: row.valid_until,
      validForMs, promotedJobRows,
      unqualifiedSseConnections: count(row.unqualified_connections, "unqualified connection evidence"),
    },
  };
}

/** The scalar inputs retain canonical semantics. A positive connection report
 * from an old/draining/stale worker cannot authorize ECS scale-in merely because
 * it no longer qualifies as ready capacity. Preserve the existing degraded
 * pressure=1 path until current zero/disconnect evidence resolves that unknown. */
export function assertComputeTelemetrySafeToPublish(snapshot: ComputeTelemetrySnapshot): void {
  if (snapshot.proof.unqualifiedSseConnections > 0 && snapshot.scalePressure < 1) {
    throw new ComputeTelemetryUnsafeScaleInError();
  }
}

function retryable(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return error instanceof ComputeTelemetryProofExpiredError || code === "40001" || code === "40P01";
}

function repairable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return error instanceof ComputeTelemetryContinuityError
    || /^COMPUTE_TELEMETRY_(CONTINUITY|DUE_BUDGET|CLOCK|CUT_REVERSED|SHARD|UNINITIALIZED)/.test(message);
}

/** pg.Pool's error listener covers idle clients. During a transaction, a
 * connection can die between queries and emit directly on the checked-out
 * client. Retain that failure instead of crashing the worker or accepting a
 * callback result after its transaction connection has been lost. */
function ownTelemetryClient(client: pg.PoolClient) {
  let failure: Error | undefined;
  const onError = (error: Error) => { failure ??= error; };
  client.on("error", onError);
  return {
    get failure() { return failure; },
    assertHealthy() { if (failure) throw failure; },
    observeQueryFailure(error: unknown) {
      // A fatal reply to an active query can reject its promise before the
      // subsequent socket event reaches onError. Discard that connection too.
      const details = error as { severity?: string; code?: string } | undefined;
      const code = typeof details?.code === "string" ? details.code : "";
      if (error instanceof Error && (details?.severity === "FATAL" || details?.severity === "PANIC"
          || code.startsWith("08"))) onError(error);
    },
    release() {
      // pg-pool synchronously restores its idle error listener at the start of
      // release. Hand it the failure first, then detach our scoped listener:
      // no listener gap, no listener retained on a reusable healthy connection.
      try { client.release(failure); }
      finally { client.removeListener("error", onError); }
    },
  };
}

/** Repair owns the jobs relation briefly so it cannot lose a concurrent commit.
 * It is bounded separately from publication and is explicitly charged by the
 * paired ledger. The original canonical query verifies the rebuilt result in
 * the same SQL statement snapshot before the repair transaction may commit. */
export async function reconcileComputeTelemetry(
  pool: Pick<pg.Pool, "connect">,
  input: ComputeTelemetryRequest,
): Promise<void> {
  const client = await pool.connect();
  const owned = ownTelemetryClient(client);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='5s'");
    const cut = (await client.query<{ cut: string }>("SELECT clock_timestamp()::text AS cut")).rows[0]!.cut;
    await client.query("SELECT reconcile_compute_telemetry($1,$2::timestamptz)", [input.workloadClass, cut]);
    const verification = await client.query<{ canonical: Record<string, string>; maintained: ComputeTelemetryRow }>(`
      SELECT row_to_json(canonical) AS canonical,row_to_json(maintained) AS maintained
      FROM (${CANONICAL_COMPUTE_TELEMETRY_SQL}) canonical
      CROSS JOIN (${MAINTAINED_COMPUTE_TELEMETRY_SQL}) maintained`, computeTelemetryQueryParameters(input, cut));
    const row = verification.rows[0];
    if (!row?.maintained.proven || ["queued", "oldest_age", "running", "task_count", "active_connections"].some(
      key => Number(row.canonical[key] ?? 0) !== Number(row.maintained[key as keyof ComputeTelemetryRow] ?? 0),
    )) throw new ComputeTelemetryContinuityError("Canonical compute telemetry reconciliation mismatch");
    owned.assertHealthy();
    await client.query("COMMIT");
    owned.assertHealthy();
  } catch (error) {
    owned.observeQueryFailure(error);
    await client.query("ROLLBACK").catch(() => undefined);
    throw owned.failure ?? error;
  } finally { owned.release(); }
}

/** Publication's callback runs before COMMIT, with the exact job-contribution
 * shard locks still held. Use it for the database-fenced publication write;
 * emit external metrics only after this function has committed successfully.
 * READ COMMITTED is intentional: after advance acquires all shard locks, its
 * next SQL statement sees writers that committed while it waited. REPEATABLE
 * READ with an earlier snapshot could permanently skip such a due job because
 * a writer need only lock (not change) the shard tuple. The final SELECT sees
 * one snapshot, and all class job contributions stay locked until COMMIT. */
export async function withMaintainedComputeTelemetry<T>(
  pool: Pick<pg.Pool, "connect">,
  input: ComputeTelemetryRequest,
  accept: (client: pg.PoolClient, snapshot: ComputeTelemetrySnapshot) => Promise<T>,
): Promise<T> {
  let reconciled = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const client = await pool.connect();
    const owned = ownTelemetryClient(client);
    let failure: unknown;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='2500ms'; SET LOCAL idle_in_transaction_session_timeout='5s'");
      const cut = (await client.query<{ cut: string }>("SELECT transaction_timestamp()::text AS cut")).rows[0]!.cut;
      const advance = await client.query<{ promoted: number }>(
        "SELECT advance_compute_telemetry($1,$2::timestamptz,$3) AS promoted",
        [input.workloadClass, cut, TELEMETRY_MAX_DUE_ROWS],
      );
      const result = await client.query<ComputeTelemetryRow>({
        name: COMPUTE_TELEMETRY_QUERY_NAME,
        text: MAINTAINED_COMPUTE_TELEMETRY_SQL,
        values: computeTelemetryQueryParameters(input, cut),
      });
      if (!result.rows[0]) throw new ComputeTelemetryContinuityError("No compute telemetry aggregate");
      const snapshot = computeTelemetrySnapshotFromRow(input.workloadClass, result.rows[0],
        advance.rows[0]!.promoted, reconciled ? "canonical-reconciled" : "maintained");
      owned.assertHealthy();
      const accepted = await accept(client, snapshot);
      owned.assertHealthy();
      await client.query("COMMIT");
      owned.assertHealthy();
      return accepted;
    } catch (error) {
      owned.observeQueryFailure(error);
      await client.query("ROLLBACK").catch(() => undefined);
      failure = owned.failure ?? error;
    } finally { owned.release(); }
    if (attempt < 2 && retryable(failure)) continue;
    if (attempt < 2 && !reconciled && repairable(failure)) {
      await reconcileComputeTelemetry(pool, input);
      reconciled = true;
      continue;
    }
    throw failure;
  }
  throw new ComputeTelemetryContinuityError("Compute telemetry retry bound exhausted");
}
