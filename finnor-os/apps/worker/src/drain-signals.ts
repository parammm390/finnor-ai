import { getPool } from "@finnor/db";

/** Install the same termination-to-drain boundary in production and disposable
 * process certification. The queue owns in-flight completion after abort. */
export function installWorkerDrainSignals(controller: AbortController): () => void {
  const beginDrain = () => controller.abort();
  process.on("SIGTERM", beginDrain);
  process.on("SIGINT", beginDrain);
  return () => {
    process.off("SIGTERM", beginDrain);
    process.off("SIGINT", beginDrain);
  };
}

/** A drain deadline reports durable identities, never provider payloads or claim
 * tokens. Those identities join the original Work and complete delivery history
 * after the process is gone; the snapshot grants no recovery authority. */
export async function readWorkerDrainObligations(workerId: string) {
  const result = await getPool().query<{
    jobId: string; tenantId: string | null; type: string; protocolVersion: number;
    claimFence: string; deliveryAttemptId: string | null; leaseExpiresAt: Date | null;
    workId: string | null; workflowStepId: string | null; total: number;
  }>(`SELECT j.id AS "jobId",j.tenant_id AS "tenantId",j.type,j.protocol_version AS "protocolVersion",
             j.claim_fence::text AS "claimFence",a.id AS "deliveryAttemptId",j.lease_expires_at AS "leaseExpiresAt",
             coalesce(nullif(j.payload->>'workId',''),r.work_id::text) AS "workId",
             s.id AS "workflowStepId",(count(*) OVER ())::int AS total
        FROM finnor_os.jobs j
        LEFT JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id AND a.claim_token=j.claim_token
          AND a.claim_fence=j.claim_fence AND a.finished_at IS NULL
        LEFT JOIN finnor_os.workflow_steps s ON s.tenant_id=j.tenant_id AND s.id::text=j.payload->>'workflowStepId'
        LEFT JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id
       WHERE j.status='running' AND j.lease_owner=$1
       ORDER BY j.id LIMIT 64`, [workerId]);
  return { count: result.rows[0]?.total ?? 0, jobs: result.rows.map(({ total: _total, ...job }) => job) };
}
