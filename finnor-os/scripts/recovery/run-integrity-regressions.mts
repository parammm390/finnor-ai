/** Shared execution mechanics for the declared data and dispatch regression
 * entrypoints. No externally supplied database is used. Every named case must
 * actually pass; skips and unexpected case counts are failures. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import pg from "pg";
import { disposablePostgres } from "./disposable-postgres.mjs";

const workspace = resolve(import.meta.dirname, "../..");
export async function verifyIntegrityRegressions(configuration: {
  name: "data" | "dispatch";
  qualification: string;
  suites: Array<{ path: string; expected: number }>;
  sources: string[];
}) {
const args = process.argv.slice(2);
assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Use --output <directory>");
const output = resolve(args[1] ?? join(workspace, "docs/recovery/evidence/" + configuration.name + "-integrity"));
const suites = configuration.suites;
const sourcePaths = [...new Set(["scripts/recovery/disposable-postgres.mts", "scripts/recovery/run-integrity-regressions.mts",
  "scripts/recovery/verify-" + configuration.name + "-integrity.mts", "vitest.config.ts", ...configuration.sources, ...suites.map(suite => suite.path)])];
const expectedTests = suites.reduce((sum, suite) => sum + suite.expected, 0);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function sourceInventory() {
  return Promise.all(sourcePaths.map(async path => ({ path, sha256: digest(await readFile(join(workspace, path))) })));
}
const sanitize = (value: string) => value.replaceAll(workspace, "<checkout>/finnor-os").replaceAll(root, "<owned-disposable-directory>")
  .replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, "postgres://[REDACTED]@");
const startedAt = new Date().toISOString(), began = performance.now();
await mkdir(output, { recursive: true, mode: 0o700 });
const root = await mkdtemp(join(tmpdir(), "finnor-" + configuration.name + "-integrity-"));
let cluster: Awaited<ReturnType<typeof disposablePostgres>> | undefined;
let log = "";
const report: Record<string, unknown> = {
  schema: "finnor.recovery." + configuration.name + "-integrity-regressions.v1", status: "RUNNING", startedAt,
  command: "node --import=tsx scripts/recovery/verify-" + configuration.name + "-integrity.mts --output <directory>",
  node: process.version, expectedTests,
  qualification: configuration.qualification,
  providerManagedExtensions: { mode: "OMITTED_BY_EXISTING_NON_PRODUCTION_TEST_SEAM", names: ["pg_cron", "pg_graphql", "pg_net", "pgmq"] },
};
try {
  report.sourceFiles = await sourceInventory();
  cluster = await disposablePostgres(root, "regressions");
  await cluster.start(); await cluster.createDatabase();
  const connection = new pg.Client({ connectionString: cluster.url() }); await connection.connect();
  try { report.postgresVersion = (await connection.query("SHOW server_version")).rows[0].server_version; }
  finally { await connection.end(); }
  const environment: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: cluster.url(), NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging",
    FINNOR_TEST_MANAGED_EXTENSIONS: "omit", SECRETS_PROVIDER: "env" };
  for (const name of Object.keys(environment)) if (name.startsWith("FINNOR_RECOVERY_") || name === "AUTH_DEV_BYPASS") delete environment[name];
  const rawReport = join(root, "vitest-results.json");
  const exitCode = await new Promise<number>((yes, no) => {
    const child = spawn(process.execPath, [join(workspace, "node_modules/vitest/vitest.mjs"), "run", ...suites.map(suite => suite.path),
      "--reporter=default", "--reporter=json", "--outputFile.json=" + rawReport],
    { cwd: workspace, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", chunk => { log += chunk.toString(); process.stdout.write(sanitize(chunk.toString())); });
    child.stderr!.on("data", chunk => { log += chunk.toString(); process.stderr.write(sanitize(chunk.toString())); });
    child.once("error", no); child.once("close", code => yes(code ?? 1));
  });
  report.vitestExitCode = exitCode;
  const results = JSON.parse(await readFile(rawReport, "utf8"));
  // Publish portable paths while retaining Vitest's complete test-level output.
  for (const file of results.testResults) {
    file.name = relative(workspace, file.name);
    file.message = sanitize(file.message);
    for (const test of file.assertionResults) if (test.failureMessages) test.failureMessages = test.failureMessages.map(sanitize);
  }
  await writeFile(join(output, "vitest-results.json"), JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
  assert.equal(exitCode, 0, "Vitest process failed"); assert.equal(results.success, true);
  assert.equal(results.numTotalTests, expectedTests); assert.equal(results.numPassedTests, expectedTests);
  assert.equal(results.numFailedTests, 0); assert.equal(results.numPendingTests, 0); assert.equal(results.numTodoTests, 0);
  assert.equal(results.testResults.length, suites.length);
  report.suites = suites.map(suite => {
    const file = results.testResults.find((file: { name: string }) => file.name === suite.path);
    assert(file, "Missing declared suite: " + suite.path); assert.equal(file.status, "passed");
    assert.equal(file.assertionResults.length, suite.expected, "Declared case count changed: " + suite.path);
    for (const test of file.assertionResults) assert.equal(test.status, "passed", "Skipped or failed: " + test.fullName);
    // Vitest's JSON start/end window excludes beforeAll/afterAll. The total
    // elapsedMs below includes cluster creation, migration, tests and teardown.
    return { path: suite.path, passed: file.assertionResults.length, failed: 0, skipped: 0, caseExecutionWindowMs: file.endTime - file.startTime };
  });
  assert.deepEqual(await sourceInventory(), report.sourceFiles, "Recovery regression source changed during verification");
  report.status = "PASS"; report.passed = expectedTests; report.failed = 0; report.skipped = 0;
} catch (error) {
  report.status = "FAIL"; report.failure = sanitize(String(error)); process.exitCode = 1;
} finally {
  try { await cluster?.stop(); await rm(root, { recursive: true, force: false }); }
  catch (error) { report.status = "FAIL"; report.cleanupFailure = sanitize(String(error)); process.exitCode = 1; }
  report.finishedAt = new Date().toISOString(); report.elapsedMs = performance.now() - began;
  await writeFile(join(output, "regression.log"), sanitize(log), { mode: 0o600 });
  await writeFile(join(output, configuration.name + "-integrity-report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log("RECOVERY", configuration.name.toUpperCase(), "INTEGRITY", report.status, "—", report.passed ?? 0, "passed,", report.skipped ?? "unknown", "skipped");
  if (report.failure) console.error(report.failure);
}
}
