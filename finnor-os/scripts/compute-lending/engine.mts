import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export type Trace = (record: object) => void;
export type Ticket = { job: string; jobId: string; fence: number; seatLeaseFence: number; tenant: string; cursor: number; seat: number; borrow: boolean };
export type Request = { index: number; deadline: number; vector?: number[]; notBeforeNs?: string; checkerTicket?: string; pauseAtMilp?: boolean };
export type Result = { ticket: string; kind: string; at?: string; result?: unknown; error?: string; relayPort?: number };
export const ns = () => process.hrtime.bigint();
const cpuMicros = (start: NodeJS.CpuUsage) => {
  const { user, system } = process.cpuUsage(start);
  return user + system;
};
const memory = 3 * 1024 ** 3;
export const addressLimit = memory;
export function allStopped(pid: number): boolean {
  try {
    const text = readFileSync("/proc/" + pid + "/status", "utf8");
    return /^State:\s+T\b/m.test(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class ResidentEngine {
  readonly process: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
  readonly closed: Promise<{ code: number | null; signal: string | null }>;
  private readonly commands = new Map<string, { ticket: Ticket; resolve: (value: Result) => void; reject: (error: Error) => void }>();
  private fault: Error | undefined;
  relayPort: number | undefined;
  isReady = false;
  readonly cpu: number;
  readonly kind: string;
  constructor(kind: string, cpu: number, argv: string[], private readonly trace: Trace, custody: number) {
    this.cpu = cpu;
    this.kind = kind;
    const name = this.name = randomUUID();
    const virtualBytes = kind === "solver" ? memory / 4 : 3 * memory / 4;
    this.process = spawn("/usr/bin/taskset", ["-c", String(cpu), "/usr/bin/prlimit", "--as=" + virtualBytes, ...argv], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1",
        MKL_NUM_THREADS: "1", UV_THREADPOOL_SIZE: "1" }, stdio: ["pipe", "pipe", "pipe", custody],
    }) as ChildProcessWithoutNullStreams;
    const child = this.process;
    trace({ kind: "engine_spawn", name, cpu, pid: child.pid, engine: kind, at: ns().toString() });
    let stderr = "";
    let ready: (() => void) | undefined;
    let failReady: ((error: Error) => void) | undefined;
    let runtimeError: Error | undefined;
    this.ready = new Promise((ok, reject) => { ready = ok; failReady = reject; });
    this.ready.catch(() => undefined);
    const fail = (error: Error) => {
      this.fault = error;
      failReady?.(error);
      for (const item of this.commands.values()) item.reject(error);
      this.commands.clear();
    };
    this.closed = new Promise(ok => child.once("close", (code, signal) => {
      const dead = { code, signal };
      trace({ kind: "engine_exit", name, cpu, engine: kind, pid: child.pid, ...dead });
      fail(runtimeError ?? new Error(kind + " engine closed (" + code + "/" + signal + "): " + stderr));
      ok(dead);
    }));
    const quarantine = (error: Error) => {
      runtimeError = this.fault = error;
      child.kill("SIGKILL");
    };
    child.once("error", quarantine);
    child.stdin.on("error", quarantine);
    child.stderr.setEncoding("utf8").on("data", error => {
      stderr = (stderr + error).slice(-2048);
      trace({ kind: "engine_stderr", name, pid: child.pid, error: error.slice(0, 1024) });
    });
    createInterface({ input: child.stdout }).on("line", line => {
      const mark = process.cpuUsage();
      let reply: Result;
      try { reply = JSON.parse(line) as Result; }
      catch (error) { quarantine(new Error("Unreadable resident response", { cause: error })); return; }
      const received = { replyBytes: Buffer.byteLength(line) + 1, decodeCpuUs: cpuMicros(mark) };
      if (reply.kind === "totals") {
        trace({ ...reply, ...received, name, engine: kind, cpu, pid: child.pid });
        return;
      }
      if (reply.kind === "ready") {
        const status = readFileSync("/proc/" + child.pid + "/status", "utf8");
        const pinned = status.match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
        const mapped = Number(status.match(/^VmSize:\s*(\d+) kB$/m)?.[1]) * 1024;
        if (pinned !== String(cpu) || !(mapped > 0 && mapped <= virtualBytes)) {
          quarantine(new Error("Resident process escaped the CPU or address-space seat"));
          return;
        }
        this.relayPort = reply.relayPort;
        this.isReady = true;
        trace({ ...reply, ...received, relayPort: undefined, name, engine: kind, cpu, pinned, mapped, virtualBytes });
        ready?.();
        return;
      }
      const item = this.commands.get(reply.ticket);
      if (!item) {
        quarantine(new Error("Unbound resident response"));
        return;
      }
      trace({ ...item.ticket, name, cpu, pid: child.pid, engine: kind, ...reply, ...received, result: undefined, vector: undefined });
      if (reply.kind === "start" || reply.kind === "fault_boundary") return;
      this.commands.delete(reply.ticket);
      if (reply.kind === "result") item.resolve(reply);
      else item.reject(new Error(reply.error ?? reply.kind));
    });
  }
  private readonly name: string;
  pending() { return [...this.commands.values()].map(command => command.ticket); }
  expect(ticket: Ticket) {
    const id = randomUUID();
    const promise = new Promise<Result>((resolve, reject) => {
      if (this.fault) return reject(this.fault);
      if (this.commands.size >= 8) return reject(new Error("Resident bounded command queue full"));
      this.commands.set(id, { ticket, resolve, reject });
    });
    promise.catch(() => undefined);
    return { id, promise };
  }
  abandon(id: string, error: Error) {
    this.commands.get(id)?.reject(error);
    this.commands.delete(id);
  }
  run(request: Request, ticket: Ticket): Promise<Result> {
    const call = this.expect(ticket);
    if (this.commands.has(call.id)) {
      const mark = process.cpuUsage();
      const line = JSON.stringify({ ticket: call.id, ...request }) + "\n";
      const encodeCpuUs = cpuMicros(mark);
      const at = ns().toString();
      this.process.stdin.write(line);
      this.trace({ kind: "dispatch", ...ticket, ticket: call.id, name: this.name, engine: this.kind, cpu: this.cpu,
        pid: this.process.pid, at, commandBytes: Buffer.byteLength(line), encodeCpuUs });
    }
    return call.promise;
  }
  async end() { this.process.stdin.end(); return this.closed; }
}
