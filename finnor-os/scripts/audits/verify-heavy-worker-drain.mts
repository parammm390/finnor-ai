import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { COMPUTE_CUTOVER_EPOCH, PRODUCTION_JOB_CONTRACTS, type WorkloadClass } from "../../packages/db/compute-contract";
import { seed, SEED_TENANT_ID } from "../../packages/db/seed";
import { heavyJobLoaders } from "../../apps/worker/src/heavy-job-handlers";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";

const argument = process.argv.indexOf("--out");
const destination = process.argv[argument + 1];
assert(argument >= 0 && destination, "--out requires an external evidence directory");
const root = resolve(import.meta.dirname, "../../..");
const backend = resolve(root, "finnor-os");
const output = resolve(destination);
const compiled = process.argv.includes("--compiled");
const outside = relative(root, output);
assert(outside.startsWith("../") || isAbsolute(outside), "Evidence directory must be outside the checkout");
await mkdir(output, { recursive: true });
process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE = "1";
const database = await createNativeOwnerDatabase();
const admin: pg.Client = database.admin;
const children = new Set<ChildProcess>();
const results: { check: string; observed: unknown }[] = [];
const release = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const sources = [
  "apps/worker/src/index.ts", "apps/worker/src/startup.ts", "apps/worker/src/task-identity.ts",
  "apps/worker/src/heavy-drain.ts", "apps/worker/src/heavy-job-handlers.ts", "apps/worker/src/queue.ts",
  "apps/worker/src/handlers/purge-retention.ts", "scripts/audits/verify-heavy-worker-drain.mts",
  "apps/worker/src/bounded-entry.ts", "scripts/release/build-bounded-worker.mjs",
];
const hashes = Object.fromEntries(await Promise.all(sources.map(async path =>
  [path, createHash("sha256").update(await readFile(resolve(backend, path))).digest("hex")])));
let failure: string | undefined;

function worker(label: string, args: string[], workload = "HEAVY", preload?: string) {
  const instance = `heavy-drain-proof:` + label;
  const begin = performance.now();
  const child = spawn(process.execPath, [
    ...(compiled ? [] : ["--import=tsx"]), ...(preload ? ["--import", preload] : []),
    compiled ? "apps/worker/dist/bounded-runtime/worker.js" : "apps/worker/src/index.ts", ...args,
  ], {
    cwd: backend,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: resolve(output, "empty.env"),
      DATABASE_URL: database.workerUrl,
      NODE_ENV: "test",
      FINNOR_ENVIRONMENT: "staging",
      FINNOR_WORKLOAD_CLASS: workload,
      FINNOR_WORKER_INSTANCE_ID: instance,
      FINNOR_RELEASE_SOURCE: "github-actions",
      FINNOR_COMMIT_SHA: release,
      FINNOR_BUILD_ID: "heavy-drain-proof",
      FINNOR_VERSION: "0.1.0+heavy-drain-proof",
      SECRETS_PROVIDER: "env",
      WORKER_JOB_LEASE_SECONDS: "3",
      WORKER_CONCURRENCY: "1",
      LOG_LEVEL: "info",
    },
  });
  children.add(child);
  let log = "";
  child.stdout?.on("data", (chunk: Buffer) => { log += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { log += chunk.toString(); });
  const done = new Promise<{ code: number | null; signal: string | null; durationMs: number }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      children.delete(child);
      resolve({ code, signal, durationMs: Math.round(performance.now() - begin) });
    });
  });
  return {
    child, instance,
    async observe() {
      const timeout = setTimeout(() => { child.kill("SIGKILL"); }, 15_000);
      try { return await done; }
      finally { clearTimeout(timeout); await writeFile(resolve(output, label + ".log"), log); }
    },
  };
}

async function enqueue(type: "purge_retention" | "process_instruction", afterMs = 0) {
  const key = "heavy-drain-proof:" + randomUUID();
  await database.db.enqueueJobAt(type, { tenantId: SEED_TENANT_ID }, new Date(Date.now() + afterMs), key);
  return key;
}

async function seedRetentionRecord(ageDays: number): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO finnor_os.llm_calls(id,tenant_id,purpose,provider,model,status,input_tokens,output_tokens,created_at)
     VALUES ($1,$2,'fixture','fixture','fixture','completed',10,5,now()-make_interval(days => $3))`,
    [id, SEED_TENANT_ID, ageDays],
  );
  return id;
}

async function retainedRecordIds(): Promise<string[]> {
  const { rows } = await admin.query<{ id: string }>(
    "SELECT id FROM finnor_os.llm_calls WHERE tenant_id=$1 ORDER BY id", [SEED_TENANT_ID],
  );
  return rows.map((row) => row.id);
}

async function jobs(keys: string[]) {
  const { rows } = await admin.query<{
    status: string; fence: number; worker: string | null; outcomes: string[];
  }>(`SELECT j.status,j.claim_fence::int AS fence,j.lease_owner AS worker,
             ARRAY(SELECT outcome FROM finnor_os.job_delivery_attempts a WHERE a.job_id=j.id ORDER BY a.claim_fence) AS outcomes
          FROM finnor_os.jobs j WHERE j.idempotency_key=ANY($1::text[])`, [keys]);
  assert.equal(rows.length, keys.length);
  return rows;
}

async function job(key: string) {
  const [row] = await jobs([key]);
  assert(row, key);
  return row;
}

async function waitFor(check: () => Promise<boolean>) {
  const deadline = performance.now() + 10_000;
  do {
    if (await check()) return;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error("Timed out awaiting the fixture database transition");
}

const drain = ["--drain-heavy"];
const adminUrl = "postgres://finnor:finnor@127.0.0.1:" + database.port + "/finnor";

async function signalDuringRetention(label: string, jobKey: string, signal: "SIGTERM" | "SIGKILL") {
  // Supply a due record so the handler reaches the delete behind the fixture lock.
  const expiredRecord = await seedRetentionRecord(365);
  const blocker = new pg.Client({ connectionString: adminUrl });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE finnor_os.llm_calls IN SHARE MODE");
    const active = worker(label, drain);
    await waitFor(async () => {
      const state = await job(jobKey);
      const blocked = await admin.query(`SELECT 1 FROM pg_stat_activity
         WHERE usename='finnor_worker' AND wait_event_type='Lock'
           AND query LIKE 'DELETE FROM llm_calls WHERE%'`);
      return state.worker === active.instance && state.outcomes[0] === "running" && blocked.rowCount === 1;
    });
    assert(active.child.kill(signal));
    return { ...active, expiredRecord };
  } finally {
    await blocker.end();
  }
}

try {
  assert.deepEqual(heavyJobLoaders.map(([type]) => type).sort(),
    Object.entries(PRODUCTION_JOB_CONTRACTS)
      .filter(([, contract]) => contract.allowedClasses.some((workload: WorkloadClass) => workload === "HEAVY"))
      .map(([type]) => type).sort(), "Bounded registration must cover every HEAVY job");
  if (compiled) {
    const bindings = execFileSync(process.execPath, ["-e", `
      const { heavyJobLoaders } = require("./apps/worker/dist/bounded-runtime/worker.js");
      Promise.all(heavyJobLoaders.map(async ([type, load]) => [type, typeof await load()]))
        .then(values => console.log(JSON.stringify(values)))
        .catch(error => { console.error(error); process.exitCode = 1; });
    `], {
      cwd: backend, encoding: "utf8", timeout: 15_000,
      env: { PATH: process.env.PATH, NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", SECRETS_PROVIDER: "env" },
    });
    assert.deepEqual(JSON.parse(bindings), heavyJobLoaders.map(([type]) => [type, "function"]));
    results.push({ check: "installed runtime resolves every HEAVY handler binding", observed: JSON.parse(bindings) });
  }
  await writeFile(resolve(output, "empty.env"), "", { mode: 0o600 });
  await seed(adminUrl);
  const { rows: [metadata] } = await database.db.getPool().query("SELECT current_user AS role,version() AS postgres_version");
  assert.equal(metadata.role, "finnor_worker");
  await admin.query(`UPDATE finnor_os.compute_plane_cutover
    SET state='authoritative',accepted_job_epoch=$1,minimum_claim_epoch=$1,
        enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$2,
        activated_at=clock_timestamp() WHERE singleton=true`, [COMPUTE_CUTOVER_EPOCH, release]);
  results.push({ check: "fixture", observed: metadata });

  const idle = await worker("idle", drain).observe();
  assert.equal(idle.code, 0, "Empty HEAVY invocation should exit without a termination signal");
  assert.equal(idle.signal, null);
  results.push({ check: "idle exits", observed: idle });

  const rejected = await worker("wrong-class", drain, "INTERACTIVE").observe();
  assert.equal(rejected.code, 1);
  assert.match(await readFile(resolve(output, "wrong-class.log"), "utf8"), /requires a HEAVY worker in staging/);
  results.push({ check: "wrong class refused", observed: rejected });

  const future = await enqueue("purge_retention", 3_600_000);
  const interactive = await enqueue("process_instruction");
  await seedRetentionRecord(365);
  const freshRecord = await seedRetentionRecord(0);
  const due = await enqueue("purge_retention");
  const completed = await worker("eligible", drain).observe();
  assert.equal(completed.code, 0);
  assert.deepEqual((await job(due)).outcomes, ["completed"]);
  assert.equal((await job(due)).status, "completed");
  assert.deepEqual(await retainedRecordIds(), [freshRecord]);
  for (const key of [future, interactive]) assert.deepEqual(await job(key), { status: "queued", fence: 0, worker: null, outcomes: [] });
  results.push({ check: "registered retention handler, lane and due-time isolation", observed: { completed, due: await job(due) } });

  const shuttingDown = await enqueue("purge_retention");
  const draining = await signalDuringRetention("graceful-drain", shuttingDown, "SIGTERM");
  const finished = await draining.observe();
  assert.equal(finished.code, 0);
  const closedJob = await job(shuttingDown);
  assert.deepEqual(closedJob, { status: "completed", fence: 1, worker: null, outcomes: ["completed"] });
  assert.deepEqual(await retainedRecordIds(), [freshRecord]);
  results.push({ check: "termination drains the in-flight handler", observed: { finished, job: closedJob } });

  const interrupted = await enqueue("purge_retention");
  const killed = await signalDuringRetention("interrupted", interrupted, "SIGKILL");
  assert.equal((await killed.observe()).signal, "SIGKILL");
  assert.deepEqual(await retainedRecordIds(), [freshRecord, killed.expiredRecord].sort());
  await waitFor(async () => {
    const expired = await admin.query("SELECT 1 FROM finnor_os.jobs WHERE idempotency_key=$1 AND lease_expires_at<=clock_timestamp()", [interrupted]);
    return expired.rowCount === 1;
  });
  const recovery = await worker("recovery", drain).observe();
  assert.equal(recovery.code, 0);
  const recovered = await job(interrupted);
  assert.deepEqual(recovered, { status: "queued", fence: 1, worker: null, outcomes: ["lease_lost"] });
  // Advance the fixture's retry eligibility without shortening the runtime retry policy.
  await admin.query("UPDATE finnor_os.jobs SET run_at=clock_timestamp() WHERE idempotency_key=$1", [interrupted]);
  assert.equal((await worker("successor", drain).observe()).code, 0);
  const resumed = await job(interrupted);
  assert.deepEqual(resumed, { status: "completed", fence: 2, worker: null, outcomes: ["lease_lost", "completed"] });
  assert.deepEqual(await retainedRecordIds(), [freshRecord]);
  results.push({ check: "recover physical process loss through the durable lease", observed: { recovery, recovered, resumed } });

  const backlog: string[] = [];
  for (let i = 0; i < 17; i += 1) backlog.push(await enqueue("purge_retention"));
  assert.equal((await worker("full-batch", drain).observe()).code, 0);
  const states = await jobs(backlog);
  const left = states.filter(({ status }) => status === "queued");
  assert.equal(left.length, 1);
  assert.deepEqual(left[0], { status: "queued", fence: 0, worker: null, outcomes: [] });
  assert.equal(states.filter(({ status, outcomes }) => status === "completed" && outcomes.length === 1 && outcomes[0] === "completed").length, 16);
  assert.equal((await worker("next-batch", drain).observe()).code, 0);
  const after = await jobs(backlog);
  assert(after.every(({ status, fence, outcomes }) => status === "completed" && fence === 1 && outcomes.length === 1 && outcomes[0] === "completed"));
  results.push({ check: "batch limit leaves remaining work durable", observed: { firstRunCompleted: 16, firstRunQueued: 1, nextRunCompleted: 1 } });

  // Hold the real retention module's evaluation after a claim so the test
  // can expire ownership before its first business query.
  const loadId = randomUUID();
  const loading = resolve(output, "retention-loading-" + loadId);
  const releaseLoad = resolve(output, "release-retention-load-" + loadId);
  const preload = resolve(output, "hold-retention-import.mjs");
  const gate = [
    'const { access, writeFile } = await import("node:fs/promises");',
    'const { setTimeout: waitForGate } = await import("node:timers/promises");',
    `await writeFile(${JSON.stringify(loading)}, "");`,
    'let gateOpened = false;',
    'for (let attempt = 0; attempt < 400 && !gateOpened; attempt++) {',
    `  gateOpened = await access(${JSON.stringify(releaseLoad)}).then(() => true, () => false);`,
    '  if (!gateOpened) await waitForGate(25);',
    '}',
    'if (!gateOpened) throw new Error("Retention import gate was never released");',
  ].join("\n");
  const compiledGate = `
    (() => {
      const { existsSync, writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(loading)}, "");
      const waiter = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + 10_000;
      while (!existsSync(${JSON.stringify(releaseLoad)})) {
        if (performance.now() >= deadline) throw new Error("Retention import gate was never released");
        Atomics.wait(waiter, 0, 0, 25);
      }
    })();
  `;
  await writeFile(preload, `
    import Module, { registerHooks } from "node:module";
    const compile = Module.prototype._compile;
    Module.prototype._compile = function (source, filename, ...args) {
      if (/\\/bounded-runtime\\/purge-retention-[^/]+\\.js$/.test(filename)) {
        source = ${JSON.stringify(compiledGate)} + source;
      }
      return compile.call(this, source, filename, ...args);
    };
    registerHooks({ load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.endsWith("/handlers/purge-retention.ts")) return result;
      return { ...result, source: ${JSON.stringify(gate + "\n")} + String(result.source) };
    } });
  `);
  const leftIntact = randomUUID();
  await admin.query(`INSERT INTO finnor_os.llm_calls(id,tenant_id,purpose,provider,model,status,input_tokens,output_tokens,created_at)
    VALUES ($1,$2,'fixture','fixture','fixture','completed',10,5,now()-interval '365 days')`, [leftIntact, SEED_TENANT_ID]);
  const lostDuringLoad = await enqueue("purge_retention");
  const loadingWorker = worker("lost-during-load", drain, "HEAVY", preload);
  await waitFor(async () => {
    const ready = await readFile(loading).then(() => true, () => false);
    return ready && (await job(lostDuringLoad)).worker === loadingWorker.instance;
  });
  assert.equal((await admin.query(`UPDATE finnor_os.jobs SET lease_expires_at=clock_timestamp()-interval '1 second'
    WHERE idempotency_key=$1 AND status='running' AND lease_owner=$2`, [lostDuringLoad, loadingWorker.instance])).rowCount, 1);
  await writeFile(releaseLoad, "");
  assert.equal((await loadingWorker.observe()).code, 0);
  assert.equal((await admin.query("SELECT 1 FROM finnor_os.llm_calls WHERE id=$1", [leftIntact])).rowCount, 1);
  assert.deepEqual((await job(lostDuringLoad)).outcomes, ["running"]);
  assert.equal((await worker("recover-load-loss", drain).observe()).code, 0);
  assert.deepEqual(await job(lostDuringLoad), { status: "queued", fence: 1, worker: null, outcomes: ["lease_lost"] });
  results.push({ check: "retention never dispatches after ownership expires during module loading",
    observed: { recordSurvived: true, job: await job(lostDuringLoad) } });
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
  throw error;
} finally {
  for (const child of children) child.kill("SIGKILL");
  await database.stop();
  await writeFile(resolve(output, "result.json"), JSON.stringify({
    status: failure ? "FAIL" : "PASS", release, hashes, results, failure,
    entry: compiled ? "apps/worker/dist/bounded-runtime/worker.js" : "apps/worker/src/index.ts",
    rerun: "From finnor-os: node --import=tsx scripts/audits/verify-heavy-worker-drain.mts --out <external directory>",
    scope: "Production HEAVY worker entrypoint, restricted worker role, disposable PostgreSQL and synthetic retention inputs.",
  }, null, 2) + "\n");
}
