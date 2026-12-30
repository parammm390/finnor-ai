import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { expect, it } from "vitest";
import { closePool, getPool, COMPUTE_CUTOVER_EPOCH, PRODUCTION_JOB_CONTRACTS, WORKLOAD_CLASSES,
  type WorkloadClass } from "@finnor/db";
import { SEED_TENANT_ID } from "../../../packages/db/seed";
import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import { JobQueue, RetryableJobError } from "../../../apps/worker/src/queue";

const kinds = {REALTIME:"release_probe",INTERACTIVE:"process_instruction",HEAVY:"purge_retention",
  BACKGROUND:"learning_digest"} as const;
const summary = (xs: number[]) => {
  const values = xs.slice().sort((a,b)=>a-b);
  const p = (n:number) => values[Math.ceil(values.length*n)-1] ?? null;
  return {n:values.length,p50:p(.5),p95:p(.95),p99:p(.99),max:p(1)};
};
type Sample = { lane:WorkloadClass; age:number; latency:number; service:number; attempts:number };
type Plane = Record<WorkloadClass,{workerConcurrency:number;cpu:number;memory:number;minTasks:number;maxTasks:number;ageTargetSeconds:number}>;
const sum = (values:number[]) => values.reduce((a,b)=>a+b,0);

async function burst(plane:Plane, count:number, offset:number, peer?:string) {
  const prefix = "cloud-load:"+randomUUID()+":";
  const pool = getPool(), classes = WORKLOAD_CLASSES;
  const begin = process.cpuUsage();
  const testStart = performance.now();
  let maxRss=0, maxCheckedOut=0, maxWaiting=0, tokens=0, requests=0, failures=0;
  const sample = () => {
    maxRss=Math.max(maxRss,process.memoryUsage.rss());
    maxCheckedOut=Math.max(maxCheckedOut,pool.totalCount-pool.idleCount);
    maxWaiting=Math.max(maxWaiting,pool.waitingCount);
  };
  const probe = setInterval(sample,10);
  const seen = new Set<number>();
  const queues = new Map<WorkloadClass,JobQueue>();
  try {
    for (const lane of classes) {
      const queue = new JobQueue(prefix+lane,30,lane);
      const type = kinds[lane];
      queue.register(type,async payload => {
        if (payload.burst !== prefix || typeof payload.index !== "number") throw Error("FOREIGN_LOAD_JOB");
        const first = !seen.has(payload.index);
        seen.add(payload.index);
        // Only the handlers are synthetic. Exercise actual durable delivery,
        // completion fencing and requeue. No model endpoint or billable IO.
        if (lane==="HEAVY") { await wait(240); tokens+=800; ++requests; }
        if (lane==="REALTIME") await wait(4);
        if (lane==="INTERACTIVE") { await wait(16); tokens+=90; ++requests; }
        if (lane==="BACKGROUND") {
          await wait(35);
          if (payload.throttle && first) {
            ++failures; ++requests;
            throw new RetryableJobError("simulated provider throttle",1000);
          }
          tokens+=50; ++requests;
        }
      },PRODUCTION_JOB_CONTRACTS[type]);
      queues.set(lane,queue);
    }
    let throttled = false;
    const assignment = Array.from({length:count},(_,i)=>classes[(i+offset)%classes.length]!);
    for (const [index,lane] of assignment.entries()) {
      const throttle: boolean = lane === "BACKGROUND" && !throttled && count >= classes.length;
      throttled ||= throttle;
      await queues.get(lane)!.enqueue(kinds[lane],{burst:prefix,index,throttle,
        ...(lane==="REALTIME"?{}:{tenantId:peer && Math.floor(index/classes.length)%2 ? peer : SEED_TENANT_ID})},prefix+index,"batch",lane==="REALTIME"?100:0);
    }
    const readyAt = performance.now();
    const tasks = classes.map(async lane=>{
      const expected = assignment.filter(l=>l===lane).length;
      if (!expected) return;
      const slots=plane[lane].workerConcurrency*plane[lane].minTasks;
      const queue=queues.get(lane)!;
      let done=0;
      while (done < expected) {
        if (performance.now()-readyAt>20000) throw Error("DRAIN_TIMEOUT_"+lane);
        const claimed = await Promise.all(Array.from({length:Math.min(slots,expected-done)},()=>queue.tick()));
        if (claimed.every(ok=>!ok)) await wait(25);
        const state=await pool.query(`SELECT status,count(*)::int n FROM jobs
          WHERE idempotency_key LIKE $1 AND workload_class=$2 GROUP BY status`,[prefix+"%",lane]);
        if (state.rows.some(r=>!["completed","queued","running","retry"].includes(r.status))) throw Error("UNEXPECTED_JOB_STATUS_"+JSON.stringify(state.rows));
        done=state.rows.find(r=>r.status==="completed")?.n ?? 0;
      }
    });
    await Promise.all(tasks);
    const elapsed = performance.now()-testStart;
    const rows=(await pool.query<Sample>(`
      SELECT j.workload_class AS lane,
        (extract(epoch FROM min(d.started_at)-j.accepted_at)*1000)::float8 AS age,
        (extract(epoch FROM j.completed_at-j.accepted_at)*1000)::float8 AS latency,
        sum(extract(epoch FROM d.finished_at-d.started_at)*1000)::float8 AS service,
        count(*)::int AS attempts
      FROM jobs j JOIN job_delivery_attempts d ON d.job_id=j.id
      WHERE j.idempotency_key LIKE $1 AND j.status='completed' GROUP BY j.id`,[prefix+"%"])).rows;
    const cpu = process.cpuUsage(begin);
    sample();
    expect(rows).toHaveLength(count);
    expect(seen.size).toBe(count);
    expect(sum(rows.map(x=>x.attempts))).toBe(count+Number(throttled));
    expect(failures).toBe(Number(throttled));
    expect(rows.every(r=>[r.age,r.latency,r.service].every(n=>Number.isFinite(n)&&n>=0))).toBe(true);
    const breakdown = classes.map(lane=>{
      const laneRows=rows.filter(r=>r.lane===lane);
      const limit = plane[lane].ageTargetSeconds*1000;
      const slots = plane[lane].minTasks*plane[lane].workerConcurrency;
      const service = sum(laneRows.map(r=>r.service));
      return {lane,slots,ageTargetMs:limit,queueMs:summary(laneRows.map(r=>r.age)),
        endToEndMs:summary(laneRows.map(r=>r.latency)),serviceMs:summary(laneRows.map(r=>r.service)),
        serviceTotalMs:service,lateStarts:laneRows.filter(r=>r.age>=limit).length,
        attemptCount:sum(laneRows.map(r=>r.attempts))};
    });
    return {count,offset,tenants:peer?2:1,heavySlots:plane.HEAVY.minTasks*plane.HEAVY.workerConcurrency,elapsedMs:elapsed,admissionMs:readyAt-testStart,jobsPerSecond:1000*count/elapsed,
      endToEndMs:summary(rows.map(r=>r.latency)),breakdown,
      process:{cpuMs:(cpu.user+cpu.system)/1000,maxRssBytes:maxRss,maxCheckedOut,maxWaiting,
        poolLimit:pool.options.max,observedSpare:(pool.options.max??0)-maxCheckedOut},
      simulatedProvider:{requests,tokens,tokensPerSecond:1000*tokens/elapsed,throttles:failures,
        retries:sum(rows.map(r=>r.attempts-1)),billedUSD:0,realPriceUnknown:true}};
  } finally { clearInterval(probe); }
}

const output=process.env.FINNOR_CLOUD_TRAFFIC_FILE;
it.skipIf(!output)("measures real queue delivery at four concurrent burst sizes with mixed simulated handlers",async()=>{
  const db=process.env.DATABASE_URL!;
  if (process.env.FINNOR_SCOPE3_DISPOSABLE_DB!=="1" || new URL(db).hostname!=="127.0.0.1" ||
      !/^\/finnor_scope3_cert_[a-f0-9_]+$/.test(new URL(db).pathname)) throw Error("Dedicated disposable database required");
  assertDisposableDatabaseTarget(db,"CLOUD traffic");
  try {
    const config=JSON.parse(await readFile(new URL("../../../../infra/deployment/production.contract.json",import.meta.url),"utf8"));
    const plane:Plane=config.topology.computePlane.classes;
    const pool=getPool();
    expect((await pool.query(`SELECT id FROM jobs WHERE status IN ('queued','running') AND type=ANY($1::text[])`,[Object.values(kinds)])).rowCount).toBe(0);
    await pool.query(`UPDATE compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
      minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
      activated_release_sha=$2,activated_at=clock_timestamp(),updated_at=clock_timestamp() WHERE singleton=true`,
      [COMPUTE_CUTOVER_EPOCH,"b".repeat(40)]);
    const samples=[];
    for (const n of [1,7,16,32]) {
      for (let rotation=0;rotation<WORKLOAD_CLASSES.length;rotation++) samples.push(await burst(plane,n,rotation));
    }
    // Equal arrival mix and handler work. Counterbalance pair order and
    // preserve the same per-tenant ceilings. More slots need not help.
    const other=randomUUID();
    await pool.query("INSERT INTO tenants(id,name) VALUES($1,'Independent load peer')",[other]);
    await pool.query(`INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,version,effective_from,source_system,created_by)
      VALUES($1,'private_equity',1,now(),'certification:cloud','system:certification') ON CONFLICT(tenant_id) DO NOTHING`,[other]);
    const expanded=structuredClone(plane);
    expanded.HEAVY.minTasks++;
    expect(expanded.HEAVY.minTasks).toBeLessThanOrEqual(expanded.HEAVY.maxTasks);
    const pairs=[];
    for (const peer of [undefined,other]) {
      for (let rotation=0;rotation<WORKLOAD_CLASSES.length;rotation++) {
        const variants=rotation%2===0?[plane,expanded]:[expanded,plane];
        const left=await burst(variants[0]!,32,rotation,peer), right=await burst(variants[1]!,32,rotation,peer);
        const [base,plus]=rotation%2===0?[left,right] as const:[right,left] as const;
        expect(plus.simulatedProvider).toMatchObject({requests:base.simulatedProvider.requests,
          tokens:base.simulatedProvider.tokens,retries:base.simulatedProvider.retries});
        pairs.push({base,plus,elapsedSavedMs:base.elapsedMs-plus.elapsedMs,
          deltaCpuMs:plus.process.cpuMs-base.process.cpuMs});
      }
    }
    await writeFile(output!,JSON.stringify({schema:1,engine:"PostgreSQL JobQueue",provider:"simulated",
      sampling:"one process, four rotations each, nearest rank, queue includes burst insertion",
      samples,pairs},null,2)+"\n",{mode:0o600});
  } finally { await closePool(); }
},300000);
