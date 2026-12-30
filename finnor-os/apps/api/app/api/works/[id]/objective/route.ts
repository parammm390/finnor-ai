import { assertCurrentEmployeeWorkOwner, latestRoutedWorkInput, receiveWork, WorkControlAuthorizationError, WorkTransitionConflictError, workAggregate } from "@finnor/db";
import { ControlObjectiveSchema, OperatingInteractionContextSchema } from "@finnor/policy-schema";
import { errorResponse, requireContext } from "../../../../../lib/auth";
import { requireVisibleWork } from "../../../../../lib/work-access";
import { getOrchestrator } from "../../../../../lib/orchestrator";
import { loadWorkInputConversation, parseObjectiveSuccessCondition, prepareEmployeeConversationTurn } from "@finnor/orchestration";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    await requireVisibleWork(ctx, id);
    const aggregate = await workAggregate(ctx.tenantId, id);
    if (!aggregate?.objectiveLoop) return Response.json({ error: "Work objective not found" }, { status: 404 });
    const mandateProgress = (aggregate.objectiveLoop.successCondition as { economic?: unknown } | undefined)?.economic
      ? await (await import("../../../../../../../packages/orchestration/src/mandate-progress")).readMandateProgress(ctx, id)
      : null;
    return Response.json({ ...(mandateProgress ? { mandateProgress } : {}), objective: aggregate.objectiveLoop, iterations: aggregate.objectiveSteps, plannerAttempts: aggregate.objectivePlannerAttempts }, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    const parsed = ControlObjectiveSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") }, { status: 400 });
    if (parsed.data.command === "record_evidence") {
      const { recordMissionEvidence, missionEvidenceRejection } = await import("../../../../../../../packages/orchestration/src/mandate-progress");
      const receipt = await recordMissionEvidence(ctx, id, parsed.data).catch((error: unknown) => {
        const failure = missionEvidenceRejection(error);
        if (failure?.kind === "denied") throw new WorkControlAuthorizationError();
        if (failure?.kind === "conflict") throw new WorkTransitionConflictError(failure.message);
        throw error;
      });
      return Response.json(receipt, { status: receipt.duplicate ? 200 : 201, headers: { "cache-control": "private, no-store" } });
    }
    const actorId = ctx.employeeId ?? ctx.userId;
    // Reject before an objective redirect can persist a foreign Work input.
    await assertCurrentEmployeeWorkOwner(ctx.tenantId, id, actorId);
    let redirectInputId: string | undefined;
    if (parsed.data.command === "redirect") {
      const priorInput = await latestRoutedWorkInput(ctx.tenantId, id);
      const priorConversation = priorInput ? await loadWorkInputConversation({ ctx, workId: id, workInputId: priorInput.id, handoff: true }) : null;
      const priorContext = OperatingInteractionContextSchema.safeParse(priorInput?.contextSnapshot);
      const accepted = await receiveWork({
        tenantId: ctx.tenantId,
        instruction: parsed.data.objective,
        expectedObjectiveRevision: parsed.data.expectedRevision,
        objectiveRedirect: true,
        modelSelection: priorInput?.modelSelection ?? undefined,
        activeContext: priorContext.success ? priorContext.data : undefined,
        channel: parsed.data.channel,
        instructionId: parsed.data.instructionId,
        workId: id,
        userId: actorId,
        idempotencyKey: parsed.data.idempotencyKey,
        requireCurrentEmployeeOwner: true,
        authorityContext: { employeeId: ctx.employeeId ?? null, revision: ctx.authorityRevision ?? null, roles: ctx.authorityRoles ?? [], principal: ctx.userId },
      });
      redirectInputId = accepted.workInputId;
      if (priorConversation) await prepareEmployeeConversationTurn({
        ctx, threadId: priorConversation.thread.id, instruction: parsed.data.objective,
        instructionId: accepted.instructionId, idempotencyKey: parsed.data.idempotencyKey,
        channel: parsed.data.channel, workId: accepted.workId, workInputId: accepted.workInputId,
      });
    }
    const objective = await getOrchestrator().controlObjective({
      tenantId: ctx.tenantId,
      workId: id,
      command: parsed.data.command,
      redirectInputId,
      expectedRevision: parsed.data.expectedRevision,
      actorId,
      requireCurrentEmployeeOwner: true,
      objective: parsed.data.command === "redirect" ? parsed.data.objective : undefined,
      successCondition: parsed.data.command === "redirect" && parsed.data.successCondition
        ? parseObjectiveSuccessCondition(parsed.data.successCondition)
        : undefined,
      correlationId: ctx.correlationId,
    });
    return Response.json({ objective }, { status: objective.state === "continue" ? 202 : 200 });
  } catch (error) {
    if (error instanceof WorkControlAuthorizationError) return Response.json({ error: "Work not found" }, { status: 404 });
    if (error instanceof WorkTransitionConflictError) {
      return Response.json({ error: error.message, code: "work_recovery_required" }, { status: 409 });
    }
    return errorResponse(error);
  }
}
