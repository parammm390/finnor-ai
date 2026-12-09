import assert from "node:assert/strict";
import { fork, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { closePool } from "@finnor/db";
import {
  actors, assignments, seedFixture, fixtureEvent, expectedBrief, tenantId, diligence, treasury,
  associate, approver, peer, sourceId, cited, amended, version, reviewerRole,
} from "./fixture.mjs";
import type { Command } from "./traffic.mjs";

const [oldArg, comparisonArg, outputArg] = process.argv.slice(2);
assert(oldArg && comparisonArg && outputArg, "Usage: replay.mts OLD_CHECKOUT PR231_CHECKOUT OUTPUT_JSON");
const candidate = resolve(".");
const old = resolve(oldArg), comparison = resolve(comparisonArg), output = resolve(outputArg);
const pins = Object.fromEntries(Object.entries({ old, comparison, candidate }).map(([name, checkout]) =>
  [name, execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()]));
assert.equal(pins.old, "e85a17d4f682bc63976907057e4c1f566996ce3e");
assert.equal(pins.comparison, "3b1c1d3417a91d96f4aae10e09672b252756573a");
const baselineSql = "0207_employee_desk_evidence_indexes.sql";
const prepareSql = "0208_employee_desk_online_evidence.sql";
const upgradeSql = "0209_employee_desk_evidence_capture.sql";
const trafficFile = fileURLToPath(new URL("./traffic.mts", import.meta.url));
const pathFor = (id: string) => `/api/works/${id}?view=desk`;
const port = await new Promise<number>((done, fail) => {
  const server = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const address = server.address();
    assert(address && typeof address === "object");
    server.close(error => error ? fail(error) : done(address.port));
  });
});
const dir = await mkdtemp(join(tmpdir(), "employee-desk-upgrade-"));
const postgresLockLog: string[] = [];
const cluster = new EmbeddedPostgres({ databaseDir: dir, port, user: "testadmin", password: "desk-disposable", onLog: line => { if (/acquired .*Lock on relation/.test(line)) postgresLockLog.push(line.trim()); },
  postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1", "-c", "track_commit_timestamp=on",
    "-c", "log_lock_waits=on", "-c", "deadlock_timeout=1ms", "-c", "shared_buffers=128MB", "-c", "work_mem=4MB", "-c", "autovacuum=off", "-c", "checkpoint_timeout=30min"] });
const url = (db: string, role = "testadmin") => `postgres://${role}:desk-disposable@127.0.0.1:${port}/${db}`;
const clients = new Set<pg.Client>();
const children = new Set<ChildProcess>();
const proof: Record<string, unknown> = { pins, node: process.version, startedAt: new Date().toISOString(),
  contract: { historiesPerAssignment: [64, 6400], lockPairs: 3, readSamplesPerAssignment: 300, readWarmups: 20,
    appendSamples: 256, appendConcurrentStreams: 4, batchKeys: 512, percentile: "nearest rank",
    readPath: "signed HTTP to actual route and through JSON decode, local auth server, same transport for all revisions",
    writerPath: "transitionWorkTx, production role with tenant and user binding, through commit",
    charges: "WAL insert LSN delta including full-page images and aborted work, after same-phase checkpoints",
    lock: "Elapsed time inside restricted PostgreSQL clients acquiring canonical read and append table locks. Independent pg_locks observations retained.",
    p99Budget: "Matched pre-upgrade 64 events per assignment, original PR retained p95 only" } };
const save = () => writeFile(output, JSON.stringify(proof, null, 2) + "\n");
const owner = async (db: string, role?: string) => {
  const client = new pg.Client({ connectionString: url(db, role) });
  await client.connect();
  clients.add(client);
  return client;
};
const close = async (client: pg.Client) => { await client.end(); clients.delete(client); };
const stats = (raw: number[]) => {
  assert(raw.length > 0);
  const sorted = [...raw].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * raw.length) - 1]!;
  return { n: raw.length, p50: at(.50), p95: at(.95), p99: at(.99), max: at(1), raw };
};
const migrate = async (checkout: string, db: string, expected: string[]) => {
  const mod: typeof import("../../../packages/db/migrate.js") =
    await import(pathToFileURL(join(checkout, "finnor-os/packages/db/migrate.ts")).href);
  const applied = await mod.migrate(url(db));
  assert.equal(applied.includes(baselineSql) || applied.includes(upgradeSql), expected.length > 0);
  if (expected.length) assert.deepEqual(applied, expected);
  return applied;
};
const lsn = async (client: pg.Client): Promise<string> =>
  (await client.query("SELECT pg_current_wal_insert_lsn()::text AS lsn")).rows[0].lsn;
const wal = async (client: pg.Client, from: string) => Number((await client.query(
  "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1) AS bytes", [from])).rows[0].bytes);
const state = async (client: pg.Client) => (await client.query("SELECT * FROM finnor_os.work_event_evidence_upgrade")).rows[0];
const relationWrites = async (client: pg.Client) => {
  // Migrations use their own connection and flush on disconnect. Flush the
  // maintenance session before reading the table and system catalog counters.
  await client.query("SELECT pg_stat_force_next_flush(), pg_stat_clear_snapshot()");
  return (await client.query(`SELECT schemaname,relname,n_tup_ins,n_tup_upd,n_tup_del
    FROM pg_stat_all_tables WHERE n_tup_ins+n_tup_upd+n_tup_del > 0 ORDER BY schemaname,relname`)).rows;
};
const dbFingerprint = async (client: pg.Client) => (await client.query(`
  SELECT count(*)::int AS count, (SELECT relfilenode FROM pg_class WHERE oid='finnor_os.work_events'::regclass) AS file,
    md5(string_agg(md5(jsonb_build_array(id,tenant_id,work_id,seq,event_type,from_status,to_status,payload,created_at)::text),'' ORDER BY id)) AS hash FROM finnor_os.work_events event`)).rows[0];
let control: pg.Client;
let history: Record<string, unknown>;
const clone = async (db: string, size: number) => {
  await control.query(`CREATE DATABASE ${db} TEMPLATE desk_seed_${size}`);
  const client = await owner(db);
  assert.deepEqual(await dbFingerprint(client), history[String(size)]);
  return client;
};

async function startTraffic(checkout: string, database: string, role = "finnor_app") {
  const child = fork(trafficFile, [], { cwd: checkout, execArgv: ["--import", join(checkout, "finnor-os/node_modules/tsx/dist/loader.mjs")],
    env: { ...process.env, NODE_ENV: "test", AUTH_DEV_BYPASS: "0", RATE_LIMIT_PER_MINUTE: "10000",
      RATE_LIMIT_IP_PER_MINUTE: "10000", FINNOR_P4_PROFILE: "ordinary_disposable",
      TSX_TSCONFIG_PATH: join(checkout, "finnor-os/tsconfig.json"), DATABASE_URL: url(database, role),
      DESK_TEST_IDENTITIES: JSON.stringify([tenantId, ...actors]), ...(role === "finnor_worker" ? { DESK_TEST_WRITER_ONLY: "1" } : {}) },
    stdio: ["ignore", "inherit", "inherit", "ipc"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  const ready = await new Promise<Record<string, unknown>>((done, fail) => {
    const timer = setTimeout(() => fail(Error("Pinned runtime did not start")), 30_000);
    child.once("message", value => { clearTimeout(timer); done(value as Record<string, unknown>); });
    child.once("exit", code => { clearTimeout(timer); fail(Error(`Pinned runtime exited (${code})`)); });
  });
  assert.deepEqual(ready.role, { role, login: role });
  let sequence = 0;
  const run = <T = any,>(command: Command) => new Promise<T>((done, fail) => {
    const requestId = ++sequence;
    const timer = setTimeout(() => { cleanup(); fail(Error(`Pinned runtime timed out on ${command.kind}`)); }, 60_000);
    const cleanup = () => { clearTimeout(timer); child.off("message", receive); child.off("exit", exit); };
    const exit = () => { cleanup(); fail(Error("Pinned runtime exited during command")); };
    const receive = (message: { requestId: number; value: T; error?: string }) => {
      if (message.requestId !== requestId) return;
      cleanup();
      if (message.error) fail(Error(message.error));
      else done(message.value);
    };
    child.on("message", receive);
    child.once("exit", exit);
    child.send({ requestId, command });
  });
  return { ready, run, stop: async () => {
    const stopped = once(child, "exit");
    child.send({ requestId: 0, command: { kind: "stop" } });
    await stopped;
  } };
}
type Traffic = Awaited<ReturnType<typeof startTraffic>>;

const assertBrief = async (client: pg.Client, runtime: Traffic, assignment: (typeof assignments)[number],
  employee = assignment.actor, options?: Parameters<typeof expectedBrief>[3]) => {
  const actual = await runtime.run({ kind: "read", path: pathFor(assignment.id), actor: employee });
  assert.equal(actual.status, 200, JSON.stringify(actual.body));
  assert.equal(actual.cache, "private, no-store");
  assert.deepEqual(actual.body, { work: await expectedBrief(client, assignment.id, employee, options) });
  return actual.body;
};

async function withLockProbes<T>(db: string, task: () => Promise<T>) {
  const read = await owner(db, "finnor_app"), append = await owner(db, "finnor_app"), watcher = await owner(db);
  const { rows: [rel] } = await watcher.query(`SELECT 'finnor_os.work_events'::regclass::oid AS relation,
    (SELECT oid FROM pg_database WHERE datname=current_database()) AS db`);
  const logStart = postgresLockLog.length;
  let probing = true;
  const start = performance.now();
  const run = async (client: pg.Client, writer: boolean) => {
    const samples: { start: number; finish: number; server: number }[] = [];
    while (probing) {
      const start = performance.now();
      const { rows: [row] } = await client.query("SELECT public.desk_lock_sample($1) AS ms", [writer]);
      samples.push({ start, finish: performance.now(), server: row.ms });
      await delay(1);
    }
    return samples;
  };
  const readLoop = run(read, false), writeLoop = run(append, true);
  const watch = async () => {
    const waits: { at: number; rows: { mode: string; pid: number; observed_ms: string; waitstart: string }[] }[] = [];
    while (probing) {
      const { rows } = await watcher.query(`SELECT pid,mode,waitstart::text,
        extract(epoch from clock_timestamp()-waitstart)*1000 AS observed_ms
        FROM pg_locks WHERE relation='finnor_os.work_events'::regclass AND NOT granted`);
      if (rows.length) waits.push({ at: performance.now(), rows });
      await delay(1);
    }
    return waits;
  };
  const waitLoop = watch();
  await delay(30);
  const begin = performance.now();
  const result = await task().finally(() => { probing = false; });
  const end = performance.now();
  const [reads, writes, waits] = await Promise.all([readLoop, writeLoop, waitLoop]);
  const classify = (samples: typeof reads) => ({
    before: stats(samples.filter(s => s.finish < begin).map(s => s.server)),
    during: stats(samples.filter(s => s.start < end && s.finish >= begin).map(s => s.server)),
    timestamps: samples,
  });
  const logs = postgresLockLog.slice(logStart).filter(line => line.includes(`on relation ${rel.relation} of database ${rel.db}`));
  const loggedStalls = logs.flatMap(line => {
    const match = /process (\d+) acquired .* after ([\d.]+) ms/.exec(line);
    return match ? [{ pid: Number(match[1]), elapsedMs: Number(match[2]), line }] : [];
  });
  const readsWithWait = waits.some(entry => entry.rows.some(row => row.mode === "AccessShareLock"));
  const appendsWithWait = waits.some(entry => entry.rows.some(row => row.mode === "RowExclusiveLock"));
  const readStats = classify(reads), appendStats = classify(writes);
  // Read/append probes provide a conservative upper bound if a sampled lock
  // waiter disappears before the acquisition produces a server log.
  const worstAttributed = Math.max(0, ...loggedStalls.map(row => row.elapsedMs),
    readsWithWait ? readStats.during.max : 0, appendsWithWait ? appendStats.during.max : 0);
  for (const client of [read, append, watcher]) await close(client);
  return { result, from: start, begin, end, migrationMs: end - begin, read: readStats, append: appendStats, waits, loggedStalls,
    worstAttributed };
}

async function measureMigration(db: string, checkout: string, migration: string) {
  const admin = await clone(db, 6400);
  const before = await dbFingerprint(admin);
  await admin.query("CHECKPOINT");
  const from = await lsn(admin);
  const writesBefore = await relationWrites(admin);
  const lockSamples = await withLockProbes(db, () => migrate(checkout, db, migration === upgradeSql ? [prepareSql, migration] : [migration]));
  const after = await dbFingerprint(admin);
  assert.equal(after.count, before.count);
  assert.equal(after.hash, before.hash);
  const bytes = await wal(admin, from);
  const { rows: tracked } = await admin.query("SELECT name,source_sha256 FROM finnor_os._migrations WHERE name=ANY($1::text[]) ORDER BY name",
    [migration === upgradeSql ? [prepareSql, migration] : [migration]]);
  for (const checksum of tracked) {
    const source = execFileSync("git", ["-C", checkout, "show", `HEAD:finnor-os/packages/db/migrations/${checksum.name}`]);
    assert.equal(checksum.source_sha256, createHash("sha256").update(source).digest("hex"));
  }
  const writesAfter = await relationWrites(admin);
  await close(admin);
  return { ...lockSamples, wal: bytes, writesBefore, writesAfter,
    eventFileBefore: before.file, eventFileAfter: after.file, checksum: tracked };
}

async function appendTrial(runtime: Traffic, admin: pg.Client) {
  const streams = Array.from({ length: 4 }, (_, worker) => assignments.flatMap(a =>
    Array.from({ length: 32 }, (_, i) => {
      const ordinal = 6400 + i * 4 + worker;
      const input = fixtureEvent(a.id, ordinal);
      return { workId: a.id, actor: a.actor, status: a.status, type: input.type, payload: { ...input.payload, fixtureOrdinal: ordinal } };
    })));
  // Run identical warmup transactions that keep the history inputs distinct from the measured group.
  await runtime.run({ kind: "append", streams: streams.map(s => s.slice(0, 4).map(row => ({
    ...row, type: "context_resolved", payload: { warmupOrdinal: row.payload.fixtureOrdinal },
  }))) });
  await admin.query("CHECKPOINT");
  const from = await lsn(admin);
  const before = await dbFingerprint(admin);
  const elapsed = await runtime.run<number[]>({ kind: "append", streams });
  const bytes = await wal(admin, from);
  const after = await dbFingerprint(admin);
  assert.equal(after.count - before.count, 256);
  const result = { ...stats(elapsed), wal: bytes, committed: after.count - before.count };
  for (const a of assignments) {
    const { rows } = await admin.query(`
      SELECT seq,event_type,payload FROM finnor_os.work_events WHERE work_id=$1 ORDER BY seq`, [a.id]);
    assert.deepEqual(rows.map(row => row.seq), rows.map((_, i) => i + 1));
    const offered = rows.filter(row => Number(row.payload.fixtureOrdinal) >= 6400)
      .sort((a, b) => a.payload.fixtureOrdinal - b.payload.fixtureOrdinal);
    assert.deepEqual(offered.map(row => row.payload.fixtureOrdinal), Array.from({ length: 128 }, (_, i) => 6400 + i));
    for (const row of offered) {
      const ordinal = row.payload.fixtureOrdinal, input = fixtureEvent(a.id, ordinal);
      assert.deepEqual([row.event_type, row.payload], [input.type, { ...input.payload, fixtureOrdinal: ordinal }]);
    }
  }
  return result;
}

async function briefTrial(runtime: Traffic, admin: pg.Client) {
  const each: Record<string, unknown> = {};
  for (const a of assignments) {
    const expected = { work: await expectedBrief(admin, a.id, a.actor) };
    const timings: number[] = [];
    for (let window = 0; window < 5; window++) {
      const run = await runtime.run({ kind: "read", actor: a.actor, path: pathFor(a.id), warm: window === 0 ? 20 : 0, count: 60 });
      assert.deepEqual(run.body, expected);
      timings.push(...run.elapsed);
    }
    each[a.id] = { ...stats(timings), bytes: Buffer.byteLength(JSON.stringify(expected)) };
  }
  return each;
}

async function certify(client: pg.Client) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    const receipt = (await client.query("SELECT * FROM finnor_os.certify_work_event_evidence()")).rows[0];
    await client.query("COMMIT");
    return receipt;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function finishUpgrade(admin: pg.Client) {
  let receipt = await state(admin);
  const initial = receipt;
  const phases = [];
  await admin.query("CHECKPOINT");
  while (!receipt.scan_finished) {
    const from = await lsn(admin);
    const start = performance.now();
    receipt = (await admin.query("SELECT * FROM finnor_os.backfill_work_event_evidence(512)")).rows[0];
    phases.push({ receipt, ms: performance.now() - start, wal: await wal(admin, from) });
  }
  return { initial, phases, final: receipt };
}

const indexFlags = async (admin: pg.Client) => (await admin.query(`
  SELECT indexrelid::regclass::text AS name, indisvalid AS valid, indisready AS ready, indislive AS live
  FROM pg_index WHERE indrelid='finnor_os.work_event_evidence'::regclass ORDER BY name`)).rows;

async function mixedVersion() {
  const database = "desk_mixed";
  const admin = await clone(database, 6400);
  const legacy = await startTraffic(old, database);
  let candidateRuntime = await startTraffic(candidate, database);
  const worker = await startTraffic(old, database, "finnor_worker");
  const phases: Record<string, unknown> = { runtime: [legacy.ready, candidateRuntime.ready, worker.ready] };
  proof.mixedVersion = phases;
  const readBoth = async (options?: Parameters<typeof expectedBrief>[3]) => {
    const result: Record<string, unknown> = {};
    for (const [name, runtime] of [["old", legacy], ["new", candidateRuntime]] as const) {
      const d = await assertBrief(admin, runtime, assignments[0], approver, options);
      const t = await assertBrief(admin, runtime, assignments[1], assignments[1].actor, options);
      const assigned = await assertBrief(admin, runtime, assignments[0], associate, options);
      const overview = await runtime.run({ kind: "read", actor: approver, path: "/api/me/desk" });
      assert.deepEqual(overview.body, { works: [d.work] });
      const hidden = await runtime.run({ kind: "read", actor: peer, path: pathFor(diligence) });
      assert.equal(hidden.status, 404);
      assert.deepEqual(hidden.body, { error: "Work not found" });
      result[name] = { d, t, assigned, overview: overview.body, hidden: hidden.body };
    }
    return result;
  };
  const writeEvidence = (runtime: Traffic, type: string, payload: Record<string, unknown>) => runtime.run({
    kind: "append", streams: [[{ workId: treasury, status: "ready", actor: assignments[1].actor, type, payload }]],
  });
  phases.preUpgrade = await readBoth();
  assert.equal((await candidateRuntime.run({ kind: "read", path: pathFor(diligence) })).status, 401);
  await writeEvidence(legacy, "context_resolved", { mixed: "old-pre" });
  await writeEvidence(candidateRuntime, "context_resolved", { mixed: "new-pre" });
  const gate = await owner(database);
  await gate.query("BEGIN; LOCK TABLE finnor_os.work_events IN ROW EXCLUSIVE MODE");
  const attach = migrate(candidate, database, [prepareSql, upgradeSql]);
  for (let i = 0; i < 100; i++) {
    const { rows: [ready] } = await admin.query("SELECT to_regclass('finnor_os.work_event_evidence_upgrade') IS NOT NULL AS prepared");
    if (ready.prepared) break;
    await delay(25);
  }
  const stillReadable = await assertBrief(admin, candidateRuntime, assignments[0]);
  const { rows: [beforeAttach] } = await admin.query(`SELECT (SELECT capture_attached FROM finnor_os.work_event_evidence_upgrade) AS attached,
    EXISTS (SELECT 1 FROM finnor_os._migrations WHERE name=$1) AS tracked`, [upgradeSql]);
  assert.deepEqual(beforeAttach, { attached: false, tracked: false });
  await assert.rejects(admin.query("SELECT * FROM finnor_os.backfill_work_event_evidence(512)"), /capture is not attached/);
  await gate.query("COMMIT");
  await attach;
  phases.noWaitRetry = { stillReadable, beforeAttach, afterAttach: await state(admin) };

  await admin.query("CHECKPOINT");
  const partialLsn = await lsn(admin);
  const partial = (await admin.query("SELECT * FROM finnor_os.backfill_work_event_evidence(512)")).rows[0];
  assert.equal(Number(partial.scanned), 512);
  assert(partial.cursor_id && !partial.scan_finished && !partial.certified_at);
  await assert.rejects(certify(admin), /has not reached the end/);
  phases.partial = { state: partial, wal: await wal(admin, partialLsn), reads: await readBoth() };
  const partialWrites = await lsn(admin);
  await writeEvidence(worker, "evidence_version_cited", { sourceId, ...version(cited), mixed: "old-worker-partial" });
  await writeEvidence(candidateRuntime, "evidence_version_observed", {
    sourceId, ...version(amended), asOf: "2026-02-29T10:00:00Z", mixed: "new-partial",
  });
  const afterPartialWrites = await wal(admin, partialWrites);
  phases.partialMixedWrites = { wal: afterPartialWrites, projectedRows: 2,
    reads: await readBoth({ treasuryVersion: true, treasuryMalformed: true }) };

  // Fault injection only. Pause the real CLI after it writes projections and
  // advances the cursor, while the transaction is still uncommitted.
  const block = await owner(database);
  await block.query(`SELECT pg_advisory_lock(2310209);
    CREATE FUNCTION public.desk_hold_cursor_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('application_name') = 'desk_killed_backfill' THEN
        PERFORM pg_advisory_xact_lock(2310209);
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER desk_hold_cursor_commit AFTER UPDATE ON finnor_os.work_event_evidence_upgrade
      FOR EACH ROW EXECUTE FUNCTION public.desk_hold_cursor_commit()`);
  const cliLsn = await lsn(admin);
  const backfill = spawn(process.execPath, ["--import", "tsx", "scripts/release/backfill-employee-desk-evidence.ts", "backfill", "512", "64"], {
    cwd: join(candidate, "finnor-os"), env: { ...process.env, MIGRATIONS_DATABASE_URL: url(database) + "?application_name=desk_killed_backfill" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(backfill);
  backfill.once("exit", () => children.delete(backfill));
  let cliOutput = "";
  backfill.stdout.on("data", chunk => { cliOutput += chunk.toString(); });
  backfill.stderr.on("data", chunk => { cliOutput += chunk.toString(); });
  const exited = once(backfill, "exit");
  let blocked: { pid: number; wait_event: string } | undefined;
  for (let i = 0; i < 200 && !blocked; i++) {
    blocked = (await admin.query(`SELECT pid,wait_event FROM pg_stat_activity WHERE application_name='desk_killed_backfill'
      AND wait_event='advisory' AND query LIKE '%backfill_work_event_evidence%'`)).rows[0];
    if (!blocked) await delay(25);
  }
  assert(blocked, cliOutput);
  assert.deepEqual(await state(admin), partial);
  backfill.kill("SIGKILL");
  const [code, signal] = await exited;
  assert.deepEqual([code, signal], [null, "SIGKILL"]);
  // Retire the orphaned backend before releasing the test lock. A disconnected
  // client that had already committed would legally leave a newer cursor.
  await admin.query("SELECT pg_terminate_backend($1,5000)", [blocked.pid]);
  const killedWal = await wal(admin, cliLsn);
  await block.query(`SELECT pg_advisory_unlock(2310209);
    DROP TRIGGER desk_hold_cursor_commit ON finnor_os.work_event_evidence_upgrade;
    DROP FUNCTION public.desk_hold_cursor_commit()`);
  await close(block);
  assert.deepEqual(await state(admin), partial);
  phases.interrupted = { blocked, signal, cliOutput, unchangedCursor: partial.cursor_id, wal: killedWal };

  phases.resumed = await finishUpgrade(admin);
  const faultLsn = await lsn(admin);
  await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  const { rows: [corrupted] } = await admin.query(`UPDATE finnor_os.work_event_evidence SET event_id=$1
    WHERE event_id=(SELECT event_id FROM finnor_os.work_event_evidence ORDER BY event_id LIMIT 1)
    RETURNING work_id,seq`, [randomUUID()]);
  assert(corrupted);
  await assert.rejects(admin.query("SELECT * FROM finnor_os.certify_work_event_evidence()"), /does not match the canonical event keys/);
  await admin.query("ROLLBACK");
  await assert.rejects(admin.query("SELECT * FROM finnor_os.certify_work_event_evidence()"), /consistent transaction snapshot/);
  const certifyLsn = await lsn(admin);
  const certificate = await certify(admin);
  const indexes = await indexFlags(admin);
  assert.equal(indexes.length, 4);
  assert(indexes.every(index => index.valid && index.ready && index.live));
  phases.complete = { wrongKeyRejected: corrupted, wrongKeyFaultWal: Number((await admin.query(
    "SELECT pg_wal_lsn_diff($1, $2) AS bytes", [certifyLsn, faultLsn])).rows[0].bytes),
    certificate, indexes, wal: await wal(admin, certifyLsn),
    reads: await readBoth({ treasuryVersion: true, treasuryMalformed: true }) };

  const employee = await owner(database, "finnor_app");
  const employeeRole = await employee.query(`SELECT current_user,session_user,rolsuper,rolbypassrls,
    pg_has_role(current_user,'finnor_worker','MEMBER') AS inherits_worker,
    has_table_privilege(current_user,'finnor_os.work_event_evidence','INSERT,UPDATE,DELETE') AS writes_projection,
    has_function_privilege(current_user,'finnor_os.backfill_work_event_evidence(integer)','EXECUTE') AS runs_backfill
    FROM pg_roles WHERE rolname=current_user`);
  assert.deepEqual(employeeRole.rows[0], { current_user: "finnor_app", session_user: "finnor_app", rolsuper: false, rolbypassrls: false,
    inherits_worker: false, writes_projection: false, runs_backfill: false });
  const noScope = await employee.query("SELECT count(*)::int AS rows FROM finnor_os.work_event_evidence");
  await employee.query("SELECT set_config('app.tenant_id',$1,false)", [randomUUID()]);
  const foreignScope = await employee.query("SELECT count(*)::int AS rows FROM finnor_os.work_event_evidence");
  assert.deepEqual([noScope.rows[0].rows, foreignScope.rows[0].rows], [0, 0]);
  await assert.rejects(employee.query("DELETE FROM finnor_os.work_event_evidence"), /permission denied/);
  await close(employee);

  const trafficLsn = await lsn(admin);
  await writeEvidence(candidateRuntime, "evidence_version_cited", { sourceId, ...version(cited), mixed: "new-after-certify" });
  const beforeRollback = await assertBrief(admin, candidateRuntime, assignments[1], assignments[1].actor,
    { treasuryVersion: true, treasuryMalformed: true });
  // Roll application traffic back while leaving canonical new writes and capture in place.
  await candidateRuntime.stop();
  const rolledBack = await assertBrief(admin, legacy, assignments[1], assignments[1].actor,
    { treasuryVersion: true, treasuryMalformed: true });
  assert.deepEqual(beforeRollback, rolledBack);
  await writeEvidence(legacy, "evidence_version_cited", { sourceId, ...version(cited), mixed: "old-after-rollback" });
  candidateRuntime = await startTraffic(candidate, database);
  const forward = await assertBrief(admin, candidateRuntime, assignments[1], assignments[1].actor,
    { treasuryVersion: true, treasuryMalformed: true });
  phases.trafficRollback = { beforeRollback, rolledBack, forward, projectedRows: 2, wal: await wal(admin, trafficLsn), resumedRuntime: candidateRuntime.ready };

  // Confirm the existing eligibility check runs on a fresh cut for both readers.
  await admin.query("UPDATE finnor_os.role_authority_grants SET effect='deny' WHERE role_id=$1", [reviewerRole]);
  phases.restricted = { role: employeeRole.rows[0], noScope: noScope.rows[0], foreignScope: foreignScope.rows[0],
    reads: await readBoth({ eligible: false, treasuryVersion: true, treasuryMalformed: true }) };
  const { rows: canon } = await admin.query(`SELECT e.id,e.seq,e.event_type,e.payload->>'mixed' AS label,stored.event_id
    FROM finnor_os.work_events e LEFT JOIN finnor_os.work_event_evidence stored ON stored.event_id=e.id
    WHERE e.work_id=$1 AND e.payload ? 'mixed' ORDER BY e.seq`, [treasury]);
  assert.deepEqual(canon.map(event => event.seq), [6401, 6402, 6403, 6404, 6405, 6406]);
  assert.deepEqual(canon.map(event => event.event_id), [null, null, ...canon.slice(2).map(event => event.id)]);
  phases.appendOrder = canon;
  await Promise.all([legacy.stop(), candidateRuntime.stop(), worker.stop()]);
  await close(gate);
  await close(admin);
}

let started = false;
try {
  process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
  await cluster.initialise();
  await cluster.start();
  started = true;
  control = await owner("postgres");
  await migrate(old, "postgres", []);
  await control.query(`ALTER ROLE finnor_app LOGIN PASSWORD 'desk-disposable';
    ALTER ROLE finnor_worker LOGIN PASSWORD 'desk-disposable';`);
  const versionInfo = await control.query("SELECT version(),current_setting('fsync') AS fsync,current_setting('synchronous_commit') AS sync_commit");
  proof.postgres = versionInfo.rows[0];
  history = {};
  proof.history = history;
  proof.assignments = assignments;
  for (const size of [64, 6400]) {
    await control.query(`CREATE DATABASE desk_seed_${size} TEMPLATE postgres`);
    const admin = await owner(`desk_seed_${size}`);
    process.env.DATABASE_URL = url(`desk_seed_${size}`);
    await seedFixture(admin, size);
    await closePool();
    await admin.query(`CREATE FUNCTION public.desk_lock_sample(writer boolean) RETURNS double precision
      LANGUAGE plpgsql AS $$
      DECLARE started timestamptz := clock_timestamp();
      BEGIN
        IF writer THEN LOCK TABLE finnor_os.work_events IN ROW EXCLUSIVE MODE;
        ELSE LOCK TABLE finnor_os.work_events IN ACCESS SHARE MODE; END IF;
        RETURN extract(epoch FROM clock_timestamp() - started) * 1000;
      END $$`);
    history[String(size)] = await dbFingerprint(admin);
    await close(admin);
  }
  const results: { round: number; configuration: string; measured: Awaited<ReturnType<typeof measureMigration>> }[] = [];
  proof.lockRuns = results;
  await save();
  for (let round = 1; round <= 3; round++) {
    const pair = [
      { configuration: "pr231", checkout: comparison, migration: baselineSql },
      { configuration: "online", checkout: candidate, migration: upgradeSql },
    ];
    if (round % 2 === 0) pair.reverse();
    for (const { configuration, checkout, migration } of pair) {
      const measured = await measureMigration(`desk_${configuration}_${round}`, checkout, migration);
      results.push({ round, configuration, measured });
      console.log("lock", round, configuration, measured.migrationMs, measured.read.during.max, measured.append.during.max);
      await save();
    }
  }
  const worst = (name: string) => Math.max(...results.filter(row => row.configuration === name).flatMap(row =>
    [row.measured.read.during.max, row.measured.append.during.max]));
  const online = await owner("desk_online_1");
  const writesBeforeBackfill = await relationWrites(online);
  const { result: backfill, ...backfillLocks } = await withLockProbes("desk_online_1", () => finishUpgrade(online));
  const activeLsn = await lsn(online);
  const { result: certificate, ...certifyLocks } = await withLockProbes("desk_online_1", () => certify(online));
  const indexes = await indexFlags(online);
  const onlineWorst = Math.max(worst("online"), backfillLocks.read.during.max, backfillLocks.append.during.max,
    certifyLocks.read.during.max, certifyLocks.append.during.max);
  const attributedPr231 = Math.max(...results.filter(row => row.configuration === "pr231").map(row => row.measured.worstAttributed));
  const attributedOnline = Math.max(1, ...results.filter(row => row.configuration === "online").map(row => row.measured.worstAttributed),
    backfillLocks.worstAttributed, certifyLocks.worstAttributed);
  proof.lockSummary = { inclusive: { pr231Worst: worst("pr231"), onlineWorst, multiplier: worst("pr231") / onlineWorst },
    attributed: { pr231Worst: attributedPr231, onlineConservativeMs: attributedOnline, multiplier: attributedPr231 / attributedOnline } };
  proof.clean = { backfill, certificate, backfillLocks, certifyLocks, certifyWal: await wal(online, activeLsn), indexes,
    writesBeforeBackfill, writesAfterCertification: await relationWrites(online) };
  assert.equal((await state(online)).certified_event_count, certificate.certified_event_count);
  const { rows: [space] } = await online.query(`SELECT pg_total_relation_size('finnor_os.work_event_evidence') AS side_bytes,
    (SELECT count(*)::int FROM finnor_os.work_event_evidence) AS evidence_rows`);
  proof.cleanSpace = space;
  await close(online);
  await save();
  await mixedVersion();
  console.log("mixed-version checks completed");
  await save();

  const performanceTrials: Record<string, object> = {};
  proof.ordinary = performanceTrials;
  for (const [configuration, checkout, database, size] of [
    ["oldSmall", old, "desk_small_ordinary", 64],
    ["onlineLarge", candidate, "desk_online_1", 6400],
    ["pr231Large", comparison, "desk_pr231_1", 6400],
    ["oldLarge", old, "desk_old_large_ordinary", 6400],
  ] as const) {
    const admin = configuration.startsWith("old") ? await clone(database, size) : await owner(database);
    const runtime = await startTraffic(checkout, database);
    const read = await briefTrial(runtime, admin);
    const projectionBefore = configuration === "onlineLarge" ? (await admin.query(
      "SELECT count(*)::int AS n FROM finnor_os.work_event_evidence")).rows[0].n : 0;
    const append = await appendTrial(runtime, admin);
    const projectionAfter = configuration === "onlineLarge" ? (await admin.query(
      "SELECT count(*)::int AS n FROM finnor_os.work_event_evidence")).rows[0].n : 0;
    if (configuration === "onlineLarge") assert.equal(projectionAfter - projectionBefore, 64);
    performanceTrials[configuration] = { runtime: runtime.ready, read, append, extraProjectionInserts: projectionAfter - projectionBefore };
    console.log("ordinary", configuration, Object.fromEntries(Object.entries(read).map(([id, trial]) => [id, (trial as { p99: number }).p99])), append.p99);
    await runtime.stop();
    await close(admin);
    await save();
  }
  assert.equal((await migrate(candidate, "desk_online_1", [])).length, 0);
  proof.idempotentMigration = true;
  proof.finishedAt = new Date().toISOString();
  await save();
} catch (error) {
  proof.error = String((error as Error).stack ?? error);
  await save();
  throw error;
} finally {
  for (const child of children) child.kill("SIGKILL");
  await Promise.allSettled([...clients].map(close));
  await closePool();
  if (started) await cluster.stop();
  await rm(dir, { recursive: true, force: true });
}
