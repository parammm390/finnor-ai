import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

if (process.argv[2] === "--wake-worker") {
  const target = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/event_fabric");
  assert.equal(process.env.NODE_ENV, "test");
  const [{ JobQueue }, { runObjectiveIteration }, { PRODUCTION_JOB_CONTRACTS }, { closePool, getPool }] = await Promise.all([
    import("../../apps/worker/src/queue"),
    import("../../apps/worker/src/handlers/run-objective-iteration"),
    import("../../apps/worker/src/job-contracts"),
    import("@finnor/db"),
  ]);
  const state = (await getPool().query("SELECT state FROM finnor_os.compute_plane_cutover WHERE singleton")).rows[0]?.state;
  const queue = new JobQueue(`event-fabric-restart:${process.pid}`, 300, state === "authoritative" ? "INTERACTIVE" : null);
  queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
  try { assert.equal(await queue.tick(), true, "the fresh worker must claim the committed wake job"); }
  finally { await closePool(); }
  console.log(JSON.stringify({ workerPid: process.pid }));
  process.exit(0);
}

const output = resolve(process.argv[2] ?? "../test-results/event-fabric");
const cases = Number(process.env.EVENT_FABRIC_CASES ?? 32);
const clients = 8;
const eventType = "voice.call_completed";
const scope = new AsyncLocalStorage<string>();
const log: string[] = [];
const querySamples = new Map<string, { text: string; values: unknown[] }>();
const inTransactionPlans = new Map<string, unknown>();
const traces: Array<{ name: string; pid: number; started: number; finished: number; sql: string; rows: number; waitUs: number | null }> = [];
const directory = await mkdtemp(join(tmpdir(), "finnor-event-fabric-"));
const password = randomBytes(20).toString("hex");
const secret = randomBytes(32).toString("hex");
const port = Number(process.env.EVENT_FABRIC_PG_PORT ?? 55446);
const postgres = new EmbeddedPostgres({
  databaseDir: directory, user: "fabric_admin", password, port, persistent: true,
  postgresFlags: ["-c", "track_commit_timestamp=on", "-c", "log_lock_waits=on", "-c", "deadlock_timeout=1ms",
    "-c", "log_line_prefix=%m [%p] "],
  onLog: line => { if (/lock|deadlock/i.test(line)) log.push(line); },
});
const database = `postgres://fabric_admin:${password}@127.0.0.1:${port}/event_fabric`;
const admin = new pg.Client({ connectionString: database });
Object.assign(process.env, {
  NODE_ENV: "test", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", DATABASE_URL: database,
  SECRETS_PROVIDER: "env", ALLOW_PLAINTEXT_ENV_SECRETS: "1", AUTH_DEV_BYPASS: "0",
  COMMUNICATIONS_BINDING: "vapi", VAPI_API_KEY: "disposable-key", VAPI_PHONE_NUMBER_ID: "disposable-line",
  VAPI_ASSISTANT_ID: "disposable-assistant", VAPI_WEBHOOK_SECRET: secret,
  RATE_LIMIT_IP_PER_MINUTE: "100000", RATE_LIMIT_PER_MINUTE: "100000",
});

const originalQuery = pg.Client.prototype.query;
// Keep production SQL and its actual lock modes. The local database wrapper measures
// blocked advisory acquisition inside PostgreSQL, including waits below log_lock_waits.
Object.defineProperty(pg.Client.prototype, "query", {
  value: function (this: pg.Client & { processID: number }, ...args: unknown[]) {
    const name = scope.getStore();
    const config = args[0];
    const text = typeof config === "string" ? config :
      config && typeof config === "object" && "text" in config && typeof config.text === "string" ? config.text : null;
    if (!name || !text || args.some(value => typeof value === "function")) return Reflect.apply(originalQuery, this, args);
    const values = Array.isArray(args[1]) ? args[1] : [];
    const lock = /^SELECT pg_advisory_xact_lock(_shared)?\(/i.exec(text);
    const actualSql = lock ? text.replace(/pg_advisory_xact_lock(_shared)?/i, lock[1] ? "fabric_probe.share" : "fabric_probe.exclusive") : text;
    const statement = typeof config === "string" ? actualSql : { ...Object(config), text: actualSql };
    const candidate = /^select\s/i.test(text) && /from\s+(?:"finnor_os"\.)?"integration_events"\s/i.test(text) && /order by/i.test(text);
    const waitCandidates = /^select\s/i.test(text) && /from\s+(?:"finnor_os"\.)?"work_event_waits"\s/i.test(text) && /order by/i.test(text);
    const sample = `${name.split(":").slice(0, 2).join(":")}:${text}`;
    const run = () => Reflect.apply(originalQuery, this, [statement, ...args.slice(1)]);
    const diagnostic = process.env.EVENT_FABRIC_EXPLAIN_IN_TX === "1" && (candidate || waitCandidates) && !inTransactionPlans.has(sample);
    const start = performance.now();
    const actual = diagnostic ? (async () => {
      inTransactionPlans.set(sample, null);
      const explained = await Reflect.apply(originalQuery, this, ["EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + text, values]);
      inTransactionPlans.set(sample, explained.rows[0]?.["QUERY PLAN"]);
      return run();
    })() : run();
    return actual.then((result: pg.QueryResult) => {
      const label = lock ? text.includes("v3-material-cut:") ? "material" : lock[1] ? "event/shared" : "event/exclusive"
        : text.startsWith("ROLLBACK TO") ? text : text === "COMMIT" || text === "ROLLBACK" ? text
          : candidate ? "event candidates" : /^select\s/i.test(text) && /from\s+(?:"finnor_os"\.)?"work_event_waits"\s/i.test(text)
            ? "wait candidates" : text.split(/\s+/)[0]!.toUpperCase();
      if (candidate && !querySamples.has(`${name.split(":")[1]}:${text}`)) {
        querySamples.set(`${name.split(":")[1]}:${text}`, { text, values });
      }
      traces.push({ name, pid: this.processID, started: start, finished: performance.now(), sql: label,
        rows: result.rowCount ?? 0, waitUs: lock ? Number(Object.values(result.rows[0] ?? {})[0] ?? 0) : null });
      return result;
    });
  },
});

const immutableCut = `2026-01-02T10:00:00.000Z`;
const cutoff = Date.parse(immutableCut);
const past = (offset: number) => new Date(cutoff + offset);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Profile = "history" | "independent" | "shared";
type Fixture = { tenantId: string; actorId: string; phone: string; profile: Profile; items: Array<{ workId: string; loopId: string; stepId: string }> };

async function fixture(profile: Profile): Promise<Fixture> {
  const tenantId = randomUUID(), actorId = randomUUID(), phone = `fabric-${tenantId}`;
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES ($1,$2)", [tenantId, `Event fabric ${profile}`]);
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES ($1,$2,$3,'owner')", [actorId, tenantId, `${actorId}@replay.invalid`]);
  await admin.query("INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by) VALUES($1,'none','event-fabric-replay',$2)", [tenantId, actorId]);
  await admin.query("INSERT INTO finnor_os.tenant_phone_numbers(tenant_id,phone_number,vapi_phone_number_id) VALUES($1,$2,$2)", [tenantId, phone]);
  process.env.FINNOR_LEGACY_CREDENTIAL_TENANT_IDS = tenantId;
  const items = Array.from({ length: cases }, () => ({ workId: randomUUID(), loopId: randomUUID(), stepId: randomUUID() }));
  const rows = JSON.stringify(items);
  const itemRows = `jsonb_to_recordset($1::jsonb) AS i("workId" uuid,"loopId" uuid,"stepId" uuid)`;
  await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,execution_model,created_by)
    SELECT "workId",$2,'waiting','console','Wait for the exact voice observation','objective',$3 FROM ${itemRows}`, [rows, tenantId, actorId]);
  await admin.query(`INSERT INTO finnor_os.work_objective_loops(id,tenant_id,work_id,objective,state,step_count,initial_channel,created_by,success_condition)
    SELECT "loopId",$2,"workId",'Await an exact signed observation','waiting',1,'console',$3,
      '{"version":1,"statement":"Observe the exact signed event","mode":"all","source":"explicit",
        "criteria":[{"kind":"matched_wait","minimumCount":1,"eventType":"voice.call_completed"}]}'::jsonb
    FROM ${itemRows}`, [rows, tenantId, actorId]);
  await admin.query(`INSERT INTO finnor_os.work_objective_steps(id,tenant_id,objective_loop_id,work_id,step_number,idempotency_key)
    SELECT "stepId",$2,"loopId","workId",1,'wait:'||"workId" FROM ${itemRows}`, [rows, tenantId]);
  // Generate committed source history once, before the measured workload. All
  // profiles have the same offered volume, payload and source; only the keys differ.
  await admin.query(`INSERT INTO finnor_os.integration_events(tenant_id,source,source_event_id,event_type,provider,
      provider_conversation_id,correlation_id,occurred_at,payload,status)
    SELECT $1,'fixture-history','history:'||i,$3,'vapi',
      CASE WHEN $5 AND i % 2 = 0 THEN $6 ELSE 'unrelated:'||i END,
      'vapi:unrelated:'||i,
      $4::timestamptz - CASE WHEN $5 AND i % 2=0 THEN interval '10 minutes' ELSE interval '2 seconds' END,
      jsonb_build_object('transcriptExcerpt',(SELECT string_agg(md5(i::text||':'||j::text),'') FROM generate_series(1,116) j)),
      'unmatched'
    FROM generate_series(1,$2::int) i`, [tenantId, cases * 100, eventType, past(0), profile === "shared", `${profile}:${tenantId}:shared`]);
  await admin.query("ANALYZE finnor_os.integration_events; ANALYZE finnor_os.work_event_waits");
  return { tenantId, actorId, phone, profile, items };
}

function callId(f: Fixture, index: number) {
  return `${f.profile}:${f.tenantId}:${f.profile === "shared" ? "shared" : index}`;
}

function request(f: Fixture, index: number, when: Date, status = "event", valid = true) {
  const rawBody = JSON.stringify({ message: { type: "end-of-call-report", status, endedAt: when.toISOString(),
    call: { id: callId(f, index), phoneNumberId: f.phone }, transcript: "The signed call completed." } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", valid ? secret : "invalid").update(`${timestamp}.${rawBody}`).digest("hex");
  return new Request("http://127.0.0.1/api/webhooks/vapi", { method: "POST",
    headers: { "content-type": "application/json", "x-vapi-signature": `t=${timestamp},v1=${signature}` }, body: rawBody });
}

async function batch<T>(values: T[], run: (item: T, index: number) => Promise<void>) {
  let cursor = 0;
  await Promise.all(Array.from({ length: clients }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      await run(values[index]!, index);
    }
  }));
}

const runs = [];
let started = false, connected = false;
let close: (() => Promise<void>) | undefined;
try {
  assert(Number.isSafeInteger(cases) && cases >= 4 && cases % 2 === 0);
  await mkdir(output, { recursive: true });
  await postgres.initialise();
  await postgres.start();
  started = true;
  await postgres.createDatabase("event_fabric");
  const { migrate } = await import("../../packages/db/migrate");
  await migrate(database);
  await admin.connect();
  connected = true;
  await admin.query("SET app.test_vertical_mode = 'explicit'");
  await admin.query(`CREATE SCHEMA fabric_probe; GRANT USAGE ON SCHEMA fabric_probe TO finnor_app;
    CREATE FUNCTION fabric_probe.exclusive(k bigint) RETURNS double precision LANGUAGE plpgsql AS $$
    DECLARE s timestamptz;
    BEGIN
      IF pg_try_advisory_xact_lock(k) THEN RETURN 0; END IF;
      s := clock_timestamp(); PERFORM pg_advisory_xact_lock(k);
      RETURN EXTRACT(epoch FROM clock_timestamp()-s)*1000000;
    END $$;
    CREATE FUNCTION fabric_probe.share(k bigint) RETURNS double precision LANGUAGE plpgsql AS $$
    DECLARE s timestamptz;
    BEGIN
      IF pg_try_advisory_xact_lock_shared(k) THEN RETURN 0; END IF;
      s := clock_timestamp(); PERFORM pg_advisory_xact_lock_shared(k);
      RETURN EXTRACT(epoch FROM clock_timestamp()-s)*1000000;
    END $$`);
  const restricted = new URL(database);
  restricted.searchParams.set("options", "-c role=finnor_app");
  process.env.DATABASE_URL = restricted.href;
  const db = await import("@finnor/db");
  close = db.closePool;
  const { POST } = await import("../../apps/api/app/api/webhooks/vapi/route");
  const { processWorkEventWaitDeadlineHandler: deadline } = await import("../../apps/worker/src/handlers/process-work-event-wait-deadline");
  assert.equal((await db.getPool().query("SELECT current_user AS role")).rows[0]?.role, "finnor_app");
  const settings = (await admin.query("SELECT version(), current_setting('shared_buffers') shared_buffers, current_setting('synchronous_commit') synchronous_commit")).rows[0];

  if (process.env.EVENT_FABRIC_CHECKS_ONLY === "1") {
    const f = await fixture("independent");
    await admin.query("UPDATE finnor_os.tenant_vertical_assignments SET vertical_key='private_equity' WHERE tenant_id=$1", [f.tenantId]);
    const actionId = randomUUID();
    const first = f.items[0]!;
    const organization = randomUUID();
    const deal = randomUUID();
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,'fabric-restart','Event Fabric Fixture','other')`, [organization, f.tenantId]);
    await admin.query(`INSERT INTO finnor_os.pe_deals(id,tenant_id,target_organization_id,name,deal_lead_employee_id,
      signed_loi_at,target_closing_at,source_system,created_by)
      VALUES($1,$2,$3,'Event Fabric Fixture',$4::uuid,now(),now()+interval '1 day','event-fabric-replay',$4::uuid::text)`,
    [deal, f.tenantId, organization, f.actorId]);
    await db.withTenant(f.tenantId, connection => db.attachWorkEntityTx(connection, {
      tenantId: f.tenantId, workId: first.workId, entity: { entityType: "pe_deal", entityId: deal },
    }), f.actorId);
    await admin.query(`INSERT INTO finnor_os.work_inputs(tenant_id,work_id,instruction_id,channel,instruction_text,created_by,idempotency_key)
      VALUES($1,$2,$3,'console','Resume the exact waiting Work',$4,'event-fabric-restart')`,
    [f.tenantId, first.workId, randomUUID(), f.actorId]);
    await admin.query(`INSERT INTO finnor_os.domain_actions(id,tenant_id,work_id,action_type,status,initiated_by)
      VALUES($1,$2,$3,'create_task','executing',$4)`, [actionId, f.tenantId, first.workId, f.actorId]);
    const deadlineAt = new Date(Date.now() + 500);
    const earliestAt = new Date(deadlineAt.getTime() - 3000);
    const settlementAt = new Date(deadlineAt.getTime() + db.WORK_EVENT_WAIT_SETTLEMENT_MS);
    const waitIds: string[] = [];
    for (const index of [0, 1, 2, 3]) {
      const item = f.items[index]!;
      const { wait } = await db.withTenant(f.tenantId, connection => db.createWorkEventWaitTx(connection, {
        tenantId: f.tenantId, workId: item.workId, objectiveLoopId: item.loopId, objectiveStepId: item.stepId,
        conditionSummary: "Settle an exact event across the grace boundary", earliestAt, deadlineAt,
        waitFor: index === 3 ? { eventType: "deadline.reached" } : { eventType, correlationId: `vapi:${callId(f, index)}` },
      }), f.actorId);
      waitIds.push(wait.id);
    }
    const result = () => admin.query(`SELECT w.id, w.status, w.expected_event_type, w.domain_action_id,
        e.id AS event_id, c.integration_event_id AS claim_event_id, j.payload->>'wakeEventId' AS job_event_id,
        e.occurred_at, e.source_event_id, e.source, pg_xact_commit_timestamp(e.xmin) AS event_commit,
        c.cause, c.consumed_at, c.job_id, j.status job_state, j.attempts
      FROM finnor_os.work_event_waits w LEFT JOIN finnor_os.work_wake_claims c ON c.wait_id=w.id
      LEFT JOIN finnor_os.integration_events e ON e.id=c.integration_event_id LEFT JOIN finnor_os.jobs j ON j.id=c.job_id
      WHERE w.tenant_id=$1 ORDER BY w.created_at`, [f.tenantId]).then(response => response.rows);
    await deadline({ tenantId: f.tenantId, waitId: waitIds[1] });
    assert.equal((await result()).find(row => row.id === waitIds[1])?.status, "waiting");
    await delay(Math.max(0, deadlineAt.getTime() + 25 - Date.now()));
    const signed = await POST(request(f, 0, deadlineAt));
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), { received: true, duplicate: false, observation: true });
    const duplicate = await POST(request(f, 0, deadlineAt));
    assert.deepEqual(await duplicate.json(), { received: true, duplicate: true });
    const before = (await result()).find(row => row.id === waitIds[0]);
    assert.ok(before && before.status === "satisfied" && before.job_state === "queued" && before.event_commit < settlementAt);

    // A persisted eligible event with no claim exercises the timer's own
    // arbitration path rather than reporting success from the ingestion wake.
    const committedId = randomUUID();
    await admin.query(`INSERT INTO finnor_os.integration_events(id,tenant_id,source,source_event_id,event_type,occurred_at,correlation_id)
      VALUES($1,$2,'committed-before-timer','committed-event',$3,$4,$5)`,
    [committedId, f.tenantId, eventType, deadlineAt, `vapi:${callId(f, 2)}`]);
    const committed = (await admin.query("SELECT pg_xact_commit_timestamp(xmin) AS committed FROM finnor_os.integration_events WHERE id=$1",
      [committedId])).rows[0]?.committed;
    assert.ok(committed < settlementAt);

    // The publisher has committed. Restart with a new OS process and the
    // production queue registration, then read the original claim from SQL.
    await db.closePool();
    await writeFile(join(output, "before-worker.json"), JSON.stringify({ deadlineAt, settlementAt, before, committed }, null, 2) + "\n");
    const workerPassword = randomBytes(20).toString("hex");
    await admin.query(`ALTER ROLE finnor_worker LOGIN PASSWORD '${workerPassword}'`);
    const workerUrl = new URL(database);
    workerUrl.username = "finnor_worker";
    workerUrl.password = workerPassword;
    const worker = await promisify(execFile)(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--wake-worker"],
      { env: { ...process.env, DATABASE_URL: workerUrl.href }, timeout: 45_000, maxBuffer: 2 * 1024 * 1024 });
    const recovered = (await result()).find(row => row.id === waitIds[0]);
    await writeFile(join(output, "worker-readback.json"), JSON.stringify({ stdout: worker.stdout, stderr: worker.stderr,
      recovered, retry: (await admin.query("SELECT status, last_error FROM finnor_os.jobs WHERE id=$1", [before.job_id])).rows }, null, 2) + "\n");
    assert.ok(recovered && recovered.job_id === before.job_id && recovered.job_state === "completed" &&
      recovered.attempts === 1 && recovered.consumed_at);
    const registered = (await result()).find(row => row.expected_event_type === "action.state_changed" && row.domain_action_id === actionId);
    assert.ok(registered && registered.status === "waiting", "the production objective handler must register the exact follow-up wait");

    await delay(Math.max(0, settlementAt.getTime() + 15 - Date.now()));
    for (const index of [1, 2, 3]) await deadline({ tenantId: f.tenantId, waitId: waitIds[index] });
    const late = await POST(request(f, 1, deadlineAt));
    assert.equal(late.status, 200);
    const after = await result();
    for (const row of after.filter(row => waitIds.includes(row.id))) {
      assert.ok(row.event_id);
      assert.equal(row.event_id, row.claim_event_id);
      assert.equal(row.event_id, row.job_event_id);
    }
    assert.equal(after.find(row => row.id === waitIds[1])?.cause, "deadline");
    assert.equal(after.find(row => row.id === waitIds[2])?.source_event_id, "committed-event");
    assert.equal(after.find(row => row.id === waitIds[3])?.cause, "deadline");
    const lateCommit = (await admin.query(`SELECT pg_xact_commit_timestamp(xmin) AS committed FROM finnor_os.integration_events
      WHERE tenant_id=$1 AND source='vapi_core' AND source_event_id=$2`, [f.tenantId, `${callId(f, 1)}:end-of-call-report:event`])).rows[0]?.committed;
    assert.ok(lateCommit > settlementAt);
    await writeFile(join(output, "boundary-readback.json"), JSON.stringify({ deadlineAt, settlementAt, before,
      committed, lateCommit, freshWorker: worker.stdout, after }, null, 2) + "\n");
    console.log("Verified the grace boundary, late redelivery, committed-event arbitration and a restarted registered worker");
  }

  for (const profile of process.env.EVENT_FABRIC_CHECKS_ONLY === "1" ? [] : ["history", "independent", "shared"] as const) {
    const f = await fixture(profile);
    assert.equal((await POST(request(f, 0, past(-1000), "forged", false))).status, 401);
    const countBefore = (await admin.query("SELECT count(*)::int n FROM finnor_os.integration_events WHERE tenant_id=$1", [f.tenantId])).rows[0].n;
    const waits: string[] = [];
    let freshDeliveries = 0, duplicates = 0;
    const deliver = async (index: number, offset: number, status?: string) => {
      const response = await scope.run(`${profile}:ingest:${index}:${status ?? "event"}`, () => POST(request(f, index, past(offset), status)));
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      if (result.duplicate) duplicates += 1;
      else { assert.equal(result.observation, true); freshDeliveries += 1; }
    };
    const register = (index: number, earliestAt = past(-3_000), deadlineAt = past(0)) =>
      scope.run(`${profile}:register:${index}`, () => db.withTenant(f.tenantId, connection => db.createWorkEventWaitTx(connection, {
        tenantId: f.tenantId, workId: f.items[index]!.workId, objectiveLoopId: f.items[index]!.loopId,
        objectiveStepId: f.items[index]!.stepId, objectiveRevision: 1, conditionSummary: "Wait for the exact signed call completion",
        waitFor: index % 2 && profile !== "shared"
          ? { eventType, correlationId: `vapi:${callId(f, index)}` }
          : { eventType, providerConversationId: callId(f, index), ...(index % 2 ? { provider: "vapi" } : {}) },
        earliestAt, deadlineAt,
      }), f.actorId));
    const processDeadline = async (waitId: string, index: number) => {
      await scope.run(`${profile}:timeout:${index}`, () => deadline({ tenantId: f.tenantId, waitId }));
    };
    const start = performance.now();
    if (profile !== "shared") await batch(f.items, async (_, index) => {
      if (index % 2 === 0) {
        await deliver(index, -500, "later");
        await deliver(index, -2_000, "winner");
        await deliver(index, -2_000, "same-time-later-receipt");
      }
    });
    await batch(f.items, async (_, index) => { waits[index] = (await register(index)).wait.id; });
    if (profile === "independent") await batch(f.items, async (_, index) => {
      if (index % 2) await deliver(index, -1_000, "winner");
    });
    if (profile === "shared") await batch(f.items, (_, index) =>
      deliver(index, index === 0 ? -1 : 1, index === 0 ? "winner" : `late-${index}`));
    await batch(waits, processDeadline);
    await deliver(0, profile === "shared" ? -1 : -2_000, "winner");
    const elapsedMs = performance.now() - start;
    assert.equal(duplicates, 1);
    const oracle = (await admin.query(`SELECT w.id AS "waitId", w.work_id AS "workId", w.status,
      e.source_event_id AS event, c.cause, o.state AS objective, p.status AS work,
      (SELECT count(*)::int FROM finnor_os.work_wake_claims a WHERE a.wait_id=w.id) AS claims,
      (SELECT count(*)::int FROM finnor_os.jobs a WHERE a.idempotency_key='objective-wake:'||w.id::text) AS jobs,
      (SELECT jsonb_agg(jsonb_build_array(a.event_type,a.from_status,a.to_status)) FROM finnor_os.work_events a WHERE a.work_id=w.work_id) AS transitions
      FROM finnor_os.work_event_waits w JOIN finnor_os.integration_events e ON e.id=w.matched_event_id
      JOIN finnor_os.work_wake_claims c ON c.wait_id=w.id
      JOIN finnor_os.work_objective_loops o ON o.id=w.objective_loop_id JOIN finnor_os.works p ON p.id=w.work_id
      WHERE w.tenant_id=$1`, [f.tenantId])).rows;
    const judgments = waits.map((id, index) => {
      const row = oracle.find(row => row.waitId === id);
      const timedOut = profile === "history" && index % 2 === 1;
      assert.ok(row, `Missing ${profile} case ${index}`);
      assert.equal(row.event, timedOut ? `wait:${id}:deadline` : `${callId(f, index)}:end-of-call-report:winner`);
      assert.deepEqual([row.status, row.cause, row.objective, row.work, row.claims, row.jobs],
        [timedOut ? "timed_out" : "satisfied", timedOut ? "deadline" : "event", "continue", "executing", 1, 1]);
      assert.deepEqual(row.transitions, [[timedOut ? "objective_deadline_wake_claimed" : "objective_event_wake_claimed", "waiting", "executing"]]);
      return { case: index, status: row.status, winner: timedOut ? "deadline" : "winner", claims: row.claims, jobs: row.jobs, transitions: row.transitions };
    });
    const operations = traces.filter(trace => trace.name.startsWith(profile + ":"));
    const pids = new Set(operations.map(record => record.pid));
    const physicalWaits = log.flatMap(line => {
      const match = /\[(\d+)\].* acquired .* after ([\d.]+) ms/.exec(line);
      return match && pids.has(Number(match[1])) && !line.includes("advisory") ? [{ pid: Number(match[1]), ms: Number(match[2]), line }] : [];
    });
    log.length = 0;
    const advisoryWaitUs = operations.reduce((sum, trace) => sum + (trace.waitUs ?? 0), 0);
    const physicalWaitUs = physicalWaits.reduce((sum, trace) => sum + trace.ms * 1000, 0);
    const plans = await db.withTenantTransaction(f.tenantId, { readOnly: true }, async (_, connection) => {
      const selected = [];
      for (const [operation, query] of querySamples) {
        const analyzed = await connection.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query.text, query.values);
        selected.push({ operation: operation.split(":")[0], sql: query.text, plan: analyzed.rows[0]?.["QUERY PLAN"] });
      }
      return selected;
    });
    querySamples.clear();
    const indexes = (await admin.query(`SELECT indexrelname AS name, pg_relation_size(indexrelid) bytes
      FROM pg_stat_user_indexes WHERE schemaname='finnor_os' AND relname IN('integration_events','work_event_waits')
      ORDER BY name`)).rows;
    const eventWrites = (await admin.query(`SELECT status, count(*)::int records FROM finnor_os.integration_events
      WHERE tenant_id=$1 GROUP BY status ORDER BY status`, [f.tenantId])).rows;
    const lockHolds = operations.filter(row => row.waitUs !== null).flatMap(lock => {
      const group = operations.filter(row => row.pid === lock.pid && row.name === lock.name);
      const end = group.find(row => row.started >= lock.finished && ["COMMIT", "ROLLBACK"].includes(row.sql));
      const alreadyHeld = group.some(row => row.sql === lock.sql && row.waitUs !== null && row.finished <= lock.started);
      return end && !alreadyHeld ? [{ name: lock.name, pid: lock.pid, lock: lock.sql,
        waitedUs: lock.waitUs, heldMs: end.finished - lock.finished }] : [];
    });
    runs.push({ profile, inputs: { cases, clients, historicalEvents: countBefore, signedFresh: freshDeliveries, signedDuplicates: duplicates },
      elapsedMs, advisoryWaitUs, physicalWaitUs, lockWaitUsPerSettlement: (advisoryWaitUs + physicalWaitUs) / (cases + freshDeliveries),
      candidateQueries: operations.filter(row => row.sql === "event candidates").map(row => ({ name: row.name, rows: row.rows })),
      judgments, oracle, lockHolds, physicalWaits, plans, indexes, eventWrites, operations });
    console.log(JSON.stringify({ profile, countBefore, waits: waits.length, freshDeliveries, elapsedMs, advisoryWaitUs, physicalWaitUs }));
  }
  await writeFile(join(output, "matched-trace.json"), JSON.stringify({ settings, runs,
    diagnostic: inTransactionPlans.size > 0, inTransactionPlans: [...inTransactionPlans],
    workloadHash: hash(immutableCut + cases + clients) }, null, 2) + "\n");
} finally {
  await close?.();
  if (connected) await admin.end();
  if (started) await postgres.stop();
  await rm(directory, { recursive: true, force: true });
}
