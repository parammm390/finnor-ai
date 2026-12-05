import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installProbes, observeHandler, recordProbe, runWithTrace } from "./probes.mts";

const sourceRoot = resolve(process.env.K01_K11_SOURCE_ROOT ?? "..");
const workClass = process.env.FINNOR_WORKLOAD_CLASS;
if (workClass !== "BACKGROUND" && workClass !== "HEAVY") throw Error("benchmark_worker_class_required");
const concurrency = workClass === "BACKGROUND" ? 2 : 1;
if (Number(process.env.WORKER_CONCURRENCY) !== concurrency) throw Error("benchmark_worker_concurrency_mismatch");
const send = (message: unknown) => { if (process.connected) process.send?.(message); };
const probes = installProbes({ processLabel: workClass.toLowerCase(), sink: event => send({ type: "probe", event }), retainLimit: 0, resourceIntervalMs: 1000 });
const load = (relative: string) => import(pathToFileURL(resolve(sourceRoot, "finnor-os", relative)).href);
const db = await load("packages/db/index.ts");
const { JobQueue } = await load("apps/worker/src/queue.ts");
const queue = new JobQueue(`k01-k11:${workClass.toLowerCase()}`, 300, workClass);
const handler = workClass === "BACKGROUND"
  ? (await load("apps/worker/src/handlers/learning-digest.ts")).learningDigest
  : (await load("apps/worker/src/handlers/run-capability-provider.ts")).runCapabilityProvider;
const type = workClass === "BACKGROUND" ? "learning_digest" : "run_capability_provider_v1";
queue.register(type, async (payload: Record<string, unknown>, context: { jobId: string; tenantId: string }) => {
  const offerId = String(payload._benchmarkOfferId ?? payload._correlationId ?? "");
  const trace = { offerId, jobId: context.jobId, tenantId: context.tenantId, workClass, operation: type };
  send({ type: "handler-start", offerId, jobId: context.jobId, utcMs: Date.now() });
  try {
    await observeHandler(trace, () => handler(payload, context));
    send({ type: "handler-end", offerId, jobId: context.jobId, utcMs: Date.now(), ok: true });
  } catch (error) {
    send({ type: "handler-end", offerId, jobId: context.jobId, utcMs: Date.now(), ok: false, error: String(error).slice(0, 1000) });
    throw error;
  }
}, db.PRODUCTION_JOB_CONTRACTS[type]);

// Observe outbound fetches without supplying any provider response. The frozen
// profile requires no remote provider. Unexpected calls fail the qualification.
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
  const target = new URL(typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url);
  const local = target.hostname === "127.0.0.1" || target.hostname === "localhost";
  recordProbe("provider.fetch", { local, host: target.hostname, phase: "start" });
  if (!local) throw Error("LOCAL_PROFILE_UNEXPECTED_EXTERNAL_PROVIDER_REQUEST");
  const start = performance.now();
  try {
    const response = await originalFetch(...args);
    recordProbe("provider.fetch", { local, host: target.hostname, phase: "end", durationMs: performance.now() - start, status: response.status });
    return response;
  } catch (error) {
    recordProbe("provider.fetch", { local, host: target.hostname, phase: "error", durationMs: performance.now() - start });
    throw error;
  }
}) as typeof fetch;

const controller = new AbortController();
let stopRequested = false;
process.on("message", async (raw: unknown) => {
  const message = raw as { type: string; offerId?: string; tenantId?: string; obligationKey?: string };
  if (message.type === "stop") { stopRequested = true; controller.abort(); return; }
  if (message.type !== "enqueue-digest") return;
  const { offerId, tenantId, obligationKey } = message;
  let durableAdmissionKnown = false;
  try {
    if (workClass !== "BACKGROUND" || !offerId || !tenantId || !obligationKey) throw Error("invalid_digest_submission");
    await runWithTrace({ offerId, tenantId, workClass, operation: "scheduled.enqueue" }, async () => {
      await queue.enqueue("learning_digest", { tenantId, _benchmarkOfferId: offerId, _correlationId: offerId, scheduledObligationKey: obligationKey }, obligationKey, "batch");
      durableAdmissionKnown = true;
      const result = await db.getPool().query("SELECT id,accepted_at FROM finnor_os.jobs WHERE idempotency_key=$1", [obligationKey]);
      if (result.rows.length !== 1) throw Error("scheduled_obligation_not_durable");
      send({ type: "accepted", offerId, jobId: result.rows[0].id, utcMs: Date.now(), queueCreatedAtMs: new Date(result.rows[0].accepted_at).getTime() });
    });
  } catch (error) { send({ type: "admission-error", offerId, utcMs: Date.now(), durableAdmissionKnown, error: String(error).slice(0, 1000) }); }
});

// Use the production slot loop and its original 2000ms idle polling cadence.
// Only the observation boundary is wrapped; claim/heartbeat/completion behavior
// belongs to the actual JobQueue implementation in the checked-out revision.
const originalTick = queue.tick.bind(queue);
queue.tick = (signal?: AbortSignal) => runWithTrace({ workClass, operation: "queue.tick" }, () => originalTick(signal));
await db.getPool().query("SELECT 1");
send({ type: "ready", pid: process.pid, workClass, concurrency, heapArguments: process.execArgv, poolMax: db.getPool().options.max });
await queue.runLoop(2000, controller.signal, concurrency);
recordProbe("worker.stopped", { orderly: stopRequested });
await db.closePool();
const probeSnapshot = probes.stop();
send({ type: "stopped", pid: process.pid, probeSnapshot });
process.disconnect?.();
