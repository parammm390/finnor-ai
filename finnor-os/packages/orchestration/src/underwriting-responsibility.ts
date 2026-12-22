import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  currentWorkInputMatch, lockTenantMaterialCutTx, outcomePackRuns, tenantOutcomePackSettings,
  underwritingAcceptanceReceipts, underwritingObligations,
  underwritingResponsibilities, underwritingResponsibilityRevisions, users, withTenant, workInputs, works,
  type Db,
} from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";

export const UnderwritingResponsibilityCommand = z.discriminatedUnion("command", [
  z.object({ command: z.literal("create"), requestId: z.string().uuid().optional(), baselineRunId: z.string().uuid(), deadlineSeconds: z.number().int().min(60).max(604800) }).strict(),
  z.object({ command: z.literal("revise"), responsibilityId: z.string().uuid(), expectedRevision: z.number().int().positive(), expectedState: z.enum(["active", "paused"]).optional(), baselineRunId: z.string().uuid(), deadlineSeconds: z.number().int().min(60).max(604800) }).strict(),
  z.object({ command: z.enum(["pause", "resume", "revoke"]), responsibilityId: z.string().uuid(), expectedRevision: z.number().int().positive() }).strict(),
  z.object({ command: z.literal("trigger"), expectedRevision: z.number().int().positive().optional(), responsibilityId: z.string().uuid(), sourceRunId: z.string().uuid() }).strict(),
]);
export type UnderwritingResponsibilityCommand = z.infer<typeof UnderwritingResponsibilityCommand>;

export class UnderwritingResponsibilityError extends Error {
  constructor(message: string, readonly status: 403 | 404 | 409) { super(message); }
}

async function activeOwner(db: Db, tenantId: string, ownerId: string): Promise<boolean> {
  const [owner] = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId),
    eq(users.id, ownerId), eq(users.status, "active"), eq(users.role, "owner"))).for("share").limit(1);
  return Boolean(owner);
}

async function ownedSourceCut(db: Db, tenantId: string, runId: string) {
  const { rows } = await db.execute<{
    model_id: string; investment_case_id: string; model_version_id: string; input_hash: string; computed_ms: number; world_ms: number;
  }>(sql`SELECT v.model_id, r.investment_case_id, r.model_version_id, r.input_hash,
      (extract(epoch FROM r.computed_at)*1000)::double precision AS computed_ms,
      (extract(epoch FROM r.world_at)*1000)::double precision AS world_ms
    FROM finnor_os.underwriting_runs r JOIN finnor_os.underwriting_model_versions v
      ON v.tenant_id=r.tenant_id AND v.id=r.model_version_id
    WHERE r.tenant_id=${tenantId} AND r.id=${runId} AND r.scenario_id IS NULL
      AND NOT (r.result ? 'scenarioSemanticHash')
      AND r.status='SUCCEEDED' AND r.validity='VALID'
      AND finnor_os.active_tenant_vertical(r.tenant_id)='private_equity'`);
  if (!rows[0]) throw new UnderwritingResponsibilityError("Eligible canonical underwriting run not found", 404);
  return rows[0];
}

export async function readUnderwritingResponsibilities(ctx: TenantContext, caseId: string, modelId: string) {
  const tenant = ctx.tenantId, owner = ctx.employeeId ?? ctx.userId;
  if (ctx.role !== "owner" || !z.string().uuid().safeParse(owner).success) {
    throw new UnderwritingResponsibilityError("Owner access required", 403);
  }
  return withTenant(tenant, async db => {
    if (!await activeOwner(db, tenant, owner)) throw new UnderwritingResponsibilityError("Owner is not active", 403);
    const { rows } = await db.execute(sql`
      SELECT h.id, h.revision, h.state, r.baseline_run_id AS "baselineRunId", r.deadline_seconds AS "deadlineSeconds",
        latest.source_run_id AS "sourceRunId", latest.deadline_at AS "deadlineAt", latest.accepted_at AS "acceptedAt",
        latest.work_id AS "workId"
      FROM ${underwritingResponsibilities} h
      JOIN ${underwritingResponsibilityRevisions} r ON (r.tenant_id,r.responsibility_id,r.revision)=(h.tenant_id,h.id,h.revision)
      LEFT JOIN LATERAL (
        SELECT o.source_run_id, o.deadline_at, a.accepted_at, p.work_id
        FROM ${underwritingObligations} o
        LEFT JOIN ${outcomePackRuns} p ON p.tenant_id=o.tenant_id AND p.underwriting_obligation_id=o.id
        LEFT JOIN ${underwritingAcceptanceReceipts} a ON a.tenant_id=o.tenant_id AND a.obligation_id=o.id
        WHERE (o.tenant_id,o.responsibility_id,o.responsibility_revision)=(h.tenant_id,h.id,h.revision)
        ORDER BY o.deadline_at DESC, o.id DESC LIMIT 1
      ) latest ON true
      WHERE h.tenant_id=${tenant} AND r.owner_id=${owner} AND r.investment_case_id=${caseId} AND r.model_id=${modelId}
      ORDER BY (h.state='revoked'), r.created_at DESC, h.id LIMIT 101`);
    return { caseId, modelId, responsibilities: rows.slice(0, 100), truncated: rows.length > 100 };
  }, owner);
}

export function updateUnderwritingResponsibility(
  ctx: TenantContext,
  command: UnderwritingResponsibilityCommand,
  ensureDeliveryTx: (db: Db, tenantId: string, loopId: string, correlationId?: string) => Promise<boolean>,
) {
  const tenantId = ctx.tenantId;
  const ownerId = ctx.employeeId ?? ctx.userId;
  if (ctx.role !== "owner" || !z.string().uuid().safeParse(ownerId).success) {
    throw new UnderwritingResponsibilityError("Only an active workspace owner can manage this prototype", 403);
  }
  return withTenant(tenantId, async (db) => {
    await lockTenantMaterialCutTx(db, tenantId);
    if (!await activeOwner(db, tenantId, ownerId)) throw new UnderwritingResponsibilityError("Owner is not active", 403);
    const head = underwritingResponsibilities;
    const revisions = underwritingResponsibilityRevisions;
    const obligations = underwritingObligations;
    const id = command.command === "create" ? command.requestId : command.responsibilityId;
    const predicate = id ? and(eq(head.tenantId, tenantId), eq(head.id, id)) : undefined;
    const [current] = predicate ? await db.select().from(head).where(predicate) : [];
    const [previous] = current ? await db.select().from(revisions).where(and(eq(revisions.tenantId, tenantId),
      eq(revisions.responsibilityId, current.id), eq(revisions.revision, current.revision), eq(revisions.ownerId, ownerId))) : [];
    if (command.command !== "create" && (!current || !previous)) throw new UnderwritingResponsibilityError("Responsibility not found", 404);
    if (command.command === "create" && current) {
      if (!previous || current.revision !== 1 || previous.baselineRunId !== command.baselineRunId ||
          previous.deadlineSeconds !== command.deadlineSeconds) {
        throw new UnderwritingResponsibilityError("Enrollment request is no longer reusable", 409);
      }
      return { kind: "control" as const, responsibility: current, definition: previous };
    }
    if ("expectedState" in command && command.expectedState && current?.state !== command.expectedState) {
      throw new UnderwritingResponsibilityError("Responsibility state changed", 409);
    }
    if ("expectedRevision" in command && command.expectedRevision !== undefined && command.expectedRevision !== current?.revision) {
      throw new UnderwritingResponsibilityError("Responsibility revision changed", 409);
    }
    if (command.command === "trigger") {
      const source = await ownedSourceCut(db, tenantId, command.sourceRunId);
      if (source.model_id !== previous!.modelId || source.investment_case_id !== previous!.investmentCaseId) {
        throw new UnderwritingResponsibilityError("Source cut is outside the enrolled model", 404);
      }
      const sameCut = and(eq(obligations.tenantId, tenantId), eq(obligations.responsibilityId, current!.id),
        eq(obligations.sourceModelVersionId, source.model_version_id), eq(obligations.sourceInputHash, source.input_hash));
      const [existing] = await db.select().from(obligations).where(sameCut);
      if (existing) return { kind: "trigger" as const, obligation: existing, duplicate: true };
      if (current!.state === "revoked") throw new UnderwritingResponsibilityError("Responsibility is revoked", 409);
      const baseline = await ownedSourceCut(db, tenantId, previous!.baselineRunId);
      if (source.world_ms < baseline.world_ms || source.computed_ms <= baseline.computed_ms
        || source.model_version_id === baseline.model_version_id && source.input_hash === baseline.input_hash) {
        throw new UnderwritingResponsibilityError("No new canonical input cut after the baseline", 409);
      }
      const [created] = await db.insert(obligations).values({ tenantId, responsibilityId: current!.id,
        responsibilityRevision: previous!.revision, sourceRunId: command.sourceRunId,
        sourceModelVersionId: source.model_version_id, sourceInputHash: source.input_hash,
        deadlineAt: new Date(source.computed_ms + previous!.deadlineSeconds * 1000),
      }).returning();
      return { kind: "trigger" as const, obligation: created!, duplicate: false };
    }
    if (current?.state === "revoked") throw new UnderwritingResponsibilityError("Responsibility is revoked", 409);
    if (command.command === "create" || command.command === "revise") {
      const baseline = await ownedSourceCut(db, tenantId, command.baselineRunId);
      if (previous && (previous.modelId !== baseline.model_id || previous.investmentCaseId !== baseline.investment_case_id)) {
        throw new UnderwritingResponsibilityError("A revision cannot change the enrolled model", 409);
      }
      const [updated] = current
        ? await db.update(head).set({ revision: current.revision + 1 }).where(predicate).returning()
        : await db.insert(head).values({ tenantId, id, revision: 1, state: "active" }).returning();
      const [definition] = await db.insert(revisions).values({
        tenantId, responsibilityId: updated!.id, revision: updated!.revision, ownerId,
        investmentCaseId: baseline.investment_case_id, modelId: baseline.model_id, baselineRunId: command.baselineRunId,
        deadlineSeconds: command.deadlineSeconds, triggerKind: "canonical_underwriting_input_cut", verifier: "underwriting_replay_v1",
        grantMode: "owner_scoped_read_only", pausePolicy: "hold_until_original_deadline",
      }).returning();
      return { kind: "control" as const, responsibility: updated!, definition: definition! };
    }
    const state = command.command === "pause" ? "paused" : command.command === "resume" ? "active" : "revoked";
    const [updated] = await db.update(head).set({ state }).where(predicate).returning();
    if (command.command === "resume") {
      const { rows } = await db.execute<{ objective_loop_id: string }>(sql`
        SELECT p.objective_loop_id FROM ${outcomePackRuns} p JOIN ${obligations} o
          ON o.tenant_id=p.tenant_id AND o.id=p.underwriting_obligation_id
        WHERE o.tenant_id=${tenantId} AND o.responsibility_id=${current!.id}
          AND o.responsibility_revision=${previous!.revision} AND o.deadline_at>clock_timestamp()
        ORDER BY p.objective_loop_id`);
      for (const row of rows) await ensureDeliveryTx(db, tenantId, row.objective_loop_id, ctx.correlationId);
    }
    return { kind: "control" as const, responsibility: updated!, definition: previous! };
  }, ownerId);
}

export function underwritingDispatchStatus(input: {
  state: "active" | "paused" | "revoked"; revision: number; boundRevision: number;
  deadlineAt: Date; ownerCurrent: boolean; now: Date;
}): "eligible" | "superseded" | "revoked" | "paused" | "expired" | "owner_changed" {
  if (input.state === "revoked") return "revoked";
  if (input.revision !== input.boundRevision) return "superseded";
  if (!input.ownerCurrent) return "owner_changed";
  if (input.deadlineAt <= input.now) return "expired";
  return input.state === "paused" ? "paused" : "eligible";
}

export async function underwritingObligationTx(db: Db, tenantId: string, obligationId: string, workId?: string) {
  const o = underwritingObligations;
  const h = underwritingResponsibilities;
  const r = underwritingResponsibilityRevisions;
  const [binding] = await db.select({ obligation: o, head: h, definition: r }).from(o)
    .innerJoin(h, and(eq(h.tenantId, o.tenantId), eq(h.id, o.responsibilityId)))
    .innerJoin(r, and(eq(r.tenantId, o.tenantId), eq(r.responsibilityId, o.responsibilityId), eq(r.revision, o.responsibilityRevision)))
    .where(and(eq(o.tenantId, tenantId), eq(o.id, obligationId)));
  if (!binding) throw new Error("Underwriting obligation binding is missing");
  const [work] = workId ? await db.select({ creator: works.createdBy, owner: works.currentOwnerId }).from(works)
    .where(and(eq(works.tenantId, tenantId), eq(works.id, workId))).limit(1) : [];
  const ownerCurrent = (!workId || Boolean(work && (work.owner ?? work.creator) === binding.definition.ownerId))
    && await activeOwner(db, tenantId, binding.definition.ownerId);
  const clock = await db.execute<{ now_ms: number }>(sql`SELECT (extract(epoch FROM clock_timestamp())*1000)::double precision AS now_ms`);
  return { ...binding, status: underwritingDispatchStatus({
    state: binding.head.state, revision: binding.head.revision, boundRevision: binding.obligation.responsibilityRevision,
    deadlineAt: binding.obligation.deadlineAt, ownerCurrent, now: new Date(clock.rows[0]!.now_ms),
  }) };
}

export async function underwritingAttemptTx(db: Db, tenantId: string, loopId: string, workId: string) {
  const [pack] = await db.select({ id: outcomePackRuns.id, obligationId: outcomePackRuns.underwritingObligationId,
    input: outcomePackRuns.input, packId: outcomePackRuns.packId }).from(outcomePackRuns).where(and(eq(outcomePackRuns.tenantId, tenantId),
    eq(outcomePackRuns.workId, workId), eq(outcomePackRuns.objectiveLoopId, loopId)));
  if (!pack?.obligationId) return null;
  const binding = await underwritingObligationTx(db, tenantId, pack.obligationId, workId);
  const [latest] = await db.select({ id: workInputs.id }).from(workInputs).where(currentWorkInputMatch(tenantId, workId));
  const [setting] = await db.select({ enabled: tenantOutcomePackSettings.enabled }).from(tenantOutcomePackSettings)
    .where(and(eq(tenantOutcomePackSettings.tenantId, tenantId), eq(tenantOutcomePackSettings.packId, pack.packId)));
  const input = pack.input as { workInputId?: string };
  const status = setting?.enabled === false ? "revoked" : !latest || latest.id !== input.workInputId ? "superseded" : binding.status;
  const a = underwritingAcceptanceReceipts;
  const [receipt] = await db.select().from(a).where(and(eq(a.tenantId, tenantId), eq(a.obligationId, pack.obligationId)));
  return { ...binding, status, pack, receipt } as const;
}
