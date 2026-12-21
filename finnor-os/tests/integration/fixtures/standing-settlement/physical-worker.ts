import { boundSender, startWorker } from "./worker-process";
import { channel } from "node:diagnostics_channel";
import { setTimeout as pause } from "node:timers/promises";
import type { Client } from "pg";
import { expect } from "vitest";
import { completeStep, heartbeatStepClaim, stepFence } from "@finnor/workflow-runtime/steps";

export function physicalWorkers(admin: Client, tenantId: string, workId: string, stepId: string, effectId: string, deadline: number) {
  const children: Array<ReturnType<typeof startWorker>> = [];
  let occupied: string | undefined;
  let deferred: string | undefined;
  const start = (role: "scheduler" | "consumer") => children.push(startWorker(workId,role));
  const assertRunning = () => {
    for (const {child,boot} of children) {
      if (child.exitCode !== null || child.signalCode) throw Error(`Worker ${boot.workerId} exited`);
    }
  };
  const interrupt = async (ordinary = false) => {
    const committed = channel("finnor.test.supplier.committed");
    const writer = ordinary ? startWorker(workId,"sender") : boundSender(workId);
    start("scheduler");
    let killed = false;
    const onCommit = (id: unknown) => {
      if (id === effectId) killed = writer.kill("SIGKILL");
    };
    committed.subscribe(onCommit);
    const timeout = setTimeout(() => writer.kill("SIGKILL"), Math.max(1, deadline - Date.now()));
    try {
      const signal = await writer.exit;
      expect(killed).toBe(true);
      expect(signal).toBe("SIGKILL");
    } finally {
      clearTimeout(timeout);
      committed.unsubscribe(onCommit);
    }
    const sender = writer.boot.workerId;
    const claims = await admin.query(`SELECT c.claim_token,c.claim_fence,c.dispatch_generation,
      a.id AS delivery,j.id AS job,s.lease_expires_at,c.claimed_at,a.started_at,j.accepted_at FROM finnor_os.workflow_step_claims c
      JOIN finnor_os.workflow_steps s ON s.tenant_id=c.tenant_id AND s.id=c.workflow_step_id AND s.claim_token=c.claim_token
      JOIN finnor_os.job_delivery_attempts a ON a.tenant_id=c.tenant_id AND a.id=c.job_delivery_attempt_id AND a.worker_id=c.worker_id
      JOIN finnor_os.jobs j ON j.tenant_id=a.tenant_id AND j.id=a.job_id AND j.claim_token=a.claim_token
      JOIN finnor_os.standing_settlement_commitments b ON b.tenant_id=c.tenant_id AND b.effect_id=s.business_effect_id
      JOIN finnor_os.business_effects e ON e.id=b.effect_id AND e.tenant_id=b.tenant_id
      WHERE b.work_id=$5 AND b.approved_at<=a.started_at AND c.claimed_at<b.original_deadline_at
        AND CASE WHEN $6 THEN e.effect #> '{delta,values,supplierRight}' IS NULL
          ELSE c.claimed_at<(e.effect #>> '{delta,values,supplierRight,acceptBefore}')::timestamptz END
        AND c.tenant_id=$1 AND c.workflow_step_id=$2 AND c.worker_id=$3 AND s.business_effect_id=$4
        AND j.type='run_workflow_step_v2' AND j.status='running' AND s.status='leased'`,[tenantId,stepId,sender,effectId,workId,ordinary]);
    expect(claims.rowCount).toBe(1);
    const claim = claims.rows[0];
    const fence = stepFence({claimToken:claim.claim_token,claimFence:Number(claim.claim_fence),dispatchGeneration:claim.dispatch_generation});
    // The scheduler recovers the expired claim. Leave its first observation
    // queued until the fixture has physically lost that delivery.
    const read = async () => (await admin.query(`SELECT status,execution_state,claim_fence,dispatch_generation
      FROM finnor_os.workflow_steps WHERE tenant_id=$1 AND id=$2`, [tenantId,stepId])).rows[0];
    while ((await read()).status === "leased" && Date.now() < deadline) {
      assertRunning();
      await pause(50);
    }
    const before = await read();
    expect(before.status).toBe("waiting_observation");
    expect(await heartbeatStepClaim(tenantId,stepId,fence)).toBe(false);
    await completeStep(tenantId,stepId,{stale:true},fence);
    expect(await read()).toEqual(before);
    return {pid:writer.child.pid, signal:"SIGKILL", delivery:claim.delivery, job:claim.job,
      enqueuedAt:claim.accepted_at,jobClaimAt:claim.started_at,stepClaimAt:claim.claimed_at,
      leaseExpiresAt:claim.lease_expires_at, staleCompletionRefused:true};
  };
  return {
    interrupt, assertRunning,
    async saturate() {
      // Occupy the one shared slot on another eligible node. Only the load is injected:
      // the installed scheduler must reroute or defer and retry the actual assignment.
      const load = await admin.query(`INSERT INTO finnor_os.workforce_assignments
        (tenant_id,work_id,plan_revision_id,plan_node_id,agent_profile_id,agent_revision_id,
         capability,node_kind,state,lease_owner,lease_until,budget_snapshot,assignment_reason,assignment_score,started_at)
        SELECT w.tenant_id,p.work_id,p.id,n->>'id',w.agent_profile_id,w.agent_revision_id,
          w.capability,w.node_kind,'running','contention',to_timestamp($3/1000.0),w.budget_snapshot,
          'Disposable competing specialist load',w.assignment_score,clock_timestamp()
        FROM finnor_os.workforce_assignments w
        JOIN finnor_os.agent_profile_revisions r ON r.id=w.agent_revision_id
        JOIN finnor_os.work_plan_revisions p ON p.tenant_id=w.tenant_id
        CROSS JOIN LATERAL jsonb_array_elements(p.plan_graph->'nodes') n
        WHERE w.tenant_id=$1 AND w.state='completed' AND w.node_kind IN ('wait','check')
          AND n->>'kind'=w.node_kind AND (p.work_id<>$2 OR w.node_kind='wait')
          AND p.status='active' AND r.max_concurrent_assignments=1 AND NOT EXISTS (
            SELECT FROM finnor_os.workforce_assignments t WHERE t.tenant_id=$1 AND t.plan_revision_id=p.id
              AND t.plan_node_id=n->>'id' AND t.state IN ('queued','running','claimed','waiting'))
        ORDER BY w.completed_at DESC LIMIT 1 RETURNING id,work_id,agent_profile_id,started_at`,[tenantId,workId,deadline]);
      expect(load.rowCount).toBe(1);
      occupied=load.rows[0].id;
      return load.rows[0];
    },
    async releaseAfterDeferral() {
      if (!occupied || deferred) return;
      const result=await admin.query(`UPDATE finnor_os.workforce_assignments w
        SET state='cancelled',lease_until=NULL,lease_owner=NULL,completed_at=clock_timestamp()
        FROM finnor_os.jobs j JOIN finnor_os.job_delivery_attempts a ON j.id=a.job_id AND j.tenant_id=a.tenant_id
        WHERE w.tenant_id=$1 AND w.id=$2 AND w.state='running' AND j.tenant_id=w.tenant_id
          AND j.type='run_workforce_assignment' AND j.payload->>'workId'=$3
          AND a.outcome='capacity_deferred' AND a.failure_detail='workforce_profile_slots'
        RETURNING j.id`,[tenantId,occupied,workId]);
      deferred=result.rows[0]?.id;
    },
    resume() {
      if (!children.length) start("scheduler");
      if (children.length === 1) start("consumer");
    },
    async evidence() {
      assertRunning();
      const jobs = (await admin.query(`SELECT j.id,j.type,j.accepted_at,j.run_at,a.worker_id,a.outcome,a.started_at,a.finished_at,
          j.payload->>'workforceAssignmentId' AS assignment_id
        FROM finnor_os.job_delivery_attempts a JOIN finnor_os.jobs j ON j.id=a.job_id AND j.tenant_id=a.tenant_id
        WHERE a.tenant_id=$1 AND a.worker_id=ANY($2::text[]) ORDER BY a.started_at`,[tenantId,children.map(c=>c.boot.workerId)])).rows;
      expect(jobs.some(j=>j.type==="observe_external_effect" && j.worker_id===`standing:${workId}:consumer`),JSON.stringify(jobs)).toBe(true);
      const assignments = (await admin.query(`SELECT w.id,w.work_id,w.agent_profile_id,w.capability,w.state,w.started_at,w.completed_at,r.max_concurrent_assignments
        FROM finnor_os.workforce_assignments w JOIN finnor_os.agent_profile_revisions r ON r.id=w.agent_revision_id
        WHERE w.tenant_id=$1 ORDER BY w.created_at`,[tenantId])).rows;
      if (occupied) {
        const load=assignments.find(w=>w.id===occupied);
        const check=assignments.find(w=>w.work_id===workId && w.capability==="check:objective_success"
          && w.started_at>=load.started_at && w.state==="completed" && jobs.some(j=>j.assignment_id===w.id && j.outcome==="completed"));
        expect(check).toBeDefined();
        if (deferred) {
          expect(jobs.filter(j=>j.id===deferred).map(j=>j.outcome)).toEqual(expect.arrayContaining(["capacity_deferred","completed"]));
          expect(check.started_at>=load.completed_at).toBe(true);
        } else {
          expect(load.state).toBe("running");
          expect(check.agent_profile_id).not.toBe(load.agent_profile_id);
        }
      }
      return {jobs, boots:children.map(c=>c.boot), assignments};
    },
    async stop() {
      await Promise.all(children.map(child=>child.stop()));
    },
  };
}
