import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import { JobQueue } from "../../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../../apps/worker/src/job-contracts";
import { runObjectiveIteration } from "../../../apps/worker/src/handlers/run-objective-iteration";

assertDisposableDatabaseTarget(process.env.DATABASE_URL, "mission crash worker");
const [tenantId, jobId] = process.argv.slice(2);
if (!tenantId || !jobId) throw new Error("Missing isolated job identity");
const queue = new JobQueue("mission-crash-worker", 30, "INTERACTIVE", { tenantId, jobId });
queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
// Startup on a cold Cloud machine is outside the claim and lease.
function run() {
  void queue.tick().then(() => process.exit(0));
}
if (process.send) {
  process.once("message", run);
  process.send("ready");
} else run();
