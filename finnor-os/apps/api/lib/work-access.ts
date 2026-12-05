import {
  canReadEmployeeInstruction, canReadEmployeeInstructionTx, canReadEmployeeWork, domainActions,
  employeeVisibleWork, lockSourceDispositionTx, withTenantTransaction, works, type Db,
} from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { ELIGIBILITY_ACTION } from "../../../packages/orchestration/src/eligibility-effect";
import { SOURCING_ACTION } from "../../../packages/orchestration/src/sourcing-effect";
import { AuthError } from "./auth";

/** The employee whose Work relationships decide what this request may see. */
export function requestEmployee(ctx: TenantContext): string {
  return ctx.employeeId ?? ctx.userId;
}

export const workScopedApprovalActions = [ELIGIBILITY_ACTION, SOURCING_ACTION, "execute_closing_operation", "financing_draw"] as const;

export async function canReadWorkScopedAction(
  ctx: TenantContext, action: Pick<typeof domainActions.$inferSelect, "actionType" | "workId">,
): Promise<boolean> {
  if (!workScopedApprovalActions.some(type => type === action.actionType)) return true;
  return Boolean(action.workId && await canReadEmployeeWork(ctx.tenantId, action.workId, requestEmployee(ctx)));
}

/** Answers a foreign Work exactly like a missing one, before the route reads it. */
export async function requireVisibleWork(ctx: TenantContext, workId: string): Promise<void> {
  if (!(await canReadEmployeeWork(ctx.tenantId, workId, requestEmployee(ctx)))) throw new AuthError("Work not found", 404);
}

/** A short, current authorization cut around a composite Work read. Callers must
 * repeat this after their owner reads and return only when both epochs match.
 * The shared fence protects this check, not the intervening pooled transactions.
 * Monotonic epochs catch revoke/regrant and archive/restore changes as well as
 * changes that remain in force. Visibility always uses the canonical predicate.
 */
export async function requireVisibleWorkDispositionCut(ctx: TenantContext, workId: string): Promise<{
  sourceRevision: string;
  rightsRevision: string;
}> {
  const employeeId = requestEmployee(ctx);
  if (!z.uuid().safeParse(employeeId).success || !z.uuid().safeParse(workId).success) {
    throw new AuthError("Work not found", 404);
  }
  return withTenantTransaction(ctx.tenantId,
    { userId: employeeId, isolation: "read committed", readOnly: true }, async (db, client) => {
      await lockSourceDispositionTx(client, ctx.tenantId);
      const [cut] = await db.select({
        sourceRevision: sql<string>`coalesce((SELECT revision::text FROM finnor_os.source_disposition_epochs
          WHERE tenant_id=${ctx.tenantId}::uuid),'0')`,
        rightsRevision: sql<string>`coalesce((SELECT revision::text FROM finnor_os.source_rights_epochs
          WHERE tenant_id=${ctx.tenantId}::uuid),'0')`,
      }).from(works).where(and(
        eq(works.tenantId, ctx.tenantId), eq(works.id, workId), employeeVisibleWork(employeeId),
      )).limit(1);
      if (!cut) throw new AuthError("Work not found", 404);
      return cut;
    });
}

/** Answers a foreign instruction exactly like a missing one, before the route reads it. */
export async function requireVisibleInstruction(ctx: TenantContext, instructionId: string, db?: Db): Promise<void> {
  const employeeId = requestEmployee(ctx);
  const visible = db
    ? await canReadEmployeeInstructionTx(db, ctx.tenantId, instructionId, employeeId)
    : await canReadEmployeeInstruction(ctx.tenantId, instructionId, employeeId);
  if (!visible) throw new AuthError("Instruction not found", 404);
}
