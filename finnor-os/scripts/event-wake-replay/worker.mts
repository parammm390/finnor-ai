import assert from "node:assert/strict";
import { closePool } from "@finnor/db";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { PRODUCTION_JOB_CONTRACTS } from "../../packages/db/compute-contract";
import { JobQueue } from "../../apps/worker/src/queue";
import { runObjectiveIteration } from "../../apps/worker/src/handlers/run-objective-iteration";

assert.equal(process.env.NODE_ENV, "test");
assertDisposableDatabaseTarget(process.env.DATABASE_URL, "owned wake restart");
const queue = new JobQueue("event-wake-replay-" + process.pid);
queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
try {
  const worked = await queue.tick();
  console.log("WAKE_RESTART_RECEIPT " + JSON.stringify({ pid: process.pid, worked, resourceUsage: process.resourceUsage() }));
  assert.equal(worked, process.env.WAKE_WORKER_EXPECTED === "delivery", "Expected delivery changed across worker restart");
} finally {
  await closePool();
}
