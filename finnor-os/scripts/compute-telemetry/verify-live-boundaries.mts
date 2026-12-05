import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  CANONICAL_COMPUTE_TELEMETRY_SQL, MAINTAINED_COMPUTE_TELEMETRY_SQL,
  ComputeTelemetryProofExpiredError, assertComputeTelemetrySafeToPublish,
  deriveComputeScalePressure, reconcileComputeTelemetry, withMaintainedComputeTelemetry,
  type ComputeTelemetrySnapshot,
} from "../../packages/db/compute-telemetry.ts";
import type { ComputeControlLease } from "../../packages/db/compute-control.ts";
import { createOwnerFixture, heartbeat, insertJob, RELEASE_SHA, MIGRATION_HEAD,
  TENANT_ID, sha256, type ClassName } from "./fixture.mts";
import { percentile, withLocalPostgres } from "./local-postgres.mts";

// Direct tsx import of db/index encounters an unrelated specialist-origin-context
// ESM export issue. Adapt ONLY compute-control's getPool import; the actual lease
// and fenced publication functions execute their original source bytes.
const poolKey = "finnor.compute-telemetry.live-disposable-pool";
const poolAdapter = `export function getPool(){const pool=globalThis[Symbol.for(${JSON.stringify(poolKey)})];if(!pool)throw new Error('Live fixture pool is not installed');return pool;}`;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith("/packages/db/compute-control.ts")
        && (specifier === "./index" || specifier === "./index.ts")) {
      return { url: "data:text/javascript," + encodeURIComponent(poolAdapter), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { acquireComputeControlLease, writeComputeTelemetryPublication } = await import("../../packages/db/compute-control.ts");

interface LeaseEnvelope { lease: ComputeControlLease; localDeadline: number; expiresAt: string }
interface CanonicalRow { queued: string; oldest_age: string; running: string; task_count: string; active_connections: string }
interface Observation {
  case: string; workloadClass: ClassName; status: "healthy" | "degraded" | "silent";
  elapsedMs: number; transactionAttempts: number; freshCutAttempts: number;
  expiredFencedWrites: number; successfulFencedWrites: number; postCommitDiscards: number;
  sourceCut?: string; validUntil?: string; sourceLifetimeMs?: number;
  finalMonotonicSlackMs?: number; databaseEmissionCheckAt?: string;
  databaseProofLive?: boolean; databaseLeaseLive?: boolean;
  canonical?: Record<string, number>; pressure?: number; error?: string;
  unqualifiedSseConnections?: number; fence: number; backendPid?: number;
}

const sourceFiles = {
  collector: new URL("../../packages/db/compute-telemetry.ts", import.meta.url),
  publicationAndLease: new URL("../../packages/db/compute-control.ts", import.meta.url),
  aggregateMigration: new URL("../../packages/db/migrations/0207_compute_telemetry_aggregate.sql", import.meta.url),
};
const sourceSha256 = Object.fromEntries(await Promise.all(Object.entries(sourceFiles)
  .map(async ([name, file]) => [name, sha256(await readFile(file, "utf8"))])));

const receipt = await withLocalPostgres(async db => {
  const admin = await db.client();
  const fixture = await createOwnerFixture(admin);
  const pool = new pg.Pool({ connectionString: db.connectionString, max: 4,
    application_name: "compute-telemetry-live-boundaries",
    options: "-c search_path=finnor_os,public -c statement_timeout=5000" });
  const poolErrors: string[] = [];
  pool.on("error", error => { poolErrors.push(error.message); });
  (globalThis as Record<symbol, unknown>)[Symbol.for(poolKey)] = pool;
  const publications: Observation[] = [];
  const cases: { name: string; publications: number; healthy: number; degraded: number; silent: number }[] = [];
  const canonicalByClient = new WeakMap<pg.PoolClient, CanonicalRow>();
  const backendByClient = new WeakMap<pg.PoolClient, number>();
  const observedClients = new WeakMap<pg.PoolClient, pg.PoolClient>();
  let transactionAttempts = 0;
  let comparedSnapshots = 0;
  let interruptRepair = false;
  const connectionFailureChecks: { path: string; sqlstate: string; rollbackProven: boolean }[] = [];

  // Both unchanged SQL programs execute in ONE statement snapshot while the
  // actual production collector holds its locks. Oracle work is included in
  // the measured latency; this is deliberately not a DB CPU benchmark.
  const combinedRead = `SELECT row_to_json(maintained) AS maintained,row_to_json(canonical) AS canonical,
    pg_backend_pid() AS backend_pid
    FROM (${MAINTAINED_COMPUTE_TELEMETRY_SQL}) maintained
    CROSS JOIN (${CANONICAL_COMPUTE_TELEMETRY_SQL}) canonical`;
  const observedPool = {
    connect: async () => {
      const client = await pool.connect();
      if (!observedClients.has(client)) {
        const query = client.query.bind(client);
        let observed: pg.PoolClient;
        const observedQuery = async (input: unknown, values?: unknown[]) => {
          const config = typeof input === "string" ? { text: input, values } : input as pg.QueryConfig;
          if (/^BEGIN\b/.test(config.text)) transactionAttempts++;
          if (config.text === MAINTAINED_COMPUTE_TELEMETRY_SQL) {
            const result = await query({ name: "live_oracle_" + sha256(combinedRead).slice(0, 20),
              text: combinedRead, values: config.values });
            const row = result.rows[0]!;
            canonicalByClient.set(observed, row.canonical);
            backendByClient.set(observed, Number(row.backend_pid));
            comparedSnapshots++;
            return { ...result, rows: [row.maintained] };
          }
          const result = await query(input as pg.QueryConfig, values as never);
          if (interruptRepair && config.text.startsWith("SELECT reconcile_compute_telemetry(")) {
            interruptRepair = false;
            const pid = Number((await query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
            assert.equal((await admin.query("SELECT pg_terminate_backend($1,1000) AS terminated", [pid])).rows[0]!.terminated, true);
            await delay(5);
          }
          return result;
        };
        // A proxy leaves pg.Pool's callback-style query path intact for the
        // separate lease and degraded writes using the underlying pooled client.
        observed = new Proxy(client, {
          get(target, property) {
            if (property === "query") return observedQuery;
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        observedClients.set(client, observed);
      }
      return observedClients.get(client)!;
    },
  };

  const now = async () => (await admin.query<{ at: string }>("SELECT clock_timestamp()::text AS at")).rows[0]!.at;
  const future = async (ms: number) => (await admin.query<{ at: string }>(
    "SELECT (clock_timestamp()+$1*interval '1 millisecond')::text AS at", [ms])).rows[0]!.at;
  async function waitUntil(at: string): Promise<void> {
    const remaining = Number((await admin.query<{ ms: string }>(
      "SELECT greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())*1000)::text AS ms", [at])).rows[0]!.ms);
    if (remaining > 0) await delay(remaining + 3);
  }
  async function acquire(workloadClass: ClassName, owner: string, ttl = 15): Promise<LeaseEnvelope> {
    const started = performance.now();
    const lease = await acquireComputeControlLease(`telemetry:${workloadClass}`, owner, ttl);
    assert.ok(lease, "Expected a real database lease grant");
    const expiresAt = (await admin.query<{ at: string }>(
      "SELECT expires_at::text AS at FROM compute_control_leases WHERE lease_name=$1", [lease.leaseName])).rows[0]!.at;
    return { lease, expiresAt, localDeadline: started + ttl * 1_000 };
  }
  function canonical(snapshot: ComputeTelemetrySnapshot, client: pg.PoolClient): Record<string, number> {
    const original = canonicalByClient.get(client);
    assert.ok(original, "The accepted collector read must carry its same-statement oracle");
    const inputs = { workloadClass: snapshot.workloadClass,
      eligibleQueued: Number(original.queued), oldestEligibleAgeSeconds: Number(original.oldest_age ?? 0),
      runningJobs: Number(original.running), freshRunningTasks: Number(original.task_count),
      activeSseConnections: Number(original.active_connections) };
    for (const key of ["eligibleQueued", "oldestEligibleAgeSeconds", "runningJobs", "freshRunningTasks", "activeSseConnections"] as const) {
      assert.equal(snapshot[key], inputs[key], `Independent canonical mismatch: ${key}`);
    }
    const expected = deriveComputeScalePressure(inputs);
    assert.equal(snapshot.backlogPerTask, expected.backlogPerTask);
    assert.equal(snapshot.scalePressure, expected.scalePressure);
    const { workloadClass: _workloadClass, ...scalarInputs } = inputs;
    return { ...scalarInputs, ...expected };
  }
  async function publish(caseName: string, workloadClass: ClassName, owner: LeaseEnvelope, options: {
    crossFirstBoundary?: boolean; interruptFirstBackend?: boolean;
  } = {}): Promise<Observation> {
    const started = performance.now();
    const beforeAttempts = transactionAttempts;
    const entry: Observation = { case: caseName, workloadClass, status: "silent", elapsedMs: 0,
      transactionAttempts: 0, freshCutAttempts: 0, expiredFencedWrites: 0,
      successfulFencedWrites: 0, postCommitDiscards: 0, fence: owner.lease.fence };
    let inject = true;
    let current: ComputeTelemetrySnapshot | undefined;
    try {
      if (performance.now() >= owner.localDeadline) throw new Error("Locally bounded publisher lease expired");
      for (let fresh = 0; fresh < 3; fresh++) {
        entry.freshCutAttempts++;
        const attemptStarted = performance.now();
        current = await withMaintainedComputeTelemetry(observedPool,
          { workloadClass, releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD },
          async (client, snapshot) => {
            entry.canonical = canonical(snapshot, client);
            entry.backendPid = backendByClient.get(client);
            entry.sourceCut = snapshot.observedAt;
            entry.validUntil = snapshot.proof.validUntil;
            entry.sourceLifetimeMs = snapshot.proof.validForMs;
            entry.unqualifiedSseConnections = snapshot.proof.unqualifiedSseConnections;
            assertComputeTelemetrySafeToPublish(snapshot);
            if (inject && options.crossFirstBoundary) {
              inject = false;
              assert.ok(snapshot.proof.validForMs < 1_000, "Injected wait must cross a near natural boundary");
              await client.query("SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp()))+0.003)", [snapshot.proof.validUntil]);
            }
            if (inject && options.interruptFirstBackend) {
              inject = false;
              const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
              assert.equal((await admin.query("SELECT pg_terminate_backend($1) AS terminated", [pid])).rows[0]!.terminated, true);
            }
            const accepted = await writeComputeTelemetryPublication(client, owner.lease, {
              workloadClass, releaseSha: RELEASE_SHA, status: "healthy", snapshot,
              validUntil: snapshot.proof.validUntil,
            });
            if (!accepted) { entry.expiredFencedWrites++; throw new ComputeTelemetryProofExpiredError(); }
            entry.successfulFencedWrites++;
            return snapshot;
          });
        const emissionCheck = (await admin.query<{ at: string; proof_live: boolean; lease_live: boolean }>(`
          WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS at)
          SELECT checked.at::text AS at,$1::timestamptz>checked.at AS proof_live,
            EXISTS(SELECT 1 FROM compute_control_leases WHERE lease_name=$2 AND owner_id=$3
              AND lease_token=$4 AND fence=$5 AND expires_at>checked.at) AS lease_live FROM checked`,
        [current.proof.validUntil, owner.lease.leaseName, owner.lease.ownerId, owner.lease.token, owner.lease.fence])).rows[0]!;
        if (!emissionCheck.lease_live || performance.now() >= owner.localDeadline) throw new Error("Publisher authority expired before emission");
        const emittedAt = performance.now();
        const slack = attemptStarted + current.proof.validForMs - emittedAt;
        if (!emissionCheck.proof_live || slack <= 0) { entry.postCommitDiscards++; continue; }
        // A synchronous emission-equivalent event records the point guarded by
        // the worker's final monotonic check. This fixture never sends EMF.
        entry.status = "healthy";
        entry.pressure = current.scalePressure;
        entry.finalMonotonicSlackMs = slack;
        entry.databaseEmissionCheckAt = emissionCheck.at;
        entry.databaseProofLive = emissionCheck.proof_live;
        entry.databaseLeaseLive = emissionCheck.lease_live;
        assert.ok(entry.finalMonotonicSlackMs > 0);
        break;
      }
      if (entry.status !== "healthy") throw new ComputeTelemetryProofExpiredError();
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      if (performance.now() < owner.localDeadline) {
        const written = await writeComputeTelemetryPublication(pool, owner.lease, {
          workloadClass, releaseSha: RELEASE_SHA, status: "degraded", snapshot: {}, error: entry.error,
        }).catch(() => null);
        if (written !== false && performance.now() < owner.localDeadline) {
          entry.status = "degraded";
          entry.pressure = 1;
        }
      }
    }
    entry.elapsedMs = performance.now() - started;
    entry.transactionAttempts = transactionAttempts - beforeAttempts;
    assert.ok(entry.transactionAttempts <= 9, "Production nested retry bounds were exceeded");
    if (entry.status === "healthy") {
      assert.equal(entry.pressure, entry.canonical?.scalePressure);
      if ((entry.canonical?.runningJobs ?? 0) > 0 || (entry.canonical?.activeSseConnections ?? 0) > 0) assert.ok(entry.pressure! >= 1);
      if ((entry.unqualifiedSseConnections ?? 0) > 0) assert.ok(entry.pressure! >= 1);
    }
    if (entry.status === "degraded") assert.equal(entry.pressure, 1);
    publications.push(entry);
    return entry;
  }
  async function check(name: string, run: () => Promise<void>) {
    const before = publications.length;
    await run();
    const results = publications.slice(before);
    const result = { name, publications: results.length,
      healthy: results.filter(value => value.status === "healthy").length,
      degraded: results.filter(value => value.status === "degraded").length,
      silent: results.filter(value => value.status === "silent").length };
    cases.push(result);
    console.log(JSON.stringify({ phase: "live-boundary-case", ...result }));
  }

  try {
    // One smaller mixed source with the global due density of 500,000 delayed
    // jobs becoming due over24 hours, concentrated in one class.
    await admin.query(`INSERT INTO jobs(tenant_id,type,payload,run_at)
      SELECT $1::uuid,'process_instruction','{}'::jsonb,
        CASE WHEN n<=5000 THEN clock_timestamp()-interval '1 second'
             ELSE clock_timestamp()+interval '24 hours' END FROM generate_series(1,9968) n`, [TENANT_ID]);
    const nearStart = await future(250);
    await admin.query(`INSERT INTO jobs(tenant_id,type,payload,run_at)
      SELECT $1::uuid,'process_instruction','{}'::jsonb,$2::timestamptz+n*interval '172800 microseconds'
        FROM generate_series(0,31) n`, [TENANT_ID, nearStart]);
    await heartbeat(admin, { id: "interactive-ready", workloadClass: "INTERACTIVE", at: await now() });
    const leader = await acquire("INTERACTIVE", "live-initial-owner");
    const generation = (await admin.query("SELECT min(generation)::text AS generation FROM compute_telemetry_shards WHERE workload_class='INTERACTIVE'")).rows[0]!.generation;

    await check("natural due density, unchanged source rows, independent live snapshots", async () => {
      const phaseStart = performance.now();
      const first = await publish("dense-current-window", "INTERACTIVE", leader);
      assert.equal(first.status, "healthy");
      for (let tick = 1; tick <= 120; tick++) {
        const wait = phaseStart + tick * 50 - performance.now();
        if (wait > 0) await delay(wait);
        await publish("dense-current-window", "INTERACTIVE", leader);
      }
      const healthy = publications.filter(value => value.case === "dense-current-window" && value.status === "healthy");
      assert.ok(healthy.length >= 115, "Dense current-time acceptance lost more than five publication opportunities");
      assert.ok(new Set(healthy.map(value => value.canonical?.eligibleQueued)).size >= 20, "The live run must observe timed eligibility changing without source updates");
      assert.equal(healthy.at(-1)?.canonical?.eligibleQueued, 5032);
      assert.equal((await admin.query("SELECT min(generation)::text AS generation FROM compute_telemetry_shards WHERE workload_class='INTERACTIVE'")).rows[0]!.generation, generation);
    });

    await check("readiness expiry crossed during a real publication write", async () => {
      const heavy = await acquire("HEAVY", "live-readiness-owner");
      const heartbeatAt = (await admin.query<{ at: string }>("SELECT (clock_timestamp()-interval '44.75 seconds')::text AS at")).rows[0]!.at;
      await heartbeat(admin, { id: "about-to-expire", workloadClass: "HEAVY", at: heartbeatAt });
      const before = await publish("readiness-before-expiry", "HEAVY", heavy);
      assert.equal(before.canonical?.freshRunningTasks, 1);
      const after = await publish("readiness-crossed-in-write", "HEAVY", heavy, { crossFirstBoundary: true });
      assert.equal(after.status, "healthy");
      assert.ok(after.expiredFencedWrites >= 1);
      assert.equal(after.canonical?.freshRunningTasks, 0);
      assert.equal(after.pressure, 0);
      const due = await future(150);
      await insertJob(admin, { workloadClass: "HEAVY", runAt: due });
      const eligible = await publish("eligibility-crossed-in-write", "HEAVY", heavy, { crossFirstBoundary: true });
      assert.equal(eligible.status, "healthy");
      assert.ok(eligible.expiredFencedWrites >= 1);
      assert.equal(eligible.canonical?.eligibleQueued, 1);
      assert.equal(eligible.pressure, 2);
    });

    await check("running job keeps its scale-in floor after job lease expiry", async () => {
      const background = await acquire("BACKGROUND", "live-running-owner");
      const id = await insertJob(admin, { workloadClass: "BACKGROUND", runAt: await now() });
      const expires = await future(100);
      await admin.query("SET finnor.workload_class='BACKGROUND'");
      await admin.query("UPDATE jobs SET status='running',lease_expires_at=$2 WHERE id=$1", [id, expires]);
      assert.equal((await publish("running-before-job-lease-expiry", "BACKGROUND", background)).pressure, 1);
      await waitUntil(expires);
      const expired = await publish("running-after-job-lease-expiry", "BACKGROUND", background);
      assert.equal(expired.canonical?.runningJobs, 1);
      assert.equal(expired.pressure, 1);
      await admin.query("UPDATE jobs SET status='completed' WHERE id=$1", [id]);
      assert.equal((await publish("running-final-disposition", "BACKGROUND", background)).pressure, 0);
    });

    await check("reconnect bursts and old draining positive evidence preserve floor", async () => {
      const realtime = await acquire("REALTIME", "live-realtime-owner");
      for (const connections of [1, 8, 64, 128, 32]) {
        await heartbeat(admin, { id: "current-realtime", workloadClass: "REALTIME", at: await now(), connections });
        const burst = await publish(`reconnect-${connections}`, "REALTIME", realtime);
        assert.equal(burst.status, "healthy");
        assert.equal(burst.canonical?.activeSseConnections, connections);
        assert.equal(burst.pressure, 1);
      }
      await heartbeat(admin, { id: "old-draining", workloadClass: "REALTIME", at: await now(),
        releaseSha: "b".repeat(40), draining: true, connections: 32 });
      await heartbeat(admin, { id: "current-realtime", workloadClass: "REALTIME", at: await now(), connections: 0 });
      const draining = await publish("old-draining-positive", "REALTIME", realtime);
      assert.equal(draining.status, "degraded");
      assert.equal(draining.canonical?.scalePressure, 0);
      assert.equal(draining.unqualifiedSseConnections, 32);
      assert.equal(draining.pressure, 1);
      await heartbeat(admin, { id: "old-draining", workloadClass: "REALTIME", at: await now(),
        releaseSha: "b".repeat(40), draining: true, connections: 0 });
      const closed = await publish("old-draining-observed-zero", "REALTIME", realtime);
      assert.equal(closed.status, "healthy");
      assert.equal(closed.pressure, 0);
    });

    await check("real collector backend interruption and fresh-connection recovery", async () => {
      const failed = await publish("backend-interruption", "INTERACTIVE", leader, { interruptFirstBackend: true });
      assert.equal(failed.status, "degraded");
      assert.equal(failed.pressure, 1);
      const recovered = await publish("backend-recovery", "INTERACTIVE", leader);
      assert.equal(recovered.status, "healthy");
      assert.equal(recovered.canonical?.eligibleQueued, 5032);
      assert.notEqual(recovered.backendPid, failed.backendPid, "Recovery must replace the terminated backend");
    });

    await check("a callback returning after connection loss cannot commit its result", async () => {
      const cuts = () => admin.query("SELECT shard,eligible_through::text,generation::text FROM compute_telemetry_shards WHERE workload_class='INTERACTIVE' ORDER BY shard");
      const before = (await cuts()).rows;
      let callbackReturned = false;
      await assert.rejects(withMaintainedComputeTelemetry(observedPool,
        { workloadClass: "INTERACTIVE", releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD },
        async (client, snapshot) => {
          canonical(snapshot, client);
          const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
          assert.equal((await admin.query("SELECT pg_terminate_backend($1,1000) AS terminated", [pid])).rows[0]!.terminated, true);
          await delay(5);
          callbackReturned = true;
          return snapshot;
        }), error => (error as { code?: string })?.code === "57P01");
      assert.equal(callbackReturned, true, "The owner must reject even a normally returning callback after disconnect");
      assert.deepEqual((await cuts()).rows, before);
      connectionFailureChecks.push({ path: "collector accepts callback result", sqlstate: "57P01", rollbackProven: true });
    });

    await check("reconciliation backend loss rolls back generation and recovers without listener leaks", async () => {
      const request = { workloadClass: "INTERACTIVE" as const, releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD };
      const cuts = () => admin.query("SELECT shard,eligible_through::text,generation::text FROM compute_telemetry_shards WHERE workload_class='INTERACTIVE' ORDER BY shard");
      const before = (await cuts()).rows;
      interruptRepair = true;
      await assert.rejects(reconcileComputeTelemetry(observedPool, request), error => (error as { code?: string })?.code === "57P01");
      assert.deepEqual((await cuts()).rows, before);
      await reconcileComputeTelemetry(observedPool, request);
      assert.equal(Number((await cuts()).rows[0]!.generation), Number(before[0]!.generation) + 1);
      assert.equal((await publish("reconcile-after-backend-recovery", "INTERACTIVE", leader)).status, "healthy");
      const reused = await pool.connect();
      try { assert.equal(reused.listenerCount("error"), 0); }
      finally { reused.release(); }
      connectionFailureChecks.push({ path: "reconcile after rebuild before verification", sqlstate: "57P01", rollbackProven: true });
    });

    await check("natural publisher lease expiry and fenced successor takeover", async () => {
      await waitUntil(leader.expiresAt);
      const expired = await publish("expired-local-publisher", "INTERACTIVE", leader);
      assert.equal(expired.status, "silent");
      assert.equal(await writeComputeTelemetryPublication(pool, leader.lease, {
        workloadClass: "INTERACTIVE", releaseSha: RELEASE_SHA, status: "degraded", snapshot: {},
      }), false);
      const successor = await acquire("INTERACTIVE", "live-successor-owner");
      assert.ok(successor.lease.fence > leader.lease.fence);
      assert.notEqual(successor.lease.token, leader.lease.token);
      const resumed = await publish("successor-current-cut", "INTERACTIVE", successor);
      assert.equal(resumed.status, "healthy");
      assert.equal(resumed.canonical?.eligibleQueued, 5032);
      assert.equal(await writeComputeTelemetryPublication(pool, leader.lease, {
        workloadClass: "INTERACTIVE", releaseSha: RELEASE_SHA, status: "healthy", snapshot: {}, validUntil: await future(5_000),
      }), false);
    });

    const healthy = publications.filter(value => value.status === "healthy");
    const steady = publications.filter(value => value.case === "dense-current-window");
    assert.ok(healthy.every(value => value.finalMonotonicSlackMs! > 0));
    for (const [name, file] of Object.entries(sourceFiles)) {
      assert.equal(sha256(await readFile(file, "utf8")), sourceSha256[name], `Production source changed during the live run: ${name}`);
    }
    return {
      schema: "finnor.compute-telemetry.live-boundaries.v1", generatedAt: new Date().toISOString(),
      passed: cases.length, cases, postgres: db.version, settings: db.settings, fixture,
      sourceSha256, poolImportAdapterSha256: sha256(poolAdapter),
      queue: { totalRowsAtDenseStart: 10_000, initiallyEligible: 5_000, nearTermDueRows: 32,
        nearTermSpacingMicroseconds: 172_800, equivalentDelayedPopulation: 500_000,
        equivalentWindowHours: 24, denseWindowClass: "INTERACTIVE", publicationIntervalMs: 50,
        explanation: "A 10,000-row focused queue with the global due density of the million-row mixed workload concentrated in one class; this is not a million-row live or CPU benchmark." },
      summary: { publications: publications.length, comparedSnapshots,
        healthy: healthy.length, degraded: publications.filter(value => value.status === "degraded").length,
        silent: publications.filter(value => value.status === "silent").length,
        expiredFencedWrites: publications.reduce((sum, value) => sum + value.expiredFencedWrites, 0),
        postCommitDiscards: publications.reduce((sum, value) => sum + value.postCommitDiscards, 0),
        maximumTransactionAttempts: Math.max(...publications.map(value => value.transactionAttempts)),
        minimumHealthyMonotonicSlackMs: Math.min(...healthy.map(value => value.finalMonotonicSlackMs!)),
        denseP50Ms: percentile(steady.map(value => value.elapsedMs), 0.5),
        denseP99Ms: percentile(steady.map(value => value.elapsedMs), 0.99),
        maximumPublicationMs: Math.max(...publications.map(value => value.elapsedMs)),
        healthyAfterDeadline: healthy.filter(value => !value.databaseProofLive || value.finalMonotonicSlackMs! <= 0).length,
        canonicalMismatches: 0, degradedPressureFloor: 1 },
      poolErrors, connectionFailureChecks, publications,
      limitations: [
        "An emission-equivalent synchronous receipt is recorded; this runner does not publish CloudWatch metrics or certify network propagation.",
        "Every collector read includes the independent canonical oracle in the same SQL statement; reported latency includes that work and a final database clock/lease verification query.",
        "The 50ms live stress schedule exposes natural boundaries; the separate paired CPU ledger retains the production 60-second publication schedule.",
        "Realtime burst/drain events are current heartbeat-owner writes. Actual HTTP response-close behavior is covered by the separate SSE drain tests.",
        "Database interruption terminates a real collector backend mid-publication; this does not simulate losing the entire managed database node.",
        "Only compute-control's getPool import is adapted to the disposable pg.Pool; lease and fenced-publication functions execute unchanged source bytes.",
        "The focused source-owner schema excludes unrelated business handlers; full-schema runtime-role tests are recorded separately.",
      ],
    };
  } finally {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for(poolKey)];
    await pool.end();
  }
});
hook.deregister();
const outputDirectory = new URL("../../verification/compute-telemetry/", import.meta.url);
await mkdir(outputDirectory, { recursive: true });
await writeFile(new URL("live-boundaries.json", outputDirectory), JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify({ phase: "live-boundary-result", passed: receipt.passed, ...receipt.summary }, null, 2));
