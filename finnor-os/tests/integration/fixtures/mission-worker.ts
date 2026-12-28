import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import { JobQueue } from "../../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../../apps/worker/src/job-contracts";
import { runWorkforceAssignment } from "../../../apps/worker/src/handlers/run-workforce-assignment";
import { runObjectiveIteration } from "../../../apps/worker/src/handlers/run-objective-iteration";

assertDisposableDatabaseTarget(process.env.DATABASE_URL, "mission crash worker");
const [tenantId, jobId] = process.argv.slice(2);
if (!tenantId || !jobId) throw new Error("Missing isolated job identity");
const queue = new JobQueue("mission-worker-" + process.pid, 30, "INTERACTIVE", { tenantId, jobId });
queue.register("run_workforce_assignment", runWorkforceAssignment, PRODUCTION_JOB_CONTRACTS.run_workforce_assignment);
queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
// Startup on a cold Cloud machine is outside the claim and lease.
async function run() {
  // The compute tenant claim is SKIP LOCKED. Two processes released at
  // once can legitimately see one empty tick before either begins work.
  for (let i = 0; i < 12; i++) {
    if (await queue.tick()) process.exit(0);
    await new Promise(resolve => setTimeout(resolve, Math.min(1000, 25 * 2 ** i)));
  }
  process.exit(1);
}
if (process.send) {
  process.once("message", run);
  process.send("ready");
} else run();
