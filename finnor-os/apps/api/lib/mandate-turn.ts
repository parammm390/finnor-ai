import { appendEmployeeConversationMessage, readPrivateSubmission } from "@finnor/db";
import type { SubmitInstruction } from "@finnor/policy-schema";
import type { TenantContext } from "@finnor/shared-types";
import type { MandateQuestion } from "@finnor/shared-types/src/mandate-question";
import { answerMandate, reportingZone } from "../../../packages/orchestration/src/mandate-answer";
import { readThreadMandate } from "../../../packages/orchestration/src/mandate-conversation";

const headers = { "Cache-Control": "private, no-store" };
const conflict = () => Response.json({ error: "Reopen the intended objective before asking about it." }, { status: 409, headers });

/** Follow-up questions are views over the original input. Appending another
 * WorkInput here would displace the job the principal is asking about. */
export async function submitMandateTurn(body: SubmitInstruction, ctx: TenantContext, instructionId: string, topic: MandateQuestion) {
  if (!body.threadId) return;
  const read = await readThreadMandate(ctx, body.threadId);
  if (read === undefined) {
    // A retry after the thread switched to unrelated Work cannot restart
    // a mandate question as a new instruction.
    const prior = await readPrivateSubmission({ tenantId: ctx.tenantId, ownerEmployeeId: ctx.employeeId ?? ctx.userId,
      threadId: body.threadId, key: body.idempotencyKey ?? instructionId });
    return prior?.user.resolutionSnapshot?.mandateInput ? conflict() : undefined;
  }
  if (!read) return Response.json({ error: "Work not found" }, { status: 404, headers });
  const { brief } = read;
  const m = brief.current.mandate, c = body.activeContext;
  if ((body.workId && body.workId !== m.workId) || (c?.activeWork && c.activeWork.workId !== m.workId)
    || c?.excludedEntities.length || c?.filters.length || c?.timeContext?.start || c?.timeContext?.end ||
    [c?.businessRoot,c?.focusedEntity,...(c?.selectedEntities ?? [])].some(x =>
      x && (x.entityId !== m.root?.entityId || x.entityType !== m.root?.entityType))) return conflict();

  const timezone = reportingZone(c?.timeContext?.timezone, brief.timezone);
  const turn = { tenantId: ctx.tenantId, threadId: body.threadId, ownerEmployeeId: ctx.userId, channel: body.channel };
  const user = await appendEmployeeConversationMessage({ ...turn, role: "user", instructionId, originalText: body.instruction,
    idempotencyKey: "user:" + (body.idempotencyKey ?? instructionId), transportSessionId: body.sessionId,
    resolutionSnapshot: { mandateInput: m.workInputId, timezone } });
  const q = user.message;
  if (!q.instructionId || q.workId || q.channel !== body.channel || q.originalText !== body.instruction ||
      q.resolutionSnapshot?.mandateInput !== m.workInputId || typeof q.resolutionSnapshot.timezone !== "string") return conflict();

  // Only a non-sensitive reference is written. Replays, including a lost
  // transport response, use the same question and newly authorized evidence.
  const { message, duplicate } = await appendEmployeeConversationMessage({ ...turn, role: "assistant",
    instructionId: q.instructionId, idempotencyKey: "assistant:" + q.instructionId,
    originalText: "Reopen the active objective to check this answer under current permissions.",
    outcomeRefs: [{ kind: "mandate_read", questionId: q.id, revision: brief.current.revision }] });
  const ref = message.outcomeRefs[0];
  if (ref?.kind !== "mandate_read" || ref.questionId !== q.id || typeof ref.revision !== "number") return conflict();
  const spokenSummary = answerMandate(brief, topic, body.instruction, ref.revision, q.resolutionSnapshot.timezone);
  return Response.json({ planned: [], conversationOnly: true, instructionId: q.instructionId, threadId: body.threadId,
    assistantMessage: message, answer: { kind: "answer", intent: "conversation", readOnly: true, spokenSummary,
      asOf: brief.now.toISOString(), display: { title: "Objective", facts: [] }, evidence: message.outcomeRefs },
    projectionWarnings: [], duplicate }, { status: duplicate ? 200 : 201, headers });
}
