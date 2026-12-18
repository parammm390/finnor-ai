import { acquireComputeControlLease, releaseComputeControlLease } from "../../../packages/db/compute-control";
import { readProductRuntimeAuthority } from "../../../packages/db/product-runtime-authority";
import { flushLangfuse } from "@finnor/tools/langfuse";
import { JobQueue } from "./queue";
import { PRODUCTION_JOB_CONTRACTS } from "./job-contracts";
import { heavyJobLoaders } from "./heavy-job-handlers";
import type { WorkerStartup } from "./startup";

async function createHeavyWorker(): Promise<JobQueue> {
  const queue = new JobQueue();
  if (process.env.FINNOR_Z2_DISPOSABLE_REPLAY_WORKER !== undefined) {
    const { configureZ2ReplayWorker } = await import("../../../packages/private-equity/src/project-z/z2-coalitions/worker");
    if (configureZ2ReplayWorker(queue, PRODUCTION_JOB_CONTRACTS.construct_interaction_protocol_v1)) return queue;
  }
  for (const [type, load] of heavyJobLoaders) {
    queue.registerLazy(type, load, PRODUCTION_JOB_CONTRACTS[type]);
  }
  return queue;
}

async function drainHeavyQueue(queue: JobQueue, stopping: AbortSignal) {
  await readProductRuntimeAuthority();
  let recovered = 0;
  const recoveryLease = stopping.aborted ? null
    : await acquireComputeControlLease("queue-recovery:HEAVY", queue.instanceId);
  if (recoveryLease) {
    try {
      if (!stopping.aborted) recovered = await queue.recoverExpiredRunningJobs();
    } finally {
      await releaseComputeControlLease(recoveryLease);
    }
  }

  const claimLimit = 16;
  const admission = AbortSignal.any([stopping, AbortSignal.timeout(60_000)]);
  let processed = 0;
  // Admission closes without interrupting a handler that already owns its job.
  while (processed < claimLimit && !admission.aborted && await queue.tick(admission, { bounded: true })) {
    processed += 1;
  }
  const reason = stopping.aborted ? "shutdown"
    : admission.aborted ? "admission-window-ended"
    : processed === claimLimit ? "claim-limit-reached"
    : "no-claim-available";
  return { processed, recovered, reason };
}

export async function runHeavyDrain({ workloadClass, log, controller }: WorkerStartup): Promise<void> {
  try {
    const outcome = await drainHeavyQueue(await createHeavyWorker(), controller.signal);
    log.info({ event: "worker_drain_finished", workloadClass, ...outcome }, "[worker] bounded queue invocation finished");
    await flushLangfuse(Date.now() + 2000);
    process.exit(0);
  } catch (error) {
    log.error({ err: error, workloadClass }, "[worker] bounded queue invocation failed");
    await flushLangfuse(Date.now() + 2000);
    process.exit(1);
  }
}
