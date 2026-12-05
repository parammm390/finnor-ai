/** Measures the complete real signed financial/source regression, including its
 * ingestion, lineage, authorization, cache and result-recomputation work. This is
 * a separate cost receipt, not a behavior-equivalent old/new comparison. */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
const [output] = process.argv.slice(2), originalUrl = process.env.DATABASE_URL;
assertDisposableDatabaseTarget(originalUrl, "consumer cost replay");
if (!output || !originalUrl || !/^\/finnor_retention_[a-z0-9_]+$/.test(new URL(originalUrl).pathname)) throw new Error("Owned disposable retention database and output required");
const url = new URL(originalUrl); url.searchParams.set("application_name", "retention_consumers_all_1");
const temporary = await mkdtemp(join(tmpdir(), "finnor-consumer-cost-")), jsonPath = join(temporary, "tests.json");
const client = new pg.Client({ connectionString: originalUrl }); await client.connect();
const roles = [new URL(originalUrl).username, "finnor_app", "finnor_worker"];
if (!roles.every(role => /^[a-z0-9_]+$/.test(role))) throw new Error("Unsupported disposable role name");
const settings: Record<string, string> = { "auto_explain.log_min_duration": "0", "auto_explain.log_analyze": "on", "auto_explain.log_buffers": "on", "auto_explain.log_wal": "on", "auto_explain.log_nested_statements": "on", "auto_explain.log_format": "json", "auto_explain.log_timing": "off", "auto_explain.sample_rate": "1", "auto_explain.log_parameter_max_length": "0" };
const previous = new Map<string, string[]>();
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
try {
  // Only logging configuration changes; never grant an application SQL privilege.
  for (const role of roles) {
    const saved = (await client.query("SELECT coalesce(s.setconfig,'{}') AS settings FROM pg_roles r LEFT JOIN pg_db_role_setting s ON s.setrole=r.oid AND s.setdatabase=0 WHERE r.rolname=$1", [role])).rows[0]?.settings;
    if (!saved) throw new Error("Expected existing disposable runtime role");
    previous.set(role, saved);
    for (const [name, value] of Object.entries(settings)) await client.query(`ALTER ROLE "${role}" SET ${name} TO ${quote(value)}`);
  }
  await client.query("SELECT pg_stat_reset()");
  const lsn = (await client.query("SELECT pg_current_wal_insert_lsn()::text lsn")).rows[0].lsn;
  const file = await open(join(temporary, "tests.log"), "w"), start = performance.now();
  let code: number | null;
  try {
    code = await new Promise((done, fail) => {
      const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "tests/integration/financial-source-disposition.test.ts", "--maxWorkers=1", "--fileParallelism=false", "--reporter=json", `--outputFile=${jsonPath}`], { cwd: resolve(import.meta.dirname, "../.."), env: { ...process.env, DATABASE_URL: url.toString(), ADMIN_DATABASE_URL: url.toString(), NODE_ENV: "test", LOG_LEVEL: "silent" }, stdio: ["ignore", file.fd, file.fd] });
      child.once("error", fail); child.once("close", done);
    });
  } finally { await file.close(); }
  const durationMs = performance.now() - start;
  const rawTests = await readFile(jsonPath, "utf8"), tests = JSON.parse(rawTests);
  if (code !== 0 || tests.numFailedTests || tests.numPassedTests !== 1) throw new Error("Consumer cost replay did not pass its complete observable assertions");
  await client.query("SELECT pg_stat_clear_snapshot()");
  const tableStats = (await client.query("SELECT relname,seq_scan,seq_tup_read,idx_scan,idx_tup_fetch,n_tup_ins,n_tup_upd,n_tup_del FROM pg_stat_user_tables WHERE schemaname='finnor_os' AND(seq_scan>0 OR idx_scan>0 OR n_tup_ins>0 OR n_tup_upd>0 OR n_tup_del>0) ORDER BY relname")).rows;
  const clusterWalBytes = (await client.query("SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::text bytes", [lsn])).rows[0].bytes;
  const testFile = "tests/integration/financial-source-disposition.test.ts";
  const receipt = { schema: "finnor.retention-consumer-cost.v1", tag: "retention_consumers_all_1", status: "PASS", durationMs, clusterWalBytes,
    testRunStartedAt: new Date(tests.startTime).toISOString(),
    vitestCounts: { passed: tests.numPassedTests, failed: tests.numFailedTests, pending: tests.numPendingTests },
    originalVitestReceiptSha256: createHash("sha256").update(rawTests).digest("hex"),
    mutationRows: tableStats.reduce((n, row) => n + Number(row.n_tup_ins) + Number(row.n_tup_upd) + Number(row.n_tup_del), 0), tableStats,
    tests: tests.testResults.flatMap((suite: any) => suite.assertionResults.map((test: any) => ({ fullName: test.fullName, status: test.status, durationMs: test.duration }))),
    testFile, testSha256: createHash("sha256").update(await readFile(resolve(import.meta.dirname, "../..", testFile))).digest("hex"),
    accounting: "Whole signed regression, including fixture ingestion, native source parsing, rights changes, mixed-result recomputation, memory cache recovery and independent reads. All app/admin/worker sessions carry the measured tag. Timing includes test startup and logging; WAL is cluster-wide. Native parse assertion during archive race requires exactly three real parses, once per unchanged exact source. This is not a 1x/100x baseline/candidate cost comparison." };
  await mkdir(dirname(resolve(output)), { recursive: true }); await writeFile(output, JSON.stringify(receipt, null, 2) + "\n");
  console.log(JSON.stringify({ status: "PASS", durationMs, mutationRows: receipt.mutationRows }));
} finally {
  for (const [role, saved] of previous) for (const name of Object.keys(settings)) {
    const old = saved.find(value => value.startsWith(name + "="));
    await client.query(old ? `ALTER ROLE "${role}" SET ${name} TO ${quote(old.slice(name.length + 1))}` : `ALTER ROLE "${role}" RESET ${name}`);
  }
  await client.end();
}
