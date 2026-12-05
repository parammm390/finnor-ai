import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";

if (!process.env.D01_REPLAY_REVISION || !process.env.D01_REPLAY_OUTPUT) {
  throw new Error("Set D01_REPLAY_REVISION and D01_REPLAY_OUTPUT for the disposable replay.");
}

const cwd = fileURLToPath(new URL("../", import.meta.url));
const data = await mkdtemp(join(tmpdir(), "finnor-d01-replay-"));
const port = 55439;
const database = new EmbeddedPostgres({
  databaseDir: data,
  user: "finnor",
  password: "finnor",
  port,
  persistent: true,
  postgresFlags: [
    "-c", "listen_addresses=127.0.0.1",
    "-c", "unix_socket_directories=",
    "-c", "max_connections=20",
    "-c", "track_commit_timestamp=on",
    "-c", "shared_preload_libraries=pg_stat_statements",
  ],
  onLog: () => {},
});

let exitCode = 1;
try {
  await database.initialise();
  await database.start();
  await database.createDatabase("finnor");
  const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--maxWorkers", "1",
    "tests/integration/microsoft365-sync-replay.test.ts"], {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: `postgres://finnor:finnor@127.0.0.1:${port}/finnor`,
      FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
    },
  });
  exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status) => resolve(status ?? 1));
  });
} finally {
  await database.stop();
  await rm(data, { recursive: true, force: true });
}
// Preserve the child status across embedded-postgres' process exit hook.
process.exit(exitCode);
