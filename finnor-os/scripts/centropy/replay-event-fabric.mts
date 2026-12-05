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
const commitPauses = new Map<string, (pid: number) => Promise<void>>();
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
// The probe acquires the same locks in the same modes and order. PostgreSQL
// measures blocked advisory and rendezvous acquisitions, including sub-ms waits.
Object.defineProperty(pg.Client.prototype, "query", {
  value: function (this: pg.Client & { processID: number }, ...args: unknown[]) {
    const name = scope.getStore();
    const config = args[0];
    const text = typeof config === "string" ? config :
      config && typeof config === "object" && "text" in config && typeof config.text === "string" ? config.text : null;
    if (!name || !text || args.some(value => typeof value === "function")) return Reflect.apply(originalQuery, this, args);
    const values = Array.isArray(args[1]) ? args[1] : [];
    const lock = /^SELECT pg_advisory_xact_lock(_shared)?\(/i.exec(text);
    const relationLock = /^LOCK TABLE (finnor_os\."voice_event_rendezvous_\d+"(?:, finnor_os\."voice_event_rendezvous_\d+")*) IN (SHARE|ROW EXCLUSIVE) MODE$/.exec(text);
    const slots = relationLock?.[1]?.match(/\d+/g)?.map(Number);
    const actualSql = lock ? text.replace(/pg_advisory_xact_lock(_shared)?/i, lock[1] ? "fabric_probe.share" : "fabric_probe.exclusive")
      : relationLock ? "SELECT fabric_probe.rendezvous($1::int[], $2::boolean)" : text;
    const queryValues = relationLock ? [[slots, relationLock[2] === "ROW EXCLUSIVE"]] : args.slice(1);
    const statement = typeof config === "string" ? actualSql : { ...Object(config), text: actualSql };
    const candidate = /^select\s/i.test(text) && /from\s+(?:"finnor_os"\.)?"integration_events"\s/i.test(text) && /order by/i.test(text);
    const waitCandidates = /^select\s/i.test(text) && /from\s+(?:"finnor_os"\.)?"work_event_waits"\s/i.test(text) && /order by/i.test(text);
    const sample = `${name.split(":").slice(0, 2).join(":")}:${text}`;
    const run = () => {
      const pause = text === "COMMIT" ? commitPauses.get(name) : undefined;
      const query = () => Reflect.apply(originalQuery, this, [statement, ...queryValues]);
      const reachedFabric = pause && traces.some(row => row.name === name && row.pid === this.processID && row.sql.startsWith("material"));
      return reachedFabric ? pause(this.processID).then(query) : query();
    };
    const diagnostic = process.env.EVENT_FABRIC_EXPLAIN_IN_TX === "1" && (candidate || waitCandidates) && !inTransactionPlans.has(sample);
    const start = performance.now();
    const actual = diagnostic ? (async () => {
      inTransactionPlans.set(sample, null);
      const explained = await Reflect.apply(originalQuery, this, ["EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + text, values]);
      inTransactionPlans.set(sample, explained.rows[0]?.["QUERY PLAN"]);
      return run();
    })() : run();
    return actual.then((result: pg.QueryResult) => {
      const label = relationLock ? `rendezvous/${relationLock[2]}:${slots?.join(",")}`
        : lock ? text.includes("v3-material-cut:") ? lock[1] ? "material/shared" : "material" : lock[1] ? "event/shared" : "event/exclusive"
        : text.startsWith("ROLLBACK TO") ? text : text === "COMMIT" || text === "ROLLBACK" ? text
          : candidate ? "event candidates" : /^select\s/i.test(text) && /from\s+(?:"finnor_os"\.)?"work_event_waits"\s/i.test(text)
            ? "wait candidates" : text.split(/\s+/)[0]!.toUpperCase();
      if (candidate && !querySamples.has(`${name.split(":")[1]}:${text}`)) {
        querySamples.set(`${name.split(":")[1]}:${text}`, { text, values });
      }
      traces.push({ name, pid: this.processID, started: start, finished: performance.now(), sql: label,
        rows: result.rowCount ?? 0, waitUs: lock || relationLock ? Number(Object.values(result.rows[0] ?? {})[0] ?? 0) : null });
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

async function overlap<T, U>(label: string, lead: () => Promise<T>, follow: () => Promise<U>) {
  const leading = `boundary:${label}:first`;
  const following = `boundary:${label}:second`;
  let entered!: (pid: number) => void;
  let allowCommit!: () => void;
  const atCommit = new Promise<number>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { allowCommit = resolve; });
  commitPauses.set(leading, pid => { entered(pid); return released; });
  const first = scope.run(leading, lead);
  let second: Promise<U> | undefined;
  let blocker: { pid: number; wait_event: string } | undefined;
  try {
    const leaderPid = await Promise.race([atCommit, first.then(() => { throw new Error("The leader skipped its commit boundary"); })]);
    second = scope.run(following, follow);
    for (let attempt = 0; attempt < 80 && !blocker; attempt++) {
      const result = await Promise.race([admin.query<{ pid: number; wait_event: string }>(`
        SELECT pid,wait_event FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`, [leaderPid]),
      second.then(() => { throw new Error(`The follower passed the uncommitted leader for ${label}`); })]);
      blocker = result.rows[0];
      if (!blocker) await delay(10);
    }
    assert.ok(blocker, `No database lock wait observed for ${label}`);
    return { value: blocker, leader: leaderPid, label };
  } finally {
    allowCommit();
    commitPauses.delete(leading);
    await Promise.all([first, second]);
  }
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
    END $$;
    CREATE FUNCTION fabric_probe.rendezvous(slots int[], publisher boolean) RETURNS double precision LANGUAGE plpgsql AS $$
    DECLARE slot int; statement text; started timestamptz; blocked double precision := 0;
    BEGIN
      FOREACH slot IN ARRAY slots LOOP
        IF slot NOT BETWEEN 0 AND 127 THEN RAISE EXCEPTION 'Invalid rendezvous slot'; END IF;
        statement := format('LOCK TABLE finnor_os.%I IN %s MODE', 'voice_event_rendezvous_'||slot,
          CASE WHEN publisher THEN 'ROW EXCLUSIVE' ELSE 'SHARE' END);
        BEGIN
          EXECUTE statement || ' NOWAIT';
        EXCEPTION WHEN lock_not_available THEN
          started := clock_timestamp();
          EXECUTE statement;
          blocked := blocked + EXTRACT(epoch FROM clock_timestamp()-started)*1000000;
        END;
      END LOOP;
      RETURN blocked;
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

    const register = (fixture: Fixture, index: number) => {
      const item = fixture.items[index]!;
      const call = callId(fixture, index);
      return db.withTenant(fixture.tenantId, connection => db.createWorkEventWaitTx(connection, {
        tenantId: fixture.tenantId, workId: item.workId, objectiveLoopId: item.loopId, objectiveStepId: item.stepId,
        objectiveRevision: 1, conditionSummary: "Keep the same wake in both commit orders",
        waitFor: index % 2 ? { eventType, correlationId: `vapi:${call}` } : { eventType, providerConversationId: call },
        earliestAt: past(-3000), deadlineAt: past(0),
      }), fixture.actorId);
    };
    const deliver = async (fixture: Fixture, index: number, time: number, status: string) => {
      const response = await POST(request(fixture, index, past(time), status));
      assert.deepEqual(await response.json(), { received: true, duplicate: false, observation: true });
      assert.equal(response.status, 200);
    };
    const readWake = async (fixture: Fixture, index: number, winner: string) => {
      const work = fixture.items[index]!.workId;
      const { rows: [row] } = await admin.query(`SELECT a.status,w.status AS work,l.state AS objective,e.source_event_id,
        e.id AS event_id,c.integration_event_id,c.cause,j.payload->>'wakeEventId' AS job_event_id,
        (SELECT count(*)::int FROM finnor_os.work_wake_claims x WHERE x.wait_id=a.id) AS claims,
        (SELECT count(*)::int FROM finnor_os.work_events x WHERE x.work_id=w.id AND x.event_type='objective_event_wake_claimed') AS transitions
        FROM finnor_os.works w JOIN finnor_os.work_event_waits a ON a.work_id=w.id
        JOIN finnor_os.work_objective_loops l ON l.id=a.objective_loop_id JOIN finnor_os.integration_events e ON e.id=a.matched_event_id
        JOIN finnor_os.work_wake_claims c ON c.wait_id=a.id JOIN finnor_os.jobs j ON j.id=c.job_id
        WHERE w.tenant_id=$1 AND w.id=$2`, [fixture.tenantId, work]);
      assert.ok(row);
      assert.equal(row.source_event_id, `${callId(fixture, index)}:end-of-call-report:${winner}`);
      assert.equal(row.event_id, row.integration_event_id);
      assert.equal(row.event_id, row.job_event_id);
      assert.deepEqual([row.status, row.work, row.objective, row.cause, row.claims, row.transitions],
        ["satisfied", "executing", "continue", "event", 1, 1]);
      return row;
    };

    const independent = await fixture("independent");
    const eventFirst = await overlap("publication-first", () => deliver(independent, 0, -10, "publication-first"), () => register(independent, 0));
    const waitFirst = await overlap("registration-first", () => register(independent, 1), () => deliver(independent, 1, -10, "registration-first"));
    const ordered = [await readWake(independent, 0, "publication-first"), await readWake(independent, 1, "registration-first")];

    const workId = independent.items[2]!.workId;
    const input = randomUUID(), query = randomUUID(), derivation = randomUUID(), workKey = `r4:work:${workId}`;
    const { rows: [original] } = await admin.query("SELECT revision::int FROM finnor_os.p4_source_revisions WHERE tenant_id=$1 AND key=$2", [independent.tenantId, workKey]);
    await admin.query(`INSERT INTO finnor_os.work_inputs(id,tenant_id,work_id,instruction_id,channel,instruction_text,created_by,idempotency_key)
      VALUES($1,$2,$3,$4,'console','Use the pinned Work source',$5,'material-wake')`, [input, independent.tenantId, workId, randomUUID(), independent.actorId]);
    await admin.query(`INSERT INTO finnor_os.p4_queries(id,tenant_id,principal_id,root,work_id,work_input_id,work_input_digest,
      idempotency_key,request_digest,request,status,derivation_id)
      VALUES($1,$2,$3,'{}',$4,$5,'fixture','material-wake','fixture','{}','TESTED',$6)`, [query, independent.tenantId, independent.actorId, workId, input, derivation]);
    await admin.query(`INSERT INTO finnor_os.p4_derivations(id,tenant_id,principal_id,query_id,generation,body,digest)
      VALUES($1,$2,$3,$4,1,'{}','fixture')`, [derivation, independent.tenantId, independent.actorId, query]);
    await admin.query(`INSERT INTO finnor_os.p4_dependencies(tenant_id,principal_id,derivation_id,key,revision,node_ids)
      VALUES($1,$2,$3,$4,$5,'{}')`, [independent.tenantId, independent.actorId, derivation, workKey, original.revision]);
    await register(independent, 2);
    await scope.run("boundary:material-dependency:publication", () => deliver(independent, 2, -10, "material-dependency"));
    const current = (await admin.query(`SELECT q.status,r.revision::int AS work_revision,d.revision::int AS derivation_revision
      FROM finnor_os.p4_queries q JOIN finnor_os.p4_source_revisions r ON r.tenant_id=q.tenant_id AND r.key=$2
      JOIN finnor_os.p4_source_revisions d ON d.tenant_id=q.tenant_id AND d.key='derivation:'||q.derivation_id::text
      WHERE q.id=$1`, [query, workKey])).rows[0];
    assert.deepEqual(current, { status: "INVALIDATED", work_revision: original.revision + 1, derivation_revision: 1 });
    const scopedRole = (await admin.query("SELECT to_regrole('finnor_voice_wake_writer') IS NOT NULL AS present")).rows[0].present;
    if (scopedRole) {
      assert.equal((await db.getPool().query("SELECT pg_has_role(current_user,'finnor_voice_wake_writer','MEMBER') AS permitted")).rows[0]?.permitted, false);
    }
    const materialWake = await readWake(independent, 2, "material-dependency");

    const closingWork = independent.items[3]!.workId;
    const [target, transaction, termsSource, termsVersion, decision, programme, closingInput] = Array.from({ length: 7 }, () => randomUUID());
    const closingKey = `r4:work:${closingWork}`;
    const tenantId = independent.tenantId, actorId = independent.actorId, digest = hash("voice replay closing fixture");
    await admin.query("UPDATE finnor_os.tenant_vertical_assignments SET vertical_key='private_equity' WHERE tenant_id=$1", [tenantId]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,'voice-replay-closing','Voice Replay Closing','other')`, [target, tenantId]);
    await admin.query(`INSERT INTO finnor_os.pe_deals(id,tenant_id,target_organization_id,name,deal_lead_employee_id,
      signed_loi_at,target_closing_at,source_system,created_by) VALUES($1,$2,$3,'Voice Replay Closing',$4::uuid,
      now(),now()+interval '1 day','event-fabric-replay',$4::uuid::text)`, [transaction, tenantId, target, actorId]);
    await admin.query(`INSERT INTO finnor_os.work_inputs(id,tenant_id,work_id,instruction_id,channel,instruction_text,created_by,idempotency_key)
      VALUES($1,$2,$3,$4,'console','Read the exact closing cut',$5,'voice-closing')`, [closingInput, tenantId, closingWork, randomUUID(), actorId]);
    await admin.query(`INSERT INTO finnor_os.evidence_sources(id,tenant_id,source_key,source_type,title)
      VALUES($1,$2,'voice-replay-terms','document','Voice Replay Terms')`, [termsSource, tenantId]);
    await admin.query(`INSERT INTO finnor_os.evidence_source_versions(id,source_id,scope,tenant_id,version_number,content_hash,content,as_of)
      VALUES($1,$2,'tenant',$3,1,$4,'Replay Terms',now())`, [termsVersion, termsSource, tenantId, digest]);
    await admin.query(`INSERT INTO finnor_os.authority_decisions(id,tenant_id,employee_id,authority_revision,
      operation,capability,resource_type,resource_id,risk,outcome,reason_code)
      VALUES($1,$2,$3,1,'action','private_equity:close_deal','pe_deal',$4,'high','allowed','disposable_replay')`, [decision, tenantId, actorId, transaction]);
    await admin.query(`INSERT INTO finnor_os.pe_closing_profiles(tenant_id,id,revision,environment,status,body,digest,valid_until)
      VALUES($1,'voice-replay',1,'DEVELOPMENT','ACTIVE','{}',$2,now()+interval '1 day')`, [tenantId, digest]);
    await admin.query(`INSERT INTO finnor_os.pe_closing_programmes(id,tenant_id,transaction_id,principal_id,work_id,work_input_id,
      work_input_digest,profile_id,profile_digest,accepted_terms_source_id,accepted_terms_version_id,approved_terms_revision,
      spec,spec_digest,graph,dependency_pins,authority_revision,intake_authority_decision_id,original_deadline_at,idempotency_key,intake_digest)
      VALUES($1,$2,$3,$4,$5,$6,$7,'voice-replay',$7,$8,$9,'1','{}',$7,'{}',jsonb_build_array(jsonb_build_object('key',$10::text)),
        1,$11,now()+interval '1 day','voice-closing',$7)`,
    [programme, tenantId, transaction, actorId, closingWork, closingInput, digest, termsSource, termsVersion, closingKey, decision]);
    const closingCut = async () => {
      await admin.query("BEGIN READ ONLY");
      try {
        await admin.query("SET LOCAL ROLE finnor_closing_checker");
        await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
        const result = await admin.query<{ pins: Array<{ key: string; revision: number }> }>(
          "SELECT finnor_os.pe_closing_cut($1,$2)->'dependencies' AS pins", [tenantId, programme]);
        return result.rows[0]?.pins;
      } finally { await admin.query("ROLLBACK"); }
    };
    const closingBefore = await closingCut();
    assert.ok(closingBefore);
    assert.equal(closingBefore[0]?.key, closingKey);
    await register(independent, 3);
    await scope.run("boundary:closing-pin:publication", () => deliver(independent, 3, -10, "closing-pin"));
    const closingAfter = await closingCut();
    assert.deepEqual(closingAfter, [{ key: closingKey, revision: closingBefore[0]!.revision + 1 }]);
    const closingWake = await readWake(independent, 3, "closing-pin");
    const materialTraces = ["material-dependency", "closing-pin"].map(label => traces.filter(row => row.name.startsWith(`boundary:${label}:`)));
    if (scopedRole) for (const materialTrace of materialTraces) {
      const rollback = materialTrace.findIndex(row => row.sql === "ROLLBACK TO SAVEPOINT scoped_voice_event");
      assert.ok(rollback > 0 && materialTrace.slice(rollback + 1).some(row => row.sql === "material"));
    }

    const shared = await fixture("shared");
    for (let index = 0; index < shared.items.length; index++) await register(shared, index);
    const competing = await overlap("competing-eligible", () => deliver(shared, 0, -10, "first-eligible"),
      () => deliver(shared, 1, -20, "second-eligible"));
    const sharedWakes = [];
    for (let index = 0; index < shared.items.length; index++) sharedWakes.push(await readWake(shared, index, "first-eligible"));
    assert.equal(new Set(sharedWakes.map(row => row.event_id)).size, 1);
    await writeFile(join(output, "concurrent-readback.json"), JSON.stringify({ locks: [eventFirst, waitFirst, competing],
      ordered, current, closingBefore, closingAfter, materialTraces, materialWake, closingWake, sharedWakes,
      operations: traces.filter(row => row.name.startsWith("boundary:")) }, null, 2) + "\n");
    console.log("Verified signed event-first and wait-first commits, competing eligible receipts, evidence invalidation and a pinned closing cut");
  }

  for (const profile of process.env.EVENT_FABRIC_CHECKS_ONLY === "1" ? [] : ["history", "independent", "shared"] as const) {
    const f = await fixture(profile);
    assert.equal((await POST(request(f, 0, past(-1000), "forged", false))).status, 401);
    const countBefore = (await admin.query("SELECT count(*)::int n FROM finnor_os.integration_events WHERE tenant_id=$1", [f.tenantId])).rows[0].n;
    const cursorBefore = Number((await admin.query("SELECT last_seq FROM finnor_os.tenant_operational_delta_cursors WHERE tenant_id=$1", [f.tenantId])).rows[0].last_seq);
    const revisionsBefore = new Map<string, number>((await admin.query("SELECT key,revision::int FROM finnor_os.p4_source_revisions WHERE tenant_id=$1", [f.tenantId]))
      .rows.map(row => [row.key, row.revision]));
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
      e.source_event_id AS event, e.id AS "eventId", c.integration_event_id AS "claimEventId",
      j.payload->>'wakeEventId' AS "jobEventId", c.cause, o.state AS objective, p.status AS work, r.revision::int AS "workRevision",
      (SELECT count(*)::int FROM finnor_os.work_wake_claims a WHERE a.wait_id=w.id) AS claims,
      (SELECT count(*)::int FROM finnor_os.jobs a WHERE a.idempotency_key='objective-wake:'||w.id::text) AS jobs,
      (SELECT jsonb_agg(jsonb_build_array(a.event_type,a.from_status,a.to_status)) FROM finnor_os.work_events a WHERE a.work_id=w.work_id) AS transitions
      FROM finnor_os.work_event_waits w JOIN finnor_os.integration_events e ON e.id=w.matched_event_id
      JOIN finnor_os.work_wake_claims c ON c.wait_id=w.id
      JOIN finnor_os.jobs j ON j.id=c.job_id AND j.tenant_id=w.tenant_id
      JOIN finnor_os.work_objective_loops o ON o.id=w.objective_loop_id JOIN finnor_os.works p ON p.id=w.work_id
      JOIN finnor_os.p4_source_revisions r ON r.tenant_id=w.tenant_id AND r.key='r4:work:'||w.work_id::text
      WHERE w.tenant_id=$1`, [f.tenantId])).rows;
    const judgments = waits.map((id, index) => {
      const row = oracle.find(row => row.waitId === id);
      const timedOut = profile === "history" && index % 2 === 1;
      assert.ok(row, `Missing ${profile} case ${index}`);
      assert.equal(row.event, timedOut ? `wait:${id}:deadline` : `${callId(f, index)}:end-of-call-report:winner`);
      assert.equal(row.eventId, row.claimEventId);
      assert.equal(row.eventId, row.jobEventId);
      assert.equal(row.workRevision, (revisionsBefore.get(`r4:work:${row.workId}`) ?? 0) + 1);
      assert.deepEqual([row.status, row.cause, row.objective, row.work, row.claims, row.jobs],
        [timedOut ? "timed_out" : "satisfied", timedOut ? "deadline" : "event", "continue", "executing", 1, 1]);
      assert.deepEqual(row.transitions, [[timedOut ? "objective_deadline_wake_claimed" : "objective_event_wake_claimed", "waiting", "executing"]]);
      return { case: index, status: row.status, winner: timedOut ? "deadline" : "winner", claims: row.claims, jobs: row.jobs,
        transitions: row.transitions, workRevision: row.workRevision };
    });
    const operations = traces.filter(trace => trace.name.startsWith(profile + ":"));
    const pids = new Set(operations.map(record => record.pid));
    const physicalWaits = log.join("\n").split(/(?=^\d{4}-\d\d-\d\d [^\n]*\bLOG:)/m).flatMap(line => {
      const match = /\[(\d+)\].* acquired .* after ([\d.]+) ms/.exec(line);
      return match && pids.has(Number(match[1])) && !line.includes("advisory") && !line.includes("fabric_probe.rendezvous")
        ? [{ pid: Number(match[1]), ms: Number(match[2]), line }] : [];
    });
    log.length = 0;
    const rendezvous = operations.filter(trace => trace.sql.startsWith("rendezvous/"));
    const rendezvousWaitUs = rendezvous.reduce((sum, trace) => sum + (trace.waitUs ?? 0), 0);
    const advisoryWaitUs = operations.reduce((sum, trace) => sum + (trace.waitUs ?? 0), 0) - rendezvousWaitUs;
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
    const deltaWrites = (await admin.query(`SELECT change_type, priority, projection_tags, count(*)::int records FROM finnor_os.operational_deltas
      WHERE tenant_id=$1 AND seq>$2 GROUP BY change_type,priority,projection_tags ORDER BY change_type,priority,projection_tags`, [f.tenantId, cursorBefore])).rows;
    const cursorAfter = Number((await admin.query("SELECT last_seq FROM finnor_os.tenant_operational_delta_cursors WHERE tenant_id=$1", [f.tenantId])).rows[0].last_seq);
    assert.equal(deltaWrites.reduce((sum, row) => sum + row.records, 0), cursorAfter - cursorBefore);
    const jobsWritten = (await admin.query("SELECT type,count(*)::int records FROM finnor_os.jobs WHERE tenant_id=$1 GROUP BY type ORDER BY type", [f.tenantId])).rows;
    assert.deepEqual(jobsWritten, ["process_work_event_wait_deadline", "run_objective_iteration"].map(type => ({ type, records: cases })));
    const lockHolds = operations.filter(row => row.waitUs !== null).flatMap(lock => {
      const group = operations.filter(row => row.pid === lock.pid && row.name === lock.name);
      const end = group.find(row => row.started >= lock.finished && ["COMMIT", "ROLLBACK"].includes(row.sql));
      const alreadyHeld = group.some(row => row.sql === lock.sql && row.waitUs !== null && row.finished <= lock.started);
      return end && !alreadyHeld ? [{ name: lock.name, pid: lock.pid, lock: lock.sql,
        waitedUs: lock.waitUs, heldMs: end.finished - lock.finished }] : [];
    });
    runs.push({ profile, inputs: { cases, clients, historicalEvents: countBefore, signedFresh: freshDeliveries, signedDuplicates: duplicates },
      elapsedMs, advisoryWaitUs, rendezvousWaitUs, physicalWaitUs,
      lockWaitUsPerSettlement: (advisoryWaitUs + rendezvousWaitUs + physicalWaitUs) / (cases + freshDeliveries),
      candidateQueries: operations.filter(row => row.sql === "event candidates").map(row => ({ name: row.name, rows: row.rows })),
      judgments, oracle, lockHolds, physicalWaits, plans, indexes, eventWrites, deltaWrites, jobsWritten, operations });
    console.log(JSON.stringify({ profile, countBefore, waits: waits.length, freshDeliveries, elapsedMs, advisoryWaitUs, rendezvousWaitUs, physicalWaitUs }));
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
