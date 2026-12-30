import { createHash } from "node:crypto";
import { canReadEmployeeWork, modelBudgetEnvelopeTx, transactionClient, withTenantTransaction, type Db } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { admitMissionCompute, type ComputeParent, type MissionFrontier } from "./compute-admission";

type WorkCut = { workId: string; workInputId: string; objectiveLoopId: string };
type CurrentCut = WorkCut & { instructionDigest: string } & Pick<ComputeParent, "tenantId" | "principalId" | "policyEpoch" | "deadlineAt" | "mandateRevision">;

/** Server dependency only. No route accepts frontiers, rights or forecasts from
 * a request body. Read authorized references on this same snapshot, or abstain. */
export type MissionComputeReader = (db: Db, cut: Readonly<CurrentCut>) => Promise<null | {
  parent: ComputeParent; frontier: MissionFrontier;
}>;

/** Called on the controller's existing snapshot or after its dispatch locks. */
export async function missionCutTx(db: Db, ctx: TenantContext, work: WorkCut) {
  const c = transactionClient(db), tenantId = ctx.tenantId, principalId = ctx.userId;
  if (ctx.role !== "owner" || ctx.employeeId !== principalId) return null;
  if (!await canReadEmployeeWork(tenantId, work.workId, principalId, db)) return null;
  const { rows: [row] } = await c.query<{ revision: number; epoch: number; deadline: string; instruction: string }>(
    `SELECT i.instruction_text AS instruction, l.revision, coalesce(a.revision,1) AS epoch, floor(extract(epoch FROM l.deadline_at)*1000)::bigint AS deadline
     FROM finnor_os.work_objective_loops l
     JOIN finnor_os.users u ON u.tenant_id=l.tenant_id AND u.id=$4 AND u.status='active' AND u.role='owner'
     LEFT JOIN finnor_os.authority_states a ON a.tenant_id=l.tenant_id
     JOIN finnor_os.work_inputs i ON i.tenant_id=l.tenant_id AND i.work_id=l.work_id AND i.id=$5
       AND i.id=finnor_os.current_work_input_id(l.tenant_id,l.work_id) AND i.instruction_text=l.objective
     WHERE l.tenant_id=$1 AND l.work_id=$2 AND l.id=$3 AND l.state IN ('continue','waiting','awaiting_approval')
       AND l.deadline_at>clock_timestamp()`,
    [tenantId,work.workId,work.objectiveLoopId,principalId,work.workInputId]);
  if (!row || ctx.authorityRevision !== undefined && ctx.authorityRevision !== row.epoch) return null;
  return Object.freeze({ workId: work.workId, workInputId: work.workInputId, objectiveLoopId: work.objectiveLoopId,
    instructionDigest: createHash("sha256").update(row.instruction).digest("hex"),
    tenantId, principalId, mandateRevision: String(row.revision), policyEpoch: String(row.epoch), deadlineAt: Number(row.deadline) });
}

export async function currentMissionCompute(ctx: TenantContext, work: WorkCut, read: MissionComputeReader) {
  const tenantId = ctx.tenantId, principalId = ctx.employeeId ?? ctx.userId;
  if (ctx.role !== "owner" || !ctx.employeeId || ctx.employeeId !== ctx.userId) return null;
  return withTenantTransaction(tenantId, { userId: principalId, isolation: "repeatable read", readOnly: true }, async (db,c) => {
    const cut = await missionCutTx(db, ctx, work);
    if (!cut) return null;
    const view = await read(db, cut);
    if (!view) return null;
    const p = view.parent;
    if (p.tenantId !== tenantId || p.principalId !== principalId || p.workId !== work.workId || p.workInputId !== work.workInputId
        || p.mandateRevision !== cut.mandateRevision || p.policyEpoch !== cut.policyEpoch || p.deadlineAt > cut.deadlineAt || p.budgetParent !== cut.objectiveLoopId
        || p.evidenceVersions.instruction !== cut.instructionDigest)
      throw Error("MISSION_COMPUTE_STALE_PARENT");
    const envelope = await modelBudgetEnvelopeTx(c, tenantId);
    if (p.deadlineAt <= envelope.nowMs) return null;
    return admitMissionCompute(p, view.frontier, envelope);
  });
}
