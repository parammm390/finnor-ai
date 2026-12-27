import { instructionEvents, instructionSessions, works, withTenantTransaction, WORK_HANDOFF_EVENT_TYPE, type Db, type WorkStatus } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { AuthError } from "./auth";
import { requestEmployee, requireVisibleInstruction } from "./work-access";

const terminalPhases = ["completed", "failed", "cancelled"] as const;
type InstructionWorkStatus = WorkStatus | "superseded";

export function instructionEventCursor(value: string | null): number | null {
  if (value === null) return 0;
  const sequence = Number(value);
  return /^\d+$/.test(value) && sequence <= 2_147_483_647 ? sequence : null;
}

async function readInstructionLifecycle(db: Db, tenantId: string, instructionId: string) {
  const [row] = await db.select({
    workId: instructionSessions.workId,
    // Later inputs end the interval this trace describes. Preserve its terminal
    // outcome if recorded, or mark its unfinished processing as superseded.
    // A handoff changes ownership and carries forward the previous Work status.
    status: sql<InstructionWorkStatus | null>`COALESCE((
      WITH own_input AS (
        SELECT COALESCE(MAX(e.seq), 0) AS sequence
        FROM finnor_os.work_input_intakes e
        WHERE e.tenant_id = ${works.tenantId} AND e.work_id = ${works.id}
          AND e.instruction_id = ${instructionSessions.id}
      ), next_input AS (
        SELECT MIN(e.seq) AS sequence
        FROM finnor_os.work_input_intakes e, own_input
        WHERE e.tenant_id = ${works.tenantId} AND e.work_id = ${works.id}
          AND e.seq > own_input.sequence
      )
      SELECT CASE WHEN last.to_status IN ('completed', 'failed', 'cancelled')
        THEN last.to_status ELSE 'superseded' END
      FROM own_input CROSS JOIN next_input
      LEFT JOIN LATERAL (
        SELECT last.to_status
        FROM finnor_os.work_events last
        WHERE last.tenant_id = ${works.tenantId} AND last.work_id = ${works.id}
          AND last.seq > own_input.sequence AND last.seq < next_input.sequence
          AND last.event_type <> ${WORK_HANDOFF_EVENT_TYPE}
        ORDER BY last.seq DESC LIMIT 1
      ) last ON TRUE
      WHERE next_input.sequence IS NOT NULL
    ), CASE WHEN ${works.status} IN ('completed', 'cancelled') AND (
      SELECT e.event_type = 'input_received' AND intake.instruction_id = ${instructionSessions.id}
      FROM finnor_os.work_events e
      LEFT JOIN finnor_os.work_input_intakes intake ON intake.tenant_id = e.tenant_id AND intake.work_id = e.work_id AND intake.seq = e.seq
      WHERE e.tenant_id = ${works.tenantId} AND e.work_id = ${works.id} AND e.event_type <> ${WORK_HANDOFF_EVENT_TYPE}
      ORDER BY e.seq DESC LIMIT 1
    ) THEN 'received' ELSE ${works.status} END)`,
  }).from(instructionSessions).leftJoin(works, and(
    eq(works.tenantId, tenantId), eq(works.id, instructionSessions.workId),
  )).where(and(eq(instructionSessions.tenantId, tenantId), eq(instructionSessions.id, instructionId))).limit(1);
  if (!row) throw new AuthError("Instruction not found", 404);
  const terminalPhase = row.status === "superseded" ? row.status : terminalPhases.find(phase => phase === row.status) ?? null;
  if (row.workId) return { ...row, terminalPhase };

  const [legacy] = await db.select({ phase: instructionEvents.phase }).from(instructionEvents)
    .where(and(eq(instructionEvents.tenantId, tenantId), eq(instructionEvents.instructionId, instructionId),
      inArray(instructionEvents.phase, terminalPhases),
      sql`CASE ${instructionEvents.payload}->>'scope'
        WHEN 'action' THEN FALSE WHEN 'instruction' THEN TRUE
        ELSE jsonb_typeof(${instructionEvents.payload}->'actionId') IS DISTINCT FROM 'string'
      END`,
    )).orderBy(desc(instructionEvents.seq)).limit(1);
  return { ...row, terminalPhase: terminalPhases.find(phase => phase === legacy?.phase) ?? null };
}

export function readInstructionTracePage(ctx: TenantContext, instructionId: string, after: number, limit: number) {
  const { tenantId } = ctx;
  return withTenantTransaction(tenantId, { userId: requestEmployee(ctx), readOnly: true, isolation: "repeatable read" }, async db => {
    await requireVisibleInstruction(ctx, instructionId, db);
    const lifecycle = await readInstructionLifecycle(db, tenantId, instructionId);
    const rows = await db.select({ seq: instructionEvents.seq, phase: instructionEvents.phase,
      // Older query completions embedded the entire answer. Replay only the
      // receipt here. Authorized answer reads own all protected prose.
      payload: sql<typeof instructionEvents.$inferSelect.payload>`CASE WHEN ${instructionEvents.phase}='completed' AND EXISTS (
        SELECT 1 FROM finnor_os.work_query_executions q
        WHERE q.tenant_id=${tenantId} AND q.work_id=${lifecycle.workId} AND q.request ? 'dealId'
          AND q.id::text=${instructionEvents.payload}->>'actionId'
      ) THEN jsonb_build_object('scope','instruction','queryId',${instructionEvents.payload}->>'actionId')
        ELSE ${instructionEvents.payload} END`, createdAt: instructionEvents.createdAt,
    }).from(instructionEvents)
      .where(and(eq(instructionEvents.tenantId, tenantId), eq(instructionEvents.instructionId, instructionId), gt(instructionEvents.seq, after)))
      .orderBy(asc(instructionEvents.seq)).limit(limit + 1);
    const hasMore = rows.length > limit;
    const events = hasMore ? rows.slice(0, limit) : rows;
    const nextAfter = hasMore ? events.at(-1)?.seq ?? after : null;
    return { events, lifecycle, page: { limit, hasMore, nextAfter } };
  });
}
