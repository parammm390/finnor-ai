/** Exact owned, loopback PostgreSQL clusters for the recovery rehearsal. The
 * prepared image is an offline COPY of a fully restored and cleanly stopped
 * staging cluster, never a copy of live PGDATA or a pre-existing target. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { mkdir, readFile, writeFile, readdir, lstat, copyFile, chmod } from "node:fs/promises";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import pg from "pg";

const require = createRequire(import.meta.url);
const binaries = resolve(dirname(require.resolve(`@embedded-postgres/${process.platform}-${process.arch}`)), "../native/bin");
export const REPLACEMENT_RESOURCES = Object.freeze({ maxConnections: 24, sharedBuffers: "64MB", fsync: true, fullPageWrites: true,
  workerConcurrencyPerClass: 1, workerClassProcesses: 4, apiProcesses: 1, frontendProcesses: 1, browserContexts: 1 });
export const fixturePassword = "local-recovery-disposable-only";
export const fixtureAdmin = "recovery_admin";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function port() {
  const server = createServer();
  await new Promise<void>((yes, no) => { server.once("error", no); server.listen(0, "127.0.0.1", yes); });
  const address = server.address(); assert(address && typeof address !== "string");
  await new Promise<void>(yes => server.close(() => yes())); return address.port;
}
export async function disposablePostgres(root: string, name: string, initialize = true) {
  assert(/^[a-z][a-z0-9_-]+$/.test(name));
  const directory = join(root, name), data = join(directory, "data");
  await mkdir(directory, { recursive: false, mode: 0o700 });
  const allocatedPort = await port();
  let child: ChildProcess | undefined, logs = "", cleanShutdown = false;
  if (initialize) {
    const passwordFile = join(directory, "fixture-password");
    await writeFile(passwordFile, fixturePassword, { mode: 0o600 });
    execFileSync(join(binaries, "initdb"), ["-D", data, "--username=" + fixtureAdmin, "--pwfile=" + passwordFile,
      "--encoding=UTF8", "--locale=C", "--auth-local=trust", "--auth-host=scram-sha-256"], { stdio: "pipe" });
  }
  const url = (database = "finnor", role = fixtureAdmin) => `postgres://${role}:${fixturePassword}@127.0.0.1:${allocatedPort}/${database}`;
  async function start() {
    assert(!child, "Cluster is already running");
    cleanShutdown = false;
    child = spawn(join(binaries, "postgres"), ["-D", data, "-p", String(allocatedPort), "-h", "127.0.0.1", "-k", "",
      "-c", "max_connections=24", "-c", "shared_buffers=64MB", "-c", "fsync=on", "-c", "full_page_writes=on"], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((yes, no) => {
      const timer = setTimeout(() => no(Error("Recovery PostgreSQL startup timed out: " + logs.slice(-2000))), 15000);
      child!.stderr!.on("data", chunk => { logs += chunk.toString(); if (logs.includes("database system is ready to accept connections")) { clearTimeout(timer); yes(); } });
      child!.once("error", error => { clearTimeout(timer); no(error); });
      child!.once("exit", code => { clearTimeout(timer); no(Error("Recovery PostgreSQL exited: " + code + " " + logs.slice(-2000))); });
    });
  }
  async function stop(immediate = false) {
    if (!child) return;
    const active = child;
    if (active.exitCode === null && active.signalCode === null) {
      await new Promise<void>((yes, no) => {
        const timer = setTimeout(() => no(Error("Owned PostgreSQL did not stop")), 15000);
        active.once("exit", () => { clearTimeout(timer); yes(); }); active.kill(immediate ? "SIGQUIT" : "SIGINT");
      });
    }
    cleanShutdown = !immediate && active.exitCode === 0 && active.signalCode === null;
    child = undefined; logs = "";
  }
  async function createDatabase(database = "finnor") {
    assert(/^[a-z][a-z0-9_]+$/.test(database));
    const client = new pg.Client({ connectionString: url("postgres") }); await client.connect();
    try { await client.query(`CREATE DATABASE "${database}"`); } finally { await client.end(); }
  }
  return { directory, data, url, start, stop, createDatabase, port: allocatedPort,
    seal: async (databaseDumpSha256: string) => { assert(cleanShutdown && !child, "Clean shutdown must precede image sealing"); return sealDatabaseImage(data, databaseDumpSha256); } };
}

export interface DatabaseImage {
  schema: "finnor.recovery.database-image.v1";
  postgresVersion: string; platform: string; architecture: string; postgresBinarySha256: string;
  databaseDumpSha256: string;
  directories: Array<{ path: string; mode: number }>;
  files: Array<{ path: string; bytes: number; sha256: string; mode: number }>;
  totalBytes: number;
}
export async function sealDatabaseImage(directory: string, databaseDumpSha256: string): Promise<DatabaseImage> {
  const files: DatabaseImage["files"] = [];
  const directories: DatabaseImage["directories"] = [];
  async function visit(path: string) {
    for (const name of (await readdir(path)).sort()) {
      const file = join(path, name), stat = await lstat(file);
      assert(!stat.isSymbolicLink(), "Image cannot include links or external tablespaces");
      if (stat.isDirectory()) { directories.push({ path: relative(directory, file), mode: stat.mode & 0o777 }); await visit(file); }
      else {
        assert(stat.isFile()); assert.notEqual(name, "postmaster.pid", "Seal only a cleanly stopped cluster");
        files.push({ path: relative(directory, file), bytes: stat.size, sha256: digest(await readFile(file)), mode: stat.mode & 0o777 });
      }
    }
  }
  await visit(directory);
  return { schema: "finnor.recovery.database-image.v1", postgresVersion: execFileSync(join(binaries, "postgres"), ["--version"], { encoding: "utf8" }).trim(),
    postgresBinarySha256: digest(await readFile(join(binaries, "postgres"))), platform: process.platform, architecture: process.arch,
    databaseDumpSha256, directories, files, totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}
export async function restoreDatabaseImage(source: string, target: string, image: DatabaseImage) {
  assert.equal(image.platform, process.platform); assert.equal(image.architecture, process.arch);
  assert.equal(image.postgresBinarySha256, digest(await readFile(join(binaries, "postgres"))));
  await mkdir(target, { recursive: false, mode: 0o700 });
  for (const directory of image.directories) {
    assert(!isAbsolute(directory.path) && !directory.path.split(/[\\/]/).includes(".."));
    await mkdir(join(target, directory.path), { recursive: true, mode: directory.mode });
  }
  for (const file of image.files) {
    assert(!isAbsolute(file.path) && !file.path.split(/[\\/]/).includes(".."));
    const original = join(source, file.path), destination = join(target, file.path);
    const stat = await lstat(original); assert(stat.isFile() && !stat.isSymbolicLink());
    assert.equal(stat.size, file.bytes);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 }); await copyFile(original, destination); await chmod(destination, file.mode);
    assert.equal(digest(await readFile(destination)), file.sha256, "Recovery image checksum: " + file.path);
  }
}
