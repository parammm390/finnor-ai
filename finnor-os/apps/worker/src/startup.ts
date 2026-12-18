import { channel } from "node:diagnostics_channel";
import { getPool } from "../../../packages/db/pool";
import { parseWorkloadClass, type WorkloadClass } from "../../../packages/db/compute-contract";
import { getBoundedWorkerLogger, getLogger } from "@finnor/tools/logger";
import { applyEmulatorFaultsFromEnv } from "../../../packages/tools/src/emulators/apply-env-faults";
import { ensureSecretsLoaded } from "../../../packages/security/src/secrets";
import { initializeWorkerTaskIdentity } from "./task-identity";
import { installWorkerDrainSignals } from "./drain-signals";

export interface WorkerStartup {
  workloadClass: WorkloadClass | null;
  log: ReturnType<typeof getLogger>;
  controller: AbortController;
}

export async function prepareWorker(drainHeavy: boolean): Promise<WorkerStartup> {
  const startup = channel("finnor.worker.startup");
  startup.publish("secret-resolution-start");
  await ensureSecretsLoaded();
  startup.publish("secret-resolution-complete");
  await initializeWorkerTaskIdentity();
  if (!drainHeavy || process.env.SENTRY_DSN) {
    const { initObservability } = await import("@finnor/tools/observability");
    initObservability();
  }
  const workloadClass: WorkloadClass | null = process.env.FINNOR_WORKLOAD_CLASS
    ? parseWorkloadClass(process.env.FINNOR_WORKLOAD_CLASS) : null;
  if (drainHeavy && (workloadClass !== "HEAVY" || process.env.FINNOR_ENVIRONMENT !== "staging")) {
    throw new Error("--drain-heavy requires a HEAVY worker in staging");
  }
  if (process.env.FINNOR_ENVIRONMENT === "production" && !workloadClass) {
    throw new Error("Production compute service requires FINNOR_WORKLOAD_CLASS");
  }
  if (process.env.FINNOR_ENVIRONMENT === "production" && workloadClass !== "REALTIME") {
    const { describeLLMReadiness } = await import("@finnor/tools/llm");
    const readiness = describeLLMReadiness();
    if (!readiness.configured) throw new Error(`Worker model routes unavailable: ${readiness.unavailableRoutes.join(", ")}`);
  }
  if (workloadClass) {
    startup.publish("database-readiness-start");
    const cutover = await getPool().query<{ state: string }>("SELECT state FROM compute_plane_cutover WHERE singleton=true");
    if (cutover.rowCount !== 1) throw new Error("Scope-3 compute migration has not been applied");
    if (drainHeavy && cutover.rows[0]?.state !== "authoritative") {
      throw new Error("--drain-heavy requires authoritative compute");
    }
    startup.publish("database-ready");
  }
  const controller = new AbortController();
  installWorkerDrainSignals(controller);
  const log = drainHeavy ? await getBoundedWorkerLogger() : getLogger();
  // A3.T4: EMULATOR_FAULTS=<capability>:<mode>,... — never set in production;
  // local/CI chaos runs opt in explicitly.
  const faultedCapabilities = applyEmulatorFaultsFromEnv();
  if (faultedCapabilities.length > 0) {
    log.warn({ event: "emulator_faults_applied", capabilities: faultedCapabilities }, "[worker] EMULATOR_FAULTS applied — emulators are adversarial");
  }
  return { workloadClass, log, controller };
}
