// The test driver swaps between application and worker pools when it
// delivers jobs. A readiness write must never borrow that mutable pool.
import { startHeartbeat } from "../../../apps/worker/src/heartbeat";
import { closePool } from "../../../packages/db/index";
import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";

assertDisposableDatabaseTarget(process.env.DATABASE_URL, "mission readiness");
if (!process.send || process.env.HEALTHCHECK_PING_URL) throw new Error("Expected an isolated local worker");
const heartbeat = startHeartbeat(1000);
process.once("disconnect", async () => {
  try {
    await heartbeat.markDraining();
    await closePool();
    process.exit(0);
  } catch {
    process.exit(1);
  }
});
process.send("started");
