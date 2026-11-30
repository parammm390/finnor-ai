import { instructionSessions, workEvents, works, withTenant, type WorkStatus } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { and, eq, sql } from "drizzle-orm";

export function instructionEventCursor(value: string | null): number | null {
  if (value === null) return 0;
  const sequence = Number(value);
  return /^\d+$/.test(value) && sequence <= 2_147_483_647 ? sequence : null;
}

export async function readInstructionLifecycle(ctx: TenantContext, instructionId: string) {
  const [row] = await withTenant(ctx.tenantId, db => db.select({
    workId: instructionSessions.workId,
    // A new input on completed or cancelled Work is persisted before understanding begins.
    status: sql<WorkStatus | null>`CASE WHEN ${works.status} IN ('completed', 'cancelled') AND (
      SELECT e.event_type = 'input_received' AND e.payload->>'instructionId' = ${instructionSessions.id}::text
      FROM ${workEvents} e WHERE e.tenant_id = ${works.tenantId} AND e.work_id = ${works.id}
      ORDER BY e.seq DESC LIMIT 1
    ) THEN 'received' ELSE ${works.status} END`,
  }).from(instructionSessions).leftJoin(works, and(
    eq(works.tenantId, ctx.tenantId), eq(works.id, instructionSessions.workId),
  )).where(and(eq(instructionSessions.tenantId, ctx.tenantId), eq(instructionSessions.id, instructionId))).limit(1));
  return row ?? null;
}
