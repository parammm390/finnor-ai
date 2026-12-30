import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";
import { ACTIVE_SCHEDULED_SCANS, createWorker } from "../../apps/worker/src/index";
import { scheduleDueTick, startScheduler } from "../../apps/worker/src/scheduler";
import { recoverRunnableObjectives } from "../../packages/orchestration/src/objective-loop";

const output = process.argv[2];
assert(output, "Pass the boundary evidence file.");
process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE = "1";
const fixture = await createNativeOwnerDatabase();
const { db, admin } = fixture;
const tenant = randomUUID();
const actor = randomUUID();
const cases: object[] = [];
const scans = (type: string) => ACTIVE_SCHEDULED_SCANS.filter(scan => scan.type === type);
const approvalScans = scans("scan_approval_expiry");
const objectiveScans = scans("recover_objectives");
const clock = (minute: number) => new Date(Date.UTC(2026, 0, 5, 0, minute));

async function action(offsetMs: number, policy: string | null = null, version: number | null = null) {
  const id = randomUUID();
  const result = await admin.query(`INSERT INTO finnor_os.domain_actions
    (id,tenant_id,action_type,status,policy_id,policy_version,created_at)
    VALUES($1,$2,'search_web','pending',$3,$4,clock_timestamp()+$5::int*interval '1 millisecond')
    RETURNING created_at`,[id,tenant,policy,version,offsetMs]);
  return {id,createdAt: (result.rows[0].created_at as Date).getTime()};
}

async function actionState(id: string) {
  const { rows } = await admin.query(`SELECT a.status, d.due_at,pg_xact_commit_timestamp(a.xmin) AS committed_at
    FROM finnor_os.domain_actions a LEFT JOIN finnor_os.scheduler_approval_due d ON a.id=d.action_id WHERE a.id=$1`,[id]);
  assert(rows.length === 1);
  return rows[0] as {status:string; due_at:Date|null; committed_at:Date };
}

const finished = (deadline: number, observed: Date, boundMs: number) => {
  const lateness = observed.getTime()-deadline;
  assert(lateness>=0 && lateness<=boundMs,`deadline lateness ${lateness} ms exceeds ${boundMs} ms`);
  return lateness;
};

try {
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Scheduler boundary test')",[tenant]);
  await admin.query(`INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
    VALUES($1,'private_equity','certification:due-scheduler','fixture') ON CONFLICT(tenant_id)
    DO UPDATE SET vertical_key=excluded.vertical_key`,[tenant]);
  await admin.query("SELECT finnor_os.ensure_legacy_authority($1)",[tenant]);
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",
    [actor,tenant,actor+"@test.invalid"]);
  await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,
    minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,
    activated_at=clock_timestamp() WHERE singleton`,["b".repeat(40)]);
  const visibility = await db.getPool().query(`SELECT current_user, (SELECT count(*)::int FROM finnor_os.tenant_vertical_assignments) AS raw_visible,
    has_function_privilege('finnor_app','finnor_os.enqueue_scheduler_due(text,uuid,bigint,timestamptz,text[],boolean,integer,boolean,text[])','EXECUTE') AS app_exec`);
  assert.deepEqual(visibility.rows,[{ current_user:"finnor_worker",raw_visible:0,app_exec:false }]);
  const definer = await admin.query(`SELECT rolcanlogin,rolsuper,rolbypassrls,
    pg_has_role('finnor_app',rolname,'MEMBER') AS app_member,pg_has_role('finnor_worker',rolname,'MEMBER') AS worker_member,
    has_column_privilege(rolname,'finnor_os.domain_actions','summary','SELECT') AS reads_action_contents
    FROM pg_roles WHERE rolname='finnor_scheduler_due'`);
  assert.deepEqual(definer.rows,[{rolcanlogin:false,rolsuper:false,rolbypassrls:false,app_member:false,worker_member:false,
    reads_action_contents:false}]);
  process.env.FINNOR_WORKLOAD_CLASS = "BACKGROUND";
  const queue = createWorker();
  delete process.env.FINNOR_WORKLOAD_CLASS;

  const first = await db.acquireComputeControlLease("proactive-scheduler","first-leader");
  assert(first);
  assert.equal(await scheduleDueTick(approvalScans,first,{clock:clock(0)}),0);
  const delayMs=1_000;
  const expiring = await action(delayMs-86_400_000);
  const approves = await action(delayMs-86_400_000);
  assert.equal(await scheduleDueTick(approvalScans,first,{clock:clock(1),deadlineOnly:true}),0);
  await db.withTenantTransaction(tenant,{},async (_:unknown,client:typeof admin) => {
    const decided = await client.query("UPDATE finnor_os.domain_actions SET status='approved' WHERE id=$1 AND status='pending'",[approves.id]);
    assert.equal(decided.rowCount,1);
  });
  const deadline=expiring.createdAt+86_400_000;
  assert.equal((await actionState(expiring.id)).due_at?.getTime(),deadline);
  assert((await actionState(approves.id)).committed_at.getTime()<approves.createdAt+86_400_000);
  await sleep(Math.max(0,deadline-Date.now()+25));
  assert.equal(await scheduleDueTick(approvalScans,first,{clock:clock(1),deadlineOnly:true}),1);
  const queued=(await admin.query("SELECT id,idempotency_key FROM finnor_os.jobs WHERE tenant_id=$1 AND type='scan_approval_expiry'",[tenant])).rows[0];
  assert(await db.releaseComputeControlLease(first));
  const second = await db.acquireComputeControlLease("proactive-scheduler","replacement");
  assert(second && second.fence>first.fence);
  assert.equal(await scheduleDueTick(approvalScans,first,{clock:clock(2),deadlineOnly:true}),-1);
  assert.equal(await scheduleDueTick(approvalScans,second,{clock:clock(1),deadlineOnly:true}),0);
  assert(await queue.tick());
  const expired = await actionState(expiring.id), approved=await actionState(approves.id);
  assert.equal(expired.status,"needs_human_review");
  assert.equal(approved.status,"approved");
  assert.equal(expired.due_at,null);
  assert.equal(approved.due_at,null);
  const deliveries = await admin.query("SELECT job_id,outcome FROM finnor_os.job_delivery_attempts WHERE job_id=$1",[queued.id]);
  assert.equal(deliveries.rowCount,1);
  cases.push({ kind:"deadline_between_sweeps", actionId:expiring.id, deadline:new Date(deadline), committedAt:expired.committed_at,
    observed:expired.status, originalBoundMs:3_600_000, latenessMs:finished(deadline,expired.committed_at,3_600_000), job:queued });
  cases.push({ kind:"approval_before_expiry", actionId:approves.id,deadline:new Date(approves.createdAt+86_400_000),
    committedAt:approved.committed_at,observed:approved.status });
  cases.push({ kind:"leader_changed_after_enqueue", originalFence:first.fence,replacementFence:second.fence,job:queued,deliveries:deliveries.rows });

  await admin.query("ALTER TABLE finnor_os.domain_actions DISABLE TRIGGER scheduler_approval_action");
  const missed = await action(-86_401_000);
  await admin.query("ALTER TABLE finnor_os.domain_actions ENABLE TRIGGER scheduler_approval_action");
  assert.equal((await actionState(missed.id)).due_at,null);
  assert.equal(await scheduleDueTick(approvalScans,second,{clock:clock(2),deadlineOnly:true}),0);
  assert.equal(await scheduleDueTick(approvalScans,second,{clock:clock(15)}),1);
  assert((await actionState(missed.id)).due_at);
  assert(await queue.tick());
  const recovered=await actionState(missed.id);
  assert.equal(recovered.status,"needs_human_review");
  cases.push({ kind:"missed_index_update",actionId:missed.id,deadline:new Date(missed.createdAt+86_400_000),
    committedAt:recovered.committed_at,observed:recovered.status,originalBoundMs:3_600_000,
    latenessMs:finished(missed.createdAt+86_400_000,recovered.committed_at,3_600_000) });

  const policy=randomUUID();
  await admin.query(`INSERT INTO finnor_os.domain_policies(id,tenant_id,action_type,confirmation_timeout_hours)
    VALUES($1,$2,'search_web',2)`,[policy,tenant]);
  // Migration installations may already own the initial revision.
  await admin.query(`INSERT INTO finnor_os.domain_policy_revisions(tenant_id,policy_id,action_type,version,requires_confirmation,
    confirmation_timeout_hours,effective_from) VALUES($1,$2,'search_web',1,true,2,clock_timestamp())
    ON CONFLICT(policy_id,version) DO NOTHING`,[tenant,policy]);
  const legacy = await action(-5_400_000,policy);
  const exact = await action(-5_400_000,policy,1);
  await admin.query("UPDATE finnor_os.domain_policies SET confirmation_timeout_hours=1 WHERE id=$1",[policy]);
  assert.equal((await actionState(legacy.id)).due_at?.getTime(),legacy.createdAt+3_600_000);
  assert.equal((await actionState(exact.id)).due_at?.getTime(),exact.createdAt+7_200_000);
  assert.equal(await scheduleDueTick(approvalScans,second,{clock:clock(16),deadlineOnly:true}),1);
  assert(await queue.tick());
  assert.equal((await actionState(legacy.id)).status,"needs_human_review");
  assert.equal((await actionState(exact.id)).status,"pending");
  cases.push({kind:"policy_revision",legacyId:legacy.id,revisionId:exact.id,legacy:await actionState(legacy.id),revision:await actionState(exact.id)});

  const work=await db.receiveWork({tenantId:tenant,userId:actor,channel:"text",instruction:"Recover the existing objective"});
  const loop=randomUUID();
  const due = await admin.query(`INSERT INTO finnor_os.work_objective_loops
    (id,tenant_id,work_id,objective,state,lease_owner,lease_until,initial_channel,success_condition)
    VALUES($1,$2,$3,'Recover only the original iteration','continue','stopped-worker',
      clock_timestamp()+interval '750 milliseconds','text','{"version":1,"mode":"all","criteria":[]}'::jsonb)
    RETURNING lease_until`,[loop,tenant,work.workId]);
  assert.equal(await scheduleDueTick(objectiveScans,second,{clock:clock(17),deadlineOnly:true}),0);
  const leaseUntil=(due.rows[0].lease_until as Date).getTime();
  await sleep(Math.max(0,leaseUntil-Date.now()+25));
  assert.equal(await scheduleDueTick(objectiveScans,second,{clock:clock(17),deadlineOnly:true}),1);
  assert(await queue.tick());
  const ownerJob = await admin.query(`SELECT id,accepted_at,payload FROM finnor_os.jobs
    WHERE type='run_objective_iteration' AND payload->>'objectiveLoopId'=$1`,[loop]);
  assert.equal(ownerJob.rowCount,1);
  assert.equal(ownerJob.rows[0].payload.expectedRevision,1);
  assert.equal(await scheduleDueTick(objectiveScans,second,{clock:clock(18),deadlineOnly:true}),0);
  cases.push({kind:"recover_expired_objective_lease",loopId:loop,deadline:new Date(leaseUntil),job:ownerJob.rows[0],
    originalBoundMs:900_000,latenessMs:finished(leaseUntil,ownerJob.rows[0].accepted_at,900_000)});

  // No message, wait deadline, browser, or unrelated scan to rescue this Work.
  const pending = await db.receiveWork({ tenantId:tenant,userId:actor,channel:"text",instruction:"Wait for the missing consent" });
  const waiting = randomUUID(), step = randomUUID();
  const expiry = await admin.query(`INSERT INTO finnor_os.work_objective_loops
    (id,tenant_id,work_id,objective,state,step_count,initial_channel,success_condition,deadline_at)
    VALUES($1,$2,$3,'Obtain consent','waiting',1,'text','{"version":1,"mode":"all","criteria":[]}',
      clock_timestamp()+interval '2 seconds') RETURNING deadline_at`, [waiting,tenant,pending.workId]);
  const hard = expiry.rows[0].deadline_at as Date;
  await admin.query(`INSERT INTO finnor_os.work_objective_steps
    (id,tenant_id,objective_loop_id,work_id,step_number,idempotency_key) VALUES($1,$2,$3,$4,1,$5)`,
    [step,tenant,waiting,pending.workId,randomUUID()]);
  await db.withTenant(tenant, tx => db.createWorkEventWaitTx(tx, {
    tenantId:tenant,workId:pending.workId,objectiveLoopId:waiting,objectiveStepId:step,objectiveRevision:1,
    conditionSummary:"Wait for the requested consent",waitFor:{eventType:"action.state_changed",correlationId:randomUUID()},
  }));
  let armed = 0;
  assert.equal(await scheduleDueTick(objectiveScans,second,{clock:clock(19),deadlineOnly:true,
    onDeadline: at => { armed = at?.getTime() ?? 0; }}),0);
  assert.equal(armed,hard.getTime(),"The hard limit must wake the scheduler even with an untimed wait");
  await sleep(Math.max(0,armed-Date.now()+25));
  // A verification started before the cutoff cannot claim timely completion
  // by backdating the result or moving the deadline in the final statement.
  await assert.rejects(admin.query(`UPDATE finnor_os.work_objective_loops
    SET state='completed',completed_at=deadline_at-interval '1 second',deadline_at=deadline_at+interval '1 hour'
    WHERE id=$1`,[waiting]),/Objective completion exceeded its hard deadline/);
  assert.equal(await scheduleDueTick(objectiveScans,second,{clock:clock(19),deadlineOnly:true}),1);
  assert(await queue.tick());
  assert.equal(await recoverRunnableObjectives(tenant),0,"An already queued controller is not new work");
  assert.equal(await scheduleDueTick(objectiveScans,second,{clock:clock(20),deadlineOnly:true}),0);
  const closed = await admin.query(`SELECT l.state,w.status,wait.status AS wait_status,
    (SELECT count(*)::int FROM finnor_os.work_events e WHERE e.work_id=w.id AND e.event_type='objective_iteration_finished') AS failures,
    (SELECT count(*)::int FROM finnor_os.work_wake_claims c WHERE c.work_id=w.id) AS claims
    FROM finnor_os.works w JOIN finnor_os.work_objective_loops l ON w.id=l.work_id
      JOIN finnor_os.work_event_waits wait ON wait.objective_loop_id=l.id WHERE l.id=$1`,[waiting]);
  assert.deepEqual(closed.rows,[{state:"failed",status:"failed",wait_status:"cancelled",failures:1,claims:0}]);
  cases.push({kind:"untimed_wait_hard_deadline",loopId:waiting,deadline:hard,disposition:closed.rows[0]});

  await db.releaseComputeControlLease(second);

  const running=startScheduler(approvalScans,200);
  try {
    for (let attempt=0;!running.isLeader() && attempt<20;attempt++) await sleep(25);
    assert(running.isLeader());
    await admin.query("ALTER TABLE finnor_os.scheduler_approval_due DISABLE TRIGGER scheduler_approval_wake");
    const unwoken=await action(500-86_400_000);
    await admin.query("ALTER TABLE finnor_os.scheduler_approval_due ENABLE TRIGGER scheduler_approval_wake");
    const deadline=unwoken.createdAt+86_400_000;
    // Observe admission without inducing JobQueue's 2s empty-claim backoff
    // before the 500ms deadline. Keep the 40 x 50ms observation budget and
    // exercise the same real worker after the autonomous scheduler commits.
    const probeEnds = performance.now() + 40 * 50;
    const pendingJob = async () => (await admin.query<{id:string;accepted_at:Date}>(
      `SELECT id,accepted_at FROM finnor_os.jobs WHERE tenant_id=$1
       AND type='scan_approval_expiry' AND status='queued' AND accepted_at >= $2
       ORDER BY accepted_at,id LIMIT 1`, [tenant,new Date(deadline)],
    )).rows[0];
    let admission = await pendingJob();
    while (!admission && performance.now()<probeEnds) {
      await sleep(Math.min(50,Math.max(0,probeEnds-performance.now())));
      admission=await pendingJob();
    }
    assert(admission && performance.now()<=probeEnds, "Autonomous scheduler did not enqueue the unnotified deadline in time");
    assert(await queue.tick(),"The real worker did not claim the admitted deadline");
    const state=await actionState(unwoken.id);
    assert.equal(state.status,"needs_human_review");
    const delivery=(await admin.query(
      "SELECT job_id,outcome,finished_at FROM finnor_os.job_delivery_attempts WHERE job_id=$1", [admission.id],
    )).rows;
    assert.equal(delivery.length,1);
    assert.equal(delivery[0].outcome,"completed");
    assert(delivery[0].finished_at);
    assert(performance.now()<=probeEnds, "Missed-notification readback exceeded the original local observation window");
    cases.push({kind:"poll_after_missed_wake",actionId:unwoken.id,deadline:new Date(deadline),
      schedulerAdmission:admission,workerDelivery:delivery[0],committedAt:state.committed_at,
      observed:state.status,originalBoundMs:3_600_000,latenessMs:finished(deadline,state.committed_at,3_600_000)});
  } finally { running.stop(); }

  // Optional unscaled run in this fixture's private PostgreSQL instance.
  // Let a real controller and a background worker run without any synthetic tick.
  let soak: Record<string, unknown> | undefined;
  if (process.env.FINNOR_DEADLINE_SOAK === "1") {
    const real = startScheduler(approvalScans);
    const controller = new AbortController();
    const workers = queue.runLoop(500, controller.signal, 1);
    try {
      const started = Date.now();
      const delayed = await action(75_000 - 86_400_000);
      const deadline = delayed.createdAt + 86_400_000;
      const listener = async () => (await admin.query(`SELECT pid FROM pg_stat_activity
        WHERE datname=current_database() AND application_name='finnor-scheduler-deadlines'`)).rows;
      await sleep(10_000);
      const connections = await listener();
      assert.equal(connections.length, 1);
      const cut = await admin.query(`SELECT pg_terminate_backend(pid) AS lost FROM pg_stat_activity
        WHERE datname=current_database() AND application_name='finnor-scheduler-deadlines' AND pid=$1`,
        [connections[0].pid]);
      assert.equal(cut.rows[0]?.lost, true);
      const disconnect = performance.now();
      let restored = false;
      while (!restored && performance.now()-disconnect < 30_000) {
        await sleep(200);
        restored = (await listener()).some(row => row.pid !== connections[0].pid);
      }
      const reconnectMs = Math.ceil(performance.now()-disconnect);
      assert(restored, "The deadline listener did not recover");
      await sleep(Math.max(0,deadline-Date.now()-2000));
      assert.equal((await actionState(delayed.id)).status,"pending");
      const idleJobs = await admin.query(`SELECT count(*)::int AS n FROM finnor_os.jobs
        WHERE tenant_id=$1 AND accepted_at >= $2 AND type='scan_approval_expiry'`, [tenant,new Date(started)]);
      await sleep(Math.max(0,deadline-Date.now()));
      let end = await actionState(delayed.id);
      while (end.status==="pending" && Date.now()<deadline+15_000) {
        await sleep(100);
        end=await actionState(delayed.id);
      }
      assert.equal(end.status,"needs_human_review");
      const latenessMs = finished(deadline,end.committed_at,15_000);
      soak = { durationMs: Date.now()-started, reconnectMs, deadline: new Date(deadline),
        idleApprovalJobs: idleJobs.rows[0].n, latenessMs, status:end.status };
    } finally { controller.abort(); await workers; real.stop(); }
  }

  let discoveryLease:Awaited<ReturnType<typeof db.acquireComputeControlLease>> = null;
  for (let attempt=0;!discoveryLease && attempt<20;attempt++) {
    discoveryLease=await db.acquireComputeControlLease("proactive-scheduler","subscription-fixture");
    if (!discoveryLease) await sleep(25);
  }
  assert(discoveryLease);
  const integration=await admin.query(`INSERT INTO finnor_os.tenant_integrations(tenant_id,capability,binding,mode)
    VALUES($1,'private_equity_source','microsoft_graph','real') RETURNING id`,[tenant]);
  const subscriptionScope=await admin.query(`INSERT INTO finnor_os.integration_source_scopes
    (tenant_id,integration_id,provider,source_kind,provider_scope_type,provider_resource_id,scope_key,
      enabled,disabled_at,sync_strategy,recovery_strategy,configured_by)
    VALUES($1,$2,'microsoft_graph','outlook_mail_folder','mail_folder','qualification','fixture',
      false,clock_timestamp(),'delta','EXACT_DELTA','qualification') RETURNING id`,[tenant,integration.rows[0].id]);
  const scopeId=subscriptionScope.rows[0].id;
  const subscriptions=scans("maintain_integration_subscriptions");
  assert.equal(await scheduleDueTick(subscriptions,discoveryLease,{clock:clock(19)}),0);
  await admin.query(`UPDATE finnor_os.integration_source_scopes SET enabled=true,disabled_at=NULL,
    permission_verified_at=clock_timestamp() WHERE id=$1`,[scopeId]);
  assert.equal(await scheduleDueTick(subscriptions,discoveryLease,{clock:clock(19)}),1);
  assert(await queue.tick());
  const discovery=await admin.query(`SELECT status,idempotency_key,(payload->>'sourceScopeId') AS scope_id
    FROM finnor_os.jobs WHERE tenant_id=$1 AND type='maintain_integration_subscriptions' ORDER BY accepted_at`,[tenant]);
  assert.deepEqual(discovery.rows.map(row=>[row.status,row.scope_id]),[["completed",null],["queued",scopeId]]);
  cases.push({kind:"configured_subscription_discovery",scopeId,job:discovery.rows[0],scopedDelivery:discovery.rows[1]});
  await db.releaseComputeControlLease(discoveryLease);
  await writeFile(output,JSON.stringify({workerRole:visibility.rows[0],schedulerRole:definer.rows[0],cases,soak},null,2)+"\n");
  console.log(`Verified ${cases.length} durable scheduler boundary outcomes.`);
} finally { await fixture.stop(); }
