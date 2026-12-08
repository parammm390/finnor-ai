import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";
import { ACTIVE_SCHEDULED_SCANS, createWorker } from "../../apps/worker/src/index";
import { listenForSchedulerDeadlines, scheduleDueTick, scheduleDueWake } from "../../apps/worker/src/scheduler";

const output = process.argv[2];
assert(output);
process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE = "1";
const fixture = await createNativeOwnerDatabase();
const { admin, db } = fixture;
const tenant = randomUUID();
const allTypes = ["project_read_models", "daily_scorecard", "scan_integration_health", "scan_reliability_alerts", "learning_digest"];
const scans = (names: string[]) => ACTIVE_SCHEDULED_SCANS.filter(scan => names.includes(scan.type));
const at = (hour: number) => new Date(Date.UTC(2026, 0, 5, hour));

async function facts() {
  const views = await admin.query(`SELECT view,data-'asOf' AS data FROM finnor_os.read_model_projections
    WHERE tenant_id=$1 ORDER BY view`, [tenant]);
  const score = await admin.query(`SELECT to_jsonb(s)-'id'-'created_at' AS data FROM finnor_os.readiness_log s
    WHERE tenant_id=$1`, [tenant]);
  const health = await admin.query(`SELECT health,unresolved_conflicts,last_error,sync_status,freshness_state,reconciliation_status
    FROM finnor_os.tenant_integrations WHERE tenant_id=$1 AND capability='communications'`, [tenant]);
  const circuits = await admin.query(`SELECT provider,state,consecutive_failures FROM finnor_os.provider_circuit_state ORDER BY provider`);
  return { views: views.rows, score: score.rows, health: health.rows, circuits: circuits.rows };
}

async function deliveries() {
  return (await admin.query(`SELECT j.type,j.status,j.idempotency_key,j.attempts,j.claim_fence,j.claim_token,j.lease_owner,
    a.executor,a.outcome,a.claim_fence AS delivery_fence,a.finished_at
    FROM finnor_os.jobs j JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id WHERE j.tenant_id=$1
    ORDER BY j.idempotency_key`, [tenant])).rows;
}

try {
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Scheduler atomic delivery fixture')", [tenant]);
  await admin.query(`INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
    VALUES($1,'private_equity','certification:due-scheduler','fixture')`, [tenant]);
  await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,
    minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,
    activated_at=clock_timestamp() WHERE singleton`, ["c".repeat(40)]);
  await admin.query(`INSERT INTO finnor_os.tenant_integrations(tenant_id,capability,binding,mode)
    VALUES($1,'communications','native','real')`, [tenant]);
  const first = await db.acquireComputeControlLease("proactive-scheduler", "atomic-scan-first");
  assert(first);
  process.env.FINNOR_WORKLOAD_CLASS = "BACKGROUND";
  const queue = createWorker();
  delete process.env.FINNOR_WORKLOAD_CLASS;

  assert.equal(await scheduleDueTick(scans(allTypes), first, { clock: at(0), background: true }), 5);
  const firstDeliveries = await deliveries();
  assert.equal(firstDeliveries.length, 5);
  for (const row of firstDeliveries) {
    assert.equal(row.executor, "scheduler_database");
    assert.equal(row.status, "completed");
    assert.equal(row.outcome, "completed");
    assert.equal(row.attempts, 1);
    assert.equal(row.claim_fence, row.delivery_fence);
    assert.equal(row.claim_token, null);
    assert.equal(row.lease_owner, null);
    assert(row.finished_at);
  }
  const atomicallyObserved = await facts();
  assert.equal(atomicallyObserved.views.length, 2);
  assert.equal(atomicallyObserved.score.length, 1);
  assert.equal(atomicallyObserved.health[0].health, "ok");
  assert.equal(atomicallyObserved.circuits.length, 2);

  // The original handlers independently recompute the same persisted outputs.
  assert.equal(await scheduleDueTick(scans(allTypes), first, { clock: at(24), background: false }), 5);
  for (let i=0; i<5; i++) assert(await queue.tick());
  assert.deepEqual(await facts(), atomicallyObserved);

  const beforeCrash = await deliveries();
  const client = await db.getPool().connect();
  try {
    await client.query("BEGIN");
    const rolledBack = await client.query(`SELECT finnor_os.schedule_database_scans($1,$2,$3,$4,$5,false,512,false,ARRAY[]::text[],3,true) AS n`,
      [first.ownerId,first.token,first.fence,at(48),["project_read_models"]]);
    assert.equal(rolledBack.rows[0].n, 1);
    await client.query("ROLLBACK");
  } finally { client.release(); }
  assert.deepEqual(await deliveries(), beforeCrash);
  assert.deepEqual(await facts(), atomicallyObserved);
  assert(await db.releaseComputeControlLease(first));
  const replacement = await db.acquireComputeControlLease("proactive-scheduler", "atomic-scan-replacement");
  assert(replacement && replacement.fence>first.fence);
  assert.equal(await scheduleDueTick(scans(["project_read_models"]), first, { clock:at(48),background:true }), -1);
  assert.equal(await scheduleDueTick(scans(["project_read_models"]), replacement, { clock:at(48),background:true }), 1);
  assert.equal(await scheduleDueTick(scans(["project_read_models"]), replacement, { clock:at(48),background:true }), 0);

  const shared = await admin.query(`INSERT INTO finnor_os.domain_actions(tenant_id,action_type,status)
    VALUES($1,'search_web','needs_human_review') RETURNING id`, [tenant]);
  const sharedAction = shared.rows[0].id;
  await admin.query(`INSERT INTO finnor_os.action_log(tenant_id,domain_action_id,step,output)
    VALUES($1,$2,'watchdog_nudge_sent','{"nudgeAtHours":12}')`,[tenant,sharedAction]);
  assert.equal(await scheduleDueTick(scans(["project_read_models"]),replacement,{clock:at(49),background:true}),1);
  const activeParity=await facts();
  assert.equal(activeParity.views.find(row=>row.view==="reliability").data.humanInterventionRate,1);
  assert.equal(activeParity.views.find(row=>row.view==="activity-snapshot").data.items[0].detail.domainActionId,sharedAction);
  assert.equal(await scheduleDueTick(scans(["project_read_models"]),replacement,{clock:at(50),background:false}),1);
  assert(await queue.tick());
  assert.deepEqual(await facts(),activeParity);

  // A real circuit opening belongs to the ordinary owner. Its readback occurs
  // without reaching any vendor because the persisted circuit is open.
  await admin.query("UPDATE finnor_os.tenant_integrations SET binding='vapi' WHERE tenant_id=$1", [tenant]);
  await admin.query(`UPDATE finnor_os.provider_circuit_state SET state='open',opened_at=clock_timestamp(),consecutive_failures=3
    WHERE provider=$1`, [`tenant:${tenant}:vapi`]);
  await admin.query(`UPDATE finnor_os.domain_actions SET prediction_diff='{"compared":2,"matched":1}' WHERE id=$1`,[sharedAction]);
  const liveTypes = ["project_read_models", "scan_reliability_alerts", "scan_integration_health"];
  assert.equal(await scheduleDueTick(scans(liveTypes), replacement, { clock:at(51),background:true }), 3);
  const queued = await admin.query("SELECT type FROM finnor_os.jobs WHERE tenant_id=$1 AND status='queued' ORDER BY type", [tenant]);
  assert.deepEqual(queued.rows.map(row=>row.type), [...liveTypes].sort());
  for (let i=0; i<3; i++) assert(await queue.tick());
  const final = await facts();
  assert.equal(final.health[0].health,"down");
  assert.deepEqual(final.views.find(row=>row.view==="reliability").data.predictionAccuracy,
    [{actionType:"search_web",comparedFields:2,matchedFields:1,accuracy:0.5}]);

  const blocked = await scheduleDueWake(scans(["project_read_models"]), "wake-fixture", { clock:at(52),background:true });
  assert.deepEqual(blocked,{enqueued:-1,acquired:false});
  await db.releaseComputeControlLease(replacement);
  const firstListener=listenForSchedulerDeadlines(()=>undefined,()=>undefined,{coordinate:true,modeledHeartbeat:true});
  const secondListener=listenForSchedulerDeadlines(()=>undefined,()=>undefined,{coordinate:true,modeledHeartbeat:true});
  try {
    await Promise.all([firstListener.listening,secondListener.listening]);
    const sessions=[firstListener,secondListener];
    const leader=sessions.find(session=>session.isCoordinator());
    const successor=sessions.find(session=>!session.isCoordinator());
    assert(leader && successor);
    assert.deepEqual(await scheduleDueWake(scans(["project_read_models"]),"wake-fixture",{clock:at(52),background:true}),
      {enqueued:1,acquired:true});
    const cut=await admin.query(`SELECT fence,expires_at<=clock_timestamp() AS released
      FROM finnor_os.compute_control_leases WHERE lease_name='proactive-scheduler'`);
    assert(cut.rows[0].released && Number(cut.rows[0].fence)>replacement.fence);
    const elected=await admin.query(`SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
      WHERE a.application_name='finnor-scheduler-deadlines' AND l.locktype='advisory' AND l.granted`);
    assert.equal(elected.rowCount,1);
    await admin.query("SELECT pg_terminate_backend($1)",[elected.rows[0].pid]);
    for(let attempt=0;!successor.isCoordinator() && attempt<40;attempt++) {
      await new Promise(resolve=>setTimeout(resolve,25));
      await successor.pulse();
    }
    assert(successor.isCoordinator() && !leader.isCoordinator());
    assert.deepEqual(await scheduleDueWake(scans(["project_read_models"]),"wake-fixture-successor",{clock:at(52),background:true}),
      {enqueued:0,acquired:true});
    assert(await queue.tick());
  } finally { await Promise.all([firstListener.stop(),secondListener.stop()]); }

  // A new eligible tenant and a removed admission key are still covered
  // inside an existing bucket.
  await admin.query("UPDATE finnor_os.tenant_integrations SET binding='native' WHERE tenant_id=$1",[tenant]);
  const calendarTypes=["scan_reliability_alerts","project_read_models","learning_digest","purge_retention","daily_scorecard"];
  assert.equal((await scheduleDueWake(scans(calendarTypes),"calendar-first",{clock:at(72),background:true})).enqueued,5);
  const joined=randomUUID();
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'New eligible calendar tenant')",[joined]);
  await admin.query(`INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
    VALUES($1,'private_equity','certification:due-scheduler','fixture')`,[joined]);
  const sameBucket=new Date(at(72).getTime()+15*60_000);
  assert.equal((await scheduleDueWake(scans(calendarTypes),"calendar-member",{clock:sameBucket,background:true})).enqueued,5);
  const removed=await admin.query(`DELETE FROM finnor_os.jobs WHERE tenant_id=$1 AND status='queued' AND type='purge_retention'
    RETURNING idempotency_key`,[joined]);
  assert.equal(removed.rowCount,1);
  assert.equal((await scheduleDueWake(scans(calendarTypes),"calendar-repair",{clock:sameBucket,background:true})).enqueued,1);
  const repaired=await admin.query("SELECT status FROM finnor_os.jobs WHERE idempotency_key=$1",[removed.rows[0].idempotency_key]);
  assert.deepEqual(repaired.rows,[{status:"queued"}]);
  await writeFile(output,JSON.stringify({tenant,atomicallyObserved,activeParity,final,firstDeliveries,deliveries:await deliveries(),
    rollbackSurvivedHandoff:true,sessionLossAndLegacyFence:true,calendarRepair:removed.rows[0].idempotency_key},null,2)+"\n");
  console.log("Verified atomic receipts, canonical output parity, rollback and fenced handoff, and live handler fallback.");
} finally {
  await fixture.stop();
}
