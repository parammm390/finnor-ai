import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { employeeVisibleWork, withTenant, works, operationalWorkIds, readOperationalDeltas, decodeOperationalCursor, OperationalCursorError,
  canReadEmployeeInstruction, canReadEmployeeInstructionTx, canReadEmployeeWork, domainActions, type Db } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { ELIGIBILITY_ACTION } from "../../../packages/orchestration/src/eligibility-effect";
import { SOURCING_ACTION } from "../../../packages/orchestration/src/sourcing-effect";
import { AuthError } from "./auth";

/** The employee whose Work relationships decide what this request may see. */
export function requestEmployee(ctx: TenantContext): string {
  return ctx.employeeId ?? ctx.userId;
}

export function isSignedWorkOwner(ctx: TenantContext): boolean {
  return !!ctx.deliverySession && ctx.role === "owner" && requestEmployee(ctx) === ctx.userId;
}

export const workScopedApprovalActions = [ELIGIBILITY_ACTION, SOURCING_ACTION, "execute_closing_operation", "financing_draw"] as const;

export async function canReadWorkScopedAction(
  ctx: TenantContext, action: Pick<typeof domainActions.$inferSelect, "actionType" | "workId">,
): Promise<boolean> {
  if (!workScopedApprovalActions.some(type => type === action.actionType)) {
    if (!ctx.deliverySession) return true;
    // The idempotent branch of confirm also discloses action state. Verify the
    // exact provider session before any branch of a non-Work decision.
    return withTenant(ctx.tenantId, async db => (await db.execute(sql`
      SELECT 1 FROM finnor_os.users u LEFT JOIN finnor_os.authority_states s ON s.tenant_id=u.tenant_id
      WHERE u.tenant_id=${ctx.tenantId} AND u.id=${requestEmployee(ctx)}
        AND u.role=${ctx.role} AND u.status='active' AND ${currentDelivery(ctx)}
        AND (${ctx.authorityRevision ?? null}::integer IS NULL
          OR coalesce(s.revision,1)=${ctx.authorityRevision ?? null}::integer)
    `)).rows.length === 1, requestEmployee(ctx));
  }
  if (!action.workId) return false;
  if (!ctx.deliverySession) return canReadEmployeeWork(ctx.tenantId, action.workId, requestEmployee(ctx));
  return Boolean(await currentWork(ctx, action.workId, "approval"));
}

/** Answers a foreign Work exactly like a missing one, before the route reads it. */
export async function requireVisibleWork(ctx: TenantContext, workId: string, db?: Db): Promise<void> {
  if (ctx.deliverySession) {
    await readWorkAccessVersion(ctx, workId, "work", db);
  } else if (!(await canReadEmployeeWork(ctx.tenantId, workId, requestEmployee(ctx), db))) {
    throw new AuthError("Work not found", 404);
  }
}

/** Answers a foreign instruction exactly like a missing one, before the route reads it. */
export async function requireVisibleInstruction(ctx: TenantContext, instructionId: string, db?: Db): Promise<void> {
  const employeeId = requestEmployee(ctx);
  const visible = db
    ? await canReadEmployeeInstructionTx(db, ctx.tenantId, instructionId, employeeId)
    : await canReadEmployeeInstruction(ctx.tenantId, instructionId, employeeId);
  if (!visible) throw new AuthError("Instruction not found", 404);
}

export type WorkReadPurpose = "work" | "desk" | "approval" | "valuation-brief" | "observation" | "financial-evidence" | "thread" | "execution" | "replay" | "objective" | "commercial-review" | "supplier-economic-history" | "mandate-finance" | "investigation";
/** Server-only identity of one outstanding wait. Null means the owner has
 * no scheduled check or named assignee. Never infer a replacement. */
export interface StandingWorkObligation {
  readonly waitId: string;
  readonly stepId: string;
  readonly dueAt: string | null;
  readonly nextCheckAt: string | null;
  readonly deadlineJobId: string | null;
  readonly recoveryOwnerId: string | null;
}
export interface WorkAccessVersion {
  readonly workId: string;
  readonly purpose: WorkReadPurpose;
  /** Server-side lookup hint only. Never a grant to read financial evidence. */
  readonly hasFinanceMandate?: true;
  readonly version: string;
  readonly validBefore: string | null;
  readonly obligations: readonly StandingWorkObligation[];
  readonly wakeCause: "event" | "deadline" | null;
  readonly executionAuthorityGranted: false;
}

// A first-use API session need not have opened a stream. An end-delivery
// tombstone is binding even if this particular JWT has never opened a stream.
export function currentDelivery(ctx: TenantContext) {
  const witness = ctx.deliverySession;
  if (!witness) return sql`true`;
  const id = requestEmployee(ctx);
  return sql`${id}::uuid=${ctx.userId}::uuid AND nullif(current_setting('app.user_id',true),'')::uuid=${id}::uuid
    AND ${witness.expiresAt}::timestamptz>statement_timestamp()
    AND NOT EXISTS (SELECT FROM finnor_os.auth_delivery_sessions d
      WHERE d.tenant_id=${ctx.tenantId} AND d.principal_id=${id} AND d.session_id=${witness.sessionId}
        AND (d.subject IS DISTINCT FROM ${witness.subject} OR d.revoked_at IS NOT NULL
          OR d.expires_at<=statement_timestamp()))`;
}

function assertCurrentRevision(ctx: TenantContext, revision: number) {
  if (ctx.authorityRevision !== undefined && Number(revision) !== ctx.authorityRevision)
    throw new AuthError("Work changed. Refresh before continuing.", 409, { "cache-control": "private, no-store" });
}

async function currentWork(ctx: TenantContext, workId: string, purpose: WorkReadPurpose, db?: Db): Promise<WorkAccessVersion | null> {
  const id = requestEmployee(ctx);
  if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(workId).success) return null;
  const read = async (client: Db) => {
    const finance = isSignedWorkOwner(ctx) &&
      (purpose === "desk" || purpose === "work") ? sql`
        EXISTS(SELECT 1 FROM finnor_os.s7_economic_records r
          WHERE r.tenant_id=${works.tenantId} AND r.principal_id=${id} AND r.kind='PREREGISTRATION'
            AND ${works.currentOwnerId}=${id} AND ${works.createdBy}=${id}
            AND r.body #>> '{payload,mandate,episodeId}'=finnor_os.current_work_input_id(${works.tenantId},${works.id})::text
            AND r.body #>> '{payload,mandate,schema}'='finnor.field-test-mandate.v1') AS mandate,` : sql``;
    const row = (await client.execute<{
      mandate?: boolean; work_version: string; input: string | null; last_event: string | null; role: string; revision: number;
      obligations: StandingWorkObligation[]; boundary: string | null; wake_id: string | null; cause: "event" | "deadline" | null;
    }>(sql`
      SELECT ${finance} ${works}.xmin::text AS work_version,u.role,coalesce(a.revision,1) AS revision,
        finnor_os.current_work_input_id(${works.tenantId},${works.id}) AS input,
        (SELECT e.id FROM finnor_os.work_events e WHERE e.tenant_id=u.tenant_id AND e.work_id=${works.id}
          ORDER BY e.seq DESC LIMIT 1) AS last_event,
        to_char(least(${ctx.deliverySession?.expiresAt ?? null}::timestamptz,
          (SELECT min(w.deadline_at) FROM finnor_os.work_event_waits w
           WHERE w.tenant_id=u.tenant_id AND w.work_id=${works.id} AND w.status='waiting'
             AND w.deadline_at>statement_timestamp()),
          (SELECT min(t) FROM finnor_os.employee_role_assignments r
           CROSS JOIN LATERAL (VALUES (r.effective_from),(r.expires_at)) edge(t)
           WHERE r.tenant_id=u.tenant_id AND r.employee_id=u.id AND r.active AND t>statement_timestamp()),
          (SELECT min(p.effective_from) FROM finnor_os.domain_policies p WHERE p.tenant_id=u.tenant_id
             AND p.active AND p.effective_from>statement_timestamp()))
          AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS boundary,
        (SELECT string_agg(concat_ws('/',p.id,p.xmin,p.version,p.effective_from<=statement_timestamp()),',' ORDER BY p.id)
          FROM finnor_os.domain_policies p WHERE p.tenant_id=u.tenant_id AND p.active) AS policy_version,
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          'waitId',w.id,'stepId',w.objective_step_id,
          'dueAt',to_char(w.deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'nextCheckAt',to_char(j.run_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'deadlineJobId',j.id,'recoveryOwnerId',${works.currentOwnerId}) ORDER BY w.deadline_at,w.id)
          FROM finnor_os.work_event_waits w LEFT JOIN finnor_os.jobs j ON j.tenant_id=w.tenant_id
            AND j.idempotency_key='work-event-wait:'||w.id::text||':deadline'
            AND j.type='process_work_event_wait_deadline' AND j.payload->>'waitId'=w.id::text
            AND j.status IN ('queued','running')
          WHERE w.tenant_id=u.tenant_id AND w.work_id=${works.id} AND w.status='waiting'),'[]'::jsonb) AS obligations,
        wake.id AS wake_id,wake.cause
      FROM ${works}
      JOIN finnor_os.users u ON u.tenant_id=${works.tenantId} AND u.id=${id} AND u.status='active' AND u.role=${ctx.role}
      LEFT JOIN finnor_os.authority_states a ON a.tenant_id=u.tenant_id
      LEFT JOIN LATERAL (SELECT c.id,c.cause FROM finnor_os.work_event_waits w
        JOIN finnor_os.work_wake_claims c ON c.tenant_id=w.tenant_id AND c.wait_id=w.id AND c.work_id=w.work_id
        WHERE w.tenant_id=u.tenant_id AND w.work_id=${works.id}
        ORDER BY c.claimed_at DESC,c.id DESC LIMIT 1) wake ON true
      WHERE ${works.tenantId}=${ctx.tenantId} AND ${works.id}=${workId}
        AND ${employeeVisibleWork(id)} AND ${currentDelivery(ctx)}
    `)).rows[0];
    if (!row || (row.boundary && Date.parse(row.boundary) <= Date.now())) return null;
    assertCurrentRevision(ctx, row.revision);
    const version = createHash("sha256").update(JSON.stringify([
      ctx.tenantId, id, ctx.deliverySession?.sessionId, ctx.deliverySession?.subject, purpose, workId, row,
    ])).digest("hex");
    return { workId, purpose, version, ...(row.mandate ? {hasFinanceMandate:true as const} : {}), validBefore: row.boundary, obligations: row.obligations, wakeCause: row.cause, executionAuthorityGranted: false as const };
  };
  return db ? read(db) : withTenant(ctx.tenantId, read, id);
}

/** A private comparison value for a single read purpose. Source pins and
 * individual action, observation and export permissions remain mandatory. */
export async function readWorkAccessVersion(ctx: TenantContext, workId: string, purpose: WorkReadPurpose, db?: Db): Promise<WorkAccessVersion> {
  const value = await currentWork(ctx, workId, purpose, db);
  if (!value) throw new AuthError("Work not found", 404, { "cache-control": "private, no-store" });
  return value;
}

/** Always use a new committed cut after asynchronous rendering. */
export async function assertCurrentWorkAccess(ctx: TenantContext, prior: WorkAccessVersion, purpose: WorkReadPurpose): Promise<void> {
  const current = await readWorkAccessVersion(ctx, prior.workId, purpose);
  if (prior.purpose !== purpose || current.version !== prior.version ||
      (prior.validBefore && Date.parse(prior.validBefore) <= Date.now())) {
    throw new AuthError("Work changed. Refresh before continuing.", 409, { "cache-control": "private, no-store" });
  }
}

/** Final, bounded page check. A signed-out employee must not receive even an
 * empty successful response. A transferred Work invalidates the assembled page
 * (including its cursor), never the unaffected employee's next request. */
export async function assertCurrentWorkPage(ctx: TenantContext, ids: readonly string[] = [], assignmentsOnly = false) {
  const id = requestEmployee(ctx);
  const unique = [...new Set(ids)];
  const headers = { "cache-control": "private, no-store" };
  if (unique.length > 100 || !z.uuid().safeParse(id).success) throw new AuthError("Invalid employee page", 403, headers);
  const visible = await visibleResponseWorkIds(ctx, unique, assignmentsOnly);
  if (visible.size !== unique.length)
    throw new AuthError("Work changed. Refresh before continuing.", 409, headers);
}

/** Distinguish a dead delivery session from a missing resource without revealing
 * whether a Work exists. Re-read session state only on the denied path. */
export async function readWorkResponseVersion(ctx: TenantContext, workId: string, purpose: WorkReadPurpose) {
  try {
    return await readWorkAccessVersion(ctx, workId, purpose);
  } catch (error) {
    if (ctx.deliverySession && error instanceof AuthError && error.status === 404) await assertCurrentWorkPage(ctx);
    throw error;
  }
}

export async function assertCurrentWorkResponse(ctx: TenantContext, prior: WorkAccessVersion, purpose: WorkReadPurpose) {
  try {
    await assertCurrentWorkAccess(ctx, prior, purpose);
  } catch (error) {
    if (ctx.deliverySession && error instanceof AuthError && error.status === 404) await assertCurrentWorkPage(ctx);
    throw error;
  }
}

/** HTTP recovery uses the same Work predicate as the gateway. Retain the scan
 * cursor on a fully filtered page so that a private prefix cannot starve a peer. */
export async function readEmployeeOperationalDeltas(ctx: TenantContext, cursor?: string | null, limit?: number) {
  const id = requestEmployee(ctx);
  if (!z.uuid().safeParse(id).success) throw new AuthError("Realtime access is unavailable", 403);
  const page = await readOperationalDeltas(ctx.tenantId, cursor, limit);
  const decoded = decodeOperationalCursor(page.cursor);
  const ids = [...new Set(page.deltas.flatMap(operationalWorkIds))];
  const proof = await withTenant(ctx.tenantId, async db => (await db.execute<{
    scope: string; seq: string; visible: string[]; retained: boolean; revision: number;
  }>(sql`
    SELECT c.scope,c.last_seq::text AS seq,coalesce(a.revision,1) AS revision,
      ARRAY(SELECT ${works.id} FROM ${works} WHERE ${works.tenantId}=c.tenant_id
        AND ${works.id}=ANY(${sql.param(ids)}::uuid[]) AND ${employeeVisibleWork(id)}) AS visible,
      (SELECT count(*) FROM finnor_os.operational_deltas d WHERE d.tenant_id=c.tenant_id
        AND d.seq=ANY(${sql.param(page.deltas.map(d => decodeOperationalCursor(d.cursor).seq.toString()))}::bigint[]))
        =${page.deltas.length} AS retained
    FROM finnor_os.tenant_operational_delta_cursors c JOIN finnor_os.users u ON u.tenant_id=c.tenant_id
    LEFT JOIN finnor_os.authority_states a ON a.tenant_id=u.tenant_id
    WHERE c.tenant_id=${ctx.tenantId} AND u.id=${id} AND u.status='active' AND u.role=${ctx.role}
      AND ${currentDelivery(ctx)}
  `)).rows[0], id);
  if (!proof) throw new AuthError("Realtime access is unavailable", 403);
  assertCurrentRevision(ctx, proof.revision);
  if (proof.scope !== decoded.scope) throw new OperationalCursorError("scope_mismatch");
  if (!proof.retained || BigInt(proof.seq) < decoded.seq) {
    return { ...page, cursor: proof.scope + ":" + proof.seq, status: "resync_required" as const, deltas: [], hasMore: false };
  }
  const visible = new Set(proof.visible);
  return { ...page, deltas: page.deltas.filter(delta => {
    const workIds = operationalWorkIds(delta);
    return (ctx.role !== "participant" || workIds.length > 0) && workIds.every(workId => visible.has(workId));
  }) };
}

/** Final, fresh principal check for list responses. The partial page may
 * include a relationship that was withdrawn during assembly. Keep other
 * cards and the original pagination position. A Desk listing requires an
 * assignment, whereas opening the individual Work also permits its creator. */
export async function visibleResponseWorkIds(
  ctx: TenantContext, workIds: readonly string[], assignmentOnly = false,
): Promise<ReadonlySet<string>> {
  const actor = requestEmployee(ctx);
  const unavailable = () => new AuthError("Employee access is unavailable", 403, { "cache-control": "private, no-store", "x-finnor-identity-state": "denied" });
  if (!z.uuid().safeParse(actor).success) throw unavailable();
  const ids = [...new Set(workIds.filter(id => z.uuid().safeParse(id).success))];
  const row = await withTenant(ctx.tenantId, async db => (await db.execute<{ visible: string[]; revision: number }>(sql`
    SELECT ARRAY(
      SELECT ${works.id} FROM ${works}
      WHERE ${works.tenantId}=u.tenant_id AND ${works.id}=ANY(${sql.param(ids)}::uuid[])
        AND ${employeeVisibleWork(actor)}
        ${assignmentOnly ? sql`AND (${works.currentOwnerId}=u.id OR ${works.assignedTo}=u.id)` : sql``}
    ) AS visible, coalesce(a.revision, 1) AS revision FROM finnor_os.users u
    LEFT JOIN finnor_os.authority_states a ON a.tenant_id=u.tenant_id
    WHERE u.tenant_id=${ctx.tenantId} AND u.id=${actor} AND u.status='active'
      AND u.role=${ctx.role} AND ${currentDelivery(ctx)}
  `)).rows[0], actor);
  if (!row || (ctx.deliverySession && Date.parse(ctx.deliverySession.expiresAt) <= Date.now())) throw unavailable();
  assertCurrentRevision(ctx, row.revision);
  return new Set(row.visible);
}
