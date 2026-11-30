import { canReadEmployeeInstruction, canReadEmployeeInstructionTx, canReadEmployeeWork, type Db } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { AuthError } from "./auth";

/** The employee whose Work relationships decide what this request may see. */
export function requestEmployee(ctx: TenantContext): string {
  return ctx.employeeId ?? ctx.userId;
}

/** Answers a foreign Work exactly like a missing one, before the route reads it. */
export async function requireVisibleWork(ctx: TenantContext, workId: string): Promise<void> {
  if (!(await canReadEmployeeWork(ctx.tenantId, workId, requestEmployee(ctx)))) throw new AuthError("Work not found", 404);
}

/** Answers a foreign instruction exactly like a missing one, before the route reads it. */
export async function requireVisibleInstruction(ctx: TenantContext, instructionId: string, db?: Db): Promise<void> {
  const employeeId = requestEmployee(ctx);
  const visible = db
    ? await canReadEmployeeInstructionTx(db, ctx.tenantId, instructionId, employeeId)
    : await canReadEmployeeInstruction(ctx.tenantId, instructionId, employeeId);
  if (!visible) throw new AuthError("Instruction not found", 404);
}
