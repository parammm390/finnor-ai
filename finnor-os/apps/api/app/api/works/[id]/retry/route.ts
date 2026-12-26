import { authorizeWorkAnswer, authorizedAggregate } from "../../../../../lib/work-presentation";
import { assertCurrentEmployeeWorkOwner, WorkControlAuthorizationError, WorkRecoveryAuthorizationError, claimWorkRecovery, WorkTransitionConflictError, WorkQueryInProgressError, workAggregate, latestRoutedWorkInput, readWorkInputResponse } from "@finnor/db";
import { z } from "zod";
import { errorResponse, requireContext } from "../../../../../lib/auth";
import { getOrchestrator } from "../../../../../lib/orchestrator";
import { AcceptedInstructionRouteSchema, economicReadForInput, storedEconomicQuery, assertEconomicReadReplyAccess, answerEconomicQuery, linkRetriedObjectiveToConversation, OperationalQueryReplayUnavailable } from "@finnor/orchestration";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { modelSelectionUnavailable, unavailableModelResponse } from "../../../../../lib/ai-capacity";
import { captureComputeReceipt, DeterministicComputeViolation, recordComputeLane, rejectLaneChange, runDeterministicRead, type ComputeReceipt } from "@finnor/tools/provider-budget";
import { getLogger } from "@finnor/tools/logger";

const RetryWorkSchema = z.object({ idempotencyKey: z.string().min(1).max(200) });

function objectiveRecoveryKey(aggregate: Awaited<ReturnType<typeof workAggregate>>): string | null {
  if (!aggregate?.objectiveLoop || !aggregate.work || typeof aggregate.work !== "object") return null;
  const recovery = (aggregate.work as { recovery?: unknown }).recovery;
  if (!recovery || typeof recovery !== "object") return null;
  const key = (recovery as { attemptKey?: unknown }).attemptKey;
  return typeof key === "string" ? key : null;
}

function originalDeterministicRequest(aggregate: NonNullable<Awaited<ReturnType<typeof workAggregate>>>, workInputId: string):
  { hash: string; authorityRevision?: number } | undefined {
  const events = aggregate.events;
  if (!Array.isArray(events)) return undefined;
  for (const event of events) {
    if (event?.eventType !== "intake_processing_failed" && event?.eventType !== "instruction_routed" && event?.eventType !== "understanding_started") continue;
    const payload = contextObject(event.payload);
    if (payload?.workInputId === workInputId && typeof payload.deterministicRequestHash === "string") return {
      hash: payload.deterministicRequestHash,
      authorityRevision: typeof payload.authorityRevision === "number" ? payload.authorityRevision : undefined,
    };
  }
  return undefined;
}

function contextObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Claims the same durable Work/input before retrying. Objectives resume their
 * existing loop; other Work re-enters the ordinary planner. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return captureComputeReceipt("retry", compute => {
    getLogger().info({ event: "instruction_compute_receipt", compute });
  }, async compute => retry(req, params, compute));
}

async function retry(req: Request, params: Promise<{ id: string }>, compute: ComputeReceipt): Promise<Response> {
  let requestContext: Awaited<ReturnType<typeof requireContext>> | null = null;
  let workId: string | null = null;
  let attemptKey: string | null = null;
  try {
    const { id } = await params;
    workId = id;
    const ctx = await requireContext(req);
    compute.tenantId = ctx.tenantId;
    requestContext = ctx;
    const body = RetryWorkSchema.safeParse(await req.json().catch(() => ({})));
    if (!body.success) return Response.json({ error: body.error.issues.map((issue) => issue.message).join("; ") }, { status: 400 });
    attemptKey = `retry:${body.data.idempotencyKey}`;
    const prior = await workAggregate(ctx.tenantId, id);
    // Do not reveal a recovery lease, replay content, or Work history to a
    // different employee. The database repeats this guard under its row lock.
    const actorId = ctx.employeeId ?? ctx.userId;
    const currentOwner = prior?.work && typeof prior.work === "object"
      ? (prior.work as { currentOwnerId?: string | null; createdBy?: string | null }).currentOwnerId
        ?? (prior.work as { createdBy?: string | null }).createdBy
      : null;
    if (!prior || currentOwner !== actorId) return Response.json({ error: "Work not found" }, { status: 404 });
    if ((prior.work.finalOutcome as { query?: unknown } | null)?.query) {
      await authorizeWorkAnswer(ctx, id, prior);
    }
    const latest = await latestRoutedWorkInput(ctx.tenantId, id);
    const economic = latest && (economicReadForInput(latest.instructionText)
      || /^Typed (?:economic query v1:|operational query:\s*(?:company_revenue|stock_quote)\b)/.test(latest.instructionText));
    const original = latest ? originalDeterministicRequest(prior, latest.id) : undefined;
    const requestHash = economic ? undefined : original?.hash;
    const deterministic = Boolean(economic || original);
    if (latest) compute.work = { workId: id, workInputId: latest.id, instructionId: latest.instructionId };
    if (deterministic) {
      compute.selectedLane = "deterministic_read";
      compute.workerStarted = false;
    }
    if (latest && economic) {
      // Original employee/input custody is checked BEFORE the tenant-wide Work
      // recovery lease. The lease is not a grant to another employee's reply.
      const owned = await readWorkInputResponse({ tenantId: ctx.tenantId, userId: ctx.userId, workId: id, workInputId: latest.id });
      if (owned.response) {
        const query = storedEconomicQuery(owned.response);
        if (!query) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "The complete original economic reply is unavailable.");
        compute.reuse = "checking";
        await runDeterministicRead(() => assertEconomicReadReplyAccess(ctx, owned.response, { workId: id, workInputId: latest.id, instructionId: latest.instructionId }));
        compute.reuse = "hit";
        compute.resultId = query.metadata.queryId;
        const priorStatus = prior?.work && typeof prior.work === "object" ? (prior.work as { status?: unknown }).status : null;
        if (priorStatus === "completed") {
          recordComputeLane("replay");
          return Response.json({ planned: [], query, answer: answerEconomicQuery(query),
            workId: id, workInputId: latest.id, instructionId: latest.instructionId, recovery: true, duplicate: true },
            { status: 200, headers: { "Cache-Control": "no-store" } });
        }
      } else if (!economicReadForInput(latest.instructionText) && owned.queryExecutions.length !== 1) {
        // No request can be reconstructed from an old intent-only placeholder.
        throw new PeDomainError("PE_ENTITY_NOT_FOUND", "The original typed request is unavailable; request a new read.");
      }
    }
    if (deterministic && latest && (latest.createdBy !== actorId || original?.authorityRevision !== undefined
        && original.authorityRevision !== ctx.authorityRevision)) {
      return Response.json({ code: "original_read_authority_changed",
        error: "The authority for the original request changed. Submit a new read." }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    if (deterministic && prior.objectiveLoop) rejectLaneChange();
    if (latest && !deterministic && prior.read?.truncatedTables.includes("work_events")) {
      return Response.json({ code: "original_compute_route_unavailable",
        error: "The original compute route cannot be verified. Submit a new request." }, { status: 409 });
    }
    if (objectiveRecoveryKey(prior) === attemptKey) {
      const status = prior?.work && typeof prior.work === "object"
        ? (prior.work as { status?: unknown }).status : null;
      return Response.json({ work: prior, duplicate: true, activeAttemptKey: attemptKey }, { status: status === "recovery" ? 202 : 200 });
    }
    if (!deterministic && modelSelectionUnavailable(latest?.modelSelection)) return unavailableModelResponse();
    const claim = await claimWorkRecovery({
      tenantId: ctx.tenantId,
      workId: id,
      requestedBy: actorId,
      attemptKey,
      expectedWorkInputId: latest?.id ?? null,
    });
    if (!claim.claimed) return Response.json({
      work: await authorizedAggregate(ctx, id),
      duplicate: true,
      activeAttemptKey: claim.activeAttemptKey,
    }, { status: claim.status === "planning" ? 202 : 200 });
    const input = claim.input!;
    const aggregate = await workAggregate(ctx.tenantId, id);
    if (aggregate?.objectiveLoop) {
      if (deterministic) rejectLaneChange();
      compute.selectedLane = "objective";
      recordComputeLane("objective");
      const objective = await getOrchestrator().controlObjective({
        tenantId: ctx.tenantId,
        workId: id,
        command: "continue",
        actorId,
        // The claim's Work lock is released before Objective control starts.
        // A concurrent handoff must be rechecked in that Objective transaction.
        requireCurrentEmployeeOwner: true,
        recoveryClaim: { workInputId: input.id, attemptKey: claim.activeAttemptKey },
        correlationId: ctx.correlationId,
      });
      compute.resultId = objective.id;
      compute.durableSubmitted = true;
      return Response.json({ workId: id, instructionId: input.instructionId, recovery: true, objective }, { status: 202 });
    }
    const accepted = input.acceptedRoute == null ? undefined : AcceptedInstructionRouteSchema.parse(input.acceptedRoute);
    const handle = () => getOrchestrator().handleInstructionResult(input.instructionText, ctx, {
      workId: id,
      workInputId: input.id,
      instructionId: input.instructionId,
      sessionId: input.sessionId ?? undefined,
      channel: input.channel,
      modelSelection: deterministic ? undefined : input.modelSelection ?? undefined,
      ...(input.contextSnapshot ? { activeContext: contextObject(input.contextSnapshot) ?? (input.contextSnapshot as Record<string, unknown>) } : {}),
      ...(requestHash ? { expectedDeterministicRequestHash: requestHash } : {}),
      ...(accepted ? {
        instructionRouteDecision: accepted,
        reviewBeforeExecution: accepted.reviewBeforeExecution,
        skipFastReadClassification: accepted.route !== "QUERY",
      } : {}),
      plannerAttemptKey: claim.activeAttemptKey,
    });
    const result = deterministic ? await runDeterministicRead(async () => {
      recordComputeLane("deterministic_read");
      const direct = await handle();
      if (!direct.query || direct.actions.length || direct.objective) rejectLaneChange();
      return direct;
    }) : await handle();
    compute.resultId = result.query?.metadata.queryId ?? result.objective?.objectiveLoopId ?? null;
    compute.durableSubmitted = Boolean(result.objective);
    if (result.objective && input.createdBy === actorId) {
      try {
        await linkRetriedObjectiveToConversation({ tenantId: ctx.tenantId, employeeId: actorId, instructionId: input.instructionId,
          workId: id, workInputId: input.id, objectiveLoopId: result.objective.objectiveLoopId });
      } catch {
        console.warn("Retry accepted but the original Investigation could not be linked");
      }
    }
    return Response.json({
      planned: result.actions,
      ...(result.answer ? { answer: result.answer } : {}),
      ...(result.query ? { query: result.query } : {}),
      ...(result.objective ? { objective: result.objective } : {}),
      workId: id,
      workInputId: input.id,
      instructionId: input.instructionId,
      recovery: true,
    }, { status: result.objective ? 202 : 201, headers: result.query ? { "Cache-Control": "no-store" } : undefined });
  } catch (err) {
    if (compute.reuse === "checking") compute.reuse = "denied";
    if (err instanceof DeterministicComputeViolation) return Response.json({ code: "deterministic_route_mismatch",
      error: "The original deterministic read cannot change execution lane. Submit a new request." },
      { status: 409, headers: { "Cache-Control": "no-store" } });
    if (err instanceof WorkRecoveryAuthorizationError || err instanceof WorkControlAuthorizationError)
      return Response.json({ error: "Work not found" }, { status: 404 });
    if (err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND" && err.details === "deal_read")
      return Response.json({ code: "READ_UNAVAILABLE", error: "This saved deal answer is unavailable under current permissions." },
        { status: 404, headers: { "Cache-Control": "no-store" } });
    if (err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND") return Response.json({
      code: "ECONOMIC_READ_UNAVAILABLE", error: "The original economic read is unavailable under current source and permissions; request a new read.",
    }, { status: 404, headers: { "Cache-Control": "no-store" } });
    if (err instanceof WorkQueryInProgressError) return Response.json({ workId: err.workId, workInputId: err.workInputId,
      duplicate: true, inProgress: true }, { status: 202, headers: { "Cache-Control": "no-store" } });
    if (err instanceof OperationalQueryReplayUnavailable) return Response.json({ ...err.input,
      error: err.message, retryRequired: true }, { status: 409, headers: { "Cache-Control": "no-store" } });
    if (err instanceof Error && err.name === "PlannerAttemptAlreadyClaimedError" && requestContext && workId) {
      try {
        await assertCurrentEmployeeWorkOwner(requestContext.tenantId, workId, requestContext.employeeId ?? requestContext.userId);
      } catch (authError) {
        if (authError instanceof WorkControlAuthorizationError) return Response.json({ error: "Work not found" }, { status: 404 });
        throw authError;
      }
      return Response.json({ work: await authorizedAggregate(requestContext, workId), duplicate: true }, { status: 202 });
    }
    if (err instanceof WorkTransitionConflictError) {
      // An Objective may already have left recovery after this same request key
      // was accepted. Replay its canonical state instead of encouraging a new
      // retry claim that could schedule duplicate work.
      if (requestContext && workId && attemptKey) {
        const aggregate = await authorizedAggregate(requestContext, workId);
        if (objectiveRecoveryKey(aggregate) === attemptKey) {
          try {
            await assertCurrentEmployeeWorkOwner(requestContext.tenantId, workId, requestContext.employeeId ?? requestContext.userId);
          } catch (authError) {
            if (authError instanceof WorkControlAuthorizationError) return Response.json({ error: "Work not found" }, { status: 404 });
            throw authError;
          }
          return Response.json({ work: aggregate, duplicate: true, activeAttemptKey: attemptKey }, { status: 200 });
        }
      }
      return Response.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof Error && err.message === "Work not found") return Response.json({ error: err.message }, { status: 404 });
    return errorResponse(err);
  }
}
