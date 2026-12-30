import { createHash, randomUUID } from "node:crypto";
import { captureActualInitialP3Grant, captureActualP3Origin, finishActualP3Origin } from "../governed-execution/src/specialist-origin-context";
import { getPool } from "./pool";
import { DatabaseExecutionDeadlineError, connectWithExecutionDeadline, releaseOwnedComputeLeases, withDatabaseExecutionDeadline } from "./execution-deadline";
import { parseWorkloadClass, type WorkloadClass } from "./compute-contract";

import { ComputeCapacityUnavailableError } from "./compute-capacity-error";
export * from "./model-budget";
export { ComputeCapacityUnavailableError } from "./compute-capacity-error";

export interface ComputeResourceLease {
  resourceKey: string;
  token: string;
  fence: number;
  ownerId: string;
  leaseSeconds: number;
}

/** Application/API calls default to interactive; worker calls use their explicit
 * service class.  A browser voice call is REALTIME even though it is not a job. */
export function currentComputeClass(channel?: string): WorkloadClass {
  if (process.env.FINNOR_WORKLOAD_CLASS) return parseWorkloadClass(process.env.FINNOR_WORKLOAD_CLASS);
  return channel === "voice" ? "REALTIME" : channel === "background" ? "BACKGROUND" : "INTERACTIVE";
}

/** Acquire every configured policy atomically in deterministic key order.  The
 * caller never owns a DB connection while doing external work.  Missing optional
 * model-specific policy means only the configured global/provider envelopes
 * apply; the model wrapper separately requires the global model policy. */
export async function acquireComputeResourceLeases(input: {
  resourceKeys: string[];
  requiredResourceKeys?: string[];
  tenantId: string | null;
  workloadClass: WorkloadClass;
  ownerId: string;
}): Promise<ComputeResourceLease[]> {
  const keys = [...new Set(input.resourceKeys)].sort();
  if (keys.length === 0) throw new Error("A compute invocation requires at least one resource policy key");
  const tenantKey = input.tenantId ?? "__global__";
  const client = await connectWithExecutionDeadline(getPool());
  try {
    await client.query("BEGIN");
    const policies = await client.query<{
      resource_key: string; enabled: boolean; capacity: number; per_tenant_capacity: number;
      interactive_reserve: number; lease_seconds: number; next_fence: string;
    }>({ name: "compute-policies-v2", text: `
      SELECT resource_key,enabled,capacity,per_tenant_capacity,interactive_reserve,lease_seconds,next_fence
        FROM compute_resource_policies WHERE resource_key=ANY($1::text[])
       ORDER BY resource_key FOR UPDATE`,
      values: [keys] });
    // An optional policy can be absent. An explicitly disabled model is a
    // revocation and must never fall through to the broader provider cap.
    const disabled = policies.rows.find(p => p.enabled === false);
    if (disabled) throw new Error("Compute resource policy is disabled: " + disabled.resource_key);
    const configured = new Set(policies.rows.map((row) => row.resource_key));
    const missingRequired = [...new Set(input.requiredResourceKeys ?? [])].filter((key) => !configured.has(key));
    if (missingRequired.length) {
      throw new Error(`Mandatory compute resource policy is absent or disabled: ${missingRequired.join(", ")}`);
    }
    // Use a *new* READ COMMITTED snapshot after acquiring every policy lock.
    // A single statement which waits on FOR UPDATE can miss the winning
    // transaction's just-committed leases. Count units, not holder rows.
    const background = input.workloadClass === "BACKGROUND" || input.workloadClass === "HEAVY";
    for (const policy of policies.rows) {
      if (!Number.isSafeInteger(Number(policy.next_fence))) throw new Error("Compute fence exceeds safe integer range");
    }

    // One grant statement regardless of how many model/provider policies
    // apply. Only allocate locked keys, even if another policy appears now.
    const leases = policies.rows.map(policy => ({ resourceKey: policy.resource_key, token: randomUUID(),
      fence: Number(policy.next_fence), ownerId: input.ownerId, leaseSeconds: policy.lease_seconds }));
    const grants = await client.query<{
      initialAcquiredUtcMicros: string; initialExpiresUtcMicros: string; blocked: string | null;
    }>({ name: "compute-grant-v2", text: `
      WITH requested AS MATERIALIZED (
        SELECT * FROM unnest($1::text[],$5::uuid[],$6::int[],$7::int[]) AS p(key,token,class_cap,tenant_cap)
      ), occupied AS (
        SELECT resource_key, sum(units) AS total, sum(units) FILTER (WHERE tenant_key=$2) AS tenant
          FROM compute_resource_leases
         WHERE resource_key=ANY($1::text[]) AND released_at IS NULL AND expires_at>statement_timestamp()
         GROUP BY resource_key
      ), denied AS MATERIALIZED (
        SELECT r.key FROM requested r LEFT JOIN occupied o ON o.resource_key=r.key
        WHERE coalesce(o.total,0)>=r.class_cap OR coalesce(o.tenant,0)>=r.tenant_cap
        ORDER BY r.key LIMIT 1
      ), advanced AS (
        UPDATE compute_resource_policies p SET next_fence=next_fence+1
          FROM requested request
         WHERE p.resource_key=request.key AND NOT EXISTS (SELECT FROM denied)
         RETURNING p.resource_key,p.next_fence-1 AS fence,p.lease_seconds,request.token
      ), granted AS (
        INSERT INTO compute_resource_leases(
          resource_key,tenant_key,workload_class,owner_id,lease_token,fence,acquired_at,heartbeat_at,expires_at
        )
        SELECT resource_key,$2,$3,$4,token,fence,statement_timestamp(),statement_timestamp(),
          statement_timestamp()+make_interval(secs=>lease_seconds)
          FROM advanced
        RETURNING resource_key,acquired_at,expires_at
      )
      SELECT g.blocked, (extract(epoch FROM g.acquired_at)*1000000)::bigint::text AS "initialAcquiredUtcMicros",
             (extract(epoch FROM g.expires_at)*1000000)::bigint::text AS "initialExpiresUtcMicros"
        FROM (
          SELECT resource_key,NULL::text AS blocked,acquired_at,expires_at FROM granted
          UNION ALL SELECT key,key,NULL,NULL FROM denied
        ) g ORDER BY g.resource_key`,
      values: [leases.map(lease => lease.resourceKey), tenantKey, input.workloadClass, input.ownerId, leases.map(lease => lease.token),
        policies.rows.map(p => p.capacity - (background ? p.interactive_reserve : 0)),
        policies.rows.map(p => p.per_tenant_capacity)] });
    const blocked = grants.rows[0]?.blocked;
    if (blocked != null) throw new ComputeCapacityUnavailableError(blocked);
    if (grants.rowCount !== policies.rows.length) throw new Error("Incomplete compute resource grant");
    for (const [index, originalLease] of leases.entries()) {
      const initial = grants.rows[index]!;
      captureActualInitialP3Grant(originalLease, {
        schema: "finnor.specialist.actual-initial-p3-grant.v1", resourceKey: originalLease.resourceKey,
        tokenSha256: createHash("sha256").update(originalLease.token).digest("hex"),
        fence: originalLease.fence, ownerId: originalLease.ownerId,
        initialAcquiredUtcMicros: initial.initialAcquiredUtcMicros,
        initialExpiresUtcMicros: initial.initialExpiresUtcMicros,
      });
    }
    await client.query("COMMIT");
    return leases;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Renew only a complete, still-live owned permit set. The transaction ensures
 * that a partial or expired set cannot be presented as a valid global capacity
 * reservation. A stale token/fence cannot revive or release a successor. */
export async function renewComputeResourceLeases(leases: readonly ComputeResourceLease[]): Promise<boolean> {
  if (leases.length === 0) return true;
  const owned = JSON.stringify(leases.map((lease) => ({ resource_key: lease.resourceKey,
    token: lease.token, fence: lease.fence, owner_id: lease.ownerId })));
  const client = await connectWithExecutionDeadline(getPool());
  try {
    await client.query("BEGIN");
    // Serialize with admission in the same resource order. Otherwise a
    // renewal can commit after a new holder has counted the old row expired.
    await client.query(`SELECT resource_key FROM compute_resource_policies
      WHERE resource_key=ANY($1::text[]) ORDER BY resource_key FOR SHARE`,
    [leases.map(lease => lease.resourceKey)]);
    const matched = await client.query<{ id: string }>(`
      SELECT l.id FROM compute_resource_leases l
      JOIN jsonb_to_recordset($1::jsonb) AS owned(resource_key text,token uuid,fence bigint,owner_id text)
        ON l.resource_key=owned.resource_key AND l.lease_token=owned.token
       AND l.fence=owned.fence AND l.owner_id=owned.owner_id
     WHERE l.released_at IS NULL AND l.expires_at>clock_timestamp()
     ORDER BY l.resource_key FOR UPDATE OF l`, [owned]);
    if (matched.rows.length !== leases.length) {
      await client.query("ROLLBACK");
      return false;
    }
    const renewed = await client.query(`
      UPDATE compute_resource_leases l
         SET heartbeat_at=clock_timestamp(),
             expires_at=clock_timestamp()+(p.lease_seconds::text||' seconds')::interval
        FROM compute_resource_policies p
       WHERE l.id=ANY($1::uuid[]) AND p.resource_key=l.resource_key AND p.enabled
         AND l.released_at IS NULL AND l.expires_at>clock_timestamp()`,
    [matched.rows.map((row) => row.id)]);
    if (renewed.rowCount !== leases.length) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

type PermitPool = ReturnType<typeof getPool>;
type Drain = { active: boolean; pending: Set<string> };
const drains = new WeakMap<PermitPool, Drain>();

// A cleanup timeout can mean that the UPDATE committed or that it was
// rolled back. Only repeat the exact fenced release, never the invocation.
// Keep at most one extra checkout per pool. Expiry remains authoritative
// after a crash, a persistent outage or an exhausted cleanup allowance.
function deferRelease(pool: PermitPool, owned: string, reason: string): void {
  const drain: Drain = drains.get(pool) ?? { active: false, pending: new Set<string>() };
  if (pool.ending || drain.pending.size >= 64 || drain.pending.has(owned)) return;
  drains.set(pool, drain);
  drain.pending.add(owned);
  const until = performance.now() + 6_000;
  const delays = [50, 200, 800];
  let attempts = 0;
  async function retry(): Promise<void> {
    if (pool.ending || performance.now() >= until) {
      drain.pending.delete(owned);
      return;
    }
    if (drain.active) {
      setTimeout(retry, 100).unref();
      return;
    }
    drain.active = true;
    try {
      await releaseOwnedComputeLeases(pool, owned, reason);
    } catch (error) {
      if (error instanceof DatabaseExecutionDeadlineError && ++attempts < delays.length) {
        setTimeout(retry, delays[attempts]).unref();
        return;
      }
    } finally {
      drain.active = false;
    }
    drain.pending.delete(owned);
  }
  setTimeout(retry, delays[0]).unref();
}

export async function releaseComputeResourceLeases(leases: ComputeResourceLease[], reason: string): Promise<void> {
  if (leases.length === 0) return;
  const pool = getPool();
  const owned = JSON.stringify(leases.map(lease => ({ resource_key: lease.resourceKey,
    token: lease.token, fence: lease.fence, owner_id: lease.ownerId })));
  try {
    await releaseOwnedComputeLeases(pool, owned, reason);
  } catch (error) {
    if (error instanceof DatabaseExecutionDeadlineError) deferRelease(pool, owned, reason);
    throw error;
  }
}

async function executeWithRenewedLeases<T>(
  leases: ComputeResourceLease[], invoke: (capacitySignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const intervalMs = Math.max(1_000, Math.floor(Math.min(...leases.map((lease) => lease.leaseSeconds)) * 1_000 / 3));
  let renewal: Promise<void> | null = null;
  let renewalFailure: Error | null = null;
  const timer = setInterval(() => {
    if (renewal || renewalFailure) return;
    renewal = renewComputeResourceLeases(leases)
      .then((owned) => { if (!owned) throw new Error("Compute capacity lease ownership was lost"); })
      .catch((error: unknown) => {
        renewalFailure = error instanceof Error ? error : new Error(String(error));
        controller.abort(renewalFailure);
      })
      .finally(() => { renewal = null; });
  }, intervalMs);
  let result: T;
  try {
    captureActualP3Origin({ leases, signal: controller.signal, async drain() {
      const originalRenewal = renewal;
      if (originalRenewal) await originalRenewal;
      if (renewalFailure) throw renewalFailure;
      controller.signal.throwIfAborted();
    } });
    result = await invoke(controller.signal);
  } finally {
    clearInterval(timer);
    if (renewal) await renewal;
    await finishActualP3Origin();
  }
  if (renewalFailure) throw renewalFailure;
  return result;
}

/** Every current model adapter has a bounded physical request (8s; fallback
 * chains share a <=60s deadline).  Policy leases last 120s, exceeding the maximum
 * physical lifetime, so expiry cannot authorize overlapping active calls. */
export async function withGovernedModelInvocation<T>(input: {
  provider: string;
  model: string;
  tenantId?: string;
  channel?: string;
  ownerId?: string;
  /** Protected callers cannot opt out of shared capacity in a test environment. */
  requireGovernance?: boolean;
  deadlineAt?: number;
}, invoke: (capacitySignal: AbortSignal, leases: readonly ComputeResourceLease[]) => Promise<T>): Promise<T> {
  if (!input.requireGovernance && process.env.FINNOR_ENVIRONMENT !== "production" && process.env.P3_GOVERNORS !== "1")
    return invoke(new AbortController().signal, []);
  if (input.deadlineAt !== undefined && !Number.isFinite(input.deadlineAt))
    throw new Error("Model invocation requires a finite deadline");
  if (input.requireGovernance && (!Number.isFinite(input.deadlineAt)
    || Number(input.deadlineAt) <= Date.now() || Number(input.deadlineAt) - Date.now() > 60_000))
    throw new Error("Protected model invocation requires a current bounded physical deadline");
  const ownerId = input.ownerId ?? `model:${randomUUID()}`;
  const acquire = () => acquireComputeResourceLeases({
    resourceKeys: ["model:global", `model-provider:${input.provider}`, `model:${input.provider}:${input.model}`],
    requiredResourceKeys: ["model:global", `model-provider:${input.provider}`,
      ...(input.requireGovernance ? [`model:${input.provider}:${input.model}`] : [])],
    tenantId: input.tenantId ?? null,
    workloadClass: currentComputeClass(input.channel),
    ownerId,
  });
  const deadline = input.deadlineAt;
  const leases = deadline === undefined ? await acquire() : await withDatabaseExecutionDeadline(
    performance.now() + (deadline - Date.now()), acquire);
  try {
    if (deadline !== undefined && (!Number.isFinite(deadline) || deadline <= Date.now()))
      throw new Error("Model invocation deadline exhausted during admission");
    // A disappearing governor must not free capacity before the physical call's
    // absolute deadline. Renewal loss also aborts the adapter's actual I/O.
    if (input.requireGovernance && leases.some(lease =>
      lease.leaseSeconds * 1000 <= Number(input.deadlineAt) - Date.now() + 2000))
      throw new Error("Model capacity policy lease is shorter than the protected physical lifetime");
    return await executeWithRenewedLeases(leases, signal => invoke(signal, leases));
  } finally {
    // Failure to release leaves a bounded 120s lease, never unbounded capacity.
    await releaseComputeResourceLeases(leases, "invocation_finished").catch((error) => {
      console.error("[compute-governor] model permit release failed:", error);
    });
  }
}

/** Bound a configured physical provider operation across every API/worker task.
 * The policy lease must exceed the caller's hard request deadline; this helper is
 * intentionally for bounded operations, not an unbounded browser session. */
export async function withGovernedProviderInvocation<T>(input: {
  provider: string;
  tenantId?: string;
  channel?: string;
  ownerId?: string;
}, invoke: (capacitySignal: AbortSignal) => Promise<T>): Promise<T> {
  if (process.env.FINNOR_ENVIRONMENT !== "production" && process.env.P3_GOVERNORS !== "1") return invoke(new AbortController().signal);
  const resourceKey = `provider:${input.provider}`;
  const leases = await acquireComputeResourceLeases({
    resourceKeys: [resourceKey],
    requiredResourceKeys: [resourceKey],
    tenantId: input.tenantId ?? null,
    workloadClass: currentComputeClass(input.channel),
    ownerId: input.ownerId ?? `${resourceKey}:${randomUUID()}`,
  });
  try {
    return await executeWithRenewedLeases(leases, invoke);
  } finally {
    await releaseComputeResourceLeases(leases, "invocation_finished").catch((error) => {
      console.error("[compute-governor] provider permit release failed:", error);
    });
  }
}
