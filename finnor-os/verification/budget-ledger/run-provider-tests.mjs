import { spawn } from "node:child_process";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(resolve(root, "package.json"));
const { default: EmbeddedPostgres } = await import(require.resolve("embedded-postgres"));
const { default: pg } = await import(require.resolve("pg"));
const directory = await mkdtemp(resolve(tmpdir(), "finnor-provider-budget-"));
const port = Number(process.env.BUDGET_TEST_PORT ?? 56561);
const adminUrl = `postgres://finnor:fixture@127.0.0.1:${port}/finnor`;
const appUrl = `postgres://finnor_app:fixture@127.0.0.1:${port}/finnor`;
const postgres = new EmbeddedPostgres({ databaseDir: directory, user: "finnor", password: "fixture", port, persistent: false,
  postgresFlags: ["-c", "unix_socket_directories=", "-c", "shared_buffers=64MB", "-c", "work_mem=4MB", "-c", "max_connections=24", "-c", "jit=off"],
  onLog: () => {}, onError: message => process.stderr.write(String(message)) });
const run = (args, env) => new Promise((resolveExit, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env, FINNOR_TEST_MANAGED_EXTENSIONS: "omit" }, stdio: "inherit" });
  child.on("error", reject); child.on("exit", code => resolveExit(code ?? 1));
});
let code = 1;
try {
  await postgres.initialise(); await postgres.start(); await postgres.createDatabase("finnor");
  if (await run(["--import=tsx", "packages/db/migrate.ts"], { DATABASE_URL: adminUrl })) throw new Error("Provider ledger test migration failed");
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  try { await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'fixture'"); } finally { await admin.end(); }
  await mkdir(resolve(root, "verification/budget-ledger/results"), { recursive: true });
  code = await run(["node_modules/vitest/vitest.mjs", "run", ...(process.argv.slice(2).length ? process.argv.slice(2) : ["tests/integration/provider-budget-ledger.test.ts"]),
    "--reporter=default", "--reporter=json", "--outputFile=verification/budget-ledger/results/provider-tests.json"], { DATABASE_URL: appUrl, MIGRATION_DATABASE_URL: adminUrl });
} finally { await postgres.stop(); }
// embedded-postgres installs an async-exit-hook; explicitly preserve the child
// exit status after cleanup instead of accidentally reporting zero.
process.exit(code);
