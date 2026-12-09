// Fleet scheduling reads durable deadlines and configured periodic obligations.
// The worker queue continues to own delivery, retries, and effect fencing.

import { COMPUTE_CUTOVER_EPOCH, enqueueJob, getPool, PHASE5_CUTOVER_PROTOCOL, queryWithExecutionDeadline, readProductRuntimeAuthority, startComputeControlLeadership,
  type ComputeControlLeadership, type ComputeControlLease } from "@finnor/db";
import { createSourceAdapterRegistry, getLogger } from "@finnor/tools";
import { secretProviderStatus } from "@finnor/security";
import { RetiredVerticalError, isRetiredWaterJob } from "@finnor/shared-types";
import { listenForSchedulerDeadlines } from "./scheduler-wake";
export { listenForSchedulerDeadlines } from "./scheduler-wake";

const schedulerProductAuthority = (epoch: "$10" | "$11") => `EXISTS (
  SELECT 1 FROM finnor_os.product_runtime_authority WHERE authority_key='product'
    AND epoch>=${epoch} AND minimum_cutover_protocol>=${epoch} AND active_product_vertical='private_equity'
    AND state IN ('preparing','water_intake_frozen','water_retired')
)`;

interface DueOptions {
  deadlineOnly?: boolean;
  clock?: Date;
  signal?: AbortSignal;
  background?: boolean;
  onDeadline?: (at: Date | null) => void;
}

export interface ScheduledScan {
  /** Job type — must be registered as a handler in apps/worker/src/index.ts. */
  type: string;
  /** How often this scan should fire, at minimum — the bucket window size. */
  intervalHours: number;
  /** Per-tenant payload for this scan's job. */
  payload: (tenantId: string) => Record<string, unknown>;
  /** Deadlines wake their leader from committed indexed state. */
  trigger?: "deadline" | "state" | "configured-periodic" | "periodic";
}

/** Buckets "now" into a window the size of the interval, so the idempotency key is
 *  stable for the whole window and only changes once the window rolls over. */
function dateBucket(intervalHours: number): string {
  const iso = new Date().toISOString();
  if (intervalHours >= 24) return iso.slice(0, 10); // YYYY-MM-DD
  if (intervalHours >= 1) return iso.slice(0, 13); // YYYY-MM-DDTHH
  return iso.slice(0, 16); // YYYY-MM-DDTHH:MM (sub-hourly, mainly for tests)
}

async function activeTenantIds(): Promise<string[]> {
  await readProductRuntimeAuthority();
  const { rows } = await getPool().query(
    `SELECT t.id
       FROM tenants t
       JOIN tenant_vertical_assignments a ON a.tenant_id=t.id
       JOIN vertical_definitions v ON v.key=a.vertical_key
      WHERE v.active AND (
        a.vertical_key='private_equity'
        OR (a.vertical_key='none' AND a.source_system LIKE 'certification:%')
      )`,
  );
  return rows.map((r) => String(r.id));
}

/** Compatibility entry for caller-supplied scans. The fleet uses scheduleDueTick. */
export async function scheduleTick(scans: ScheduledScan[], stillOwned: () => boolean = () => true): Promise<void> {
  const retired = scans.find((scan) => isRetiredWaterJob(scan.type));
  if (retired) throw new RetiredVerticalError("water");
  const tenantIds = await activeTenantIds();
  for (const tenantId of tenantIds) {
    for (const scan of scans) {
      if (!stillOwned()) return;
      const bucket = dateBucket(scan.intervalHours);
      await enqueueJob(scan.type, scan.payload(tenantId), `scan:${scan.type}:${tenantId}:${bucket}`);
    }
  }
}

export async function scheduleDueTick(
  scans: readonly ScheduledScan[],
  lease: ComputeControlLease,
  options: DueOptions = {},
): Promise<number> {
  const retired = scans.find(scan => isRetiredWaterJob(scan.type));
  if (retired) throw new RetiredVerticalError("water");
  if (options.signal?.aborted) return 0;
  const types = scans.filter(scan => !options.deadlineOnly || scan.trigger === "deadline").map(scan => scan.type);
  if (!types.length) return 0;
  const clock = options.clock ?? new Date();
  const sourceBindings = types.includes("sync_sources") ? [...createSourceAdapterRegistry().providers(), "microsoft_graph"] : [];
  const databaseScans = !options.deadlineOnly && (options.background ?? process.env.FINNOR_WORKLOAD_CLASS === "BACKGROUND");
  const admission = databaseScans
    ? "finnor_os.schedule_database_scans($1,$2,$3,$4,$5,$6,$7,$8,$9,$11,$12)"
    : "finnor_os.enqueue_scheduler_due($1,$2,$3,$4,$5,$6,$7,$8,$9)";
  const protocols = databaseScans ? [COMPUTE_CUTOVER_EPOCH, secretProviderStatus().provider === "env"] : [];
  const batch = 512;
  let total = 0, inserted: number, repair = !options.deadlineOnly;
  do {
    const result = await queryWithExecutionDeadline<{ enqueued: number | null; next_deadline?: Date | null }>(getPool(), `
      WITH outcome AS MATERIALIZED (
      SELECT CASE WHEN ${schedulerProductAuthority("$10")} THEN ${admission} END AS enqueued
      ), commitments AS MATERIALIZED (
        SELECT enqueued, CASE WHEN enqueued>=0 AND 'recover_standing_settlement'=ANY($5) THEN
          finnor_os.enqueue_standing_settlement_due($1,$2,$3,$7) ELSE 0 END AS additional
        FROM outcome
      ) SELECT enqueued+greatest(additional,0) AS enqueued${options.onDeadline ? `, CASE WHEN enqueued>=0 THEN least(
        finnor_os.next_scheduler_deadline($1,$2,$3,$5),
        CASE WHEN 'recover_standing_settlement'=ANY($5) THEN finnor_os.next_standing_settlement_check($1,$2,$3) END
      ) END AS next_deadline` : ""}
        FROM commitments`,
      [lease.ownerId, lease.token, lease.fence, clock, types, options.deadlineOnly === true, batch, repair, sourceBindings,
        PHASE5_CUTOVER_PROTOCOL, ...protocols],
    );
    repair = false;
    const accepted = result.rows[0]?.enqueued;
    if (accepted == null) throw new Error("Product runtime authority is unavailable");
    inserted = accepted;
    if (inserted < 0) return total || -1;
    options.onDeadline?.(result.rows[0]?.next_deadline ?? null);
    total += inserted;
  } while (inserted >= batch && !options.signal?.aborted);
  return total;
}

/** A wake claims the original durable lease only for its database batch. The
 * returned frontier is part of that same protected read. */
export async function scheduleDueWake(scans: readonly ScheduledScan[], ownerId: string, options: DueOptions = {}) {
  if (scans.some(scan => isRetiredWaterJob(scan.type))) throw new RetiredVerticalError("water");
  const types = scans.filter(scan => !options.deadlineOnly || scan.trigger === "deadline").map(scan => scan.type);
  if (!types.length || options.signal?.aborted) return { enqueued: 0, acquired: true };
  const clock = options.clock ?? new Date();
  const sources = types.includes("sync_sources") ? [...createSourceAdapterRegistry().providers(), "microsoft_graph"] : [];
  const background = options.background ?? process.env.FINNOR_WORKLOAD_CLASS === "BACKGROUND";
  const batch = 512;
  let repair = !options.deadlineOnly;
  let total = 0;
  do {
    const result = await queryWithExecutionDeadline<{ decision: { enqueued: number; acquired: boolean; next_deadline: string | null } | null }>(getPool(), `
      SELECT CASE WHEN ${schedulerProductAuthority("$11")} THEN (
        SELECT to_jsonb(event) FROM finnor_os.run_scheduler_event($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) event
      ) END AS decision`,
    [ownerId,clock,types,options.deadlineOnly===true,batch,repair,sources,COMPUTE_CUTOVER_EPOCH,
      secretProviderStatus().provider==="env",background,PHASE5_CUTOVER_PROTOCOL]);
    const decision = result.rows[0]?.decision;
    if (!decision) throw new Error("Product runtime authority is unavailable");
    if (decision.enqueued < 0) return { enqueued: total || -1, acquired: decision.acquired };
    total += decision.enqueued;
    options.onDeadline?.(decision.next_deadline ? new Date(decision.next_deadline) : null);
    if (decision.enqueued < batch) return { enqueued: total, acquired: true };
    repair = false;
  } while (!options.signal?.aborted);
  return { enqueued: total, acquired: true };
}

/** Known deadlines arm one timer. Newly committed deadlines wake the leader;
 * the original periodic sweep independently recovers missing notifications. */
export function startScheduler(scans: ScheduledScan[], tickMs = 15 * 60_000, signal?: AbortSignal) {
  const ownerId = process.env.FINNOR_WORKER_INSTANCE_ID?.trim() || `scheduler:${process.pid}`;
  let lastSweep = -1;
  let tickRunning = false;
  let wakePending = false;
  let sweepPending = false;
  let stopped = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let fallback: ComputeControlLeadership | null = null;
  let ownsLastTurn = false;
  const available = () => listener.isCoordinator() || fallback?.isLeader() === true;
  const queueWake = (periodic = false) => {
    if (stopped || (!periodic && !available())) return;
    wakePending = true;
    sweepPending ||= periodic;
    if (!tickRunning && !wakeTimer) wakeTimer = setTimeout(() => {
      const sweep = sweepPending;
      wakeTimer = undefined;
      wakePending = false;
      sweepPending = false;
      void tick(sweep);
    }, 25);
  };
  const armDeadline = (at: Date | null) => {
    clearTimeout(deadlineTimer);
    if (at && !stopped) deadlineTimer = setTimeout(() => queueWake(), Math.max(1, Math.min(tickMs, at.getTime() - Date.now())));
  };
  const armSweep = (delay = tickMs - Date.now() % tickMs) => {
    clearTimeout(sweepTimer);
    if (!stopped) sweepTimer = setTimeout(() => { armSweep(); queueWake(true); }, delay);
  };
  const tick = async (periodic: boolean) => {
    if (stopped || signal?.aborted || (!periodic && !available()) || tickRunning) return;
    tickRunning = true;
    try {
      const sweep = Math.floor(Date.now() / tickMs);
      const deadlineOnly = sweep <= lastSweep;
      const lease = fallback?.currentLease();
      const options = { deadlineOnly, signal, onDeadline: armDeadline };
      if (lease) {
        const scheduled = await scheduleDueTick(scans, lease, options);
        if (!deadlineOnly && scheduled >= 0) lastSweep = sweep;
        armSweep(Math.min(tickMs, 30_000));
      } else {
        const decision = await scheduleDueWake(scans, ownerId, options);
        ownsLastTurn = decision.acquired;
        if (!deadlineOnly && decision.enqueued >= 0) lastSweep = sweep;
        if (decision.enqueued < 0) armSweep(Math.min(tickMs, 30_000));
      }
    } catch (err) {
      getLogger().error({ err: err instanceof Error ? err.message : String(err) }, "[scheduler] tick failed");
      armSweep(Math.min(tickMs, 30_000));
    } finally {
      tickRunning = false;
      if (wakePending) queueWake(sweepPending);
    }
  };
  const listener = listenForSchedulerDeadlines(queueWake, () => {
    fallback?.stop();
    fallback = null;
    ownsLastTurn = false;
    lastSweep = -1;
    queueWake();
  }, { coordinate: true, onUnavailable: () => {
    if (stopped || fallback) return;
    fallback = startComputeControlLeadership("proactive-scheduler", ownerId, signal, () => {
      lastSweep = -1;
      queueWake();
    });
  },
  });
  const stop = () => {
    stopped = true;
    clearTimeout(wakeTimer);
    clearTimeout(sweepTimer);
    clearTimeout(deadlineTimer);
    void listener.stop();
    fallback?.stop();
  };
  armSweep(0);
  signal?.addEventListener("abort", stop, { once: true });
  return { isLeader: () => fallback?.isLeader() === true || (listener.isCoordinator() && ownsLastTurn), stop };
}

/** Same idempotent-bucket mechanism as scheduleTick for a registered GLOBAL job type.
 * Callers still need an audited job contract; this utility grants no retry safety. */
export function startGlobalScheduler(type: string, intervalHours: number, tickMs = 15 * 60_000, signal?: AbortSignal): void {
  const tick = async () => {
    if (signal?.aborted) return;
    try {
      const bucket = dateBucket(intervalHours);
      await enqueueJob(type, {}, `scan:${type}:global:${bucket}`);
    } catch (err) {
      getLogger().error({ err: err instanceof Error ? err.message : String(err), type }, "[scheduler] global tick failed");
    }
  };
  void tick();
  const handle = setInterval(tick, tickMs);
  signal?.addEventListener("abort", () => clearInterval(handle));
}
