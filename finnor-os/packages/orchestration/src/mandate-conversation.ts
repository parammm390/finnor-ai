import { withTenantTransaction, type LoadedEmployeeConversationThread } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { mandateQuestion } from "../../shared-types/src/mandate-question";
import { answerMandate, type MandateBrief, type MandateEvent } from "./mandate-answer";
import { readMandateProgressTx } from "./mandate-progress";

type Answer = { id: string; question: string | null; zone: string | null; revision: number | null };

/** Undefined means a different kind of conversation. Null means withheld.
 * Only the signed thread chooses the Work. A client hint can veto a mismatch,
 * never select a different mandate. No historical private text is replayed. */
export async function readThreadMandate(ctx: TenantContext, threadId: string, messageIds: string[] = []) {
  const employee = ctx.employeeId ?? ctx.userId;
  return withTenantTransaction(ctx.tenantId, { userId: employee, isolation: "repeatable read" }, async (db, client) => {
    const { rows: [scope] } = await client.query<{ work_id: string | null; timezone: string; now: Date }>(`
      SELECT l.work_id, t.timezone, transaction_timestamp() AS now
      FROM finnor_os.employee_conversation_threads c
      JOIN finnor_os.tenants t ON t.id=c.tenant_id
      JOIN finnor_os.users u ON u.tenant_id=t.id AND u.id=c.owner_employee_id AND u.status='active' AND u.role=$4
      LEFT JOIN finnor_os.work_objective_loops l ON l.tenant_id=t.id AND l.id=c.active_objective_loop_id
        AND l.work_id=c.active_work_id AND l.success_condition ? 'economic'
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.owner_employee_id=$3
        AND ($5::uuid IS NULL OR ($6::timestamptz>statement_timestamp()
          AND NOT EXISTS (SELECT FROM finnor_os.auth_delivery_sessions d
            WHERE d.tenant_id=c.tenant_id AND d.principal_id=u.id AND d.session_id=$5
              AND (d.revoked_at IS NOT NULL OR d.subject IS DISTINCT FROM $7 OR d.expires_at<=statement_timestamp()))))`,
      [ctx.tenantId,threadId,employee,ctx.role,ctx.deliverySession?.sessionId ?? null,
        ctx.deliverySession?.expiresAt ?? null,ctx.deliverySession?.subject ?? null]);
    if (!scope) return null;
    if (!scope.work_id) return undefined;
    const current = await readMandateProgressTx(db, ctx, scope.work_id);
    if (!current) return null;
    const m = current.mandate;
    // Never return old amounts or source names after a correction or transfer.
    // Compare adjacent revisions attributed to this principal only.
    const { rows: events } = await client.query<MandateEvent>(`
      SELECT a.revision, a.body->>'event' AS event, a.body->>'observedAt' AS at,
        jsonb_array_length(a.body->'selected') AS selected,
        b.revision IS NOT NULL AND a.body->'source' IS DISTINCT FROM b.body->'source' AS "assessmentChanged",
        b.revision IS NOT NULL AND a.body->'selected' IS DISTINCT FROM b.body->'selected' AS "decisionChanged",
        CASE WHEN b.revision IS NULL THEN NULL
          WHEN a.body->'policy' IS DISTINCT FROM b.body->'policy' THEN 'Owner instructions changed'
          WHEN a.body->'authorityRevision' IS DISTINCT FROM b.body->'authorityRevision' AND b.body ? 'authorityRevision' THEN 'Access rules changed'
          WHEN a.body->'source' IS DISTINCT FROM b.body->'source' THEN 'Finance evidence changed'
          WHEN a.body#>'{mandate,basis,availableCash}' IS DISTINCT FROM b.body#>'{mandate,basis,availableCash}' THEN 'Available cash evidence changed'
          WHEN a.body->'capacity' IS DISTINCT FROM b.body->'capacity' THEN 'The capacity comparison changed'
          WHEN a.body->'research' IS DISTINCT FROM b.body->'research' THEN 'The accessible source set changed'
          WHEN a.body->'evidenceSequence' IS DISTINCT FROM b.body->'evidenceSequence' AND b.body ? 'evidenceSequence' THEN 'The operating evidence was revised'
          WHEN a.body->>'event'='observed' AND b.body->>'evidenceDigest' IS NOT NULL
            AND a.body->'evidenceDigest' IS DISTINCT FROM b.body->'evidenceDigest' THEN 'The evidence or remaining start windows changed'
        END AS reason
      FROM finnor_os.work_mandate_revisions a LEFT JOIN finnor_os.work_mandate_revisions b
        ON b.tenant_id=a.tenant_id AND b.work_id=a.work_id AND b.owner_id=a.owner_id AND b.revision=a.revision-1
      WHERE a.tenant_id=$1 AND a.work_id=$2 AND a.work_input_id=$3 AND a.owner_id=$4 AND a.revision<=$5
      ORDER BY a.revision DESC LIMIT 256`, [ctx.tenantId,m.workId,m.workInputId,employee,current.revision]);
    const brief: MandateBrief = { current, events, timezone: scope.timezone, now: scope.now };
    const answers = messageIds.length ? (await client.query<Answer>(`
      SELECT a.id, q.original_text AS question, q.resolution_snapshot->>'timezone' AS zone,
        a.outcome_refs#>'{0,revision}' AS revision
      FROM finnor_os.employee_conversation_messages a
      LEFT JOIN finnor_os.employee_conversation_messages q
        ON q.tenant_id=a.tenant_id AND q.thread_id=a.thread_id AND q.owner_employee_id=a.owner_employee_id
        AND q.role='user' AND q.instruction_id=a.instruction_id AND q.id::text=a.outcome_refs#>>'{0,questionId}'
        AND q.resolution_snapshot->>'mandateInput'=$6::uuid::text AND q.sequence<a.sequence
      WHERE a.tenant_id=$1 AND a.owner_employee_id=$2 AND a.thread_id=$3 AND a.id=ANY($4::uuid[]) AND a.role='assistant'
        AND ((a.work_id=$5 AND a.work_input_id=$6 AND a.instruction_id=$7 AND a.outcome_refs @> '[{"kind":"objective_loop"}]')
          OR (a.outcome_refs#>>'{0,kind}'='mandate_read' AND q.id IS NOT NULL))`,
      [ctx.tenantId,employee,threadId,messageIds,m.workId,m.workInputId,m.instructionId])).rows : [];
    return { brief, answers };
  });
}

/** One current read per page, including the original acceptance. The live
 * update appears when the principal returns even before the first question. */
export async function hydrateMandateAnswers(ctx: TenantContext, loaded: LoadedEmployeeConversationThread) {
  if (ctx.role !== "owner" || !loaded.thread?.activeObjectiveLoopId) return loaded;
  const ids = loaded.messages.filter(m => m.role === "assistant" &&
    m.outcomeRefs.some(ref => ref.kind === "mandate_read" || ref.kind === "objective_loop")).map(m => m.id);
  if (!ids.length || ids.length > 200) return loaded;
  const read = await readThreadMandate(ctx, loaded.thread.id, ids);
  if (!read) return loaded;
  const text = new Map<string,string>();
  for (const a of read.answers) {
    const topic = a.question ? mandateQuestion(a.question) : "summary";
    if (topic) text.set(a.id, answerMandate(read.brief, topic, a.question ?? "", a.revision ?? undefined, a.zone ?? undefined));
  }
  return { ...loaded, messages: loaded.messages.map(m => {
    const hydratedText = text.get(m.id);
    return hydratedText ? { ...m, originalText: hydratedText, hydratedText } : m;
  }) };
}
