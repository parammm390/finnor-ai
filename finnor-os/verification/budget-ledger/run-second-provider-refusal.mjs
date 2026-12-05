import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = resolve(process.env.BUDGET_SECOND_REFUSAL_OUTPUT ?? join(root, "verification/budget-ledger/results/second-provider-refusal"));
await mkdir(dirname(output), { recursive: true }); await mkdir(output);
const save = (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n");
const tracked = execFileSync("git", ["ls-files", "-z", "packages", "apps"], { cwd: root }).toString().split("\0").filter(Boolean);
const paths = [...new Set([...tracked,
  "vitest.config.ts", "tests/vertical-fixture-setup.ts", "tests/vertical-fixture-seam.ts", "tests/integration/provider-budget-second-refusal.test.ts",
  "scripts/v2/browser-http-fixture.mts", "scripts/s7/native-owner-database.mjs", "verification/budget-ledger/run-second-provider-refusal.mjs",
  "verification/budget-ledger/reconcile-second-provider-refusal.py",
])].sort();
const cut = () => Promise.all(paths.map(async path => ({ path, sha256: createHash("sha256").update(await readFile(join(root, path))).digest("hex") })));
const before = await cut(); await save("sources-before.json", before);
// Preserve the exact new proof source even when an initial attempt fails and
// the uncommitted fixture then needs correction. Production is recoverable from
// the pinned repository revision and the before/after source inventory.
for (const path of ["tests/integration/provider-budget-second-refusal.test.ts", "verification/budget-ledger/run-second-provider-refusal.mjs",
  "verification/budget-ledger/reconcile-second-provider-refusal.py", "verification/budget-ledger/SECOND-PROVIDER-REFUSAL.md"]) {
  const target = join(output, "source-checkpoint", path); await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await readFile(join(root, path)));
}
await save("source-identity.json", { revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), node: process.version,
  scope: "Tracked apps/packages inventory plus actual fixture, runner and auditor sources; this is not a dynamic module-load trace." });
const log = [];
const code = await new Promise((done, reject) => {
  const child = spawn(process.execPath, ["--import=tsx", "node_modules/vitest/vitest.mjs", "run", "tests/integration/provider-budget-second-refusal.test.ts",
    "--reporter=default", "--reporter=json", `--outputFile=${join(output, "vitest.json")}`], { cwd: root,
    env: { ...process.env, DATABASE_URL: "", MIGRATION_DATABASE_URL: "", ADMIN_DATABASE_URL: "", BUDGET_SECOND_REFUSAL_OUTPUT: output,
      NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", FINNOR_TEST_MANAGED_EXTENSIONS: "omit" }, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", value => { log.push(value); process.stdout.write(value); });
  child.once("error", reject); child.once("exit", (value, signal) => done(signal ? 1 : value ?? 1));
});
await writeFile(join(output, "console.log"), Buffer.concat(log));
const after = await cut(); await save("sources-after.json", after);
const stable = JSON.stringify(before) === JSON.stringify(after);
const report = await readFile(join(output, "vitest.json"), "utf8").then(JSON.parse).catch(() => null);
const qualified = code === 0 && stable && report?.success === true && report?.numPassedTests === 1 && report?.numFailedTests === 0;
await save("runner-result.json", { status: qualified ? "PASS" : "FAIL", childExitCode: code, sourceStable: stable, node: process.version, files: before.length,
  passedTests: report?.numPassedTests ?? null, failedTests: report?.numFailedTests ?? null });
process.exit(qualified ? 0 : 1);
