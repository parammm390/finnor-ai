import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { MIGRATIONS } from "../../packages/db/migrations-bundle";

// The production migration is executed byte-for-byte by the real migrator.
// Disposable-DB event triggers only expose its phase and pause just before
// commit. Their advisory locks make the concurrency observations deterministic.
const root = resolve(import.meta.dirname, "../..");
const output = resolve(root, process.argv[2] ?? "verification/budget-ledger/results/provider-migration-lock");
const name = "0208_provider_budget_ledger.sql";
const trackedPaths = ["packages/db/migrations/" + name, "packages/db/migrations-bundle.ts",
  "packages/db/migrate.ts", "verification/budget-ledger/provider-migration-lock.mts"];
const hashSources = async () => Object.fromEntries(await Promise.all(trackedPaths.map(async path =>
  [path, createHash("sha256").update(await readFile(join(root, path))).digest("hex")])));
const save = (file: string, value: unknown) => writeFile(join(output, file), JSON.stringify(value, null, 2) + "\n");
const startedAt = new Date().toISOString(), sourceBefore = await hashSources();
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "finnor-provider-migration-"));
const observations: Array<Record<string, unknown>> = [];
const clients: pg.Client[] = [];
let postgres: EmbeddedPostgres | undefined, admin: pg.Client | undefined, gate: pg.Client | undefined;
let migrationPending: Promise<unknown> | undefined, writerPending: Promise<unknown> | undefined;
let migrationPid: number | undefined, writerPid: number | undefined, exitCode = 1;
const report: Record<string, unknown> = { schema: "finnor.provider-migration-lock.v1", startedAt,
  qualification: "REAL_POSTGRES_MIGRATOR_AND_APP_ROLE_CONCURRENT_COUNTER_TRANSACTIONS_NO_LIVE_PROVIDER",
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  sourceBefore, limitations: ["Legacy binaries must be drained at rollout. The intentionally queued post-migration writer is rolled back; this lock does not prevent old binaries writing after commit."] };

async function connect(connectionString: string, applicationName: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString, application_name: applicationName });
  clients.push(client); await client.connect(); return client;
}
async function observe(label: string): Promise<Array<Record<string, unknown>>> {
  const rows = (await admin!.query(`SELECT a.pid,a.application_name,a.state,a.wait_event_type,a.wait_event,
      l.locktype,l.mode,l.granted,l.relation::regclass::text AS relation,l.classid,l.objid,l.objsubid,
      pg_blocking_pids(a.pid) AS blockers
    FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
    WHERE a.application_name LIKE 'budget-migration-%'
      AND (l.relation='finnor_os.api_rate_limits'::regclass OR (l.locktype='advisory' AND l.classid=208))
    ORDER BY a.application_name,l.locktype,l.mode,l.granted`)).rows;
  observations.push({ label, at: new Date().toISOString(), rows }); return rows;
}
async function until(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + label);
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
}

try {
  const bundled = MIGRATIONS.find(file => file.name === name);
  assert(bundled, "The release bundle must include the migration");
  assert.equal(bundled.sql, await readFile(join(root, "packages/db/migrations", name), "utf8"), "Bundle and source SQL must be identical");
  const port = await new Promise<number>((resolvePort, reject) => {
    const socket = createServer(); socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => { const address = socket.address();
      if (!address || typeof address === "string") return reject(new Error("Fixture port unavailable"));
      socket.close(() => resolvePort(address.port)); });
  });
  postgres = new EmbeddedPostgres({ databaseDir: directory, user: "finnor", password: "fixture", port, persistent: false,
    postgresFlags: ["-c", "unix_socket_directories=", "-c", "shared_buffers=32MB", "-c", "max_connections=12", "-c", "jit=off"],
    onLog: () => undefined });
  await postgres.initialise(); await postgres.start(); await postgres.createDatabase("migration_lock");
  const adminUrl = `postgres://finnor:fixture@127.0.0.1:${port}/migration_lock`;
  const appUrl = `postgres://finnor_app:fixture@127.0.0.1:${port}/migration_lock`;
  process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
  const prerequisiteMigrations = await migrate(adminUrl, MIGRATIONS.filter(file => file.name !== name));
  report.prerequisiteMigrationCount = prerequisiteMigrations.length;
  admin = await connect(adminUrl, "budget-migration-observer");
  await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'fixture'");
  await admin.query("SET app.test_vertical_mode='explicit'");
  const tenantId = randomUUID(), day = "2026-12-05";
  const key = `budget:${tenantId}:parallel:capability_submissions:${day}`;
  const markerKey = `budget-reservation:${tenantId}:parallel:capability_submissions:${day}:legacy-fixture`;
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Migration lock fixture')", [tenantId, "migration-lock-" + tenantId]);
  await admin.query("INSERT INTO finnor_os.api_rate_limits(bucket_key,window_started_at,count) VALUES($1,$3::timestamptz,1),($2,$3::timestamptz,1)", [key, markerKey, day + "T00:00:00Z"]);
  // This test-only DDL leaves the production migration SQL unmodified. The
  // phase lock would already be held if the opening table were created before
  // the legacy writer drained, so the test fails on the old racy migration.
  await admin.query(`CREATE FUNCTION public.budget_migration_test_gate() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TAG='CREATE TABLE' AND EXISTS (
        SELECT 1 FROM pg_event_trigger_ddl_commands() WHERE object_identity='finnor_os.provider_budget_opening_balances') THEN
        PERFORM pg_advisory_xact_lock(208,4209);
      END IF;
      IF TG_TAG='CREATE TRIGGER' AND EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgname='provider_budget_legacy_release' AND tgrelid='finnor_os.api_rate_limits'::regclass) THEN
        PERFORM pg_advisory_xact_lock(208,4208);
      END IF;
    END $$;
    CREATE EVENT TRIGGER budget_migration_test_gate ON ddl_command_end
      WHEN TAG IN ('CREATE TABLE','CREATE TRIGGER') EXECUTE FUNCTION public.budget_migration_test_gate()`);
  gate = await connect(adminUrl, "budget-migration-gate");
  await gate.query("SELECT pg_advisory_lock(208,4208)");
  const firstWriter = await connect(appUrl, "budget-migration-legacy-first");
  assert.equal((await firstWriter.query("SELECT current_user AS role")).rows[0].role, "finnor_app");
  await firstWriter.query("BEGIN");
  await firstWriter.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
  await firstWriter.query("UPDATE finnor_os.api_rate_limits SET count=count+1 WHERE bucket_key IN ($1,$2)", [key, markerKey]);

  const migrationUrl = new URL(adminUrl); migrationUrl.searchParams.set("application_name", "budget-migration-applying");
  migrationPending = migrate(migrationUrl.toString(), MIGRATIONS);
  void migrationPending.catch(() => undefined);
  await until(async () => {
    const rows = (await admin!.query(`SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
      WHERE a.application_name='budget-migration-applying' AND l.relation='finnor_os.api_rate_limits'::regclass
        AND l.mode='ShareRowExclusiveLock' AND NOT l.granted`)).rows;
    migrationPid = rows[0]?.pid; return Boolean(migrationPid);
  }, "migration waiting before its opening snapshot");
  const beforeSnapshot = await observe("first-writer-uncommitted-migration-waits-before-opening-table");
  assert(!beforeSnapshot.some(row => row.pid === migrationPid && row.locktype === "advisory" && row.objid === 4209),
    "Opening table must not be created before the legacy writer commits");
  await firstWriter.query("COMMIT");
  await until(async () => Boolean((await admin!.query(`SELECT 1 FROM pg_locks
    WHERE pid=$1 AND locktype='advisory' AND classid=208 AND objid=4208 AND NOT granted`, [migrationPid])).rows.length),
  "migration paused after trigger installation before commit");
  const beforeCommit = await observe("migration-holds-table-lock-after-opening-snapshot-and-trigger-installation");
  assert(beforeCommit.some(row => row.pid === migrationPid && row.mode === "ShareRowExclusiveLock" && row.granted),
    "The migration must retain its legacy writer exclusion until commit");
  assert(beforeCommit.some(row => row.pid === migrationPid && row.locktype === "advisory" && row.objid === 4209 && row.granted),
    "The production opening table must have been created before the final trigger gate");
  const secondWriter = await connect(appUrl, "budget-migration-legacy-second");
  writerPid = Number((await secondWriter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
  await secondWriter.query("BEGIN");
  writerPending = secondWriter.query("UPDATE finnor_os.api_rate_limits SET count=count+1 WHERE bucket_key=$1 RETURNING count", [key]);
  void writerPending.catch(() => undefined);
  await until(async () => Boolean((await admin!.query(`SELECT 1 FROM pg_locks WHERE pid=$1
    AND relation='finnor_os.api_rate_limits'::regclass AND mode='RowExclusiveLock' AND NOT granted`, [writerPid])).rows.length),
  "second legacy writer blocked until migration commit");
  const blockedWriter = await observe("second-writer-blocked-after-snapshot-until-migration-commit");
  assert(blockedWriter.some(row => row.pid === writerPid && Array.isArray(row.blockers) && row.blockers.includes(migrationPid)),
    "The second writer must be blocked by the actual migration backend");
  report.uncommittedVisibility = (await admin.query(`SELECT to_regclass('finnor_os.provider_budget_opening_balances')::text AS opening_table,
    EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='provider_budget_legacy_release' AND tgrelid='finnor_os.api_rate_limits'::regclass) AS release_trigger`)).rows[0];
  assert.deepEqual(report.uncommittedVisibility, { opening_table: null, release_trigger: false });
  await gate.query("SELECT pg_advisory_unlock(208,4208)");
  const applied = await migrationPending; migrationPending = undefined;
  assert.deepEqual(applied, [name]);
  report.applied = applied;
  const provisionalWrite = await writerPending as pg.QueryResult; writerPending = undefined;
  assert.equal(provisionalWrite.rows[0]?.count, 3);
  report.queuedWriterAfterMigration = { role: "finnor_app", provisionalCount: provisionalWrite.rows[0]?.count, disposition: "ROLLED_BACK" };
  await secondWriter.query("ROLLBACK");
  await observe("migration-committed-and-queued-writer-rolled-back");
  const rows = {
    opening: (await admin.query("SELECT tenant_id,provider,metric,unit,accepted_day::text,quantity,source_bucket_key,observed_at FROM finnor_os.provider_budget_opening_balances ORDER BY provider,accepted_day")).rows,
    counters: (await admin.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key IN ($1,$2) ORDER BY bucket_key", [key, markerKey])).rows,
    triggers: (await admin.query(`SELECT tgname,tgenabled,pg_get_triggerdef(oid) AS definition FROM pg_trigger
      WHERE tgrelid='finnor_os.api_rate_limits'::regclass AND tgname='provider_budget_legacy_release'`)).rows,
    migration: (await admin.query("SELECT name,source_sha256 FROM finnor_os._migrations WHERE name=$1", [name])).rows,
  };
  await save("rows.json", rows);
  assert.equal(rows.opening.length, 1, "Reservation markers must not be counted a second time");
  assert.equal(rows.opening[0].quantity, "2");
  assert.equal(rows.opening[0].tenant_id, tenantId);
  assert.equal(rows.opening[0].source_bucket_key, key);
  assert.equal(rows.opening[0].unit, "submissions");
  assert.equal(rows.opening[0].provider, "parallel");
  assert.equal(rows.opening[0].accepted_day, day);
  assert.equal(rows.counters.length, 2);
  assert(rows.counters.every(row => row.count === 2));
  assert.equal(rows.triggers.length, 1);
  assert.equal(rows.triggers[0].tgenabled, "O");
  assert.equal(rows.migration[0].source_sha256, sourceBefore["packages/db/migrations/" + name]);
  report.checks = ["Release bundle matches exact SQL", "Uncommitted legacy app-role debit blocks migration before opening table creation",
    "Opening snapshot includes the drained committed debit", "Reservation marker does not duplicate the opening balance",
    "Legacy app-role write stays blocked through final trigger installation and commit", "Opening balance and active release trigger become visible together",
    "Original tenant/provider/UTC day/submission unit preserved", "Migrator stores the exact SQL checksum"];
  report.status = "PASS"; exitCode = 0;
} catch (error) {
  report.status = "FAIL";
  report.error = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack?.replaceAll(root, "<checkout>") } : String(error);
  console.error(report.error);
} finally {
  try { await gate?.query("SELECT pg_advisory_unlock_all()"); } catch { /* Backend may already be closed. */ }
  if (admin) {
    for (const pid of [migrationPid, writerPid].filter(Boolean)) {
      try { await admin.query("SELECT pg_cancel_backend($1)", [pid]); } catch { /* Cleanup continues after an assertion failure. */ }
    }
  }
  await Promise.allSettled(clients.filter(client => client !== admin).map(client => client.end()));
  await Promise.allSettled([migrationPending, writerPending].filter(Boolean));
  await admin?.end().catch(() => undefined);
  try { await postgres?.stop(); await rm(directory, { recursive: true, force: true }); }
  catch (error) { exitCode = 1; report.cleanupError = String(error); }
  const sourceAfter = await hashSources();
  report.sourceAfter = sourceAfter;
  if (JSON.stringify(sourceBefore) !== JSON.stringify(sourceAfter)) { exitCode = 1; report.sourceChanged = true; }
  if (exitCode) report.status = "FAIL";
  report.finishedAt = new Date().toISOString(); report.exitCode = exitCode;
  await save("lock-observations.json", observations); await save("result.json", report);
}
console.log(JSON.stringify({ status: report.status, exitCode, checks: Array.isArray(report.checks) ? report.checks.length : 0 }));
// embedded-postgres installs a beforeExit hook; never replace a failed check with zero.
process.exit(exitCode);
