import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withLocalPostgres } from "./local-postgres.mts";
import { MIGRATIONS } from "../../packages/db/migrations-bundle.ts";

// A separate receipt directory prevents a contender from replacing historical
// results. Each database and its child test process share one network namespace.
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outputArg = process.argv.find(value => value.startsWith("--output="))?.slice(9);
assert.ok(outputArg, "Specify --output=<new receipt directory>");
const output = resolve(projectRoot, outputArg);
await mkdir(output);

const sourcePaths = [
  "packages/db/compute-control.ts", "packages/db/compute-telemetry.ts",
  "packages/db/migrations/0207_compute_telemetry_aggregate.sql",
  "packages/db/migrations-bundle.ts", "packages/db/migrate.ts", "packages/db/migration-order.ts",
  "packages/db/production-target-guard.ts", "packages/db/seed.ts", "packages/db/index.ts",
  "packages/db/compute-contract.ts",
  "apps/worker/src/telemetry.ts", "apps/worker/src/sse-server.ts",
  "apps/worker/src/heartbeat.ts", "apps/worker/src/sse/gateway.ts", "apps/worker/src/queue.ts",
  "apps/api/lib/backpressure.ts",
  "scripts/compute-telemetry/verify-candidate-contracts.mts",
  "scripts/compute-telemetry/fixture.mts", "scripts/compute-telemetry/local-postgres.mts",
  "scripts/compute-telemetry/verify.mts", "scripts/compute-telemetry/verify-collector.mts",
  "scripts/compute-telemetry/verify-storage.mts",
  "tests/unit/compute-control-leadership.test.ts", "tests/unit/compute-telemetry-publisher.test.ts",
  "tests/unit/compute-telemetry-sse-drain.test.ts", "tests/unit/scope3-compute-contract.test.ts",
  "tests/integration/scope3-compute-plane.test.ts", "tests/integration/compute-telemetry-publication.test.ts",
  "tests/integration/compute-telemetry-runtime-roles.test.ts",
];
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const sourceHashes = async () => Object.fromEntries(await Promise.all(sourcePaths.map(async path =>
  [path, sha256(await readFile(resolve(projectRoot, path)))])));
const before = await sourceHashes();
async function migrationLineage() {
  const names = (await readdir(resolve(projectRoot, "packages/db/migrations"))).filter(name => name.endsWith(".sql")).sort();
  assert.deepEqual([...MIGRATIONS.map(value => value.name)].sort(), names);
  const rows = await Promise.all(names.map(async name => {
    const bytes = await readFile(resolve(projectRoot, "packages/db/migrations", name));
    assert.equal(MIGRATIONS.find(value => value.name === name)?.sql, bytes.toString("utf8"),
      "The deployed in-memory bundle must equal the tested SQL source: " + name);
    return [name, sha256(bytes)];
  }));
  return { files: rows.length, orderedSourceSha256: sha256(Buffer.from(JSON.stringify(rows))), bundleMatchesEverySource: true };
}
const beforeLineage = await migrationLineage();
const stages: Array<{ stage: string; passed: number; receipt: string }> = [];

async function child(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return await new Promise<string>((resolveResult, reject) => {
    const command = spawn(process.execPath, args, { cwd: projectRoot, env,
      stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    command.stdout.on("data", value => { stdout += value; });
    command.stderr.on("data", value => { stderr += value; });
    command.once("error", reject);
    command.once("exit", code => code === 0 ? resolveResult(stdout)
      : reject(new Error(`Verification child exited ${code}: ${stdout.slice(-12000)}\n${stderr.slice(-12000)}`)));
  });
}

async function save(stage: string, result: Record<string, unknown>, passed: number) {
  const receipt = `${stage}.json`;
  await writeFile(resolve(output, receipt), JSON.stringify(result, null, 2) + "\n");
  stages.push({ stage, passed, receipt });
  console.log(JSON.stringify({ stage, passed }));
}

for (const [stage, script] of [
  ["transitions", "verify.mts"], ["collector", "verify-collector.mts"], ["storage", "verify-storage.mts"],
] as const) {
  const result = JSON.parse(await child(["--import=tsx", `scripts/compute-telemetry/${script}`]));
  assert.ok(Number.isInteger(result.passed) && result.passed > 0);
  await save(stage, result, result.passed);
}

async function runVitest(stage: string, tests: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const stdout = await child(["node_modules/vitest/vitest.mjs", "run", ...tests,
    "--reporter=json", "--maxWorkers=1", "--fileParallelism=false"],
  { ...process.env, CI: "1", LOG_LEVEL: "silent", ...extraEnv });
  const line = stdout.split(/\r?\n/).reverse().find(value => value.startsWith('{"numTotalTestSuites"'));
  assert.ok(line, "Vitest must emit its JSON receipt");
  const raw = JSON.parse(line);
  assert.equal(raw.success, true);
  assert.equal(raw.numPendingTests, 0);
  assert.equal(raw.numFailedTests, 0);
  assert.equal(raw.numPassedTests, raw.numTotalTests);
  // Vitest's host-specific absolute filenames are transport metadata. Preserve
  // every assertion and duration while making only these names repo-relative.
  const normalized = { ...raw, testResults: raw.testResults.map((result: Record<string, unknown>) => ({
    ...result, name: relative(projectRoot, String(result.name)),
  })) };
  await save(stage, normalized, raw.numPassedTests);
}

await runVitest("publisher-unit", [
  "tests/unit/compute-control-leadership.test.ts", "tests/unit/compute-telemetry-publisher.test.ts",
  "tests/unit/compute-telemetry-sse-drain.test.ts",
]);

for (const [stage, tests] of [
  ["full-schema-contracts", ["tests/unit/scope3-compute-contract.test.ts",
    "tests/integration/scope3-compute-plane.test.ts", "tests/integration/compute-telemetry-publication.test.ts"]],
  ["runtime-roles", ["tests/integration/compute-telemetry-runtime-roles.test.ts"]],
] as const) {
  await withLocalPostgres(async db => {
    const admin = await db.client();
    const database = "finnor_scope3_cert_" + randomUUID().replaceAll("-", "_");
    await admin.query("CREATE DATABASE " + database);
    const url = new URL(db.connectionString); url.pathname = "/" + database;
    await runVitest(stage, [...tests], { DATABASE_URL: url.toString(),
      FINNOR_SCOPE3_CERTIFICATION: "1", FINNOR_SCOPE3_DISPOSABLE_DB: "1", FINNOR_TEST_MANAGED_EXTENSIONS: "omit" });
    await writeFile(resolve(output, stage + "-database.json"), JSON.stringify({
      postgres: db.version, settings: db.settings,
    }, null, 2) + "\n");
  }, { cpuAffinity: "6-7" });
}

assert.deepEqual(await sourceHashes(), before, "Candidate source must remain fixed throughout its verification");
assert.deepEqual(await migrationLineage(), beforeLineage, "The migration source population changed during verification");
await writeFile(resolve(output, "summary.json"), JSON.stringify({
  status: "passed", sourceSha256: before, migrationLineage: beforeLineage, nodeVersion: process.version, stages,
  totalVitestAssertions: stages.filter(value => ["publisher-unit", "full-schema-contracts", "runtime-roles"].includes(value.stage))
    .reduce((sum, value) => sum + value.passed, 0),
  scope: "Functional, source-transition, collector, full-schema, actual runtime-role and selected publisher regression gates; performance measured separately.",
}, null, 2) + "\n");
console.log(JSON.stringify({ stage: "candidate-contracts-complete", status: "passed", stages }));
