/** Representative existing handlers in every deployed compute class. This is
 * class recovery coverage, not an assertion that every business handler ran. */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { closePool, enqueueJob, getPool } from "@finnor/db";
import { JobQueue } from "../../apps/worker/src/queue";
import { COMPUTE_CUTOVER_EPOCH, PRODUCTION_JOB_CONTRACTS, WORKLOAD_CLASSES } from "../../packages/db/compute-contract";
import { assertRecoveryOwner, recoveryOwnerFromEnvironment } from "../../packages/db/recovery-authority";
import { ensureSecretsLoaded, secretProviderStatus } from "../../packages/security/src/secrets";
import { releaseProbe } from "../../apps/worker/src/handlers/release-probe";
import { reconciliation } from "../../apps/worker/src/handlers/reconciliation";
import { projectReadModels } from "../../apps/worker/src/handlers/project-read-models";
import { purgeRetention } from "../../apps/worker/src/handlers/purge-retention";
import type { RecoveryEmployeeFixture } from "./employee-verification.mjs";

export interface RecoveryJobFixture {
  jobs: Array<{ id: string; type: "release_probe" | "reconciliation" | "project_read_models" | "purge_retention"; workloadClass: "REALTIME" | "INTERACTIVE" | "BACKGROUND" | "HEAVY" }>;
  expiredJobId: string; heldJobId: string; providerEventId: string;
}
export async function seedRecoveryJobs(adminUrl: string, employee: RecoveryEmployeeFixture, revision: string): Promise<RecoveryJobFixture> {
  await closePool(); process.env.DATABASE_URL = adminUrl;
  const client = new pg.Client({ connectionString: adminUrl }); await client.connect();
  const providerEventId = randomUUID();
  try {
    // Fixture deployment activation is administrative setup, not an assertion
    // that production readiness/authority has been certified.
    await client.query("UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$2,activated_at=clock_timestamp() WHERE singleton=true", [COMPUTE_CUTOVER_EPOCH, revision]);
    const historicalJobs: string[] = [];
    for (let ordinal = 0; ordinal < 2; ordinal++) {
      const key = "recovery-retention:" + randomUUID();
      await enqueueJob("project_read_models", { tenantId: employee.tenantId }, key);
      const row = (await client.query("UPDATE finnor_os.jobs SET status='completed',completed_at=now()-interval '365 days' WHERE idempotency_key=$1 RETURNING id", [key])).rows[0];
      assert(row); historicalJobs.push(row.id);
    }
    const [expiredJobId, heldJobId] = historicalJobs as [string, string];
    await client.query("INSERT INTO finnor_os.data_retention_holds(tenant_id,resource_type,resource_id,reason) VALUES($1,'job',$2,'Recovery hold fixture')", [employee.tenantId, heldJobId]);
    const definitions = [
      ["release_probe", { commitSha: revision }],
      ["reconciliation", { tenantId: employee.tenantId, workId: employee.workId, provider: "recovery_fixture", providerEventId, eventType: "RESTORED", occurredAt: new Date().toISOString(), originalDeadline: employee.deadlineAt }],
      ["project_read_models", { tenantId: employee.tenantId, workId: employee.workId, originalDeadline: employee.deadlineAt }],
      ["purge_retention", { tenantId: employee.tenantId, workId: employee.workId, originalDeadline: employee.deadlineAt }],
    ] as const;
    const jobs: RecoveryJobFixture["jobs"] = [];
    for (const [type, payload] of definitions) {
      const key = "recovery-fixture:" + randomUUID(); await enqueueJob(type, payload, key);
      const row = (await client.query("SELECT id,type,workload_class FROM finnor_os.jobs WHERE idempotency_key=$1", [key])).rows[0]; assert(row);
      jobs.push({ id: row.id, type, workloadClass: row.workload_class });
    }
    return { jobs, expiredJobId, heldJobId, providerEventId };
  } finally { await client.end(); await closePool(); }
}
export async function verifyRecoveredWorkers(workerUrl: string, adminUrl: string, fixture: RecoveryJobFixture, employee: RecoveryEmployeeFixture) {
  const began = performance.now(); await closePool(); process.env.DATABASE_URL = workerUrl;
  const handlers = { release_probe: releaseProbe, reconciliation, project_read_models: projectReadModels, purge_retention: purgeRetention };
  const client = new pg.Client({ connectionString: adminUrl }); await client.connect();
  try {
    for (const item of fixture.jobs) {
      const queue = new JobQueue("recovery:" + item.workloadClass, 30, item.workloadClass);
      queue.register(item.type, handlers[item.type], PRODUCTION_JOB_CONTRACTS[item.type]);
      assert.equal(await queue.tick(), true, item.workloadClass + " did not claim its restored obligation");
      const row = (await client.query("SELECT status,attempts,last_error FROM finnor_os.jobs WHERE id=$1", [item.id])).rows[0];
      assert.equal(row.status, "completed", item.type + ": " + row.last_error); assert.equal(row.attempts, 1);
      const delivery = (await client.query("SELECT outcome FROM finnor_os.job_delivery_attempts WHERE job_id=$1", [item.id])).rows;
      assert.equal(delivery.length, 1); assert.equal(delivery[0].outcome, "completed");
    }
    const retained = (await client.query("SELECT id FROM finnor_os.jobs WHERE id=ANY($1::uuid[])", [[fixture.expiredJobId, fixture.heldJobId]])).rows.map(row => row.id);
    assert.deepEqual(retained, [fixture.heldJobId], "Retention must delete expired fixture and retain the held record");
    const projections = (await client.query("SELECT view,data FROM finnor_os.read_model_projections WHERE tenant_id=$1 ORDER BY view", [employee.tenantId])).rows;
    assert.deepEqual(projections.map(row => row.view), ["activity-snapshot", "reliability"]);
    assert(projections.every(row => row.data && typeof row.data === "object"));
    const intake = await client.query("SELECT count(*)::int n FROM finnor_os.integration_events WHERE tenant_id=$1 AND source_event_id=$2", [employee.tenantId, fixture.providerEventId]);
    assert.equal(intake.rows[0].n, 1, "Independent provider-event readback");
    const deadline = (await client.query("SELECT authority_context->>'deadlineAt' AS deadline FROM finnor_os.works WHERE id=$1", [employee.workId])).rows[0].deadline;
    assert.equal(deadline, employee.deadlineAt); assert(Date.now() < Date.parse(deadline), "Original deadline was missed");
    return { status: "PASS", elapsedMs: performance.now() - began, classes: fixture.jobs, originalDeadline: deadline,
      checks: ["real-queue-claim-and-delivery-per-class", "traceable-release-probe", "durable-provider-event", "read-models-materialized", "retention-and-legal-hold", "original-deadline-preserved"],
      qualification: "FOUR_EXISTING_CLASS_HANDLERS_NOT_EVERY_BUSINESS_OPERATION" };
  } finally { await client.end(); await closePool(); }
}

type ClassJob = RecoveryJobFixture["jobs"][number];
type ClassWorkerConfiguration = { job: ClassJob; tenantId: string | null; expectedWorkerUrl: string };
type ClassRuntime = { child: ChildProcess; job: ClassJob; logs: string; stopping: boolean;
  unexpectedExit?: string; closed?: { code: number | null; signal: NodeJS.Signals | null } };
const redactedWorkerError = (value: unknown) => String(value instanceof Error ? value.stack ?? value.message : value)
  .replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, "postgres://[REDACTED]@");

function classMessage(runtime: ClassRuntime, expected: string, requestId?: string, timeoutMs = 120_000): Promise<any> {
  return new Promise((yes, no) => {
    const finish = (error?: Error, value?: unknown) => {
      clearTimeout(timer); runtime.child.off("message", received); runtime.child.off("exit", exited); runtime.child.off("error", failed);
      error ? no(error) : yes(value);
    };
    const received = (message: any) => {
      if (message?.type === "FAILED") finish(Error(message.error));
      else if (message?.type === expected && (requestId === undefined || message.requestId === requestId)) finish(undefined, message.result);
    };
    const exited = (code: number | null, signal: NodeJS.Signals | null) => finish(Error(`${runtime.job.workloadClass} exited before ${expected}: ${code ?? signal}`));
    const failed = (error: Error) => finish(error);
    const timer = setTimeout(() => finish(Error(`${runtime.job.workloadClass} timed out waiting for ${expected}`)), timeoutMs);
    if (runtime.child.exitCode !== null || runtime.child.signalCode !== null) { finish(Error(`${runtime.job.workloadClass} has already exited`)); return; }
    runtime.child.on("message", received); runtime.child.once("exit", exited); runtime.child.once("error", failed);
  });
}

/** Four fresh, held per-class runtimes. Each dispatches its existing fixture
 * obligation through the real queue, then remains available for live readiness
 * probes until close(). These are bounded class-runtime fixtures, not the
 * production entrypoint's complete scheduler/provider polling surface. */
export async function startRecoveredWorkers(workerUrl: string, adminUrl: string, fixture: RecoveryJobFixture, employee: RecoveryEmployeeFixture) {
  const began = performance.now();
  assert.equal(process.env.FINNOR_ENVIRONMENT, "staging", "Recovered class fixtures require staging");
  assert.equal(process.env.SECRETS_PROVIDER, "aws-secrets-manager", "Recovered class fixtures require the normal AWS secret bootstrap");
  const mappings = JSON.parse(process.env.FINNOR_SECRET_IDS ?? "{}") as Record<string, string>;
  assert(typeof mappings.RECOVERY_WORKER_DATABASE_URL === "string" && mappings.RECOVERY_WORKER_DATABASE_URL.length > 0,
    "RECOVERY_WORKER_DATABASE_URL must have a managed-secret reference");
  assert.equal(fixture.jobs.length, WORKLOAD_CLASSES.length);
  assert.deepEqual(fixture.jobs.map(job => job.workloadClass).sort(), [...WORKLOAD_CLASSES].sort(), "Every configured class must have one runtime");
  assert.equal(new Set(fixture.jobs.map(job => job.id)).size, fixture.jobs.length);
  const runtimes: ClassRuntime[] = [];
  const result: any = { status: "STARTING", classes: fixture.jobs, runtimes: [], liveChecks: [],
    checks: ["fresh-process-per-configured-class", "managed-secret-bootstrap-per-process", "real-queue-claim-and-delivery-per-class",
      "traceable-release-probe", "durable-provider-event", "read-models-materialized", "retention-and-legal-hold", "original-deadline-preserved"],
    qualification: "FOUR_FRESH_HELD_CLASS_RUNTIME_FIXTURES_WITH_EXISTING_HANDLERS_NOT_FULL_PRODUCTION_ENTRYPOINTS_OR_ALL_BUSINESS_OPERATIONS" };
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const failures = runtimes.flatMap(runtime => runtime.unexpectedExit ? [runtime.unexpectedExit] : []);
    for (const runtime of runtimes) runtime.stopping = true;
    const outcomes = await Promise.allSettled(runtimes.map(async runtime => {
      if (runtime.child.exitCode === null && runtime.child.signalCode === null) {
        // Register exit observation before sending shutdown, and await it before
        // the caller stops the database or removes runtime resources.
        const exited = new Promise<void>((yes, no) => {
          const terminate = setTimeout(() => { runtime.child.kill("SIGTERM"); }, 5_000);
          const kill = setTimeout(() => { runtime.child.kill("SIGKILL"); }, 8_000);
          const deadline = setTimeout(() => { clearTimeout(terminate); clearTimeout(kill); no(Error(`${runtime.job.workloadClass} did not exit`)); }, 12_000);
          runtime.child.once("exit", () => { clearTimeout(terminate); clearTimeout(kill); clearTimeout(deadline); yes(); });
        });
        if (runtime.child.connected) runtime.child.send({ type: "CLOSE" }, error => { if (error) runtime.child.kill("SIGTERM"); });
        else runtime.child.kill("SIGTERM");
        await exited;
      }
      assert.equal(runtime.child.exitCode, 0, `${runtime.job.workloadClass} did not shut down cleanly (${runtime.child.signalCode ?? runtime.child.exitCode})`);
      return { workloadClass: runtime.job.workloadClass, processId: runtime.child.pid, exitCode: runtime.child.exitCode, signal: runtime.child.signalCode };
    }));
    for (const outcome of outcomes) if (outcome.status === "rejected") failures.push(redactedWorkerError(outcome.reason));
    result.cleanup = { status: failures.length ? "FAIL" : "PASS", processes: outcomes.flatMap(outcome => outcome.status === "fulfilled" ? [outcome.value] : []),
      allChildrenExited: runtimes.every(runtime => runtime.child.exitCode !== null || runtime.child.signalCode !== null) };
    if (failures.length) { result.status = "FAIL"; throw Error(failures.join("\n")); }
  })();
  const assertLive = async () => {
    assert(!closing, "Recovered class runtimes are closing");
    const checks = await Promise.all(runtimes.map(async runtime => {
      if (runtime.unexpectedExit) throw Error(runtime.unexpectedExit);
      assert(runtime.child.connected && runtime.child.exitCode === null && runtime.child.signalCode === null,
        runtime.job.workloadClass + " is no longer alive");
      const requestId = randomUUID(), checked = classMessage(runtime, "LIVE", requestId, 15_000);
      runtime.child.send({ type: "PROBE", requestId });
      const observation = await checked;
      assert.equal(observation.processId, runtime.child.pid); assert.equal(observation.workloadClass, runtime.job.workloadClass);
      assert.equal(observation.jobId, runtime.job.id); assert.equal(observation.jobStatus, "completed");
      return observation;
    }));
    assert.equal(new Set(checks.map(check => check.processId)).size, WORKLOAD_CLASSES.length);
    const observation = { checkedAt: new Date().toISOString(), processes: checks };
    result.liveChecks.push(observation); return observation;
  };
  const client = new pg.Client({ connectionString: adminUrl }); await client.connect();
  try {
    const configurations: ClassWorkerConfiguration[] = [];
    for (const job of fixture.jobs) {
      assert(Object.hasOwn(PRODUCTION_JOB_CONTRACTS, job.type), "Unknown fixture handler");
      const row = (await client.query("SELECT tenant_id,type,workload_class,status,run_at<=clock_timestamp() AS eligible FROM finnor_os.jobs WHERE id=$1", [job.id])).rows[0];
      assert(row && row.status === "queued" && row.eligible, "Restored fixture job is not pending and eligible");
      assert.equal(row.type, job.type); assert.equal(row.workload_class, job.workloadClass);
      if (row.tenant_id !== null) assert.equal(row.tenant_id, employee.tenantId);
      // The release probe is a global job. Tenant jobs use the queue's existing
      // exact scope; the global fixture must be the sole eligible candidate.
      if (row.tenant_id === null) {
        assert.equal(job.type, "release_probe");
        const candidates = (await client.query("SELECT id FROM finnor_os.jobs WHERE type=$1 AND workload_class=$2 AND status='queued' AND run_at<=clock_timestamp()", [job.type, job.workloadClass])).rows;
        assert.deepEqual(candidates.map(candidate => candidate.id), [job.id], "Global probe must be the only eligible fixture obligation");
      }
      configurations.push({ job, tenantId: row.tenant_id, expectedWorkerUrl: workerUrl });
    }
    const starts = configurations.map(async configuration => {
      const environment: NodeJS.ProcessEnv = { ...process.env, FINNOR_WORKLOAD_CLASS: configuration.job.workloadClass };
      // Values in the parent are deliberately discarded. Each fresh child must
      // fetch its own referenced credentials through the production bootstrap.
      for (const name of Object.keys(mappings)) delete environment[name];
      delete environment.DATABASE_URL; delete environment.RECOVERY_WORKER_DATABASE_URL; delete environment.AUTH_DEV_BYPASS;
      const child = fork(fileURLToPath(import.meta.url), ["--recovered-class-worker"], {
        execPath: process.execPath, execArgv: ["--import=tsx"], env: environment, stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      const runtime: ClassRuntime = { child, job: configuration.job, logs: "", stopping: false }; runtimes.push(runtime);
      for (const stream of [child.stdout!, child.stderr!]) stream.on("data", chunk => { if (runtime.logs.length < 100_000) runtime.logs += redactedWorkerError(chunk.toString()); });
      child.on("exit", (code, signal) => {
        runtime.closed = { code, signal };
        if (!runtime.stopping) { runtime.unexpectedExit = `${runtime.job.workloadClass} exited unexpectedly (${code ?? signal})`; result.status = "FAIL"; }
      });
      // IPC send failures can arrive between explicit readiness probes. Retain
      // them as a failed live runtime instead of an unhandled emitter error.
      child.on("error", error => {
        if (!runtime.stopping) { runtime.unexpectedExit = `${runtime.job.workloadClass} runtime error: ${redactedWorkerError(error)}`; result.status = "FAIL"; }
      });
      await classMessage(runtime, "AWAITING_CONFIGURATION");
      const ready = classMessage(runtime, "READY"); child.send({ type: "START", configuration });
      const observed = await ready;
      assert.equal(observed.processId, child.pid); assert.equal(observed.workloadClass, configuration.job.workloadClass);
      assert.equal(observed.jobId, configuration.job.id); assert.equal(observed.secretProvider.provider, "aws-secrets-manager");
      assert.equal(observed.secretProvider.loaded, true); assert.equal(observed.inheritedMappedValuesAbsent, true);
      return observed;
    });
    const started = await Promise.allSettled(starts);
    const failed = started.find(outcome => outcome.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    result.runtimes = started.flatMap(outcome => outcome.status === "fulfilled" ? [outcome.value] : []);
    assert.equal(new Set(result.runtimes.map((runtime: any) => runtime.processId)).size, WORKLOAD_CLASSES.length);
    for (const job of fixture.jobs) {
      const row = (await client.query("SELECT status,attempts,last_error FROM finnor_os.jobs WHERE id=$1", [job.id])).rows[0];
      assert.equal(row.status, "completed", job.type + ": " + row.last_error); assert.equal(row.attempts, 1);
      const delivery = (await client.query("SELECT outcome,worker_id FROM finnor_os.job_delivery_attempts WHERE job_id=$1", [job.id])).rows;
      assert.equal(delivery.length, 1); assert.equal(delivery[0].outcome, "completed");
      assert.equal(delivery[0].worker_id, result.runtimes.find((runtime: any) => runtime.jobId === job.id).workerId);
    }
    const retained = (await client.query("SELECT id FROM finnor_os.jobs WHERE id=ANY($1::uuid[])", [[fixture.expiredJobId, fixture.heldJobId]])).rows.map(row => row.id);
    assert.deepEqual(retained, [fixture.heldJobId], "Retention must delete expired fixture and retain the held record");
    const projections = (await client.query("SELECT view,data FROM finnor_os.read_model_projections WHERE tenant_id=$1 ORDER BY view", [employee.tenantId])).rows;
    assert.deepEqual(projections.map(row => row.view), ["activity-snapshot", "reliability"]);
    assert(projections.every(row => row.data && typeof row.data === "object"));
    const intake = await client.query("SELECT count(*)::int n FROM finnor_os.integration_events WHERE tenant_id=$1 AND source_event_id=$2", [employee.tenantId, fixture.providerEventId]);
    assert.equal(intake.rows[0].n, 1, "Independent provider-event readback");
    const deadline = (await client.query("SELECT authority_context->>'deadlineAt' AS deadline FROM finnor_os.works WHERE id=$1", [employee.workId])).rows[0].deadline;
    assert.equal(deadline, employee.deadlineAt); assert(Date.now() < Date.parse(deadline), "Original deadline was missed");
    result.originalDeadline = deadline; await assertLive();
    result.status = "PASS"; result.elapsedMs = performance.now() - began;
    return { result, assertLive, close };
  } catch (error) {
    await close().catch(cleanupError => { result.cleanupFailure = redactedWorkerError(cleanupError); });
    throw error;
  } finally { await client.end(); }
}

async function recoveredClassMain() {
  assert(process.send && process.connected, "A controller must own the recovered class runtime");
  const configuration = new Promise<ClassWorkerConfiguration>((yes, no) => {
    const receive = (message: any) => {
      process.off("message", receive);
      message?.type === "START" ? yes(message.configuration) : no(Error("Expected recovered class configuration"));
    };
    process.once("message", receive);
  });
  process.send({ type: "AWAITING_CONFIGURATION" });
  const { job, tenantId, expectedWorkerUrl } = await configuration, began = performance.now();
  assert.equal(process.env.FINNOR_ENVIRONMENT, "staging");
  assert.equal(process.env.FINNOR_WORKLOAD_CLASS, job.workloadClass);
  const mappings = JSON.parse(process.env.FINNOR_SECRET_IDS ?? "{}") as Record<string, string>;
  const inheritedMappedValuesAbsent = Object.keys(mappings).every(name => process.env[name] === undefined);
  assert(inheritedMappedValuesAbsent, "Worker inherited a mapped secret value instead of fetching it");
  assert.equal(process.env.SECRETS_PROVIDER, "aws-secrets-manager");
  await ensureSecretsLoaded();
  const secretProvider = secretProviderStatus(); assert(secretProvider.loaded && secretProvider.provider === "aws-secrets-manager");
  assert(process.env.RECOVERY_WORKER_DATABASE_URL === expectedWorkerUrl, "Managed worker database secret differs from the expected replacement target");
  process.env.DATABASE_URL = process.env.RECOVERY_WORKER_DATABASE_URL;
  const owner = recoveryOwnerFromEnvironment(); assert(owner, "Recovered class runtime requires independent dispatch authority");
  await assertRecoveryOwner(owner);
  const identity = (await getPool().query("SELECT current_user AS role,current_database() AS database")).rows[0];
  assert.equal(identity.role, decodeURIComponent(new URL(expectedWorkerUrl).username));
  assert.equal(identity.database, decodeURIComponent(new URL(expectedWorkerUrl).pathname.slice(1)));
  const handlers = { release_probe: releaseProbe, reconciliation, project_read_models: projectReadModels, purge_retention: purgeRetention };
  assert(Object.hasOwn(handlers, job.type), "Recovered class handler is not in the fixture allowlist");
  const workerId = `recovery:${job.workloadClass}:${process.pid}`;
  const queue = new JobQueue(workerId, 30, job.workloadClass, tenantId ? { tenantId, jobId: job.id } : undefined);
  queue.register(job.type, handlers[job.type], PRODUCTION_JOB_CONTRACTS[job.type]);
  assert.deepEqual(queue.registeredTypes(), [job.type]);
  assert.equal(await queue.tick(), true, job.workloadClass + " did not claim its restored obligation");
  const finalJob = (await getPool().query("SELECT status FROM jobs WHERE id=$1", [job.id])).rows[0];
  assert.equal(finalJob?.status, "completed", "Class runtime failed its exact fixture obligation");
  let stopping = false, finish!: () => void;
  const stopped = new Promise<void>(yes => { finish = yes; });
  let commands = Promise.resolve();
  const shutdown = async () => {
    if (stopping) return;
    stopping = true; await closePool(); finish();
  };
  const fail = async (error: unknown) => {
    process.exitCode = 1;
    if (process.connected) process.send!({ type: "FAILED", error: redactedWorkerError(error) });
    await shutdown();
  };
  process.on("message", message => {
    commands = commands.then(async () => {
      const command = message as any;
      if (command?.type === "CLOSE") { await shutdown(); return; }
      assert(!stopping && command?.type === "PROBE", "Invalid live class-runtime command");
      await assertRecoveryOwner(owner);
      const row = (await getPool().query("SELECT status FROM jobs WHERE id=$1", [job.id])).rows[0];
      assert.equal(row?.status, "completed");
      if (process.connected) process.send!({ type: "LIVE", requestId: command.requestId, result: {
        processId: process.pid, workloadClass: job.workloadClass, jobId: job.id, jobStatus: row.status,
        ownershipEpoch: owner.epoch, checkedAt: new Date().toISOString(),
      } });
    }).catch(fail);
  });
  process.once("SIGTERM", () => { commands = commands.then(shutdown).catch(fail); });
  process.once("SIGINT", () => { commands = commands.then(shutdown).catch(fail); });
  process.once("disconnect", () => { commands = commands.then(shutdown).catch(fail); });
  process.send({ type: "READY", result: { processId: process.pid, workerId, workloadClass: job.workloadClass,
    jobId: job.id, jobType: job.type, secretProvider, inheritedMappedValuesAbsent, databaseIdentity: identity,
    elapsedMs: performance.now() - began, dispatchMode: "ONE_EXACT_EXISTING_HANDLER_THEN_HELD_FOR_LIVE_PROBES" } });
  await stopped; if (process.connected) process.disconnect();
}

if (process.argv[2] === "--recovered-class-worker") {
  recoveredClassMain().catch(async error => {
    process.exitCode = 1;
    if (process.connected) process.send?.({ type: "FAILED", error: redactedWorkerError(error) });
    await closePool(); if (process.connected) process.disconnect?.();
  });
}
