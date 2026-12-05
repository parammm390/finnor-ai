import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import {
  CANONICAL_COMPUTE_TELEMETRY_SQL, MAINTAINED_COMPUTE_TELEMETRY_SQL, COMPUTE_TELEMETRY_QUERY_NAME,
  computeTelemetryQueryParameters, computeTelemetrySnapshotFromRow, deriveComputeScalePressure,
  type ComputeTelemetryRow,
} from "../../packages/db/compute-telemetry.ts";
import { createOwnerFixture, installAggregate, actualClaimSql, RELEASE_SHA, MIGRATION_HEAD,
  classNames, classTypes, sha256, migrationUrl, type ClassName } from "./fixture.mts";
import { withLocalPostgres, backendPid, measuredDatabase, percentile, postgresCpuCounters, cpuCounterDelta,
  type DisposablePostgres } from "./local-postgres.mts";

const FROZEN_PROTOCOL = {
  version: 2, population: [10_000,1_000_000], eligibleFraction:0.5, delayedFraction:0.5,
  publicationTicks:1_440, publicationPeriodSeconds:60, classPublicationsPerTick:4,
  delayedHorizonSeconds:86_400, exactTimeResolution:"PostgreSQL microseconds",
  timePermutationMultiplier:48_271, tenantCount:64, payloadPaddingBytes:128,
  sourceJobTransitionsPerTick:4, heartbeatPairsPerTick:4, forcedRepairs:1,
  electedPublisherRenewalsPerTickPerClass:2, durablePublicationWritesPerTickPerClass:1,
  publisherConnectionTakeovers:1,
  claimConcurrency:1, simultaneousPublicationReaders:4, claimTailSamples:240,claimTailMix:"equal four workload classes",
  sourceTransitionReplay:"Canonical queued IDs ordered by exact run_at/id and frozen before scoring; every replay validates due time, class, compatibility, tenant and epoch",
  revisionReason:"The v1 diagnostic spent most wall time repeating unchanged claim selection. V2 replays the same valid durable source transitions, meters their added CPU, and separately verifies actual native claim p99; all publication and oracle queries remain.",
  clock:"accelerated historical exact cuts; production clock and live AWS propagation are not certified",
  cpuCounter:"All PostgreSQL processes, including PostgreSQL18 I/O workers: Linux /proc/PID/schedstat first field",
  cpuAccounting:"publication + timed advance + full migration bootstrap + full forced repair + added transition/heartbeat/vacuum CPU; independent oracle CPU reported separately",
};
type ScalarRow = Pick<ComputeTelemetryRow,"queued"|"oldest_age"|"running"|"task_count"|"active_connections">;
type Publication = { tick:number; workloadClass:ClassName; cut:string; eligibleQueued:number; oldestEligibleAgeSeconds:number;
  runningJobs:number; activeSseConnections:number; freshRunningTasks:number; backlogPerTask:number; scalePressure:number };
type Transition = { id:string; tenant_key:string; run_at:string };

function publication(row: ScalarRow, workloadClass: ClassName, tick:number, cut:string): Publication {
  const inputs = { workloadClass,eligibleQueued:Number(row.queued),oldestEligibleAgeSeconds:Number(row.oldest_age ?? 0),
    runningJobs:Number(row.running),activeSseConnections:Number(row.active_connections),freshRunningTasks:Number(row.task_count) };
  return { tick,cut,...inputs,...deriveComputeScalePressure(inputs) };
}

async function seed(client:pg.Client,population:number,base:string) {
  await client.query(`INSERT INTO tenants(id,name)
    SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'Telemetry tenant '||n
      FROM generate_series(2,64) n ON CONFLICT DO NOTHING`);
  await client.query(`INSERT INTO jobs(id,tenant_id,type,payload,run_at,lane,priority,idempotency_key)
    SELECT md5('telemetry:'||n)::uuid,
      CASE WHEN n%4=0 THEN NULL ELSE ('00000000-0000-4000-8000-'||lpad(((n/4)%64+1)::text,12,'0'))::uuid END,
      CASE n%4 WHEN 0 THEN 'release_probe' WHEN 1 THEN 'process_instruction' WHEN 2 THEN 'learning_digest' ELSE 'purge_retention' END,
      jsonb_build_object('fixture',n,'padding',repeat('x',128)),
      CASE WHEN (n/4)%2=0 THEN $2::timestamptz-n*interval '1 microsecond'
        ELSE $2::timestamptz+(((n::bigint*48271)%$1::bigint)*86400000000/$1::bigint+1)*interval '1 microsecond' END,
      'batch',0,'telemetry:'||n FROM generate_series(1,$1::integer) n`, [population,base]);
  await client.query("ANALYZE jobs; ANALYZE compute_tenant_claim_state");
}

async function beats(client:pg.Client,cut:string,tick:number) {
  await client.query(`INSERT INTO worker_heartbeat(id,last_beat_at,meta)
    SELECT 'paired:'||c,$1::timestamptz,jsonb_build_object('serviceClass',c,'draining',false,'taskArn','fixture:'||c,
      'activeSseConnections',CASE WHEN c='REALTIME' THEN $2::int ELSE 0 END)
      FROM unnest(ARRAY['REALTIME','INTERACTIVE','BACKGROUND','HEAVY']) c
    ON CONFLICT(id) DO UPDATE SET last_beat_at=EXCLUDED.last_beat_at,meta=EXCLUDED.meta`,[cut,tick%20===0?1000:tick%3]);
  await client.query(`INSERT INTO service_release_heartbeats(service,instance_id,release_sha,build_id,version,release_source,migration_head,environment,last_beat_at)
    SELECT 'compute-'||lower(c),'paired:'||c,$2,'fixture','fixture','fixture',$3,'disposable-test',$1::timestamptz
      FROM unnest(ARRAY['REALTIME','INTERACTIVE','BACKGROUND','HEAVY']) c
    ON CONFLICT(service,instance_id) DO UPDATE SET last_beat_at=EXCLUDED.last_beat_at`,[cut,RELEASE_SHA,MIGRATION_HEAD]);
}

async function claim(client:pg.Client,sql:string,cut?:string,workloadClass:ClassName="INTERACTIVE",beforeWrite?:()=>Promise<void>) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('finnor.compute_epoch','3',true),set_config('finnor.workload_class',$1,true)",[workloadClass]);
    const aging={REALTIME:5,INTERACTIVE:60,BACKGROUND:900,HEAVY:1800}[workloadClass];
    const inflight=workloadClass==="REALTIME"||workloadClass==="HEAVY"?1:2;
    const args:unknown[]=[JSON.stringify([{ type:classTypes[workloadClass],protocolVersion:1 }]),workloadClass,aging,inflight];
    if(cut!==undefined) args.push(cut);
    const selected = await client.query(cut===undefined?sql:sql.replaceAll(/\bnow\(\)/g,"$5::timestamptz"),args);
    const row = selected.rows[0];
    if (row) {
      await beforeWrite?.();
      await client.query("UPDATE jobs SET status='running',lease_owner='paired-worker',lease_expires_at=clock_timestamp()+interval '30 seconds',claim_token=gen_random_uuid(),claim_fence=claim_fence+1 WHERE id=$1",[row.id]);
      await client.query("UPDATE compute_tenant_claim_state SET last_claimed_at=clock_timestamp(),claim_count=claim_count+1 WHERE workload_class=$1 AND tenant_key=$2",[workloadClass,row.tenantKey]);
    }
    await client.query("COMMIT");
    return row?.id as string | undefined;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
}

async function transitions(client:pg.Client,tick:number,cut:string,transition:Transition) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL finnor.compute_epoch='3'; SET LOCAL finnor.workload_class='INTERACTIVE'");
    const claimed=await client.query(`UPDATE jobs SET status='running',lease_owner='paired-worker',
      lease_expires_at=clock_timestamp()+interval '30 seconds',claim_token=gen_random_uuid(),claim_fence=claim_fence+1
      WHERE id=$1 AND tenant_key=$3 AND tenant_key<>'__missing_tenant__' AND workload_class='INTERACTIVE'
        AND type='process_instruction' AND protocol_version=1 AND required_compute_epoch<=3
        AND status='queued' AND run_at<=$2::timestamptz
        AND EXISTS(SELECT 1 FROM compute_plane_cutover WHERE singleton AND state='authoritative') RETURNING id`,
    [transition.id,cut,transition.tenant_key]);
    assert.equal(claimed.rowCount,1,"The frozen source transition is no longer eligible at its exact cut");
    await client.query("UPDATE compute_tenant_claim_state SET last_claimed_at=clock_timestamp(),claim_count=claim_count+1 WHERE workload_class='INTERACTIVE' AND tenant_key=$1",[transition.tenant_key]);
    await client.query("COMMIT");
  } catch(error) { await client.query("ROLLBACK");throw error; }
  await client.query("UPDATE jobs SET status='completed',completed_at=clock_timestamp(),claim_token=NULL WHERE id=$1",[transition.id]);
  const result = await client.query(`INSERT INTO jobs(id,tenant_id,type,payload,run_at,idempotency_key)
    VALUES(md5('paired-added:'||$1::text)::uuid,'00000000-0000-4000-8000-000000000001','learning_digest','{}',
      $2::timestamptz+interval '2 minutes','paired-added:'||$1::text) RETURNING id`,[tick,cut]);
  await client.query("UPDATE jobs SET run_at=$2::timestamptz+interval '4 minutes' WHERE id=$1",[result.rows[0]!.id,cut]);
  await beats(client,cut,tick);
}

async function vacuumAll(client:pg.Client) {
  const tables = (await client.query<{ table_name:string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='finnor_os' AND table_type='BASE TABLE' ORDER BY table_name")).rows;
  for (const { table_name } of tables) {
    if (!/^[a-z0-9_]+$/.test(table_name)) throw new Error("Unexpected fixture relation");
    await client.query(`VACUUM (ANALYZE) finnor_os.${table_name}`);
  }
  await client.query("CHECKPOINT");
}

async function controlWriteCosts(db:DisposablePostgres,client:pg.Client,maintained:boolean,publications:Publication[],payloads:unknown[]) {
  const owner=await readFile(new URL("../../packages/db/compute-control.ts",import.meta.url),"utf8");
  const helper=owner.split("export async function writeComputeTelemetryPublication(")[1]?.split("export function startComputeControlLeadership")[0];
  const fencedSql=helper && /const result = await client\.query\(`([\s\S]*?)`, \[/.exec(helper)?.[1];
  if(!fencedSql || fencedSql.includes("${")) throw new Error("Publication fence SQL owner extraction boundary changed");
  // These writes measure the durable control path in the disposable database.
  // A replayed historical pressure row is not emitted as a current metric. The
  // real-time lease/proof envelope exists only to exercise every SQL predicate.
  const identities=new Map<ClassName,{token:string;validUntil:string}>();
    const acquisition=await measuredDatabase(db,async()=>{
    for(const workloadClass of classNames) {
      const row=(await client.query(`INSERT INTO compute_control_leases(lease_name,owner_id,lease_token,fence,expires_at)
        VALUES($1,'paired-publisher',gen_random_uuid(),1,clock_timestamp()+interval '1 hour')
        ON CONFLICT(lease_name) DO UPDATE SET expires_at=clock_timestamp()+interval '1 hour'
        RETURNING lease_token::text token,expires_at::text AS valid_until`,[`telemetry:${workloadClass}`])).rows[0]!;
      identities.set(workloadClass,{token:row.token,validUntil:row.valid_until});
    }
  });
  const writes=await measuredDatabase(db,async()=>{
    for(const [index,row] of publications.entries()) {
      const identity=identities.get(row.workloadClass)!;
      if(maintained) {
        const result:pg.QueryResult=await client.query(fencedSql,[`telemetry:${row.workloadClass}`,"paired-publisher",identity.token,1,
          `${row.workloadClass}:paired-publisher`,RELEASE_SHA,"healthy",JSON.stringify(payloads[index]),null,identity.validUntil]);
        assert.equal(result.rowCount,1);
      } else {
        await client.query(`INSERT INTO compute_telemetry_publications(publisher_id,release_sha,status,snapshot,published_at,error)
          VALUES($1,$2,'healthy',$3::jsonb,clock_timestamp(),NULL)
          ON CONFLICT(publisher_id) DO UPDATE SET release_sha=EXCLUDED.release_sha,status=EXCLUDED.status,
            snapshot=EXCLUDED.snapshot,published_at=EXCLUDED.published_at,error=NULL`,
        [`${row.workloadClass}:paired-publisher`,RELEASE_SHA,JSON.stringify(payloads[index])]);
      }
    }
  });
  const renewals=await measuredDatabase(db,async()=>{
    for(const row of publications) {
      const identity=identities.get(row.workloadClass)!;
      for(let n=0;n<2;n++) await client.query(`UPDATE compute_control_leases
        SET heartbeat_at=clock_timestamp(),expires_at=clock_timestamp()+interval '90 seconds'
        WHERE lease_name=$1 AND owner_id=$2 AND lease_token=$3 AND fence=$4 AND expires_at>clock_timestamp()`,
      [`telemetry:${row.workloadClass}`,"paired-publisher",identity.token,1]);
    }
  });
  return { leaseAcquisitionCpuMs:acquisition.cpuMs,durablePublicationCpuMs:writes.cpuMs,leaseRenewalCpuMs:renewals.cpuMs,publicationWrites:publications.length,
    leaseRenewals:publications.length*2,fenceSqlSha256:sha256(fencedSql),
    scope:"cost-only current-time SQL control replay; historical source cuts are never emitted as healthy live metrics" };
}

async function claimTail(db:DisposablePostgres,database:string,maintained:boolean,claimSql:string,samples:number) {
  const reader=await db.client(database),writer=await db.client(database);
  const repairer=await db.client(database),inspector=await db.client(database);
  const writerPid=await backendPid(writer);
  const latency:number[]=[], freshness:number[]=[];
  const perClass=Object.fromEntries(classNames.map(c=>[c,[] as number[]])) as Record<ClassName,number[]>;
  let repairOverlapObserved=false,repairWallMs:number|null=null;
  try {
    for (let n=0;n<samples;n++) {
      const className=classNames[n%classNames.length]!;
      let repair:Promise<void>|undefined;
      const startRepair=maintained&&n===Math.floor(samples/2)?async()=>{
        await repairer.query("BEGIN");
        await repairer.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='5s'");
        await repairer.query("LOCK TABLE jobs IN SHARE MODE");
        const started=performance.now();
        const cut=(await repairer.query("SELECT clock_timestamp()::text cut")).rows[0]!.cut;
        repair=(async()=>{
          try {
            await repairer.query("SELECT reconcile_compute_telemetry($1,$2)",[className,cut]);
            const pair=(await repairer.query<{canonical:ScalarRow;maintained:ComputeTelemetryRow}>(`
              SELECT row_to_json(c) canonical,row_to_json(m) maintained FROM (${CANONICAL_COMPUTE_TELEMETRY_SQL}) c
              CROSS JOIN (${MAINTAINED_COMPUTE_TELEMETRY_SQL}) m`,
            computeTelemetryQueryParameters({workloadClass:className,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD},cut))).rows[0]!;
            for(const key of ["queued","oldest_age","running","task_count","active_connections"] as const) {
              assert.equal(Number(pair.canonical[key]??0),Number(pair.maintained[key]??0));
            }
            const blocked=await inspector.query("SELECT wait_event_type='Lock' AS blocked FROM pg_stat_activity WHERE pid=$1",[writerPid]);
            repairOverlapObserved=blocked.rows[0]?.blocked===true;
            await repairer.query("COMMIT");repairWallMs=performance.now()-started;
          } catch(error) { await repairer.query("ROLLBACK");throw error; }
        })();
      }:undefined;
      const read = (async () => {
        const started=performance.now();
        const cut=(await reader.query("SELECT clock_timestamp()::text cut")).rows[0]!.cut;
        const args=computeTelemetryQueryParameters({ workloadClass:className,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD },cut);
        if (maintained) {
          await reader.query("BEGIN");
          await reader.query("SELECT advance_compute_telemetry($1,$2,$3)",[className,cut,1_000_000]);
          await reader.query({name:COMPUTE_TELEMETRY_QUERY_NAME,text:MAINTAINED_COMPUTE_TELEMETRY_SQL,values:args});
          await reader.query("COMMIT");
        } else await reader.query(CANONICAL_COMPUTE_TELEMETRY_SQL,args);
        freshness.push(performance.now()-started);
      })();
      const write = (async () => {
        const started=performance.now();
        const id=await claim(writer,claimSql,undefined,className,startRepair);
        const elapsed=performance.now()-started;
        latency.push(elapsed);perClass[className].push(elapsed);
        if(id) await writer.query("UPDATE jobs SET status='completed',claim_token=NULL WHERE id=$1",[id]);
      })();
      await Promise.all([read,write]);
      if(repair) await repair;
    }
    return { samples,claimP50Ms:percentile(latency,.5),claimP95Ms:percentile(latency,.95),claimP99Ms:percentile(latency,.99),
      publicationP99Ms:percentile(freshness,.99),claimSamplesMs:latency,publicationSamplesMs:freshness,
      claimP99ByClassMs:Object.fromEntries(classNames.map(c=>[c,percentile(perClass[c],.99)])),
      claimMaxMs:Math.max(...latency),forcedRepairs:maintained?1:0,repairOverlapObserved,repairWallMs,
      scope:"actual CLASS_CLAIM_SQL plus durable job/fairness claim transaction; simultaneous actual telemetry SQL; no business handler or CloudWatch propagation" };
  } finally { await reader.end();await writer.end();await repairer.end();await inspector.end(); }
}

async function runRevision(db:DisposablePostgres,database:string,maintained:boolean,population:number,ticks:number,base:string,trace:Transition[],expected?:Publication[]) {
  const client=await db.client(database),observer=await db.client(database);
  const readers=await Promise.all(classNames.map(()=>db.client(database)));
  const oracles=await Promise.all(classNames.map(()=>db.client(database)));
  const retiredReaders:pg.Client[]=[];
  await client.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  // A fixture timeline is replayed in the past. Production migration bootstrap
  // still runs unchanged and is charged; resetting only the test clock is logged
  // separately and excluded from production telemetry cost.
  let bootstrapCpuMs=0,clockAlignmentCpuMs=0,migrationSha256:string|undefined;
  if(maintained) {
    const installed=await measuredDatabase(db,()=>installAggregate(client));
    bootstrapCpuMs=installed.cpuMs;migrationSha256=installed.result;
    clockAlignmentCpuMs=(await measuredDatabase(db,async()=>{
      for(const workloadClass of classNames) await client.query("SELECT reconcile_compute_telemetry($1,$2)",[workloadClass,base]);
    })).cpuMs;
  }
  // Disable asynchronous per-table vacuum only inside this measurement fixture;
  // one fully charged VACUUM/ANALYZE+checkpoint closes each paired run. This
  // avoids silently losing CPU from a child process that exits between samples.
  const tableNames=(await client.query<{ table_name:string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='finnor_os' AND table_type='BASE TABLE'")).rows;
  for(const {table_name} of tableNames) await client.query(`ALTER TABLE finnor_os.${table_name} SET (autovacuum_enabled=false)`);
  await client.query("ANALYZE jobs; ANALYZE compute_telemetry_publications");
  if(maintained) await client.query("ANALYZE compute_telemetry_job_rollups; ANALYZE compute_telemetry_shards");
  const before=await postgresCpuCounters(db.postmasterPid);
  const publications:Publication[]=[];
  const publicationPayloads:unknown[]=[];
  const ledger={publicationCpuMs:0,transitionAndHeartbeatCpuMs:0,oracleCpuMs:0,repairCpuMs:0,vacuumCpuMs:0,takeoverCpuMs:0,
    promotedJobRows:0,publicationWallMs:[] as number[],sourceTransitionWallMs:[] as number[]};
  const cuts=(await observer.query<{ cut:string }>(`SELECT ($1::timestamptz+n*interval '60 seconds')::text cut FROM generate_series(1,$2::int) n ORDER BY n`,[base,ticks])).rows.map(row=>row.cut);
  for(let tick=0;tick<ticks;tick++) {
    const cut=cuts[tick]!;
    if(tick===Math.floor(ticks*3/4)) {
      // Replace each publisher's backend once. The existing publication count
      // is unchanged and the next scheduled query pays for its cold plans.
      const cold=await measuredDatabase(db,()=>Promise.all(classNames.map(()=>db.client(database))));
      retiredReaders.push(...readers);readers.splice(0,readers.length,...cold.result);
      ledger.takeoverCpuMs+=cold.cpuMs;
    }
    const source=await measuredDatabase(db,()=>transitions(client,tick,cut,trace[tick]!));
    ledger.transitionAndHeartbeatCpuMs+=source.cpuMs;ledger.sourceTransitionWallMs.push(source.wallMs);
    if(maintained && tick===Math.floor(ticks/2)) {
      const repair=await measuredDatabase(db,async()=>{
        // Models a proven continuity loss; all repair work is charged.
        await client.query("UPDATE compute_telemetry_shards SET initialized=false,invalidation_reason='paired-forced-repair'");
        for(const workloadClass of classNames) {
          await client.query("BEGIN");
          await client.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='5s'");
          await client.query("SELECT clock_timestamp()::text AS cut");
          await client.query("SELECT reconcile_compute_telemetry($1,$2)",[workloadClass,cut]);
          const verified=(await client.query<{canonical:ScalarRow;maintained:ComputeTelemetryRow}>(`
            SELECT row_to_json(canonical) canonical,row_to_json(maintained) maintained
              FROM (${CANONICAL_COMPUTE_TELEMETRY_SQL}) canonical CROSS JOIN (${MAINTAINED_COMPUTE_TELEMETRY_SQL}) maintained`,
          computeTelemetryQueryParameters({workloadClass,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD},cut))).rows[0]!;
          assert.equal(verified.maintained.proven,true);
          for(const key of ["queued","oldest_age","running","task_count","active_connections"] as const) {
            assert.equal(Number(verified.canonical[key]??0),Number(verified.maintained[key]??0));
          }
          await client.query("COMMIT");
        }
      });
      ledger.repairCpuMs+=repair.cpuMs;
    }
    // Four independent elected class publishers run concurrently, as in the
    // selected deployment. Oracle work is a separate quiescent phase, so its
    // backend and asynchronous I/O-worker CPU cannot enter telemetry cost.
    const observed=await measuredDatabase(db,()=>Promise.all(classNames.map(async(workloadClass,index)=>{
      const reader=readers[index]!;
      const started=performance.now();
      const args=computeTelemetryQueryParameters({workloadClass,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD},cut);
      let scalar:ScalarRow;
      let payload:unknown;
      if(maintained) {
        await reader.query("BEGIN");
        try {
          await reader.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='2500ms'; SET LOCAL idle_in_transaction_session_timeout='5s'");
          await reader.query("SELECT transaction_timestamp()::text AS cut");
          const advanced=await reader.query("SELECT advance_compute_telemetry($1,$2,$3) promoted",[workloadClass,cut,4_096]);
          ledger.promotedJobRows+=Number(advanced.rows[0]!.promoted);
          const result=await reader.query<ComputeTelemetryRow>({name:COMPUTE_TELEMETRY_QUERY_NAME,text:MAINTAINED_COMPUTE_TELEMETRY_SQL,values:args});
          scalar=result.rows[0]!;
          const snapshot=computeTelemetrySnapshotFromRow(workloadClass,result.rows[0]!,Number(advanced.rows[0]!.promoted));
          payload=snapshot;
          assert.equal(snapshot.proof.unqualifiedSseConnections,0);
          await reader.query("COMMIT");
        } catch(error) { await reader.query("ROLLBACK");throw error; }
      } else scalar=(await reader.query<ComputeTelemetryRow>(CANONICAL_COMPUTE_TELEMETRY_SQL,args)).rows[0]!;
      const actual=publication(scalar,workloadClass,tick,cut);
      if(!maintained) {
        const {tick:_,cut:__,...fields}=actual;
        payload={...fields,observedAt:new Date(cut).toISOString()};
      }
      return {actual,payload,wallMs:performance.now()-started};
    })));
    ledger.publicationCpuMs+=observed.cpuMs;
    ledger.publicationWallMs.push(...observed.result.map(row=>row.wallMs));
    const oracle=await measuredDatabase(db,()=>Promise.all(classNames.map(async(workloadClass,index)=>{
      const args=computeTelemetryQueryParameters({workloadClass,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD},cut);
      const rows=(await oracles[index]!.query<ComputeTelemetryRow>(CANONICAL_COMPUTE_TELEMETRY_SQL,args)).rows;
      return publication(rows[0]!,workloadClass,tick,cut);
    })));
    ledger.oracleCpuMs+=oracle.cpuMs;
    for(let index=0;index<classNames.length;index++) {
      const {actual,payload}=observed.result[index]!;
      assert.deepEqual(actual,oracle.result[index],"independent canonical publication mismatch");
      if(expected) assert.deepEqual(actual,expected[publications.length],"paired revision publication mismatch");
      publications.push(actual);publicationPayloads.push(payload);
    }
    if(ticks<=12 || (tick+1)%30===0 || tick+1===ticks) console.log(JSON.stringify({ phase:"paired-progress",population,revision:maintained?"maintained":"canonical",ticks:tick+1,totalTicks:ticks,
      publicationCpuMs:ledger.publicationCpuMs,sourceCpuMs:ledger.transitionAndHeartbeatCpuMs }));
  }
  const control=await controlWriteCosts(db,client,maintained,publications,publicationPayloads);
  ledger.vacuumCpuMs=(await measuredDatabase(db,()=>vacuumAll(client))).cpuMs;
  const after=await postgresCpuCounters(db.postmasterPid);
  const clusterCpu=cpuCounterDelta(before,after);
  const accountedBackendCpuMs=ledger.publicationCpuMs+ledger.transitionAndHeartbeatCpuMs+ledger.repairCpuMs+ledger.vacuumCpuMs+ledger.takeoverCpuMs
    +control.durablePublicationCpuMs+control.leaseRenewalCpuMs+control.leaseAcquisitionCpuMs;
  const backgroundAndUnclassifiedCpuMs=Math.max(0,clusterCpu.cpuMs-ledger.oracleCpuMs-accountedBackendCpuMs);
  const storage=(await client.query<{ relation:string; bytes:string }>(`SELECT c.relname relation,pg_total_relation_size(c.oid)::text bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finnor_os' AND c.relkind='r' ORDER BY c.relname`)).rows;
  const result={revision:maintained?"maintained":"canonical",population,ticks,publications:publications.length,
    bootstrapCpuMs,migrationSha256,fixtureClockAlignmentCpuMs:clockAlignmentCpuMs,...ledger,control,clusterCpu,backgroundAndUnclassifiedCpuMs,
    publicationP99Ms:percentile(ledger.publicationWallMs,.99),sourceTransitionP99Ms:percentile(ledger.sourceTransitionWallMs,.99),
    storage,pressureSha256:sha256(JSON.stringify(publications))};
  await Promise.all([client,observer,...readers,...oracles,...retiredReaders].map(connection=>connection.end()));
  return { result,publications };
}

export async function pairedPressureCost(output:string,smoke=false,diagnosticMillion=false) {
  const protocol={...FROZEN_PROTOCOL,...(smoke||diagnosticMillion?{ population:[diagnosticMillion?1_000_000:1_000],publicationTicks:12,claimTailSamples:20 }: {})};
  // Written before measurements, so the offered workload cannot be selected by
  // looking at the resulting speedup. Smoke is explicitly not the target trial.
  await mkdir(dirname(output),{ recursive:true });
  await writeFile(output+"-protocol.json",JSON.stringify(protocol,null,2)+"\n");
  const report=await withLocalPostgres(async db=>{
    const admin=await db.client();
    const claimOwner=await actualClaimSql();
    const populations=[];
    for(const population of protocol.population) {
      const baselineDatabase=`telemetry_base_${population}`,maintainedDatabase=`telemetry_maintained_${population}`;
      await admin.query(`CREATE DATABASE ${baselineDatabase}`);
      const loader=await db.client(baselineDatabase);
      const setup=await createOwnerFixture(loader,false);
      const base=(await loader.query("SELECT (clock_timestamp()-interval '25 hours')::text cut")).rows[0]!.cut as string;
      console.log(JSON.stringify({phase:"loading-source-queue",population}));
      const seedCost=await measuredDatabase(db,()=>seed(loader,population,base));
      console.log(JSON.stringify({phase:"loaded-source-queue",population,cpuMs:seedCost.cpuMs,wallMs:seedCost.wallMs}));
      const trace=(await loader.query<Transition>(`SELECT id,tenant_key,run_at::text FROM jobs
        WHERE workload_class='INTERACTIVE' AND type='process_instruction' AND protocol_version=1
          AND required_compute_epoch<=3 AND status='queued' AND tenant_key<>'__missing_tenant__'
          AND run_at<=$1::timestamptz+$2::int*interval '60 seconds'
        ORDER BY run_at,id LIMIT $2`,[base,protocol.publicationTicks])).rows;
      assert.equal(trace.length,protocol.publicationTicks,"Not enough canonical eligible source transitions");
      await writeFile(output+`-${population}-source-trace.json`,JSON.stringify({base,trace},null,2)+"\n");
      await loader.end();
      await admin.query(`CREATE DATABASE ${maintainedDatabase} TEMPLATE ${baselineDatabase}`);
      const baseline=await runRevision(db,baselineDatabase,false,population,protocol.publicationTicks,base,trace);
      const candidate=await runRevision(db,maintainedDatabase,true,population,protocol.publicationTicks,base,trace,baseline.publications);
      const baselineTail=await claimTail(db,baselineDatabase,false,claimOwner.sql,protocol.claimTailSamples);
      const candidateTail=await claimTail(db,maintainedDatabase,true,claimOwner.sql,protocol.claimTailSamples);
      const writeDelta=candidate.result.transitionAndHeartbeatCpuMs-baseline.result.transitionAndHeartbeatCpuMs;
      const maintenanceDelta=candidate.result.vacuumCpuMs+candidate.result.backgroundAndUnclassifiedCpuMs
        -baseline.result.vacuumCpuMs-baseline.result.backgroundAndUnclassifiedCpuMs;
      const canonicalTelemetryCpuMs=baseline.result.publicationCpuMs+baseline.result.takeoverCpuMs+baseline.result.control.durablePublicationCpuMs+baseline.result.control.leaseRenewalCpuMs+baseline.result.control.leaseAcquisitionCpuMs;
      const maintainedTelemetryCpuMs=candidate.result.publicationCpuMs+candidate.result.bootstrapCpuMs+candidate.result.repairCpuMs+candidate.result.takeoverCpuMs
        +candidate.result.control.durablePublicationCpuMs+candidate.result.control.leaseRenewalCpuMs+candidate.result.control.leaseAcquisitionCpuMs+Math.max(0,writeDelta)+Math.max(0,maintenanceDelta);
      const speedup=canonicalTelemetryCpuMs/maintainedTelemetryCpuMs;
      const steadySavingsPerTick=(canonicalTelemetryCpuMs-candidate.result.publicationCpuMs-candidate.result.control.durablePublicationCpuMs
        -candidate.result.control.leaseRenewalCpuMs-Math.max(0,writeDelta)-Math.max(0,maintenanceDelta))/protocol.publicationTicks;
      const entry={population,setup,seedSourceCpuMs:seedCost.cpuMs,seedSourceWallMs:seedCost.wallMs,
        sourceTransitionTraceSha256:sha256(JSON.stringify(trace)),baseline:baseline.result,maintained:candidate.result,claimTail:{ baseline:baselineTail,maintained:candidateTail },
        comparison:{ canonicalTelemetryCpuMs,maintainedTelemetryCpuMs,addedTransitionAndHeartbeatCpuMs:writeDelta,
          addedVacuumAndBackgroundCpuMs:maintenanceDelta,negativeDeltasChargedAsZero:true,totalTelemetryCpuSpeedup:speedup,
          readOnlyCpuSpeedup:baseline.result.publicationCpuMs/candidate.result.publicationCpuMs,
          target100xMet:!smoke&&!diagnosticMillion&&speedup>=100,exactPairedPublications:baseline.publications.length,
          claimP99Held:(candidateTail.claimP99Ms??Infinity)<=(baselineTail.claimP99Ms??0),
          publicationP99Held:(candidate.result.publicationP99Ms??Infinity)<=(baseline.result.publicationP99Ms??0),
          bootstrapAndRepairBreakEvenPublicationTicks:steadySavingsPerTick>0?
            Math.ceil((candidate.result.bootstrapCpuMs+candidate.result.repairCpuMs)/steadySavingsPerTick):null,
          completeProcessCpuAccounting:baseline.result.clusterCpu.exitedProcessIds.length===0&&candidate.result.clusterCpu.exitedProcessIds.length===0 } };
      populations.push(entry);
      await writeFile(output+`-${population}-pressure.json`,JSON.stringify({ protocolSha256:sha256(JSON.stringify(protocol)),publications:baseline.publications,
        candidatePressureSha256:candidate.result.pressureSha256,baselinePressureSha256:baseline.result.pressureSha256 },null,2)+"\n");
      await writeFile(output+"-partial.json",JSON.stringify({ protocol,populations },null,2)+"\n");
      console.log(JSON.stringify({ phase:"paired-result",population,...entry.comparison }));
    }
    return { protocol,smoke,diagnosticMillion,postgres:db.version,settings:db.settings,source:{ claimQuerySha256:claimOwner.querySha256,
      canonicalQuerySha256:sha256(CANONICAL_COMPUTE_TELEMETRY_SQL),
      maintainedQuerySha256:sha256(MAINTAINED_COMPUTE_TELEMETRY_SQL) },populations,
      limitations:["Focused source-owner schema; unrelated application triggers and handlers are outside this evidence.",
        "The 24-hour minute schedule is replayed using historical timestamps; this is not a 24-hour live deployment trial.",
        "Main cost replay uses a frozen valid source-transition trace and validates each ID at its source cut. Native claim selection is measured separately with the verbatim owner SQL.",
        "Candidate clock alignment rebuilds once outside measured production cost and may warm its index; all alignment CPU is disclosed and bootstrap remains charged.",
        "Every main publication is independently checked; claim-tail contention runs exclude oracle queries so validation does not create synthetic blocking.",
        "Per-table automatic vacuum is disabled only during measurement; a full charged VACUUM/ANALYZE plus checkpoint closes each revision.",
        "One source-cut repair is charged; database-interruption and publication-fence correctness are separate scenario tests.",
        "Fargate, CloudWatch alarm delivery and production connection distributions are not certified by this local experiment."] };
  });
  await writeFile(output+"-ledger.json",JSON.stringify(report,null,2)+"\n");
  return report;
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const outputArg=process.argv.find(arg=>arg.startsWith("--output="));
  const output=resolve(outputArg?.slice("--output=".length)??"verification/compute-telemetry/paired");
  try { await pairedPressureCost(output,process.argv.includes("--smoke"),process.argv.includes("--diagnostic-million"));process.exit(0); }
  catch(error) { console.error(error);process.exit(1); }
}
