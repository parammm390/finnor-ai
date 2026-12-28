// Postgres-backed job queue (§15–16): FOR UPDATE SKIP LOCKED polling, retry with
// backoff, dead-letter after max attempts. Every handler idempotent.

import { COMPUTE_CUTOVER_EPOCH, classifyTrustedJobInstance, isProductionJobType, parseWorkloadClass, type WorkloadClass } from "../../../packages/db/compute-contract";
import { ComputeCapacityUnavailableError } from "../../../packages/db/compute-capacity-error";
import { getPool } from "../../../packages/db/pool";
import { readProductRuntimeAuthority } from "../../../packages/db/product-runtime-authority";
import type { Scope } from "@sentry/node";
import { channel } from "node:diagnostics_channel";
import { logWithTrace } from "../../../packages/tools/src/logger";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { PoolClient } from "pg";
import { RETIRED_WATER_JOB_TYPES, isRetiredWaterJob } from "../../../packages/shared-types/src/retired-water";
import { RetiredVerticalError } from "../../../packages/shared-types/src/vertical-runtime";
import { startJobHeartbeat, type HeartbeatLease } from "./job-heartbeat";
import { ensureSecretsLoaded } from "../../../packages/security/src/secrets";
import {
  assertRecoveryOwner, finishRecoveryDispatch, recoveryOwnerFromEnvironment,
  reserveRecoveryDispatch, RecoveryOwnershipError,
  type RecoveryDispatchReservation, type RecoveryOwner,
} from "../../../packages/db/recovery-authority";
import { listenForReadyObjectiveJobs } from "./ready-job-hints";

export type JobRetrySafety = "pure" | "locally_idempotent" | "durably_effect_guarded" | "reconcilable" | "unsafe_legacy";

export interface JobExecutionContext {
  jobId: string;
  tenantId: string | null;
  deliveryAttemptId: string;
  claimToken: string;
  claimFence: number;
  protocolVersion: number;
  workerId: string;
  retrySafety: JobRetrySafety;
  leaseSeconds: number;
  /** Aborts on observed job or registered-claim renewal loss, not normal completion. */
  readonly leaseLossSignal?: AbortSignal;
  finishStandingDelivery?: (client: PoolClient, assignmentId: string) => Promise<() => void>;
  registerHeartbeat(callback: () => Promise<boolean>, lease?: HeartbeatLease): () => void;
}

export class StandingPublicationRefusal extends Error {
  constructor(readonly disposition: "unknown" | "late", reason: string) {
    super(reason);
  }
}

export async function finishClaimedDelivery(client: PoolClient | ReturnType<typeof getPool>,
  claim: Pick<JobExecutionContext, "jobId" | "workerId" | "claimToken" | "claimFence" | "deliveryAttemptId">) {
  const completed = await client.query({
    name: "worker-finish-delivery-v1",
    text: `WITH finished AS (
       UPDATE jobs SET status='completed',completed_at=now(),started_at=NULL,
                       lease_owner=NULL,lease_expires_at=NULL,lease_heartbeat_at=NULL,claim_token=NULL
        WHERE id=$1 AND status='running' AND lease_owner=$2 AND claim_token=$3 AND claim_fence=$4
          AND lease_expires_at>clock_timestamp()
        RETURNING id
     )
     UPDATE job_delivery_attempts SET outcome='completed',finished_at=clock_timestamp(),heartbeat_at=clock_timestamp()
      WHERE id=$5 AND claim_token=$3 AND EXISTS (SELECT 1 FROM finished)`,
    values: [claim.jobId, claim.workerId, claim.claimToken, claim.claimFence, claim.deliveryAttemptId],
  });
  if (completed.rowCount !== 1) throw new Error("Worker no longer owns the durable job lease");
}

export type JobHandler = (payload: Record<string, unknown>, context?: Readonly<JobExecutionContext>) => Promise<void>;
export type JobHandlerLoader = () => Promise<JobHandler>;
export type JobLane = "interactive" | "batch";

export interface JobHandlerContract {
  /** Compatibility is checked in SQL before claim. A future incompatible payload
   * gets a new versioned job type so old binaries cannot claim it either. */
  protocolVersions: readonly number[];
  retrySafety: JobRetrySafety;
  /** Only exact registered nonconsequential handlers may opt in. */
  leaseRecovery?: "immediate_after_expiry";
  captureOriginalSource?: true;
  /** Production handlers declare their exact class capability in the canonical
   * compute registry. Test-only handlers may omit this. */
  allowedClasses?: readonly WorkloadClass[];
}

type HandlerImplementation = { handler: JobHandler } | { load: JobHandlerLoader };
type RegisteredHandler = HandlerImplementation & { contract: JobHandlerContract };

interface ClaimedJob {
  id: string;
  tenantId: string | null;
  type: string;
  payload: Record<string, unknown>;
  /** Lossless JSONB text returned by the owning claim, before pg parses JSON. */
  exactPayloadJson: string;
  attempts: number;
  maxAttempts: number;
  protocolVersion: number;
  retrySafety: JobRetrySafety;
  claimToken: string;
  claimFence: number;
  deliveryAttemptId: string;
  workloadClass: WorkloadClass;
}

/** Provider-neutral durable retry hint. Handlers never sleep while holding a worker
 * slot; the queue persists the next eligible run time. */
export class RetryableJobError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RetryableJobError";
    this.retryAfterMs = Math.max(1_000, Math.min(24 * 60 * 60_000, Math.ceil(retryAfterMs)));
  }
}

class WorkerDrainBeforeDispatchError extends Error {
  constructor() {
    super("Worker began draining before job handler dispatch");
    this.name = "WorkerDrainBeforeDispatchError";
  }
}

/** A process-level cap: the database claim remains the cross-process boundary. */
export function workerConcurrency(value = process.env.WORKER_CONCURRENCY): number {
  const parsed = Number.parseInt(value ?? "1", 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 8 ? parsed : 1;
}

const DEFAULT_TENANT_INFLIGHT: Record<WorkloadClass, number> = {
  REALTIME: 1, INTERACTIVE: 2, BACKGROUND: 2, HEAVY: 2,
};
const startup = channel("finnor.worker.startup");

const DEFAULT_PRIORITY_AGING_SECONDS: Record<WorkloadClass, number> = {
  REALTIME: 5, INTERACTIVE: 60, BACKGROUND: 900, HEAVY: 1800,
};

// Do not rank or transfer payloads when choosing a tenant. The claimed row
// supplies the exact payload, and the durable tenant cursor serializes admission.
// The compatibility relation is independent of each tenant's backlog.
// The second default HEAVY slot admits the complementary resource only.
// Both candidate selection and the fresh, locked claim must check this rule.
// Larger, explicitly configured limits preserve their existing scheduling policy.
function heavySlot(workload: string, tenant: string, type: string, limit: string): string {
  return `(${workload}<>'HEAVY' OR ${limit}::int>2 OR NOT EXISTS (
    SELECT FROM jobs busy WHERE busy.workload_class='HEAVY' AND busy.tenant_key=${tenant}
      AND busy.status='running' AND NOT (
        (busy.type='run_computer_task' AND ${type}='materialize_artifact_version')
        OR (busy.type='materialize_artifact_version' AND ${type}='run_computer_task')
      )
  ))`;
}

// Give a ready execution one normal polling interval of head start over
// equal-priority intake. Subtract a bounded credit from the original due time
// so a stream of new continuations cannot indefinitely overtake older work.
// This never changes when a job becomes eligible, nor reads its payload.
function executionOrder(alias: string): string {
  return `${alias}.run_at - CASE WHEN ${alias}.type='run_workforce_assignment'
    THEN interval '2 seconds' ELSE interval '0' END`;
}

function classClaimSql(scoped: boolean): string {
  const eligible = `
       WHERE eligible.workload_class=$2 AND eligible.tenant_key=s.tenant_key
         AND eligible.status='queued' AND eligible.run_at<=now()
         AND ${heavySlot("$2", "s.tenant_key", "eligible.type", "$4")}
         ${scoped ? "AND eligible.tenant_id=$5::uuid AND eligible.id=$6::uuid" : ""}
         AND ((eligible.type,eligible.protocol_version) IN (SELECT type,version FROM supported)) IS TRUE`;
  const protectedTypes = `('observe_external_effect','reconciliation','process_work_event_wait_deadline',
    'recover_standing_settlement','scan_approval_expiry','prove_exact_execution_v1')`;
  const aged = (alias: string) => `${alias}.run_at<=now()-make_interval(secs=>$3::int)`;
  // Every fourth tenant grant offers the oldest protection job a turn even
  // against a permanently aged backlog. Other grants retain aging and the
  // priority bands. An unused turn falls through without reserving a worker.
  // PostgreSQL sends a column description even for zero rows. Return a single
  // JSON field on this high-frequency path, preserving the inner row locks
  // and avoiding serialization entirely when the queue is empty.
  return `SELECT row_to_json(candidate) AS job FROM (
  WITH supported AS MATERIALIZED (
    SELECT type,"protocolVersion" AS version
      FROM jsonb_to_recordset($1::jsonb) AS h(type text,"protocolVersion" integer)
  )
  SELECT j.id,j.tenant_id AS "tenantId",j.type,j.protocol_version AS "protocolVersion",
         s.tenant_key AS "tenantKey"
    FROM compute_tenant_claim_state s
    -- A scalar equality lets a generic plan hash all historical jobs and
    -- repeat the correlated candidate lookup. The singleton array keeps
    -- the lookup parameterized by this tenant. It still selects at most
    -- one id and cannot lock a job before the outer fairness ordering.
    JOIN jobs j ON j.id=ANY(ARRAY[coalesce(
      CASE WHEN s.claim_count%4=3 THEN (
        SELECT eligible.id FROM jobs eligible ${eligible} AND eligible.type IN ${protectedTypes}
        ORDER BY eligible.run_at,eligible.id LIMIT 1
      ) END,
      (SELECT eligible.id FROM jobs eligible ${eligible} AND ${aged("eligible")}
       ORDER BY eligible.run_at,eligible.priority DESC,eligible.id LIMIT 1),
      (SELECT eligible.id FROM jobs eligible ${eligible}
       ORDER BY eligible.priority DESC,
                -- Background sweeps already have a guaranteed turn. Giving
                -- them every equal-priority tie can bury short work forever.
                (eligible.type <> 'scan_approval_expiry' AND (eligible.type IN ${protectedTypes}
                  OR eligible.type IN ('run_workflow_step_v2','run_workflow_step_v3'))) DESC,
                ${executionOrder("eligible")},eligible.id LIMIT 1)
    )])
   WHERE s.workload_class=$2
     ${scoped ? "AND s.tenant_key=$5::uuid::text" : ""}
     AND (SELECT count(*) FROM jobs active
           WHERE active.workload_class=$2 AND active.tenant_key=s.tenant_key
             AND active.status='running')<$4::int
   ORDER BY CASE WHEN ${aged("j")} OR (s.claim_count%4=3 AND j.type IN ${protectedTypes}) THEN -1
                 -- Limit priority inversion across tenants. After 100ms the
                 -- oldest due peer competes in the top fresh band. The
                 -- durable cursor breaks ties, including across restarts.
                 WHEN j.run_at<=now()-interval '100 milliseconds' OR j.priority>=100 THEN 0 WHEN j.priority>=50 THEN 1 ELSE 2 END,
            s.last_claimed_at NULLS FIRST,s.tenant_key
   FOR UPDATE OF s,j SKIP LOCKED
   LIMIT 1) AS candidate`;
}

/** The disposable large-backlog plan check runs the exact production query. */
export const CLASS_CLAIM_SQL = classClaimSql(false);
const SCOPED_CLASS_CLAIM_SQL = classClaimSql(true);

function boundedPositive(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : fallback;
}

export const SCOPED_JOB_CLAIM_VERSION = "original-job-scope-v1" as const;

export class JobQueue {
  private handlers = new Map<string, RegisteredHandler>();
  private authorityCheckedAt = 0;
  private authorityCheck: Promise<void> | null = null;
  private claimGate: Promise<void> = Promise.resolve();
  // Collapse overlapping empty probes only. A later tick is a genuine poll,
  // even when the caller's recovery interval is shorter than two seconds.
  private emptyProbe = 0;
  private compatibilityJson: string | undefined;
  // Capture an immutable deployment identity after the normal managed-secret
  // bootstrap. A running process cannot acquire the successor's epoch by refresh.
  private recoveryOwner: RecoveryOwner | null | undefined;
  private readyVersion = 0;
  private readonly idle = new Set<() => void>();
  readonly tenantInflightLimit: number;
  readonly priorityAgingSeconds: number;
  private readonly supplier = process.env.FINNOR_DISPOSABLE_SUPPLIER_CLAIM === undefined ? null :
    import("./handlers/standing-supplier-claim").then(gate=>({
      gate, scope:gate.supplierScope(process.env.FINNOR_DISPOSABLE_SUPPLIER_CLAIM!),
    }));

  constructor(
    readonly instanceId = process.env.FINNOR_WORKER_INSTANCE_ID?.trim()
      || `worker:${hostname()}:${process.pid}`,
    readonly leaseSeconds = Math.max(process.env.NODE_ENV === "test" ? 3 : 30, Number(process.env.WORKER_JOB_LEASE_SECONDS ?? 300)),
    readonly workloadClass: WorkloadClass | null = process.env.FINNOR_WORKLOAD_CLASS
      ? parseWorkloadClass(process.env.FINNOR_WORKLOAD_CLASS) : null,
    readonly claimScope?: Readonly<{tenantId:string;jobId:string}>,
  ) {
    if (this.supplier && (claimScope || workloadClass !== "INTERACTIVE")) throw Error("Invalid supplier sender scope");
    if(claimScope&&(process.env.FINNOR_ENVIRONMENT!=="staging"||workloadClass===null||
      ![claimScope.tenantId,claimScope.jobId].every(id=>/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id))))
      throw new Error("SCOPED_REPLAY_REQUIRES_EXACT_STAGING_TENANT_JOB_AND_CLASS");
    this.tenantInflightLimit = boundedPositive(process.env.FINNOR_TENANT_INFLIGHT_LIMIT,
      workloadClass ? DEFAULT_TENANT_INFLIGHT[workloadClass] : 8, 32);
    this.priorityAgingSeconds = boundedPositive(process.env.FINNOR_PRIORITY_AGING_SECONDS,
      workloadClass ? DEFAULT_PRIORITY_AGING_SECONDS[workloadClass] : 900, 86_400);
  }

  private async checkProductAuthority(): Promise<void> {
    if (Date.now() - this.authorityCheckedAt < 30_000) return;
    this.authorityCheck ??= readProductRuntimeAuthority()
      .then(() => { this.authorityCheckedAt = Date.now(); })
      .finally(() => { this.authorityCheck = null; });
    await this.authorityCheck;
  }

  private async checkRecoveryAuthority(): Promise<RecoveryOwner | null> {
    if (this.recoveryOwner === undefined) {
      await ensureSecretsLoaded();
      this.recoveryOwner = recoveryOwnerFromEnvironment();
    }
    if (this.recoveryOwner) await assertRecoveryOwner(this.recoveryOwner);
    return this.recoveryOwner;
  }

  private async recoveryMetadata(job: ClaimedJob): Promise<{workIds:string[];schedule:Record<string,unknown>;exactPayloadJson:string}> {
    if (typeof job.exactPayloadJson !== "string") throw new RecoveryOwnershipError("RECOVERY_PAYLOAD_CONFLICT");
    const schedule = (await getPool().query(`SELECT accepted_at::text,run_at::text,max_attempts,idempotency_key
      FROM jobs WHERE id=$1`, [job.id])).rows[0] as Record<string, unknown> | undefined;
    if (!schedule) throw new Error("Recovery job disappeared before admission");
    if (!job.tenantId) return { workIds: [], schedule, exactPayloadJson: job.exactPayloadJson };
    const refs = (...keys: string[]) => keys.flatMap((key) => {
      const value = job.payload[key];
      return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value) ? [value] : [];
    });
    const workIds = await (await import("@finnor/db")).withTenantTransaction(job.tenantId, { readOnly: true }, async (_db, client) => {
      const found = await client.query<{work_id:string|null}>(`
        SELECT id AS work_id FROM finnor_os.works WHERE tenant_id=$1 AND id=ANY($2::uuid[])
        UNION SELECT work_id FROM finnor_os.domain_actions WHERE tenant_id=$1 AND id=ANY($3::uuid[])
        UNION SELECT work_id FROM finnor_os.instruction_sessions WHERE tenant_id=$1 AND id=ANY($4::uuid[])
        UNION SELECT r.work_id FROM finnor_os.workflow_steps s JOIN finnor_os.workflow_runs r
          ON r.id=s.workflow_run_id AND r.tenant_id=s.tenant_id WHERE s.tenant_id=$1 AND s.id=ANY($5::uuid[])
        UNION SELECT work_id FROM finnor_os.workforce_assignments WHERE tenant_id=$1 AND id=ANY($6::uuid[])
        UNION SELECT work_id FROM finnor_os.computer_runs WHERE tenant_id=$1 AND id=ANY($7::uuid[])
        UNION SELECT work_id FROM finnor_os.workflow_runs WHERE tenant_id=$1 AND id=ANY($8::uuid[])`,
      [job.tenantId, refs("workId"), refs("actionId", "domainActionId"), refs("instructionId"),
        refs("workflowStepId", "stepId"), refs("assignmentId"), refs("computerRunId", "runId"), refs("workflowRunId")]);
      return found.rows.flatMap((row) => row.work_id ? [row.work_id] : []).sort();
    });
    return { workIds, schedule, exactPayloadJson: job.exactPayloadJson };
  }

  register(
    type: string,
    handler: JobHandler,
    contract: JobHandlerContract = { protocolVersions: [1], retrySafety: "unsafe_legacy" },
  ): void {
    this.registerHandler(type, { handler }, contract);
  }

  registerLazy(type: string, load: JobHandlerLoader, contract: JobHandlerContract): void {
    this.registerHandler(type, { load }, contract);
  }

  private registerHandler(type: string, implementation: HandlerImplementation, contract: JobHandlerContract): void {
    if (isRetiredWaterJob(type)) throw new RetiredVerticalError("water");
    if (contract.protocolVersions.length === 0
        || contract.protocolVersions.some((version) => !Number.isSafeInteger(version) || version < 1 || version > 1_000)) {
      throw new Error(`Job handler ${type} has an invalid protocol compatibility declaration`);
    }
    if (contract.leaseRecovery !== undefined && (
      contract.leaseRecovery !== "immediate_after_expiry" || contract.retrySafety !== "locally_idempotent"
    )) throw new Error("Immediate expired-lease recovery requires a locally idempotent handler");
    if (this.workloadClass && contract.allowedClasses && !contract.allowedClasses.includes(this.workloadClass)) return;
    this.compatibilityJson = undefined;
    this.handlers.set(type, {
      ...implementation,
      contract: { ...contract, protocolVersions: [...new Set(contract.protocolVersions)].sort((a, b) => a - b) },
    });
  }

  registeredTypes(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async enqueue(
    type: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
    lane: JobLane = "batch",
    priority = 0,
    protocolVersion = 1,
  ): Promise<void> {
    if (isRetiredWaterJob(type)) throw new RetiredVerticalError("water");
    const registration = this.handlers.get(type);
    if (registration && !registration.contract.protocolVersions.includes(protocolVersion)) {
      throw new Error(`Job handler ${type} is incompatible with protocol ${protocolVersion}`);
    }
    const tenantId = typeof payload.tenantId === "string" ? payload.tenantId : null;
    const classification = classifyTrustedJobInstance({ type, lane });
    if (classification.tenantScope === "tenant" && !tenantId) throw new Error(`${type} requires durable tenant identity`);
    if (isProductionJobType(type) && classification.tenantScope === "global" && tenantId) throw new Error(`${type} is global and cannot carry tenant identity`);
    if (tenantId) await (await import("@finnor/db")).resolveTenantVertical(tenantId);
    await getPool().query(
      `INSERT INTO jobs (tenant_id,type,payload,idempotency_key,lane,priority,protocol_version,retry_safety)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [tenantId, type, JSON.stringify(payload), idempotencyKey ?? null, lane, priority, protocolVersion, registration?.contract.retrySafety ?? "unsafe_legacy"],
    );
    if (registration) this.wake();
  }

  /**
   * A worker can disappear after changing a job to `running` and before its handler
   * returns. Reclaim only work whose lease has expired; never assume it failed or
   * silently discard it. A reclaimed job consumes an attempt exactly like a normal
   * failed run, so poison jobs still reach the dead-letter queue.
   */
  async recoverExpiredRunningJobs(leaseSeconds = this.leaseSeconds): Promise<number> {
    await this.checkRecoveryAuthority();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      if (this.workloadClass) {
        const cutover = await client.query<{ state: string }>(
          "SELECT state FROM compute_plane_cutover WHERE singleton=true FOR SHARE",
        );
        if (cutover.rows[0]?.state !== "authoritative") {
          await client.query("COMMIT");
          return 0;
        }
      }
      const retired = await client.query<{ id: string }>(
        `SELECT id FROM jobs
          WHERE type=ANY($1::text[]) AND status IN ('queued','running','failed','dead_letter')
            AND ($2::text IS NULL OR workload_class=$2)
            ${this.claimScope?'AND tenant_id=$3::uuid AND id=$4::uuid':''}
          ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 100`,
        [RETIRED_WATER_JOB_TYPES, this.workloadClass,...(this.claimScope?[this.claimScope.tenantId,this.claimScope.jobId]:[])],
      );
      const retiredIds = retired.rows.map((row) => row.id);
      if (retiredIds.length) {
        await client.query(
          `UPDATE job_delivery_attempts a
              SET outcome='reconciliation_required',finished_at=clock_timestamp(),
                  failure_kind='retired_vertical',failure_detail='Historical Water job is non-executable'
             FROM jobs j
            WHERE j.id=ANY($1::uuid[]) AND a.job_id=j.id AND a.claim_token=j.claim_token
              AND a.finished_at IS NULL`,
          [retiredIds],
        );
        await client.query(
          `UPDATE jobs SET status='quarantined',
             last_error='RETIRED_VERTICAL: historical Water job is non-executable',
             started_at=NULL,lease_owner=NULL,lease_expires_at=NULL,
             lease_heartbeat_at=NULL,claim_token=NULL
           WHERE id=ANY($1::uuid[])`,
          [retiredIds],
        );
      }
      const candidates = await client.query<{ id: string }>(
        `SELECT id FROM jobs
          WHERE status='running'
            AND ($1::text IS NULL OR workload_class=$1)
            AND coalesce(lease_expires_at,started_at+($2::int || ' seconds')::interval)<=now()
            ${this.claimScope?'AND tenant_id=$3::uuid AND id=$4::uuid':''}
          ORDER BY lease_expires_at NULLS LAST,id
          FOR UPDATE SKIP LOCKED LIMIT 100`,
        [this.workloadClass, leaseSeconds,...(this.claimScope?[this.claimScope.tenantId,this.claimScope.jobId]:[])],
      );
      const ids = candidates.rows.map((row) => row.id);
      if (ids.length === 0) {
        await client.query("COMMIT");
        return 0;
      }
      await client.query(
        `UPDATE job_delivery_attempts a
            SET outcome=CASE WHEN j.retry_safety IN ('pure','locally_idempotent','durably_effect_guarded')
                               AND j.type <> ALL($2::text[]) AND j.tenant_key<>'__missing_tenant__'
                              THEN 'lease_lost' ELSE 'reconciliation_required' END,
                finished_at=clock_timestamp(),failure_kind='lease_expired',
                failure_detail='Worker lease expired before durable completion'
           FROM jobs j
          WHERE j.id=ANY($1::uuid[]) AND a.job_id=j.id AND a.claim_token=j.claim_token
            AND a.finished_at IS NULL`,
        [ids, RETIRED_WATER_JOB_TYPES],
      );
      const immediateRecovery = [...this.handlers.entries()].flatMap(([type, registration]) =>
        registration.contract.leaseRecovery === "immediate_after_expiry"
          && registration.contract.retrySafety === "locally_idempotent"
          ? registration.contract.protocolVersions.map(protocolVersion => ({ type, protocolVersion })) : [],
      );
      const recovered = await client.query(
        `UPDATE jobs
            SET status=CASE
                  WHEN type=ANY($2::text[]) OR tenant_key='__missing_tenant__'
                    OR retry_safety IN ('reconcilable','unsafe_legacy') THEN 'quarantined'
                  WHEN attempts>=max_attempts THEN 'dead_letter'
                  ELSE 'queued' END,
                last_error=CASE
                  WHEN type=ANY($2::text[]) THEN 'RETIRED_VERTICAL: historical Water job is non-executable'
                  WHEN tenant_key='__missing_tenant__' THEN 'SCOPE3_RECOVERY: missing durable tenant identity'
                  WHEN retry_safety IN ('reconcilable','unsafe_legacy') THEN
                    'Worker lease expired after a potentially consequential handler; automatic replay is prohibited'
                  ELSE 'Worker lease expired before the job completed' END,
                run_at=CASE WHEN attempts>=max_attempts THEN run_at
                  WHEN retry_safety='locally_idempotent' AND EXISTS (
                    SELECT 1 FROM jsonb_to_recordset($3::jsonb) AS compatible(type text,"protocolVersion" integer)
                     WHERE compatible.type=jobs.type AND compatible."protocolVersion"=jobs.protocol_version
                  ) THEN now()
                  ELSE now()+(LEAST(300,30*power(2,GREATEST(attempts,1))) || ' seconds')::interval END,
                started_at=NULL,lease_owner=NULL,lease_expires_at=NULL,
                lease_heartbeat_at=NULL,claim_token=NULL
          WHERE id=ANY($1::uuid[]) AND status='running'`,
        [ids, RETIRED_WATER_JOB_TYPES, JSON.stringify(immediateRecovery)],
      );
      await client.query("COMMIT");
      if (recovered.rowCount) this.wake();
      return recovered.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Claim and run one due job. Returns false when the queue is empty. */
  async tick(signal?: AbortSignal, { bounded = false }: { bounded?: boolean } = {}): Promise<boolean> {
    if (signal?.aborted) return false;
    const recoveryOwner = await this.checkRecoveryAuthority();
    await this.checkProductAuthority();
    if (signal?.aborted) return false;
    // A queue instance may intentionally host only a subset of handlers (tests,
    // lane-specific workers, rolling deploys). It must never claim and poison a job
    // it cannot execute; leave that row queued for a capable worker instead.
    if (this.handlers.size === 0) return false;
    const compatibilityJson = this.compatibilityJson ??= JSON.stringify([...this.handlers.entries()].flatMap(([type, registration]) =>
      registration.contract.protocolVersions.map((protocolVersion) => ({ type, protocolVersion })),
    ));
    const emptyAtEntry = this.emptyProbe;
    const versionAtEntry = this.readyVersion;
    const sentry = !bounded || process.env.SENTRY_DSN
      ? (await import("../../../packages/tools/src/observability")).Sentry : null;
    const originalSource = !bounded || [...this.handlers.values()].some(({ contract }) => contract.captureOriginalSource)
      ? await import("../../../packages/governed-execution/src/specialist-origin-context") : null;
    // One process-level idle probe, not N identical empty SELECTs per slot. Claim
    // transactions are short; only execution remains concurrent.
    const previousClaim = this.claimGate;
    let releaseClaim!: () => void;
    this.claimGate = new Promise<void>((resolve) => { releaseClaim = resolve; });
    await previousClaim;
    if (signal?.aborted) {
      releaseClaim();
      return false;
    }
    if (emptyAtEntry !== this.emptyProbe && versionAtEntry === this.readyVersion) {
      releaseClaim();
      return false;
    }
    const checkedVersion = this.readyVersion;
    let client: PoolClient | null = null;
    let job: ClaimedJob | null = null;
    try {
      client = await getPool().connect();
      try {
        // Two distinct statements in a single simple-query round trip. The
        // next command must still take a fresh snapshot after the epoch lock.
        const begin = await client.query(this.workloadClass
          ? "BEGIN; SELECT state FROM compute_plane_cutover WHERE singleton=true FOR SHARE"
          : "BEGIN");
        if (signal?.aborted) {
          await client.query("ROLLBACK");
          return false;
        }
        if (this.workloadClass) {
          // pg returns a result per statement for a simple multi-query.
          if (!Array.isArray(begin) || begin.length !== 2) throw new Error("Missing worker cutover read");
          const cutover = begin[1];
          if (cutover.rows[0]?.state !== "authoritative") {
            this.emptyProbe++;
            await client.query("COMMIT");
            return false;
          }
        }
        // The pool uses session connections. Cache only fixed SQL plans on
        // that physical connection. Eligibility, capability and epoch are
        // evaluated anew. Never reuse a selected id or grant across ticks.
        const supplier = this.supplier && await this.supplier;
        const started = supplier ? performance.now() : 0;
        const scope = supplier ? await supplier.gate.supplierCandidate(client,supplier.scope) : this.claimScope;
        if (supplier && !scope) {
          this.emptyProbe++;
          await client.query("COMMIT");
          return false;
        }
        const { rows } = this.workloadClass
          ? await client.query({
            name: scope ? "worker-scoped-ready-v4" : "worker-class-ready-v4",
            text: scope ? SCOPED_CLASS_CLAIM_SQL : CLASS_CLAIM_SQL,
            values: [compatibilityJson, this.workloadClass, this.priorityAgingSeconds, this.tenantInflightLimit,
              ...(scope ? [scope.tenantId, scope.jobId] : [])],
          })
          : await client.query(
            `SELECT id,tenant_id AS "tenantId",type,protocol_version AS "protocolVersion",
                    workload_class AS "workloadClass",tenant_key AS "tenantKey"
               FROM jobs
              WHERE status='queued' AND run_at<=now()
                AND EXISTS (
                  SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS supported(type text,"protocolVersion" integer)
                   WHERE supported.type=jobs.type AND supported."protocolVersion"=jobs.protocol_version
                )
              ORDER BY CASE lane WHEN 'interactive' THEN 0 ELSE 1 END,priority DESC,${executionOrder("jobs")},id
              FOR UPDATE SKIP LOCKED LIMIT 1`,
            [compatibilityJson],
          );
        if (rows.length === 0) {
          if (checkedVersion === this.readyVersion) this.emptyProbe++;
          await client.query("COMMIT");
          return false;
        }
        const candidate = (this.workloadClass ? rows[0].job : rows[0]) as Pick<ClaimedJob, "id" | "tenantId" | "type" | "protocolVersion"> & { tenantKey: string };
        const registration = this.handlers.get(candidate.type);
        if (!registration || !registration.contract.protocolVersions.includes(Number(candidate.protocolVersion))) {
          await client.query("ROLLBACK");
          return false;
        }
        const objective = candidate.type === "run_objective_iteration" || candidate.type === "run_workforce_assignment";
        if (objective && candidate.tenantId) {
          // Global queue authority does not confer visibility of tenant objectives.
          await client.query("SELECT set_config('app.tenant_id',$1,true)", [candidate.tenantId]);
        }
        const window = supplier && candidate.type==="run_workflow_step_v2"
          ? await supplier.gate.liveSupplierClaim(client,candidate.id,supplier.scope) : null;
        if (supplier) {
          logWithTrace({jobId:candidate.id}).info({event:"supplier_claim_checked",eligible:Boolean(window),elapsedMs:performance.now()-started},"Supplier admission");
          if (!window) {
            await client.query("ROLLBACK");
            return false;
          }
        }
        const claimToken = randomUUID();
        const claimed = await client.query({
          name: window ? "worker-supplier-delivery-v1" : objective ? "worker-objective-delivery-v2" : "worker-claim-delivery-v1",
          text: `WITH claimant AS MATERIALIZED (
             SELECT set_config('finnor.compute_epoch',$12,true),
                    set_config('finnor.workload_class',coalesce($8::text,''),true)
           ), ${objective ? `retired AS (
             UPDATE jobs j SET status='failed',completed_at=statement_timestamp(),last_error='Objective deadline expired'
               FROM work_objective_loops l
              WHERE j.id=$1 AND j.status='queued' AND j.tenant_id=$6 AND l.tenant_id=j.tenant_id
                AND l.id=CASE WHEN j.payload->>'objectiveLoopId' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
                              THEN (j.payload->>'objectiveLoopId')::uuid END
                AND l.deadline_at<=greatest(statement_timestamp(),$13::timestamptz)
             RETURNING j.id
           ),` : ""} claimed AS (
             UPDATE jobs
                SET status='running',attempts=attempts+1,started_at=statement_timestamp(),
                    lease_owner=$2,lease_expires_at=statement_timestamp()+make_interval(secs=>$3::int),
                    lease_heartbeat_at=statement_timestamp(),claim_token=$4,
                    claim_fence=claim_fence+1,retry_safety=$5
              FROM claimant
              WHERE id=$1 AND status='queued' AND protocol_version=$7 AND run_at<=clock_timestamp()
                AND tenant_id IS NOT DISTINCT FROM $6::uuid AND type=$9
                ${objective ? "AND NOT EXISTS (SELECT FROM retired)" : window ? "AND clock_timestamp()<least($13::timestamptz,$14::timestamptz)" : ""}
                AND ($8::text IS NULL OR (workload_class=$8 AND tenant_key=$10 AND
                  ${heavySlot("$8", "$10", "$9", "$11")} AND
                  (SELECT count(*) FROM jobs active WHERE active.workload_class=$8
                     AND active.tenant_key=$10 AND active.status='running')<$11::int))
              RETURNING id,tenant_id,type,payload,attempts,max_attempts,protocol_version,retry_safety,
                        claim_token,claim_fence,workload_class,started_at,lease_expires_at
           ), advanced AS (
             UPDATE compute_tenant_claim_state
                SET last_claimed_at=clock_timestamp(),claim_count=claim_count+1,updated_at=clock_timestamp()
              WHERE workload_class=$8 AND tenant_key=$10 AND EXISTS (SELECT FROM claimed)
              RETURNING tenant_key
           ), delivery AS (
             INSERT INTO job_delivery_attempts(
               job_id,tenant_id,claim_token,claim_fence,worker_id,protocol_version,retry_safety,outcome
             )
             SELECT id,tenant_id,claim_token,claim_fence,$2,protocol_version,retry_safety,'running'
               FROM claimed WHERE $8 IS NULL OR EXISTS (SELECT FROM advanced)
             RETURNING id
           )
           SELECT ${objective ? "fence.retired," : ""} c.id,tenant_id AS "tenantId",type,payload,payload::text AS "exactPayloadJson",attempts,
                  max_attempts AS "maxAttempts",protocol_version AS "protocolVersion",
                  retry_safety AS "retrySafety",claim_token AS "claimToken",claim_fence AS "claimFence",
                  workload_class AS "workloadClass",delivery.id AS "deliveryAttemptId",
                  (extract(epoch FROM started_at)*1000000)::bigint::text AS "originalClaimAcquiredUtcMicros",
                  (extract(epoch FROM lease_expires_at)*1000000)::bigint::text AS "originalClaimExpiresUtcMicros"
             FROM claimed c CROSS JOIN delivery
             ${objective ? "RIGHT JOIN (SELECT EXISTS(SELECT FROM retired) AS retired) fence ON true" : ""}`,
          values: [candidate.id, this.instanceId, this.leaseSeconds, claimToken,
            registration.contract.retrySafety, candidate.tenantId, candidate.protocolVersion, this.workloadClass,
            candidate.type, candidate.tenantKey, this.tenantInflightLimit, String(COMPUTE_CUTOVER_EPOCH),
            ...(objective ? [new Date()] : window ? [window.deadline,window.acceptBefore] : [])],
        });
        if (claimed.rows[0]?.retired) {
          await client.query("COMMIT");
          // Only the selected job was expired. The next eligible row may
          // already be due, with no future INSERT to wake a sleeping slot.
          // Preserve tick's "no handler ran" result for bounded consumers.
          this.wake();
          return false;
        }
        if (claimed.rows.length !== 1 || !claimed.rows[0].id) {
          await client.query("ROLLBACK");
          return false;
        }
        // Read the exact claimed payload and the new delivery together. The
        // second statement after locking the tenant rechecks the in-flight cap
        // with a fresh snapshot, including a just-committed concurrent claim.
        const rawClaim = claimed.rows[0] as Omit<ClaimedJob, "claimFence"> & { claimFence: number | string;
          originalClaimAcquiredUtcMicros: string; originalClaimExpiresUtcMicros: string };
        const claimFence = Number(rawClaim.claimFence);
        if (!Number.isSafeInteger(claimFence) || claimFence < 1) {
          throw new Error("Durable job claim fence exceeds the supported integer range");
        }
        job = { ...rawClaim, claimFence };
        originalSource?.captureActualInitialJobClaim(job, {
          schema: "finnor.specialist.actual-initial-job-claim.v1", jobId: job.id,
          deliveryAttemptId: job.deliveryAttemptId, claimFence: job.claimFence, workerId: this.instanceId,
          claimTokenDigest: createHash("sha256").update(job.claimToken).digest("hex"),
          initialAcquiredUtcMicros: rawClaim.originalClaimAcquiredUtcMicros,
          initialExpiresUtcMicros: rawClaim.originalClaimExpiresUtcMicros,
        });
        // SIGTERM may arrive during a database round trip after the loop's
        // earlier check. A claim not yet committed must not become new work for
        // a draining process; the transaction rollback restores queue truth.
        if (signal?.aborted) {
          job = null;
          await client.query("ROLLBACK");
          return false;
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    } finally {
      // The empty-queue path used to return before this ran, leaking one pooled
      // connection per idle poll — with production's max:2 (ssl) pool, two
      // consecutive empty ticks (~4s) permanently exhausted it and every later
      // getPool().connect() call hung forever waiting for a connection that was
      // never coming back, silently wedging the entire queue.
      client?.release();
      releaseClaim();
    }

    startup.publish("eligible-claim-committed");
    const registration = this.handlers.get(job.type);
    // Phase 16(e): correlation id rides inside payload as _correlationId (enqueueJob's
    // doing) — fall back to the job's own id so every dispatch is greppable even when
    // no caller had a ctx to thread one through (draftKnownAction/system scans).
    const payload = job.payload as Record<string, unknown>;
    const correlationId = (payload._correlationId as string | undefined) ?? job.id;
    // A2.T2: every job's log line carries the same trace/tenant/action fields its
    // Sentry breadcrumb and the eventual DecisionReceipt do — the id printed here is
    // the one to grep for in Axiom/Sentry/the receipt for this exact execution.
    const log = logWithTrace({
      traceId: correlationId,
      tenantId: (payload.tenantId as string | undefined) ?? undefined,
      actionId: (payload.actionId as string | undefined) ?? undefined,
      jobType: job.type,
      jobId: job.id,
    });
    const start = Date.now();
    let recoveryReservation: RecoveryDispatchReservation | null = null;
    let handlerStarted = false;
    const heartbeat = startJobHeartbeat({
      leaseSeconds: this.leaseSeconds,
      renew: async (): Promise<boolean> => {
        if (recoveryOwner) {
          try { await assertRecoveryOwner(recoveryOwner); }
          catch { return false; }
        }
        const result = await getPool().query(
        `WITH renewed AS (
           UPDATE jobs SET lease_expires_at=clock_timestamp()+($5 || ' seconds')::interval,lease_heartbeat_at=clock_timestamp()
            WHERE id=$1 AND status='running' AND lease_owner=$2 AND claim_token=$3 AND claim_fence=$4
              AND lease_expires_at>clock_timestamp()
            RETURNING id
         )
         UPDATE job_delivery_attempts SET heartbeat_at=now()
          WHERE id=$6 AND claim_token=$3 AND EXISTS (SELECT 1 FROM renewed)`,
        [job!.id, this.instanceId, job!.claimToken, job!.claimFence, String(this.leaseSeconds), job!.deliveryAttemptId],
        );
        return result.rowCount === 1;
      },
      onError: (error) => {
        log.error({ err: error instanceof Error ? error.message : String(error) }, "job lease renewal failed");
      },
    });
    let deliveryCommitted = false;
    const finishDelivery = async (client: PoolClient | ReturnType<typeof getPool>) => {
      if (heartbeat.lost) throw new Error("Worker lost the durable job lease before completion could be committed");
      await finishClaimedDelivery(client, { jobId: job!.id, workerId: this.instanceId, claimToken: job!.claimToken,
        claimFence: job!.claimFence, deliveryAttemptId: job!.deliveryAttemptId });
    };
    try {
      const dispatch = async (scope?: Scope) => {
        scope?.setTag("correlation_id", correlationId);
        scope?.setTag("job_type", job.type);
        if (!registration) throw new Error(`No handler registered for job type ${job.type}`);
        if (signal?.aborted) throw new WorkerDrainBeforeDispatchError();
        const handler = "handler" in registration ? registration.handler : await registration.load();
        if ("load" in registration) {
          // A cold module load can yield or block the heartbeat timer. Prove
          // the original claim still owns the job before entering the handler.
          const live = await getPool().query(
            `SELECT 1 FROM jobs
              WHERE id=$1 AND status='running' AND lease_owner=$2 AND claim_token=$3 AND claim_fence=$4
                AND lease_expires_at>clock_timestamp()`,
            [job.id, this.instanceId, job.claimToken, job.claimFence],
          );
          if (live.rowCount !== 1 || heartbeat.lost) {
            log.warn("Job lease expired during handler loading");
            return false;
          }
          if (signal?.aborted) throw new WorkerDrainBeforeDispatchError();
          if (this.handlers.get(job.type) === registration) {
            this.handlers.set(job.type, { handler, contract: registration.contract });
          }
        }
        const originalExecution = Object.freeze({
          jobId: job!.id,
          tenantId: job!.tenantId,
          deliveryAttemptId: job!.deliveryAttemptId,
          claimToken: job!.claimToken,
          claimFence: job!.claimFence,
          protocolVersion: job!.protocolVersion,
          workerId: this.instanceId,
          retrySafety: job!.retrySafety,
          leaseSeconds: this.leaseSeconds,
          leaseLossSignal: heartbeat.leaseLossSignal,
          ...(job!.type === "run_workforce_assignment" ? {
            finishStandingDelivery: async (client: PoolClient, assignmentId: string) => {
              if (assignmentId !== payload.workforceAssignmentId || payload.tenantId !== job!.tenantId)
                throw new Error("Standing assignment does not match its delivery");
              await heartbeat.stop();
              await finishDelivery(client);
              return () => { deliveryCommitted = true; };
            },
          } : {}),
          registerHeartbeat: heartbeat.register,
        });
        originalSource?.captureActualJobOrigin(originalExecution, heartbeat, job!);
        if (recoveryOwner) {
          recoveryReservation = await reserveRecoveryDispatch(recoveryOwner, {
            jobId: job!.id, tenantId: job!.tenantId, jobType: job!.type,
            workloadClass: job!.workloadClass, deliveryId: job!.deliveryAttemptId,
            protocolVersion: job!.protocolVersion, payload,
            ...await this.recoveryMetadata(job!),
          });
        }
        // Admission itself crosses a network boundary. SIGTERM or lease loss
        // while awaiting it must not start a handler after the earlier check.
        if (signal?.aborted) throw new WorkerDrainBeforeDispatchError();
        if (heartbeat.lost) throw new Error("Worker lost the durable job lease before handler dispatch");
        handlerStarted = true;
        try {
          await handler(payload, originalExecution);
        } catch (error) {
          if (!deliveryCommitted) throw error;
          log.error({ err: error }, "Standing delivery committed but post-commit processing failed");
        }
        return true;
      };
      const dispatched = sentry ? await sentry.withScope(dispatch) : await dispatch();
      if (!dispatched) return true;
      await heartbeat.stop();
      const ms = Date.now() - start;
      if (!deliveryCommitted) await finishDelivery(getPool());
      startup.publish("job-durably-completed");
      sentry?.addBreadcrumb({ category: "job", message: job.type, data: { ok: true, ms, correlationId } });
      log.info({ ok: true, ms }, `job ${job.type} completed`);
      if (recoveryReservation) await finishRecoveryDispatch(recoveryReservation, "completed");
    } catch (err) {
      await heartbeat.stop();
      const ms = Date.now() - start;
      if (err instanceof WorkerDrainBeforeDispatchError) {
        // A shutdown can race the COMMIT response. No business handler ran, so
        // restore the queued obligation and logical attempt with a truthful
        // physical-delivery audit row. A stale owner cannot erase a successor.
        const drained = await getPool().query(`
          WITH returned AS (
            UPDATE jobs SET status='queued',attempts=greatest(0,attempts-1),
              started_at=NULL,lease_owner=NULL,lease_expires_at=NULL,
              lease_heartbeat_at=NULL,claim_token=NULL
             WHERE id=$1 AND status='running' AND lease_owner=$2
               AND claim_token=$3 AND claim_fence=$4 AND lease_expires_at>clock_timestamp() RETURNING id
          )
          UPDATE job_delivery_attempts SET outcome='drained_before_dispatch',
            finished_at=clock_timestamp(),failure_kind='worker_draining',
            failure_detail='SIGTERM before handler dispatch'
           WHERE id=$5 AND claim_token=$3 AND EXISTS(SELECT 1 FROM returned)`,
        [job.id, this.instanceId, job.claimToken, job.claimFence, job.deliveryAttemptId]);
        if (drained.rowCount !== 1) throw new Error("Worker lost the durable job lease while returning an undispatched claim");
        if (recoveryReservation) await finishRecoveryDispatch(recoveryReservation, "retryable");
        log.info({ ms }, `job ${job.type} returned to queue before dispatch on shutdown`);
        return false;
      }
      if (recoveryOwner && !handlerStarted) {
        // The current delivery never entered a handler. A reservation collision
        // is uncertainty from another timeline, not successful or failed work.
        // Infrastructure unavailability can retry admission without spending a
        // business attempt; no authority error is allowed to mark completion.
        const conflict = err instanceof RecoveryOwnershipError
          && (err.code === "RECOVERY_DISPATCH_RESERVED" || err.code === "RECOVERY_PAYLOAD_CONFLICT"
            || err.code === "RECOVERY_WORK_RECONCILIATION_REQUIRED");
        const detail = err instanceof RecoveryOwnershipError ? err.code : "RECOVERY_AUTHORITY_UNAVAILABLE";
        const withheld = await getPool().query(`
          WITH withheld AS (
            UPDATE jobs SET status=$5,attempts=greatest(0,attempts-1),last_error=$6,
              run_at=now()+interval '5 seconds',started_at=NULL,lease_owner=NULL,
              lease_expires_at=NULL,lease_heartbeat_at=NULL,claim_token=NULL
             WHERE id=$1 AND status='running' AND lease_owner=$2 AND claim_token=$3 AND claim_fence=$4 AND lease_expires_at>clock_timestamp()
             RETURNING id
          )
          UPDATE job_delivery_attempts SET outcome=$7,finished_at=clock_timestamp(),
            failure_kind='recovery_fence',failure_detail=$6
           WHERE id=$8 AND claim_token=$3 AND EXISTS(SELECT 1 FROM withheld)`,
        [job.id, this.instanceId, job.claimToken, job.claimFence,
          conflict ? "quarantined" : "queued", detail,
          conflict ? "reconciliation_required" : "known_failed", job.deliveryAttemptId]);
        if (recoveryReservation) await finishRecoveryDispatch(recoveryReservation,
          withheld.rowCount === 1 && !conflict ? "retryable" : "unknown");
        log.warn({ recoveryFence: detail, ms }, `job ${job.type} withheld before handler dispatch`);
        return true;
      }
      const capacityDeferred = err instanceof ComputeCapacityUnavailableError;
      const safelyReplayable = job.retrySafety === "pure"
        || job.retrySafety === "locally_idempotent"
        || job.retrySafety === "durably_effect_guarded";
      // P2 is reconcilable after submission, but a failed atomic admission has
      // no intent, liability or external call for this delivery. Require the
      // current durable unit and absence of its intent, rather than weakening
      // the retry contract for other reconcilable handlers.
      const p2Unsubmitted = capacityDeferred && job.type === "run_compute_search_unit_v1"
        && job.retrySafety === "reconcilable" && [1, 2, 3].includes(job.protocolVersion)
        && !!job.tenantId && typeof job.payload.principalId === "string"
        && await (await import("@finnor/db")).withTenantTransaction(job.tenantId!, { userId: job.payload.principalId as string, readOnly: true }, async (_db, c) => {
          const proof = await c.query(`SELECT u.id FROM finnor_os.p2_units u
            JOIN finnor_os.p2_requests s ON s.id=u.search_id AND s.tenant_id=u.tenant_id AND s.principal_id=u.principal_id
            WHERE u.tenant_id=$1 AND u.principal_id=$2 AND u.id=$3 AND s.id=$4
              AND s.generation=$5 AND u.generation=s.generation AND s.status='RUNNING' AND u.status='QUEUED'
              AND $7::int = CASE
                WHEN jsonb_typeof(s.request->'orchestration')='object' THEN 3
                WHEN jsonb_typeof(s.request->'deliberation')='object' THEN 2
                ELSE 1 END
              AND NOT EXISTS(SELECT 1 FROM finnor_os.p2_attempts a WHERE a.tenant_id=u.tenant_id
                AND a.principal_id=u.principal_id AND a.delivery_id=$6)`,
          [job!.tenantId,job!.payload.principalId,job!.payload.unitId,job!.payload.searchId,
            job!.payload.generation,job!.deliveryAttemptId,job!.protocolVersion]);
          return proof.rowCount === 1;
        }).catch(() => false);
      const x2Undispatched = capacityDeferred && job.type === "run_application_semantics_v1"
        && job.retrySafety === "reconcilable" && job.protocolVersion === 1
        && !!job.tenantId && typeof job.payload.principalId === "string"
        && await (await import("@finnor/db")).withTenantTransaction(job.tenantId!, { userId: job.payload.principalId as string, readOnly: true }, async (_db, c) => {
          const proof = await c.query(`SELECT s.id FROM finnor_os.application_semantics_sessions s
            JOIN finnor_os.job_delivery_attempts a ON a.tenant_id=s.tenant_id AND a.id=$6 AND a.job_id=$7
            WHERE s.tenant_id=$1 AND s.principal_id=$2 AND s.id=$3 AND s.generation=$4
              AND s.claim_token=$5 AND s.claim_fence=$8 AND s.deadline_at>clock_timestamp()
              AND a.claim_token=s.claim_token AND a.claim_fence=s.claim_fence AND a.finished_at IS NULL
              AND EXISTS(SELECT 1 FROM finnor_os.application_semantics_events e
                WHERE e.tenant_id=s.tenant_id AND e.principal_id=s.principal_id AND e.session_id=s.id
                  AND e.kind='PHYSICAL_PREPARATION_CAPACITY_DEFERRED'
                  AND e.body->'detail'->>'deliveryAttemptId'=a.id::text)
              AND NOT EXISTS(SELECT 1 FROM finnor_os.application_semantics_requests r
                WHERE r.tenant_id=s.tenant_id AND r.principal_id=s.principal_id AND r.session_id=s.id
                  AND r.created_at>=a.started_at)`,
          [job!.tenantId, job!.payload.principalId, job!.payload.sessionId, job!.payload.generation,
            job!.claimToken, job!.deliveryAttemptId, job!.id, job!.claimFence]);
          return proof.rowCount === 1;
        }).catch(() => false);
      const y4Undispatched = capacityDeferred && job.type === "run_confidential_economic_computation_v1"
        && job.retrySafety === "reconcilable" && job.protocolVersion === 1
        && !!job.tenantId && typeof job.payload.principalId === "string"
        && await (await import("@finnor/db")).withTenantTransaction(job.tenantId!, { userId: job.payload.principalId as string, readOnly: true }, async (_db, c) => {
          const proof = await c.query(`SELECT q.id FROM finnor_os.y4_computations q
            JOIN finnor_os.job_delivery_attempts a ON a.tenant_id=q.tenant_id AND a.id=$5 AND a.job_id=$6
            WHERE q.tenant_id=$1 AND q.principal_id=$2 AND q.id=$3 AND q.generation=$4
              AND q.deadline_at>clock_timestamp() AND a.claim_token=$7 AND a.claim_fence=$8
              AND a.outcome='running' AND a.finished_at IS NULL
              AND (($9='COMPILE' AND q.status='QUEUED') OR ($9='EXECUTE' AND q.status='READY')
                OR ($9='RECONCILE' AND q.status IN('RUNNING','RECONCILIATION_REQUIRED')))
              AND EXISTS(SELECT 1 FROM finnor_os.y4_events e WHERE e.tenant_id=q.tenant_id AND e.computation_id=q.id
                AND e.kind='PHYSICAL_CAPACITY_DEFERRED' AND e.body->>'deliveryAttemptId'=a.id::text
                AND e.body->>'jobId'=a.job_id::text AND e.body->>'claimFence'=a.claim_fence::text
                AND e.body->>'stage'=$9 AND e.body->>'generation'=q.generation::text
                AND e.body->>'computationStatus'=q.status
                AND e.body->>'cpuReservedSeconds'=q.cpu_reserved_seconds::text
                AND e.body->>'handlerDispatched'='false' AND e.body->>'inputDelivered'='false')
              AND NOT EXISTS(SELECT 1 FROM finnor_os.y4_events e WHERE e.tenant_id=q.tenant_id AND e.computation_id=q.id
                AND e.body->>'deliveryAttemptId'=a.id::text
                AND e.kind IN('COMPILER_STARTED','NATIVE_STARTED','RECONCILIATION_STARTED'))`,
          [job!.tenantId,job!.payload.principalId,job!.payload.computationId,job!.payload.generation,
            job!.deliveryAttemptId,job!.id,job!.claimToken,job!.claimFence,job!.payload.stage]);
          return proof.rowCount === 1;
        }).catch(() => false);
      if (capacityDeferred && (safelyReplayable || p2Unsubmitted || x2Undispatched || y4Undispatched)) {
        // No provider request was made: capacity contention is not a business
        // failure or an exhausted retry.  Keep an audit row for the physical
        // delivery but restore the logical attempt and defer durably.
        const jitterMs = Number.parseInt(job.id.replaceAll("-", "").slice(-3), 16) % 3_000;
        const deferMs = Math.min(60_000, err.retryAfterMs + jitterMs);
        const deferred = await getPool().query(`
          WITH deferred AS (
            UPDATE jobs SET status='queued',attempts=greatest(0,attempts-1),
              run_at=now()+($5::int || ' milliseconds')::interval,
              capacity_defer_count=capacity_defer_count+1,capacity_deferred_at=clock_timestamp(),
              capacity_defer_reason=$6,started_at=NULL,lease_owner=NULL,lease_expires_at=NULL,
              lease_heartbeat_at=NULL,claim_token=NULL
             WHERE id=$1 AND status='running' AND lease_owner=$2 AND claim_token=$3 AND claim_fence=$4 AND lease_expires_at>clock_timestamp()
             RETURNING id
          )
          UPDATE job_delivery_attempts SET outcome='capacity_deferred',finished_at=clock_timestamp(),
            failure_kind='capacity_deferred',failure_detail=$6
           WHERE id=$7 AND claim_token=$3 AND EXISTS(SELECT 1 FROM deferred)`,
        [job.id, this.instanceId, job.claimToken, job.claimFence, deferMs, err.resourceKey, job.deliveryAttemptId]);
        if (deferred.rowCount === 1) log.warn({ resourceKey: err.resourceKey, deferMs, ms }, `job ${job.type} deferred for shared capacity`);
        if (recoveryReservation) await finishRecoveryDispatch(recoveryReservation,
          deferred.rowCount === 1 ? "retryable" : "unknown");
        return true;
      }
      sentry?.addBreadcrumb({ category: "job", message: job.type, data: { ok: false, ms, correlationId } });
      sentry?.captureException(err);
      log.error({ ok: false, ms, err: err instanceof Error ? err.message : String(err) }, `job ${job.type} failed`);
      const attempts = Number(job.attempts);
      const max = Number(job.maxAttempts ?? 3);
      const dead = attempts >= max;
      const automaticallyRetryable = safelyReplayable;
      const nextStatus = automaticallyRetryable ? (dead ? "dead_letter" : "queued") : "quarantined";
      const deliveryOutcome = automaticallyRetryable
        ? dead ? "dead_lettered" : "known_failed"
        : "reconciliation_required";
      const errDetail = err instanceof Error ? (err.stack ?? err.message) : String(err);
      const retryDelayMs = err instanceof RetryableJobError
        ? err.retryAfterMs
        : 30_000 * 2 ** attempts;
      const failed = await getPool().query(
        `WITH finished AS (
           UPDATE jobs SET status=$5,last_error=$6,run_at=now()+($7 || ' milliseconds')::interval,
                           started_at=NULL,lease_owner=NULL,lease_expires_at=NULL,lease_heartbeat_at=NULL,claim_token=NULL
            WHERE id=$1 AND status='running' AND lease_owner=$2 AND claim_token=$3 AND claim_fence=$4 AND lease_expires_at>clock_timestamp()
            RETURNING id
         )
         UPDATE job_delivery_attempts
            SET outcome=$8,finished_at=clock_timestamp(),heartbeat_at=clock_timestamp(),
                failure_kind=$9,failure_detail=$10
          WHERE id=$11 AND claim_token=$3 AND EXISTS (SELECT 1 FROM finished)`,
        [job.id, this.instanceId, job.claimToken, job.claimFence, nextStatus, errDetail,
          String(retryDelayMs), deliveryOutcome,
          err instanceof StandingPublicationRefusal ? `standing_publication_${err.disposition}` :
            err instanceof RetryableJobError ? "retryable" : "handler_error",
          err instanceof Error ? err.message : String(err), job.deliveryAttemptId],
      );
      if (recoveryReservation) await finishRecoveryDispatch(recoveryReservation,
        failed.rowCount === 1 && automaticallyRetryable && !dead ? "retryable" : "unknown");
    } finally {
      await heartbeat.stop();
    }
    return true;
  }

  private wake(): void {
    this.readyVersion++;
    for (const wake of this.idle) wake();
  }

  async runLoop(pollMs = 2000, signal?: AbortSignal, concurrency = workerConcurrency()): Promise<void> {
    // Each slot claims through FOR UPDATE SKIP LOCKED. The cap prevents one process
    // from turning an outage into an unbounded set of in-flight provider calls.
    const wantsHints = ["run_objective_iteration", "run_workforce_assignment", "advance_closing_programme_v1",
      "run_workflow_step_v2", "run_workflow_step_v3", "observe_external_effect"]
      .some(type => this.handlers.has(type));
    const unlisten = wantsHints ? listenForReadyObjectiveJobs(() => this.wake()) : undefined;
    try {
      // A committed NOTIFY can disappear even on a healthy session. Limit
      // the fallback delay on interactive wake consumers. Keep faster polls,
      // the other classes and the same number of claim slots unchanged.
      const fallbackMs = wantsHints && this.workloadClass === "INTERACTIVE" ? Math.min(500, pollMs) : pollMs;
      await Promise.all(Array.from({ length: concurrency }, () => this.runSlot(fallbackMs, signal)));
    } finally {
      await unlisten?.();
    }
  }

  private async runSlot(pollMs: number, signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      const version = this.readyVersion;
      let worked = false;
      try {
        worked = await this.tick(signal);
      } catch (err) {
        console.error("[worker] tick failed:", err);
      }
      if (!worked && !signal?.aborted && version === this.readyVersion) {
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            this.idle.delete(finish);
            resolve();
          };
          const timer = setTimeout(finish, pollMs);
          this.idle.add(finish);
          signal?.addEventListener("abort", finish, { once: true });
        });
      }
    }
  }
}
