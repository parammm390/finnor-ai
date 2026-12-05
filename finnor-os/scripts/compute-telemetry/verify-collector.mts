import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  CANONICAL_COMPUTE_TELEMETRY_SQL, assertComputeTelemetrySafeToPublish,
  ComputeTelemetryProofExpiredError,
  computeTelemetryQueryParameters, withMaintainedComputeTelemetry,
  type ComputeTelemetrySnapshot,
} from "../../packages/db/compute-telemetry.ts";
import { createOwnerFixture, heartbeat, insertJob, MIGRATION_HEAD, RELEASE_SHA } from "./fixture.mts";
import { withLocalPostgres } from "./local-postgres.mts";

/** Exercise the production TypeScript transaction owner, in addition to the SQL
 * oracle replay. These cases assert externally readable commits and exact input
 * values, rather than mocking the order of internal database calls. */
const receipt = await withLocalPostgres(async db => {
  const admin = await db.client();
  await createOwnerFixture(admin);
  const pool = new pg.Pool({ connectionString: db.connectionString, max: 2,
    application_name: "compute-telemetry-collector-proof",
    options: "-c search_path=finnor_os,public -c statement_timeout=5000" });
  const request = { workloadClass: "INTERACTIVE" as const, releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD };
  const cases: string[] = [];
  const now = async () => (await admin.query<{ cut: string }>("SELECT clock_timestamp()::text AS cut")).rows[0]!.cut;
  const verify = async (client: pg.PoolClient, snapshot: ComputeTelemetrySnapshot) => {
    const original = (await client.query(CANONICAL_COMPUTE_TELEMETRY_SQL,
      computeTelemetryQueryParameters({ ...request, workloadClass: snapshot.workloadClass }, snapshot.observedAt))).rows[0]!;
    assert.equal(snapshot.eligibleQueued, Number(original.queued));
    assert.equal(snapshot.oldestEligibleAgeSeconds, Number(original.oldest_age));
    assert.equal(snapshot.runningJobs, Number(original.running));
    assert.equal(snapshot.freshRunningTasks, Number(original.task_count));
    assert.equal(snapshot.activeSseConnections, Number(original.active_connections));
    return snapshot;
  };
  try {
    await insertJob(admin, { runAt: await now() });
    let snapshot = await withMaintainedComputeTelemetry(pool, request, verify);
    assert.equal(snapshot.eligibleQueued, 1);
    assert.equal(snapshot.proof.source, "maintained");
    assert.match(snapshot.observedAt, /\.\d{6}Z$/);
    assert.ok(snapshot.proof.validForMs > 0 && snapshot.proof.validForMs <= 5_000);
    cases.push("ordinary production collector matches canonical values at its exact database source cut");

    await admin.query("UPDATE compute_telemetry_shards SET initialized=false WHERE workload_class='INTERACTIVE'");
    // Writes continue while continuity is invalid; repair must include this job.
    await insertJob(admin, { runAt: await now() });
    snapshot = await withMaintainedComputeTelemetry(pool, request, verify);
    assert.equal(snapshot.eligibleQueued, 2);
    assert.equal(snapshot.proof.source, "canonical-reconciled");
    cases.push("automatic reconciliation includes durable transitions committed while invalidated");

    const cutsBefore = (await admin.query("SELECT shard,eligible_through::text FROM compute_telemetry_shards WHERE workload_class='INTERACTIVE' ORDER BY shard")).rows;
    await assert.rejects(withMaintainedComputeTelemetry(pool, request, async (client) => {
      await client.query(`INSERT INTO compute_telemetry_publications(publisher_id,release_sha,status,snapshot)
        VALUES('transaction-rejection',$1,'healthy','{}')`, [RELEASE_SHA]);
      throw new Error("fixture refuses publication");
    }), /fixture refuses publication/);
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM compute_telemetry_publications WHERE publisher_id='transaction-rejection'")).rows[0]!.n, 0);
    assert.deepEqual((await admin.query("SELECT shard,eligible_through::text FROM compute_telemetry_shards WHERE workload_class='INTERACTIVE' ORDER BY shard")).rows, cutsBefore);
    cases.push("publication rejection rolls back the publication and eligibility advance together");

    const writer = await db.client();
    await writer.query("BEGIN");
    await insertJob(writer, { runAt: await now() });
    const pending = withMaintainedComputeTelemetry(pool, request, verify);
    // Observe the real shard lock wait; the regression needs a snapshot begun
    // before this writer commits, not a sleep-based assumption about call order.
    const deadline = performance.now() + 200;
    let blocked = false;
    while (performance.now() < deadline) {
      blocked = (await admin.query<{ blocked: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE application_name='compute-telemetry-collector-proof'
          AND cardinality(pg_blocking_pids(pid))>0) AS blocked`)).rows[0]!.blocked;
      if (blocked) break;
      await delay(2);
    }
    assert.ok(blocked, "collector must encounter the pending transition's shard lock");
    await writer.query("COMMIT");
    snapshot = await pending;
    assert.equal(snapshot.eligibleQueued, 3);
    assert.equal((await withMaintainedComputeTelemetry(pool, request, verify)).eligibleQueued, 3);
    await writer.end();
    cases.push("writer commit during the collector lock wait is included exactly once");

    const due = (await admin.query<{ cut: string }>("SELECT (clock_timestamp()+interval '100 milliseconds')::text AS cut")).rows[0]!.cut;
    await insertJob(admin, { workloadClass: "HEAVY", runAt: due });
    const heavy = { ...request, workloadClass: "HEAVY" as const };
    const heavyGeneration = (await admin.query("SELECT min(generation)::text AS generation FROM compute_telemetry_shards WHERE workload_class='HEAVY'")).rows[0]!.generation;
    let firstCut = true;
    snapshot = await withMaintainedComputeTelemetry(pool, heavy, async (client, current) => {
      if (firstCut) {
        firstCut = false;
        assert.equal(current.eligibleQueued, 0);
        await client.query("SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp()))+0.005)", [due]);
      }
      const live = (await client.query<{ live: boolean }>("SELECT $1::timestamptz>clock_timestamp() AS live", [current.proof.validUntil])).rows[0]!.live;
      if (!live) throw new ComputeTelemetryProofExpiredError();
      return verify(client, current);
    });
    assert.equal(snapshot.eligibleQueued, 1);
    assert.equal(snapshot.proof.generation, heavyGeneration);
    assert.equal(snapshot.proof.source, "maintained");
    cases.push("a due boundary crossed before publication retries a fresh cut without canonical repair");

    const realtime = { ...request, workloadClass: "REALTIME" as const };
    await heartbeat(admin, { id: "old-draining-owner", workloadClass: "REALTIME", at: await now(),
      releaseSha: "b".repeat(40), draining: true, connections: 3 });
    const generation = (await admin.query("SELECT min(generation)::text AS generation FROM compute_telemetry_shards WHERE workload_class='REALTIME'")).rows[0]!.generation;
    await assert.rejects(withMaintainedComputeTelemetry(pool, realtime, async (_client, current) => {
      assertComputeTelemetrySafeToPublish(current);
    }), /connection evidence/);
    assert.equal((await admin.query("SELECT min(generation)::text AS generation FROM compute_telemetry_shards WHERE workload_class='REALTIME'")).rows[0]!.generation, generation);
    await heartbeat(admin, { id: "old-draining-owner", workloadClass: "REALTIME", at: await now(),
      releaseSha: "b".repeat(40), draining: true, connections: 0 });
    snapshot = await withMaintainedComputeTelemetry(pool, realtime, async (client, current) => {
      assertComputeTelemetrySafeToPublish(current);
      return verify(client, current);
    });
    assert.equal(snapshot.scalePressure, 0);
    cases.push("unresolved realtime evidence blocks low publication without an unnecessary queue repair; observed zero resolves it");

    await admin.query("ALTER TABLE jobs DISABLE TRIGGER jobs_compute_telemetry_update");
    await assert.rejects(withMaintainedComputeTelemetry(pool, request, verify), /durable transition capture is unavailable/);
    await admin.query("ALTER TABLE jobs ENABLE ALWAYS TRIGGER jobs_compute_telemetry_update");
    assert.equal((await withMaintainedComputeTelemetry(pool, request, verify)).eligibleQueued, 3);
    cases.push("an unavailable transition owner cannot produce a healthy aggregate");
    return { passed: cases.length, cases, postgres: db.version, scope: "production collector with focused source-owner schema" };
  } finally { await pool.end(); }
});
console.log(JSON.stringify(receipt, null, 2));
