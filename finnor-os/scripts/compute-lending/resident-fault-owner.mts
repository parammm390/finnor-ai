import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { acquireComputeResourceLeases, closePool, ComputeCapacityUnavailableError, type ComputeResourceLease } from "@finnor/db";
import { JobQueue } from "../../apps/worker/src/queue";
import { launchSlot, executeUnit, stopSlot, type EngineConfig, type Unit } from "./resident-slot.mjs";
import { attachSeat, handbackSeat } from "./seat-custody.mjs";
import { append, checkpoint, jobTypes, resourceKey, stage, unstage } from "./resident-store.mjs";
import { allStopped, ns } from "./engine.mjs";

type Input = { config: EngineConfig; directory: string; ordinary: ComputeResourceLease; deadline: number;
  inputDigest: string; firstArrival: number; jobId: string; mode: "slow" | "crash" };

const send = (event: object) => process.send?.({ ...event, markedNs: ns().toString() });
const init = await new Promise<Input>(ok => process.once("message", message => ok(message as Input)));
const units = JSON.parse(await readFile(init.config.fixture, "utf8")).units as Unit[];
const reserve = (await acquireComputeResourceLeases({
  resourceKeys: [resourceKey], requiredResourceKeys: [resourceKey], workloadClass: "INTERACTIVE",
  tenantId: "resident-fault/reserve", ownerId: "resident-fault:" + randomUUID(),
}))[0]!;
const lane = await launchSlot(init.config, 2, init.directory, send);
const seat = await attachSeat(lane.witness, reserve, 2, [lane.verifier.process.pid!, lane.solver.process.pid!]);
send({ kind: "owner_ready", seat });

let handback: Promise<void> | undefined;
process.on("message", message => {
  if ((message as { action?: string }).action !== "handback" || handback) return;
  assert(allStopped(lane.solver.process.pid!), "Fault did not leave a live, nonresponsive solver");
  send({ kind: "handback_ack", jobId: init.jobId });
  handback = (async () => {
    await delay(init.mode === "crash" ? 600 : 16);
    await stopSlot(lane, send, false);
    assert(await handbackSeat(init.directory, seat));
    send({ kind: "local_release", jobId: init.jobId });
  })();
  handback.catch(() => undefined);
});

const queue = new JobQueue("resident-fault-owner:" + process.pid, 3, "HEAVY");
queue.register(jobTypes.HEAVY, async (payload, actual) => {
  assert(actual && actual.jobId === init.jobId && actual.tenantId === payload.tenantId);
  const progress = await stage(actual, init.inputDigest, init.deadline, [init.ordinary, reserve]);
  assert(progress && progress.cursor === 0);
  const task = payload as unknown as { id: string; units: number[]; tenantId: string };
  const ticket = { job: task.id, jobId: actual.jobId, fence: actual.claimFence, seatLeaseFence: reserve.fence,
    tenant: task.tenantId, cursor: 0, seat: 2, borrow: true };
  send({ kind: "original_claim", jobId: actual.jobId, fence: actual.claimFence, cursor: progress.cursor });
  const first = task.units[0]!, next = task.units[1]!;
  assert.equal(units[first]!.workload, "verify");
  assert.equal(units[next]!.workload, "solve");
  const value = await executeUnit(lane, units[first]!, { index: first, deadline: init.deadline }, ticket);
  assert.deepEqual(value, units[first]!.expected);
  const prefix = append(progress.chain, value);
  await checkpoint(actual, reserve, progress, prefix, 2);
  send({ kind: "retained_prefix", cursor: 1, chain: prefix, jobId: actual.jobId });
  try {
    await executeUnit(lane, units[next]!, { index: next, deadline: init.deadline, pauseAtMilp: true },
      { ...ticket, cursor: 1 });
    throw new Error("The faulted solver returned without handback");
  } catch (error) {
    if (!handback) throw error;
    await handback;
    await unstage(actual);
    throw new ComputeCapacityUnavailableError(resourceKey, 1000);
  }
}, { protocolVersions: [1], retrySafety: "locally_idempotent", leaseRecovery: "immediate_after_expiry" });
await delay(Math.max(0, init.firstArrival - Date.now()));
assert(await queue.tick());
await closePool();
process.disconnect();
