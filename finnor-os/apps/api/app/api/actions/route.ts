import { composeVisual } from "../../../../../packages/orchestration/src/visual-turn";
import { visualCaption, visualRequest, type VisualRequest } from "../../../../../packages/orchestration/src/local-visual";
import { requireDealResultAccess } from "../../../../../packages/orchestration/src/deal-result-access";
// POST /api/actions — submit a new instruction (voice transcript or text) (§8).

import { SubmitInstructionSchema, type ModelSelectionInput, type SubmitInstruction } from "@finnor/policy-schema";
import { requireContext, errorResponse, enforceRouteRateLimit } from "../../../lib/auth";
import { getOrchestrator } from "../../../lib/orchestrator";
import { missionSummary } from "../../../lib/mission-summary";
import { enforceBatchBackpressure } from "../../../lib/backpressure";
import { requireInteractiveWorkerReady } from "../../../lib/worker-readiness";
import { aiCapacityUnavailable, modelSelectionUnavailable, productionAiCapacityDisabled, unavailableModelResponse } from "../../../lib/ai-capacity";
import { loadEmployeeConversationThread, appendEmployeeConversationMessage, createEmployeeConversationThread, readPrivateSubmission, assertCurrentEmployeeWorkOwner, receiveWork, attachValidatedWorkInputContext, recordWorkInputRoute, recordWorkResponse, readWorkInputResponse, transitionWork, workAggregate, withTenant, workEvents, domainActions, businessEffects, WorkQueryInProgressError, WorkControlAuthorizationError } from "@finnor/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { EconomicReadReplySchema, type EmployeeConversationContext } from "@finnor/shared-types";
import { acceptedInstructionRoute, isStandaloneText, classifyConversationTurn, classifyInstructionRoute, deterministicQueryHash, resolveInstructionRoute, interactionAwareOperationalDecision, interpretOperationalQuery, OperatingInteractionContextError, resolveOperatingInteractionContext } from "@finnor/orchestration";
import { linkEmployeeConversationTurnToWork, persistEmployeeAssistantTurn, prepareEmployeeConversationTurn, previewEmployeeConversationTurn } from "@finnor/orchestration";
import { LLMConversationResponder, resolveCanonicalHumanPrincipal, startWorkObjective } from "@finnor/orchestration";
import { privateWatchText, readPrivateWatches } from "../../../lib/private-watch";
import { isUnboundedWatch, privateWatchDeadline } from "../../../lib/private-watch-deadline";
import { parseDealTurn } from "@finnor/shared-types/src/deal-turn";
import { hydrateEmployeeConversationAnswers } from "../../../../../packages/orchestration/src/conversation-answer-read";
import { bindDealTurn, boundDealQuery } from "../../../../../packages/orchestration/src/deal-turn";
import { workspaceHelp, dealQuestion } from "@finnor/shared-types/src/workspace-questions";
import { arithmeticCorrection, exactArithmeticAnswer } from "../../../../../packages/orchestration/src/exact-arithmetic";
import { isSuppliedEdit } from "../../../../../packages/orchestration/src/conversation-intent";
import { createHash, randomUUID } from "node:crypto";
import { assertEconomicReadReplyAccess, storedEconomicQuery, answerEconomicQuery, economicReadForInput } from "@finnor/orchestration";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { captureComputeReceipt, DeterministicComputeViolation, recordComputeLane, rejectLaneChange, runDeterministicRead, type ComputeReceipt } from "@finnor/tools/provider-budget";
import { getLogger } from "@finnor/tools/logger";

function intakeAuthorityContext(ctx: {
  userId: string;
  employeeId?: string;
  authorityRevision?: number;
  authorityRoles?: string[];
  role: string;
}): Record<string, unknown> {
  if (!ctx.employeeId && ctx.userId.startsWith("system:")) return { principal: ctx.userId, kind: "service" };
  return {
    employeeId: ctx.employeeId ?? null,
    revision: ctx.authorityRevision ?? null,
    roles: ctx.authorityRoles ?? [ctx.role],
    principal: ctx.userId,
  };
}

function statusFromError(error: unknown, fallback = 500): number {
  const status = error && typeof error === "object" && "status" in error ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" && status >= 400 && status <= 599 ? status : fallback;
}

async function recoverableWorkError(
  error: unknown,
  tenantId: string,
  received: { workId: string; workInputId: string; instructionId: string },
  status = statusFromError(error),
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const message = error instanceof Error ? error.message : "Instruction processing failed";
  const failure = { message, recoverable: true, at: new Date().toISOString() };
  // Only a Work that is still at the intake boundary may be failed here. The
  // expected status prevents a late pre-orchestration error from relabelling a
  // Work whose core orchestration already committed progress.
  await transitionWork(tenantId, received.workId, "failed", "intake_pre_orchestration_failed", {
    message,
    recoverable: true,
  }, {
    failure,
    expectedWorkInputId: received.workInputId,
    expectedStatus: "received",
  }).catch(() => undefined);
  return Response.json({
    ...extra,
    error: message,
    recoverable: true,
    workId: received.workId,
    workInputId: received.workInputId,
    instructionId: received.instructionId,
  }, { status });
}

type ProjectionWarning = {
  stage: string;
  code: "projection_persistence_failed" | "projection_missing_on_replay";
};

function reportAncillaryProjectionFailure(warnings: ProjectionWarning[], stage: string, error: unknown): void {
  console.error(`[POST /api/actions] ${stage} projection failed`, error instanceof Error ? error.message : String(error));
  warnings.push({ stage, code: "projection_persistence_failed" });
}

function storedResponse(finalOutcome: unknown): Record<string, unknown> | undefined {
  if (!finalOutcome || typeof finalOutcome !== "object" || Array.isArray(finalOutcome)) return undefined;
  const response = (finalOutcome as { response?: unknown }).response;
  return response && typeof response === "object" && !Array.isArray(response) ? response as Record<string, unknown> : undefined;
}

function aggregateReplay(
  received: { workId: string; workInputId: string; instructionId: string },
  aggregate: Awaited<ReturnType<typeof workAggregate>>,
): Record<string, unknown> | undefined {
  if (!aggregate?.work || typeof aggregate.work !== "object") return undefined;
  const actions = Array.isArray(aggregate.actions) ? aggregate.actions.filter(action => action && typeof action === "object" && action.instructionId === received.instructionId) : [];
  // A Work's current loop/outcome may belong to a later input. Only children
  // carrying this input's instruction identity can support degraded replay.
  if (actions.length === 0) return undefined;
  return {
    planned: actions,
    workId: received.workId,
    workInputId: received.workInputId,
    instructionId: received.instructionId,
    replayDegraded: true,
    projectionWarnings: [{ stage: "response", code: "projection_missing_on_replay" } satisfies ProjectionWarning],
  };
}

function duplicateWithoutReplay(
  received: { workId: string; workInputId: string; instructionId: string },
  status: string,
): Response {
  const terminal = status === "completed" || status === "failed" || status === "cancelled";
  const failed = status === "failed";
  return Response.json({
    error: failed
      ? "Work failed before a replayable response was committed; retry the Work explicitly."
      : terminal
        ? "Work reached a terminal state without a replayable response."
        : "Work is already claimed and has no replayable response yet.",
    recoverable: failed,
    inProgress: !terminal,
    retryRequired: failed,
    workId: received.workId,
    workInputId: received.workInputId,
    instructionId: received.instructionId,
    status,
    duplicate: true,
  }, { status: failed ? 409 : terminal ? 500 : 202 });
}

function assistantText(result: Awaited<ReturnType<ReturnType<typeof getOrchestrator>["handleInstructionResult"]>>): string {
  if (result.answer?.spokenSummary) return result.answer.spokenSummary;
  const clarification = result.actions.find((action) => action.actionType === "clarification_request");
  if (clarification && typeof clarification.payload.question === "string") return clarification.payload.question;
  if (result.objective?.readinessGap) return result.objective.readinessGap;
  if (result.objective?.compute) return missionSummary(result.objective.compute);
  if (result.objective) return "I started durable Work for this objective. I’ll report progress from verified outcomes and ask before any required approval.";
  if (result.query) return "I completed the current-data query. The structured result is linked to this thread.";
  if (result.actions.length > 0) return `I prepared ${result.actions.length} action${result.actions.length === 1 ? "" : "s"} in Work. Nothing is represented as completed unless its execution receipt verifies it.`;
  return "I recorded this turn, but no business action was created.";
}

const computeLanes = { QUERY: "deterministic_read", CONVERSATION: "conversation", ATOMIC_EFFECT: "atomic_effect", OBJECTIVE: "objective" } as const;
const routeToComputeLane = (route: keyof typeof computeLanes) => computeLanes[route];

const privateDraftAndWatch = /^\s*(watch\s+.+?)[.!;]\s*(draft\s+.+?)[.!;]\s*(?:do not|don['’]t) send[.!]?\s*$/isu;

async function submitPrivateTurn(body: SubmitInstruction, ctx: Awaited<ReturnType<typeof requireContext>>, instructionId: string, signal: AbortSignal,
  { needsModel, combined, exactAnswer, visual }: { visual?: VisualRequest; needsModel?: boolean; combined?: { draft: string; watch: string } | null; exactAnswer?: string }) {
  await enforceRouteRateLimit(`intake:${ctx.tenantId}`, Number(process.env.RATE_LIMIT_INTAKE_PER_MINUTE ?? 20));
  const ownerEmployeeId = await resolveCanonicalHumanPrincipal(ctx);
  const key = body.idempotencyKey ?? instructionId;
  const denied = !needsModel ? null : modelSelectionUnavailable(body.modelSelection) ? unavailableModelResponse()
    : productionAiCapacityDisabled() ? Response.json({ error: aiCapacityUnavailable.error, ...aiCapacityUnavailable.detail },
      { status: aiCapacityUnavailable.status }) : null;
  const lookup = () => readPrivateSubmission({ tenantId: ctx.tenantId, ownerEmployeeId, threadId: body.threadId, key });
  // A fresh rejected request must leave no orphan thread. On the normal path
  // the unique user-message insert already detects duplicates.
  const existing = denied ? await lookup() : null;
  if (denied && !existing) return denied;
  const threadId = existing?.threadId ?? body.threadId ?? (await createEmployeeConversationThread({
    tenantId: ctx.tenantId, ownerEmployeeId, originTransportKey: `private-turn:${key}`,
  })).id;
  const turn = { tenantId: ctx.tenantId, ownerEmployeeId, threadId, channel: body.channel };
  const watchBinding = combined && createHash("sha256").update(JSON.stringify([
    body.activeContext?.businessRoot, body.activeContext?.timeContext?.timezone,
  ])).digest("hex");
  const user = existing ? { message: existing.user, duplicate: true } : await appendEmployeeConversationMessage({
    ...(watchBinding ? { resolutionSnapshot: { watchBinding } } : {}),
    ...turn, role: "user", originalText: body.instruction, instructionId,
    idempotencyKey: `user:${key}`, transportSessionId: body.sessionId,
  });
  if (user.message.originalText !== body.instruction || user.message.workId || user.message.channel !== body.channel
      || (combined && user.message.resolutionSnapshot?.watchBinding !== watchBinding)) {
    return Response.json({ error: "This submission key is already in use." }, { status: 409 });
  }
  const acceptedId = user.message.instructionId ?? instructionId;
  const history = existing ?? (user.duplicate ? await lookup() : null);
  const previous = history?.reply;
  if (denied && !previous) return denied;
  let answer;
  let scene = visual?.local;
  try {
    if (previous) {
      answer = { kind: "answer", intent: "conversation", readOnly: true, spokenSummary: previous.originalText,
        display: { title: "CENTROPY", facts: [] }, evidence: [], asOf: previous.createdAt,
        freshness: { status: "unknown", observedAt: previous.createdAt } };
    } else if (visual) {
      scene ??= await composeVisual(body.instruction, ctx, body.modelSelection, signal);
      answer = { kind: "answer", intent: "conversation", readOnly: true,
        spokenSummary: visualCaption(scene), display: { title: "CENTROPY", facts: [] }, evidence: [] };
    } else if (!needsModel) {
      const correction = arithmeticCorrection(body.instruction);
      if (correction) {
        const prior = await loadEmployeeConversationThread({
          tenantId: ctx.tenantId, ownerEmployeeId, threadId, beforeSequence: user.message.sequence, messageLimit: 2,
        });
        const [question, reply] = prior?.messages ?? [];
        const paired = question?.role === "user" && reply?.role === "assistant" && question.instructionId
          && question.instructionId === reply.instructionId && !question.workId && !reply.workId;
        exactAnswer = (paired ? exactArithmeticAnswer(question.originalText, correction) : undefined)
          ?? "Please send the full calculation with the operation you meant.";
      }
      answer = { kind: "answer", intent: "conversation", readOnly: true,
        spokenSummary: exactAnswer ?? workspaceHelp(body.instruction) ?? "I can explain or rewrite text you share. To review a deal or check its evidence, select a deal you can access and tell me what to look at.",
        display: { title: "CENTROPY", facts: [] }, evidence: [] };
    } else {
      answer = await new LLMConversationResponder().answer(combined?.draft ?? body.instruction, ctx, {
        shortTerm: null, longTerm: null, semantic: [], episodic: [], patterns: null,
      }, { channel: body.channel, modelSelection: body.modelSelection, signal, capabilityManifest: [], privateWriting: true });
    }
  } catch (error) {
    if (!needsModel || signal.aborted) throw error;
    if (visual) return Response.json({ error: "I couldn’t compose that visual. Try a smaller set or supply items separated by arrows.",
      code: "visual_unavailable", instructionId: acceptedId, threadId }, { status: 503 });
    return Response.json({ error: "The text model is unavailable. Retry this private turn.",
      code: "private_rewrite_unavailable", instructionId: acceptedId, threadId }, { status: 503 });
  }
  const assistant = previous ? { message: previous, duplicate: true } : await appendEmployeeConversationMessage({
    ...(scene ? { resolutionSnapshot: { visual: scene } } : {}),
    ...turn, role: "assistant", originalText: answer.spokenSummary, instructionId: acceptedId,
    idempotencyKey: `assistant:${acceptedId}`, transportProvenance: { kind: "assistant_response", canonical: true },
  });
  const result = {
    planned: [], conversationOnly: true, instructionId: acceptedId, threadId, assistantMessage: assistant.message,
    answer: { ...answer, spokenSummary: assistant.message.originalText }, projectionWarnings: [],
  };
  if (combined) {
    const deadlineAt = privateWatchDeadline(combined.watch, body.activeContext?.timeContext?.timezone, new Date(user.message.createdAt));
    const inTime = deadlineAt
      ? deadlineAt.getTime() > (assistant.duplicate ? Date.now() : Date.parse(assistant.message.createdAt))
      : isUnboundedWatch(combined.watch);
    const current = async () => (await readPrivateWatches(ctx.tenantId, ownerEmployeeId, [acceptedId])).get(acceptedId);
    let watch = await current();
    if (!watch && !denied && inTime && !history?.hasWatch) {
      try {
        const activeContext = await resolveOperatingInteractionContext({ tenantId: ctx.tenantId, context: body.activeContext, channel: body.channel });
        if (activeContext?.businessRoot) {
          await startWorkObjective(combined.watch + ". Do not send.", ctx, {
            activeContext, channel: body.channel, modelSelection: body.modelSelection, maxActions: 0, idempotencyKey: `private-watch:${acceptedId}`,
            deadlineAt,
          });
        }
      } catch {
        // Only the owner-scoped durable loop can confirm admission.
      }
      watch = await current();
    }
    const status = watch?.status ?? "not_started";
    if (!history?.hasWatch && !denied) await appendEmployeeConversationMessage({
      ...turn, role: "assistant", originalText: privateWatchText(status), instructionId: acceptedId,
      idempotencyKey: `watch:${acceptedId}`, resolutionSnapshot: { kind: "private_watch" },
    });
    Object.assign(result, { watch: watch ?? { status } });
  }
  return Response.json(result, { status: 201, headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(req: Request): Promise<Response> {
  return captureComputeReceipt("actions", compute => {
    getLogger().info({ event: "instruction_compute_receipt", compute });
  }, compute => submit(req, compute));
}

async function submit(req: Request, compute: ComputeReceipt): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    compute.tenantId = ctx.tenantId;
    const body = SubmitInstructionSchema.safeParse(await req.json().catch(() => ({})));
    if (!body.success) {
      // Invalid/unknown intake cannot be proven to be a deterministic read, so it
      // remains in the tighter intake bucket. This preserves the existing abuse
      // boundary while valid classified reads bypass planner-only throttling.
      await enforceRouteRateLimit(`intake:${ctx.tenantId}`, Number(process.env.RATE_LIMIT_INTAKE_PER_MINUTE ?? 20));
      return Response.json(
        { error: body.error.issues.map((i) => i.message).join("; ") },
        { status: 400 },
      );
    }
    const instructionId = body.data.instructionId ?? randomUUID();
    const exactAnswer = !body.data.workId ? exactArithmeticAnswer(body.data.instruction) : undefined;
    if (exactAnswer !== undefined || (!body.data.workId && body.data.threadId && arithmeticCorrection(body.data.instruction))) {
      compute.selectedLane = "deterministic_read";
      recordComputeLane("deterministic_read");
      return await runDeterministicRead(() => submitPrivateTurn(body.data, ctx, instructionId, req.signal, { exactAnswer }));
    }
    let dealTurn = body.data.workId ? null : parseDealTurn(body.data.instruction);
    const root = body.data.activeContext?.businessRoot;
    if (!body.data.workId && !dealTurn && body.data.threadId && root?.entityType === "pe_deal") {
      const followUp = parseDealTurn(body.data.instruction, "closing");
      if (followUp?.formats.length && !followUp.reference) {
        // Only a currently readable, immediately preceding check on this
        // selection supplies a missing subject. The new read still binds it.
        const prior = await loadEmployeeConversationThread({ tenantId: ctx.tenantId,
          ownerEmployeeId: ctx.employeeId ?? ctx.userId, threadId: body.data.threadId, messageLimit: 1 });
        const last = prior && (await hydrateEmployeeConversationAnswers(ctx, prior, req.signal)).messages.at(-1);
        if (last?.closingSnapshot?.dealId === root.entityId && last.workId === prior?.thread.activeWorkId) dealTurn = followUp;
      }
    }
    const visual = !dealTurn && !body.data.workId && body.data.channel === "text" && visualRequest(body.data.instruction);
    if (visual) {
      compute.selectedLane = "conversation";
      recordComputeLane("conversation");
      return await submitPrivateTurn(body.data, ctx, instructionId, req.signal, { visual, needsModel: !visual.local });
    }
    const rewrite = !dealTurn && isSuppliedEdit(body.data.instruction);
    const draftAndWatch = privateDraftAndWatch.exec(body.data.instruction);
    const help = !dealTurn && !rewrite && !draftAndWatch && body.data.activeContext && (classifyConversationTurn(body.data.instruction) === "capability_discovery"
      || /^\s*help[.!?]?\s*$/i.test(body.data.instruction)
      || (workspaceHelp(body.data.instruction) && !dealQuestion(body.data.instruction)));
    if (rewrite || (!body.data.workId && (help || draftAndWatch))) {
      compute.selectedLane = "conversation";
      recordComputeLane("conversation");
      return await submitPrivateTurn(body.data, ctx, instructionId, req.signal, {
        needsModel: rewrite || Boolean(draftAndWatch),
        combined: draftAndWatch && { draft: draftAndWatch[2]!, watch: draftAndWatch[1]! },
      });
    }
    // A new, self-contained text turn has no business scope to look up or persist.
    // Explicit continuations still validate the Work and its references.
    const standaloneText = !body.data.workId && isStandaloneText(body.data.instruction);
    const selectedContext = standaloneText ? undefined : body.data.activeContext;
    const resolveContext = (context: unknown, workId?: string) => resolveOperatingInteractionContext({
      tenantId: ctx.tenantId, context, channel: body.data.channel, workId,
    });
    const resolveBase = async (workId?: string) => {
      const base = await resolveContext(selectedContext, workId);
      return dealTurn ? bindDealTurn(ctx, dealTurn, body.data.instruction, base, body.data.channel, workId) : base;
    };
    const readDecision = (activeContext: Awaited<ReturnType<typeof resolveContext>>) =>
      boundDealQuery(dealTurn, activeContext) ?? interactionAwareOperationalDecision(interpretOperationalQuery(body.data.instruction), activeContext, body.data.instruction);
    const prepareTurn = (activeContext: Awaited<ReturnType<typeof resolveContext>>, id: string, linkedWork?: { workId: string; workInputId: string }, deterministicRead = false) =>
      prepareEmployeeConversationTurn({
        ctx, threadId: body.data.threadId, instruction: body.data.instruction, instructionId: id,
        ...linkedWork, idempotencyKey: body.data.idempotencyKey, channel: body.data.channel,
        transportSessionId: body.data.sessionId, activeContext: activeContext && { ...activeContext },
        deterministicRead,
      });
    const enrichContext = async (activeContext: Awaited<ReturnType<typeof resolveContext>>, { resolution }: Pick<EmployeeConversationContext, "resolution">, workId?: string) => {
      if (dealTurn || standaloneText || resolution.status === "clarification_required" || resolution.resolvedReferences.length === 0) return activeContext;
      // Persist canonical conversation resolution alongside the canvas selection.
      const base = activeContext ?? {
        version: 1 as const, capturedAt: new Date().toISOString(), source: body.data.channel,
        selectedEntities: [], excludedEntities: [],
        surface: { id: "home" as const, route: "/centropy", spatialState: "canvas" as const }, filters: [],
      };
      const excluded = new Set(base.excludedEntities.map((ref) => `${ref.entityType}:${ref.entityId}`));
      const selected = new Map(base.selectedEntities.map((ref) => [`${ref.entityType}:${ref.entityId}`, ref]));
      for (const { entityType, entityId } of resolution.resolvedReferences) {
        if (base.businessRoot?.entityType === entityType && base.businessRoot.entityId === entityId) continue;
        if (!excluded.has(`${entityType}:${entityId}`)) selected.set(`${entityType}:${entityId}`, { entityType, entityId });
      }
      return resolveContext({ ...base, selectedEntities: [...selected.values()] }, workId);
    };
    const classify = async (activeContext: Awaited<ReturnType<typeof resolveContext>>, conversationContext: Pick<EmployeeConversationContext, "exactRecentMessages">, id: string, deterministicOnly = false) => {
      const fastReadDecision = readDecision(activeContext);
      const turn = classifyConversationTurn(body.data.instruction, { conversationContext, instructionId: id });
      const input = { instruction: body.data.instruction, fastReadDecision, activeContext,
        conversational: fastReadDecision.route === "fast_read" && (fastReadDecision.request.intent === "company_revenue" || fastReadDecision.request.intent === "stock_quote")
          ? false : turn !== null, ctx, channel: body.data.channel, instructionId: id, messages: conversationContext.exactRecentMessages,
        deterministicOnly: Boolean(body.data.workId) || turn === "capability_discovery" || productionAiCapacityDisabled(), signal: req.signal };
      if (deterministicOnly) return { fastReadDecision, instructionRouteDecision: classifyInstructionRoute(input) };
      if (fastReadDecision.route === "fast_read") {
        const exact = classifyInstructionRoute(input);
        if (exact.route === "QUERY") return { fastReadDecision, instructionRouteDecision: exact };
      }
      await enforceRouteRateLimit(`intake:${ctx.tenantId}`, Number(process.env.RATE_LIMIT_INTAKE_PER_MINUTE ?? 20));
      const instructionRouteDecision = await resolveInstructionRoute(input);
      return { fastReadDecision, instructionRouteDecision };
    };
    const inspectRoute = async (id: string, workId?: string, deterministicOnly = false) => {
      const baseContext = await resolveBase(workId);
      const preview = await previewEmployeeConversationTurn({
        ctx, threadId: body.data.threadId, instruction: body.data.instruction, instructionId: id,
        workId, activeContext: baseContext && { ...baseContext },
      });
      const activeContext = await enrichContext(baseContext, preview, workId);
      return { baseContext, activeContext, route: await classify(activeContext, preview, id, deterministicOnly) };
    };
    let preflight: {
      baseContext: Awaited<ReturnType<typeof resolveContext>>;
      activeContext: Awaited<ReturnType<typeof resolveContext>>;
      route: Awaited<ReturnType<typeof classify>>;
    } | undefined;
    let modelSelection: ModelSelectionInput | undefined;
    const selection = body.data.modelSelection;
    if (selection && selection !== "auto") {
      const workId = body.data.workId;
      if (workId) await assertCurrentEmployeeWorkOwner(ctx.tenantId, workId, ctx.employeeId ?? ctx.userId);
      const unavailable = modelSelectionUnavailable(selection);
      try {
        preflight = await inspectRoute(instructionId, workId, true);
        compute.selectedLane = routeToComputeLane(preflight.route.instructionRouteDecision.route);
      } catch (error) {
        // An available selection can still be accepted for recovery if enrichment fails.
        if (unavailable) throw error;
      }
      if (preflight?.route.instructionRouteDecision.route !== "QUERY") {
        if (unavailable) {
          await enforceRouteRateLimit(`intake:${ctx.tenantId}`, Number(process.env.RATE_LIMIT_INTAKE_PER_MINUTE ?? 20));
          return unavailableModelResponse();
        }
        modelSelection = selection;
      }
    }
    const received = await receiveWork({
      tenantId: ctx.tenantId,
      instruction: body.data.instruction,
      channel: body.data.channel,
      sessionId: body.data.sessionId,
      instructionId,
      workId: body.data.workId,
      userId: ctx.employeeId ?? ctx.userId,
      requireCurrentEmployeeOwner: Boolean(body.data.workId),
      idempotencyKey: body.data.idempotencyKey,
      modelSelection,
      // The request context is structurally schema-validated above, but its
      // tenant ownership is only established by resolveOperatingInteractionContext.
      // Do not persist it on the initial claim before that check succeeds.
      activeContext: undefined,
      authorityContext: intakeAuthorityContext(ctx),
    });
    compute.work = { workId: received.workId, workInputId: received.workInputId, instructionId: received.instructionId };
    if (received.duplicate) {
      compute.selectedLane = "replay";
      recordComputeLane("replay");
      compute.workerStarted = false;
      // A duplicate is already a durable claim. Replay its stored response (or a
      // bounded aggregate fallback) before context, conversation, classification,
      // rate limiting, or any other fallible/mutating enrichment can run again.
      let aggregate: Awaited<ReturnType<typeof workAggregate>> = null;
      const owned = await readWorkInputResponse({ tenantId: ctx.tenantId, userId: ctx.userId,
        workId: received.workId, workInputId: received.workInputId });
      const financial = owned.queryExecutions.length > 0 || economicReadForInput(owned.input.instructionText) !== null
        || /^Typed operational query:\s*(?:company_revenue|stock_quote)\b/.test(owned.input.instructionText);
      let replay = storedResponse(received.finalOutcome) ?? storedResponse({ response: owned.response });
      if (financial) {
        const query = storedEconomicQuery(owned.response);
        if (owned.response && !query) return Response.json({ code: "ECONOMIC_READ_UNAVAILABLE",
          error: "The complete original financial reply is unavailable." }, { status: 404, headers: { "Cache-Control": "no-store" } });
        if (query) {
          // A strict canonical reply is complete by design, not a lost HTTP
          // envelope. Only a real recorded ancillary failure degrades its replay.
          const canonical = EconomicReadReplySchema.safeParse(owned.response).success;
          const [warning] = await withTenant(ctx.tenantId, db => db.select({ id: workEvents.id }).from(workEvents).where(and(
            eq(workEvents.tenantId, ctx.tenantId), eq(workEvents.workId, received.workId),
            eq(workEvents.eventType, "economic_read_projection_degraded"),
            sql`${workEvents.payload}->>'workInputId'=${received.workInputId}`)).limit(1));
          replay = { ...replay, planned: [], query, answer: answerEconomicQuery(query),
            workId: received.workId, workInputId: received.workInputId, instructionId: received.instructionId,
            ...(warning || !canonical && (!replay || !("planned" in replay)) ? { replayDegraded: true,
              projectionWarnings: [{ stage: "response", code: warning ? "projection_persistence_failed" : "projection_missing_on_replay" }] } : {}) };
        }
      }
      if (!replay && !financial) {
        aggregate = await workAggregate(ctx.tenantId, received.workId).catch(() => null);
        replay = aggregateReplay(received, aggregate);
      }
      if (!replay) {
        const aggregateStatus = aggregate?.work && typeof aggregate.work === "object" && typeof (aggregate.work as { status?: unknown }).status === "string"
          ? (aggregate.work as { status: string }).status
          : received.status;
        return duplicateWithoutReplay(received, aggregateStatus);
      }
      if (financial) compute.reuse = "checking";
      const authorizeReplay = () => assertEconomicReadReplyAccess(ctx, replay, received);
      try {
        await requireDealResultAccess(ctx, { ...received, query: replay.query });
        if (financial) await runDeterministicRead(authorizeReplay);
        else await authorizeReplay();
      }
      catch (error) {
        if (financial) compute.reuse = "denied";
        if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND")
          return Response.json(financial
            ? { code: "ECONOMIC_READ_UNAVAILABLE", error: "The economic read is unavailable under current source and permissions. Request a new read." }
            : { code: "READ_UNAVAILABLE", error: "This saved answer is unavailable under current permissions." },
            { status: 404, headers: { "Cache-Control": "no-store" } });
        throw error;
      }
      if (financial) {
        compute.reuse = "hit";
        compute.resultId = storedEconomicQuery(owned.response)?.metadata.queryId ?? null;
      }
      const replayResponse = {
        ...replay,
        // The aggregate's latest outcome may belong to a different input.
        work: { id: received.workId, status: aggregate?.work?.status ?? received.status },
        duplicate: true,
      };
      const replayQuery = (replayResponse as Record<string, unknown>).query as { metadata?: { durationMs?: number } } | undefined;
      return Response.json(replayResponse, {
        status: received.status === "completed" || received.status === "failed" || received.status === "cancelled" ? 200 : 202,
        headers: { "Cache-Control": "no-store", ...(replayQuery?.metadata?.durationMs === undefined ? {}
          : { "Server-Timing": `query;dur=${Number(replayQuery.metadata.durationMs).toFixed(1)}` }) },
      });
    }
    let activeContext: Awaited<ReturnType<typeof resolveContext>>;
    let preclassifiedRoute: Awaited<ReturnType<typeof classify>> | undefined;
    let prepared;
    try {
      const baseContext = preflight ? preflight.baseContext : await resolveBase(received.workId);
      let deterministicRead = false;
      if (preflight) {
        activeContext = preflight.activeContext;
        if (preflight.route.instructionRouteDecision.route === "QUERY") {
          preclassifiedRoute = preflight.route;
          deterministicRead = true;
          compute.selectedLane = routeToComputeLane("QUERY");
        }
      } else {
        const preview = await previewEmployeeConversationTurn({
          ctx, threadId: body.data.threadId, instruction: body.data.instruction, instructionId: received.instructionId,
          workId: received.workId, activeContext: baseContext && { ...baseContext },
        });
        activeContext = await enrichContext(baseContext, preview, received.workId);
        const fastCandidate = readDecision(activeContext);
        if (fastCandidate.route === "fast_read") {
          const candidateRoute = await classify(activeContext, preview, received.instructionId, true);
          if (candidateRoute.instructionRouteDecision.route === "QUERY") {
            preclassifiedRoute = candidateRoute;
            deterministicRead = true;
            compute.selectedLane = routeToComputeLane("QUERY");
          }
        }
      }
      const linkedWork = body.data.workId ? { workId: received.workId, workInputId: received.workInputId } : undefined;
      const prepare = () => prepareTurn(baseContext, received.instructionId, linkedWork, deterministicRead);
      prepared = deterministicRead ? await runDeterministicRead(prepare) : await prepare();
    } catch (error) {
      if (error instanceof OperatingInteractionContextError) {
        return await recoverableWorkError(error, ctx.tenantId, received, error.status, { code: error.code });
      }
      if (error instanceof DeterministicComputeViolation) {
        return await recoverableWorkError(error, ctx.tenantId, received, 409, { code: "deterministic_route_mismatch" });
      }
      const message = error instanceof Error ? error.message : "conversation_context_failed";
      const status = message === "conversation_thread_not_found" ? 404 : message.startsWith("canonical_human_principal") ? 403 : 500;
      return await recoverableWorkError(error, ctx.tenantId, received, status);
    }
    const humanCtx = { ...ctx, userId: prepared.employeeId, employeeId: prepared.employeeId };
    const projectionWarnings: ProjectionWarning[] = [];
    if (activeContext) {
      try {
        await attachValidatedWorkInputContext({
          tenantId: ctx.tenantId,
          workId: received.workId,
          workInputId: received.workInputId,
          context: activeContext,
        });
      } catch (error) {
        return await recoverableWorkError(error, ctx.tenantId, received);
      }
    }
    let fastReadDecision;
    let instructionRouteDecision;
    try {
      // Classify once before planner-only gates. Authentication and the generic
      // authenticated-route limiter already ran in requireContext; this tighter
      // intake bucket and batch backpressure are reserved for planner work.
      ({ fastReadDecision, instructionRouteDecision } = preclassifiedRoute
        ?? await classify(activeContext, prepared.context, received.instructionId));
      compute.selectedLane = routeToComputeLane(instructionRouteDecision.route);
    } catch (error) {
      return await recoverableWorkError(error, ctx.tenantId, received);
    }
    const requiresModel = instructionRouteDecision.route !== "QUERY";
    if (productionAiCapacityDisabled() && requiresModel) {
      return recoverableWorkError(
        new Error(aiCapacityUnavailable.error),
        ctx.tenantId, received, aiCapacityUnavailable.status, aiCapacityUnavailable.detail,
      );
    }
    if (body.data.reviewBeforeExecution && instructionRouteDecision.route === "OBJECTIVE") {
      return recoverableWorkError(
        new Error("Exact-effect review is not available for a long-running objective."),
        ctx.tenantId,
        received,
        409,
        { code: "objective_review_unavailable" },
      );
    }
    try {
      await recordWorkInputRoute({
        tenantId: ctx.tenantId, workId: received.workId, workInputId: received.workInputId, status: received.status,
        decision: acceptedInstructionRoute(instructionRouteDecision, body.data.reviewBeforeExecution),
      });
    } catch (error) {
      return await recoverableWorkError(error, ctx.tenantId, received);
    }
    if (instructionRouteDecision.route === "OBJECTIVE" || instructionRouteDecision.route === "ATOMIC_EFFECT") {
      try {
        await requireInteractiveWorkerReady();
      } catch (error) {
        return await recoverableWorkError(error, ctx.tenantId, received, 503, { code: "worker_fleet_unavailable" });
      }
    }
    if (instructionRouteDecision.route !== "CONVERSATION" || body.data.workId) try {
      await linkEmployeeConversationTurnToWork({
        tenantId: ctx.tenantId,
        employeeId: prepared.employeeId,
        threadId: prepared.threadId,
        userMessageId: prepared.userMessage.id,
        workId: received.workId,
        workInputId: received.workInputId,
      });
    } catch (error) {
      reportAncillaryProjectionFailure(projectionWarnings, "user-turn link", error);
    }
    let result: Awaited<ReturnType<ReturnType<typeof getOrchestrator>["handleInstructionResult"]>>;
    try {
      if (instructionRouteDecision.route === "ATOMIC_EFFECT" || instructionRouteDecision.route === "CONVERSATION") {
        // This Work is already durably accepted. Pressure may affect the worker or
        // governed provider schedule, but it must never turn into a 429/drop here.
        await enforceBatchBackpressure({
          tenantId: ctx.tenantId,
          workloadClass: "INTERACTIVE",
          phase: "after_acceptance",
          obligationKind: "required",
        });
      }
      const handle = () => getOrchestrator().handleInstructionResult(body.data.instruction, humanCtx, {
        sessionId: body.data.sessionId,
        instructionId: received.instructionId,
        workId: received.workId,
        workInputId: received.workInputId,
        idempotencyKey: body.data.idempotencyKey,
        channel: body.data.channel,
        modelSelection: requiresModel ? (modelSelection ?? body.data.modelSelection) : undefined,
        reviewBeforeExecution: body.data.reviewBeforeExecution,
        activeContext,
        conversationContext: prepared.context,
        fastReadDecision,
        instructionRouteDecision,
        skipFastReadClassification: true,
      });
      result = requiresModel ? await handle() : await runDeterministicRead(async () => {
        recordComputeLane("deterministic_read");
        compute.workerStarted = false;
        const direct = await handle();
        if (!direct.query || direct.actions.length || direct.objective) rejectLaneChange();
        return direct;
      });
      compute.resultId = result.query?.metadata.queryId ?? result.objective?.objectiveLoopId ?? null;
      compute.durableSubmitted = Boolean(result.objective);
    } catch (err) {
      if (err instanceof WorkQueryInProgressError) return Response.json({ error: err.message, workId: received.workId,
        workInputId: received.workInputId, instructionId: received.instructionId, duplicate: true, inProgress: true },
        { status: 202, headers: { "Cache-Control": "no-store" } });
      const financial = fastReadDecision.route === "fast_read" && (fastReadDecision.request.intent === "company_revenue" || fastReadDecision.request.intent === "stock_quote");
      const message = financial ? "The original economic read could not be completed; retry its original Work explicitly."
        : err instanceof Error ? err.message : "Instruction processing failed";
      const timeout = /\b(?:timeout|timed out|deadline|aborted?)\b/i.test(message) || (err instanceof Error && err.name === "AbortError");
      const failedWork = await workAggregate(ctx.tenantId, received.workId).catch(() => null);
      if ((failedWork?.work as { status?: string } | undefined)?.status !== "failed") {
        await transitionWork(ctx.tenantId, received.workId, "failed", "intake_processing_failed", {
          message,
          recoverable: true,
          ...(!requiresModel && fastReadDecision.route === "fast_read" ? {
            workInputId: received.workInputId,
            deterministicRequestHash: deterministicQueryHash(fastReadDecision.request),
            authorityRevision: ctx.authorityRevision,
          } : {}),
        }, { failure: { message, recoverable: true, at: new Date().toISOString() }, expectedWorkInputId: received.workInputId }).catch(() => undefined);
      }
      return Response.json({
        error: message,
        ...(err instanceof DeterministicComputeViolation ? { code: "deterministic_route_mismatch" } : {}),
        recoverable: true,
        workId: received.workId,
        workInputId: received.workInputId,
        instructionId: received.instructionId,
      }, { status: err instanceof DeterministicComputeViolation ? 409 : financial && err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND" ? 404 : timeout ? 504 : statusFromError(err),
        headers: financial ? { "Cache-Control": "no-store" } : undefined });
    }

    // Core orchestration has committed its own durable truth above. Assistant
    // messages, conversation links, and the exact response replay are ancillary
    // projections: a failure in one must be visible in logs but cannot turn a
    // successful Work into an HTTP/core failure or relabel it failed.
    const preparedEffects = body.data.reviewBeforeExecution && result.actions.length ? await withTenant(ctx.tenantId, async (db) => {
      const actionIds = result.actions.map((action) => action.id);
      const [actionRows, effectRows] = await Promise.all([
        db.select({ id: domainActions.id, actionType: domainActions.actionType, status: domainActions.status, summary: domainActions.summary, businessEffectId: domainActions.businessEffectId })
          .from(domainActions).where(and(eq(domainActions.tenantId, ctx.tenantId), inArray(domainActions.id, actionIds))),
        db.select({ id: businessEffects.id, domainActionId: businessEffects.domainActionId, semanticHash: businessEffects.semanticHash, effect: businessEffects.effect })
          .from(businessEffects).where(and(eq(businessEffects.tenantId, ctx.tenantId), inArray(businessEffects.domainActionId, actionIds))),
      ]);
      const actionById = new Map(actionRows.map((action) => [action.id, action]));
      const effectByActionId = new Map(effectRows.flatMap((effect) => effect.domainActionId ? [[effect.domainActionId, effect] as const] : []));
      return actionIds.map((id) => {
        const action = actionById.get(id);
        const effect = effectByActionId.get(id);
        return { actionId: id, actionType: action?.actionType ?? null, status: action?.status ?? "unavailable", summary: action?.summary ?? null,
          businessEffectId: effect?.id ?? null, semanticHash: effect?.semanticHash ?? null, businessEffect: effect?.effect ?? null };
      });
    }) : undefined;
    const conversationOnly = instructionRouteDecision.route === "CONVERSATION" && !body.data.workId
      && result.answer?.intent === "conversation" && !result.answer.analysis && !result.answer.documentReviewReceipt
      && !result.query && !result.objective && result.actions.length === 0;
    const response = {
      planned: result.actions,
      ...(conversationOnly ? { conversationOnly: true } : {}),
      ...(preparedEffects ? { prepared: preparedEffects } : {}),
      ...(result.answer ? { answer: result.answer } : {}),
      ...(result.query ? { query: result.query } : {}),
      ...(result.objective ? { objective: result.objective } : {}),
      workId: received.workId,
      workInputId: received.workInputId,
      instructionId: received.instructionId,
      threadId: prepared.threadId,
      projectionWarnings,
    };
    const responseText = assistantText(result);
    const financialResult = result.query?.request.intent === "company_revenue" || result.query?.request.intent === "stock_quote";
    const projectionError = (error: unknown) => financialResult ? new Error("Ancillary financial read projection failed") : error;
    const outcomeRefs: Array<Record<string, unknown>> = conversationOnly ? [
      { kind: "conversation_answer" },
    ] : [
      { kind: "work", id: received.workId },
      { kind: "work_input", id: received.workInputId },
      ...result.actions.map((action) => ({ kind: "domain_action", id: action.id, status: action.status })),
      ...(result.objective ? [{ kind: "objective_loop", id: result.objective.objectiveLoopId, state: result.objective.state }] : []),
      ...(result.query ? [{ kind: "work_query", intent: result.query.request.intent, asOf: result.query.result.asOf }] : []),
    ];
    const referenceText = conversationOnly ? "This reply is unavailable under current access." : `Outcome recorded for Work ${received.workId} (input ${received.workInputId}); ${outcomeRefs.length} reference(s). Financial detail is available after a current authorization check.`;
    try {
      const assistantMessage = await persistEmployeeAssistantTurn({
        tenantId: ctx.tenantId,
        employeeId: prepared.employeeId,
        threadId: prepared.threadId,
        instructionId: received.instructionId,
        channel: body.data.channel,
        text: responseText,
        workId: received.workId,
        workInputId: received.workInputId,
        outcomeRefs,
        referenceText,
        linkWork: !conversationOnly,
      });
      Object.assign(response, { assistantMessage: conversationOnly
        ? { ...assistantMessage, workId: null, workInputId: null, outcomeRefs: [] }
        : assistantMessage });
    } catch (error) {
      reportAncillaryProjectionFailure(projectionWarnings, "assistant message", projectionError(error));
    }
    if (!conversationOnly) try {
      await linkEmployeeConversationTurnToWork({
        tenantId: ctx.tenantId,
        employeeId: prepared.employeeId,
        threadId: prepared.threadId,
        userMessageId: prepared.userMessage.id,
        workId: received.workId,
        workInputId: received.workInputId,
        ...(result.objective ? { objectiveLoopId: result.objective.objectiveLoopId } : {}),
      });
    } catch (error) {
      reportAncillaryProjectionFailure(projectionWarnings, "objective link", projectionError(error));
    }
    try {
      await recordWorkResponse({ tenantId: ctx.tenantId, workId: received.workId, workInputId: received.workInputId, userId: ctx.employeeId ?? ctx.userId }, response);
    } catch (error) {
      reportAncillaryProjectionFailure(projectionWarnings, "response", projectionError(error));
      if (financialResult) await transitionWork(ctx.tenantId, received.workId, "completed", "economic_read_projection_degraded",
        { workInputId: received.workInputId, stage: "response", code: "projection_persistence_failed" },
        { expectedWorkInputId: received.workInputId, expectedStatus: "completed" }).catch(() => undefined);
    }
    return Response.json(response, {
      status: result.objective ? 202 : 201,
      headers: result.query ? { "Server-Timing": `query;dur=${result.query.metadata.durationMs.toFixed(1)}`,
        ...(financialResult ? { "Cache-Control": "no-store" } : {}) } : undefined,
    });
  } catch (err) {
    if (err instanceof WorkControlAuthorizationError) return Response.json({ error: "Work not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    if (err instanceof OperatingInteractionContextError) return Response.json({ error: err.message, code: err.code }, { status: err.status });
    if (err instanceof Error && err.message === "conversation_thread_not_found") return Response.json({ error: err.message }, { status: 404 });
    if (err instanceof Error && err.message.startsWith("canonical_human_principal")) return Response.json({ error: err.message }, { status: 403 });
    return errorResponse(err);
  }
}
