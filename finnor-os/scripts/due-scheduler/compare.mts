import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

const [, , baselineDir, candidateDir, boundaryFile, output] = process.argv;
assert(baselineDir && candidateDir && boundaryFile && output,
  "Pass the baseline directory, candidate directory, boundary file, and output directory.");

type Job = { tenant_id:string; type:string; status:string; idempotency_key:string; accepted_at:string;
  started_at:string; finished_at:string; outcome:string; last_error?:string; executor?:string|null };
type PersistedOutcome = { kind:string; id?:string; status?:string; deadline?:string; observed_at?:string;
  health?:string; last_check_at?:string; job?:{status:string;idempotency_key:string} };
type Replay = { revision:string; mode:string; smoke:boolean; workload:{tenants:number;ticks:number;activeTenant:number;
  firstTick:string;minutesPerTick:number};scriptSha256:string;node:string;scheduled:number;measuredDbCpuMs:number;
  migrationCpuMs:number;schedulingCpuMs:number;scanCpuMs:number;ownerCpuMs:number;ordinaryAppendMs:number[];
  interactiveReadMs:number[];outcomes:PersistedOutcome[];microsoftScopes:number;inapplicableSubscriptionFailures:number;
  databaseScans:number; schedulerCalls:number;
  results:{scorecards:object[];breakers:object[];readModels:Array<{tenant_id:string;view:string;data:object}>};
  ticks:Array<{clock:string;sweepStartedAt:string;finishedAt:string}> };
type Boundary = {
  kind:string; actionId?:string; loopId?:string; scopeId?:string; deadline?:string; committedAt?:string;
  disposition?:unknown; observed?:string; originalBoundMs?:number; latenessMs?:number;
  job?:{id:string;idempotency_key?:string;accepted_at?:string;status?:string};
};
const completed = (job:Job) => job.status==="completed" && !!job.finished_at && job.outcome==="completed";
async function load(dir:string, mode:string) {
  const [summary, rows] = await Promise.all([readFile(join(dir,"summary.json"),"utf8"),
    readFile(join(dir,"scan-executions.jsonl"),"utf8")]);
  const run = JSON.parse(summary) as Replay;
  const jobs = rows.trimEnd().split("\n").map(row => JSON.parse(row) as Job);
  assert.equal(run.mode,mode);
  assert.equal(run.smoke,false);
  assert.equal(run.scheduled,jobs.length);
  assert.equal(new Set(jobs.map(row=>row.idempotency_key)).size,jobs.length);
  assert.equal(run.microsoftScopes,0);
  const incomplete = jobs.filter(job=>!completed(job));
  assert.equal(incomplete.length,run.inapplicableSubscriptionFailures);
  assert(incomplete.every(job=>mode==="baseline" && job.type==="maintain_integration_subscriptions"
    && job.status==="quarantined" && job.finished_at && job.outcome==="reconciliation_required"
    && job.last_error?.includes("::text[])")));
  return {run,jobs};
}
const [before,after] = await Promise.all([load(baselineDir,"baseline"),load(candidateDir,"candidate")]);
assert.deepEqual(before.run.workload,after.run.workload);
assert.equal(before.run.scriptSha256,after.run.scriptSha256);
assert.equal(before.run.node,after.run.node);
assert.notEqual(before.run.revision,after.run.revision);
assert(before.run.measuredDbCpuMs>0 && after.run.measuredDbCpuMs>0);
assert.equal(before.run.databaseScans,0);
assert(after.run.databaseScans>0);
assert.equal(after.run.databaseScans,after.jobs.filter(job=>job.executor==="scheduler_database").length);
assert.deepEqual(before.run.results.scorecards,after.run.results.scorecards);
assert.deepEqual(before.run.results.breakers,after.run.results.breakers);
const reliabilityViews = (run:Replay) => run.results.readModels.filter(model=>model.view==="reliability")
  .map(({tenant_id,data})=>({tenant_id,data}));
assert.deepEqual(reliabilityViews(before.run),reliabilityViews(after.run));
const workload=before.run.workload;
const base=Date.parse(workload.firstTick);
const names = new Map([["learning_digest",10],["daily_scorecard",10],["purge_retention",10],
  ["scan_reliability_alerts",13],["project_read_models",13],["scan_integration_health",16]]);
function fixtureId(name:string) {
  const h=createHash("sha256").update(name).digest("hex");
  return [h.slice(0,8),h.slice(8,12),"4"+h.slice(13,16),"8"+h.slice(17,20),h.slice(20,32)].join("-");
}
const tenantIds = Array.from({length:workload.tenants},(_,n)=>fixtureId("scheduler-tenant-"+n));
const expected = new Map<string,string>();
for (let tick=0;tick<workload.ticks;tick++) {
  const timestamp = new Date(base+tick*workload.minutesPerTick*60_000).toISOString();
  for (const [job,length] of names) {
    for (const tenant of job==="scan_integration_health"?[tenantIds[workload.activeTenant]]:tenantIds) {
      const key=`scan:${job}:${tenant}:${timestamp.slice(0,length)}`;
      if (!expected.has(key)) expected.set(key,timestamp);
    }
  }
}
const events = JSON.parse(await readFile(boundaryFile,"utf8")) as {cases:Boundary[]};
assert.deepEqual(events.cases.map(event=>event.kind),["deadline_between_sweeps","approval_before_expiry",
  "leader_changed_after_enqueue","missed_index_update","policy_revision","recover_expired_objective_lease",
  "untimed_wait_hard_deadline","poll_after_missed_wake","configured_subscription_discovery"]);
assert.deepEqual(events.cases.find(event=>event.kind==="untimed_wait_hard_deadline")?.disposition,
  {state:"failed",status:"failed",wait_status:"cancelled",failures:1,claims:0});
const originalPeriodicBoundMs=workload.minutesPerTick*60_000;
const maxPeriodicDeliveryMs: Record<string,number> = {};
const expiryOutcomes = new Map([[fixtureId("approval-survives-deploy"),"needs_human_review"],
  [fixtureId("approval-created-between-sweeps"),"needs_human_review"],[fixtureId("approved-before-expiry"),"approved"]]);
const objectiveLoop=fixtureId("due-objective-lease");
for (const run of [before,after]) {
  const byKey=new Map(run.jobs.map(job=>[job.idempotency_key,job]));
  const sweeps=new Map(run.run.ticks.map(tick=>[tick.clock,tick]));
  for (const [id, disposition] of expiryOutcomes) {
    const action=run.run.outcomes.find(outcome=>outcome.kind==="approval" && outcome.id===id);
    assert(action?.deadline && action.observed_at && action.status===disposition,"Incorrect approval disposition "+id);
    const elapsed=Date.parse(action.observed_at)-Date.parse(action.deadline);
    assert(disposition==="approved" ? elapsed<0 : elapsed>=0 && elapsed<=3_600_000,"Incorrect approval timing "+id);
  }
  const recovery=run.run.outcomes.find(outcome=>outcome.kind==="expired_objective_lease" && outcome.id===objectiveLoop);
  assert.equal(recovery?.job?.idempotency_key,`objective:${objectiveLoop}:revision:1:step:1`);
  assert.equal(recovery?.job?.status,"queued");
  assert(run.run.outcomes.some(event=>event.kind==="configured_periodic_health" && event.health==="ok" && event.last_check_at));
  let last=0;
  for (const [key,bucket] of expected) {
    const job = byKey.get(key);
    const sweep = sweeps.get(bucket);
    assert(job && completed(job), "Missing periodic execution "+key);
    assert(sweep && Date.parse(job.accepted_at)>=Date.parse(sweep.sweepStartedAt)
      && Date.parse(job.finished_at)<=Date.parse(sweep.finishedAt), "Wrong periodic sweep "+key);
    const delay=Date.parse(job.finished_at)-Date.parse(sweep.sweepStartedAt);
    assert(Date.parse(job.finished_at)>=Date.parse(job.accepted_at) && delay<=originalPeriodicBoundMs,
      "Late queued periodic execution "+key);
    last=Math.max(last,delay);
  }
  maxPeriodicDeliveryMs[run.run.mode]=last;
}
const p99 = (samples:number[]) => {
  assert(samples.length>=100);
  return [...samples].sort((a,b)=>a-b)[Math.ceil(0.99*samples.length)-1]!;
};
const describe = (data:typeof before) => ({
  revision:data.run.revision,
  dbCpuMs:data.run.measuredDbCpuMs,migrationCpuMs:data.run.migrationCpuMs,schedulingCpuMs:data.run.schedulingCpuMs,scanCpuMs:data.run.scanCpuMs,
  ownerCpuMs:data.run.ownerCpuMs,jobs:data.run.scheduled,inapplicableSubscriptionFailures:data.run.inapplicableSubscriptionFailures,
  databaseScans:data.run.databaseScans,schedulerCalls:data.run.schedulerCalls,
  p99AppendMs:p99(data.run.ordinaryAppendMs),
  p99InteractiveMs:p99(data.run.interactiveReadMs),
});
const baseline=describe(before),candidate=describe(after);
const summary = {
  workload,mandatoryPeriodicExecutions:expected.size,modeledBaselineAttempts:workload.tenants*workload.ticks*17,maxPeriodicDeliveryMs,
  comparisonFixtureSha256:before.run.scriptSha256,baseline,candidate,
  gain:baseline.dbCpuMs/candidate.dbCpuMs,targetMet:candidate.dbCpuMs*100<=baseline.dbCpuMs,
  appendP99Held:candidate.p99AppendMs<=baseline.p99AppendMs,
  interactiveP99Held:candidate.p99InteractiveMs<=baseline.p99InteractiveMs,
  boundaryCases:events.cases,
};
await writeFile(join(output,"due-scheduler-comparison.json"),JSON.stringify(summary,null,2)+"\n");
const ledger=["mode,kind,tenant,subject,execution_key,modeled_bucket_start,deadline,accepted_at,claimed_at,observed_at,outcome,original_bound_ms,elapsed_ms,executor"];
const quote = (value:unknown) => '"'+String(value ?? "").replaceAll('"','""')+'"';
for (const [name,group] of [["baseline",before],["candidate",after]] as const) {
  for (const row of group.jobs) {
    const bucket=expected.get(row.idempotency_key);
    ledger.push([name,bucket?"mandatory_periodic":"scan_delivery",row.tenant_id,row.type,row.idempotency_key,bucket,undefined,
      row.accepted_at,row.started_at,row.finished_at,row.outcome,bucket?originalPeriodicBoundMs:undefined,
      Date.parse(row.finished_at)-Date.parse(row.accepted_at),row.executor??"queue"].map(quote).join(","));
  }
  for (const event of group.run.outcomes) {
    const elapsed=event.deadline && event.observed_at ? Date.parse(event.observed_at)-Date.parse(event.deadline) : undefined;
    ledger.push([name,event.kind,tenantIds[workload.activeTenant],event.id,event.job?.idempotency_key,undefined,event.deadline,
      undefined,undefined,event.observed_at??event.last_check_at,event.status??event.job?.status??event.health,
      event.status==="needs_human_review"?3_600_000:undefined,elapsed,undefined].map(quote).join(","));
  }
}
for (const event of events.cases) ledger.push(["candidate",event.kind,undefined,event.actionId??event.loopId??event.scopeId,
  event.job?.idempotency_key??event.job?.id,undefined,event.deadline,event.job?.accepted_at,undefined,event.committedAt,
  event.observed??event.job?.status??"verified",event.originalBoundMs,event.latenessMs,undefined].map(quote).join(","));
await writeFile(join(output,"finnor-scheduler-due-state-ledger.csv"),ledger.join("\n")+"\n");
console.log(JSON.stringify({gain:summary.gain,targetMet:summary.targetMet,baseline,candidate,mandatoryPeriodicExecutions:expected.size}));
