import assert from "node:assert/strict";
import type pg from "pg";

// Queue.tick() reports queue activity even on a failed or unrelated attempt.
// Bind receipts to the durable generation, input, physical claim and selection.
export async function pendingIteration(admin: pg.Client, tenantId: string, workId: string, inputId: string) {
  const result = await admin.query<{ jobId: string; loopId: string; revision: number; step: number; attempts: number }>(`
    SELECT j.id "jobId", l.id "loopId", l.revision, (j.payload->>'expectedStepNumber')::int step, j.attempts
    FROM finnor_os.jobs j
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=j.tenant_id AND l.id::text=j.payload->>'objectiveLoopId'
    WHERE j.tenant_id=$1 AND l.work_id=$2 AND j.payload->>'workId'=l.work_id::text
      AND j.payload->>'tenantId'=j.tenant_id::text AND j.payload->>'expectedRevision'=l.revision::text
      AND j.type='run_objective_iteration' AND j.status='queued'
      AND NOT (j.payload ? 'workforceRecoveryAssignmentId')`, [tenantId, workId]);
  assert.equal(result.rowCount, 1, "Expected one pending controller for " + workId);
  return { ...result.rows[0]!, tenantId, workId, inputId };
}

export type Target = Awaited<ReturnType<typeof pendingIteration>>;

export async function deliveryReceipt(admin: pg.Client, target: Target, pid: number, outcome: "completed" | "retry" = "completed") {
  const result = await admin.query(`
    SELECT j.id, j.status, j.attempts, a.id delivery, a.worker_id, a.outcome,
      a.failure_kind, left(a.failure_detail, 220) detail, left(j.last_error, 220) error
    FROM finnor_os.jobs j JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id
      AND a.tenant_id=j.tenant_id AND a.claim_fence=j.claim_fence AND a.finished_at IS NOT NULL
    WHERE j.id=$1 AND j.tenant_id=$2 AND a.worker_id=$3 AND j.payload->>'workId'=$4
      AND j.payload->>'objectiveLoopId'=$5 AND j.payload->>'expectedRevision'=$6 AND j.payload->>'expectedStepNumber'=$7`,
    [target.jobId, target.tenantId, "memory-e2e:" + pid, target.workId, target.loopId, target.revision, target.step]);
  assert.equal(result.rowCount, 1, "No finished claim for " + target.jobId + " on worker " + pid);
  const row = result.rows[0];
  assert.equal(row.attempts, target.attempts + 1);
  assert.equal(row.status, outcome === "completed" ? "completed" : "queued", JSON.stringify(row));
  if (outcome === "completed") assert.equal(row.outcome, "completed");
  else assert(row.detail && row.outcome !== "completed");
  return row;
}

export async function plannerReceipt(admin: pg.Client, target: Target, expected: "succeeded" | "failed" | "timed_out" = "succeeded") {
  const prefix = `objective:${target.loopId}:revision:${target.revision}:step:${target.step}:attempt:`;
  const result = await admin.query(`
    SELECT a.id attempt, a.status, a.attempt_key, p.id plan, p.status AS plan_status,
      a.planner_result->>'planRevisionId' result_plan, a.failure->>'message' failure
    FROM finnor_os.work_planner_attempts a LEFT JOIN finnor_os.work_plan_revisions p
      ON p.id=a.selected_plan_revision_id AND p.tenant_id=a.tenant_id AND p.work_id=a.work_id
      AND p.work_input_id=a.work_input_id AND p.objective_loop_id=$4 AND p.planner_attempt_id=a.id
    WHERE a.tenant_id=$1 AND a.work_id=$2 AND a.work_input_id=$3 AND a.attempt_key=$5`,
    [target.tenantId, target.workId, target.inputId, target.loopId, prefix + (target.attempts + 1)]);
  assert.equal(result.rowCount, 1, "No matching planner attempt for " + target.jobId);
  const row = result.rows[0];
  assert.equal(row.status, expected, JSON.stringify(row));
  if (expected === "succeeded") {
    assert(row.plan && row.result_plan === row.plan && !row.failure, JSON.stringify(row));
  } else {
    assert(row.failure && !row.plan && !row.result_plan, JSON.stringify(row));
    assert.equal((await admin.query("SELECT 1 FROM finnor_os.work_plan_revisions WHERE tenant_id=$1 AND work_input_id=$2",
      [target.tenantId, target.inputId])).rowCount, 0);
  }
  return row;
}
