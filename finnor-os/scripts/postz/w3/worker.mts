/** Disposable process wrapper, using the actual registry, queue and handlers. */
import { on } from "node:events";
import { createWorker } from "../../../apps/worker/src/index";
import { closePool, getPool } from "@finnor/db";
import { recoverStaleSteps } from "@finnor/workflow-runtime";
import { createRequire } from "node:module";
import { isServiceClockTime } from "../../../apps/api/development-service-clock";
import { nativeWorkerControl, nativeWorkerObservation, NATIVE_WORKER_LIMITS, validTickCount,
  type NativeWorkerCommand } from "./worker-protocol.mts";
const args = process.argv.slice(2);
const reusable = args.length === 1 && args[0] === "--reusable";
const parentGated = args.at(-1) === "--parent-gated";
if (parentGated) args.pop();
const maximumTicks = args.length === 0 ? 1
  : args.length === 2 && args[0] === "--maximum-ticks" && /^[1-9][0-9]*$/.test(args[1]!)
    ? Number(args[1]) : NaN;
if (!reusable && !validTickCount(maximumTicks))
  throw Error("W3_WORKER_TICK_BOUND_INVALID");
if (parentGated && typeof process.send !== "function") throw Error("W3_WORKER_PARENT_IPC_REQUIRED");

type WorkerRole = { current_user: string; rolsuper: boolean; rolbypassrls: boolean };
export type NativeWorkerObservation = {
  schema: typeof nativeWorkerObservation;
  pid: number;
  tick: number;
  registration: "ACTUAL_PRODUCTION_CREATE_WORKER";
  workloadClass: ReturnType<typeof createWorker>["workloadClass"];
  role: WorkerRole;
  recovered: number;
  steps: Awaited<ReturnType<typeof recoverStaleSteps>> | null;
  worked: boolean;
  custodyCheckMs: number | null;
  elapsedMs: number;
};

async function runBatch(limit: number, observe: (row: NativeWorkerObservation) => void) {
  let batchStarted: number | undefined;
  for (let tick = 0; tick < limit; tick++) {
    const began = performance.now();
    if (process.env.FINNOR_W3_INSTALLED === "1")
      createRequire(import.meta.url)("@finnor/source-custody/installation.cjs").installedRuntime(true);
    const custodyCheckMs = process.env.FINNOR_W3_INSTALLED === "1" ? performance.now() - began : null;
    // The existing 60-second supervisor bounds startup and this entire batch.
    // The smaller work slice starts after its first mandatory full validation.
    batchStarted ??= performance.now();
    const role = (await getPool().query<WorkerRole>(`SELECT current_user,rolsuper,rolbypassrls
     FROM pg_roles WHERE rolname=current_user`)).rows[0];
    if (role?.current_user !== "finnor_worker" || role.rolsuper || role.rolbypassrls)
      throw Error("W3_RESTRICTED_PHYSICAL_WORKER_ROLE_REQUIRED");
    // Preserve the old per-tick authority/idle freshness. Only the physical
    // process and the existing metadata-sensitive byte-hash cache are reused.
    const queue = createWorker();
    const recovered = await queue.recoverExpiredRunningJobs();
    const steps = process.env.FINNOR_W3_TENANT ? await recoverStaleSteps(process.env.FINNOR_W3_TENANT) : null;
    if (parentGated) {
      const remaining = Math.floor(NATIVE_WORKER_LIMITS.batchMilliseconds - (performance.now() - batchStarted));
      if (remaining <= 0) break;
      const proceed = await new Promise<boolean>((accept, reject) => {
        const receive = (message: any) => {
          clearTimeout(timer); process.off("message", receive);
          if (message?.schema !== "finnor.w3.worker-scheduling.v1" || message.tick !== tick
            || !["CONTINUE", "STOP"].includes(message.action)) reject(Error("W3_WORKER_PARENT_ACK_INVALID"));
          else accept(message.action === "CONTINUE");
        };
        const timer = setTimeout(() => {
          process.off("message", receive); reject(Error("W3_WORKER_PARENT_ACK_TIME_BOUND"));
        }, remaining);
        process.on("message", receive);
        process.send!({ schema: "finnor.w3.worker-ready.v1", pid: process.pid, tick });
      });
      if (!proceed) break;
    }
    const worked = await queue.tick();
    observe({ schema: nativeWorkerObservation, pid: process.pid,
      registration: "ACTUAL_PRODUCTION_CREATE_WORKER", workloadClass: queue.workloadClass, role, recovered, steps, worked, tick,
      custodyCheckMs, elapsedMs: performance.now() - began });
    if (!worked || performance.now() - batchStarted >= NATIVE_WORKER_LIMITS.batchMilliseconds) break;
  }
}

async function runReusableWorker() {
  if (!process.send || !process.connected || process.env.NODE_ENV !== "test"
      || process.env.FINNOR_ENVIRONMENT !== "staging" || process.env.FINNOR_W3_PROFILE !== "ordinary_disposable"
      || process.env.AUTH_DEV_BYPASS !== "0" || !process.env.FINNOR_W3_TENANT)
    throw Error("W3_REUSABLE_WORKER_REQUIRES_DISPOSABLE_CONTROL");
  const send = (message: object) => new Promise<void>((resolve, reject) => {
    process.send!(message, error => error ? reject(error) : resolve());
  });
  const commands = on(process, "message", { close: ["disconnect"] });
  await send({ schema: nativeWorkerControl, action: "ready", pid: process.pid });
  let revision = 0;
  for await (const [message] of commands) {
    if (message === "stop") return;
    const batch = message as Partial<NativeWorkerCommand> | null;
    if (!batch || batch.schema !== nativeWorkerControl || batch.action !== "tick"
        || batch.revision !== revision + 1 || !validTickCount(batch.maximumTicks)
        || !(batch.serviceClock === null || isServiceClockTime(batch.serviceClock)))
      throw Error("W3_REUSABLE_WORKER_INVALID_BATCH");
    revision = batch.revision;
    if (batch.serviceClock === null) delete process.env.FINNOR_W3_CONTROLLED_NOW;
    else process.env.FINNOR_W3_CONTROLLED_NOW = batch.serviceClock;
    const observations: NativeWorkerObservation[] = [];
    await runBatch(batch.maximumTicks, row => observations.push(row));
    await send({ schema: nativeWorkerControl, action: "result", pid: process.pid, revision, observations });
  }
}

try {
  if (reusable) await runReusableWorker();
  else await runBatch(maximumTicks, row => console.log(JSON.stringify(row)));
} finally {
  await closePool();
  if (reusable && process.connected) process.disconnect();
}
