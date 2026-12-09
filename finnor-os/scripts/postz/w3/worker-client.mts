import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { on } from "node:events";
import { NATIVE_WORKER_LIMITS, nativeWorkerControl, nativeWorkerObservation, validTickCount,
  type NativeWorkerCommand } from "./worker-protocol.mts";
import type { NativeWorkerObservation } from "./worker.mts";

export function startReusableWorker(cwd: string, command: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [...command, "--reusable"], { cwd, env,
    stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const messages = on(child, "message", { close: ["close", "disconnect"] });
  const closed = new Promise<boolean>(resolve => child.once("close", (code, signal) => resolve(code === 0 && signal === null)));
  let log = "", ready = false, running = false, revision = 0;
  const capture = (chunk: Buffer) => {
    log += chunk.toString();
    if (log.length > 8 * 1024 * 1024) child.kill("SIGKILL");
  };
  child.stdout!.on("data", capture);
  child.stderr!.on("data", capture);
  child.on("error", error => capture(Buffer.from(error.message)));

  return {
    async tick(maximumTicks: number, serviceClock: string | null) {
      assert(validTickCount(maximumTicks) && !running && child.pid && child.connected
        && child.exitCode === null && child.signalCode === null, "W3_REUSABLE_WORKER_NOT_READY_FOR_BATCH");
      running = true;
      const began = performance.now();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, NATIVE_WORKER_LIMITS.processMilliseconds);
      try {
        if (!ready) {
          const hello = (await messages.next()).value?.[0];
          assert.deepEqual(hello, { schema: nativeWorkerControl, action: "ready", pid: child.pid },
            "W3_REUSABLE_WORKER_INVALID_READY:" + log);
          ready = true;
        }
        assert(!timedOut, "W3_REUSABLE_WORKER_TIME_BOUND:" + log);
        const request: NativeWorkerCommand = { schema: nativeWorkerControl, action: "tick",
          revision: ++revision, maximumTicks, serviceClock };
        await new Promise<void>((resolve, reject) => child.send(request, error => error ? reject(error) : resolve()));
        const reply = (await messages.next()).value?.[0];
        assert(!timedOut, "W3_REUSABLE_WORKER_TIME_BOUND:" + log);
        assert(reply?.schema === nativeWorkerControl && reply.action === "result"
          && reply.revision === revision && reply.pid === child.pid && Array.isArray(reply.observations),
        "W3_REUSABLE_WORKER_INVALID_RECEIPT:" + log);
        const observations = reply.observations as NativeWorkerObservation[];
        assert(observations.length >= 1 && observations.length <= maximumTicks, "W3_WORKER_OBSERVATION_COUNT_REQUIRED");
        observations.forEach((row, ordinal) => {
          assert.equal(row.schema, nativeWorkerObservation);
          assert.equal(row.pid, child.pid);
          assert.equal(row.tick, ordinal);
          assert.equal(typeof row.worked, "boolean");
          assert.equal(row.registration, "ACTUAL_PRODUCTION_CREATE_WORKER");
          assert.deepEqual(row.role, { current_user: "finnor_worker", rolsuper: false, rolbypassrls: false });
        });
        const result = { pid: child.pid, observations, ticks: observations.length,
          log, elapsedMs: performance.now() - began, processReused: revision > 1, revision };
        log = "";
        return result;
      } finally { clearTimeout(timer); running = false; }
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return closed;
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        if (child.connected) child.send("stop", error => { if (error) child.kill("SIGKILL"); });
        return await closed;
      } finally { clearTimeout(timer); }
    },
  };
}
