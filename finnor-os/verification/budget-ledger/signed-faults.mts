import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import pg from "pg";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { reserveProviderBudgetsTx, settleProviderBudgetTx } from "../../packages/tools/src/provider-budget-ledger";

const output = resolve(process.env.BUDGET_FAULT_OUTPUT ?? "verification/budget-ledger/results/signed-faults"); await mkdir(output, { recursive: true });
const save = (name: string, value: unknown) => writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n");
const sourcePaths = ["packages/tools/src/provider-budget-ledger.ts", "packages/tools/src/provider-budget.ts", "packages/db/migrations/0208_provider_budget_ledger.sql",
  "packages/orchestration/src/capabilities/budget-accounting.ts", "packages/orchestration/src/capabilities/execution.ts", "packages/orchestration/src/capabilities/job-claim.ts",
  "packages/orchestration/src/capabilities/parallel-execution.ts", "packages/orchestration/src/capabilities/repository.ts", "packages/orchestration/src/capabilities/policy.ts",
  "packages/tools/src/capabilities/provider-json.ts", "packages/tools/src/parallel.ts", "apps/worker/src/handlers/run-capability-provider.ts", "apps/worker/src/queue.ts",
  "apps/api/app/api/capabilities/runs/route.ts", "apps/api/app/api/capabilities/runs/[id]/route.ts", "scripts/v2/browser-http-fixture.mts",
  "verification/budget-ledger/signed-faults.mts", "verification/budget-ledger/signed-fault-worker.mts"];
const cut = () => Promise.all(sourcePaths.map(async path => ({ path, sha256: createHash("sha256").update(await readFile(path)).digest("hex") })));
const before = await cut();
Object.assign(process.env, { NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", LOG_LEVEL: "silent", FINNOR_CAPABILITY_NATIVE_WORKER_ROLE: "0",
  FINNOR_PARALLEL_ENABLED: "1", PARALLEL_API_KEY: "signed-budget-local-fixture", FINNOR_PARALLEL_MAX_RUNS_PER_TENANT_DAY: "100" });
delete process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS;
const database = await createNativeOwnerDatabase(), { admin, db } = database;
process.env.AUTH_DEV_BYPASS = "0";
const tenant = randomUUID(), principal = randomUUID(), foreign = randomUUID();
const providerJournal: Array<Record<string, any>> = [], cases: Array<Record<string, unknown>> = [], children: ChildProcess[] = [];
const accepted = new Map<string, { remoteId: string; runId: string; response: ServerResponse; hold: boolean }>();
let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
let failure: unknown = null;
const server = createServer(async (request, response) => {
  try {
    let raw = ""; for await (const part of request) raw += part;
    const url = new URL(request.url ?? "/", "http://localhost"), input = raw ? JSON.parse(raw) : null;
    const record: Record<string, any> = { ordinal: providerJournal.length, method: request.method, path: url.pathname, input, at: new Date().toISOString() }; providerJournal.push(record);
    response.setHeader("content-type", "application/json");
    if (request.method === "POST" && url.pathname === "/v1/tasks/runs") {
      assert.equal(request.headers["x-api-key"], "signed-budget-local-fixture");
      const runId = input.metadata.finnor_run_id, remoteId = `fault_${accepted.size + 1}`, hold = String(input.input).includes("hold-ack");
      record.acceptedRemoteId = remoteId; record.ownerRunId = runId;
      accepted.set(runId, { remoteId, runId, response, hold });
      if (!hold) response.end(JSON.stringify({ run_id: remoteId, status: "completed" }));
      return;
    }
    const remoteId = /^\/v1\/tasks\/runs\/([^/]+)/.exec(url.pathname)?.[1];
    const entry = [...accepted.values()].find(value => value.remoteId === remoteId);
    if (request.method === "GET" && entry) {
      record.ownerRunId = entry.runId; record.remoteId = entry.remoteId;
      response.end(JSON.stringify(url.pathname.endsWith("/result") ? { run: { run_id: entry.remoteId, status: "completed" }, output: { type: "json", content: { answer: "fixture accepted" }, basis: [] } }
        : { run_id: entry.remoteId, status: "completed" })); return;
    }
    response.writeHead(404); response.end("{}");
  } catch (error) { response.writeHead(500); response.end(JSON.stringify({ error: String(error) })); }
});
const until = async <T>(check: () => Promise<T | null> | T | null, timeout = 20_000): Promise<T> => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const found = await check(); if (found !== null) return found; await new Promise(done => setTimeout(done, 15)); }
  throw new Error("SIGNED_FAULT_OBSERVATION_TIMEOUT");
};
const counts = async (runId: string) => {
  const attempts = (await admin.query("SELECT * FROM finnor_os.provider_budget_dispatches WHERE owner_kind='capability_run' AND owner_id=$1 ORDER BY created_at", [runId])).rows;
  const debits = (await admin.query("SELECT *,accepted_day::text FROM finnor_os.provider_budget_reservations WHERE owner_kind='capability_run' AND owner_id=$1 ORDER BY created_at", [runId])).rows;
  const settlements = (await admin.query("SELECT s.* FROM finnor_os.provider_budget_settlements s JOIN finnor_os.provider_budget_dispatches d USING(tenant_id,attempt_id) WHERE d.owner_id=$1 ORDER BY s.created_at", [runId])).rows;
  const deliveries = (await admin.query("SELECT a.* FROM finnor_os.job_delivery_attempts a JOIN finnor_os.jobs j ON j.id=a.job_id WHERE j.payload->>'runId'=$1 ORDER BY a.claim_fence", [runId])).rows;
  const run = (await admin.query("SELECT status,failure_code,remote_state,deadline_at,request,request_digest,job_id FROM finnor_os.capability_runs WHERE id=$1", [runId])).rows[0];
  return { attempts, debits, settlements, deliveries, run, outbound: providerJournal.filter(row => row.ownerRunId === runId) };
};
async function child(jobId: string, mode = "normal") {
  const messages: Array<Record<string, unknown>> = []; let logs = "";
  const worker = spawn(process.execPath, ["--import=tsx", "verification/budget-ledger/signed-fault-worker.mts"], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe", "ipc"], env: {
    ...process.env, DATABASE_URL: database.workerUrl, FINNOR_ENVIRONMENT: "staging", BUDGET_FAULT_TENANT: tenant, BUDGET_FAULT_JOB: jobId, BUDGET_FAULT_MODE: mode,
  } });
  children.push(worker); worker.on("message", message => { messages.push(message as Record<string, unknown>); });
  worker.stdout!.on("data", part => { if (logs.length < 65536) logs += part; }); worker.stderr!.on("data", part => { if (logs.length < 65536) logs += part; });
  const exited = new Promise<{ code: number | null; signal: string | null }>((done, reject) => { worker.once("error", reject); worker.once("exit", (code, signal) => done({ code, signal })); });
  return { worker, messages, exited, logs: () => logs };
}
async function submit(label: string, historicalDeadline?: Date) {
  const input = { kind: "parallel_task", input: label, outputSchema: { type: "object" }, processor: "lite", timeoutMs: 60_000, idempotencyKey: label };
  const originalQuery = pg.Client.prototype.query as any;
  let creationTimeRehydration: Record<string, unknown> | null = null;
  if (historicalDeadline) {
    // Rehydrate a prior-day accepted deadline at INSERT time in this disposable
    // fixture. Authentication, authorization and the production owner handler
    // still execute normally; no accepted row or immutable guard is changed.
    (pg.Client.prototype as any).query = function (...args: any[]) {
      const query = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
      const values = Array.isArray(args[1]) ? args[1] : args[0]?.values;
      if (/INSERT INTO finnor_os\.capability_runs\(/i.test(query) && Array.isArray(values) && values[4] === label) {
        assert.equal(creationTimeRehydration, null, "Only one historical acceptance insert is allowed");
        assert.equal(values.length, 12); assert.equal(JSON.parse(String(values[6])).idempotencyKey, label);
        assert.equal(query.slice(query.indexOf("(") + 1, query.indexOf(")")).split(",")[9], "deadline_at");
        creationTimeRehydration = { currentHandlerDeadline: values[9], storedHistoricalDeadline: historicalDeadline.toISOString(),
          qualification: "Only the original creation-time deadline parameter is rehydrated; the accepted deadline is never updated." };
        const historicalValues = [...values]; historicalValues[9] = historicalDeadline.toISOString();
        if (Array.isArray(args[1])) args[1] = historicalValues; else args[0] = { ...args[0], values: historicalValues };
      }
      return originalQuery.apply(this, args);
    };
  }
  let response: Awaited<ReturnType<NonNullable<typeof http>["request"]>>;
  try { response = await http!.request("capabilities/runs", input); }
  finally { if (historicalDeadline) (pg.Client.prototype as any).query = originalQuery; }
  assert.equal(response.status, 202, JSON.stringify(response));
  if (historicalDeadline) assert(creationTimeRehydration, "Historical deadline must be bound at the original insert");
  const runId = response.body.run.id;
  const job = (await admin.query("SELECT job_id,deadline_at FROM finnor_os.capability_runs WHERE id=$1", [runId])).rows[0];
  return { runId, jobId: String(job.job_id), originalDeadline: new Date(job.deadline_at).toISOString(), input, creationTimeRehydration };
}
async function recover(jobId: string, runId: string) {
  await until(async () => (await admin.query("SELECT lease_expires_at<clock_timestamp() AS expired FROM finnor_os.jobs WHERE id=$1", [jobId])).rows[0]?.expired === true ? true : null, 10_000);
  const recovery = await child(jobId, "recover"), result = await recovery.exited; assert.equal(result.code, 0, recovery.logs());
  assert(recovery.messages.some(value => value.recovered === 1));
  const scheduled = (await admin.query("SELECT run_at,deadline_at FROM finnor_os.jobs j LEFT JOIN finnor_os.capability_runs r ON r.job_id=j.id WHERE j.id=$1", [jobId])).rows[0];
  // Existing recovery fixture technique: after the real lease loss, make its
  // backoff eligible without changing the run's original deadline or authority.
  await admin.query("UPDATE finnor_os.jobs SET run_at=clock_timestamp() WHERE id=$1 AND status='queued'", [jobId]);
  const replay = await child(jobId), completed = await replay.exited; assert.equal(completed.code, 0, replay.logs());
  return { scheduledBackoff: scheduled, testAdvancedBackoffOnly: true, observed: await http!.read(`capabilities/runs/${runId}`) };
}
async function budgetRows() {
  const rows: Record<string, any[]> = {};
  for (const table of ["provider_budget_opening_balances", "provider_budget_grants", "provider_budget_reservations", "provider_budget_dispatches"])
    rows[table] = (await admin.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=$1`, [tenant])).rows;
  rows.api_rate_limits = (await admin.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key LIKE $1 OR bucket_key LIKE $2 ORDER BY bucket_key,window_started_at",
    [`budget:${tenant}:%`, `budget-reservation:${tenant}:%`])).rows;
  return rows;
}
try {
  await admin.query("UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,activated_at=clock_timestamp() WHERE singleton", [createHash("sha1").update(JSON.stringify(before)).digest("hex")]);
  await admin.query("SET app.test_vertical_mode='explicit'");
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Signed budget fault fixture')", [tenant]);
  await admin.query("SELECT finnor_os.ensure_legacy_authority($1)", [tenant]);
  for (const id of [principal, foreign]) {
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [id, tenant, `${id}@signed-budget.invalid`]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) SELECT $1,$2,id,'{\"kind\":\"tenant\"}'::jsonb FROM finnor_os.employee_roles WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING", [tenant, id]);
  }
  await db.configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: principal, sourceSystem: "verification:signed-budget-faults" });
  http = await browserHttpFixture(admin, tenant, principal, foreign);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert(address && typeof address !== "string"); process.env.FINNOR_PARALLEL_BASE_URL = `http://127.0.0.1:${address.port}`;

  const delayed = await submit("delayed-hold-ack"), delayedWorker = await child(delayed.jobId);
  const observedAcceptance = await until(() => accepted.get(delayed.runId) ?? null);
  const beforeAck = await counts(delayed.runId); assert.equal(beforeAck.debits.length, 1); assert.equal(beforeAck.debits[0].state, "reserved"); assert.equal(beforeAck.settlements.length, 0);
  observedAcceptance.response.end(JSON.stringify({ run_id: observedAcceptance.remoteId, status: "completed" }));
  const delayedExit = await delayedWorker.exited; assert.equal(delayedExit.code, 0, delayedWorker.logs());
  const delayedRead = await http.read(`capabilities/runs/${delayed.runId}`), delayedAfter = await counts(delayed.runId);
  assert.equal(delayedRead.body.run.status, "SUCCEEDED", JSON.stringify(delayedRead)); assert.equal(delayedAfter.debits[0].state, "settled"); assert.equal(delayedAfter.settlements.length, 1);
  assert.equal(delayedAfter.run.deadline_at.toISOString(), delayed.originalDeadline);
  cases.push({ id: "provider-acceptance-delayed-acknowledgement", status: "PASS", ...delayed, beforeAck, after: delayedAfter, readback: delayedRead }); await save("cases.json", cases);

  const killed = await submit("worker-killed-after-reservation"), killedWorker = await child(killed.jobId, "after_reservation_commit");
  await until(() => killedWorker.messages.find(message => message.event === "reservation_committed") ?? null);
  const committed = await counts(killed.runId); assert.equal(committed.debits.length, 1); assert.equal(committed.debits[0].state, "reserved"); assert.equal(committed.outbound.length, 0);
  killedWorker.worker.kill("SIGKILL"); const killedExit = await killedWorker.exited; assert.equal(killedExit.signal, "SIGKILL");
  const killedRecovery = await recover(killed.jobId, killed.runId), killedAfter = await counts(killed.runId);
  assert.equal(killedRecovery.observed.body.run.status, "UNKNOWN"); assert.equal(killedAfter.outbound.length, 0); assert.equal(killedAfter.debits[0].state, "reserved");
  assert.equal(killedAfter.deliveries.length, 2); assert.equal(killedAfter.run.deadline_at.toISOString(), killed.originalDeadline);
  cases.push({ id: "sigkill-after-reservation-before-wire", status: "PASS", ...killed, committed, signal: killedExit.signal, recovery: killedRecovery, after: killedAfter,
    conservativeHold: "The durable checkpoint cannot prove no-send after worker loss; capacity remains reserved." }); await save("cases.json", cases);

  const lost = await submit("accepted-lost-hold-ack"), lostWorker = await child(lost.jobId);
  const acceptedLost = await until(() => accepted.get(lost.runId) ?? null);
  lostWorker.worker.kill("SIGKILL"); const lostExit = await lostWorker.exited; assert.equal(lostExit.signal, "SIGKILL");
  acceptedLost.response.destroy();
  const lostRecovery = await recover(lost.jobId, lost.runId), lostAfter = await counts(lost.runId);
  assert.equal(lostRecovery.observed.body.run.status, "UNKNOWN"); assert.equal(lostAfter.debits[0].state, "reserved"); assert.equal(lostAfter.outbound.filter(row => row.method === "POST").length, 1);
  assert.equal(lostAfter.deliveries.length, 2); assert.equal(lostAfter.run.deadline_at.toISOString(), lost.originalDeadline);
  // The provider's own GET evidence identifies the original accepted operation.
  const readback = await fetch(`${process.env.FINNOR_PARALLEL_BASE_URL}/v1/tasks/runs/${acceptedLost.remoteId}`, { headers: { "x-api-key": "signed-budget-local-fixture" } }).then(response => response.json());
  assert.equal(readback.run_id, acceptedLost.remoteId);
  const settlement = { tenantId: tenant, attemptId: lostAfter.attempts[0].attempt_id, evidenceKey: `provider-readback:${acceptedLost.remoteId}`, disposition: "accepted" as const,
    providers: ["parallel"], evidence: { providerRequestId: readback.run_id, providerReadback: readback, actualMoney: null, reconciliation: "ORIGINAL_ATTEMPT_PROVIDER_READBACK" } };
  await db.withTenant(tenant, connection => settleProviderBudgetTx(connection, settlement));
  await db.withTenant(tenant, connection => settleProviderBudgetTx(connection, settlement));
  const reconciled = await counts(lost.runId); assert.equal(reconciled.debits[0].state, "settled"); assert.equal(reconciled.settlements.length, 1);
  cases.push({ id: "sigkill-after-provider-acceptance-before-ack", status: "PASS", ...lost, signal: lostExit.signal, recovery: lostRecovery, beforeReconciliation: lostAfter, readback, after: reconciled }); await save("cases.json", cases);

  const today = new Date().toISOString().slice(0, 10), deadline = new Date(`${today}T00:00:10.000Z`);
  assert(deadline.getTime() < Date.now(), "Run this historical rollover fixture after 00:00:10 UTC");
  const prior = await submit("original-prior-UTC-day-rehydration", deadline);
  const acceptedDay = new Date(deadline.getTime() - prior.input.timeoutMs).toISOString().slice(0, 10);
  // Rehydrate the original durable previous-day cut, then execute its real
  // recovery handler today. This does not pretend that the wall clock advanced.
  const original = (await admin.query("UPDATE finnor_os.capability_runs SET remote_state=jsonb_build_object('provider','parallel','phase','dispatching','requestDigest',request_digest) WHERE id=$1 RETURNING request_digest", [prior.runId])).rows[0];
  await db.withTenant(tenant, connection => reserveProviderBudgetsTx(connection, { tenantId: tenant, attemptId: `historical:${prior.runId}`, ownerKind: "capability_run", ownerId: prior.runId,
    acceptedDay, provider: "parallel", operation: `parallel_task:${prior.runId}`, requestDigest: original.request_digest, evidence: { qualification: "REHYDRATED_ORIGINAL_PRIOR_DAY_CUT" },
    budgets: [{ provider: "parallel", metric: "capability_submissions", unit: "submissions", reservationKey: prior.runId, quantity: 1, cap: 100 }] }));
  const previousWorker = await child(prior.jobId), previousExit = await previousWorker.exited; assert.equal(previousExit.code, 0, previousWorker.logs());
  const previousRead = await http.read(`capabilities/runs/${prior.runId}`), previousAfter = await counts(prior.runId);
  assert.equal(previousRead.body.run.status, "UNKNOWN"); assert.equal(previousAfter.debits[0].accepted_day, acceptedDay); assert.equal(previousAfter.debits[0].state, "reserved");
  assert.equal(previousAfter.run.deadline_at.toISOString(), deadline.toISOString()); assert.equal(previousAfter.outbound.length, 0);
  cases.push({ id: "prior-UTC-day-rehydration-through-real-handler", status: "PASS", ...prior, acceptedDay, originalDeadline: deadline.toISOString(), readback: previousRead, after: previousAfter,
    qualification: "A stored prior-day accepted cut is rehydrated; no real-time midnight passage is claimed." }); await save("cases.json", cases);

  // A real signed admission and queue worker must make progress from an
  // unheld grant while another connection owns the daily lock and one grant.
  // The fleet flag is enabled only after every earlier worker has exited.
  process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS = "1";
  const seed = await submit("disjoint-progress-seed"), seedWorker = await child(seed.jobId), seedExit = await seedWorker.exited;
  assert.equal(seedExit.code, 0, seedWorker.logs());
  const seedRead = await http.read(`capabilities/runs/${seed.runId}`), seedAfter = await counts(seed.runId);
  assert.equal(seedRead.body.run.status, "SUCCEEDED"); assert.equal(seedAfter.run.deadline_at.toISOString(), seed.originalDeadline);
  const beforeLocks = await budgetRows(), progressDay = new Date(Date.parse(seed.originalDeadline) - seed.input.timeoutMs).toISOString().slice(0, 10);
  const dailyBucket = `budget:${tenant}:parallel:capability_submissions:${progressDay}`;
  const beforeDaily = beforeLocks.api_rate_limits.find(row => row.bucket_key === dailyBucket); assert(beforeDaily);
  const spare = beforeLocks.provider_budget_grants.filter(row => row.provider === "parallel" && Number(row.remaining) > 0);
  assert(spare.length > 1, "The seed must establish more than one disjoint free grant");
  const locker = new pg.Client({ connectionString: `postgres://finnor:finnor@127.0.0.1:${database.port}/finnor` }); await locker.connect();
  const locks: Record<string, any> = { dailyBucket, acquiredAt: null, releaseStartedAt: null, releasedAt: null };
  let progressCase: Record<string, any> | null = null;
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [dailyBucket]);
    locks.heldCounter = (await locker.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key=$1 AND window_started_at=($2::date::timestamp AT TIME ZONE 'UTC') FOR UPDATE", [dailyBucket, progressDay])).rows[0];
    locks.heldGrant = (await locker.query("SELECT * FROM finnor_os.provider_budget_grants WHERE tenant_id=$1 AND provider='parallel' AND accepted_day=$2::date AND cap=100 AND remaining>0 ORDER BY id FOR UPDATE LIMIT 1", [tenant, progressDay])).rows[0];
    assert(locks.heldCounter && locks.heldGrant);
    const acquired = (await locker.query("SELECT pg_backend_pid() AS pid,clock_timestamp() AS at")).rows[0];
    locks.backendPid = acquired.pid; locks.acquiredAt = acquired.at.toISOString();
    locks.observedDuring = (await admin.query("SELECT locktype,relation::regclass::text,mode,granted,classid,objid,objsubid FROM pg_locks WHERE pid=$1 ORDER BY locktype,relation,mode", [acquired.pid])).rows;
    assert(locks.observedDuring.some((row: any) => row.locktype === "advisory" && row.granted));
    const progress = await submit("disjoint-progress-worker"), progressWorker = await child(progress.jobId);
    const wire = await until(() => providerJournal.find(row => row.method === "POST" && row.ownerRunId === progress.runId) ?? null, 20_000);
    assert(new Date(wire.at).getTime() >= Date.parse(locks.acquiredAt));
    const progressExit = await Promise.race([progressWorker.exited, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("SIGNED_DISJOINT_PROGRESS_WORKER_TIMEOUT")), 20_000); timer.unref(); })]);
    assert.equal(progressExit.code, 0, progressWorker.logs());
    const readback = await http.read(`capabilities/runs/${progress.runId}`), after = await counts(progress.runId), whileLocked = await budgetRows();
    assert.equal(readback.body.run.status, "SUCCEEDED", JSON.stringify(readback)); assert.equal(after.run.deadline_at.toISOString(), progress.originalDeadline);
    assert.equal(after.attempts.length, 1); assert.equal(after.debits.length, 1); assert.equal(after.deliveries.length, 1);
    assert.notEqual(after.debits[0].grant_id, locks.heldGrant.id); assert.equal(after.debits[0].state, "settled");
    assert.equal(whileLocked.api_rate_limits.find(row => row.bucket_key === dailyBucket)?.count, beforeDaily.count);
    const free = (rows: any[]) => rows.reduce((sum, row) => sum + Number(row.remaining), 0);
    assert.equal(free(whileLocked.provider_budget_grants), free(beforeLocks.provider_budget_grants) - 1);
    assert.deepEqual(whileLocked.provider_budget_grants.find(row => row.id === locks.heldGrant.id), beforeLocks.provider_budget_grants.find(row => row.id === locks.heldGrant.id));
    const committed = (await admin.query("SELECT attempt_id,pg_xact_commit_timestamp(xmin) AS committed_at FROM finnor_os.provider_budget_dispatches WHERE tenant_id=$1 AND owner_id=$2", [tenant, progress.runId])).rows;
    assert.equal(committed.length, 1); assert(committed[0].committed_at);
    progressCase = { id: "disjoint-grants-progress-through-signed-worker", status: "PASS", ...progress, after, readback, beforeLocks, whileLocked, committed, locks,
      seed: { ...seed, after: seedAfter, readback: seedRead },
      qualification: "Actual signed intake and queue worker consumed an unheld disjoint grant while the daily advisory lock, daily counter row and a different grant were held; no quota or deadline changed." };
  } finally {
    locks.releaseStartedAt = new Date().toISOString();
    await locker.query("ROLLBACK"); locks.releasedAt = new Date().toISOString(); await locker.end();
  }
  assert(progressCase);
  assert(Date.parse(progressCase.committed[0].committed_at) < Date.parse(locks.releaseStartedAt));
  progressCase.afterRelease = await budgetRows();
  assert.equal(progressCase.afterRelease.api_rate_limits.find((row: any) => row.bucket_key === dailyBucket)?.count, beforeDaily.count);
  cases.push(progressCase); await save("cases.json", cases);

  const invalid = await http.request("capabilities/runs", delayed.input, "invalid"), denied = await http.read(`capabilities/runs/${delayed.runId}`, "other");
  assert.equal(invalid.status, 401); assert.equal(denied.status, 404); await save("authority.json", { invalid, denied, authObserved: http.observed });
} catch (error) { failure = error; await save("failure.json", { error: String(error), stack: (error as Error)?.stack }); }
finally {
  for (const worker of children) if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  await save("provider-journal.json", providerJournal);
  for (const table of ["provider_budget_opening_balances", "provider_budget_dispatches", "provider_budget_reservations", "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants", "jobs", "job_delivery_attempts", "capability_runs", "capability_run_events"])
    await save(`${table}.json`, (await admin.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=$1`, [tenant])).rows);
  await save("api_rate_limits.json", (await admin.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key LIKE $1 OR bucket_key LIKE $2 ORDER BY bucket_key,window_started_at",
    [`budget:${tenant}:%`, `budget-reservation:${tenant}:%`])).rows);
  const after = await cut();
  await save("result.json", { schema: "finnor.signed-budget-faults.v1", status: failure ? "FAIL" : "PASS", cases: cases.map(row => ({ id: row.id, status: row.status })),
    before, after, sourcesUnchanged: JSON.stringify(before) === JSON.stringify(after), revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    sourceTreeQualification: "New recovery implementation; this is a fresh run, not the lost source cut.", tenant, principal, foreign,
    providerRequests: providerJournal.length, providerCreates: providerJournal.filter(row => row.method === "POST").length, providerReads: providerJournal.filter(row => row.method === "GET").length,
    money: "Provider charge evidence absent; money remains unknown.", retries: "All wire requests and queue delivery attempts exported separately.",
    limits: { workerCount: 1, leaseSeconds: 3, requestDeadlineMs: 60000, submissionCap: 100, disjointGrants: "First four scenarios central; final seed and progress admissions use disjoint grants after prior workers exit." },
    qualification: "Real signed API and worker handlers, actual PostgreSQL and SIGKILL; local HTTP provider fixture. Recovery backoff made eligible after real lease expiry without extending business deadlines." });
  await http?.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await database.stop();
}
process.exit(failure ? 1 : 0);
