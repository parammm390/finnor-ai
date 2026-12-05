import {
  COMPUTE_CLASS_SCALE_TARGETS, CURRENT_MIGRATION_HEAD, ComputeTelemetryProofExpiredError, assertComputeTelemetrySafeToPublish,
  getPool, startComputeControlLeadership, withMaintainedComputeTelemetry,
  writeComputeTelemetryPublication, type ComputeTelemetrySnapshot, type WorkloadClass,
} from "@finnor/db";
import { getRuntimeReleaseMetadata } from "@finnor/tools";
import { WORKER_HEARTBEAT_ID } from "./heartbeat";

/** Engineering scale targets, configuration-controlled and certified under load. */
export const CLASS_SCALE_TARGETS = COMPUTE_CLASS_SCALE_TARGETS;
export { deriveComputeScalePressure, type ComputeTelemetrySnapshot } from "@finnor/db";

function telemetryRequest(workloadClass: WorkloadClass) {
  return {
    workloadClass,
    releaseSha: getRuntimeReleaseMetadata("finnor-worker").commitSha,
    migrationHead: CURRENT_MIGRATION_HEAD,
  };
}

export async function collectComputeTelemetry(workloadClass: WorkloadClass): Promise<ComputeTelemetrySnapshot> {
  return withMaintainedComputeTelemetry(getPool(), telemetryRequest(workloadClass), async (_client, snapshot) => snapshot);
}

/** CloudWatch Embedded Metric Format: one elected publisher per class, no
 * high-cardinality dimensions.  Missing publication is intentionally not zero;
 * the scale-in alarm treats missing data as non-breaching. */
export function emitComputeMetrics(snapshot: ComputeTelemetrySnapshot): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.parse(snapshot.observedAt),
      CloudWatchMetrics: [{
        Namespace: "FINNOR/ComputePlane",
        Dimensions: [["Environment", "ServiceClass"]],
        Metrics: [
          { Name: "EligibleQueued", Unit: "Count" },
          { Name: "OldestEligibleAgeSeconds", Unit: "Seconds" },
          { Name: "RunningJobs", Unit: "Count" },
          { Name: "ActiveSseConnections", Unit: "Count" },
          { Name: "FreshRunningTasks", Unit: "Count" },
          { Name: "BacklogPerTask", Unit: "Count" },
          { Name: "ScalePressure", Unit: "None" },
          { Name: "TelemetryDegraded", Unit: "Count" },
        ],
      }],
    },
    Environment: process.env.FINNOR_ENVIRONMENT ?? "unknown",
    ServiceClass: snapshot.workloadClass,
    EligibleQueued: snapshot.eligibleQueued,
    OldestEligibleAgeSeconds: snapshot.oldestEligibleAgeSeconds,
    RunningJobs: snapshot.runningJobs,
    ActiveSseConnections: snapshot.activeSseConnections,
    FreshRunningTasks: snapshot.freshRunningTasks,
    BacklogPerTask: snapshot.backlogPerTask,
    ScalePressure: snapshot.scalePressure,
    TelemetryDegraded: 0,
  }));
}

export function startComputeTelemetry(workloadClass: WorkloadClass, signal: AbortSignal): void {
  if (process.env.P3_DISABLE_TELEMETRY === "1" || signal.aborted) return;
  const leadership = startComputeControlLeadership(`telemetry:${workloadClass}`, WORKER_HEARTBEAT_ID, signal);
  let publishing = false;
  const publish = async () => {
    const lease = leadership.currentLease();
    if (!lease || publishing || signal.aborted) return;
    publishing = true;
    let releaseSha = "unknown";
    try {
      const request = telemetryRequest(workloadClass);
      releaseSha = request.releaseSha;
      // The contribution locks, source cut, and fenced durable publication share
      // one transaction. A takeover cannot adopt a process-local cached result.
      let snapshot: ComputeTelemetrySnapshot | undefined;
      for (let freshAttempt = 0; freshAttempt < 3; freshAttempt++) {
        const publicationStarted = performance.now();
        const collected = await withMaintainedComputeTelemetry(getPool(), request, async (client, current) => {
          assertComputeTelemetrySafeToPublish(current);
          const written = await writeComputeTelemetryPublication(client, lease, {
            workloadClass, releaseSha: request.releaseSha, status: "healthy", snapshot: current,
            validUntil: current.proof.validUntil,
          });
          if (!written) throw new ComputeTelemetryProofExpiredError();
          return current;
        });
        const currentLease = leadership.currentLease();
        if (signal.aborted || currentLease?.token !== lease.token || currentLease.fence !== lease.fence) return;
        // Clock skew cannot extend proof lifetime: start the monotonic deadline
        // before collection. If COMMIT crossed a due/readiness boundary, obtain
        // another exact cut in this same tick rather than waiting one minute.
        if (performance.now() < publicationStarted + collected.proof.validForMs) {
          snapshot = collected;
          break;
        }
      }
      if (!snapshot) throw new ComputeTelemetryProofExpiredError();
      emitComputeMetrics(snapshot);
    } catch (error) {
      console.error(`[compute-telemetry] ${workloadClass} publication failed:`, error);
      // A known-lost owner stays silent. When the database itself is unavailable,
      // the local lease is still bounded and only the existing unsafe floor may
      // be emitted. Missing datapoints never authorize scale-in.
      const currentLease = leadership.currentLease();
      if (signal.aborted || currentLease?.token !== lease.token || currentLease.fence !== lease.fence) return;
      const message = error instanceof Error ? error.message : String(error);
      const written = await writeComputeTelemetryPublication(getPool(), lease, {
        workloadClass, releaseSha, status: "degraded", snapshot: {}, error: message,
      }).catch(() => null);
      if (written === false || !leadership.isLeader()) return;
      console.log(JSON.stringify({
        _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: "FINNOR/ComputePlane",
          Dimensions: [["Environment", "ServiceClass"]], Metrics: [
            { Name: "ScalePressure", Unit: "None" }, { Name: "TelemetryDegraded", Unit: "Count" },
          ] }] },
        Environment: process.env.FINNOR_ENVIRONMENT ?? "unknown",
        ServiceClass: workloadClass,
        ScalePressure: 1,
        TelemetryDegraded: 1,
      }));
    } finally {
      publishing = false;
    }
  };
  const timer = setInterval(() => { void publish(); }, 60_000);
  const initial = setTimeout(() => { void publish(); }, 3_000);
  signal.addEventListener("abort", () => { clearInterval(timer); clearTimeout(initial); }, { once: true });
}
