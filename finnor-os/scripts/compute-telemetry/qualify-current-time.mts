import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename } from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  CANONICAL_COMPUTE_TELEMETRY_SQL, MAINTAINED_COMPUTE_TELEMETRY_SQL,
  ComputeTelemetryProofExpiredError, assertComputeTelemetrySafeToPublish,
  computeTelemetryQueryParameters, deriveComputeScalePressure, withMaintainedComputeTelemetry,
  type ComputeTelemetrySnapshot,
} from "../../packages/db/compute-telemetry.ts";
import type { ComputeControlLease } from "../../packages/db/compute-control.ts";
import { classNames, createOwnerFixture, heartbeat, MIGRATION_HEAD, RELEASE_SHA,
  sha256, TENANT_ID, type ClassName } from "./fixture.mts";
import { cpuCounterDelta, cpuNanoseconds, measuredDatabase, percentile, postgresCpuCounters,
  withLocalPostgres, type DisposablePostgres } from "./local-postgres.mts";

// Adapt only the pool import. The production lease and fenced-write helpers
// execute unchanged source; importing the whole product DB barrel directly
// through tsx encounters an unrelated specialist-origin-context ESM export.
const poolKey = "finnor.compute-telemetry.current-time-disposable-pool";
const poolAdapter = `export function getPool(){const pool=globalThis[Symbol.for(${JSON.stringify(poolKey)})];if(!pool)throw new Error('Current-time fixture pool is not installed');return pool;}`;
const importHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith("/packages/db/compute-control.ts")
        && (specifier === "./index" || specifier === "./index.ts")) {
      return { url: "data:text/javascript," + encodeURIComponent(poolAdapter), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { acquireComputeControlLease, renewComputeControlLease, releaseComputeControlLease,
  writeComputeTelemetryPublication } = await import("../../packages/db/compute-control.ts");
importHook.deregister();

interface QualificationOptions {
  db: DisposablePostgres; oracleDb: DisposablePostgres;
  database: string; oracleDatabase: string; population: number; outputPrefix: string;
}
interface LeaseEnvelope { lease: ComputeControlLease; deadline: number; renewalAt: number }
interface Attempt {
  ordinal: number; kind: "collector" | "repair"; outcome?: "commit" | "rollback";
  cpuMs?: number; wallMs?: number; snapshot?: ComputeTelemetrySnapshot;
  canonical?: Record<string, number>; canonicalExact?: boolean;
}
interface Publication {
  case: string; workloadClass: ClassName; phase: "dense" | "boundary" | "floor";
  status: "healthy" | "degraded" | "silent"; startedAt: string; scheduledOffsetMs?: number;
  elapsedMs: number; candidateCpuMs: number; transactionAttempts: number; freshCutAttempts: number;
  expiredFencedWrites: number; postCommitDiscards: number; successfulFencedWrites: number;
  extraAttemptCpuMs: number; extraFinalCheckCpuMs: number; finalCheckCpuMs: number;
  finalMonotonicSlackMs?: number; databaseProofLive?: boolean; databaseLeaseLive?: boolean;
  emittedSourceCut?: string; emittedValidUntil?: string; snapshot?: ComputeTelemetrySnapshot;
  pressure?: number; error?: string; attempts: Attempt[];
}
interface PhaseCost { name: string; category: "setup" | "source" | "control" | "publication";
  cpuMs: number; wallMs: number }
interface FaultPublication {
  case: string; status: "healthy" | "degraded" | "silent"; elapsedMs: number;
  pressure?: number; backendPid?: number; error?: string; errorCode?: string;
  finalMonotonicSlackMs?: number; databaseProofLive?: boolean; databaseLeaseLive?: boolean;
  postCommitDiscards: number; snapshots: Attempt[]; snapshot?: ComputeTelemetrySnapshot;
}

async function durableJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + ".tmp", handle = await open(temporary, "w");
  try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, path);
}

/** Runs only AFTER the paired revision and native-tail receipts are durable.
 * Source mutations are mirrored before publication, then held quiescent until
 * every asynchronous canonical read at that phase's exact source cuts finishes.
 * The oracle has its own postmaster, buffers, files, and CPU counters; it cannot
 * turn a past deadline into an accepted current publication or enter DB cost. */
export async function qualifyMaintainedDatabase(options: QualificationOptions) {
  const { db, oracleDb, database, oracleDatabase, population, outputPrefix } = options;
  assert.notEqual(db.postmasterPid, oracleDb.postmasterPid, "The oracle must be a separate physical PostgreSQL cluster");
  const sourceFiles = {
    collector: new URL("../../packages/db/compute-telemetry.ts", import.meta.url),
    publicationAndLease: new URL("../../packages/db/compute-control.ts", import.meta.url),
    aggregateMigration: new URL("../../packages/db/migrations/0207_compute_telemetry_aggregate.sql", import.meta.url),
    qualificationHarness: new URL(import.meta.url),
  };
  const sourceSha256 = Object.fromEntries(await Promise.all(Object.entries(sourceFiles)
    .map(async ([name, path]) => [name, sha256(await readFile(path, "utf8"))])));
  const connectionString = new URL(db.connectionString); connectionString.pathname = "/" + database;
  const oracleConnectionString = new URL(oracleDb.connectionString); oracleConnectionString.pathname = "/" + oracleDatabase;
  const pool = new pg.Pool({ connectionString: connectionString.toString(), max: 4, idleTimeoutMillis: 0,
    application_name: "telemetry-current-time-subject", options: "-c search_path=finnor_os,public -c statement_timeout=10000" });
  const oraclePool = new pg.Pool({ connectionString: oracleConnectionString.toString(), max: 4, idleTimeoutMillis: 0,
    application_name: "telemetry-current-time-independent-oracle", options: "-c search_path=finnor_os,public -c statement_timeout=15000" });
  const poolErrors: string[] = [];
  pool.on("error", error => poolErrors.push("subject: " + error.message));
  oraclePool.on("error", error => poolErrors.push("oracle: " + error.message));
  const globals = globalThis as Record<symbol, unknown>;
  assert.equal(globals[Symbol.for(poolKey)], undefined, "Concurrent qualification hooks are unsupported");
  globals[Symbol.for(poolKey)] = pool;
  const admin = await db.client(database), oracleAdmin = await oracleDb.client(oracleDatabase);
  const costs: PhaseCost[] = [], publications: Publication[] = [], leases = new Map<ClassName, LeaseEnvelope>();
  const pendingOracles: Promise<void>[] = [], oracleFailures: string[] = [];
  const sourceChanges: Record<string, unknown>[] = [];
  let activePublication: Publication | undefined, comparedSnapshots = 0, failure: string | undefined;
  let initialPhysicalRows = 0, oracleInitialPhysicalRows = 0, mirroredStatusRows = 0;
  let mirroredStatusSha256 = "", denseWallMs = 0, lastHeartbeatAt = 0;
  const observedClients = new WeakMap<pg.PoolClient, pg.PoolClient>();
  const currentAttempts = new WeakMap<pg.PoolClient, Attempt>();
  const before = await postgresCpuCounters(db.postmasterPid), oracleBefore = await postgresCpuCounters(oracleDb.postmasterPid);

  async function phase<T>(name: string, category: PhaseCost["category"], run: () => Promise<T>): Promise<T> {
    const measured = await measuredDatabase(db, run);
    costs.push({ name, category, cpuMs: measured.cpuMs, wallMs: measured.wallMs });
    return measured.result;
  }
  const now = async () => (await admin.query<{ at: string }>("SELECT clock_timestamp()::text AS at")).rows[0]!.at;
  async function flushOracles() {
    await Promise.all(pendingOracles.splice(0));
    assert.deepEqual(oracleFailures, [], "Independent canonical snapshot mismatch");
  }
  function compareCanonical(snapshot: ComputeTelemetrySnapshot, attempt: Attempt) {
    const query = oraclePool.query(CANONICAL_COMPUTE_TELEMETRY_SQL, computeTelemetryQueryParameters({
      workloadClass: snapshot.workloadClass, releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD,
    }, snapshot.observedAt)).then(result => {
      const row = result.rows[0]!;
      const inputs = { workloadClass: snapshot.workloadClass, eligibleQueued: Number(row.queued),
        oldestEligibleAgeSeconds: Number(row.oldest_age ?? 0), runningJobs: Number(row.running),
        freshRunningTasks: Number(row.task_count), activeSseConnections: Number(row.active_connections) };
      const { workloadClass: _class, ...scalar } = inputs;
      attempt.canonical = { ...scalar, ...deriveComputeScalePressure(inputs) };
      for (const [key, expected] of Object.entries(attempt.canonical)) {
        assert.equal(snapshot[key as keyof ComputeTelemetrySnapshot], expected,
          `Independent oracle mismatch at ${snapshot.observedAt}: ${key}`);
      }
      attempt.canonicalExact = true; comparedSnapshots++;
    }).catch(error => { oracleFailures.push(error instanceof Error ? error.message : String(error)); });
    // Attach a rejection handler immediately; no unhandled asynchronous errors.
    pendingOracles.push(query);
  }
  const observedPool = { connect: async () => {
    const client = await pool.connect();
    if (!observedClients.has(client)) {
      const query = client.query.bind(client);
      let transactionBefore: Map<number, bigint> | undefined, transactionStarted = 0;
      let observed: pg.PoolClient;
      const observedQuery = async (input: unknown, values?: unknown[]) => {
        const config = typeof input === "string" ? { text: input, values } : input as pg.QueryConfig;
        if (/^BEGIN\b/.test(config.text)) {
          assert.ok(activePublication, "A measured collection transaction needs an opportunity owner");
          const attempt: Attempt = { ordinal: activePublication.attempts.length + 1,
            kind: config.text.includes("READ COMMITTED") ? "collector" : "repair" };
          activePublication.attempts.push(attempt); currentAttempts.set(observed, attempt);
          transactionBefore = await postgresCpuCounters(db.postmasterPid); transactionStarted = performance.now();
        }
        const result = await query(input as pg.QueryConfig, values as never);
        if (/^(COMMIT|ROLLBACK)\b/.test(config.text) && transactionBefore) {
          const delta = cpuCounterDelta(transactionBefore, await postgresCpuCounters(db.postmasterPid));
          assert.deepEqual(delta.exitedProcessIds, [], "A measured attempt lost a PostgreSQL CPU counter");
          const attempt = currentAttempts.get(observed)!;
          attempt.outcome = config.text.startsWith("COMMIT") ? "commit" : "rollback";
          attempt.cpuMs = delta.cpuMs; attempt.wallMs = performance.now() - transactionStarted;
          transactionBefore = undefined;
        }
        return result;
      };
      observed = new Proxy(client, { get(target, property) {
        if (property === "query") return observedQuery;
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      observedClients.set(client, observed);
    }
    return observedClients.get(client)!;
  } };

  async function mirror(label: string, run: (client: pg.Client) => Promise<unknown>) {
    await flushOracles();
    await phase(label, "source", () => Promise.all([run(admin), run(oracleAdmin)]));
  }
  async function refreshHeartbeats(force = false) {
    if (!force && performance.now() - lastHeartbeatAt < 30_000) return;
    const at = await now();
    await mirror("selected-30-second-heartbeat-cadence", async client => {
      for (const workloadClass of classNames) await heartbeat(client,
        { id: `paired:${workloadClass}`, workloadClass, at, connections: 0 });
    });
    sourceChanges.push({ kind: "regular-heartbeat", at, intervalSeconds: 30 });
    lastHeartbeatAt = performance.now();
  }
  async function acquire(workloadClass: ClassName) {
    const started = performance.now();
    const lease = await acquireComputeControlLease(`telemetry:${workloadClass}`, `current-time:${population}`, 90);
    assert.ok(lease, "The real current-time publisher lease was not acquired");
    const envelope = { lease, deadline: started + 90_000, renewalAt: started + 30_000 };
    leases.set(workloadClass, envelope); return envelope;
  }
  async function publish(caseName: string, workloadClass: ClassName, publicationPhase: Publication["phase"],
    settings: { crossFirstBoundary?: boolean; scheduledOffsetMs?: number } = {}) {
    const entry: Publication = { case: caseName, workloadClass, phase: publicationPhase, status: "silent",
      startedAt: new Date().toISOString(), scheduledOffsetMs: settings.scheduledOffsetMs,
      elapsedMs: 0, candidateCpuMs: 0, transactionAttempts: 0, freshCutAttempts: 0,
      expiredFencedWrites: 0, postCommitDiscards: 0, successfulFencedWrites: 0,
      extraAttemptCpuMs: 0, extraFinalCheckCpuMs: 0, finalCheckCpuMs: 0, attempts: [] };
    activePublication = entry;
    const measured = await measuredDatabase(db, async () => {
      const started = performance.now();
      const owner = leases.get(workloadClass)!;
      let inject = settings.crossFirstBoundary === true;
      try {
        if (performance.now() >= owner.deadline) throw new Error("Local publisher lease expired");
        if (performance.now() >= owner.renewalAt) {
          const renewalStarted = performance.now();
          assert.equal(await renewComputeControlLease(owner.lease, 90), true, "Publisher renewal lost its fence");
          owner.deadline = renewalStarted + 90_000; owner.renewalAt = renewalStarted + 30_000;
        }
        for (let fresh = 0; fresh < 3; fresh++) {
          entry.freshCutAttempts++; const attemptStarted = performance.now();
          const snapshot = await withMaintainedComputeTelemetry(observedPool,
            { workloadClass, releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD },
            async (client, collected) => {
              const attempt = currentAttempts.get(client)!;
              attempt.snapshot = collected; compareCanonical(collected, attempt);
              assertComputeTelemetrySafeToPublish(collected);
              if (inject) {
                inject = false;
                assert.ok(collected.proof.validForMs < 1_500, "The injected wait must cross an actual near source boundary");
                await client.query("SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp()))+0.003)",
                  [collected.proof.validUntil]);
              }
              if (!await writeComputeTelemetryPublication(client, owner.lease, { workloadClass,
                releaseSha: RELEASE_SHA, status: "healthy", snapshot: collected, validUntil: collected.proof.validUntil })) {
                entry.expiredFencedWrites++; throw new ComputeTelemetryProofExpiredError();
              }
              entry.successfulFencedWrites++; return collected;
            });
          const checked = await measuredDatabase(db, () => admin.query<{ proof_live: boolean; lease_live: boolean }>(`
            WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS at)
            SELECT $1::timestamptz>checked.at AS proof_live,
              EXISTS(SELECT 1 FROM compute_control_leases WHERE lease_name=$2 AND owner_id=$3
                AND lease_token=$4 AND fence=$5 AND expires_at>checked.at) AS lease_live FROM checked`,
          [snapshot.proof.validUntil, owner.lease.leaseName, owner.lease.ownerId, owner.lease.token, owner.lease.fence]));
          entry.finalCheckCpuMs += checked.cpuMs;
          if (fresh > 0) entry.extraFinalCheckCpuMs += checked.cpuMs;
          const check = checked.result.rows[0]!;
          if (!check.lease_live || performance.now() >= owner.deadline) throw new Error("Publisher authority expired before emission");
          const slack = attemptStarted + snapshot.proof.validForMs - performance.now();
          if (!check.proof_live || slack <= 0) { entry.postCommitDiscards++; continue; }
          // Synchronous emission-equivalent event, at the worker's final monotonic
          // acceptance point. No canonical scan is awaited on this critical path.
          entry.status = "healthy"; entry.pressure = snapshot.scalePressure; entry.snapshot = snapshot;
          entry.finalMonotonicSlackMs = slack; entry.databaseProofLive = check.proof_live; entry.databaseLeaseLive = check.lease_live;
          entry.emittedSourceCut = snapshot.observedAt; entry.emittedValidUntil = snapshot.proof.validUntil;
          break;
        }
        if (entry.status !== "healthy") throw new ComputeTelemetryProofExpiredError();
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        if (performance.now() < owner.deadline) {
          const persisted = await writeComputeTelemetryPublication(pool, owner.lease,
            { workloadClass, releaseSha: RELEASE_SHA, status: "degraded", snapshot: {}, error: entry.error }).catch(() => null);
          if (persisted !== false && performance.now() < owner.deadline) { entry.status = "degraded"; entry.pressure = 1; }
        }
      }
      entry.elapsedMs = performance.now() - started;
    });
    activePublication = undefined;
    entry.candidateCpuMs = measured.cpuMs; entry.transactionAttempts = entry.attempts.length;
    entry.extraAttemptCpuMs = entry.attempts.slice(1).reduce((sum, attempt) => sum + (attempt.cpuMs ?? 0), 0);
    assert.ok(entry.transactionAttempts <= 10, "Production collection/reconciliation retry bounds were exceeded");
    if (entry.status === "healthy") {
      assert.ok(entry.finalMonotonicSlackMs! > 0 && entry.databaseProofLive && entry.databaseLeaseLive);
      if (entry.snapshot!.runningJobs > 0 || entry.snapshot!.activeSseConnections > 0) assert.ok(entry.pressure! >= 1);
    }
    if (entry.status === "degraded") assert.equal(entry.pressure, 1);
    costs.push({ name: caseName, category: "publication", cpuMs: measured.cpuMs, wallMs: measured.wallMs });
    publications.push(entry); return entry;
  }

  /** The fault phase starts only after the dense/floor CPU interval has closed.
   * A terminated backend cannot supply a final /proc counter. Preserve its last
   * observed CPU and give the unobserved tail a wall-time upper bound for that
   * verified single-threaded process; never call a partial counter sum exact. */
  async function qualifyPostMeasurementFaults() {
    const observations: FaultPublication[] = [];
    const comparisonsBefore = comparedSnapshots;
    const wholeFaultStarted = performance.now();
    const wholeFaultBefore = await postgresCpuCounters(db.postmasterPid);
    const oracleFaultBefore = await postgresCpuCounters(oracleDb.postmasterPid);
    const killed: { pid?: number; lastCpuNs?: bigint; lastReadStartedAt?: number; threads?: number } = {};
    let successor: LeaseEnvelope | undefined;
    const request = { workloadClass: "INTERACTIVE" as const, releaseSha: RELEASE_SHA, migrationHead: MIGRATION_HEAD };
    async function faultAcquire(ownerId: string, ttlSeconds: number): Promise<LeaseEnvelope> {
      const started = performance.now();
      const lease = await acquireComputeControlLease("telemetry:INTERACTIVE", ownerId, ttlSeconds);
      assert.ok(lease, "Fault-phase publisher lease acquisition failed");
      return { lease, deadline: started + ttlSeconds * 1_000, renewalAt: Number.POSITIVE_INFINITY };
    }
    async function faultPublish(caseName: string, owner: LeaseEnvelope, interrupt = false) {
      const started = performance.now();
      const entry: FaultPublication = { case: caseName, status: "silent", elapsedMs: 0, postCommitDiscards: 0, snapshots: [] };
      let inject = interrupt;
      try {
        if (performance.now() >= owner.deadline) throw new Error("Local publisher lease expired before collection");
        for (let fresh = 0; fresh < 3; fresh++) {
          const attemptStarted = performance.now();
          const snapshot = await withMaintainedComputeTelemetry(pool, request, async (client, collected) => {
            const attempt: Attempt = { ordinal: entry.snapshots.length + 1, kind: "collector", snapshot: collected };
            entry.snapshots.push(attempt); compareCanonical(collected, attempt);
            assertComputeTelemetrySafeToPublish(collected);
            entry.backendPid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
            if (inject) {
              inject = false; killed.pid = entry.backendPid;
              killed.threads = (await readdir(`/proc/${killed.pid}/task`)).length;
              assert.equal(killed.threads, 1, "A one-CPU termination bound requires one backend thread");
              killed.lastReadStartedAt = performance.now(); killed.lastCpuNs = await cpuNanoseconds(killed.pid);
              assert.equal((await admin.query("SELECT pg_terminate_backend($1,1000) AS terminated", [killed.pid])).rows[0]!.terminated, true);
            }
            if (!await writeComputeTelemetryPublication(client, owner.lease, { ...request,
              status: "healthy", snapshot: collected, validUntil: collected.proof.validUntil })) {
              throw new ComputeTelemetryProofExpiredError();
            }
            return collected;
          });
          entry.snapshots.at(-1)!.outcome = "commit";
          const check = (await admin.query<{ proof_live: boolean; lease_live: boolean }>(`
            WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS at)
            SELECT $1::timestamptz>checked.at AS proof_live,
              EXISTS(SELECT 1 FROM compute_control_leases WHERE lease_name=$2 AND owner_id=$3
                AND lease_token=$4 AND fence=$5 AND expires_at>checked.at) AS lease_live FROM checked`,
          [snapshot.proof.validUntil, owner.lease.leaseName, owner.lease.ownerId, owner.lease.token, owner.lease.fence])).rows[0]!;
          if (!check.lease_live || performance.now() >= owner.deadline) throw new Error("Publisher lease expired before emission");
          const slack = attemptStarted + snapshot.proof.validForMs - performance.now();
          if (!check.proof_live || slack <= 0) { entry.postCommitDiscards++; continue; }
          entry.status = "healthy"; entry.pressure = snapshot.scalePressure; entry.snapshot = snapshot;
          entry.finalMonotonicSlackMs = slack; entry.databaseProofLive = check.proof_live; entry.databaseLeaseLive = check.lease_live;
          break;
        }
        if (entry.status !== "healthy") throw new ComputeTelemetryProofExpiredError();
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        entry.errorCode = (error as { code?: string })?.code;
        if (performance.now() < owner.deadline) {
          const persisted = await writeComputeTelemetryPublication(pool, owner.lease,
            { ...request, status: "degraded", snapshot: {}, error: entry.error }).catch(() => null);
          if (persisted !== false && performance.now() < owner.deadline) { entry.status = "degraded"; entry.pressure = 1; }
        }
      }
      entry.elapsedMs = performance.now() - started;
      if (entry.status === "healthy") assert.ok(entry.finalMonotonicSlackMs! > 0 && entry.databaseProofLive && entry.databaseLeaseLive);
      if (entry.status === "degraded") assert.equal(entry.pressure, 1);
      observations.push(entry); return entry;
    }

    const leasePhase = await measuredDatabase(db, async () => {
      const original = await faultAcquire(`current-time-expiring:${population}`, 15);
      const first = await faultPublish("current-owner-before-natural-lease-expiry", original);
      assert.equal(first.status, "healthy");
      await flushOracles();
      const row = (await admin.query<{ expires_at: string; remaining_ms: string }>(`SELECT expires_at::text,
        greatest(0,extract(epoch FROM expires_at-clock_timestamp())*1000)::text AS remaining_ms
        FROM compute_control_leases WHERE lease_name=$1 AND lease_token=$2`, [original.lease.leaseName, original.lease.token])).rows[0]!;
      const wait = Math.max(Number(row.remaining_ms), original.deadline - performance.now());
      if (wait > 0) await delay(wait + 5);
      const expired = await faultPublish("naturally-expired-publisher-silent", original);
      assert.equal(expired.status, "silent"); assert.equal(expired.snapshots.length, 0);
      const expiredWrite = await writeComputeTelemetryPublication(pool, original.lease,
        { ...request, status: "degraded", snapshot: {}, error: "Expired publisher must be fenced" });
      assert.equal(expiredWrite, false);
      successor = await faultAcquire(`current-time-successor:${population}`, 90);
      assert.ok(successor.lease.fence > original.lease.fence);
      assert.notEqual(successor.lease.token, original.lease.token);
      const takeover = await faultPublish("successor-current-cut-after-takeover", successor);
      assert.equal(takeover.status, "healthy");
      const staleWrite = await writeComputeTelemetryPublication(pool, original.lease, { ...request,
        status: "healthy", snapshot: takeover.snapshot!, validUntil: takeover.snapshot!.proof.validUntil });
      assert.equal(staleWrite, false, "The old fence must reject even the successor's still-current source proof");
      await flushOracles();
      return { originalFence: original.lease.fence, successorFence: successor.lease.fence,
        originalExpiresAt: row.expires_at, expiredDegradedWriteRejected: !expiredWrite, staleHealthyWriteRejected: !staleWrite };
    });

    const interruptionStarted = performance.now();
    const interruptionBefore = await postgresCpuCounters(db.postmasterPid);
    const failed = await faultPublish("actual-backend-interruption", successor!, true);
    assert.equal(failed.status, "degraded"); assert.equal(failed.pressure, 1); assert.equal(failed.errorCode, "57P01");
    const recovered = await faultPublish("fresh-backend-current-cut-recovery", successor!);
    assert.equal(recovered.status, "healthy"); assert.notEqual(recovered.backendPid, failed.backendPid);
    await flushOracles();
    await releaseComputeControlLease(successor!.lease);
    const interruptionAfter = await postgresCpuCounters(db.postmasterPid);
    const interruptionFinished = performance.now();
    const known = cpuCounterDelta(interruptionBefore, interruptionAfter);
    assert.ok(killed.pid && killed.lastCpuNs !== undefined && killed.lastReadStartedAt !== undefined);
    assert.deepEqual(known.exitedProcessIds.filter(pid => pid !== killed.pid), [], "An unrelated process exited the fault CPU interval");
    assert.equal(interruptionAfter.has(killed.pid), false, "The interrupted backend must actually terminate");
    const retiredObservedCpuMs = Number(killed.lastCpuNs - (interruptionBefore.get(killed.pid) ?? 0n)) / 1e6;
    assert.ok(retiredObservedCpuMs >= 0);
    const unobservedRetirementCpuUpperBoundMs = interruptionFinished - killed.lastReadStartedAt;
    const interruptionCpuLowerBoundMs = known.cpuMs + retiredObservedCpuMs;
    const interruptionCpuUpperBoundMs = interruptionCpuLowerBoundMs + unobservedRetirementCpuUpperBoundMs;
    const wholeKnown = cpuCounterDelta(wholeFaultBefore, interruptionAfter);
    assert.deepEqual(wholeKnown.exitedProcessIds.filter(pid => pid !== killed.pid), []);
    const wholeRetiredObservedCpuMs = Number(killed.lastCpuNs - (wholeFaultBefore.get(killed.pid) ?? 0n)) / 1e6;
    const wholeCpuLowerBoundMs = wholeKnown.cpuMs + wholeRetiredObservedCpuMs;
    const wholeCpuUpperBoundMs = wholeCpuLowerBoundMs + unobservedRetirementCpuUpperBoundMs;
    const betweenPhaseAndBackgroundCpuMs = wholeCpuLowerBoundMs - leasePhase.cpuMs - interruptionCpuLowerBoundMs;
    assert.ok(betweenPhaseAndBackgroundCpuMs >= -0.001, "Fault phase CPU exceeds its continuous enclosing lower bound");
    const oracleFaultAfter = await postgresCpuCounters(oracleDb.postmasterPid);
    const oracleFaultCpu = cpuCounterDelta(oracleFaultBefore, oracleFaultAfter);
    assert.deepEqual(oracleFaultCpu.exitedProcessIds, []);
    const healthy = observations.filter(entry => entry.status === "healthy");
    const result = { schema: "finnor.compute-telemetry.current-time-faults.v1", passed: true,
      population, physicalRowsRetained: initialPhysicalRows + 34,
      sourceState: "authoritative; unchanged canonical job and heartbeat rows throughout this fault phase",
      opportunities: observations.length, healthy: healthy.length,
      degraded: observations.filter(entry => entry.status === "degraded").length,
      silent: observations.filter(entry => entry.status === "silent").length,
      canonicalComparisons: comparedSnapshots - comparisonsBefore, canonicalMismatches: oracleFailures.length,
      healthyAfterDeadline: healthy.filter(entry => !entry.databaseProofLive || entry.finalMonotonicSlackMs! <= 0).length,
      minimumHealthyMonotonicSlackMs: Math.min(...healthy.map(entry => entry.finalMonotonicSlackMs!)),
      leaseAndTakeover: { ...leasePhase.result, candidateCpuMs: leasePhase.cpuMs, wallMs: leasePhase.wallMs },
      databaseInterruption: { terminatedBackendPid: killed.pid, recoveryBackendPid: recovered.backendPid,
        sqlstate: failed.errorCode, degradedPressure: failed.pressure,
        candidateCpuLowerBoundMs: interruptionCpuLowerBoundMs, candidateCpuUpperBoundMs: interruptionCpuUpperBoundMs,
        survivingProcessCpuMs: known.cpuMs, retiredObservedCpuMs, unobservedRetirementCpuUpperBoundMs,
        terminatedBackendThreads: killed.threads, wallMs: interruptionFinished - interruptionStarted,
        accounting: "The retired backend's CPU is observed immediately before termination. Its unreadable final tail is bounded by the remaining wall interval for one verified thread. Both bounds are disclosed; this is not an exact full CPU sample." },
      candidateAdditionalCpuLowerBoundMs: wholeCpuLowerBoundMs,
      candidateAdditionalCpuUpperBoundMs: wholeCpuUpperBoundMs,
      betweenPhaseAndBackgroundCpuMs, wholeFaultWallMs: interruptionFinished - wholeFaultStarted,
      oracleExcludedCpuMs: oracleFaultCpu.cpuMs, observations,
      limitations: ["The original continuous dense/floor ledger ends before these faults; these additive costs are separately bookended.",
        "Interruption terminates a real publication backend; it does not simulate loss of the entire managed database node.",
        "No canonical snapshot is fabricated for expired-owner silence or unavailable evidence; only actual collected cuts are compared."] };
    await durableJson(`${outputPrefix}-${population}-current-time-faults.json`, result);
    return result;
  }

  try {
    await phase("mirror-native-tail-status-and-measure-physical-population", "setup", async () => {
      initialPhysicalRows = Number((await admin.query("SELECT count(*)::text AS count FROM jobs")).rows[0]!.count);
      oracleInitialPhysicalRows = Number((await oracleAdmin.query("SELECT count(*)::text AS count FROM jobs")).rows[0]!.count);
      assert.equal(initialPhysicalRows, oracleInitialPhysicalRows);
      assert.ok(initialPhysicalRows >= population);
      const rows = (await admin.query("SELECT id,status,run_at::text FROM jobs WHERE status<>'queued' ORDER BY id")).rows;
      mirroredStatusSha256 = sha256(JSON.stringify(rows));
      const mirrored = await oracleAdmin.query(`UPDATE jobs j SET status=s.status,run_at=s.run_at
        FROM jsonb_to_recordset($1::jsonb) AS s(id uuid,status text,run_at timestamptz)
        WHERE j.id=s.id AND (j.status IS DISTINCT FROM s.status OR j.run_at IS DISTINCT FROM s.run_at)`, [JSON.stringify(rows)]);
      mirroredStatusRows = mirrored.rowCount ?? 0;
      sourceChanges.push({ kind: "mirror-native-tail-status", rows: mirroredStatusRows, sourceRows: rows.length, sha256: mirroredStatusSha256 });
    });
    await phase("replace-cost-only-publisher-with-actual-current-leases", "control", async () => {
      const existing = (await admin.query("SELECT lease_name,owner_id,lease_token,fence FROM compute_control_leases WHERE lease_name LIKE 'telemetry:%'")).rows;
      for (const row of existing) await releaseComputeControlLease({ leaseName: row.lease_name,
        ownerId: row.owner_id, token: row.lease_token, fence: Number(row.fence) });
      for (const workloadClass of classNames) await acquire(workloadClass);
    });
    await refreshHeartbeats(true);
    const nearStart = (await admin.query("SELECT (clock_timestamp()+interval '250 milliseconds')::text AS at")).rows[0]!.at;
    const nearRows = (await admin.query(`SELECT gen_random_uuid()::text AS id,
      ($1::timestamptz+n*interval '172800 microseconds')::text AS run_at FROM generate_series(0,31) n`, [nearStart])).rows;
    await mirror("add-32-natural-due-boundaries", client => client.query(`INSERT INTO jobs(id,tenant_id,type,payload,run_at)
      SELECT x.id,$2::uuid,'process_instruction','{"currentTimeSupplement":true}'::jsonb,x.run_at
      FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,run_at timestamptz)`, [JSON.stringify(nearRows), TENANT_ID]));
    sourceChanges.push({ kind: "near-term-due-jobs", rows: nearRows, spacingMicroseconds: 172_800 });
    const denseStarted = performance.now();
    for (let tick = 0; tick <= 120; tick++) {
      const wait = denseStarted + tick * 50 - performance.now(); if (wait > 0) await delay(wait);
      await publish("natural-million-density-current-time", "INTERACTIVE", "dense", { scheduledOffsetMs: tick * 50 });
    }
    denseWallMs = performance.now() - denseStarted;
    await flushOracles();
    const dense = publications.filter(entry => entry.phase === "dense"), healthy = dense.filter(entry => entry.status === "healthy");
    assert.equal(dense.length, 121);
    assert.ok(healthy.length >= 115, "Dense-boundary qualification lost more than five healthy opportunities");
    assert.ok(new Set(healthy.map(entry => entry.snapshot!.eligibleQueued)).size >= 20,
      "The current-time run must observe natural eligibility transitions without job updates");
    assert.ok(healthy.at(-1)!.snapshot!.eligibleQueued >= healthy[0]!.snapshot!.eligibleQueued + 20);

    await refreshHeartbeats();
    const microsecondAt = (await admin.query("SELECT (clock_timestamp()+interval '1 microsecond')::text AS at")).rows[0]!.at;
    const microsecondId = randomUUID();
    await mirror("add-exact-one-microsecond-due-job", client => client.query(`INSERT INTO jobs(id,tenant_id,type,payload,run_at)
      VALUES($1,$2,'process_instruction','{"currentTimeSupplement":true}',$3)`, [microsecondId, TENANT_ID, microsecondAt]));
    const microsecond = await publish("one-microsecond-due-boundary", "INTERACTIVE", "boundary");
    assert.equal(microsecond.status, "healthy");
    assert.equal(microsecond.snapshot!.eligibleQueued, healthy.at(-1)!.snapshot!.eligibleQueued + 1);
    sourceChanges.push({ kind: "microsecond-due-job", id: microsecondId, runAt: microsecondAt });

    const expiringAt = (await admin.query("SELECT (clock_timestamp()-interval '44 seconds')::text AS at")).rows[0]!.at;
    await mirror("current-readiness-one-second-before-expiry", client => heartbeat(client,
      { id: "paired:HEAVY", workloadClass: "HEAVY", at: expiringAt, connections: 0 }));
    const crossed = await publish("actual-readiness-boundary-crossed-in-write", "HEAVY", "boundary", { crossFirstBoundary: true });
    assert.equal(crossed.status, "healthy"); assert.ok(crossed.expiredFencedWrites >= 1);
    assert.equal(crossed.snapshot!.freshRunningTasks, 0);

    // The physical million-row population stays present. The already supported
    // preparing cutover pauses eligibility only for this labeled floor phase,
    // so historical backlog cannot conceal whether the running/SSE floor is 1.
    await mirror("floor-phase-existing-preparing-cutover", client => client.query(
      "UPDATE compute_plane_cutover SET state='preparing',activated_at=NULL,activated_release_sha=NULL WHERE singleton"));
    await refreshHeartbeats(true);
    const runningId = randomUUID(), runningAt = await now();
    const leaseExpiry = (await admin.query("SELECT (clock_timestamp()+interval '150 milliseconds')::text AS at")).rows[0]!.at;
    await mirror("running-floor-job-and-near-lease-expiry", async client => {
      await client.query("INSERT INTO jobs(id,tenant_id,type,payload,run_at) VALUES($1,$2,'learning_digest','{}',$3)", [runningId, TENANT_ID, runningAt]);
      await client.query("SET finnor.workload_class='BACKGROUND'; SET finnor.compute_epoch='3'");
      await client.query("UPDATE jobs SET status='running',lease_expires_at=$2 WHERE id=$1", [runningId, leaseExpiry]);
    });
    const running = await publish("running-floor-before-lease-expiry", "BACKGROUND", "floor");
    assert.equal(running.status, "healthy"); assert.equal(running.pressure, 1); assert.equal(running.snapshot!.runningJobs, 1);
    const remaining = Number((await admin.query("SELECT greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())*1000)::text AS ms", [leaseExpiry])).rows[0]!.ms);
    if (remaining > 0) await delay(remaining + 3);
    const expired = await publish("running-floor-after-lease-expiry", "BACKGROUND", "floor");
    assert.equal(expired.status, "healthy"); assert.equal(expired.pressure, 1); assert.equal(expired.snapshot!.runningJobs, 1);
    await mirror("running-floor-authoritative-terminal-disposition", client => client.query("UPDATE jobs SET status='completed' WHERE id=$1", [runningId]));
    assert.equal((await publish("running-floor-final-zero", "BACKGROUND", "floor")).pressure, 0);
    for (const connections of [1, 8, 64, 128, 32]) {
      const at = await now();
      await mirror(`reconnect-owner-evidence-${connections}`, client => heartbeat(client,
        { id: "paired:REALTIME", workloadClass: "REALTIME", at, connections }));
      const reconnected = await publish(`reconnect-${connections}`, "REALTIME", "floor");
      assert.equal(reconnected.status, "healthy"); assert.equal(reconnected.pressure, 1);
      assert.equal(reconnected.snapshot!.activeSseConnections, connections);
    }
    const oldAt = await now();
    await mirror("old-draining-positive-and-current-zero-evidence", async client => {
      await heartbeat(client, { id: "current-time:old-draining", workloadClass: "REALTIME", at: oldAt,
        releaseSha: "b".repeat(40), draining: true, connections: 32 });
      await heartbeat(client, { id: "paired:REALTIME", workloadClass: "REALTIME", at: oldAt, connections: 0 });
    });
    const draining = await publish("old-draining-positive-safe-floor", "REALTIME", "floor");
    assert.equal(draining.status, "degraded"); assert.equal(draining.pressure, 1);
    assert.equal(draining.attempts.at(-1)!.snapshot!.proof.unqualifiedSseConnections, 32);
    const zeroAt = await now();
    await mirror("old-draining-observed-disconnect-zero", client => heartbeat(client,
      { id: "current-time:old-draining", workloadClass: "REALTIME", at: zeroAt, releaseSha: "b".repeat(40), draining: true, connections: 0 }));
    const finalZero = await publish("old-draining-final-zero", "REALTIME", "floor");
    assert.equal(finalZero.status, "healthy"); assert.equal(finalZero.pressure, 0);
    await flushOracles();
    const restoredAt = await now();
    await mirror("restore-authoritative-cutover-after-floor-qualification", client => client.query(
      "UPDATE compute_plane_cutover SET state='authoritative',activated_at=$1,activated_release_sha=$2 WHERE singleton", [restoredAt, RELEASE_SHA]));
    for (const [name, path] of Object.entries(sourceFiles)) assert.equal(sha256(await readFile(path, "utf8")), sourceSha256[name],
      `Production or qualification source changed during the live run: ${name}`);
  } catch (error) {
    failure = error instanceof Error ? error.stack ?? error.message : String(error);
    await Promise.all(pendingOracles.splice(0));
  }

  try {
    await phase("release-current-publisher-leases", "control", async () => {
      for (const owner of leases.values()) await releaseComputeControlLease(owner.lease);
    });
    const after = await postgresCpuCounters(db.postmasterPid), oracleAfter = await postgresCpuCounters(oracleDb.postmasterPid);
    const continuousCandidate = cpuCounterDelta(before, after), continuousOracle = cpuCounterDelta(oracleBefore, oracleAfter);
    assert.deepEqual(continuousCandidate.exitedProcessIds, [], "A candidate CPU process exited during the live qualification");
    assert.deepEqual(continuousOracle.exitedProcessIds, [], "An oracle CPU process exited during the live qualification");
    const dense = publications.filter(entry => entry.phase === "dense"), healthy = publications.filter(entry => entry.status === "healthy");
    const sum = (rows: Publication[], key: "candidateCpuMs" | "extraAttemptCpuMs" | "extraFinalCheckCpuMs" | "transactionAttempts" | "expiredFencedWrites" | "postCommitDiscards") =>
      rows.reduce((total, row) => total + row[key], 0);
    const denseExtraCpuMs = sum(dense, "extraAttemptCpuMs") + sum(dense, "extraFinalCheckCpuMs");
    const phaseCpuMs = costs.reduce((total, cost) => total + cost.cpuMs, 0);
    assert.ok(continuousCandidate.cpuMs + 0.001 >= phaseCpuMs, "Nested phases must not exceed continuous candidate CPU");
    const continuousComparedSnapshots = comparedSnapshots;
    const postMeasurementFaults = failure ? { passed: false, skipped: "The preceding current-time qualification failed" }
      : await qualifyPostMeasurementFaults().catch(error => ({ passed: false,
        failure: error instanceof Error ? error.stack ?? error.message : String(error) }));
    for (const [name, path] of Object.entries(sourceFiles)) assert.equal(sha256(await readFile(path, "utf8")), sourceSha256[name],
      `Production or qualification source changed during the fault run: ${name}`);
    // Post-measurement diagnostics only: preserve native claim planning versus
    // execution evidence before the disposable database is dropped. Dropped
    // database entries may already be absent; report observed OIDs and evidence
    // without manufacturing a baseline label or extrapolating missing stats.
    let nativeClaimStatementStatistics: Record<string, unknown>;
    try {
      const diagnostic = await measuredDatabase(db, () => admin.query(`
        WITH statements AS MATERIALIZED (
          SELECT * FROM pg_stat_statements WHERE toplevel
        ), evidence AS (
          SELECT dbid,max(rows) FILTER (WHERE query ILIKE $3) AS seed_rows,
            coalesce(sum(calls) FILTER (WHERE query ILIKE $4),0) AS rollup_statement_calls
          FROM statements GROUP BY dbid
        )
        SELECT s.dbid::text AS database_oid,d.datname AS current_database_name,
          e.seed_rows::text,e.rollup_statement_calls::text,
          to_jsonb(s)-'dbid'-'query' AS statistics,s.query
        FROM statements s JOIN evidence e USING(dbid)
        LEFT JOIN pg_database d ON d.oid=s.dbid
        WHERE s.query ILIKE $1 AND s.query ILIKE $2
        ORDER BY s.dbid,s.queryid`, [
        "%FROM compute_tenant_claim_state s%", "%FOR UPDATE OF s SKIP LOCKED%",
        "%INSERT INTO jobs%generate_series(%", "%compute_telemetry_job_rollups%",
      ]));
      nativeClaimStatementStatistics = { rows: diagnostic.result.rows,
        excludedDiagnosticCpuMs: diagnostic.cpuMs,wallMs: diagnostic.wallMs,
        scope: "Read after the continuous cost interval and all acceptance checks. Planning/execution times are PostgreSQL diagnostics, not substitutes for the measured process CPU ledger. Missing dropped-database rows are not reconstructed." };
    } catch(error) {
      nativeClaimStatementStatistics = { error: error instanceof Error ? error.message : String(error),
        scope: "Optional post-measurement diagnostics were unavailable; no baseline statistics inferred." };
    }
    const receipt = {
      schema: "finnor.compute-telemetry.current-time-supplement.v1", generatedAt: new Date().toISOString(), passed: !failure && oracleFailures.length === 0 && postMeasurementFaults.passed,
      failure, postgres: db.version, oraclePostgres: oracleDb.version, candidateSettings: db.settings, oracleSettings: oracleDb.settings,
      sourceSha256, querySha256: { canonical: sha256(CANONICAL_COMPUTE_TELEMETRY_SQL), maintained: sha256(MAINTAINED_COMPUTE_TELEMETRY_SQL) },
      poolImportAdapterSha256: sha256(poolAdapter), population, initialPhysicalRows, oracleInitialPhysicalRows,
      mirroredNativeTailStatusRows: mirroredStatusRows, mirroredNativeTailStatusSha256: mirroredStatusSha256,
      protocol: { opportunities: 121, publicationPeriodMs: 50, delayedPopulationDensity: 500_000, delayedHorizonSeconds: 86_400,
        nearTermDueRows: 32, nearTermSpacingMicroseconds: 172_800, selectedHeartbeatPeriodSeconds: 30,
        actualLeaseTtlSeconds: 90, actualLeaseRenewalPeriodSeconds: 30, denseWorkloadClass: "INTERACTIVE",
        floorPhase: "Existing preparing cutover pauses eligibility in both fixtures while retaining every physical job row; running and realtime evidence remain canonical.",
        oracle: "Separate physical cluster, exact actual source cut; asynchronous comparisons drain before every next source mutation.",
        costScope: "Supplement after all scored historical and native-tail checkpoints. Continuous candidate PostgreSQL CPU includes source, timer, publication, control, failed attempts and background work. Oracle CPU is reported separately and excluded." },
      summary: { opportunities: publications.length, healthy: healthy.length,
        degraded: publications.filter(entry => entry.status === "degraded").length, silent: publications.filter(entry => entry.status === "silent").length,
        canonicalComparisons: continuousComparedSnapshots, canonicalMismatches: oracleFailures.length,
        actualTransactionAttempts: sum(publications, "transactionAttempts"), expiredFencedWrites: sum(publications, "expiredFencedWrites"),
        postCommitDiscards: sum(publications, "postCommitDiscards"), maximumTransactionAttempts: Math.max(0, ...publications.map(entry => entry.transactionAttempts)),
        healthyAfterDeadline: healthy.filter(entry => !entry.databaseProofLive || entry.finalMonotonicSlackMs! <= 0).length,
        minimumHealthyMonotonicSlackMs: healthy.length ? Math.min(...healthy.map(entry => entry.finalMonotonicSlackMs!)) : null,
        publicationP50Ms: percentile(publications.map(entry => entry.elapsedMs), 0.5), publicationP99Ms: percentile(publications.map(entry => entry.elapsedMs), 0.99),
        dense: { opportunities: dense.length, healthy: dense.filter(entry => entry.status === "healthy").length,
          degraded: dense.filter(entry => entry.status === "degraded").length, wallMs: denseWallMs,
          p50Ms: percentile(dense.map(entry => entry.elapsedMs), 0.5), p99Ms: percentile(dense.map(entry => entry.elapsedMs), 0.99),
          candidatePublicationCpuMs: sum(dense, "candidateCpuMs"), transactionAttempts: sum(dense, "transactionAttempts"),
          extraAttemptCpuMs: sum(dense, "extraAttemptCpuMs"), extraPostCommitFinalCheckCpuMs: sum(dense, "extraFinalCheckCpuMs"),
          measuredExtraRetryCpuMs: denseExtraCpuMs, measuredExtraRetryCpuPerOpportunityMs: dense.length ? denseExtraCpuMs / dense.length : null,
          projected5760PublicationExtraRetryCpuMs: dense.length ? denseExtraCpuMs / dense.length * 5_760 : null,
          expiredFencedWrites: sum(dense, "expiredFencedWrites"), postCommitDiscards: sum(dense, "postCommitDiscards") },
        finalFloorPublication: publications.at(-1),
      },
      cpu: { candidateTotalCpuMs: continuousCandidate.cpuMs, oracleExcludedCpuMs: continuousOracle.cpuMs,
        phaseCpuMs, backgroundAndUnclassifiedCpuMs: continuousCandidate.cpuMs - phaseCpuMs,
        extraAttemptCpuMs: sum(publications, "extraAttemptCpuMs"), extraPostCommitFinalCheckCpuMs: sum(publications, "extraFinalCheckCpuMs"),
        phases: costs, processCounters: { candidateBefore: Object.fromEntries([...before].map(([pid, value]) => [pid, String(value)])),
          candidateAfter: Object.fromEntries([...after].map(([pid, value]) => [pid, String(value)])) } },
      poolErrors, oracleFailures, sourceChanges, publications, postMeasurementFaults, nativeClaimStatementStatistics,
      limitations: [
        "A synchronous emission-equivalent acceptance point is verified; CloudWatch delivery and managed AWS end-to-end freshness are not exercised.",
        "Dense candidate timing includes /proc CPU instrumentation and a final database validity query; asynchronous canonical validation is outside its emission critical path.",
        "The 50ms supplemental stress cadence is separate from the frozen main60-second cost schedule; its observed retry rate is a labeled conservative projection, not a second scored main trace.",
        "The one-microsecond case uses an actual database due timestamp already crossed before collection; the deliberate write wait crosses an actual readiness deadline without substituting a historical proof.",
        "The million-row authoritative queue keeps canonical backlog pressure high. Exact floor1 and finalzero are isolated only in the explicitly preparing cutover phase.",
        "Old/draining heartbeat evidence tests the current publisher contract; mixed historical worker binary versions and actual network reconnect traffic are not certified here.",
        "Natural publisher expiry, takeover, and backend loss run after the continuous cost interval; their separate receipt reports exact lease-phase CPU and explicit interruption CPU bounds.",
      ],
    };
    const output = `${outputPrefix}-${population}-current-time.json`;
    await durableJson(output, receipt);
    console.log(JSON.stringify({ phase: "current-time-qualification-checkpoint", path: output,
      passed: receipt.passed, population, ...receipt.summary, finalFloorPublication: undefined }));
    return receipt;
  } finally {
    delete globals[Symbol.for(poolKey)];
    await Promise.allSettled([pool.end(), oraclePool.end(), admin.end(), oracleAdmin.end()]);
  }
}

// A bounded standalone smoke uses the identical public hook and source owners.
// The paired runner dynamically imports this module after its scored phases.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputPrefix = resolve(process.argv[2] ?? "verification/compute-telemetry/current-time-smoke");
  const population = 1_000;
  await withLocalPostgres(db => withLocalPostgres(async oracleDb => {
    const main = await db.client(), oracle = await oracleDb.client();
    await Promise.all([createOwnerFixture(main), createOwnerFixture(oracle, false)]);
    const cut = (await main.query("SELECT (clock_timestamp()-interval '2 hours')::text AS cut")).rows[0]!.cut;
    for (const client of [main, oracle]) await client.query(`INSERT INTO jobs(id,tenant_id,type,payload,run_at)
      SELECT md5('current-smoke:'||n)::uuid,CASE WHEN n%4=0 THEN NULL ELSE $1::uuid END,
        CASE n%4 WHEN 0 THEN 'release_probe' WHEN 1 THEN 'process_instruction' WHEN 2 THEN 'learning_digest' ELSE 'purge_retention' END,
        '{}'::jsonb,$2::timestamptz+n*interval '1 microsecond' FROM generate_series(1,$3::int) n`, [TENANT_ID, cut, population]);
    const receipt = await qualifyMaintainedDatabase({ db, oracleDb, database: "finnor_telemetry_fixture",
      oracleDatabase: "finnor_telemetry_fixture", population, outputPrefix });
    assert.equal(receipt.passed, true, receipt.failure);
  }, { cpuAffinity: "6-7" }), { cpuAffinity: "6-7" });
}
