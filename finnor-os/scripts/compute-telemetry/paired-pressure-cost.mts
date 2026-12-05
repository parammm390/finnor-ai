import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, open, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

export const FROZEN_PROTOCOL = {
  version: 3, population: [10_000,1_000_000], eligibleFraction:0.5, delayedFraction:0.5,
  publicationTicks:1_440, publicationPeriodSeconds:60, classPublicationsPerTick:4,
  delayedHorizonSeconds:86_400, exactTimeResolution:"PostgreSQL microseconds",
  timePermutationMultiplier:48_271, tenantCount:64, payloadPaddingBytes:128,
  sourceJobTransitionsPerTick:4, heartbeatPairsPerTick:8, heartbeatPeriodSeconds:30, forcedRepairs:1,
  electedPublisherRenewalsPerTickPerClass:2, durablePublicationWritesPerTickPerClass:1,
  publisherConnectionTakeovers:1,
  claimConcurrency:1, simultaneousPublicationReaders:4, claimTailSamples:240,claimTailMix:"equal four workload classes",
  sourceTransitionReplay:"Canonical queued IDs ordered by exact run_at/id and frozen before scoring; every replay validates due time, class, compatibility, tenant and epoch",
  revisionReason:"V3 preserves the complete offered queue, source-transition, publication and native-claim workload after an execution-environment reset. It isolates the canonical oracle in a second physical PostgreSQL cluster, meters the measured cluster continuously, charges the selected30-second heartbeat cadence, and persists every publication and each revision before native-tail work.",
  clock:"accelerated historical exact cuts; production clock and live AWS propagation are not certified",
  cpuCounter:"All PostgreSQL processes, including PostgreSQL18 I/O workers: Linux /proc/PID/schedstat first field",
  cpuAccounting:"Continuous CPU for the measured postmaster and every child includes all background and I/O-worker CPU even while the physical oracle runs. Explainable phases must fit inside this enclosing interval. Telemetry cost charges publication, timer, control, bootstrap, repair and nonnegative added source/maintenance work; common baseline source cost is reported separately.",
  measuredPostgresCpuAffinity:"0-3", oraclePostgresCpuAffinity:"4-7",
  independentOracle:"Separate PostgreSQL postmaster, data files, shared buffers and CPU counters; same literal source-transition transcript and exact source cuts. Four main and four oracle queries run concurrently after both source transactions commit, before another source write.",
  readyWorkerFixture:"One ready task per workload class; selected production bounds are REALTIME1-2, INTERACTIVE1-3, BACKGROUND1-2, HEAVY1-2.",
  liveQualification:"A separately hashed dynamic current-time hook runs on the maintained1M database after cost and native-tail checkpoints, before database teardown. It cannot alter the scored historical trace.",
};
type ScalarRow = Pick<ComputeTelemetryRow,"queued"|"oldest_age"|"running"|"task_count"|"active_connections">;
export type Publication = { tick:number; workloadClass:ClassName; cut:string; eligibleQueued:number; oldestEligibleAgeSeconds:number;
  runningJobs:number; activeSseConnections:number; freshRunningTasks:number; backlogPerTask:number; scalePressure:number };
export type Transition = { id:string; tenant_key:string; run_at:string };

export type ControlCosts = {
  leaseAcquisitionCpuMs:number;durablePublicationCpuMs:number;leaseRenewalCpuMs:number;
  leaseAcquisitions?:number;publicationWrites:number;leaseRenewals:number;fenceSqlSha256:string;scope:string;
  [key:string]:unknown;
};
export type ActualControlCostMeasure = (input:{db:DisposablePostgres;client:pg.Client;
  publications:Publication[];payloads:unknown[];initialClassClients:Record<ClassName,pg.Client>;
  currentClassClients:Record<ClassName,pg.Client>;takeoverTick:number})=>Promise<ControlCosts>;

export async function durableJson(path:string,value:unknown) {
  const temporary=path+".tmp";
  const handle=await open(temporary,"w");
  try { await handle.writeFile(JSON.stringify(value,null,2)+"\n");await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary,path);
}

function publication(row: ScalarRow, workloadClass: ClassName, tick:number, cut:string): Publication {
  const inputs = { workloadClass,eligibleQueued:Number(row.queued),oldestEligibleAgeSeconds:Number(row.oldest_age ?? 0),
    runningJobs:Number(row.running),activeSseConnections:Number(row.active_connections),freshRunningTasks:Number(row.task_count) };
  return { tick,cut,...inputs,...deriveComputeScalePressure(inputs) };
}

export async function seed(client:pg.Client,population:number,base:string) {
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

async function transitions(client:pg.Client,tick:number,cut:string,halfCut:string,transition:Transition) {
  await beats(client,halfCut,tick);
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
  // Include owner tables, maintained tables and system catalogs. Autovacuum is
  // globally disabled only in this disposable measurement environment.
  await client.query("VACUUM (ANALYZE)");
  await client.query("CHECKPOINT");
}

async function controlWriteCosts(db:DisposablePostgres,client:pg.Client,maintained:boolean,publications:Publication[],payloads:unknown[]) {
  const owner=await readFile(new URL("../../packages/db/compute-control.ts",import.meta.url),"utf8");
  const fencedSql=extractLegacyControlPublicationSql(owner);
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

export async function claimTail(db:DisposablePostgres,database:string,maintained:boolean,claimSql:string,samples:number) {
  const reader=await db.client(database),writer=await db.client(database);
  const repairer=await db.client(database),inspector=await db.client(database);
  const writerPid=await backendPid(writer);
  const latency:number[]=[], freshness:number[]=[];
  const perClass=Object.fromEntries(classNames.map(c=>[c,[] as number[]])) as Record<ClassName,number[]>;
  let repairOverlapObserved=false,repairWallMs:number|null=null;
  try {
    // The cost trace ends at a historical cut. Align the fixture clock before
    // native current-time samples; otherwise the first sample would measure an
    // artificial multi-hour catch-up instead of the offered minute cadence.
    const alignment=maintained?await measuredDatabase(db,async()=>{
      const cut=(await repairer.query("SELECT clock_timestamp()::text cut")).rows[0]!.cut;
      for(const className of classNames) await repairer.query("SELECT reconcile_compute_telemetry($1,$2)",[className,cut]);
    }):null;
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
          await reader.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='2500ms'; SET LOCAL idle_in_transaction_session_timeout='5s'");
          await reader.query("SELECT advance_compute_telemetry($1,$2,$3)",[className,cut,4_096]);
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
      fixtureCurrentClockAlignmentCpuMs:alignment?.cpuMs??0,fixtureCurrentClockAlignmentWallMs:alignment?.wallMs??0,
      scope:"actual CLASS_CLAIM_SQL plus durable job/fairness claim transaction; simultaneous actual telemetry SQL; no business handler or CloudWatch propagation" };
  } finally { await reader.end();await writer.end();await repairer.end();await inspector.end(); }
}

export async function runRevision(db:DisposablePostgres,oracleDb:DisposablePostgres,database:string,oracleDatabase:string,
  maintained:boolean,population:number,ticks:number,base:string,trace:Transition[],output:string,expected?:Publication[],
  options:{controlCosts?:ActualControlCostMeasure;sourceBackendAccounting?:boolean;deadlineMs?:number}={}) {
  const revision=maintained?"maintained":"canonical";
  const client=await db.client(database),observer=await db.client(database),oracleSource=await oracleDb.client(oracleDatabase);
  const readers=await Promise.all(classNames.map(()=>db.client(database)));
  const initialReaders=[...readers];
  const oracles=await Promise.all(classNames.map(()=>oracleDb.client(oracleDatabase)));
  const retiredReaders:pg.Client[]=[];
  await client.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  const sourceBackendPid=options.sourceBackendAccounting?await backendPid(client):null;
  let bootstrapCpuMs=0,clockAlignmentCpuMs=0,migrationSha256:string|undefined;
  if(maintained) {
    const installed=await measuredDatabase(db,async()=>{
      const digest=await installAggregate(client);
      // Settle migration/index background writes before closing its charged
      // interval. The following historical fixture rewind is not production.
      await client.query("CHECKPOINT");
      return digest;
    });
    bootstrapCpuMs=installed.cpuMs;migrationSha256=installed.result;
    clockAlignmentCpuMs=(await measuredDatabase(db,async()=>{
      for(const workloadClass of classNames) await client.query("SELECT reconcile_compute_telemetry($1,$2)",[workloadClass,base]);
      await vacuumAll(client);
    })).cpuMs;
  } else await vacuumAll(client);
  const cuts=(await observer.query<{cut:string;half_cut:string}>(`SELECT
    ($1::timestamptz+n*interval '60 seconds')::text cut,
    ($1::timestamptz+n*interval '60 seconds'-interval '30 seconds')::text half_cut
    FROM generate_series(1,$2::int) n ORDER BY n`,[base,ticks])).rows;
  const journalPath=output+`-${population}-${revision}-publications.jsonl`;
  const journal=await open(journalPath,"w");
  const before=await postgresCpuCounters(db.postmasterPid);
  const oracleBefore=await postgresCpuCounters(oracleDb.postmasterPid);
  const publications:Publication[]=[],publicationPayloads:unknown[]=[];
  const ledger={publicationCpuMs:0,transitionAndHeartbeatCpuMs:0,oracleCpuMs:0,oracleSourceCpuMs:0,
    repairCpuMs:0,vacuumCpuMs:0,takeoverCpuMs:0,promotedJobRows:0,
    publicationWallMs:[] as number[],sourceTransitionWallMs:[] as number[],
    historicalProofValidForMs:[] as (number|null)[],historicalReadExceededProofBudget:0};
  const sourcePhaseAccounting=sourceBackendPid===null?null:{sourceBackendPid,
    method:"Per-PID deltas reuse the exact whole-cluster phase counter censuses; no extra SQL or CPU census occurs inside a scored phase. The source backend includes all synchronous trigger/index SQL. Other-process CPU is retained and not reassigned as exact source work.",
    sourceBackendCpuMs:0,otherProcessesCpuMs:0,
    samples:[] as {tick:number;wholeClusterCpuMs:number;sourceBackendCpuNs:string;cpuByProcessIdNs:Record<string,string>}[]};
  try {
    for(let tick=0;tick<ticks;tick++) {
      if(options.deadlineMs!==undefined&&performance.now()>=options.deadlineMs) {
        throw new Error("Candidate replay exceeded its wall-time budget; the saved partial trace is not a complete score");
      }
      const {cut,half_cut:halfCut}=cuts[tick]!;
      if(tick===Math.floor(ticks*3/4)) {
        const cold=await measuredDatabase(db,()=>Promise.all(classNames.map(()=>db.client(database))));
        retiredReaders.push(...readers);readers.splice(0,readers.length,...cold.result);
        ledger.takeoverCpuMs+=cold.cpuMs;
      }
      // Mirror committed canonical changes to a physically separate oracle.
      // Both source transactions finish before either publication begins.
      const [source,oracleSourceCost]=await Promise.all([
        measuredDatabase(db,()=>transitions(client,tick,cut,halfCut,trace[tick]!)),
        measuredDatabase(oracleDb,()=>transitions(oracleSource,tick,cut,halfCut,trace[tick]!)),
      ]);
      ledger.transitionAndHeartbeatCpuMs+=source.cpuMs;ledger.sourceTransitionWallMs.push(source.wallMs);
      if(sourcePhaseAccounting) {
        const sourceBackendCpuNs=source.cpuByProcessIdNs[String(sourcePhaseAccounting.sourceBackendPid)];
        assert.notEqual(sourceBackendCpuNs,undefined,"The source backend is absent from its CPU phase census");
        const sourceBackendCpuMs=Number(BigInt(sourceBackendCpuNs!))/1e6;
        sourcePhaseAccounting.sourceBackendCpuMs+=sourceBackendCpuMs;
        sourcePhaseAccounting.otherProcessesCpuMs+=source.cpuMs-sourceBackendCpuMs;
        sourcePhaseAccounting.samples.push({tick,wholeClusterCpuMs:source.cpuMs,
          sourceBackendCpuNs:sourceBackendCpuNs!,cpuByProcessIdNs:source.cpuByProcessIdNs});
      }
      ledger.oracleSourceCpuMs+=oracleSourceCost.cpuMs;
      if(maintained&&tick===Math.floor(ticks/2)) {
        const repair=await measuredDatabase(db,async()=>{
          await client.query("UPDATE compute_telemetry_shards SET initialized=false,invalidation_reason='paired-forced-repair'");
          for(const workloadClass of classNames) {
            await client.query("BEGIN");
            try {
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
            } catch(error) { await client.query("ROLLBACK");throw error; }
          }
        });
        ledger.repairCpuMs+=repair.cpuMs;
      }
      const [observed,oracle]=await Promise.all([
        measuredDatabase(db,()=>Promise.all(classNames.map(async(workloadClass,index)=>{
          const reader=readers[index]!,started=performance.now();
          const args=computeTelemetryQueryParameters({workloadClass,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD},cut);
          let scalar:ScalarRow,payload:unknown,proofValidForMs:number|null=null;
          if(maintained) {
            await reader.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            try {
              await reader.query("SET LOCAL lock_timeout='250ms'; SET LOCAL statement_timeout='2500ms'; SET LOCAL idle_in_transaction_session_timeout='5s'");
              await reader.query("SELECT transaction_timestamp()::text AS cut");
              const advanced=await reader.query("SELECT advance_compute_telemetry($1,$2,$3) promoted",[workloadClass,cut,4_096]);
              ledger.promotedJobRows+=Number(advanced.rows[0]!.promoted);
              const result=await reader.query<ComputeTelemetryRow>({name:COMPUTE_TELEMETRY_QUERY_NAME,text:MAINTAINED_COMPUTE_TELEMETRY_SQL,values:args});
              scalar=result.rows[0]!;
              const snapshot=computeTelemetrySnapshotFromRow(workloadClass,result.rows[0]!,Number(advanced.rows[0]!.promoted));
              payload=snapshot;proofValidForMs=snapshot.proof.validForMs;
              assert.equal(snapshot.proof.unqualifiedSseConnections,0);
              await reader.query("COMMIT");
            } catch(error) { await reader.query("ROLLBACK");throw error; }
          } else scalar=(await reader.query<ComputeTelemetryRow>(CANONICAL_COMPUTE_TELEMETRY_SQL,args)).rows[0]!;
          const actual=publication(scalar,workloadClass,tick,cut);
          if(!maintained) {
            const {tick:_,cut:__,...fields}=actual;
            payload={...fields,observedAt:new Date(cut).toISOString()};
          }
          return {actual,payload,proofValidForMs,wallMs:performance.now()-started};
        }))),
        measuredDatabase(oracleDb,()=>Promise.all(classNames.map(async(workloadClass,index)=>{
          const args=computeTelemetryQueryParameters({workloadClass,releaseSha:RELEASE_SHA,migrationHead:MIGRATION_HEAD},cut);
          const rows=(await oracles[index]!.query<ComputeTelemetryRow>(CANONICAL_COMPUTE_TELEMETRY_SQL,args)).rows;
          return publication(rows[0]!,workloadClass,tick,cut);
        }))),
      ]);
      ledger.publicationCpuMs+=observed.cpuMs;ledger.oracleCpuMs+=oracle.cpuMs;
      for(let index=0;index<classNames.length;index++) {
        const {actual,payload,wallMs,proofValidForMs}=observed.result[index]!;
        assert.deepEqual(actual,oracle.result[index],"independent physical canonical snapshot mismatch");
        if(expected) assert.deepEqual(actual,expected[publications.length],"paired revision publication mismatch");
        publications.push(actual);publicationPayloads.push(payload);
        ledger.publicationWallMs.push(wallMs);ledger.historicalProofValidForMs.push(proofValidForMs);
        const exceeded=proofValidForMs!==null&&wallMs>=proofValidForMs;
        if(exceeded) ledger.historicalReadExceededProofBudget++;
        await journal.write(JSON.stringify({revision,actual,canonical:oracle.result[index],exact:true,
          pairedBaselineMatched:!!expected,wallMs,historicalProofValidForMs:proofValidForMs,
          historicalReadExceededProofBudget:exceeded,unqualifiedSseConnections:0})+"\n");
      }
      if(ticks<=12||(tick+1)%30===0||tick+1===ticks) {
        await journal.sync();
        const progress={phase:"paired-progress",population,revision,ticks:tick+1,totalTicks:ticks,
          publications:publications.length,publicationCpuMs:ledger.publicationCpuMs,
          sourceCpuMs:ledger.transitionAndHeartbeatCpuMs,repairCpuMs:ledger.repairCpuMs,
          historicalReadExceededProofBudget:ledger.historicalReadExceededProofBudget,journalPath};
        await durableJson(output+`-${population}-${revision}-progress.json`,progress);
        console.log(JSON.stringify(progress));
      }
    }
    const control:ControlCosts=options.controlCosts
      ?await options.controlCosts({db,client,publications,payloads:publicationPayloads,
        initialClassClients:Object.fromEntries(classNames.map((name,index)=>[name,initialReaders[index]!])) as Record<ClassName,pg.Client>,
        currentClassClients:Object.fromEntries(classNames.map((name,index)=>[name,readers[index]!])) as Record<ClassName,pg.Client>,
        takeoverTick:Math.floor(ticks*3/4)})
      :await controlWriteCosts(db,client,maintained,publications,publicationPayloads);
    assert.equal(control.publicationWrites,publications.length,"Control publication work differs from the offered schedule");
    assert.equal(control.leaseRenewals,2*publications.length,"Control renewal work differs from the offered schedule");
    if(options.controlCosts) assert.equal(control.leaseAcquisitions,4,"Each class must acquire its actual initial publisher lease");
    ledger.vacuumCpuMs=(await measuredDatabase(db,()=>vacuumAll(client))).cpuMs;
    const after=await postgresCpuCounters(db.postmasterPid),oracleAfter=await postgresCpuCounters(oracleDb.postmasterPid);
    const clusterCpu=cpuCounterDelta(before,after),oracleClusterCpu=cpuCounterDelta(oracleBefore,oracleAfter);
    assert.deepEqual(clusterCpu.exitedProcessIds,[],"A measured PostgreSQL process exited; reject incomplete continuous CPU");
    assert.deepEqual(oracleClusterCpu.exitedProcessIds,[],"An oracle PostgreSQL process exited; reject incomplete oracle CPU");
    const accountedPhaseCpuMs=ledger.publicationCpuMs+ledger.transitionAndHeartbeatCpuMs+ledger.repairCpuMs+ledger.vacuumCpuMs+ledger.takeoverCpuMs
      +control.durablePublicationCpuMs+control.leaseRenewalCpuMs+control.leaseAcquisitionCpuMs;
    const backgroundAndUnclassifiedCpuMs=clusterCpu.cpuMs-accountedPhaseCpuMs;
    assert.ok(backgroundAndUnclassifiedCpuMs>=-0.001,"Phase CPU exceeds its continuous enclosing interval; refuse a clamped ledger");
    const storage=(await client.query<{relation:string;bytes:string}>(`SELECT c.relname relation,pg_total_relation_size(c.oid)::text bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finnor_os' AND c.relkind='r' ORDER BY c.relname`)).rows;
    const result={revision,population,ticks,publications:publications.length,bootstrapCpuMs,migrationSha256,
      fixtureClockAlignmentCpuMs:clockAlignmentCpuMs,...ledger,control,clusterCpu,oracleClusterCpu,sourcePhaseAccounting,
      postmasterPid:db.postmasterPid,oraclePostmasterPid:oracleDb.postmasterPid,
      processCpuCounters:{before:Object.fromEntries([...before].map(([pid,value])=>[pid,String(value)])),
        after:Object.fromEntries([...after].map(([pid,value])=>[pid,String(value)]))},
      source:{canonicalQuerySha256:sha256(CANONICAL_COMPUTE_TELEMETRY_SQL),
        maintainedQuerySha256:sha256(MAINTAINED_COMPUTE_TELEMETRY_SQL)},
      accountedPhaseCpuMs,backgroundAndUnclassifiedCpuMs,
      publicationP99Ms:percentile(ledger.publicationWallMs,.99),sourceTransitionP99Ms:percentile(ledger.sourceTransitionWallMs,.99),
      storage,pressureSha256:sha256(JSON.stringify(publications)),journalSha256:sha256(await readFile(journalPath,"utf8"))};
    // This cost/pressure checkpoint is complete BEFORE native-tail work begins.
    await journal.sync();
    await durableJson(output+`-${population}-${revision}-revision.json`,{result,publications});
    console.log(JSON.stringify({phase:"revision-checkpoint",population,revision,path:output+`-${population}-${revision}-revision.json`,
      pressureSha256:result.pressureSha256,journalSha256:result.journalSha256,clusterCpuMs:clusterCpu.cpuMs,
      publicationCpuMs:result.publicationCpuMs,bootstrapCpuMs:result.bootstrapCpuMs,repairCpuMs:result.repairCpuMs}));
    return {result,publications};
  } finally {
    await journal.close();
    await Promise.allSettled([client,observer,oracleSource,...readers,...oracles,...retiredReaders].map(connection=>connection.end()));
  }
}

function extractLegacyControlPublicationSql(owner:string) {
  const helper=owner.split("export async function writeComputeTelemetryPublication(")[1]?.split("export function startComputeControlLeadership")[0];
  const fencedSql=helper && /const result = await client\.query\(`([\s\S]*?)`, \[/.exec(helper)?.[1];
  if(!fencedSql || fencedSql.includes("${")) throw new Error(
    "Historical V3 control replay requires the archived owner's inline fenced SQL. The current owner uses module-level named descriptors. Use paired-candidate-cost.mts with actual-control-costs.mts for the current candidate, or restore the archived original owner and source for exact V3 reproduction.");
  return fencedSql;
}

export async function pairedPressureCost(output:string,smoke=false,diagnosticMillion=false) {
  // Reject an incompatible current owner before seeding a database or touching
  // the immutable original output prefix. The historical cost program is kept.
  extractLegacyControlPublicationSql(await readFile(new URL("../../packages/db/compute-control.ts",import.meta.url),"utf8"));
  const protocol={...FROZEN_PROTOCOL,...(smoke||diagnosticMillion?{population:[diagnosticMillion?1_000_000:1_000],publicationTicks:12,claimTailSamples:20}:{})};
  await mkdir(dirname(output),{recursive:true});
  await durableJson(output+"-protocol.json",protocol);
  const report=await withLocalPostgres(async db=>withLocalPostgres(async oracleDb=>{
    const admin=await db.client(),oracleAdmin=await oracleDb.client();
    const claimOwner=await actualClaimSql(),populations=[];
    for(const population of protocol.population) {
      const base=(await admin.query("SELECT (clock_timestamp()-interval '25 hours')::text cut")).rows[0]!.cut as string;
      const mainDatabase=`telemetry_subject_${population}`,oracleDatabase=`telemetry_oracle_${population}`;
      const revisions=[];
      let trace:Transition[]|undefined,expected:Publication[]|undefined;
      for(const maintained of [false,true]) {
        const revision=maintained?"maintained":"canonical";
        await Promise.all([admin.query(`CREATE DATABASE ${mainDatabase}`),oracleAdmin.query(`CREATE DATABASE ${oracleDatabase}`)]);
        const loader=await db.client(mainDatabase),oracleLoader=await oracleDb.client(oracleDatabase);
        const [setup,oracleSetup]=await Promise.all([createOwnerFixture(loader,false),createOwnerFixture(oracleLoader,false)]);
        console.log(JSON.stringify({phase:"loading-source-queue",population,revision,physicalClusters:2}));
        const [seedCost,oracleSeedCost]=await Promise.all([
          measuredDatabase(db,()=>seed(loader,population,base)),measuredDatabase(oracleDb,()=>seed(oracleLoader,population,base)),
        ]);
        const currentTrace=(await loader.query<Transition>(`SELECT id,tenant_key,run_at::text FROM jobs
          WHERE workload_class='INTERACTIVE' AND type='process_instruction' AND protocol_version=1
            AND required_compute_epoch<=3 AND status='queued' AND tenant_key<>'__missing_tenant__'
            AND run_at<=$1::timestamptz+$2::int*interval '60 seconds'
          ORDER BY run_at,id LIMIT $2`,[base,protocol.publicationTicks])).rows;
        assert.equal(currentTrace.length,protocol.publicationTicks,"Not enough canonical eligible source transitions");
        if(trace) assert.deepEqual(currentTrace,trace,"Paired source transition transcripts differ");
        else {
          trace=currentTrace;
          await durableJson(output+`-${population}-source-trace.json`,{base,trace});
        }
        await Promise.all([loader.end(),oracleLoader.end()]);
        console.log(JSON.stringify({phase:"loaded-source-queue",population,revision,cpuMs:seedCost.cpuMs,
          wallMs:seedCost.wallMs,oracleSeedCpuMs:oracleSeedCost.cpuMs}));
        const measured=await runRevision(db,oracleDb,mainDatabase,oracleDatabase,maintained,population,
          protocol.publicationTicks,base,trace,output,expected);
        if(!maintained) expected=measured.publications;
        const tail=await claimTail(db,mainDatabase,maintained,claimOwner.sql,protocol.claimTailSamples);
        await durableJson(output+`-${population}-${revision}-native-tail.json`,tail);
        console.log(JSON.stringify({phase:"native-tail-checkpoint",population,revision,
          path:output+`-${population}-${revision}-native-tail.json`,claimP99Ms:tail.claimP99Ms,
          claimMaxMs:tail.claimMaxMs,repairOverlapObserved:tail.repairOverlapObserved}));
        let liveQualification:unknown=null;
        if(maintained&&population===1_000_000&&!smoke&&!diagnosticMillion) {
          const modulePath=resolve(process.argv.find(arg=>arg.startsWith("--live-module="))?.slice("--live-module=".length)
            ??fileURLToPath(new URL("./qualify-current-time.mts",import.meta.url)));
          console.log(JSON.stringify({phase:"live-qualification-start",population,modulePath}));
          try {
            const source=await readFile(modulePath,"utf8");
            const module=await import(pathToFileURL(modulePath).href);
            assert.equal(typeof module.qualifyMaintainedDatabase,"function");
            const receipt=await module.qualifyMaintainedDatabase({db,oracleDb,database:mainDatabase,
              oracleDatabase,population,outputPrefix:output});
            liveQualification={sourceSha256:sha256(source),receipt};
          } catch(error) {
            liveQualification={passed:false,error:error instanceof Error?error.stack:String(error)};
          }
          await durableJson(output+"-live-million.json",liveQualification);
          console.log(JSON.stringify({phase:"live-qualification-checkpoint",population,path:output+"-live-million.json"}));
        }
        revisions.push({setup,oracleSetup,seedSourceCpuMs:seedCost.cpuMs,seedSourceWallMs:seedCost.wallMs,
          oracleSeedSourceCpuMs:oracleSeedCost.cpuMs,result:measured.result,tail,liveQualification});
        // A finished revision and its oracle are no longer needed. Rebuild the
        // identical frozen seed for the next revision instead of keeping three
        // million-row copies and risking an unreported disk-pressure failure.
        await Promise.all([admin.query(`DROP DATABASE ${mainDatabase}`),oracleAdmin.query(`DROP DATABASE ${oracleDatabase}`)]);
      }
      const baseline=revisions[0]!,candidate=revisions[1]!;
      const writeDelta=candidate.result.transitionAndHeartbeatCpuMs-baseline.result.transitionAndHeartbeatCpuMs;
      const maintenanceDelta=candidate.result.vacuumCpuMs+candidate.result.backgroundAndUnclassifiedCpuMs
        -baseline.result.vacuumCpuMs-baseline.result.backgroundAndUnclassifiedCpuMs;
      const baselineControl=baseline.result.control,candidateControl=candidate.result.control;
      const canonicalTelemetryCpuMs=baseline.result.publicationCpuMs+baseline.result.takeoverCpuMs
        +baselineControl.durablePublicationCpuMs+baselineControl.leaseRenewalCpuMs+baselineControl.leaseAcquisitionCpuMs;
      const maintainedTelemetryCpuMs=candidate.result.publicationCpuMs+candidate.result.bootstrapCpuMs+candidate.result.repairCpuMs
        +candidate.result.takeoverCpuMs+candidateControl.durablePublicationCpuMs+candidateControl.leaseRenewalCpuMs
        +candidateControl.leaseAcquisitionCpuMs+Math.max(0,writeDelta)+Math.max(0,maintenanceDelta);
      const speedup=canonicalTelemetryCpuMs/maintainedTelemetryCpuMs;
      const steadySavingsPerTick=(canonicalTelemetryCpuMs-candidate.result.publicationCpuMs
        -candidateControl.durablePublicationCpuMs-candidateControl.leaseRenewalCpuMs
        -Math.max(0,writeDelta)-Math.max(0,maintenanceDelta))/protocol.publicationTicks;
      const entry={population,sourceTransitionTraceSha256:sha256(JSON.stringify(trace)),
        sourceSetup:{baseline:{schema:baseline.setup,seedCpuMs:baseline.seedSourceCpuMs,seedWallMs:baseline.seedSourceWallMs,
          oracleSchema:baseline.oracleSetup,oracleSeedCpuMs:baseline.oracleSeedSourceCpuMs},
          maintained:{schema:candidate.setup,seedCpuMs:candidate.seedSourceCpuMs,seedWallMs:candidate.seedSourceWallMs,
          oracleSchema:candidate.oracleSetup,oracleSeedCpuMs:candidate.oracleSeedSourceCpuMs}},
        baseline:baseline.result,maintained:candidate.result,claimTail:{baseline:baseline.tail,maintained:candidate.tail},
        liveQualification:candidate.liveQualification,
        comparison:{canonicalTelemetryCpuMs,maintainedTelemetryCpuMs,addedTransitionAndHeartbeatCpuMs:writeDelta,
          addedVacuumAndBackgroundCpuMs:maintenanceDelta,negativeDeltasChargedAsZero:true,totalTelemetryCpuSpeedup:speedup,
          readOnlyCpuSpeedup:baseline.result.publicationCpuMs/candidate.result.publicationCpuMs,
          target100xMet:!smoke&&!diagnosticMillion&&speedup>=100,productionTarget100xQualified:false,
          liveRetryCpuIncluded:false,exactPairedPublications:expected!.length,
          claimP99Held:(candidate.tail.claimP99Ms??Infinity)<=(baseline.tail.claimP99Ms??0),
          publicationP99Held:(candidate.result.publicationP99Ms??Infinity)<=(baseline.result.publicationP99Ms??0),
          bootstrapAndRepairBreakEvenPublicationTicks:steadySavingsPerTick>0?
            Math.ceil((candidate.result.bootstrapCpuMs+candidate.result.repairCpuMs)/steadySavingsPerTick):null,
          completeProcessCpuAccounting:baseline.result.clusterCpu.exitedProcessIds.length===0
            &&candidate.result.clusterCpu.exitedProcessIds.length===0
            &&baseline.result.backgroundAndUnclassifiedCpuMs>=-0.001&&candidate.result.backgroundAndUnclassifiedCpuMs>=-0.001}};
      populations.push(entry);
      await durableJson(output+`-${population}-pressure.json`,{protocolSha256:sha256(JSON.stringify(protocol)),
        publications:expected,candidatePressureSha256:candidate.result.pressureSha256,baselinePressureSha256:baseline.result.pressureSha256});
      await durableJson(output+"-partial.json",{protocol,populations});
      console.log(JSON.stringify({phase:"paired-result",population,...entry.comparison}));
    }
    return {protocol,smoke,diagnosticMillion,postgres:db.version,settings:db.settings,
      oraclePostgres:oracleDb.version,oracleSettings:oracleDb.settings,
      source:{claimQuerySha256:claimOwner.querySha256,canonicalQuerySha256:sha256(CANONICAL_COMPUTE_TELEMETRY_SQL),
        maintainedQuerySha256:sha256(MAINTAINED_COMPUTE_TELEMETRY_SQL)},populations,
      limitations:["Focused source-owner schema; unrelated application triggers and handlers are outside this evidence.",
        "The24-hour minute schedule is replayed using historical exact timestamps. It proves exact scalar pressure, not live accepted publication or retry cost; historical proof-budget overruns remain visible.",
        "The physical canonical oracle has separate PostgreSQL data files, buffers, CPUs and process counters. Host memory and storage hardware remain shared; this is not a production hardware isolation certificate.",
        "Main cost uses a frozen valid source-transition trace with four durable job transitions per minute. Queue population scales100x; source write rate does not.",
        "The production30-second heartbeat cadence is charged for one ready task per class. Configured upper worker bounds and arbitrary active-connection population distributions are outside this minimum-task fixture.",
        "Candidate clock alignment rewinds once outside production cost and may warm its index. Both revisions receive setup vacuum/analyze; full migration/index creation plus checkpoint remains charged.",
        "Every main publication is independently checked. Native claim-tail work excludes oracle queries and begins after explicit historical-to-current fixture-clock alignment.",
        "Autovacuum is globally disabled only in this measurement fixture; full-database VACUUM/ANALYZE plus checkpoint is charged. Any observed process exit or negative CPU conservation residual rejects the receipt.",
        "The cost control path replays real lease/publication SQL at current time using historical snapshot payloads and a cost-only fresh envelope. It does not emit those rows as live metrics.",
        "One forced repair is charged. Real database interruption, expired publisher fencing and freshness acceptance require the separate scenario and live-clock receipts.",
        "Fargate, CloudWatch alarm delivery and managed production database latency are not certified by this local experiment."]};
  },{cpuAffinity:protocol.oraclePostgresCpuAffinity}),{cpuAffinity:protocol.measuredPostgresCpuAffinity});
  await durableJson(output+"-ledger.json",report);
  return report;
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const outputArg=process.argv.find(arg=>arg.startsWith("--output="));
  const output=resolve(outputArg?.slice("--output=".length)??"verification/compute-telemetry/paired");
  try { await pairedPressureCost(output,process.argv.includes("--smoke"),process.argv.includes("--diagnostic-million"));process.exit(0); }
  catch(error) { console.error(error);process.exit(1); }
}
