import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const seal = (value: unknown) => digest(JSON.stringify(value));
export const epoch = 1796083200000;

export async function durableJson(path: string, value: unknown) {
  const temporary = path + ".tmp";
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

export async function setClock(ms: number) {
  assert(Number.isSafeInteger(ms) && ms >= epoch, "Invalid fixture time");
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(BigInt(ms));
  await writeFile(process.env.FINNOR_FORK_CLOCK_FILE!, bytes, { flag: "r+" });
  assert.equal(Date.now(), ms, "Node is not using the fixture clock");
}

export async function ports(count: number) {
  const servers = Array.from({ length: count }, () => createServer());
  try {
    return await Promise.all(servers.map(async server => {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      assert(address && typeof address !== "string");
      return address.port;
    }));
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
}

export const origin = (port: number) => `http://127.0.0.1:${port}`;

export function databaseURL(port: number, role = "finnor", database = "finnor") {
  return `postgres://${role}:${role}@127.0.0.1:${port}/${database}`;
}

export async function startDatabase(directory: string, port: number, initialise = false) {
  const db = new EmbeddedPostgres({
    databaseDir: directory, user: "finnor", password: "finnor", port, persistent: true,
    initdbFlags: ["--locale=C.UTF-8", "--encoding=UTF8"],
    postgresFlags: [
      "-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1",
      "-c", "max_connections=22", "-c", "shared_buffers=64MB", "-c", "jit=off",
      "-c", "track_commit_timestamp=on", "-c", "autovacuum=off",
    ],
    onLog(message) { process.stdout.write(message); },
  });
  if (initialise) await db.initialise();
  try {
    await db.start();
    if (initialise) await db.createDatabase("finnor");
    const admin = new pg.Client({ connectionString: databaseURL(port), connectionTimeoutMillis: 3_000 });
    await admin.connect();
    return { admin, stop: async () => {
      await admin.end();
      await db.stop();
      await assertStopped(directory);
    } };
  } catch (error) {
    await db.stop();
    throw error;
  }
}

async function assertStopped(directory: string) {
  await assert.rejects(lstat(join(directory, "postmaster.pid")), { code: "ENOENT" });
}

interface Inventory {
  sha256: string;
  bytes: number;
  allocatedBytes: number;
  files: number;
}

function inventory(root: string): Inventory {
  const tree = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let bytes = 0, allocatedBytes = 0, files = 0;
  function walk(relative: string) {
    for (const name of readdirSync(join(root, relative)).sort()) {
      const child = join(relative, name);
      const path = join(root, child);
      const entry = lstatSync(path);
      allocatedBytes += entry.blocks * 512;
      tree.update(JSON.stringify([child, entry.mode, entry.isFile() ? entry.size : null]) + "\n");
      if (entry.isDirectory()) walk(child);
      else {
        assert(entry.isFile(), `Snapshot contains a special file or link: ${child}`);
        if (entry.size < 512 * 1024) {
          tree.update(digest(readFileSync(path)));
        } else {
          const content = createHash("sha256");
          const file = openSync(path, "r");
          try {
            let count: number;
            while ((count = readSync(file, buffer)) !== 0) content.update(buffer.subarray(0, count));
          } finally { closeSync(file); }
          tree.update(content.digest("hex"));
        }
        bytes += entry.size;
        files++;
      }
    }
  }
  walk("");
  return { sha256: tree.digest("hex"), bytes, allocatedBytes, files };
}

export function storageBytes(directory: string) {
  const bytes = Number(execFileSync("du", ["-s", "-B1", "--", directory], { encoding: "utf8" }).split("\t")[0]);
  assert(Number.isSafeInteger(bytes) && bytes > 0, "Storage accounting failed");
  return bytes;
}

export async function databaseIdentity(admin: pg.Client) {
  const result = await admin.query(`SELECT
    (pg_control_system()).system_identifier::text AS system_id, current_database() AS database,
    version() AS postgres, current_setting('server_encoding') AS encoding,
    current_setting('TimeZone') AS timezone, current_setting('fsync') AS fsync,
    current_setting('synchronous_commit') AS synchronous_commit,
    current_setting('track_commit_timestamp') AS track_commit_timestamp,
    current_setting('max_connections') AS max_connections,
    current_setting('shared_buffers') AS shared_buffers,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.name) FROM
      (SELECT name,source_sha256 FROM finnor_os._migrations) m) AS migrations,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.rolname) FROM
      (SELECT rolname,rolcanlogin,rolsuper,rolbypassrls FROM pg_roles
        WHERE rolname IN ('finnor_app','finnor_worker')) r) AS roles`);
  return result.rows[0];
}

/** The driver has already fenced input and drained both app processes. */
export async function verifyCommitBoundary(admin: pg.Client, closeSuspendedRuntimes?: () => Promise<void>) {
  const status = () => admin.query(`SELECT
    clock_timestamp() AS observed_at,
    (SELECT count(*)::int FROM pg_stat_activity WHERE pid<>pg_backend_pid()
      AND backend_type='client backend') AS other_clients,
    (SELECT count(*)::int FROM pg_prepared_xacts) AS prepared,
    current_setting('fsync') AS fsync,
    current_setting('synchronous_commit') AS sync_commit`);
  // A pool's close confirms the client socket closed. PostgreSQL may still be
  // removing that backend from pg_stat_activity.
  let drainChecks = 0;
  async function waitForClients() {
    const deadline = performance.now() + 3_000;
    let { rows: [row] } = await status();
    drainChecks++;
    while (row.other_clients !== 0 && performance.now() < deadline) {
      await delay(10);
      ({ rows: [row] } = await status());
      drainChecks++;
    }
    return row;
  }
  let row = await waitForClients();
  if (row.other_clients !== 0 && closeSuspendedRuntimes) {
    await closeSuspendedRuntimes();
    row = await waitForClients();
  }
  assert.equal(row.other_clients, 0, "Open product connection at the cut");
  assert.equal(row.prepared, 0, "Prepared transaction spans the cut");
  assert.equal(row.fsync, "on");
  assert.equal(row.sync_commit, "on");
  assert.equal(row.observed_at.getTime(), Date.now(), "PostgreSQL fixture time differs");
  const { rows: [{ cut_lsn }] } = await admin.query("SELECT pg_current_wal_insert_lsn()::text AS cut_lsn");
  await admin.query("CHECKPOINT");
  const { rows: [wal] } = await admin.query(`SELECT
    $1::pg_lsn::text AS cut_lsn, pg_current_wal_flush_lsn()::text AS flush_lsn,
    (pg_control_checkpoint()).checkpoint_lsn::text AS checkpoint_lsn,
    pg_current_wal_flush_lsn() >= $1::pg_lsn AS durable`, [cut_lsn]);
  assert(wal.durable, "PostgreSQL WAL is not durable at the cut");
  return { ...row, ...wal, drainChecks };
}

export interface Snapshot {
  schema: 1;
  clock: number;
  environment: string;
  inputTape: string;
  database: Inventory;
  databaseIdentity: string;
  provider: string;
  state: string;
  boundary: Awaited<ReturnType<typeof verifyCommitBoundary>>;
}

export async function sealSnapshot(directory: string, input: Omit<Snapshot, "schema" | "database" | "provider">) {
  await assertStopped(join(directory, "pg"));
  const manifest: Snapshot = {
    schema: 1, ...input, database: inventory(join(directory, "pg")),
    provider: digest(await readFile(join(directory, "provider.json"))),
  };
  await durableJson(join(directory, "manifest.json"), manifest);
  return { manifest, sha256: digest(await readFile(join(directory, "manifest.json"))) };
}

export async function restoreSnapshot(source: string, target: string, expectedManifest: string,
  expected: { environment: string; inputTape: string }, consume = false) {
  const bytes = await readFile(join(source, "manifest.json"));
  assert.equal(digest(bytes), expectedManifest, "Checkpoint manifest changed");
  const manifest = JSON.parse(bytes.toString()) as Snapshot;
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.environment, expected.environment, "Runner environment changed");
  assert.equal(manifest.inputTape, expected.inputTape, "Input tape changed");
  await assertStopped(join(source, "pg"));
  if (consume) {
    // The last branch can take exclusive ownership of the sealed image.
    await assert.rejects(lstat(target), { code: "ENOENT" });
  } else {
    await mkdir(target, { mode: 0o700 });
    // Never hard-link writable database files. GNU cp uses CoW where supported.
    execFileSync("cp", ["-a", "--reflink=auto", join(source, "pg"), join(source, "provider.json"), target]);
  }
  const candidate = consume ? source : target;
  const copy = inventory(join(candidate, "pg"));
  const provider = join(candidate, "provider.json");
  assert.equal(copy.sha256, manifest.database.sha256, "Restored PostgreSQL bytes differ");
  assert.equal(digest(await readFile(provider)), manifest.provider, "Restored provider bytes differ");
  const restoredAllocatedBytes = copy.allocatedBytes + (await stat(provider)).blocks * 512;
  if (consume) await rename(source, target);
  await setClock(manifest.clock);
  return { manifest, restoredAllocatedBytes };
}

/** Process-tree CPU at quiescent boundaries. Linux wait accounting includes
 * reaped children in cutime/cstime. qualify.py cross-checks the invocation total. */
export function treeCpuSeconds(ticks: number): number {
  const processes = new Map<number, { cpu: number; parent: number }>();
  for (const dir of readdirSync("/proc")) {
    if (!/^\d+$/.test(dir)) continue;
    try {
      const file = readFileSync(`/proc/${dir}/stat`, "utf8");
      const statFields = file.slice(file.lastIndexOf(")") + 2).split(" ");
      const cpu = [11, 12, 13, 14].reduce((sum, offset) => sum + Number(statFields[offset]), 0);
      processes.set(Number(dir), { cpu, parent: Number(statFields[1]) });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  function descendants(pid: number): number {
    return (processes.get(pid)?.cpu ?? 0) + [...processes].reduce((sum, [id, row]) =>
      sum + (row.parent === pid ? descendants(id) : 0), 0);
  }
  return descendants(process.pid) / ticks;
}
