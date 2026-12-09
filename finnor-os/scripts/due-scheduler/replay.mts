import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";
import { authenticatedApiFixture } from "../frontier5/x1/authenticated-api-fixture.mjs";
import { MIGRATIONS } from "../../packages/db/migrations-bundle";

const [, , mode, destination, smokeArgument] = process.argv;
assert((mode === "baseline" || mode === "candidate") && destination, "Pass baseline or candidate and an evidence directory.");
const output = resolve(destination);
const smoke = smokeArgument === "--smoke";
const workload = { tenants: smoke ? 2 : 12, ticks: smoke ? 5 : 96, minutesPerTick: 15, deadlinePollSeconds: 30,
  firstTick: "2026-01-05T00:00:00.000Z", activeTenant: 0 };
const hash = (input: string) => createHash("sha256").update(input).digest("hex");
const id = (name: string) => {
  const h = hash(name);
  return [h.slice(0,8), h.slice(8,12), "4"+h.slice(13,16), "8"+h.slice(17,20), h.slice(20,32)].join("-");
};
await mkdir(output, { recursive: true });
process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE = "1";
process.env.RATE_LIMIT_IP_PER_MINUTE = "1000";
process.env.RATE_LIMIT_PER_MINUTE = "1000";
const schedulerMigrations = new Set(["postz_zzzzzzzz_durable_scheduler_due_state.sql","postz_zzzzzzzzz_atomic_scheduler_scans.sql"]);
const started = await createNativeOwnerDatabase({ migrationFiles:MIGRATIONS.filter(file=>!schedulerMigrations.has(file.name)) });
const { admin, db } = started;
db.getPool().on("connect", (client: typeof admin) => client.on("notice", (notice: { message?: string }) => {
  if (notice.message?.startsWith("Atomic scheduler scan")) console.log(notice.message);
}));
const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding:"utf8" }).trim();
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding:"utf8" }).trim();
const rawFs = (file: string) => readFileSync(file, "utf8");
const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding:"utf8" }).trim());
assert(hz > 0);
const backend = Number((await admin.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
function proc(pid: number) {
  const stat = rawFs(`/proc/${pid}/stat`);
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}
const postmaster = Number(proc(backend)[1]);
function dbCpu() {
  // Include CPU of already reaped children once, plus each live backend.
  let ticks = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const fields = proc(pid);
      if (pid === postmaster || Number(fields[1]) === postmaster)
        ticks += [11,12,13,14].reduce((sum,i) => sum + Number(fields[i]),0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return ticks * 1000 / hz;
}

const model = await import("../../apps/worker/src/index");
const scheduler = await import("../../apps/worker/src/scheduler");
const tenants = Array.from({ length:workload.tenants },(_, n) => id("scheduler-tenant-"+n));
const owner = id("scheduler-owner"), tenant = tenants[0]!;
const epoch = Date.parse(workload.firstTick);
const realDate = Date;
function atClock(value: number) {
  const ModeledDate = class extends realDate {
    constructor(...args: [] | [number | string | Date]) { super(args.length ? args[0] : value); }
    static override now() { return value; }
  };
  globalThis.Date = ModeledDate as DateConstructor;
}
const durations = { migrationCpuMs:0, schedulingCpuMs:0, scanCpuMs:0, ownerCpuMs:0, schedulerCalls:0 };
const tickRows: object[] = [];
const outcomes: object[] = [];
const starts: number[] = [], reads: number[] = [];
const planned = new Set<string>();
const always = new Set(["scan_reliability_alerts","learning_digest","purge_retention","daily_scorecard","project_read_models"]);
const baselinePrivacy = await db.getPool().query<{ visible: string }>(
  "SELECT count(*) AS visible FROM finnor_os.tenant_vertical_assignments");
let auth: Awaited<ReturnType<typeof authenticatedApiFixture>> | undefined;
let listener: { listening: Promise<void>; pulse(): Promise<boolean>; isCoordinator(): boolean; stop(): Promise<void> } | undefined;
let wakePending = false;

async function seedAction(name: string, offsetSeconds: number) {
  const action = id(name);
  await db.withTenantTransaction(tenant,{},async (_: unknown,client: typeof admin) => {
    await client.query(`INSERT INTO finnor_os.domain_actions(id,tenant_id,action_type,status,created_at)
      VALUES($1,$2,'search_web','pending',clock_timestamp()-$3::int*interval '1 second')`,[action,tenant,offsetSeconds]);
  });
  return action;
}

try {
  for (const t of tenants) {
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Due scheduler qualification')",[t]);
    await admin.query(`INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
      VALUES($1,'private_equity','certification:due-scheduler','fixture') ON CONFLICT (tenant_id)
      DO UPDATE SET vertical_key=excluded.vertical_key,source_system=excluded.source_system`,[t]);
    await admin.query("SELECT finnor_os.ensure_legacy_authority($1)",[t]);
  }
  assert.equal(Number(baselinePrivacy.rows[0]!.visible),0,"Unexpected global visibility on the restricted worker role");
  const restricted = await db.getPool().query<{ visible:string }>("SELECT count(*) AS visible FROM finnor_os.tenant_vertical_assignments");
  assert.equal(Number(restricted.rows[0]!.visible),0);
  // Score the requested completed-sweep baseline. Existing role isolation
  // hides the eligibility table from its unscoped query.
  if (!optimizedScheduler()) {
    await admin.query(`CREATE POLICY scheduler_completed_sweep_fixture ON finnor_os.tenant_vertical_assignments
      FOR SELECT TO finnor_worker USING (source_system='certification:due-scheduler')`);
    await admin.query(`CREATE POLICY scheduler_completed_sweep_fixture ON finnor_os.tenants
      FOR SELECT TO finnor_worker USING (name='Due scheduler qualification')`);
    const completedSweep = await db.getPool().query(`SELECT count(*)::int AS eligible FROM finnor_os.tenants t
      JOIN finnor_os.tenant_vertical_assignments a ON a.tenant_id=t.id WHERE a.vertical_key='private_equity'`);
    assert.equal(completedSweep.rows[0].eligible,tenants.length);
  }
  await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,
    enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,
    activated_at=clock_timestamp() WHERE singleton`,[hash("due-qualification").slice(0,40)]);
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",
    [owner,tenant,owner+"@test.invalid"]);
  await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
    SELECT $1,$2,id,'{"kind":"tenant"}'::jsonb FROM finnor_os.employee_roles
     WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING`,[tenant,owner]);
  await admin.query(`INSERT INTO finnor_os.tenant_integrations(tenant_id,capability,binding,mode)
    VALUES($1,'communications','native','real')`,[tenant]);
  process.env.FINNOR_WORKLOAD_CLASS = "BACKGROUND";
  const background = model.createWorker();
  process.env.FINNOR_WORKLOAD_CLASS = "HEAVY";
  const heavy = model.createWorker();
  delete process.env.FINNOR_WORKLOAD_CLASS;
  const scans = model.ACTIVE_SCHEDULED_SCANS;
  const optimized = optimizedScheduler();
  const events = scheduler as typeof scheduler & {
    listenForSchedulerDeadlines?: (wake:()=>void,connected:()=>void,
      options:{coordinate:boolean;modeledHeartbeat:boolean})=>NonNullable<typeof listener>;
    scheduleDueWake?: (scans:typeof model.ACTIVE_SCHEDULED_SCANS,owner:string,options:{clock:Date;deadlineOnly?:boolean;
      background?:boolean;onDeadline?:(at:Date|null)=>void})=>Promise<{enqueued:number;acquired:boolean}>;
  };
  const listen = events.listenForSchedulerDeadlines;
  const wake = events.scheduleDueWake;
  assert.equal(Boolean(optimized), mode === "candidate");
  const preexisting = await seedAction("approval-survives-deploy",86_401);
  const begin=dbCpu();
  if (optimized) {
    assert.deepEqual(await started.migrate(),MIGRATIONS.map(file=>file.name).filter(name=>schedulerMigrations.has(name)));
    durations.migrationCpuMs=dbCpu()-begin;
  }
  const lease = wake ? null : await db.acquireComputeControlLease("proactive-scheduler","due-replay",3600);
  assert(wake || lease);
  let nextDeadline: Date | null = null;
  const onDeadline = (at: Date | null) => { nextDeadline = at; };
  if (listen) {
    listener=listen(()=>{ wakePending=true; },()=>undefined,{coordinate:!!wake,modeledHeartbeat:true});
    await Promise.race([listener.listening, new Promise<never>((_resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("Deadline listener did not connect")),5_000);
      timer.unref();
    })]);
    assert(!wake || listener.isCoordinator());
  }

  let mid: string | undefined, approved: string | undefined, loop: string | undefined;
  for (let index=0; index<workload.ticks; index++) {
    const clock = epoch + index*workload.minutesPerTick*60_000;
    if (index % 8 === 0) console.log(mode, "modeled sweep",index);
    for (const scan of scans) {
      const requiredTenants = always.has(scan.type) ? tenants : scan.type === "scan_integration_health" ? [tenant] : [];
      const bucket = new Date(clock).toISOString().slice(0,scan.intervalHours>=24?10:13);
      const originalBucket = scan.intervalHours < 1 ? new Date(clock).toISOString().slice(0,16) : bucket;
      for (const t of requiredTenants) planned.add(`scan:${scan.type}:${t}:${originalBucket}`);
    }
    let before = dbCpu();
    if (index===1) {
      mid=await seedAction("approval-created-between-sweeps",86_401);
      approved=await seedAction("approved-before-expiry",0);
      await db.withTenantTransaction(tenant,{},async (_:unknown,client:typeof admin) => {
        await client.query("UPDATE finnor_os.domain_actions SET status='approved' WHERE id=$1",[approved]);
      });
      const work = await db.receiveWork({ tenantId:tenant, userId:owner, channel:"text", instruction:"Scheduler recovery fixture", idempotencyKey:"recovery" });
      loop=id("due-objective-lease");
      await admin.query(`INSERT INTO finnor_os.work_objective_loops(id,tenant_id,work_id,objective,state,initial_channel,lease_owner,lease_until,next_run_at,success_condition)
        VALUES($1,$2,$3,'Recover the original objective','waiting','text','lost-fixture-owner',clock_timestamp()-interval '2 minutes',
          clock_timestamp()-interval '60 seconds','{"version":1,"mode":"all","statement":"Verify the fixture objective","source":"explicit","criteria":[]}'::jsonb)`,
        [loop,tenant,work.workId]);
    }
    durations.ownerCpuMs += dbCpu()-before;
    before=dbCpu();
    if (index>0) for (let seconds=30; seconds<workload.minutesPerTick*60; seconds+=workload.deadlinePollSeconds) {
      if (lease) assert(await db.renewComputeControlLease(lease,3600));
      else assert(await listener?.pulse());
      if (optimized && (!listen || wakePending || nextDeadline !== null && (nextDeadline as Date).getTime()<=Date.now())) {
        wakePending = false;
        const options={ clock:new Date(clock-900_000+seconds*1000),deadlineOnly:true,onDeadline:listen?onDeadline:undefined };
        if (wake) assert((await wake(scans,"due-replay",options)).acquired);
        else await optimized(scans,lease,options);
        durations.schedulerCalls++;
      } else if (!optimized) {
        await db.getPool().query("SELECT state FROM compute_plane_cutover WHERE singleton=true");
        durations.schedulerCalls++;
      }
    }
    if (index>0) {
      if (lease) assert(await db.renewComputeControlLease(lease,3600));
      else assert(await listener?.pulse());
    }
    const sweepStartedAt = new Date();
    if (optimized) {
      wakePending=false;
      const options={clock:new Date(clock),background:true,onDeadline:listen?onDeadline:undefined};
      if (wake) {
        const result=await wake(scans,"due-replay",options);
        assert(result.acquired && result.enqueued>=0);
      } else await optimized(scans,lease,options);
    } else {
      const state = await db.getPool().query("SELECT state FROM compute_plane_cutover WHERE singleton=true");
      assert.equal(state.rows[0].state,"authoritative");
      atClock(clock);
      try { await scheduler.scheduleTick(scans); } finally { globalThis.Date=realDate; }
    }
    durations.schedulerCalls++;
    durations.schedulingCpuMs += dbCpu()-before;

    before=dbCpu();
    const queued=await admin.query<{ workload_class: string; n: number }>(`SELECT workload_class,count(*)::int AS n
      FROM finnor_os.jobs WHERE status='queued' AND run_at<=now() AND idempotency_key LIKE 'scan:%' GROUP BY workload_class`);
    let executed=0;
    for (const group of queued.rows) {
      assert(group.workload_class==="BACKGROUND" || group.workload_class==="HEAVY",JSON.stringify(group));
      const queue=group.workload_class==="BACKGROUND"?background:heavy;
      for (let i=0;i<group.n;i++) {
        assert(await queue.tick(),`${mode} could not deliver ${group.workload_class} job ${i} at sweep ${index}`);
        executed++;
      }
    }
    durations.scanCpuMs += dbCpu()-before;
    tickRows.push({ index,clock:new Date(clock).toISOString(),sweepStartedAt,finishedAt:new Date(),executed });
  }
  if (lease) assert(await db.releaseComputeControlLease(lease));
  await listener?.stop();
  listener=undefined;
  const measured=dbCpu()-begin;
  assert(mid && approved && loop);
  const actions=(await admin.query(`SELECT id,status,created_at,created_at+interval '24 hours' AS deadline,
    pg_xact_commit_timestamp(xmin) AS observed_at FROM finnor_os.domain_actions WHERE id=ANY($1::uuid[])`,
  [[preexisting,mid,approved]])).rows;
  for (const [action, status] of [[preexisting,"needs_human_review"],[mid,"needs_human_review"],[approved,"approved"]]) {
    const observed=actions.find(row=>row.id===action);
    assert.equal(observed?.status,status);
    outcomes.push({ kind:"approval",...observed });
  }
  const recovered=(await admin.query(`SELECT id,status,idempotency_key FROM finnor_os.jobs
    WHERE type='run_objective_iteration' AND payload->>'objectiveLoopId'=$1`,[loop])).rows;
  assert.equal(recovered.length,1,"The original objective must have one recovery delivery");
  outcomes.push({kind:"expired_objective_lease",id:loop,job:recovered[0]});
  const health = (await admin.query(`SELECT health,last_check_at FROM finnor_os.tenant_integrations
    WHERE tenant_id=$1 AND capability='communications'`,[tenant])).rows[0];
  assert.equal(health.health,"ok");
  assert(health.last_check_at);
  outcomes.push({kind:"configured_periodic_health",...health});
  const jobs=(await admin.query(`SELECT j.tenant_id,j.type,j.status,j.idempotency_key,j.accepted_at,j.last_error,
    a.started_at,a.finished_at,a.outcome,a.failure_kind,a.failure_detail,to_jsonb(a)->>'executor' AS executor
    FROM finnor_os.jobs j LEFT JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id
    WHERE j.idempotency_key LIKE 'scan:%' ORDER BY j.idempotency_key`)).rows;
  await writeFile(join(output,"scan-executions.jsonl"),jobs.map(row=>JSON.stringify(row)).join("\n")+"\n");
  const microsoftScopes = Number((await admin.query(`SELECT count(*)::int AS count
    FROM finnor_os.integration_source_scopes WHERE provider='microsoft_graph'`)).rows[0].count);
  assert.equal(microsoftScopes,0);
  const incomplete=jobs.filter(row=>row.status!=="completed" || !row.finished_at || row.outcome!=="completed");
  assert(incomplete.every(row=>!optimized && row.type==="maintain_integration_subscriptions"
    && row.status==="quarantined" && row.outcome==="reconciliation_required" && row.finished_at
    && row.last_error?.includes("::text[])")), "Unexpected incomplete executions: "+JSON.stringify(incomplete.slice(0,2)));
  const mandatory = jobs.filter(row=>always.has(row.type) || row.type==="scan_integration_health" && row.tenant_id===tenant);
  assert.equal(mandatory.length,planned.size);
  for (const job of mandatory) assert(planned.delete(job.idempotency_key));
  assert.equal(planned.size,0);
  if (!smoke && !optimized) assert.equal(jobs.length,workload.tenants*1059);
  const readModels = (await admin.query(`SELECT tenant_id,view,data-'asOf' AS data,updated_at
    FROM finnor_os.read_model_projections ORDER BY tenant_id,view`)).rows;
  const scorecards = (await admin.query(`SELECT tenant_id,log_date,workflow_success_rate,step_latency_p95_ms,retry_rate,
    human_intervention_rate,reconciliation_backlog,dlq_depth,receipt_completeness,llm_spend_usd,llm_calls
    FROM finnor_os.readiness_log ORDER BY tenant_id,log_date`)).rows;
  const breakers = (await admin.query(`SELECT provider,state,consecutive_failures
    FROM finnor_os.provider_circuit_state ORDER BY provider`)).rows;
  assert.equal(readModels.length,tenants.length*2);
  assert.equal(scorecards.length,tenants.length);
  assert.equal(breakers.length,tenants.length*2);
  const { activitySnapshot, reliability } = await import("../../packages/read-models/src/index");
  for (const persisted of readModels) {
    const { asOf: _, ...canonical } = persisted.view==="reliability" ? await reliability(persisted.tenant_id)
      : await activitySnapshot(persisted.tenant_id);
    assert.deepEqual(persisted.data,canonical,`Projection differs from its canonical readback for ${persisted.view}`);
  }
  const results = { readModels, scorecards, breakers };

  auth=await authenticatedApiFixture(repo,owner,()=>undefined);
  let workId:string|undefined;
  for (let i=0;i<(smoke?5:250);i++) {
    let time=performance.now();
    const accepted=await db.receiveWork({ tenantId:tenant,userId:owner,workId,
      channel:"text",instruction:`Append ordinary instruction ${i}`,idempotencyKey:`append-${i}` });
    if(i>=3) starts.push(performance.now()-time);
    workId=accepted.workId;
    time=performance.now();
    const response=await fetch(auth.origin+"/api/works",{headers:{ authorization:"Bearer "+auth.token }});
    assert.equal(response.status,200);
    const view=await response.json() as {works:Array<{id:string}>};
    assert(view.works.some(row=>row.id===workId));
    if(i>=3) reads.push(performance.now()-time);
  }
  await writeFile(join(output,"summary.json"),JSON.stringify({mode,revision,workload,smoke,
    scriptSha256:hash(rawFs(new URL(import.meta.url).pathname)),node:process.version,clkTck:hz,
    measuredDbCpuMs:measured,...durations,scheduled:jobs.length,microsoftScopes,
    inapplicableSubscriptionFailures:incomplete.length,databaseScans:jobs.filter(row=>row.executor==="scheduler_database").length,
    results,outcomes,ordinaryAppendMs:starts,interactiveReadMs:reads,ticks:tickRows},null,2)+"\n");
  console.log(JSON.stringify({mode,scheduled:jobs.length,measuredDbCpuMs:measured,...durations}));
} finally {
  await auth?.close();
  await listener?.stop();
  await started.stop();
}

function optimizedScheduler() {
  return (scheduler as typeof scheduler & {
    scheduleDueTick?: (scans:typeof model.ACTIVE_SCHEDULED_SCANS, lease:unknown, options:{ clock:Date; deadlineOnly?:boolean;
      background?:boolean; onDeadline?:(at:Date|null)=>void })=>Promise<number>;
  }).scheduleDueTick;
}
