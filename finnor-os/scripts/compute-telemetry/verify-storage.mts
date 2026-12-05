import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  classNames, createOwnerFixture, installAggregate, insertJob, TENANT_ID, type ClassName,
} from "./fixture.mts";
import { backendPid, measured, withLocalPostgres, type DisposablePostgres } from "./local-postgres.mts";

/** Distinct storage regressions: a deterministic mixed transition history at
 * every dimension, cached one-row plans followed by a large statement, and the
 * runtime role envelope. Failure/recovery/publication scenarios live in verify.mts. */
export async function verifyTelemetryStorage(db: DisposablePostgres) {
  const client = await db.client();
  await client.query(`
    CREATE ROLE finnor_app NOLOGIN;
    CREATE ROLE finnor_worker NOLOGIN INHERIT;
    GRANT finnor_app TO finnor_worker;
  `);
  const setup = await createOwnerFixture(client, false);
  // Reproduce the historical broad app/default grants before applying the new
  // migration. Its explicit revocations must withstand inherited privileges.
  await client.query(`
    GRANT USAGE ON SCHEMA finnor_os TO finnor_app;
    GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA finnor_os TO finnor_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os
      GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO finnor_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os GRANT EXECUTE ON FUNCTIONS TO finnor_app;
  `);
  const migrationSha256 = await installAggregate(client);
  const lockStripesPerClass = (await client.query<{ workload_class: string; stripes: number }>(`
    SELECT workload_class,count(*)::integer AS stripes FROM compute_telemetry_shards
    GROUP BY workload_class ORDER BY workload_class`)).rows;
  const cases: Array<{ case: string; status: "passed"; detail?: unknown }> = [];
  const base = "2026-01-01T00:00:00Z";
  let cutMicros = 0;
  let comparisons = 0;
  const at = async (micros: number): Promise<string> => (await client.query<{ cut: string }>(
    "SELECT ($1::timestamptz+($2::text||' microseconds')::interval)::text AS cut", [base, micros],
  )).rows[0]!.cut;
  for (const workloadClass of classNames) {
    await client.query("SELECT reconcile_compute_telemetry($1,$2)", [workloadClass, base]);
  }

  // Independent canonical aggregation at each complete key catches cancelling
  // errors that would disappear in a class-wide total. It never uses the shard
  // function, stored cut, rollup minimum, or production contribution query.
  const canonical = `
    SELECT type AS job_type,protocol_version,required_compute_epoch,
      count(*) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at<=$2)::text AS queued,
      count(*) FILTER(WHERE status='running')::text AS running,
      min(run_at) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at<=$2)::text AS oldest,
      min(run_at) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at>$2)::text AS next_due
    FROM jobs WHERE workload_class=$1
    GROUP BY type,protocol_version,required_compute_epoch
    HAVING count(*) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__')
      +count(*) FILTER(WHERE status='running')>0
    ORDER BY 1,2,3`;
  const maintained = `
    SELECT job_type,protocol_version,required_compute_epoch,
      sum(eligible_queued)::text AS queued,sum(running_jobs)::text AS running,
      min(oldest_run_at)::text AS oldest,min(next_due_at)::text AS next_due
    FROM compute_telemetry_job_rollups WHERE workload_class=$1
    GROUP BY job_type,protocol_version,required_compute_epoch
    HAVING sum(eligible_queued)+sum(running_jobs)>0 OR min(next_due_at) IS NOT NULL
    ORDER BY 1,2,3`;
  const compare = async () => {
    const cut = await at(cutMicros);
    for (const workloadClass of classNames) {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      try {
        await client.query("SELECT advance_compute_telemetry($1,$2,16384)", [workloadClass, cut]);
        const actual = (await client.query(maintained, [workloadClass])).rows;
        const expected = (await client.query(canonical, [workloadClass, cut])).rows;
        assert.deepEqual(actual, expected, `${workloadClass} at ${cut}`);
        await client.query("COMMIT");
        comparisons++;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  };

  // Freeze the pseudo-random sequence so a failure can be replayed exactly.
  let randomState = 17_431;
  const random = (max: number) => {
    randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((randomState / 0x1_0000_0000) * max);
  };
  const jobs: Array<{ id: string; workloadClass: ClassName }> = [];
  for (let n = 0; n < 300; n++) {
    const workloadClass = classNames[random(classNames.length)]!;
    const id = await insertJob(client, { workloadClass, runAt: await at(random(5_000) - 1_000),
      protocolVersion: random(3) + 1 });
    jobs.push({ id, workloadClass });
  }
  await compare();
  for (let n = 0; n < 250; n++) {
    const job = jobs[random(jobs.length)]!;
    await client.query("SELECT set_config('finnor.workload_class',$1,false)", [job.workloadClass]);
    switch (random(5)) {
      case 0:
        await client.query("UPDATE jobs SET run_at=$2 WHERE id=$1", [job.id, await at(random(5_000) - 1_000)]);
        break;
      case 1:
        await client.query("UPDATE jobs SET status=$2 WHERE id=$1", [job.id, ["queued", "running", "completed"][random(3)]]);
        break;
      case 2:
        await client.query("DELETE FROM jobs WHERE id=$1", [job.id]);
        break;
      case 3:
        await client.query("BEGIN");
        await client.query("UPDATE jobs SET status='completed' WHERE id=$1", [job.id]);
        await client.query("ROLLBACK");
        break;
      case 4:
        await client.query("UPDATE jobs SET lease_heartbeat_at=clock_timestamp() WHERE id=$1", [job.id]);
        break;
    }
    cutMicros += random(15);
    await compare();
  }
  cases.push({ case: "seeded mixed transitions preserve every canonical dimension and minimum",
    status: "passed", detail: { seed: 17_431, offeredJobs: 300, transitions: 250, canonicalComparisons: comparisons } });

  await client.query("DELETE FROM jobs");
  await client.query(`INSERT INTO jobs(tenant_id,type,payload,run_at)
    SELECT $1,'process_instruction','{}',$2::timestamptz+(n::text||' microseconds')::interval
      FROM generate_series(1,10000) n`, [TENANT_ID, base]);
  const selected = (await client.query<{ id: string }>("SELECT id FROM jobs LIMIT 1")).rows[0]!.id;
  // A production process usually warms this plan with individual claims before
  // a bulk transition. The previous cached left joins timed out after 30 seconds
  // on this exact 10k case. A materialized full join has no quadratic scan path.
  for (let n = 0; n < 10; n++) {
    await client.query("UPDATE jobs SET status='completed' WHERE id=$1", [selected]);
    await client.query("UPDATE jobs SET status='queued' WHERE id=$1", [selected]);
  }
  await client.query("SET statement_timeout='10s'");
  const bulk = await measured(await backendPid(client), () => client.query("UPDATE jobs SET status='completed'"));
  await client.query("SET statement_timeout=0");
  assert.equal(bulk.result.rowCount, 10_000);
  cutMicros = 20_000;
  await compare();
  assert.equal(Number((await client.query("SELECT sum(eligible_queued)+sum(running_jobs) AS active FROM compute_telemetry_job_rollups")).rows[0]!.active), 0);
  cases.push({ case: "cached individual-transition plans remain bounded for a 10k bulk update",
    status: "passed", detail: { rows: 10_000, timeoutMs: 10_000, cpuMs: bulk.cpuMs, wallMs: bulk.wallMs } });

  await client.query("SET ROLE finnor_app");
  const appJob = await insertJob(client, { runAt: base });
  await client.query("UPDATE jobs SET status='completed' WHERE id=$1", [appJob]);
  await assert.rejects(client.query("SELECT * FROM compute_telemetry_shards"), /permission denied/);
  await assert.rejects(client.query("SELECT advance_compute_telemetry($1,clock_timestamp())", ["INTERACTIVE"]), /permission denied/);
  await assert.rejects(client.query("SELECT reconcile_compute_telemetry($1,clock_timestamp())", ["INTERACTIVE"]), /permission denied/);
  await client.query("RESET ROLE; SET ROLE finnor_worker");
  await client.query("SELECT * FROM compute_telemetry_shards");
  await client.query("SELECT advance_compute_telemetry($1,clock_timestamp())", ["INTERACTIVE"]);
  await assert.rejects(client.query("UPDATE compute_telemetry_shards SET initialized=false"), /permission denied/);
  await assert.rejects(client.query("SELECT advance_compute_telemetry($1,clock_timestamp()+interval '1 day')", ["INTERACTIVE"]), /Invalid/);
  await client.query("SELECT reconcile_compute_telemetry($1,clock_timestamp())", ["INTERACTIVE"]);
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  await assert.rejects(client.query("SELECT advance_compute_telemetry($1,clock_timestamp())", ["INTERACTIVE"]), /READ COMMITTED/);
  await client.query("ROLLBACK; RESET ROLE");
  cases.push({ case: "app enqueue survives index permissions; aggregate writes and unsafe maintenance are refused",
    status: "passed", detail: { appAggregateRead: "denied", appMaintenance: "denied", workerRawMutation: "denied",
      workerMaintenance: "allowed", futureSourceCut: "denied", repeatableReadMaintenance: "denied" } });
  return { passed: cases.length, cases, setup, migrationSha256, lockStripesPerClass,
    postgres: db.version, settings: db.settings };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await withLocalPostgres(verifyTelemetryStorage), null, 2)); process.exit(0); }
  catch (error) { console.error(error); process.exit(1); }
}
