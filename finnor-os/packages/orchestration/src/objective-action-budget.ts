import { and, eq, gt, isNotNull, notInArray, sql } from "drizzle-orm";
import { lockTenantMaterialCutTx, workObjectiveLoops, workObjectiveSteps, type Db } from "@finnor/db";
import { sha256 } from "@finnor/planning";

type Reservation = {
  tenantId: string;
  workId: string;
  objectiveLoopId: string;
  planRevisionId: string;
  planNodeId?: string;
  key: string;
  decision: Record<string, unknown>;
  decisionReason?: string;
};

export async function reserveObjectiveActionTx(db: Db, input: Reservation) {
  await lockTenantMaterialCutTx(db, input.tenantId);
  const [loop] = await db.select().from(workObjectiveLoops).where(and(
    eq(workObjectiveLoops.tenantId, input.tenantId),
    eq(workObjectiveLoops.workId, input.workId),
    eq(workObjectiveLoops.id, input.objectiveLoopId),
  )).for("update");
  if (!loop || loop.deadlineAt.getTime() <= Date.now() || ["cancelled", "completed", "failed"].includes(loop.state)) return null;

  const planRevisionId = input.planNodeId ? input.planRevisionId : null;
  const decision = input.planNodeId ? input.decision : { ...input.decision, planRevisionId: input.planRevisionId };
  const [existing] = await db.select().from(workObjectiveSteps).where(and(
    eq(workObjectiveSteps.objectiveLoopId, loop.id), eq(workObjectiveSteps.idempotencyKey, input.key),
  )).limit(1);
  if (existing) {
    if (existing.budgetReservationKind !== "action" || !existing.budgetReservedAt
        || existing.objectiveRevision !== loop.revision || existing.planRevisionId !== planRevisionId
        || existing.planNodeId !== (input.planNodeId ?? null) || sha256(existing.decision) !== sha256(decision)) {
      throw Error("OBJECTIVE_ACTION_RESERVATION_CONFLICT");
    }
    return { stepId: existing.id, alreadyReserved: true };
  }
  if (loop.actionCount >= loop.maxActions || loop.stepCount >= loop.maxSteps) return null;
  const now = new Date();
  const [step] = await db.insert(workObjectiveSteps).values({
    tenantId: input.tenantId, workId: input.workId, objectiveLoopId: loop.id,
    stepNumber: loop.stepCount + 1, idempotencyKey: input.key, objectiveRevision: loop.revision,
    decisionKind: "action", decision, decisionReason: input.decisionReason,
    planRevisionId, planNodeId: input.planNodeId,
    ...(input.planNodeId
      ? { phase: "deciding" as const, executionRole: "node" as const, executionState: "scheduled" as const }
      : { phase: "finished" as const, completedAt: now }),
    budgetReservationKind: "action", budgetReservedAt: now,
  }).returning({ id: workObjectiveSteps.id });
  await db.update(workObjectiveLoops).set({ stepCount: loop.stepCount + 1, actionCount: loop.actionCount + 1, updatedAt: now })
    .where(and(eq(workObjectiveLoops.tenantId, input.tenantId), eq(workObjectiveLoops.id, loop.id)));
  return { stepId: step!.id, alreadyReserved: false };
}

export async function hasObjectiveActionReservationTx(db: Db, input: Pick<Reservation, "tenantId" | "workId" | "objectiveLoopId" | "planRevisionId" | "key"> & (
  { stepId: string; actionId: string } | { decision: Reservation["decision"] }
)) {
  const [row] = await db.select({ id: workObjectiveSteps.id }).from(workObjectiveSteps).innerJoin(workObjectiveLoops, and(
    eq(workObjectiveLoops.tenantId, workObjectiveSteps.tenantId),
    eq(workObjectiveLoops.id, workObjectiveSteps.objectiveLoopId),
    eq(workObjectiveLoops.workId, workObjectiveSteps.workId),
    eq(workObjectiveLoops.revision, workObjectiveSteps.objectiveRevision),
  )).where(and(
    eq(workObjectiveSteps.tenantId, input.tenantId), eq(workObjectiveSteps.workId, input.workId),
    eq(workObjectiveSteps.objectiveLoopId, input.objectiveLoopId),
    sql`${workObjectiveSteps.decision}->>'planRevisionId' = ${input.planRevisionId}`,
    eq(workObjectiveSteps.idempotencyKey, input.key), eq(workObjectiveSteps.budgetReservationKind, "action"),
    isNotNull(workObjectiveSteps.budgetReservedAt),
    gt(workObjectiveLoops.deadlineAt, sql`clock_timestamp()`),
    notInArray(workObjectiveLoops.state, ["cancelled", "completed", "failed"]),
    "stepId" in input ? and(eq(workObjectiveSteps.id, input.stepId), eq(workObjectiveSteps.domainActionId, input.actionId))
      : eq(workObjectiveSteps.decision, { ...input.decision, planRevisionId: input.planRevisionId }),
  )).limit(1);
  return Boolean(row);
}
