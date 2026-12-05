import EmbeddedPostgres from "embedded-postgres";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { migrate } from "../../packages/db/migrate";

const root = resolve(import.meta.dirname, "../.."), output = resolve(root, process.argv[2] ?? "verification/budget-ledger/results/llm-tests");
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "finnor-llm-ledger-"));
let database: EmbeddedPostgres | undefined, exitCode = 1;
const files = ["tests/integration/llm-usage-ledger.test.ts", "tests/unit/llm-routing-observability.test.ts"];
const sourcePaths = [...files, "packages/tools/src/llm.ts", "packages/tools/src/llm-usage-ledger.ts",
  "packages/db/index.ts", "packages/db/migrations/0207_llm_usage_ledger.sql", "verification/budget-ledger/run-llm-tests.mts"];
const sourceCut = () => Promise.all(sourcePaths.map(async path => ({ path,
  sha256: createHash("sha256").update(await readFile(join(root, path))).digest("hex") })));
const sourceBefore = await sourceCut();
try {
  const port = await new Promise<number>((resolvePort, reject) => {
    const socket = createServer(); socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => { const address = socket.address();
      if (!address || typeof address === "string") return reject(new Error("No fixture port"));
      socket.close(() => resolvePort(address.port)); });
  });
  database = new EmbeddedPostgres({ databaseDir: directory, user: "finnor", password: "finnor", port,
    persistent: false, onLog: () => undefined });
  await database.initialise(); await appendFile(join(directory, "postgresql.conf"), "\nunix_socket_directories=''\n");
  await database.start(); await database.createDatabase("llm_ledger_tests");
  const adminUrl = `postgres://finnor:finnor@127.0.0.1:${port}/llm_ledger_tests`;
  process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
  await migrate(adminUrl);
  const admin = database.getPgClient("llm_ledger_tests", "127.0.0.1"); await admin.connect();
  await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'"); await admin.end();
  const args = ["node_modules/vitest/vitest.mjs", "run", ...files, "--maxWorkers=1", "--fileParallelism=false",
    "--reporter=json", "--outputFile=" + join(output, "vitest.json")];
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, NODE_ENV: "test",
    DATABASE_URL: `postgres://finnor_app:finnor_app@127.0.0.1:${port}/llm_ledger_tests`, LEDGER_TEST_ADMIN_DATABASE_URL: adminUrl,
    LEDGER_TEST_EVIDENCE_DIR: join(output, "rollover-provider-evidence") },
    stdio: ["ignore", "pipe", "pipe"] });
  let consoleOutput = ""; child.stdout.on("data", data => { consoleOutput += data; }); child.stderr.on("data", data => { consoleOutput += data; });
  const code = await new Promise<number | null>((resolveExit, reject) => { child.once("error", reject); child.once("exit", resolveExit); });
  await writeFile(join(output, "console.log"), consoleOutput);
  const result = JSON.parse(await readFile(join(output, "vitest.json"), "utf8"));
  const sourceAfter = await sourceCut(), sourcesUnchanged = JSON.stringify(sourceBefore) === JSON.stringify(sourceAfter);
  const rolloverEvidence: Array<{ path: string; sha256: string }> = [];
  const missingRolloverEvidence: string[] = [];
  for (const variant of ["normal", "settlement-fallback"]) for (const name of ["case", "provider-journal", "handler-journal", "snapshots"]) {
    const path = `rollover-provider-evidence/${variant}/${name}.json`;
    try { rolloverEvidence.push({ path, sha256: createHash("sha256").update(await readFile(join(output, path))).digest("hex") }); }
    catch { missingRolloverEvidence.push(path); }
  }
  const planEvidencePath = "rollover-provider-evidence/prepared-plan-counters.json";
  let preparedPlanEvidence: { path: string; sha256: string } | null = null;
  try { preparedPlanEvidence = { path: planEvidencePath,
    sha256: createHash("sha256").update(await readFile(join(output, planEvidencePath))).digest("hex") }; } catch { /* Kept explicit in the manifest and failure result. */ }
  exitCode = code === 0 && result.success && result.numTotalTests > 0 && result.numPendingTests === 0 && sourcesUnchanged
    && !missingRolloverEvidence.length && preparedPlanEvidence ? 0 : 1;
  await writeFile(join(output, "manifest.json"), JSON.stringify({ schema: "finnor.llm-ledger-tests.v1", startedAt,
    finishedAt: new Date().toISOString(), exitCode, childExitCode: code, total: result.numTotalTests,
    passed: result.numPassedTests, failed: result.numFailedTests, skipped: result.numPendingTests,
    qualification: "REAL_POSTGRES_APP_ROLE_NATIVE_HTTP_AND_PROCESS_EXIT_FIXTURES_NO_LIVE_BILLING",
    rolloverQualification: "CONTROLLED_PRIOR_DAY_ADMISSION_WALL_CLOCK_THROUGH_REAL_COMPLETE_AND_HTTP_NOT_REAL_TIME_MIDNIGHT_PASSAGE",
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), node: process.version,
    sourcesUnchanged, sourceBefore, sourceAfter, files: sourceAfter, rolloverEvidence, missingRolloverEvidence,
    preparedPlanEvidence }, null, 2) + "\n");
  console.log(JSON.stringify({ exitCode, total: result.numTotalTests, passed: result.numPassedTests, failed: result.numFailedTests, skipped: result.numPendingTests }));
} catch (error) {
  exitCode = 1; console.error(error);
  await writeFile(join(output, "infrastructure-failure.json"), JSON.stringify({ exitCode, error: String(error) }) + "\n");
} finally {
  try { await database?.stop(); await rm(directory, { recursive: true, force: true }); }
  catch (error) { exitCode = 1; console.error(error); }
}
// embedded-postgres installs a beforeExit hook; preserve the actual test result.
process.exit(exitCode);
