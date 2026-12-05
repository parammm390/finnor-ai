import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";

/** A physical delivery is not a new Work, planner budget, or business deadline. */
export interface JobExecutionLease {
  jobId: string;
  tenantId: string | null;
  deliveryAttemptId: string;
  claimToken: string;
  claimFence: number;
  protocolVersion: number;
  workerId: string;
  leaseLossSignal?: AbortSignal;
}

const deliveries = new AsyncLocalStorage<Readonly<JobExecutionLease>>();

export class JobExecutionLeaseLostError extends Error {
  readonly code = "JOB_EXECUTION_LEASE_LOST";
  constructor() {
    super("The original job delivery no longer owns a live fenced claim");
    this.name = "JobExecutionLeaseLostError";
  }
}

export function currentJobExecutionLease(): Readonly<JobExecutionLease> | undefined {
  return deliveries.getStore();
}

/** Propagate queue custody through the existing tenant mutation owners. No
 * caller-provided Work identity or protocol number can replace the database
 * delivery check. An aborted owner cannot start a new tenant transaction. */
export function withJobExecutionLease<T>(lease: JobExecutionLease, run: () => Promise<T>): Promise<T> {
  const parent = deliveries.getStore();
  if (parent && (parent.jobId !== lease.jobId || parent.deliveryAttemptId !== lease.deliveryAttemptId)) {
    throw new JobExecutionLeaseLostError();
  }
  return deliveries.run(Object.freeze({ ...lease }), run);
}

/** Called on the same scoped connection before work and before COMMIT.
 * Only publication takes the share lock, so network-spanning authority
 * transactions do not block physical heartbeats. The final locked clock check
 * rolls back stale writes and prevents a successor from racing publication.
 * External effects retain their separate pre-egress marker/readback protocol. */
export async function assertJobExecutionLeaseTx(
  client: Pick<pg.PoolClient, "query">,
  tenantId: string,
  lock: boolean,
): Promise<void> {
  const lease = deliveries.getStore();
  if (!lease) return;
  if (lease.leaseLossSignal?.aborted || (lease.tenantId !== null && lease.tenantId !== tenantId)) {
    throw new JobExecutionLeaseLostError();
  }
  const result = await client.query(`
    SELECT j.id FROM finnor_os.jobs j
      JOIN finnor_os.job_delivery_attempts d ON d.job_id=j.id
    WHERE j.id=$1 AND d.id=$2 AND j.claim_token=$3 AND d.claim_token=$3
      AND j.claim_fence=$4 AND d.claim_fence=$4
      AND j.lease_owner=$5 AND d.worker_id=$5
      AND j.protocol_version=$6 AND d.protocol_version=$6
      AND j.tenant_id IS NOT DISTINCT FROM $7::uuid
      AND d.tenant_id IS NOT DISTINCT FROM j.tenant_id
      AND j.status='running' AND j.lease_expires_at>clock_timestamp()
      AND d.outcome IN ('claimed','running') AND d.finished_at IS NULL
    ${lock ? "FOR SHARE OF j" : ""}`,
  [lease.jobId, lease.deliveryAttemptId, lease.claimToken, lease.claimFence,
    lease.workerId, lease.protocolVersion, lease.tenantId]);
  if (result.rowCount !== 1) throw new JobExecutionLeaseLostError();
  await client.query(`SELECT set_config('app.job_delivery_attempt_id',$1,true),
    set_config('app.job_claim_token',$2,true),set_config('app.job_claim_fence',$3,true)`,
  [lease.deliveryAttemptId, lease.claimToken, String(lease.claimFence)]);
}
