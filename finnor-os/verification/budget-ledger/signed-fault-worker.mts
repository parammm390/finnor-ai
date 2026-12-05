import { randomUUID } from "node:crypto";
import pg from "pg";
import { JobQueue } from "../../apps/worker/src/queue";
import { runCapabilityProvider } from "../../apps/worker/src/handlers/run-capability-provider";
import { PRODUCTION_JOB_CONTRACTS, closePool } from "@finnor/db";

if (process.env.NODE_ENV !== "test" || process.env.FINNOR_ENVIRONMENT !== "staging"
  || !/^postgres:\/\/finnor_worker:finnor_worker@127\.0\.0\.1:\d+\/finnor$/.test(process.env.DATABASE_URL ?? "")) throw new Error("DISPOSABLE_FAULT_WORKER_ONLY");
const mode = process.env.BUDGET_FAULT_MODE ?? "normal";
// Interpose only on this disposable child's driver, after the database confirms
// COMMIT. Production handlers have no injected pause or special fault branch.
if (mode === "after_reservation_commit") {
  const original = pg.Client.prototype.query as any;
  const checkpoint = new WeakSet<pg.Client>();
  (pg.Client.prototype as any).query = function (...args: any[]) {
    const query = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
    if (/INSERT INTO finnor_os\.provider_budget_dispatches/i.test(query)) checkpoint.add(this);
    const result = original.apply(this, args);
    if (!result || typeof result.then !== "function") return result;
    return result.then(async (value: unknown) => {
      if (/^COMMIT\s*$/i.test(query) && checkpoint.has(this)) {
        checkpoint.delete(this); process.send?.({ event: "reservation_committed", at: new Date().toISOString() });
        await new Promise<void>(() => {});
      }
      return value;
    });
  };
}
const tenantId = process.env.BUDGET_FAULT_TENANT!, jobId = process.env.BUDGET_FAULT_JOB!;
const queue = new JobQueue(`budget-fault:${randomUUID()}`, 3, "HEAVY", { tenantId, jobId });
queue.register("run_capability_provider_v1", runCapabilityProvider, PRODUCTION_JOB_CONTRACTS.run_capability_provider_v1);
let code = 1;
try {
  const outcome = mode === "recover" ? { recovered: await queue.recoverExpiredRunningJobs() } : { worked: await queue.tick() };
  process.send?.({ event: "completed", ...outcome }); console.log(JSON.stringify(outcome)); code = 0;
} catch (error) { console.error(String(error)); }
finally { await closePool(); }
process.exit(code);
