// A persistent local development database. Never accept an external database URL.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { migrate } from "../packages/db/migrate";
import { seed, SEED_TENANT_ID } from "../packages/db/seed";

assert(process.env.NODE_ENV !== "production" && process.env.FINNOR_ENVIRONMENT !== "production");
assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--check"));
process.umask(0o077);
const root = join(homedir(), ".finnor-local-postgres");
await mkdir(root, { recursive: true, mode: 0o700 });
const stat = await lstat(root);
assert(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(), "Private local directory required");
const data = join(root, "data");
const credentials = join(root, "passwords");
if (!existsSync(credentials)) {
  assert(!existsSync(data), "Existing cluster needs its original passwords");
  await writeFile(credentials, randomBytes(64).toString("hex"), { flag: "wx", mode: 0o600 });
}
const passwords = await readFile(credentials, "utf8");
assert(/^[0-9a-f]{128}$/.test(passwords));
const owner = passwords.slice(0, 64), app = passwords.slice(64);
const port = 55438;
const cluster = new EmbeddedPostgres({
  databaseDir: data, user: "local_admin", password: owner, authMethod: "scram-sha-256",
  port, persistent: true, onLog: () => undefined,
  postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "track_commit_timestamp=on"],
});
if (!existsSync(join(data, "PG_VERSION"))) await cluster.initialise();
await cluster.start();
try {
  const admin = cluster.getPgClient("postgres", "127.0.0.1");
  await admin.connect();
  try {
    assert.equal((await admin.query("SHOW data_directory")).rows[0].data_directory, data);
    if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname='finnor_local'")).rowCount)
      await admin.query("CREATE DATABASE finnor_local");
  } finally { await admin.end(); }
  const destination = `127.0.0.1:${port}/finnor_local`;
  const url = `postgres://local_admin:${owner}@${destination}`;
  process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
  const applied = await migrate(url);
  await seed(url);
  const setup = new pg.Client(url);
  await setup.connect();
  try {
    await setup.query(`ALTER ROLE finnor_app LOGIN PASSWORD '${app}'`);
  } finally { await setup.end(); }
  const runtime = `postgres://finnor_app:${app}@${destination}`;
  const check = new pg.Client(runtime);
  await check.connect();
  try {
    const role = (await check.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
    assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
    await check.query("BEGIN READ ONLY");
    await check.query("SELECT set_config('app.tenant_id', $1, true)", [SEED_TENANT_ID]);
    assert.equal((await check.query("SELECT 1 FROM finnor_os.tenants WHERE id=$1", [SEED_TENANT_ID])).rowCount, 1);
    await check.query("ROLLBACK");
  } finally { await check.end(); }
  await writeFile(join(root, "runtime.env"), `DATABASE_URL=${runtime}\n`, { mode: 0o600 });
  console.log(`Local PostgreSQL verified, ${applied.length} migrations applied. Restricted runtime URL in ~/.finnor-local-postgres/runtime.env`);
  if (process.argv[2] !== "--check") {
    console.log("Listening on 127.0.0.1:55438. Press Ctrl-C to stop.");
    await new Promise<void>(resolve => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
  }
} finally { await cluster.stop(); }
