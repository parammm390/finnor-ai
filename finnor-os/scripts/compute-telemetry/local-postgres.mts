import EmbeddedPostgres from "embedded-postgres";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir, availableParallelism } from "node:os";
import { join } from "node:path";
import net from "node:net";
import pg from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DisposablePostgres {
  connectionString: string;
  postmasterPid: number;
  version: string;
  settings: Record<string, string>;
  client(database?: string): Promise<pg.Client>;
}

/** Linux is required for the CPU ledger: elapsed SQL time is never substituted
 * for CPU. The whole runner and PostgreSQL execute in one process namespace. */
export async function withLocalPostgres<T>(run: (db: DisposablePostgres) => Promise<T>, options: { cpuAffinity?: string } = {}): Promise<T> {
  if (process.platform !== "linux") throw new Error("The measured CPU ledger requires Linux /proc/PID/schedstat");
  const socket = net.createServer();
  await new Promise<void>((resolveListen, reject) => { socket.once("error", reject); socket.listen(0, "127.0.0.1", resolveListen); });
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>((resolveClose, reject) => socket.close(error => error ? reject(error) : resolveClose()));
  const directory = await mkdtemp(join(tmpdir(), "finnor-compute-pressure-"));
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "telemetry", password: "disposable-telemetry-fixture",
    persistent: false, onLog: () => undefined, onError: () => undefined,
    postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1", "-c", "max_connections=32",
      "-c", "max_parallel_workers_per_gather=0", "-c", "max_parallel_maintenance_workers=0", "-c", "shared_buffers=128MB", "-c", "shared_preload_libraries=pg_stat_statements",
      "-c", "track_io_timing=on", "-c", "pg_stat_statements.track=all", "-c", "pg_stat_statements.track_planning=on",
      "-c", "autovacuum=off", "-c", "max_wal_size=256MB"] });
  const clients = new Set<pg.Client>();
  let started = false;
  try {
    await postgres.initialise();
    await postgres.start();
    started = true;
    const postmasterPid = Number((await readFile(join(directory,"postmaster.pid"), "utf8")).split("\n")[0]);
    if (options.cpuAffinity) {
      if (!/^[0-9,-]+$/.test(options.cpuAffinity)) throw new Error("Invalid PostgreSQL CPU affinity");
      // The postmaster passes its affinity to future connections. Existing
      // background and asynchronous-I/O workers receive the identical cap.
      for (const pid of (await postgresCpuCounters(postmasterPid)).keys()) {
        await execFileAsync("taskset", ["-pc",options.cpuAffinity,String(pid)]);
      }
    }
    await postgres.createDatabase("finnor_telemetry_fixture");
    const connectionString = `postgresql://telemetry:disposable-telemetry-fixture@127.0.0.1:${port}/finnor_telemetry_fixture`;
    const client = async (database?: string) => {
      const url = new URL(connectionString);
      if (database) url.pathname = "/" + database;
      const connection = new pg.Client({ connectionString: url.toString() });
      connection.on("error", () => undefined);
      await connection.connect();
      await connection.query("SET search_path=finnor_os,public");
      clients.add(connection);
      return connection;
    };
    const inspector = await client();
    const version = (await inspector.query<{ version: string }>("SELECT version() AS version")).rows[0]!.version;
    const settings = Object.fromEntries((await inspector.query<{ name: string; setting: string }>(
      "SELECT name,setting FROM pg_settings WHERE name=ANY($1::text[])",
      [["max_connections","max_parallel_workers_per_gather","max_parallel_maintenance_workers","shared_buffers","block_size","fsync","synchronous_commit","autovacuum","track_io_timing","max_wal_size"]],
    )).rows.map(row => [row.name,row.setting]));
    settings.process_cpu_affinity=(/^Cpus_allowed_list:\s*(.+)$/m.exec(await readFile("/proc/self/status","utf8"))?.[1]??"unavailable").trim();
    settings.available_parallelism=String(availableParallelism());
    settings.postgres_cpu_affinity=(/^Cpus_allowed_list:\s*(.+)$/m.exec(await readFile(`/proc/${postmasterPid}/status`,"utf8"))?.[1]??"unavailable").trim();
    return await run({ connectionString, postmasterPid, version, settings, client });
  } finally {
    await Promise.allSettled([...clients].map(client => client.end()));
    if (started) await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function backendPid(client: pg.Client): Promise<number> {
  return Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
}

export async function cpuNanoseconds(pid: number): Promise<bigint> {
  const fields = (await readFile(`/proc/${pid}/schedstat`, "utf8")).trim().split(/\s+/);
  if (!fields[0] || !/^\d+$/.test(fields[0])) throw new Error("CPU runtime counter unavailable; refusing an elapsed-time substitute");
  return BigInt(fields[0]);
}

export async function postgresCpuCounters(postmasterPid: number): Promise<Map<number,bigint>> {
  // Some managed Linux executors omit /proc/PID/task/PID/children. Parent PIDs
  // in /proc/PID/stat identify exactly the same immediate PostgreSQL children.
  const candidates=(await readdir("/proc")).filter(entry=>/^\d+$/.test(entry));
  const children=await Promise.all(candidates.map(async entry=>{
    try {
      const stat=await readFile(`/proc/${entry}/stat`,"utf8");
      const fields=stat.slice(stat.lastIndexOf(")")+2).split(" ");
      return Number(fields[1])===postmasterPid?Number(entry):undefined;
    } catch(error) { if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
  }));
  const counters = new Map<number,bigint>();
  await Promise.all([postmasterPid,...children.filter((pid):pid is number=>pid!==undefined)].map(async pid=>{
    try { counters.set(pid, await cpuNanoseconds(pid)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }));
  if (!counters.has(postmasterPid)) throw new Error("PostgreSQL postmaster CPU counter disappeared");
  return counters;
}

export function cpuCounterDelta(before: Map<number,bigint>, after: Map<number,bigint>, excluded: ReadonlySet<number> = new Set()) {
  let ns = 0n;
  const exited: number[] = [];
  const cpuByProcessIdNs: Record<string,string> = {};
  for (const [pid,value] of after) if (!excluded.has(pid)) {
    const delta=value-(before.get(pid)??0n);
    if(delta<0n) throw new Error("PostgreSQL CPU counter reversed or its process identity changed");
    cpuByProcessIdNs[String(pid)]=String(delta);
    ns+=delta;
  }
  for (const pid of before.keys()) if (!after.has(pid) && !excluded.has(pid)) exited.push(pid);
  return { cpuMs: Number(ns) / 1e6, exitedProcessIds: exited,cpuByProcessIdNs };
}

export async function measured<T>(pid: number, run: () => Promise<T>): Promise<{ result: T; cpuMs: number; wallMs: number }> {
  const cpuBefore = await cpuNanoseconds(pid);
  const wallBefore = performance.now();
  const result = await run();
  const wallMs = performance.now() - wallBefore;
  const cpuMs = Number(await cpuNanoseconds(pid) - cpuBefore) / 1e6;
  return { result, cpuMs, wallMs };
}

/** PostgreSQL 18 asynchronous I/O workers can consume substantial CPU outside
 * the issuing backend. The counter tree is rooted at this postmaster; a second
 * physical oracle cluster never enters the measured tree. Automatic vacuum and
 * parallel maintenance are disabled in the fixture so short-lived maintenance
 * children cannot silently disappear between two counter snapshots. */
export async function measuredDatabase<T>(db:DisposablePostgres,run:()=>Promise<T>) {
  const before=await postgresCpuCounters(db.postmasterPid);
  const wallBefore=performance.now();
  const result=await run();
  const wallMs=performance.now()-wallBefore;
  const after=await postgresCpuCounters(db.postmasterPid);
  const delta=cpuCounterDelta(before,after);
  if(delta.exitedProcessIds.length) throw new Error("A PostgreSQL process exited inside a CPU phase; refusing an incomplete CPU ledger");
  return { result,cpuMs:delta.cpuMs,wallMs,cpuByProcessIdNs:delta.cpuByProcessIdNs };
}

export function percentile(samples: readonly number[], p: number) {
  const sorted = [...samples].sort((a,b) => a-b);
  return sorted[Math.max(0,Math.ceil(sorted.length*p)-1)] ?? null;
}
