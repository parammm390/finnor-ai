import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import {
  CANONICAL_COMPUTE_TELEMETRY_SQL, MAINTAINED_COMPUTE_TELEMETRY_SQL,
  computeTelemetryQueryParameters, computeTelemetrySnapshotFromRow,
  assertComputeTelemetrySafeToPublish, type ComputeTelemetryRow,
} from "../../packages/db/compute-telemetry.ts";
import { withLocalPostgres, type DisposablePostgres } from "./local-postgres.mts";
import { createOwnerFixture, insertJob, heartbeat, RELEASE_SHA, MIGRATION_HEAD, type ClassName } from "./fixture.mts";

const scalarKeys = ["queued","oldest_age","running","task_count","active_connections"] as const;
let evidenceSink: unknown[] | undefined;
export async function comparePublication(client: pg.Client, workloadClass: ClassName, cut: string, maximumDue = 4_096) {
  await client.query("BEGIN");
  try {
    const advance = await client.query("SELECT advance_compute_telemetry($1,$2,$3) AS promoted", [workloadClass,cut,maximumDue]);
    // Both branches read one PostgreSQL statement snapshot. The oracle reads
    // jobs and the original heartbeat tables and cannot read a maintained row.
    const result = await client.query<{ canonical: Record<string,string>; maintained: ComputeTelemetryRow }>(`
      SELECT row_to_json(c) AS canonical,row_to_json(m) AS maintained
      FROM (${CANONICAL_COMPUTE_TELEMETRY_SQL}) c CROSS JOIN (${MAINTAINED_COMPUTE_TELEMETRY_SQL}) m`,
    computeTelemetryQueryParameters({ workloadClass,releaseSha: RELEASE_SHA,migrationHead: MIGRATION_HEAD },cut));
    const row = result.rows[0]!;
    for (const key of scalarKeys) assert.equal(Number(row.maintained[key] ?? 0), Number(row.canonical[key] ?? 0), `${workloadClass}:${cut}:${key}`);
    const snapshot = computeTelemetrySnapshotFromRow(workloadClass,row.maintained,Number(advance.rows[0]!.promoted));
    await client.query("COMMIT");
    let status="healthy";
    try { assertComputeTelemetrySafeToPublish(snapshot); } catch { status="degraded"; }
    evidenceSink?.push({ canonical:row.canonical,maintained:snapshot,status,
      permittedScalePressure:status==="healthy"?snapshot.scalePressure:1,exactScalarMatch:true });
    return { canonical: row.canonical,snapshot };
  } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
}

export async function verifyTelemetry(db: DisposablePostgres) {
  const publications:unknown[]=[];
  evidenceSink=publications;
  const client = await db.client();
  const setup = await createOwnerFixture(client);
  const results: Array<{ case: string; status: "passed"; detail?: unknown }> = [];
  const check = async (name: string, run: () => Promise<unknown>) => {
    const detail = await run();
    results.push({ case:name,status:"passed",...(detail === undefined ? {} : { detail }) });
  };
  // A fixed microsecond-aligned historical cut accelerates only the test clock. The
  // production collector obtains its cut from PostgreSQL, never from this seam.
  const base = (await client.query("SELECT (clock_timestamp()-interval '2 days')::text AS cut")).rows[0]!.cut as string;
  for (const workloadClass of ["REALTIME","INTERACTIVE","BACKGROUND","HEAVY"]) {
    await client.query("SELECT reconcile_compute_telemetry($1,$2)",[workloadClass,base]);
  }
  const at = async (microseconds: number) => (await client.query("SELECT ($1::timestamptz+$2*interval '1 microsecond')::text AS cut", [base,microseconds])).rows[0]!.cut as string;
  await check("empty publication at an exact cut", async () => {
    const { snapshot } = await comparePublication(client,"INTERACTIVE",base);
    assert.equal(snapshot.eligibleQueued,0); assert.equal(snapshot.runningJobs,0); assert.equal(snapshot.scalePressure,0);
  });
  let first = "", duplicate = "", later = "";
  await check("exact microsecond due boundary and duplicate time multiset", async () => {
    first = await insertJob(client,{ runAt:await at(-1) });
    duplicate = await insertJob(client,{ runAt:await at(-1) });
    later = await insertJob(client,{ runAt:await at(1) });
    const before = await comparePublication(client,"INTERACTIVE",base);
    assert.equal(before.snapshot.eligibleQueued,2);
    assert.equal(before.snapshot.oldestEligibleAgeSeconds,0.000001);
    const after = await comparePublication(client,"INTERACTIVE",await at(1));
    assert.equal(after.snapshot.eligibleQueued,3);
    assert.equal(after.snapshot.oldestEligibleAgeSeconds,0.000002);
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(1))).snapshot.eligibleQueued,3);
  });
  await check("minimum removal, running lease expiry and terminal transition", async () => {
    await client.query("SET finnor.workload_class='INTERACTIVE'");
    await client.query("UPDATE jobs SET status='running',lease_expires_at=$2::timestamptz-interval '1 second' WHERE id=$1",[first,base]);
    let snapshot = (await comparePublication(client,"INTERACTIVE",await at(2))).snapshot;
    assert.equal(snapshot.eligibleQueued,2); assert.equal(snapshot.runningJobs,1); assert.ok(snapshot.scalePressure>=1);
    await client.query("DELETE FROM jobs WHERE id=$1",[duplicate]);
    snapshot = (await comparePublication(client,"INTERACTIVE",await at(3))).snapshot;
    assert.equal(snapshot.eligibleQueued,1); assert.equal(snapshot.oldestEligibleAgeSeconds,0.000002);
    await client.query("UPDATE jobs SET status='completed' WHERE id=$1",[first]);
    snapshot = (await comparePublication(client,"INTERACTIVE",await at(4))).snapshot;
    assert.equal(snapshot.runningJobs,0);
  });
  await check("retry rescheduling and rollback preserve the committed aggregate", async () => {
    await client.query("BEGIN");
    await client.query("UPDATE jobs SET run_at=$2 WHERE id=$1",[later,await at(100)]);
    await client.query("ROLLBACK");
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(5))).snapshot.eligibleQueued,1);
    await client.query("UPDATE jobs SET run_at=$2 WHERE id=$1",[later,await at(100)]);
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(6))).snapshot.eligibleQueued,0);
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(100))).snapshot.eligibleQueued,1);
  });
  await check("lease-only heartbeat changes neither count nor earliest time", async () => {
    const before = (await client.query("SELECT row_to_json(r) row FROM compute_telemetry_job_rollups r ORDER BY workload_class,shard,job_type,protocol_version,required_compute_epoch")).rows;
    await client.query("UPDATE jobs SET lease_heartbeat_at=clock_timestamp(),last_error='fixture no-op contribution' WHERE id=$1",[later]);
    const after = (await client.query("SELECT row_to_json(r) row FROM compute_telemetry_job_rollups r ORDER BY workload_class,shard,job_type,protocol_version,required_compute_epoch")).rows;
    assert.deepEqual(after,before);
  });
  await check("incompatible protocol and future epoch remain excluded; running remains a floor", async () => {
    await insertJob(client,{ runAt:base,protocolVersion:99 });
    await client.query("UPDATE compute_plane_cutover SET accepted_job_epoch=4");
    const future = await insertJob(client,{ runAt:base });
    await client.query("UPDATE compute_plane_cutover SET accepted_job_epoch=3");
    const before = (await comparePublication(client,"INTERACTIVE",await at(101))).snapshot;
    assert.equal(before.eligibleQueued,1);
    await client.query("SET finnor.compute_epoch='4'");
    await client.query("UPDATE jobs SET status='running' WHERE id=$1",[future]);
    const after = (await comparePublication(client,"INTERACTIVE",await at(102))).snapshot;
    assert.equal(after.runningJobs,1); assert.ok(after.scalePressure>=1);
    await client.query("UPDATE jobs SET status='completed' WHERE id=$1",[future]);
    await client.query("SET finnor.compute_epoch='3'");
  });
  await check("replicated legacy missing-tenant jobs remain excluded and transition capture stays active", async () => {
    await client.query("SET session_replication_role='replica'");
    try {
      await client.query(`INSERT INTO jobs(type,workload_class,tenant_key,tenant_scope,tenant_identity_source,run_at,required_compute_epoch)
        VALUES('process_instruction','INTERACTIVE','__missing_tenant__','tenant','missing',$1,3)`,[base]);
    } finally { await client.query("SET session_replication_role='origin'"); }
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(103))).snapshot.eligibleQueued,1);
  });
  await check("cutover state remains authoritative for queue eligibility", async () => {
    await client.query("UPDATE compute_plane_cutover SET state='preparing',activated_at=NULL");
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(104))).snapshot.eligibleQueued,0);
    await client.query("UPDATE compute_plane_cutover SET state='authoritative',activated_at=clock_timestamp()");
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(105))).snapshot.eligibleQueued,1);
  });
  await check("readiness expires at strict 45 seconds from either heartbeat", async () => {
    const time = await at(200);
    await heartbeat(client,{ id:"ready",workloadClass:"HEAVY",at:time });
    assert.equal((await comparePublication(client,"HEAVY",await at(45_000_199))).snapshot.freshRunningTasks,1);
    assert.equal((await comparePublication(client,"HEAVY",await at(45_000_200))).snapshot.freshRunningTasks,0);
    await heartbeat(client,{ id:"ready",workloadClass:"HEAVY",at:await at(50_000_000),serviceAt:time });
    assert.equal((await comparePublication(client,"HEAVY",await at(50_000_000))).snapshot.freshRunningTasks,0);
  });
  await check("old draining realtime worker cannot grant scale-in", async () => {
    const time = await at(1_000);
    await heartbeat(client,{ id:"old",workloadClass:"REALTIME",at:time,releaseSha:"b".repeat(40),draining:true,connections:7 });
    const { snapshot } = await comparePublication(client,"REALTIME",time);
    assert.equal(snapshot.freshRunningTasks,0); assert.equal(snapshot.activeSseConnections,0);
    assert.equal(snapshot.proof.unqualifiedSseConnections,7);
    assert.throws(() => assertComputeTelemetrySafeToPublish(snapshot),/connection evidence/);
    await heartbeat(client,{ id:"old",workloadClass:"REALTIME",at:time,releaseSha:"b".repeat(40),draining:true,connections:0 });
    const resolved = (await comparePublication(client,"REALTIME",time)).snapshot;
    assert.doesNotThrow(() => assertComputeTelemetrySafeToPublish(resolved));
  });
  await check("reconnect burst has exact connection counts and the same scale-in floor", async () => {
    for (const count of [1,1000,2,0]) {
      await heartbeat(client,{ id:"realtime",workloadClass:"REALTIME",at:await at(2_000+count),connections:count });
      const { snapshot } = await comparePublication(client,"REALTIME",await at(4_000));
      assert.equal(snapshot.activeSseConnections,count); assert.equal(snapshot.freshRunningTasks,1);
      assert.equal(snapshot.scalePressure,count>0?1:0);
    }
  });
  await check("bounded timer failure changes no committed source cut, repair agrees with jobs", async () => {
    for (let n=0;n<3;n++) await insertJob(client,{ workloadClass:"BACKGROUND",runAt:await at(10_000+n) });
    await assert.rejects(comparePublication(client,"BACKGROUND",await at(20_000),1),/DUE_BUDGET/);
    await client.query("SELECT reconcile_compute_telemetry($1,$2)",["BACKGROUND",await at(20_000)]);
    assert.equal((await comparePublication(client,"BACKGROUND",await at(20_000))).snapshot.eligibleQueued,3);
  });
  await check("missing continuity refuses a publication until canonical repair", async () => {
    await client.query("UPDATE compute_telemetry_shards SET initialized=false WHERE workload_class='INTERACTIVE' AND shard=0");
    await assert.rejects(comparePublication(client,"INTERACTIVE",await at(30_000)),/CONTINUITY/);
    await client.query("SELECT reconcile_compute_telemetry($1,$2)",["INTERACTIVE",await at(30_000)]);
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(30_000))).snapshot.eligibleQueued,1);
  });
  await check("publisher takeover uses durable state without replaying old timer work", async () => {
    const successor = await db.client();
    const result = await comparePublication(successor,"INTERACTIVE",await at(30_001));
    assert.equal(result.snapshot.eligibleQueued,1);
    assert.equal(result.snapshot.proof.promotedJobRows,0);
    await successor.end();
  });
  await check("repair serializes a concurrent job transition without losing its commit", async () => {
    const repair = await db.client(), writer = await db.client();
    await repair.query("BEGIN");
    await repair.query("SELECT reconcile_compute_telemetry($1,$2)",["INTERACTIVE",await at(40_000)]);
    let finished = false;
    const transition = insertJob(writer,{ runAt:base }).then(id => { finished=true; return id; });
    await delay(20);
    assert.equal(finished,false,"writer must wait behind the source relation repair lock");
    await repair.query("COMMIT");
    await transition;
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(40_001))).snapshot.eligibleQueued,2);
    await repair.end(); await writer.end();
  });
  await check("database interruption rolls back both transition and aggregate", async () => {
    const victim = await db.client();
    const victimPid = Number((await victim.query("SELECT pg_backend_pid() pid")).rows[0]!.pid);
    await victim.query("BEGIN");
    await insertJob(victim,{ runAt:base });
    await client.query("SELECT pg_terminate_backend($1)",[victimPid]);
    await delay(10);
    await assert.rejects(victim.query("COMMIT"));
    assert.equal((await comparePublication(client,"INTERACTIVE",await at(40_002))).snapshot.eligibleQueued,2);
    await victim.end().catch(() => undefined);
  });
  await check("publication includes a due insert that commits while it waits for a shard", async () => {
    const writer=await db.client(),reader=await db.client();
    await writer.query("BEGIN");
    await insertJob(writer,{runAt:base});
    let completed=false;
    const publication=comparePublication(reader,"INTERACTIVE",await at(40_003)).then(result=>{completed=true;return result;});
    await delay(20);
    assert.equal(completed,false);
    await writer.query("COMMIT");
    assert.equal((await publication).snapshot.eligibleQueued,3);
    await writer.end();await reader.end();
  });
  await check("truncate invalidates continuity; empty reconciliation cannot retain old counts", async () => {
    await client.query("TRUNCATE jobs CASCADE");
    await assert.rejects(comparePublication(client,"INTERACTIVE",await at(50_000)),/CONTINUITY/);
    await client.query("SELECT reconcile_compute_telemetry($1,$2)",["INTERACTIVE",await at(50_000)]);
    const { snapshot } = await comparePublication(client,"INTERACTIVE",await at(50_000));
    assert.equal(snapshot.eligibleQueued,0); assert.equal(snapshot.runningJobs,0);
  });
  evidenceSink=undefined;
  return { passed:results.length,cases:results,publications,setup,postgres:db.version,settings:db.settings };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await withLocalPostgres(verifyTelemetry),null,2)); process.exit(0); }
  catch (error) { console.error(error); process.exit(1); }
}
