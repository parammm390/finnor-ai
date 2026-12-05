import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { getPool } from "./index";
import type { WorkloadClass } from "./compute-contract";

function preparedControlQuery(text: string) {
  return Object.freeze({ name: "fct_" + createHash("sha256").update(text).digest("hex").slice(0, 56), text });
}

/** The old expiry must be tested after its row lock is acquired. A plain UPDATE
 * can evaluate its volatile WHERE before waiting on an unchanged tuple, then
 * revive an expired lease. The materialized owner row supplies a post-lock proof
 * before the new heartbeat/TTL expressions are evaluated. */
export const COMPUTE_CONTROL_RENEW_QUERY = preparedControlQuery(`
    WITH owned AS MATERIALIZED (
      SELECT lease_name,expires_at FROM compute_control_leases
       WHERE lease_name=$1 AND owner_id=$2 AND lease_token=$3 AND fence=$4
       FOR UPDATE
    )
    UPDATE compute_control_leases AS renewed
       SET heartbeat_at=clock_timestamp(),expires_at=clock_timestamp()+($5::int || ' seconds')::interval
      FROM owned
     WHERE renewed.lease_name=owned.lease_name
       AND renewed.lease_name=$1 AND renewed.owner_id=$2 AND renewed.lease_token=$3 AND renewed.fence=$4
       AND owned.expires_at>clock_timestamp()`);

export const COMPUTE_TELEMETRY_PUBLICATION_QUERY = preparedControlQuery(`
    WITH owned AS MATERIALIZED (
      SELECT expires_at FROM compute_control_leases
       WHERE lease_name=$1 AND owner_id=$2 AND lease_token=$3 AND fence=$4
       FOR UPDATE
    )
    INSERT INTO compute_telemetry_publications(publisher_id,release_sha,status,snapshot,published_at,error)
    SELECT $5,$6,$7,$8::jsonb,clock_timestamp(),$9
      FROM owned WHERE expires_at>clock_timestamp()
        AND ($7<>'healthy' OR $10::timestamptz>clock_timestamp())
    ON CONFLICT(publisher_id) DO UPDATE
      SET release_sha=EXCLUDED.release_sha,status=EXCLUDED.status,snapshot=EXCLUDED.snapshot,
          published_at=EXCLUDED.published_at,error=EXCLUDED.error
      WHERE (SELECT expires_at FROM owned)>clock_timestamp()
        AND ($7<>'healthy' OR $10::timestamptz>clock_timestamp())
    RETURNING publisher_id`);

/** A bounded, fenced singleton lease for scheduler, recovery, and telemetry
 * publication.  It is coordination only; durable jobs remain the source of truth. */
export interface ComputeControlLease {
  leaseName: string;
  ownerId: string;
  token: string;
  fence: number;
}

export async function acquireComputeControlLease(
  leaseName: string,
  ownerId: string,
  ttlSeconds = 90,
): Promise<ComputeControlLease | null> {
  if (!leaseName || !ownerId || ttlSeconds < 15 || ttlSeconds > 3600) throw new Error("Invalid compute control lease envelope");
  const token = randomUUID();
  const result = await getPool().query<{ lease_token: string; fence: string }>(
    `INSERT INTO compute_control_leases(lease_name,owner_id,lease_token,fence,expires_at)
     VALUES($1,$2,$3,1,clock_timestamp()+($4::int || ' seconds')::interval)
     ON CONFLICT(lease_name) DO UPDATE
       SET owner_id=EXCLUDED.owner_id,lease_token=EXCLUDED.lease_token,
           fence=compute_control_leases.fence+1,
           acquired_at=clock_timestamp(),heartbeat_at=clock_timestamp(),
           expires_at=EXCLUDED.expires_at
     WHERE compute_control_leases.expires_at<=clock_timestamp()
     RETURNING lease_token,fence`,
    [leaseName, ownerId, token, ttlSeconds],
  );
  const row = result.rows[0];
  return row ? { leaseName, ownerId, token: row.lease_token, fence: Number(row.fence) } : null;
}

export async function renewComputeControlLease(lease: ComputeControlLease, ttlSeconds = 90): Promise<boolean> {
  const result = await getPool().query({ ...COMPUTE_CONTROL_RENEW_QUERY,
    values: [lease.leaseName, lease.ownerId, lease.token, lease.fence, ttlSeconds],
  });
  return result.rowCount === 1;
}

export async function releaseComputeControlLease(lease: ComputeControlLease): Promise<boolean> {
  const result = await getPool().query(
    `UPDATE compute_control_leases
        SET expires_at=GREATEST(clock_timestamp(),acquired_at+interval '1 microsecond'),
            heartbeat_at=clock_timestamp()
      WHERE lease_name=$1 AND owner_id=$2 AND lease_token=$3 AND fence=$4`,
    [lease.leaseName, lease.ownerId, lease.token, lease.fence],
  );
  return result.rowCount === 1;
}

export interface ComputeControlLeadership {
  isLeader(): boolean;
  /** A defensive copy of the locally current lease. Persisted effects must also
   * check its database fence; a local deadline is not publication authority. */
  currentLease(): ComputeControlLease | null;
  stop(): void;
}

export interface ComputeTelemetryPublication {
  workloadClass: WorkloadClass;
  releaseSha: string;
  status: "healthy" | "degraded";
  snapshot: unknown;
  /** Database time of the first known eligibility/readiness boundary, capped by
   * the collector's freshness horizon. Required for healthy publication. */
  validUntil?: string;
  error?: string | null;
}

/** Bind the publication to its elected owner in the same database statement.
 * Materialization deliberately checks expiry AFTER obtaining the row lock: a
 * lock wait can outlive an otherwise-valid lease. The lock prevents a takeover
 * from committing between that check and the publication write. Both lease and
 * snapshot expiry are checked again after a conflicting publication row wait.
 * A caller using
 * a transaction must commit before emitting metrics and recheck local leadership
 * afterward; database fencing cannot make an external log write atomic. */
export async function writeComputeTelemetryPublication(
  client: Pick<pg.PoolClient, "query">,
  lease: ComputeControlLease,
  publication: ComputeTelemetryPublication,
): Promise<boolean> {
  if (lease.leaseName !== `telemetry:${publication.workloadClass}`) {
    throw new Error("Compute telemetry publication requires its class publisher lease");
  }
  if (publication.status === "healthy" && !publication.validUntil) return false;
  const result = await client.query({ ...COMPUTE_TELEMETRY_PUBLICATION_QUERY, values: [
    lease.leaseName, lease.ownerId, lease.token, lease.fence,
    `${publication.workloadClass}:${lease.ownerId}`, publication.releaseSha,
    publication.status, JSON.stringify(publication.snapshot),
    publication.status === "healthy" ? null : (publication.error ?? "Compute telemetry unavailable").slice(0, 1_000),
    publication.validUntil ?? null,
  ] });
  return result.rowCount === 1;
}

/** Every process makes one cheap lease attempt per interval. Only the winner does
 * semantic work; losing leaders immediately stop on failed renewal. */
export function startComputeControlLeadership(
  leaseName: string,
  ownerId: string,
  signal?: AbortSignal,
  onAcquire?: () => void,
  ttlSeconds = 90,
): ComputeControlLeadership {
  let lease: ComputeControlLease | null = null;
  let validUntil = 0;
  let active = true;
  let inTick = false;
  const currentLease = (): ComputeControlLease | null => active && !signal?.aborted
    && lease !== null && performance.now() < validUntil ? { ...lease } : null;
  const discard = (owned: ComputeControlLease | null) => {
    lease = null;
    validUntil = 0;
    if (owned) void releaseComputeControlLease(owned).catch(() => undefined);
  };
  const tick = async () => {
    if (!active || signal?.aborted || inTick) return;
    inTick = true;
    // Start the monotonic deadline before sending the request, so database and
    // network latency never extend local authority beyond the database lease.
    const deadline = performance.now() + ttlSeconds * 1_000;
    try {
      if (lease) {
        const owned = lease;
        const renewed = await renewComputeControlLease(owned, ttlSeconds);
        if (!renewed) { lease = null; validUntil = 0; }
        else if (!active || signal?.aborted || performance.now() >= deadline) discard(owned);
        else { lease = owned; validUntil = deadline; }
      } else {
        const acquired = await acquireComputeControlLease(leaseName, ownerId, ttlSeconds);
        if (!active || signal?.aborted || performance.now() >= deadline) discard(acquired);
        else {
          lease = acquired;
          validUntil = acquired ? deadline : 0;
          if (acquired) onAcquire?.();
        }
      }
    } catch (error) {
      lease = null;
      validUntil = 0;
      console.error(`[compute-control] ${leaseName} lease unavailable:`, error);
    } finally {
      inTick = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, Math.max(5_000, Math.floor(ttlSeconds * 1000 / 3)));
  const stop = () => {
    active = false;
    clearInterval(timer);
    const owned = lease;
    discard(owned);
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  return { isLeader: () => currentLease() !== null, currentLease, stop };
}
