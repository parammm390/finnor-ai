import { canReadEmployeeInstruction, canReadEmployeeInstructionTx, canReadEmployeeWork, domainActions, type Db } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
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
export async function requireVisibleWork(ctx: TenantContext, workId: string, db?: Db): Promise<void> {
  if (!(await canReadEmployeeWork(ctx.tenantId, workId, requestEmployee(ctx), db))) throw new AuthError("Work not found", 404);
}

/** Answers a foreign instruction exactly like a missing one, before the route reads it. */
export async function requireVisibleInstruction(ctx: TenantContext, instructionId: string, db?: Db): Promise<void> {
  const employeeId = requestEmployee(ctx);
  const visible = db
    ? await canReadEmployeeInstructionTx(db, ctx.tenantId, instructionId, employeeId)
    : await canReadEmployeeInstruction(ctx.tenantId, instructionId, employeeId);
  if (!visible) throw new AuthError("Instruction not found", 404);
}
