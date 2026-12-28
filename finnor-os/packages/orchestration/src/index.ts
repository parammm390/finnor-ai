import { boundDealQuery } from "./deal-turn";
import { parseDealTurn } from "@finnor/shared-types/src/deal-turn";
import { requestsMonitoring, requestsProfitMandate } from "./delegated-work";
import { currentMissionCompute, type MissionComputeReader } from "./mission-compute";
export * from "./compute-admission";
export * from "./mission-compute";
import { plannerMission } from "./mission-memory";
import { objectiveConversationMemory } from "./planner-memory";
import { bindWorkInputConversation, loadWorkInputConversation } from "./conversation-memory";
// Orchestration core (§9): Planner → confirmation gate → Executor → Reflection.
// This module is the single entry point the API, webhooks, and workers all use.

import { isDeepStrictEqual } from "node:util";
import {
  RetiredVerticalError,
  EconomicReadRequestSchema,
  isRetiredWaterAction,
  type DomainAction,
  type DomainPolicy,
  type TenantContext,
  type ExecutionResult,
  type BusinessEffectSet,
  type MemorySnapshot,
  type OperatingContext,
  type OperatingInteractionContext,
  type EmployeeConversationContext,
  type Role,
} from "@finnor/shared-types";
import {
  MAX_HIGH_EGRESS_ROWS,
  withTenant, domainActions, domainPolicies, domainPolicyRevisions, actionLog,
  decisionReceipts, planRepairs, enqueueJob, receiveWork, recordWorkResponse, readWorkInputResponse, transitionWork, WorkQueryInProgressError,
  beginWorkPlannerAttempt, finishWorkPlannerAttempt, latestWorkInput, latestRoutedWorkInput, reconcileWorkStatus,
  transactionClient,
  canReadEmployeeWork,
  recordRejectedWorkPlan, activeWorkPlanRevision,
  authorityStates,
  workObjectiveSteps,
  workPlanRevisions,
  businessEffects,
  resolveTenantVertical,
  ExactWorkIntakeConflict,
  type ReceivedWork,
} from "@finnor/db";
import { appendEpisode, appendShortTerm } from "@finnor/memory";
import { createDefaultRegistry, type ToolRegistry } from "@finnor/tools";
import { recordComputeLane, rejectLaneChange, runDeterministicRead } from "@finnor/tools/provider-budget";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { LLMPlanner, type Planner, type PlanningResult } from "./planner";
import { selectAndMaterializePlan } from "./plan-runtime";
import { GatedExecutor, type Executor } from "./executor";
import { OutcomeReflection, type Reflection } from "./reflection";
import { createDefaultPluginRegistry, planningCapabilitiesForVertical, PluginRegistry } from "./plugin-registry";
import { resolveProvider, resolveProviderForPurpose, type LLMModelSelection } from "./llm";
import { AllowlistExecutor } from "./graph/allowlist-executor";
import { LangGraphExecutor } from "./graph/executor";
import { buildGateGraph } from "./graph/build-graph";
import { getCheckpointer } from "./graph/checkpointer";
import { ensureSecretsLoaded, redactStructured, redactText } from "@finnor/security";
import { isPlanActionReady, planIdForAction, readyPlanActions, recordPredictionDiff } from "./plan-dag";
import { plannerMemoryEnabled } from "./planner-memory";
import { createInstructionTraceAnswerEnvelope, createInstructionTraceResultEnvelope, ensureInstructionSession, emitInstructionEvent, isInstructionCancelled, isReadOnlyAnswerAction, publishInstructionAnswer } from "./instruction-trace";
import {
  defaultFastReadOnlyRouter,
  deterministicQueryHash,
  interpretOperationalQuery,
  type AnswerEnvelope,
  type FastReadOnlyRouter,
  type OperationalQueryDecision,
  type OperationalQueryExecution,
  type OperationalQueryRequest,
} from "./fast-read-lane";
import { classifyConversationTurn, isConversationalTurn, LLMConversationResponder, type ConversationResponder } from "./conversation";
import { isStandaloneText, isDocumentFinancialReviewQuestion, isSuppliedAnalysisQuestion } from "./conversation-intent";
import { requiresTypedConfirmation } from "../../../scripts/release/action-hardening-spec";
import { assembleOperatingContext } from "./operating-context";
import { interactionAwareOperationalDecision, interactionBusinessRoot, resolveOperatingInteractionContext, validateInteractionBusinessScope } from "./interaction-context";
import { ApprovalBasisChangedError, employeeAuthoritySnapshot, evaluateActionApproval, evaluateAuthority, finalizeApprovalAuthorityTx, revalidateActionExecution } from "@finnor/authority";
import { queryAuthorityRequest } from "./authority-runtime";
import { economicReadInput, economicReadForInput } from "./economic-read-intake";
import { assertEconomicReadReplyAccess, storedEconomicQuery } from "./economic-read-replay";
import { isConsequentialAction } from "./compiler";
import { delegatedEffectViolationTx, isDelegatedTestAction } from "./delegated-test-effects";
import {
  ActionCancellationConflictError,
  assertActionNotCancelledTx,
  authorizeActionExecution,
  authorizeActionExecutionTx,
} from "./runtime-bridge";
import {
  controlWorkObjective,
  workExecutionContext,
  ObjectiveLoopRuntime,
  resumeObjectiveForAction,
  startWorkObjective,
  type ObjectiveDecisionPlanner,
  type StartObjectiveOptions,
} from "./objective-loop";
import { acceptedInstructionRoute, resolveInstructionRoute, finalizeInstructionRouteFromPlan, type InstructionRouteDecision } from "./instruction-routing";
import { answerCanonicalAnalysis, isCanonicalAnalysisRead } from "./canonical-analysis";
import { interpretPrivateEquityQuestion } from "../../private-equity/src/operational-queries";
import { isOriginalWorkObservation } from "./project-z/z0-convergence/semantics";
import { observeOriginalWork } from "./project-z/z0-convergence/original-work-observation";
export { ConvergedInstitutionRuntime } from "./project-z/z0-convergence";
import { OrganizationTransformationError } from "../../private-equity/src/organization-transformation/contracts";

export * from "./llm";
export * from "./planner";
export * from "./plan-runtime";
export * from "./plan-progress";
export * from "./orchestration-protocol";
export * from "./orchestration-kernel";
export * from "./compiler";
export * from "./executor";
export * from "./reflection";
export * from "./plugin-registry";
export * from "./voice";
export * from "./critic";
export * from "./learning";
export * from "./tiering";
export * from "./graph/allowlist-executor";
export * from "./graph/executor";
export * from "./graph/build-graph";
export * from "./graph/checkpointer";
export * from "./graph/state";
export * from "./plan-dag";
export * from "./planning-health";
export * from "./planner-memory";
export * from "./policy-simulation";
export * from "./instruction-trace";
export * from "./fast-read-lane";
export * from "./economic-read-intake";
export * from "./economic-query-answer";
export * from "./economic-read-replay";
export * from "./conversation";
export { isStandaloneText } from "./conversation-intent";
export * from "./authority-runtime";
export * from "./objective-loop";
export { readObjectiveEconomicQueryReply } from "./objective-economic-reads";
export * from "./operating-context";
export * from "./research-context";
export * from "./event-waits";
export * from "./interaction-context";
export * from "./interaction-targeting";
export * from "./runtime-bridge";
export * from "./durable-execution";
export * from "./instruction-routing";
export * from "./objective-success";
export * from "./external-observation";
export * from "./conversation-kernel";
export * from "./conversation-answer-read";
export * from "./outcome-packs";
export * from "./installation-templates";
export * from "./autonomy";
export * from "./operational-query-runtime";
export * from "./workforce-runtime";
export * from "./workforce-learning";

const EXTERNAL_RESEARCH_ACTION_TYPES = new Set(["search_web"]);

export interface InstructionResult {
  actions: DomainAction[];
  answer?: AnswerEnvelope;
  query?: OperationalQueryExecution;
  workId?: string;
  workInputId?: string;
  instructionId?: string;
  objective?: { objectiveLoopId: string; state: string; route: "OBJECTIVE"; readinessGap?: string;
    compute?: NonNullable<Awaited<ReturnType<typeof currentMissionCompute>>> };
}

export interface InstructionOptions {
  sessionId?: string;
  instructionId?: string;
  workId?: string;
  workInputId?: string;
  idempotencyKey?: string;
  /** Optional deterministic key for the durable work_query_executions receipt. */
  executionKey?: string;
  plannerAttemptKey?: string;
  activeContext?: OperatingInteractionContext | Record<string, unknown>;
  conversationContext?: EmployeeConversationContext;
  channel?: "voice" | "text" | "console";
  /** Optional allowlisted model preference from the frontend picker. */
  modelSelection?: LLMModelSelection;
  /** Persist a review gate for every consequential node in this PlanGraph. */
  reviewBeforeExecution?: boolean;
  signal?: AbortSignal;
  deadlineAt?: number;
  deadlineMs?: number;
  /** Set by an API boundary that already performed the pure read classification. */
  fastReadDecision?: OperationalQueryDecision;
  expectedDeterministicRequestHash?: string;
  /** Skip the legacy router classification entirely after a planner decision. */
  skipFastReadClassification?: boolean;
  /** Set by an intake boundary that already applied the one execution-model policy. */
  instructionRouteDecision?: InstructionRouteDecision;
}

export interface OperationalQueryOptions {
  workInputId?: string;
  sessionId?: string;
  instructionId?: string;
  workId?: string;
  idempotencyKey?: string;
  executionKey?: string;
  activeContext?: OperatingInteractionContext | Record<string, unknown>;
  channel?: "voice" | "text" | "console";
}

export interface OperationalQueryRun extends OperationalQueryExecution {
  workId: string;
  workInputId: string;
  instructionId: string;
  duplicate?: boolean;
  answer?: AnswerEnvelope;
}

export class OperationalQueryReplayUnavailable extends Error {
  constructor(public readonly input: Pick<ReceivedWork, "workId" | "workInputId" | "instructionId" | "status">) {
    super("The query input is already claimed, but its exact reply is unavailable. Inspect its Work before requesting a new read.");
    this.name = "OperationalQueryReplayUnavailable";
  }
}

export interface Orchestrator {
  handleInstruction(
    instruction: string,
    ctx: TenantContext,
    opts?: InstructionOptions,
  ): Promise<DomainAction[]>;
  handleInstructionResult(
    instruction: string,
    ctx: TenantContext,
    opts?: InstructionOptions,
  ): Promise<InstructionResult>;
  runAction(actionId: string, tenantId: string): Promise<ExecutionResult>;
  repairPlanAfterTerminalFailure(tenantId: string, domainActionId: string, workflowStepId: string): Promise<void>;
}

/** A policy row is required for execution; absent one, a safe default gates everything. */
export function defaultPolicy(tenantId: string, actionType: string): DomainPolicy {
  return {
    id: "00000000-0000-4000-8000-00000000dead",
    tenantId,
    actionType,
    policy: {},
    // Default-deny posture: no configured policy → always require a human.
    requiresConfirmation: true,
    confirmationTemplate: null,
    // No real row exists — version 0 marks this as never having been a stored policy
    // (real rows start at 1, migration 0023's default), so a receipt citing version 0
    // is honestly distinguishable from one that cites an actual configured policy.
    version: 0,
  };
}

async function rememberAnswerTurn(
  instruction: string,
  answer: AnswerEnvelope,
  ctx: TenantContext,
  opts: InstructionOptions,
): Promise<void> {
  if (!opts.sessionId || !ctx.employeeId) return;
  const turn = {
    instruction,
    answer: {
      intent: answer.intent,
      title: answer.display.title,
      evidence: answer.evidence.slice(0, 5).map(({ source, ref }) => ({ source, ref })),
    },
    actions: [],
    at: new Date().toISOString(),
  };
  await appendShortTerm(ctx.tenantId, ctx.employeeId, opts.sessionId, turn).catch(() => undefined);
}

function workFailure(error: unknown, fallback: string): Record<string, unknown> & { message: string; timeout: boolean } {
  const message = error instanceof Error ? error.message : fallback;
  const name = error instanceof Error ? error.name : "Error";
  const timeout = name === "AbortError" || /\b(?:timeout|timed out|deadline|aborted?)\b/i.test(message);
  return { message, name, timeout, recoverable: true, at: new Date().toISOString() };
}

function canonicalPayload(value: unknown): string {
  // Match PostgreSQL jsonb/JSON.stringify semantics exactly: undefined object
  // properties are omitted and undefined array members become null. Several legacy
  // deterministic actions intentionally pass optional properties as undefined.
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => entry === undefined ? "null" : canonicalPayload(entry)).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).filter((key) => row[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalPayload(row[key])}`).join(",")}}`;
}

export class PlannerAttemptAlreadyClaimedError extends Error {
  constructor(readonly workId: string, readonly attemptId: string) {
    super(`Planner attempt ${attemptId} for Work ${workId} is already claimed`);
    this.name = "PlannerAttemptAlreadyClaimedError";
  }
}

function requireFreshPlannerAttempt(workId: string, attempt: { id: string; claimed: boolean }): void {
  if (!attempt.claimed) throw new PlannerAttemptAlreadyClaimedError(workId, attempt.id);
}

async function authorityContextForWork(ctx: TenantContext): Promise<Record<string, unknown>> {
  if (!ctx.employeeId) return { principal: ctx.userId, kind: "service" };
  const snapshot = await employeeAuthoritySnapshot(ctx);
  return { employeeId: snapshot.employeeId, revision: snapshot.revision, roles: snapshot.roles };
}

function intakeAuthorityContext(ctx: TenantContext): Record<string, unknown> {
  if (!ctx.employeeId && ctx.userId.startsWith("system:")) return { principal: ctx.userId, kind: "service" };
  return {
    employeeId: ctx.employeeId ?? null,
    revision: ctx.authorityRevision ?? null,
    roles: ctx.authorityRoles ?? [ctx.role],
    principal: ctx.userId,
  };
}

export class FinnorOrchestrator implements Orchestrator {
  readonly plugins: PluginRegistry;
  readonly tools: ToolRegistry;
  readonly planner: Planner;
  readonly executor: Executor;
  readonly reflection: Reflection;
  readonly fastReadOnlyRouter: FastReadOnlyRouter;
  readonly conversationResponder: ConversationResponder;

  constructor(deps?: {
    plugins?: PluginRegistry;
    tools?: ToolRegistry;
    planner?: Planner;
    executor?: Executor;
    reflection?: Reflection;
    fastReadOnlyRouter?: FastReadOnlyRouter;
    conversationResponder?: ConversationResponder;
    objectiveDecisionPlanner?: ObjectiveDecisionPlanner;
    missionComputeReader?: MissionComputeReader;
  }) {
    this.missionComputeReader = deps?.missionComputeReader;
    this.plugins = deps?.plugins ?? createDefaultPluginRegistry();
    this.tools = deps?.tools ?? createDefaultRegistry();
    this.planner = deps?.planner ?? new LLMPlanner(this.plugins);
    this.reflection = deps?.reflection ?? new OutcomeReflection();
    this.fastReadOnlyRouter = deps?.fastReadOnlyRouter ?? defaultFastReadOnlyRouter;
    this.conversationResponder = deps?.conversationResponder ?? new LLMConversationResponder();
    if (deps?.executor) {
      this.executor = deps.executor;
    } else {
      const legacy = new GatedExecutor(this.plugins, this.tools);
      const graph = new LangGraphExecutor(buildGateGraph(this.plugins, this.tools, getCheckpointer()));
      this.executor = new AllowlistExecutor(legacy, graph);
    }
    this.objectiveLoopRuntime = new ObjectiveLoopRuntime(this.plugins, this, deps?.objectiveDecisionPlanner, this.planner);
  }

  private readonly objectiveLoopRuntime: ObjectiveLoopRuntime;
  private readonly missionComputeReader?: MissionComputeReader;

  async startObjective(objective: string, ctx: TenantContext, options: StartObjectiveOptions = {}) {
    const started = await startWorkObjective(objective, ctx, options);
    // An optional quote cannot invalidate an already accepted Work or grant
    // execution. No quote is issued on missing, expired or unauthorized input.
    const compute = this.missionComputeReader && requestsProfitMandate(objective)
      ? await currentMissionCompute(ctx, started, this.missionComputeReader).catch(() => null) : null;
    return { ...started, ...(compute ? { compute } : {}) };
  }

  async runObjectiveIteration(params: {
    tenantId: string;
    workId: string;
    objectiveLoopId: string;
    expectedRevision?: number;
    expectedStepNumber?: number;
    workforceAssignmentId?: string;
    workforceRecoveryAssignmentId?: string;
    deferToWorkforceJob?: boolean;
    workforceLeaseOwner?: string;
    finishStandingDelivery?: Parameters<ObjectiveLoopRuntime["runIteration"]>[0]["finishStandingDelivery"];
    prepareStandingDelivery?: Parameters<ObjectiveLoopRuntime["runIteration"]>[0]["prepareStandingDelivery"];
    signal?: AbortSignal;
  }) {
    return this.objectiveLoopRuntime.runIteration(params);
  }

  async controlObjective(params: Parameters<typeof controlWorkObjective>[0]) {
    return controlWorkObjective(params);
  }

  /** Instruction (voice transcript or text) → plan → gate-or-execute each action.
   *  jarvis-v3 P3.T3: when the caller supplies a client-minted `instructionId`
   *  (`POST /api/actions`'s new optional field, P3.T4), this method's own real
   *  phases are traced into `instruction_events` (migration 0062) — the frontend's
   *  400ms poll is what makes the UNDERSTOOD/PLAN blocks stream in as this actually
   *  happens, instead of waiting for the whole POST to resolve. Absent an
   *  instructionId (the phone/worker paths, untouched), every emit call below is a
   *  real no-op (see instruction-trace.ts) — this method's own control flow and
   *  return value are unchanged either way. */
  async handleInstruction(
    instruction: string,
    ctx: TenantContext,
    opts: InstructionOptions = {},
  ): Promise<DomainAction[]> {
    const result = await this.handleInstructionResult(instruction, ctx, opts);
    return result.actions;
  }

  private async conversationalResult(
    instruction: string,
    ctx: TenantContext,
    memory: MemorySnapshot,
    opts: InstructionOptions,
    route: "conversation" | "empty_plan_recovery",
    work: { workId: string; workInputId: string; instructionId: string; plannerAttemptId: string },
    businessRoot: ReturnType<typeof interactionBusinessRoot>,
  ): Promise<InstructionResult> {
    const instructionId = work.instructionId;
    try {
      const answer = await this.conversationResponder.answer(instruction, ctx, memory, {
        channel: opts.channel,
        modelSelection: opts.modelSelection,
        signal: opts.signal,
        deadlineAt: opts.deadlineAt,
        deadlineMs: opts.deadlineMs,
        capabilityManifest: planningCapabilitiesForVertical(this.plugins, (await resolveTenantVertical(ctx.tenantId)).verticalKey),
        conversationContext: opts.conversationContext,
        instructionId,
        businessRoot,
      });
      if (await isInstructionCancelled(ctx.tenantId, instructionId)) return { actions: [] };
      await finishWorkPlannerAttempt({
        tenantId: ctx.tenantId,
        attemptId: work.plannerAttemptId,
        status: "succeeded",
        plannerResult: { route, kind: "answer", actionCount: 0 },
      });
      await transitionWork(ctx.tenantId, work.workId, "ready", "planner_succeeded", { route, plannerAttemptId: work.plannerAttemptId }, { expectedWorkInputId: work.workInputId });
      await transitionWork(ctx.tenantId, work.workId, "executing", "answer_started", { route }, { expectedWorkInputId: work.workInputId });
      if (instructionId) {
        const answerId = `conversation:${instructionId}`;
        await emitInstructionEvent(ctx.tenantId, instructionId, "plan_ready", { count: 1, route });
        await emitInstructionEvent(ctx.tenantId, instructionId, "executing", { actionId: answerId, route });
      }
      const published = await publishInstructionAnswer({ tenantId: ctx.tenantId, workId: work.workId, workInputId: work.workInputId, instructionId, route, answer });
      if (!published) return { actions: [], workId: work.workId, workInputId: work.workInputId, instructionId };
      await rememberAnswerTurn(instruction, answer, ctx, opts);
      return { actions: [], answer, workId: work.workId, workInputId: work.workInputId, instructionId };
    } catch (err) {
      const failure = workFailure(err, "Conversational answer failed");
      await finishWorkPlannerAttempt({ tenantId: ctx.tenantId, attemptId: work.plannerAttemptId, status: failure.timeout ? "timed_out" : "failed", failure });
      await transitionWork(ctx.tenantId, work.workId, "failed", "understanding_failed", failure, { failure, expectedWorkInputId: work.workInputId });
      if (instructionId) {
        await emitInstructionEvent(ctx.tenantId, instructionId, "failed", {
          error: err instanceof Error ? err.message : "Conversational answer failed",
          route,
        });
      }
      throw err;
    }
  }

  private async executeFastOperationalQuery(
    request: OperationalQueryRequest,
    ctx: TenantContext,
    work: { workId: string; workInputId: string; instructionId: string },
    opts: { emitTrace?: boolean; executionKey?: string; recoveryAttemptKey?: string; recordResponse?: (execution: OperationalQueryExecution, answer?: AnswerEnvelope) => Promise<void>; answer?: (execution: OperationalQueryExecution) => Promise<AnswerEnvelope> } = {},
  ): Promise<{ execution: OperationalQueryExecution; answer?: AnswerEnvelope }> {
    const start = Date.now();
    const economic = request.intent === "company_revenue" || request.intent === "stock_quote";
    try {
      await transitionWork(ctx.tenantId, work.workId, "executing", "query_execution_started", {
        intent: request.intent,
        workInputId: work.workInputId,
      }, { expectedWorkInputId: work.workInputId });
      if (!this.fastReadOnlyRouter.execute) throw new Error("Operational query execution is unavailable");
      // Exact financial names/symbols must resolve before the canonical grant
      // owner can evaluate their resource IDs. The read-only economic owner uses
      // canExerciseAuthorityTx with the requested capability and exact IDs.
      if (!economic) {
        const authority = await evaluateAuthority(ctx, queryAuthorityRequest(request, work.workId));
        await transitionWork(ctx.tenantId, work.workId, "executing", "query_authority_evaluated", {
          authorityDecisionId: authority.id,
          authorityRevision: authority.authorityRevision,
          outcome: authority.outcome,
          reasonCode: authority.reasonCode,
        }, { expectedWorkInputId: work.workInputId });
        if (authority.outcome !== "allowed") throw new Error(`Authority denied: ${authority.reasonCode}`);
      }
      if (opts.emitTrace !== false) {
        await emitInstructionEvent(ctx.tenantId, work.instructionId, "context_retrieved", {
          chips: [{ label: `${request.intent} canonical query selected`, source: `read-model:${request.intent}`, kind: "CANONICAL", role: "answer_evidence" }],
        });
        await emitInstructionEvent(ctx.tenantId, work.instructionId, "step_progress", {
          stage: "querying_business",
          intent: request.intent,
          sourceKind: "CANONICAL",
        });
        await emitInstructionEvent(ctx.tenantId, work.instructionId, "executing", {
          intent: request.intent,
          sourceKind: "CANONICAL",
        });
      }
      // The canonical read-model executor is the sole owner of
      // work_query_executions. Passing Work context here makes both NL and
      // explicit typed API reads use the same durable claim/finish path.
      const execution = await this.fastReadOnlyRouter.execute(request, ctx, {
        workId: work.workId,
        workInputId: work.workInputId,
        executionKey: opts.executionKey ?? work.instructionId,
        recoveryAttemptKey: opts.recoveryAttemptKey,
      });
      const durationMs = Math.max(0, Date.now() - start);
      const queryId = execution.result.execution?.id ?? execution.metadata.queryId;
      const completedAt = execution.metadata.completedAt;
      const normalizedExecution: OperationalQueryExecution = economic ? execution : {
        ...execution,
        metadata: {
          ...execution.metadata,
          queryId,
          durationMs,
          completedAt,
        },
      };
      const answer = opts.answer ? await opts.answer(normalizedExecution) : this.fastReadOnlyRouter.answer?.(normalizedExecution);
      if (opts.answer) {
        // Existing transactional publication fence protects both Work completion
        // and the answer event against cancellation or a superseded input.
        const published = await publishInstructionAnswer({
          tenantId: ctx.tenantId, workId: work.workId, workInputId: work.workInputId,
          instructionId: work.instructionId, route: "grounded_analysis", answer: answer!,
        });
        if (!published) throw new Error("GROUNDING_WORK_CANCELLED");
        return { execution: normalizedExecution, answer };
      }
      if (!economic) await opts.recordResponse?.(normalizedExecution, answer);
      if (opts.emitTrace !== false) {
        await emitInstructionEvent(ctx.tenantId, work.instructionId, "verifying", {
          queryId,
          intent: request.intent,
          sourceKind: "CANONICAL",
        });
        await emitInstructionEvent(ctx.tenantId, work.instructionId, "verified", {
          queryId,
          intent: request.intent,
          rowCount: normalizedExecution.result.count,
          sourceKind: "CANONICAL",
        });
        await emitInstructionEvent(ctx.tenantId, work.instructionId, "completed", economic || "dealId" in request
          ? { queryId, intent: request.intent, durationMs }
          : answer
          ? createInstructionTraceAnswerEnvelope(queryId, answer)
          : { queryId, intent: request.intent, durationMs });
      }
      await transitionWork(ctx.tenantId, work.workId, "completed", "query_execution_completed", {
        queryId,
        intent: request.intent,
        durationMs,
      }, {
        finalOutcome: economic ? { kind: "operational_query", queryId, intent: request.intent }
          : { kind: "operational_query", query: normalizedExecution },
        ...(economic && opts.recoveryAttemptKey ? { recovery: { status: "succeeded", attemptKey: opts.recoveryAttemptKey } } : {}),
        expectedWorkInputId: work.workInputId,
      });
      return { execution: normalizedExecution, ...(answer ? { answer } : {}) };
    } catch (err) {
      if (err instanceof WorkQueryInProgressError) throw err;
      const publicMessage = opts.answer ? "The sourced analysis could not be verified. No business action was performed." : `The canonical ${request.intent.replaceAll("_", " ")} read could not be queried, so the result cannot be verified.`;
      const failure = { ...workFailure(err, publicMessage), message: publicMessage, ...(!economic ? { cause: err instanceof Error ? err.message.slice(0, 300) : "query unavailable" } : {}) };
      await transitionWork(ctx.tenantId, work.workId, "failed", "query_execution_failed", {
        intent: request.intent,
        message: failure.message,
        durationMs: Math.max(0, Date.now() - start),
      }, { failure, expectedWorkInputId: work.workInputId }).catch(() => undefined);
      if (opts.emitTrace !== false) await emitInstructionEvent(ctx.tenantId, work.instructionId, "failed", { error: failure.message, intent: request.intent, recoverable: true });
      throw err;
    }
  }

  /** Execute a typed operational request without natural-language planning. */
  async handleOperationalQuery(
    request: OperationalQueryRequest,
    ctx: TenantContext,
    opts: OperationalQueryOptions = {},
  ): Promise<OperationalQueryRun> {
    if (request.intent === "organization_transformation_v1") {
      if (opts.workId !== request.workId)
        throw new OrganizationTransformationError("W5_AUTHENTICATED_EXACT_QUERY_BINDING_REQUIRED", 403);
      const input = await latestWorkInput(ctx.tenantId, request.workId);
      if (!input) throw new OrganizationTransformationError("W5_CONTEXT_UNAVAILABLE", 404);
      if (!this.fastReadOnlyRouter.execute)
        throw new OrganizationTransformationError("W5_CANONICAL_QUERY_EXECUTOR_UNAVAILABLE", 503);
      const authority = await evaluateAuthority(ctx, queryAuthorityRequest(request, request.workId));
      if (authority.outcome !== "allowed") throw new OrganizationTransformationError("W5_CONTEXT_UNAVAILABLE", 404);
      const execution = await this.fastReadOnlyRouter.execute(request, ctx, {
        workId: request.workId, workInputId: input.id,
        executionKey: opts.executionKey ?? opts.idempotencyKey,
      });
      return { ...execution, workId: request.workId, workInputId: input.id, instructionId: input.instructionId };
    }
    if (isOriginalWorkObservation(request)) {
      return observeOriginalWork(request, ctx, opts, this.fastReadOnlyRouter);
    }
    const economic = request.intent === "company_revenue" || request.intent === "stock_quote";
    const parsedEconomic = economic ? EconomicReadRequestSchema.parse(request) : null;
    const instruction = parsedEconomic ? economicReadInput(parsedEconomic) : `Typed operational query: ${request.intent}`;
    const received = await receiveWork({
      tenantId: ctx.tenantId,
      instruction,
      channel: opts.channel ?? "console",
      sessionId: opts.sessionId,
      instructionId: opts.instructionId,
      workId: opts.workId,
      userId: ctx.employeeId ?? ctx.userId,
      idempotencyKey: opts.idempotencyKey,
      activeContext: opts.activeContext as Record<string, unknown> | undefined,
      authorityContext: economic ? intakeAuthorityContext(ctx) : await authorityContextForWork(ctx),
      // Typed queries with an existing Work ID are a Work continuation, not a
      // tenant-scoped observation. The Work row is locked and current ownership
      // checked within receiveWork() before replay, input append, or transitions.
      requireCurrentEmployeeOwner: Boolean(opts.workId),
    });
    if (received.duplicate) {
      if (economic) {
        const owned = await readWorkInputResponse({ tenantId: ctx.tenantId, userId: ctx.userId,
          workId: received.workId, workInputId: received.workInputId });
        const execution = storedEconomicQuery(owned.response);
        if (!execution) {
          // A malformed financial reply never falls through to legacy casts.
          if (owned.response) throw new ExactWorkIntakeConflict();
          throw new OperationalQueryReplayUnavailable(received);
        }
        if (!isDeepStrictEqual(execution.request, parsedEconomic)) throw new ExactWorkIntakeConflict();
        await assertEconomicReadReplyAccess(ctx, owned.response, received);
        const answer = this.fastReadOnlyRouter.answer?.(execution);
        return { ...execution, workId: received.workId, workInputId: received.workInputId, instructionId: received.instructionId,
          duplicate: true, ...(answer ? { answer } : {}) };
      }
      const finalOutcome = received.finalOutcome && typeof received.finalOutcome === "object" ? received.finalOutcome as Record<string, unknown> : {};
      const response = finalOutcome.response && typeof finalOutcome.response === "object"
        ? finalOutcome.response as Record<string, unknown> : {};
      const stored = response.query && typeof response.query === "object"
        ? response.query as Record<string, unknown>
        : response.request && response.result && response.execution
          ? { request: response.request, result: response.result, metadata: response.execution } : null;
      if (stored && stored.result && stored.metadata) {
        const execution = stored as unknown as OperationalQueryExecution;
        if (!isDeepStrictEqual(execution.request, request)) throw new ExactWorkIntakeConflict();
        const answer = response.answer && typeof response.answer === "object" ? response.answer as AnswerEnvelope : undefined;
        return { ...execution, workId: received.workId, workInputId: received.workInputId, instructionId: received.instructionId, duplicate: true, ...(answer ? { answer } : {}) };
      }
      throw new OperationalQueryReplayUnavailable(received);
    }
    try {
    await ensureInstructionSession(ctx.tenantId, received.instructionId, instruction, {
      sessionId: opts.sessionId,
      userId: ctx.userId,
      source: opts.channel === "voice" ? "voice" : "typed",
      workId: received.workId,
    });
    await emitInstructionEvent(ctx.tenantId, received.instructionId, "received", { workId: received.workId, queryIntent: request.intent });
    await transitionWork(ctx.tenantId, received.workId, "understanding", "query_understanding_started", { queryIntent: request.intent, workInputId: received.workInputId }, { executionModel: "query", expectedWorkInputId: received.workInputId });
    const result = await this.executeFastOperationalQuery(request, ctx, {
      workId: received.workId,
      workInputId: received.workInputId,
      instructionId: received.instructionId,
    }, {
      executionKey: opts.executionKey ?? opts.idempotencyKey ?? received.instructionId,
      recordResponse: (execution, answer) => recordWorkResponse({ tenantId: ctx.tenantId, workId: received.workId, workInputId: received.workInputId, userId: ctx.employeeId ?? ctx.userId }, {
        request: execution.request, result: execution.result, execution: execution.metadata,
        workId: received.workId, workInputId: received.workInputId, instructionId: received.instructionId,
        ...(answer ? { answer } : {}),
      }),
    });
    return {
      ...result.execution,
      workId: received.workId,
      workInputId: received.workInputId,
      instructionId: received.instructionId,
      ...(result.answer ? { answer: result.answer } : {}),
    };
    } catch (error) {
      if (!economic || error instanceof WorkQueryInProgressError) throw error;
      const failure = { ...workFailure(error, "The original economic read could not be completed."),
        message: "The original economic read could not be completed; retry its original Work explicitly." };
      await transitionWork(ctx.tenantId, received.workId, "failed", "query_intake_failed", failure,
        { failure, expectedWorkInputId: received.workInputId }).catch(() => undefined);
      throw error;
    }
  }

  /** Same instruction path as handleInstruction, with an additive direct-answer
   * result for callers that can render read-only answers immediately. Existing
   * callers should keep using handleInstruction when they only need action rows. */
  async handleInstructionResult(
    instruction: string,
    ctx: TenantContext,
    opts: InstructionOptions = {},
  ): Promise<InstructionResult> {
    const received = opts.workId && opts.workInputId && opts.instructionId
      ? {
          workId: opts.workId,
          workInputId: opts.workInputId,
          instructionId: opts.instructionId,
        }
      : await receiveWork({
          tenantId: ctx.tenantId,
          instruction,
          channel: opts.channel ?? "console",
          sessionId: opts.sessionId,
          instructionId: opts.instructionId,
          modelSelection: opts.modelSelection,
          workId: opts.workId,
          userId: ctx.userId,
          idempotencyKey: opts.idempotencyKey,
          // The caller may still be holding an unverified interaction context.
          // Resolve it after the durable Work/Input claim before persisting it.
          activeContext: undefined,
          authorityContext: intakeAuthorityContext(ctx),
        });
    const resumedInput = Boolean(opts.workInputId && ctx.employeeId && ctx.role === "owner");
    if (resumedInput && !opts.conversationContext) {
      const restored = await loadWorkInputConversation({ ctx, workId: received.workId, workInputId: received.workInputId, handoff: true });
      if (restored) opts = { ...opts, conversationContext: restored };
    }
    await bindWorkInputConversation({ ctx, workId: received.workId, workInputId: received.workInputId, conversation: opts.conversationContext });
    let economicRead = economicReadForInput(instruction);
    if (!economicRead && /^Typed operational query:\s*(?:company_revenue|stock_quote)\b/.test(instruction)) {
      const owned = await readWorkInputResponse({ tenantId: ctx.tenantId, userId: ctx.userId,
        workId: received.workId, workInputId: received.workInputId });
      // Older placeholder inputs are recoverable only when their actual existing
      // query receipt owns the complete request. Never guess missing selectors.
      const receipt = owned.queryExecutions.length === 1 ? owned.queryExecutions[0] : undefined;
      const parsed = EconomicReadRequestSchema.safeParse(receipt?.request);
      if (parsed.success && instruction.trim() === `Typed operational query: ${parsed.data.intent}`) economicRead = parsed.data;
    }
    if (!economicRead && /^(?:Typed economic query v1:|Typed operational query:\s*(?:company_revenue|stock_quote)\b)/.test(instruction))
      throw new OperationalQueryReplayUnavailable({ ...received, status: "status" in received ? received.status : "failed" });
    if (economicRead) {
      const owned = await readWorkInputResponse({ tenantId: ctx.tenantId, userId: ctx.userId,
        workId: received.workId, workInputId: received.workInputId });
      if (owned.input.instructionId !== received.instructionId || owned.input.instructionText !== instruction) throw new ExactWorkIntakeConflict();
      if (owned.response && (!opts.plannerAttemptKey || "duplicate" in received && received.duplicate)) {
        const execution = storedEconomicQuery(owned.response);
        if (!execution || !isDeepStrictEqual(execution.request, economicRead)) throw new ExactWorkIntakeConflict();
        await assertEconomicReadReplyAccess(ctx, owned.response, received);
        const answer = this.fastReadOnlyRouter.answer?.(execution);
        return { actions: [], query: execution, ...(answer ? { answer } : {}),
          workId: received.workId, workInputId: received.workInputId, instructionId: received.instructionId };
      }
      if (!owned.response && owned.queryExecutions.some(row => row.status === "running") && !opts.plannerAttemptKey)
        throw new WorkQueryInProgressError(received.workId, received.workInputId);
    }
    if (economicRead && "duplicate" in received && received.duplicate)
      throw new OperationalQueryReplayUnavailable(received);
    const workId = received.workId;
    const workInputId = received.workInputId;
    const instructionId = received.instructionId;
    const recoveryAttemptKey = opts.plannerAttemptKey?.startsWith("retry:") ? opts.plannerAttemptKey : undefined;
    const deterministicRequestHash = opts.expectedDeterministicRequestHash ??
      (opts.instructionRouteDecision?.route === "QUERY" && opts.fastReadDecision?.route === "fast_read"
        ? deterministicQueryHash(opts.fastReadDecision.request) : undefined);
    let interactionContext: Awaited<ReturnType<typeof resolveOperatingInteractionContext>>;
    try {
      interactionContext = await resolveOperatingInteractionContext({
        tenantId: ctx.tenantId,
        context: opts.activeContext,
        channel: opts.channel ?? "console",
        workId,
      });
      opts = { ...opts, activeContext: interactionContext };
      await ensureInstructionSession(ctx.tenantId, instructionId, instruction, {
        sessionId: opts.sessionId,
        userId: ctx.userId,
        source: opts.channel === "voice" ? "voice" : "typed",
        workId,
      });
      await emitInstructionEvent(ctx.tenantId, instructionId, "received", { workId });
      await transitionWork(ctx.tenantId, workId, "understanding", "understanding_started", {
        instructionId, workInputId,
        ...(deterministicRequestHash ? { deterministicRequestHash, authorityRevision: ctx.authorityRevision } : {}),
      }, {
        ...(opts.activeContext ? { activeContext: opts.activeContext as Record<string, unknown> } : {}),
        expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey,
      });
    } catch (error) {
      if (economicRead) {
        const failure = { ...workFailure(error, "The original economic read could not be accepted."),
          message: "The original economic read could not be accepted; retry its original Work explicitly." };
        await transitionWork(ctx.tenantId, workId, "failed", "economic_read_intake_failed", failure,
          { failure, expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey }).catch(() => undefined);
      }
      throw error;
    }
    const effectiveOpts: InstructionOptions = { ...opts, workId, workInputId, instructionId };

    // This branch is intentionally before memory retrieval and planner invocation.
    // Classification is read-only and can only produce a typed query; it never
    // selects an action type, policy, or write capability. When an API boundary has
    // already classified the instruction, it passes the decision so writes are not
    // classified a second time.
    let fastAnswer: AnswerEnvelope | null = null;
    let analyticalRead = false;
    let fastQuery: OperationalQueryExecution | undefined;
    let operatingContext: OperatingContext | undefined;
    const standaloneText = !economicRead && isStandaloneText(instruction);
    const monitoring = !economicRead && requestsMonitoring(instruction);
    const shouldClassify = !monitoring && !standaloneText && !economicRead && !opts.skipFastReadClassification && opts.fastReadDecision === undefined;
    let fastDecision: OperationalQueryDecision | undefined;
    let instructionRoute: InstructionRouteDecision | undefined = economicRead
      ? { version: 1, route: "QUERY", reasonCodes: ["original_user_economic_read"] } : opts.instructionRouteDecision;
    try {
      const businessRoot = economicRead || standaloneText ? null : interactionBusinessRoot(interactionContext);
      const declaredRead = opts.fastReadDecision
        ?? (opts.expectedDeterministicRequestHash
          ? boundDealQuery(parseDealTurn(instruction, "closing"), interactionContext) ?? interpretOperationalQuery(instruction)
          : undefined);
      fastDecision = economicRead ? { route: "fast_read", confidence: "high", request: economicRead }
        : declaredRead ? interactionAwareOperationalDecision(declaredRead, interactionContext, instruction) : undefined;
      const matchesOriginal = opts.expectedDeterministicRequestHash && fastDecision?.route === "fast_read"
        && deterministicQueryHash(fastDecision.request) === opts.expectedDeterministicRequestHash;
      if (shouldClassify && !matchesOriginal && !isSuppliedAnalysisQuestion(instruction) && !isDocumentFinancialReviewQuestion(instruction)) {
        fastDecision = undefined;
        // Legacy/unit embeddings may provide a fully injected fast-read seam
        // without a configured database. A missing vertical identity is not a
        // reason to break that seam; the canonical dispatcher will still fail
        // closed if an actual read is attempted. Only a confirmed PE identity
        // takes the PE-specific resolver below.
        let verticalKey: string | undefined;
        try {
          verticalKey = (await resolveTenantVertical(ctx.tenantId)).verticalKey;
        } catch {
          verticalKey = undefined;
        }
        if (businessRoot && verticalKey === "private_equity") {
          fastDecision = interactionAwareOperationalDecision(this.fastReadOnlyRouter.interpret?.(instruction) ?? { route: "planner", reason: "unsupported" }, interactionContext, instruction);
        } else if (verticalKey === "private_equity") {
          const peDecision = await interpretPrivateEquityQuestion(ctx.tenantId, instruction, { workId, userId: ctx.userId });
          if (peDecision.route === "fast_read") {
            fastDecision = { route: "fast_read", confidence: "high", request: peDecision.request };
          } else if (peDecision.route === "clarify") {
            const names = peDecision.resolution.candidates.map((candidate) => candidate.codeName ?? candidate.name).slice(0, 5);
            fastAnswer = {
              kind: "answer",
              intent: "conversation",
              readOnly: true,
              spokenSummary: peDecision.reason === "ambiguous_deal"
                ? `I found multiple matching Deals: ${names.join(", ")}. Which exact Deal should I use?`
                : "I could not resolve that Deal from this tenant's canonical PE records. Which exact Deal should I use?",
              display: {
                title: "Deal clarification required",
                facts: names.map((name) => ({ label: "Candidate", value: name })),
              },
              evidence: [],
              asOf: new Date().toISOString(),
              freshness: { status: "unknown", observedAt: new Date().toISOString() },
            };
            instructionRoute = { version: 1, route: "CONVERSATION", reasonCodes: [`pe_${peDecision.reason}`] };
          }
        }
        if (!fastDecision && !fastAnswer) {
          const interpreted = this.fastReadOnlyRouter.interpret?.(instruction);
          fastDecision = interpreted ? interactionAwareOperationalDecision(interpreted, interactionContext, instruction) : undefined;
        }
      }
      // Selected PE analysis is a governed source read, not a side-effecting
      // objective. Preserve explicit work, typed reads and hypothetical calculations.
      if (businessRoot && !monitoring && fastDecision?.route !== "fast_read"
        && !isSuppliedAnalysisQuestion(instruction) && !isDocumentFinancialReviewQuestion(instruction)
        && isCanonicalAnalysisRead(instruction) && !isConversationalTurn(instruction, opts)
        && (await resolveTenantVertical(ctx.tenantId)).verticalKey === "private_equity") {
        analyticalRead = true;
        fastDecision = { route: "fast_read", confidence: "high", request: { intent: "pe_world_state", root: businessRoot } };
        instructionRoute = undefined;
      }
      const routeReadDecision: OperationalQueryDecision = fastDecision ?? { route: "planner", reason: "unsupported" };
      const conversationTurn = classifyConversationTurn(instruction, opts);
      instructionRoute ??= await resolveInstructionRoute({
        instruction,
        fastReadDecision: routeReadDecision,
        activeContext: opts.activeContext,
        conversational: conversationTurn !== null, ctx, channel: opts.channel, instructionId,
        messages: opts.conversationContext?.exactRecentMessages, signal: opts.signal,
        deterministicOnly: Boolean(opts.workId) || conversationTurn === "capability_discovery",
      });
      if (!economicRead && opts.conversationContext?.resolution.status === "clarification_required") {
        instructionRoute = { version: 1, route: "ATOMIC_EFFECT", reasonCodes: ["phase6_reference_or_sender_ambiguous"] };
      }
      if (deterministicRequestHash && (analyticalRead || instructionRoute.route !== "QUERY"
        || routeReadDecision.route !== "fast_read" || !this.fastReadOnlyRouter.execute
        || deterministicQueryHash(routeReadDecision.request) !== deterministicRequestHash)) rejectLaneChange();
      if (recoveryAttemptKey && opts.instructionRouteDecision?.route === "QUERY" && routeReadDecision.route !== "fast_read") {
        throw new Error("The original typed read cannot be resolved with the current scope.");
      }
      recordComputeLane(instructionRoute.route === "QUERY"
        ? analyticalRead ? "bounded_analysis" : "deterministic_read"
        : ({ CONVERSATION: "conversation", ATOMIC_EFFECT: "atomic_effect", OBJECTIVE: "objective" } as const)[instructionRoute.route]);
      if (instructionRoute.route === "QUERY" && opts.instructionRouteDecision?.route === "QUERY" &&
        (routeReadDecision.route !== "fast_read" || !this.fastReadOnlyRouter.execute)) rejectLaneChange();
      // Durable startup validates its own accepted scope. Other lanes validate
      // here before any synchronous read, planning or conversational response.
      if (!economicRead && instructionRoute.route !== "OBJECTIVE") await validateInteractionBusinessScope(ctx, interactionContext);
      await transitionWork(ctx.tenantId, workId, "understanding", "instruction_routed", {
        workInputId,
        decision: acceptedInstructionRoute(instructionRoute, opts.reviewBeforeExecution),
        policyVersion: instructionRoute.version,
        route: instructionRoute.route,
        reasonCodes: instructionRoute.reasonCodes,
        ...(!analyticalRead && instructionRoute.route === "QUERY" && routeReadDecision.route === "fast_read"
          ? { deterministicRequestHash: deterministicQueryHash(routeReadDecision.request), authorityRevision: ctx.authorityRevision } : {}),
      }, instructionRoute.route === "CONVERSATION"
        ? { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey }
        : { executionModel: instructionRoute.route === "QUERY" ? "query" : instructionRoute.route === "ATOMIC_EFFECT" ? "atomic_effect" : "objective", expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      if (instructionRoute.route === "QUERY" && routeReadDecision.route === "fast_read" && this.fastReadOnlyRouter.execute) {
        await emitInstructionEvent(ctx.tenantId, instructionId, "step_progress", { stage: "resolving_context", sourceKind: "PROFILE" });
        // Sourced analysis consumes the already bound root, the signed
        // conversation, and the authorized query result. Planner profiles,
        // integrations and communication identities serve no part of that read.
        if (!economicRead && !analyticalRead) operatingContext = (await assembleOperatingContext(ctx, {
          instruction,
          workId,
          sessionId: opts.sessionId,
          activeContext: opts.activeContext,
          conversationContext: opts.conversationContext,
          includeMemory: false,
          includeCanonicalBusinessState: false,
        })).context;
        const request = routeReadDecision.request;
        const runQuery = () => this.executeFastOperationalQuery(request, ctx, { workId, workInputId, instructionId }, {
          executionKey: opts.executionKey ?? opts.idempotencyKey ?? instructionId,
          ...(analyticalRead ? { answer: (execution: OperationalQueryExecution) => answerCanonicalAnalysis({
            instruction, ctx, execution, conversation: opts.conversationContext, channel: opts.channel, modelSelection: opts.modelSelection,
            capabilityManifest: () => planningCapabilitiesForVertical(this.plugins, "private_equity"),
            onProgress: async (stage) => { await emitInstructionEvent(ctx.tenantId, instructionId, "step_progress", { stage, sourceKind: "CANONICAL" }); },
            signal: opts.signal, deadlineAt: opts.deadlineAt, deadlineMs: opts.deadlineMs,
          }) } : {}),
          recoveryAttemptKey: opts.plannerAttemptKey,
        });
        const result = analyticalRead ? await runQuery() : await runDeterministicRead(runQuery);
        fastQuery = result.execution;
        fastAnswer = result.answer ?? null;
      } else if (!opts.skipFastReadClassification && fastDecision === undefined && !isDocumentFinancialReviewQuestion(instruction)) {
        // Legacy injected routers predate the typed seam. Keep their answer contract
        // intact, but never create a planner attempt for the read branch.
        fastAnswer = await this.fastReadOnlyRouter.route(instruction, ctx);
      }
    } catch (err) {
      if (err instanceof WorkQueryInProgressError) throw err;
      const failure = economicRead ? { ...workFailure(err, "The original economic read could not be completed."),
        message: "The original economic read could not be completed; retry its original Work explicitly." }
        : workFailure(err, "Instruction classification failed");
      await transitionWork(ctx.tenantId, workId, "failed", "understanding_failed", failure, { failure, expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey }).catch(() => undefined);
      await emitInstructionEvent(ctx.tenantId, instructionId, "failed", { error: failure.message, workId, recoverable: true });
      throw err;
    }
    if (fastQuery) return { actions: [], ...(fastAnswer ? { answer: fastAnswer } : {}), query: fastQuery, workId, workInputId, instructionId };
    if (fastAnswer) {
      await transitionWork(ctx.tenantId, workId, "executing", "answer_started", { route: "fast_read_only" }, { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      await emitInstructionEvent(ctx.tenantId, instructionId, "executing", { actionId: `fast-read:${instructionId}`, route: "fast_read_only" });
      await emitInstructionEvent(ctx.tenantId, instructionId, "completed", createInstructionTraceAnswerEnvelope(`fast-read:${instructionId}`, fastAnswer));
      await transitionWork(ctx.tenantId, workId, "completed", "answer_completed", { route: "fast_read_only" }, {
        finalOutcome: { kind: "answer", route: "fast_read_only", spokenSummary: fastAnswer.spokenSummary },
        expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey,
      });
      return { actions: [], answer: fastAnswer, workId, workInputId, instructionId };
    }

    if (instructionRoute?.route === "OBJECTIVE") {
      if (opts.reviewBeforeExecution) throw new Error("Exact-effect review is not available for a long-running objective.");
      if (await isInstructionCancelled(ctx.tenantId, instructionId)) return { actions: [], workId, workInputId, instructionId };
      const started = await this.startObjective(instruction, ctx, {
        channel: opts.channel ?? "console",
        sessionId: opts.sessionId,
        instructionId,
        workId,
        workInputId,
        idempotencyKey: opts.idempotencyKey,
        activeContext: opts.activeContext,
        conversationContext: opts.conversationContext,
      });
      await emitInstructionEvent(ctx.tenantId, instructionId, started.state === "blocked" ? "clarification_required" : "planning",
        { route: "objective", objectiveLoopId: started.objectiveLoopId, stage: "objective_accepted", question: started.readinessGap });
      return { actions: [], workId, workInputId, instructionId, objective: { objectiveLoopId: started.objectiveLoopId, state: started.state, route: "OBJECTIVE", ...(started.compute ? { compute: started.compute } : {}), ...(started.readinessGap ? {readinessGap:started.readinessGap} : {}) } };
    }

    // Greetings and capability turns are conversational by contract. Keep them
    // off semantic retrieval and the planner path so a simple "hey" is fast,
    // cannot inherit unrelated company/research context, and
    // still produces the same explicit progress trace as every other turn.
    if (instructionRoute?.route === "CONVERSATION") {
      {
        await emitInstructionEvent(ctx.tenantId, instructionId, "context_retrieved", { chips: [] });
        await emitInstructionEvent(ctx.tenantId, instructionId, "planning", { route: "conversation" });
      }
      const emptyMemory: MemorySnapshot = {
        shortTerm: null,
        longTerm: null,
        semantic: [],
        episodic: [],
        patterns: null,
      };
      const attempt = await beginWorkPlannerAttempt({ tenantId: ctx.tenantId, workId, workInputId, attemptKey: opts.plannerAttemptKey ?? `input:${workInputId}` });
      requireFreshPlannerAttempt(workId, attempt);
      await transitionWork(ctx.tenantId, workId, "planning", "planning_started", { plannerAttemptId: attempt.id, route: "conversation" }, { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      return this.conversationalResult(instruction, ctx, emptyMemory, effectiveOpts, "conversation",
        { workId, workInputId, instructionId, plannerAttemptId: attempt.id }, interactionBusinessRoot(interactionContext));
    }

    // Secrets are needed by the existing planner/provider path only. Keeping boot
    // after the deterministic branch makes a fast read independent of Secrets
    // Manager latency or availability.
    let memory: MemorySnapshot;
    try {
      if (opts.conversationContext?.resolution.status !== "clarification_required") await ensureSecretsLoaded();
      await emitInstructionEvent(ctx.tenantId, instructionId, "step_progress", { stage: "resolving_context" });
      const assembled = await assembleOperatingContext(ctx, {
        instruction,
        workId,
        sessionId: opts.sessionId,
        activeContext: opts.activeContext,
        conversationContext: opts.conversationContext,
        includeMemory: !!ctx.employeeId && !resumedInput && !opts.conversationContext?.memory,
        includeSemanticMemory: !!ctx.employeeId && !resumedInput && !opts.conversationContext?.memory && plannerMemoryEnabled(),
        includeCanonicalBusinessState: true,
      });
      operatingContext = assembled.context;
      memory = assembled.memory;
      await transitionWork(ctx.tenantId, workId, "understanding", "context_resolved", {
        operatingContextHealth: operatingContext.health.status,
      }, { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
    } catch (err) {
      const failure = workFailure(err, "Context retrieval failed");
      await transitionWork(ctx.tenantId, workId, "failed", "understanding_failed", failure, { failure, expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      await emitInstructionEvent(ctx.tenantId, instructionId, "failed", { error: failure.message, workId, recoverable: true });
      throw err;
    }
    {
      // Real counts from what handleInstruction actually retrieved before planning —
      // never the memory CONTENTS (this session's own binding rule). shortTerm/
      // longTerm are single facts (present or not, hence count 0|1); episodic/
      // semantic/patterns are real arrays already built above.
      const contextChips = [
        { label: "explicit canvas targets", count: operatingContext?.interactionContext?.selectedEntities.length || (operatingContext?.interactionContext?.focusedEntity ? 1 : 0), source: "interaction:explicit", kind: "CANONICAL", role: "context_only" },
        { label: "explicit exclusions", count: operatingContext?.interactionContext?.excludedEntities.length ?? 0, source: "interaction:exclusions", kind: "CANONICAL", role: "context_only" },
        { label: "authenticated company profile", count: operatingContext?.tenant.companyName ? 1 : 0, source: "profile:tenant", kind: "PROFILE", role: "context_only" },
        { label: "current Work", count: operatingContext?.activeWork ? 1 : 0, source: "work:active", kind: "WORK", role: "context_only" },
        { label: "canonical business state", count: operatingContext?.canonicalSummaries.length ?? 0, source: "operational:business-state", kind: "CANONICAL", role: "context_only" },
        { label: "prior turns this session", count: memory.shortTerm ? 1 : 0, source: "memory:short-term", kind: "SESSION", role: "context_only" },
        { label: "durable context history", count: memory.longTerm ? 1 : 0, source: "memory:long-term", kind: "MEMORY", role: "context_only" },
        { label: "related past instructions", count: memory.semantic.length, source: "memory:semantic", kind: "MEMORY", role: "context_only" },
        { label: "recent execution history", count: memory.episodic.length, source: "memory:episodic", kind: "WORK", role: "context_only" },
      ].filter((c) => c.count > 0);
      await emitInstructionEvent(ctx.tenantId, instructionId, "context_retrieved", { chips: contextChips });
      await emitInstructionEvent(ctx.tenantId, instructionId, "planning",
        instructionRoute?.route === "ATOMIC_EFFECT" ? { route: "atomic_effect" } : undefined);
    }
    const plannerAttempt = await beginWorkPlannerAttempt({
      tenantId: ctx.tenantId,
      workId,
      workInputId,
      attemptKey: opts.plannerAttemptKey ?? `input:${workInputId}`,
      ...(operatingContext ? { decisionContext: operatingContext } : {}),
    });
    requireFreshPlannerAttempt(workId, plannerAttempt);
    await transitionWork(ctx.tenantId, workId, "planning", "planning_started", { plannerAttemptId: plannerAttempt.id }, { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
    let planning: PlanningResult;
    try {
      const mission = resumedInput || opts.conversationContext?.memory
        ? await plannerMission({ ctx, workId, workInputId }, instruction) : undefined;
      planning = await this.planner.plan(instruction, ctx, memory, {
        mission, instructionId,
        workId,
        workInputId,
        plannerAttemptId: plannerAttempt.id,
        decisionContextHash: plannerAttempt.decisionContextHash ?? undefined,
        channel: opts.channel,
        modelSelection: opts.modelSelection,
        signal: opts.signal,
        deadlineAt: opts.deadlineAt,
        deadlineMs: opts.deadlineMs,
        operatingContext,
      });
      await mission?.assertCurrent();
    } catch (err) {
      const failure = workFailure(err, "Planning failed");
      await finishWorkPlannerAttempt({ tenantId: ctx.tenantId, attemptId: plannerAttempt.id, status: failure.timeout ? "timed_out" : "failed", failure });
      await transitionWork(ctx.tenantId, workId, "failed", "planning_failed", failure, { failure, expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      await emitInstructionEvent(ctx.tenantId, instructionId, "failed", { error: failure.message, workId, recoverable: true });
      throw err;
    }
    if (await isInstructionCancelled(ctx.tenantId, instructionId)) {
      await finishWorkPlannerAttempt({ tenantId: ctx.tenantId, attemptId: plannerAttempt.id, status: "failed", failure: { code: "instruction_cancelled_before_plan_selection" } });
      return { actions: [], workId, workInputId, instructionId };
    }
    const finalRoute = opts.conversationContext?.resolution.status === "clarification_required"
      ? instructionRoute!
      : finalizeInstructionRouteFromPlan(instructionRoute!, planning.compilation.selected?.graph);
    if (finalRoute.route === "OBJECTIVE") {
      if (opts.reviewBeforeExecution) {
        const failure = { code: "objective_review_unavailable", message: "Exact-effect review is not available for a long-running objective." };
        await finishWorkPlannerAttempt({ tenantId: ctx.tenantId, attemptId: plannerAttempt.id, status: "failed", failure });
        await transitionWork(ctx.tenantId, workId, "failed", "review_unavailable", failure, { failure, expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
        await emitInstructionEvent(ctx.tenantId, instructionId, "failed", { error: failure.message, workId, recoverable: true });
        throw new Error(failure.message);
      }
      // Preserve proposal/violation evidence on the attempt, but do not persist or
      // materialize an atomic graph that routing proved belongs to ObjectiveLoop.
      await recordRejectedWorkPlan({
        tenantId: ctx.tenantId,
        workId,
        plannerAttemptId: plannerAttempt.id,
        goalSpec: planning.goal,
        constraintSet: planning.constraints,
        planningSnapshot: planning.snapshot,
        candidatePlans: planning.candidates,
        compilationResult: planning.compilation,
      });
      await finishWorkPlannerAttempt({
        tenantId: ctx.tenantId,
        attemptId: plannerAttempt.id,
        status: "succeeded",
        plannerResult: { route: "OBJECTIVE", reasonCodes: finalRoute.reasonCodes, materializedActionIds: [] },
      });
      recordComputeLane("objective");
      await transitionWork(ctx.tenantId, workId, "planning", "instruction_route_refined", { from: instructionRoute!.route, to: "OBJECTIVE", reasonCodes: finalRoute.reasonCodes }, { executionModel: "objective", expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      const started = await this.startObjective(instruction, ctx, {
        channel: opts.channel ?? "console",
        sessionId: opts.sessionId,
        instructionId,
        workId,
        workInputId,
        idempotencyKey: opts.idempotencyKey,
        activeContext: opts.activeContext,
        conversationContext: opts.conversationContext,
      });
      await emitInstructionEvent(ctx.tenantId, instructionId, started.state === "blocked" ? "clarification_required" : "planning",
        { route: "objective", objectiveLoopId: started.objectiveLoopId, stage: "objective_accepted", question: started.readinessGap });
      return { actions: [], workId, workInputId, instructionId, objective: { objectiveLoopId: started.objectiveLoopId, state: started.state, route: "OBJECTIVE", ...(started.compute ? { compute: started.compute } : {}), ...(started.readinessGap ? {readinessGap:started.readinessGap} : {}) } };
    }
    let materialized: Awaited<ReturnType<typeof selectAndMaterializePlan>>;
    try {
      materialized = await selectAndMaterializePlan({
        planning,
        tenantContext: ctx,
        workId,
        workInputId,
        plannerAttemptId: plannerAttempt.id,
        instructionId,
        reason: "initial",
      });
    } catch (err) {
      const failure = workFailure(err, "Plan selection or materialization failed");
      await finishWorkPlannerAttempt({ tenantId: ctx.tenantId, attemptId: plannerAttempt.id, status: "failed", failure });
      await transitionWork(ctx.tenantId, workId, "failed", "planning_failed", failure, { failure, expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
      await emitInstructionEvent(ctx.tenantId, instructionId, "failed", { error: failure.message, workId, recoverable: true });
      throw err;
    }
    const actions = materialized.actions;
    if (actions.length === 0) throw new Error("An atomic PlanGraph must materialize exactly one action");
    await finishWorkPlannerAttempt({
      tenantId: ctx.tenantId,
      attemptId: plannerAttempt.id,
      status: "succeeded",
      plannerResult: { planRevisionId: materialized.planRevisionId, planSemanticHash: materialized.planSemanticHash, actionCount: actions.length, actionIds: actions.map((action) => action.id), actionTypes: actions.map((action) => action.actionType) },
    });
    await transitionWork(ctx.tenantId, workId, "ready", "planner_succeeded", { plannerAttemptId: plannerAttempt.id, actionCount: actions.length }, { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
    {
      await emitInstructionEvent(ctx.tenantId, instructionId, "plan_ready", { count: actions.length });
      for (const action of actions) {
        await emitInstructionEvent(ctx.tenantId, instructionId, "action_created", {
          actionId: action.id,
          actionType: action.actionType,
        });
        if (action.actionType === "clarification_request") {
          const payload = action.payload as { question?: string; missingFields?: string[]; context?: string };
          await emitInstructionEvent(ctx.tenantId, instructionId, "clarification_required", {
            actionId: action.id,
            question: payload.question ?? null,
            missingFields: payload.missingFields ?? [],
            context: payload.context ?? null,
          });
        }
      }
    }
    await transitionWork(ctx.tenantId, workId, "actionable", "actions_created", { actionIds: actions.map((action) => action.id) }, { expectedWorkInputId: workInputId, expectedRecoveryAttemptKey: recoveryAttemptKey });
    // Record every planned node before dispatching anything. Dependent nodes stay as
    // durable drafts until their prerequisite actions genuinely complete.
    const turnResults: Array<{
      actionType: string;
      payload: Record<string, unknown>;
      status: string;
      awaitingApproval: boolean;
      resultOutput: Record<string, unknown>;
    }> = [];
    await Promise.all(
      actions.map((action) => appendEpisode(ctx.tenantId, action.id, "planned", { instruction }, { actionType: action.actionType, reasoning: action.reasoning ?? null })),
    );
    // The marker survives this request. A dependent node that becomes ready after
    // an earlier approval must still stop at its own exact-effect review gate.
    if (opts.reviewBeforeExecution) {
      await Promise.all(actions.map((action) => appendEpisode(ctx.tenantId, action.id, "review_required", { instructionId }, { planRevisionId: materialized.planRevisionId })));
    }
    const readiness = await Promise.all(actions.map(async (action) => ({ action, ready: await isPlanActionReady(ctx.tenantId, action.id) })));
    await Promise.all(
      readiness.filter(({ ready }) => ready).map(async ({ action: rawAction }) => {
        if (await isInstructionCancelled(ctx.tenantId, instructionId)) {
          await this.rejectCancelledDrafts(ctx.tenantId, instructionId);
          return;
        }
        // Preserve request correlation through action execution and durable receipts;
        // this is in-memory compatibility metadata, never mutable execution intent.
        const action: DomainAction = ctx.correlationId ? { ...rawAction, correlationId: ctx.correlationId } : rawAction;
        const policy = await this.loadPolicy(action);
        const readOnlyAnswer = isReadOnlyAnswerAction(action.actionType, undefined, false) && !policy.requiresConfirmation;
        if (instructionId && readOnlyAnswer) {
          await emitInstructionEvent(ctx.tenantId, instructionId, "dispatched", { actionId: action.id, actionType: action.actionType });
          await emitInstructionEvent(ctx.tenantId, instructionId, "executing", { actionId: action.id, actionType: action.actionType });
          await emitInstructionEvent(ctx.tenantId, instructionId, "step_progress", {
            actionId: action.id,
            stage: EXTERNAL_RESEARCH_ACTION_TYPES.has(action.actionType) ? "researching_verified_external_sources" : "querying_grounded_sources",
            sourceKind: EXTERNAL_RESEARCH_ACTION_TYPES.has(action.actionType) ? "WEB" : "CANONICAL",
          });
        }
        const result = await this.executor.execute(action, policy, { reviewBeforeExecution: opts.reviewBeforeExecution });
        await this.reflectWithRetry(action, policy, result);
        // result.status is "success" even for a merely-GATED action (it succeeded at
        // drafting, not at doing) — awaitingApproval is what actually distinguishes
        // "this really happened, the resulting row/id is real" from "this is still a
        // pending draft with no real resource yet." Conflating the two previously let
        // a follow-up turn treat a pending draft's own id as if it were the id of the
        // thing it would eventually create.
        const awaitingApproval = Boolean(result.output?.gated || result.output?.pendingConfirmation);
        if (instructionId) {
          if (awaitingApproval) {
            await emitInstructionEvent(ctx.tenantId, instructionId, "action_gated", { actionId: action.id });
          } else {
            // Ungated: this action's real execution already happened above, inside
            // this same synchronous call — genuinely reachable from handleInstruction
            // itself (unlike a GATED action's later approve/execute, which happens in
            // a separate request via decide()/runAction(), untouched this phase).
            if (!readOnlyAnswer) await emitInstructionEvent(ctx.tenantId, instructionId, "executing", { actionId: action.id });
            await emitInstructionEvent(ctx.tenantId, instructionId, "verifying", {
              actionId: action.id,
              actionType: action.actionType,
              sourceKind: EXTERNAL_RESEARCH_ACTION_TYPES.has(action.actionType) ? "WEB" : "CANONICAL",
            });
            if (result.status === "success") {
              await emitInstructionEvent(ctx.tenantId, instructionId, "verified", {
                actionId: action.id,
                actionType: action.actionType,
                evidenceCount: Array.isArray(result.output.citations) ? result.output.citations.length : 0,
                sourceKind: EXTERNAL_RESEARCH_ACTION_TYPES.has(action.actionType) ? "WEB" : "CANONICAL",
              });
            }
            await emitInstructionEvent(
              ctx.tenantId,
              instructionId,
              result.status === "success" ? "completed" : "failed",
              result.status === "success" && isReadOnlyAnswerAction(action.actionType, result.expected, awaitingApproval)
                ? createInstructionTraceResultEnvelope(action.id, result.output)
                : { actionId: action.id, ...(result.status !== "success" ? { error: result.error ?? null, errorKind: result.errorKind ?? null } : {}) },
            );
          }
        }
        if (awaitingApproval) {
          // Fire-and-forget async second pass — reviews the action while it already
          // sits in the confirmation gate awaiting a human, so this adds zero latency
          // to the voice/instruction path itself. See critic.ts for why this fires
          // here (LLM-planned, instruction-driven actions) and not from
          // draftKnownAction (deterministic system scans have no instruction to
          // misinterpret — nothing for a critic to check).
          await enqueueJob("critic_review", { tenantId: ctx.tenantId, actionId: action.id }, `critic:${action.id}`, ctx.correlationId).catch(() => undefined);
        }
        turnResults.push({
          actionType: action.actionType,
          payload: action.payload,
          status: result.status,
          awaitingApproval,
          resultOutput: awaitingApproval ? {} : result.output,
        });
      }),
    );
    const planIds = new Set(await Promise.all(actions.map((action) => planIdForAction(ctx.tenantId, action.id))));
    await Promise.all([...planIds].filter((planId): planId is string => Boolean(planId)).map((planId) => this.dispatchReadyPlanActions(ctx.tenantId, planId)));
    // Write this turn back to short-term memory (§10) — without this, every turn in
    // the same call/session started completely blank, so "call them" or "do it for
    // the second one" had nothing to resolve against. TTL'd (30 min), scoped to this
    // session only, never cross-session or cross-tenant.
    if (opts.sessionId && ctx.employeeId) {
      await appendShortTerm(ctx.tenantId, ctx.employeeId, opts.sessionId, {
        instruction,
        actions: turnResults,
        at: new Date().toISOString(),
      }).catch(() => undefined);
    }
    await reconcileWorkStatus(ctx.tenantId, workId);
    return { actions, workId, workInputId, instructionId };
  }

  /**
   * Draft and gate a SINGLE action whose action_type/payload is already known —
   * skips the LLM planner entirely. For system-originated work (scheduled scans,
   * proactive jobs) where there's no free-text instruction to interpret, only a
   * deterministic decision already made by the caller. This is the shared primitive
   * every proactive scan handler uses so each one gets the same governed action,
   * receipt, and durable-attention treatment as a human-typed instruction.
   */
  async draftKnownAction(
    actionType: string,
    payload: Record<string, unknown>,
    tenantId: string,
    opts: {
      source?: string;
      actionId?: string;
      workId?: string;
      instructionId?: string | null;
      initiatedBy?: string | null;
      authorityContext?: Record<string, unknown>;
      objectiveStepId?: string;
      plannerAttemptId?: string;
      planRevisionId?: string;
      planNodeId?: string;
      reviewBeforeExecution?: boolean;
      /** Trusted owner binding, committed before gating or possible execution.
       * This callback is internal and is never accepted from an HTTP payload. */
      onActionPersisted?: (action: DomainAction) => Promise<void>;
    } = {},
  ): Promise<{ action: DomainAction; result: ExecutionResult }> {
    if (isRetiredWaterAction(actionType)) throw new RetiredVerticalError("water");
    await resolveTenantVertical(tenantId);
    await ensureSecretsLoaded();
    const row = await withTenant(tenantId, async (db) => {
      const [created] = await db.insert(domainActions).values({
        ...(opts.actionId ? { id: opts.actionId } : {}),
        tenantId,
        actionType,
        payload,
        status: "draft",
        workId: opts.workId ?? null,
        instructionId: opts.instructionId ?? null,
        initiatedBy: opts.initiatedBy ?? null,
        authorityContext: opts.authorityContext ?? {},
        objectiveStepId: opts.objectiveStepId ?? null,
        plannerAttemptId: opts.plannerAttemptId ?? null,
        planRevisionId: opts.planRevisionId ?? null,
        planNodeId: opts.planNodeId ?? null,
      }).onConflictDoNothing().returning();
      if (created) return created;
      const [existing] = opts.objectiveStepId
        ? await db.select().from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.objectiveStepId, opts.objectiveStepId))).limit(1)
        : opts.actionId
          ? await db.select().from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, opts.actionId))).limit(1)
          : [];
      return existing;
    });
    if (!row) throw new Error("draftKnownAction: insert returned no row");
    // PostgreSQL jsonb canonicalizes object key order. Compare semantic JSON so a
    // crash/retry can safely reclaim the same objective step after the executor has
    // read the row back in a different key order.
    if ((opts.workId !== undefined && row.workId !== opts.workId)
        || (opts.initiatedBy !== undefined && row.initiatedBy !== opts.initiatedBy)
        || (opts.objectiveStepId !== undefined && row.objectiveStepId !== opts.objectiveStepId)
        || (opts.planRevisionId !== undefined && row.planRevisionId !== opts.planRevisionId)
        || (opts.planNodeId !== undefined && row.planNodeId !== opts.planNodeId)) {
      throw new Error("Objective action replay changes its original Work, actor or execution generation");
    }
    if (row.actionType !== actionType || canonicalPayload(row.payload) !== canonicalPayload(payload)) {
      const [boundStep] = row.objectiveStepId
        ? await withTenant(tenantId, (db) => db.select({ decision: workObjectiveSteps.decision }).from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, row.objectiveStepId!))).limit(1))
        : [];
      const immutableDecision = boundStep?.decision && typeof boundStep.decision === "object" && !Array.isArray(boundStep.decision)
        ? boundStep.decision as Record<string, unknown>
        : null;
      const matchesImmutableDecision = immutableDecision?.kind === "action"
        && immutableDecision.actionType === actionType
        && canonicalPayload(immutableDecision.payload) === canonicalPayload(payload);
      if (!matchesImmutableDecision) throw new Error("Objective action idempotency key is already bound to a different typed action");
    }
    const action: DomainAction = {
      id: row.id,
      tenantId: row.tenantId,
      actionType: row.actionType,
      payload: row.payload as Record<string, unknown>,
      policyId: row.policyId, policyVersion: row.policyVersion,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      workId: row.workId,
      plannerAttemptId: row.plannerAttemptId,
      planRevisionId: row.planRevisionId,
      planNodeId: row.planNodeId,
      initiatedBy: row.initiatedBy,
      authorityDecisionId: row.authorityDecisionId,
      authorityRevision: row.authorityRevision,
      authorityContext: row.authorityContext as Record<string, unknown>,
      objectiveStepId: row.objectiveStepId,
    };
    await opts.onActionPersisted?.(action);
    if (["pending", "approved", "executing", "completed", "rejected", "failed", "needs_human_review", "blocked_integration_unavailable"].includes(row.status)) {
      return {
        action,
        result: row.status === "completed"
          ? { status: "success", output: { idempotent: true, status: row.status } }
          : row.status === "pending" || row.status === "needs_human_review" || row.status === "approved" || row.status === "executing"
            ? { status: "success", output: { idempotent: true, status: row.status,
              gated: row.status === "pending" || row.status === "needs_human_review",
              pendingConfirmation: row.status === "pending" || row.status === "needs_human_review" } }
            : { status: "failure", output: { idempotent: true, status: row.status }, error: `Action is ${row.status}` },
      };
    }
    await appendEpisode(tenantId, action.id, "planned", { source: opts.source ?? "system_scan" }, { actionType });
    const policy = await this.loadPolicy(action);
    // Real bug found while building Phase 3's e2e proof test: unlike the LLM-planner
    // path (planner.ts:327, sets policyId at insert time), draftKnownAction — the
    // shared primitive every governed proactive source uses — never
    // persisted policyId onto the domain_actions row, even when loadPolicy() resolved a
    // real, versioned policy. openReceiptForFirstClaim (workflow-runtime/src/steps.ts)
    // reads policyId straight off that row, so every system-originated receipt's
    // policyApplied silently came back null — active runtime drafts must never
    // traffic, not an edge case. version 0 is defaultPolicy()'s sentinel for "no real
    // row exists" (index.ts:58) — only persist a real, stored policy's id, never that.
    if (policy.version && policy.version > 0 && policy.id !== action.policyId) {
      await withTenant(tenantId, (db) => db.update(domainActions).set({ policyId: policy.id, policyVersion: policy.version }).where(eq(domainActions.id, action.id)));
      action.policyId = policy.id;
      action.policyVersion = policy.version;
    }
    const result = await this.executor.execute(action, policy, { reviewBeforeExecution: opts.reviewBeforeExecution });
    await this.reflectWithRetry(action, policy, result);
    return { action, result };
  }

  async draftObjectiveAction(params: {
    tenantId: string;
    actionType: string;
    payload: Record<string, unknown>;
    workId: string;
    instructionId: string | null;
    initiatedBy: string | null;
    authorityContext: Record<string, unknown>;
    objectiveStepId: string;
    actionId: string;
    plannerAttemptId: string;
    planRevisionId: string;
    planNodeId: string;
  }): Promise<{ action: DomainAction; result: ExecutionResult }> {
    return this.draftKnownAction(params.actionType, params.payload, params.tenantId, {
      source: "objective_loop",
      actionId: params.actionId,
      workId: params.workId,
      instructionId: params.instructionId,
      initiatedBy: params.initiatedBy,
      authorityContext: params.authorityContext,
      objectiveStepId: params.objectiveStepId,
      plannerAttemptId: params.plannerAttemptId,
      planRevisionId: params.planRevisionId,
      planNodeId: params.planNodeId,
    });
  }

  /**
   * Claims an approved action before execution. The conditional status transition is
   * the database concurrency boundary: exactly one caller can turn approved into
   * executing, so duplicate HTTP/webhook deliveries never duplicate a side effect.
   */
  async runAction(actionId: string, tenantId: string, approvedBy?: string): Promise<ExecutionResult> {
    await resolveTenantVertical(tenantId);
    await ensureSecretsLoaded();
    const row = await withTenant(tenantId, async (db) => {
      // Status alone is never approval evidence. decide() writes this immutable
      // episode in the same transaction as its pending→approved transition; requiring
      // it prevents a bare forged SQL status mutation from claiming execution.
      const [approval] = await db
        .select({ id: actionLog.id, output: actionLog.output })
        .from(actionLog)
        .where(and(eq(actionLog.domainActionId, actionId), eq(actionLog.tenantId, tenantId), eq(actionLog.step, "confirmed")))
        .orderBy(desc(actionLog.timestamp))
        .limit(1);
      const [currentBeforeClaim] = await db.select().from(domainActions).where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId))).limit(1);
      if (currentBeforeClaim?.planRevisionId && !["completed", "failed", "rejected"].includes(currentBeforeClaim.status)) {
        if (!currentBeforeClaim.workId) return { claimed: null, current: currentBeforeClaim, stalePlanBoundary: true as const };
        const [planRevision] = await db.select({ status: workPlanRevisions.status }).from(workPlanRevisions).where(and(
          eq(workPlanRevisions.tenantId, tenantId),
          eq(workPlanRevisions.id, currentBeforeClaim.planRevisionId),
          eq(workPlanRevisions.workId, currentBeforeClaim.workId),
        )).limit(1);
        if (planRevision?.status !== "active") return { claimed: null, current: currentBeforeClaim, stalePlanBoundary: true as const };
      }
      if (currentBeforeClaim && isRetiredWaterAction(currentBeforeClaim.actionType)) {
        return { claimed: null, current: currentBeforeClaim, retiredBoundary: true as const };
      }
      if (currentBeforeClaim && currentBeforeClaim.status !== "completed") {
        try {
          await assertActionNotCancelledTx(db, {
            tenantId,
            instructionId: currentBeforeClaim.instructionId,
            workId: currentBeforeClaim.workId,
          });
        } catch (error) {
          if (error instanceof ActionCancellationConflictError) {
            return { claimed: null, current: currentBeforeClaim, cancelledBoundary: true as const };
          }
          throw error;
        }
      }
      const [effect] = currentBeforeClaim?.businessEffectId
        ? await db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, currentBeforeClaim.businessEffectId))).limit(1)
        : [];
      const approvalOutput = approval?.output && typeof approval.output === "object" ? approval.output as Record<string, unknown> : {};
      const requiresEffect = Boolean(currentBeforeClaim && isConsequentialAction(currentBeforeClaim.actionType, currentBeforeClaim.payload as Record<string, unknown>));
      const validApproval = Boolean(approval && (!requiresEffect || (effect && approvalOutput.businessEffectId === effect.id && approvalOutput.authorizedEffectHash === effect.semanticHash)));
      if (validApproval && requiresEffect && currentBeforeClaim?.status === "approved") {
        return { claimed: null, current: currentBeforeClaim, consequentialReady: true as const };
      }
      const [claimed] = validApproval
        ? await db
            .update(domainActions)
            .set({ status: "executing", executionStartedAt: new Date() })
            .where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId), eq(domainActions.status, "approved")))
            .returning()
        : [];
      if (claimed) return { claimed, current: claimed };
      const [current] = currentBeforeClaim ? [currentBeforeClaim] : await db.select().from(domainActions).where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId))).limit(1);
      return { claimed: null, current };
    });
    if (!row.current) return { status: "failure", output: {}, error: "Action not found" };
    if (("retiredBoundary" in row && row.retiredBoundary) || isRetiredWaterAction(row.current.actionType)) {
      return { status: "failure", output: { code: "RETIRED_VERTICAL" }, error: new RetiredVerticalError("water").message, errorKind: "terminal" };
    }
    if ("cancelledBoundary" in row && row.cancelledBoundary) {
      return { status: "failure", output: { cancelled: true }, error: "Execution refused: the instruction or Work item is cancelled." };
    }
    if ("stalePlanBoundary" in row && row.stalePlanBoundary) {
      return { status: "failure", output: { code: "PLAN_REVISION_NOT_ACTIVE", planRevisionId: row.current.planRevisionId }, error: "Execution refused: the DomainAction belongs to a superseded or terminal PlanRevision." };
    }
    if ("consequentialReady" in row && row.consequentialReady) {
      const durable = await authorizeActionExecution({
        tenantId,
        actionId,
        approvedBy,
        authorizationSource: "human_approval",
      });
      if (row.current.workId) await reconcileWorkStatus(tenantId, row.current.workId);
      return { status: "success", output: { authorized: true, durable: true, queued: true, durableWorkerExecution: true, ...durable }, expected: { durableWorkerExecution: true } };
    }
    if (!row.claimed) {
      if (row.current.status !== "executing" && row.current.status !== "completed") {
        return {
          status: "failure",
          output: {},
          error: `Action is ${row.current.status}, not approved — the confirmation gate has not cleared.`,
        };
      }
      if (row.current.status === "completed") await resumeObjectiveForAction(tenantId, actionId).catch(() => false);
      return {
        status: "success",
        output: { idempotent: true, status: row.current.status },
      };
    }
    const claimed = row.claimed;
    const freshAuthority = await revalidateActionExecution(tenantId, actionId);
    if (freshAuthority.outcome !== "allowed") {
      await withTenant(tenantId, (db) => db.update(domainActions).set({ status: "needs_human_review", executionStartedAt: null }).where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId), eq(domainActions.status, "executing"))));
      await appendEpisode(tenantId, actionId, "execution_authority_denied", { priorApprover: approvedBy ?? null }, { decisionId: freshAuthority.id, revision: freshAuthority.authorityRevision, reasonCode: freshAuthority.reasonCode });
      if (claimed.workId) await reconcileWorkStatus(tenantId, claimed.workId);
      await resumeObjectiveForAction(tenantId, actionId).catch(() => false);
      return { status: "failure", output: { authorityDecisionId: freshAuthority.id }, error: `Authority denied before execution: ${freshAuthority.reasonCode}` };
    }
    if (claimed.workId) {
      await transitionWork(tenantId, claimed.workId, "executing", "action_execution_claimed", { actionId: claimed.id });
    }
    const action: DomainAction = {
      id: claimed.id,
      tenantId: claimed.tenantId,
      actionType: claimed.actionType,
      payload: claimed.payload as Record<string, unknown>,
      policyId: claimed.policyId, policyVersion: claimed.policyVersion,
      status: claimed.status,
      createdAt: claimed.createdAt.toISOString(),
      workId: claimed.workId,
      plannerAttemptId: claimed.plannerAttemptId,
      initiatedBy: claimed.initiatedBy,
      authorityDecisionId: claimed.authorityDecisionId,
      authorityRevision: claimed.authorityRevision,
      authorityContext: claimed.authorityContext as Record<string, unknown>,
      objectiveStepId: claimed.objectiveStepId,
      businessEffectId: claimed.businessEffectId,
      approvedBy,
    };
    const policy = await this.loadPolicy(action);
    const result = await this.executor.execute(action, policy);
    await this.reflectWithRetry(action, policy, result);
    await this.dispatchReadyPlanActions(tenantId, row.claimed.planId);
    if (claimed.workId) await reconcileWorkStatus(tenantId, claimed.workId);
    await resumeObjectiveForAction(tenantId, actionId).catch(() => false);
    return result;
  }

  /**
   * B2.T6: a terminal runtime receipt is a new planning input, never an excuse to
   * mutate the old DAG. We claim one repair lineage row atomically, ask the ordinary
   * planner for a revised remainder, then put the resulting roots through the same
   * validation/confirmation executor every other plan uses.
   */
  async repairPlanAfterTerminalFailure(tenantId: string, domainActionId: string, workflowStepId: string): Promise<void> {
    const [sourceAction, receipt] = await withTenant(tenantId, async (db) => {
      const [action] = await db
        .select()
        .from(domainActions)
        .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, domainActionId)))
        .limit(1);
      const [latestReceipt] = await db
        .select()
        .from(decisionReceipts)
        .where(and(eq(decisionReceipts.tenantId, tenantId), eq(decisionReceipts.workflowStepId, workflowStepId), eq(decisionReceipts.domainActionId, domainActionId)))
        .orderBy(desc(decisionReceipts.createdAt))
        .limit(1);
      return [action, latestReceipt] as const;
    });
    if (!sourceAction?.planId || !receipt) return;
    // Failed step receipts store their terminal classification in `failure`, while
    // successful ones store data in `actualResult`; keep that receipt shape intact
    // when handing it back to the planner.
    const failure = (receipt.failure ?? null) as Record<string, unknown> | null;
    if (failure?.errorKind !== "terminal") return;
    const terminalReceipt = { failure, actualResult: receipt.actualResult ?? null };
    const activeParent = sourceAction.workId && sourceAction.planRevisionId
      ? await activeWorkPlanRevision(tenantId, sourceAction.workId)
      : null;
    // A terminal receipt from an old/superseded revision is historical evidence,
    // not authority to create another child or replay its side effects.
    if (sourceAction.planRevisionId && activeParent?.id !== sourceAction.planRevisionId) return;

    // Unique failed_domain_action_id is the concurrency boundary: duplicate jobs or
    // repeated worker delivery cannot create two competing repair plans.
    const [claim] = await withTenant(tenantId, (db) =>
      db
        .insert(planRepairs)
        .values({
          tenantId,
          workId: sourceAction.workId,
          failedDomainActionId: domainActionId,
          sourcePlanId: sourceAction.planId!,
          terminalReceipt,
          status: "planning",
        })
        .onConflictDoNothing()
        .returning(),
    );
    if (!claim) return;
    if (sourceAction.workId) {
      await transitionWork(tenantId, sourceAction.workId, "recovery", "recovery_started", {
        planRepairId: claim.id,
        failedDomainActionId: domainActionId,
        workflowStepId,
      }, { recovery: { status: "planning", planRepairId: claim.id, failedDomainActionId: domainActionId } });
    }

    let repairPlannerAttemptId: string | null = null;
    try {
      const remainderPlus = await withTenant(tenantId, (db) =>
        db
          .select({ actionType: domainActions.actionType, payload: domainActions.payload, status: domainActions.status, dependsOn: domainActions.dependsOn })
          .from(domainActions)
          .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.planId, sourceAction.planId!), inArray(domainActions.status, ["draft", "pending"])))
          .orderBy(domainActions.createdAt, domainActions.id)
          .limit(MAX_HIGH_EGRESS_ROWS + 1),
      );
      if (remainderPlus.length > MAX_HIGH_EGRESS_ROWS) throw new Error(`Plan repair read exceeded ${MAX_HIGH_EGRESS_ROWS} actions; recovery planning is stopped until the remainder is narrowed`);
      const remainder = remainderPlus;
      if (remainder.length === 0) {
        await withTenant(tenantId, (db) => db.update(planRepairs).set({ status: "no_remainder", proposedAt: new Date() }).where(eq(planRepairs.id, claim.id)));
        await appendEpisode(tenantId, domainActionId, "plan_repair", { receipt: terminalReceipt }, { status: "no_remainder", sourcePlanId: sourceAction.planId });
        if (sourceAction.workId) {
          await transitionWork(tenantId, sourceAction.workId, "failed", "recovery_exhausted", {
            planRepairId: claim.id,
            reason: "no_remainder",
          }, { recovery: { status: "no_remainder", planRepairId: claim.id } });
        }
        return;
      }
      const repairInput = {
        kind: "terminal_plan_repair",
        sourcePlanId: sourceAction.planId,
        failedAction: { actionType: sourceAction.actionType, payload: sourceAction.payload },
        terminalReceipt,
        unfinishedRemainder: remainder,
        instruction: "Return only the revised remaining business actions needed after this terminal failure. Do not repeat completed work; preserve dependencies where still required.",
      };
      const instruction = JSON.stringify(repairInput);
      if (!sourceAction.workId) throw new Error("Recovery planning requires a Work-scoped planner attempt");
      const input = await latestRoutedWorkInput(tenantId, sourceAction.workId);
      if (!input || (activeParent && activeParent.workInputId !== input.id)) throw new Error("Recovery requires the original WorkInput");
      const execution = await workExecutionContext(tenantId, sourceAction.workId);
      if (!execution) throw new Error("Recovery requires an active Work owner");
      const recoveryContext = execution.ctx;
      const attempt = await beginWorkPlannerAttempt({
        tenantId, workId: sourceAction.workId, workInputId: input.id, attemptKey: `repair:${claim.id}`,
      });
      requireFreshPlannerAttempt(sourceAction.workId, attempt);
      repairPlannerAttemptId = attempt.id;
      const verifiedNodeRows = sourceAction.planRevisionId
        ? await withTenant(tenantId, (db) => db.select({ planNodeId: domainActions.planNodeId }).from(domainActions)
            .innerJoin(businessEffects, and(eq(businessEffects.tenantId, domainActions.tenantId), eq(businessEffects.domainActionId, domainActions.id)))
            .where(and(
              eq(domainActions.tenantId, tenantId),
              eq(domainActions.planRevisionId, sourceAction.planRevisionId!),
              eq(businessEffects.status, "verified"),
            ))
            .limit(MAX_HIGH_EGRESS_ROWS + 1))
        : [];
      if (verifiedNodeRows.length > MAX_HIGH_EGRESS_ROWS) throw new Error(`Plan repair evidence exceeded ${MAX_HIGH_EGRESS_ROWS} actions; recovery planning is stopped until the evidence is narrowed`);
      const verifiedNodeIds = new Set(verifiedNodeRows.flatMap((row) => row.planNodeId ?? []));
      const parentGraph = activeParent?.planGraph && typeof activeParent.planGraph === "object" && !Array.isArray(activeParent.planGraph)
        ? activeParent.planGraph as { nodes?: Array<{ id?: string; semanticHash?: string; kind?: string; irreversible?: boolean }> }
        : null;
      const priorVerifiedEffectHashes = (parentGraph?.nodes ?? []).flatMap((node) =>
        node.kind === "action" && node.irreversible === true && node.id && verifiedNodeIds.has(node.id) && typeof node.semanticHash === "string"
          ? [node.semanticHash]
          : [],
      );
      // Re-open the accepted cut, including on a long-lived worker. Never
      // inherit the prior owner's conversation or a transport session cache.
      const scope = { ctx: recoveryContext, workId: sourceAction.workId, workInputId: input.id };
      const mission = await plannerMission(scope, input.instructionText);
      const recoveryConversation = await loadWorkInputConversation({ ...scope, handoff: true });
      const memory = objectiveConversationMemory(recoveryConversation);
      const repaired = await this.planner.plan(instruction, recoveryContext, memory, {
        mission, recoveryConversation,
        modelSelection: input.modelSelection ?? undefined,
        originalInstruction: input.instructionText,
        instructionId: sourceAction.instructionId ?? undefined,
        workId: sourceAction.workId,
        workInputId: input.id,
        plannerAttemptId: repairPlannerAttemptId,
        parentRevisionId: sourceAction.planRevisionId ?? undefined,
        priorVerifiedEffectHashes,
      });
      await mission?.assertCurrent();
      const materialized = await selectAndMaterializePlan({
        planning: repaired,
        tenantContext: recoveryContext,
        workId: sourceAction.workId,
        workInputId: input.id,
        plannerAttemptId: repairPlannerAttemptId,
        instructionId: sourceAction.instructionId ?? undefined,
        parentRevisionId: sourceAction.planRevisionId ?? null,
        reason: "failure",
      });
      await finishWorkPlannerAttempt({
        tenantId,
        attemptId: repairPlannerAttemptId,
        status: "succeeded",
        plannerResult: { route: "recovery", planRevisionId: materialized.planRevisionId, actionCount: materialized.actions.length, actionIds: materialized.actions.map((action) => action.id) },
      });
      const repairPlanId = materialized.planRevisionId;
      if (repairPlanId) {
        await withTenant(tenantId, (db) =>
          db.update(domainActions).set({ repairedFromPlanId: sourceAction.planId }).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.planId, repairPlanId))),
        );
      }
      await withTenant(tenantId, (db) =>
        db.update(planRepairs).set({ repairPlanId, status: materialized.actions.length > 0 ? "proposed" : "no_remainder", proposedAt: new Date() }).where(eq(planRepairs.id, claim.id)),
      );
      await appendEpisode(tenantId, domainActionId, "plan_repair", { receipt: terminalReceipt, unfinishedRemainder: remainder }, { sourcePlanId: sourceAction.planId, repairPlanId, actionIds: materialized.actions.map((action) => action.id) });
      if (repairPlanId) await this.dispatchReadyPlanActions(tenantId, repairPlanId);
      if (sourceAction.workId) {
        await transitionWork(tenantId, sourceAction.workId, "recovery", "recovery_planned", {
          planRepairId: claim.id,
          repairPlanId,
          actionIds: materialized.actions.map((action) => action.id),
        }, { recovery: { status: materialized.actions.length > 0 ? "proposed" : "no_remainder", planRepairId: claim.id, repairPlanId } });
        await reconcileWorkStatus(tenantId, sourceAction.workId);
      }
    } catch (err) {
      await withTenant(tenantId, (db) => db.update(planRepairs).set({ status: "failed" }).where(eq(planRepairs.id, claim.id))).catch(() => undefined);
      if (repairPlannerAttemptId) {
        const plannerFailure = workFailure(err, "Recovery planning failed");
        await finishWorkPlannerAttempt({
          tenantId,
          attemptId: repairPlannerAttemptId,
          status: plannerFailure.timeout ? "timed_out" : "failed",
          failure: plannerFailure,
        }).catch(() => undefined);
      }
      if (sourceAction.workId) {
        const failure = workFailure(err, "Recovery planning failed");
        await transitionWork(tenantId, sourceAction.workId, "failed", "recovery_failed", failure, { failure, recovery: { status: "failed", planRepairId: claim.id } }).catch(() => undefined);
      }
      throw err;
    }
  }

  // Policies change rarely; a short TTL cache removes a DB round trip from every
  // execution without letting edits go stale for more than 30 seconds.
  private policyCache = new Map<string, { at: number; policy: DomainPolicy }>();

  async loadPolicy(action: DomainAction): Promise<DomainPolicy> {
    const cacheKey = `${action.tenantId}:${action.policyId ?? action.actionType}:${action.policyVersion ?? "current"}`;
    const cached = this.policyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 30_000) return cached.policy;
    const row = await withTenant(action.tenantId, async (db) => {
      // Explicit tenantId filter, not just RLS scoping — defense in depth (a role
      // that owns these tables, as local dev connections typically do, bypasses RLS
      // entirely regardless of FORCE ROW LEVEL SECURITY; without this, an
      // unqualified `.limit(1)` by actionType alone can non-deterministically pick
      // up another tenant's policy row for the same action_type). Same convention
      // All worker handlers follow the same failure-kind contract.
      const [revision] = action.policyId
        ? await db.select().from(domainPolicyRevisions).where(and(eq(domainPolicyRevisions.policyId, action.policyId), eq(domainPolicyRevisions.tenantId, action.tenantId), action.policyVersion ? eq(domainPolicyRevisions.version, action.policyVersion) : lte(domainPolicyRevisions.effectiveFrom, new Date()))).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version)).limit(1)
        : await db.select().from(domainPolicyRevisions).where(and(eq(domainPolicyRevisions.actionType, action.actionType), eq(domainPolicyRevisions.tenantId, action.tenantId), lte(domainPolicyRevisions.effectiveFrom, new Date()))).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version)).limit(1);
      return revision;
    });
    const policy: DomainPolicy = !row
      ? defaultPolicy(action.tenantId, action.actionType)
      : {
          // `row` comes from domainPolicyRevisions (queried above for versioned
          // lookups), which has its OWN `id` distinct from the `domain_policies`
          // row it's a revision of — that parent id lives in `row.policyId`.
          // Using `row.id` here wrote a domain_policy_revisions id into
          // domain_actions.policy_id, which foreign-keys to domain_policies(id),
          // so every draftKnownAction call that resolved a real (version > 0)
          // policy failed with "violates foreign key constraint
          // domain_actions_policy_id_fkey" — this broke registered actions and
          // every proactive scan.
          id: row.policyId,
          tenantId: row.tenantId,
          actionType: row.actionType,
          policy: row.policy as Record<string, unknown>,
          requiresConfirmation: row.requiresConfirmation,
          confirmationTemplate: row.confirmationTemplate,
          modelProvider: row.modelProvider ?? undefined,
          confirmationTimeoutHours: row.confirmationTimeoutHours ?? undefined,
          version: row.version,
        };
    this.policyCache.set(cacheKey, { at: Date.now(), policy });
    return policy;
  }

  /**
   * Voice/console-shared decision path. The state transition and its audit entry are
   * one transaction; the conditional UPDATE is the single winner under concurrent
   * approvals. decidedBy records the channel ("voice:<callId>" or a user id).
   */
  async decide(
    actionId: string,
    tenantId: string,
    decision: "approve" | "reject" | "escalate",
    decidedBy: string,
    opts?: { role?: string; note?: string | null; reason?: string | null; typedConfirmation?: boolean; expectedEffectHash?: string },
  ): Promise<ExecutionResult> {
    if (decision === "approve") {
      const [reviewed] = await withTenant(tenantId, (db) => db.select({ semanticHash: businessEffects.semanticHash })
        .from(domainActions)
        .leftJoin(businessEffects, and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, domainActions.businessEffectId)))
        .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId)))
        .limit(1));
      if ((reviewed?.semanticHash && !opts?.expectedEffectHash)
          || (opts?.expectedEffectHash && reviewed?.semanticHash !== opts.expectedEffectHash)) {
        return { status: "failure", output: { effectMismatch: true }, error: "The Business Effect differs from the reviewed version. Refresh and review again." };
      }
    }
    const humanDecision = decision === "approve" || decision === "reject";
    const approverAuthority = humanDecision
      ? await evaluateActionApproval({ tenantId, userId: decidedBy, employeeId: /^[0-9a-f-]{36}$/i.test(decidedBy) ? decidedBy : undefined, role: (opts?.role as Role | undefined) ?? "owner" }, actionId)
      : null;
    if (approverAuthority && approverAuthority.outcome !== "allowed") {
      return { status: "failure", output: { authorityDecisionId: approverAuthority.id }, error: `Authority denied: ${approverAuthority.reasonCode}` };
    }
    if (decision === "approve" && approverAuthority?.approvalStep?.final === false) {
      const advanced = await withTenant(tenantId, async (db) => {
        const [action] = await db
          .select({ instructionId: domainActions.instructionId, workId: domainActions.workId })
          .from(domainActions)
          .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId)))
          .limit(1);
        if (!action) return { found: false as const, cancelled: false as const };
        try {
          await assertActionNotCancelledTx(db, {
            tenantId,
            instructionId: action.instructionId,
            workId: action.workId,
          });
        } catch (error) {
          if (error instanceof ActionCancellationConflictError) {
            return { found: true as const, cancelled: true as const };
          }
          throw error;
        }
        await finalizeApprovalAuthorityTx(db, {
          tenantId,
          actionId,
          decision,
          approverId: decidedBy,
          authority: approverAuthority,
        });
        return { found: true as const, cancelled: false as const };
      }).catch((error: unknown) => {
        if (error instanceof ApprovalBasisChangedError) return { conflict: error.message };
        throw error;
      });
      if ("conflict" in advanced) return { status: "failure", output: { staleApproval: true }, error: advanced.conflict };
      if (!advanced.found) return { status: "failure", output: {}, error: "Action not found" };
      if (advanced.cancelled) {
        return { status: "failure", output: { cancelled: true }, error: "Approval refused: the instruction or Work item is cancelled." };
      }
      await appendEpisode(tenantId, actionId, "approval_chain_advanced", { by: decidedBy, authorityDecisionId: approverAuthority.id }, { awaitingNextApproval: true });
      return { status: "success", output: { awaitingNextApproval: true, authorityDecisionId: approverAuthority.id } };
    }
    if (decision === "approve" && requiresTypedConfirmation((await this.actionTypeForDecision(actionId, tenantId)) ?? "") && opts?.typedConfirmation !== true) {
      return {
        status: "failure",
        output: { requiresTypedConfirmation: true },
        error: "This action requires explicit typed confirmation before it can be approved.",
      };
    }
    // Escalate is non-terminal (pending -> needs_human_review, still awaiting a
    // human): it only ever moves a genuinely still-pending action, never one already
    // under review (that transition is a no-op, handled by the idempotent branch
    // below via the source-status check).
    const fromStatuses = decision === "escalate" ? (["pending"] as const) : (["pending", "needs_human_review"] as const);
    const toStatus = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "needs_human_review";
    const transition = await withTenant(tenantId, async (db) => {
      if (approverAuthority) {
        const [state] = await db.select({ revision: authorityStates.revision }).from(authorityStates).where(eq(authorityStates.tenantId, tenantId)).limit(1);
        if ((state?.revision ?? 1) !== approverAuthority.authorityRevision) return { claimed: null, current: null, staleAuthority: true as const };
      }
      const [before] = await db.select().from(domainActions).where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId))).limit(1);
      // A completed action is already the durable result of an earlier approval.
      // Replaying the same approval after the owning Work reaches its terminal
      // state is a safe idempotent no-op; do not reinterpret the now-completed
      // Work as a cancellation boundary.
      if (decision === "approve" && before?.status === "completed") {
        return { claimed: null, current: before };
      }
      const authorityContext = before?.authorityContext;
      if (decision === "approve" && authorityContext && typeof authorityContext === "object" && "liveControl" in authorityContext) {
        // V5 command authorization joins this transaction later. Take its S5
        // portfolio lock before the cancellation check takes the material lock.
        await transactionClient(db).query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`s5-portfolio:${tenantId}`]);
      }
      if (decision !== "reject" && before) {
        try {
          await assertActionNotCancelledTx(db, {
            tenantId,
            instructionId: before.instructionId,
            workId: before.workId,
          });
        } catch (error) {
          if (error instanceof ActionCancellationConflictError) {
            return { claimed: null, current: before, cancelledBoundary: true as const };
          }
          throw error;
        }
      }
      const [effect] = before?.businessEffectId
        ? await db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, before.businessEffectId))).limit(1)
        : [];
      if (decision === "approve" && ((effect && !opts?.expectedEffectHash)
          || (opts?.expectedEffectHash && effect?.semanticHash !== opts.expectedEffectHash))) {
        return { claimed: null, current: before ?? null, effectMismatch: true as const };
      }
      if (decision === "approve" && before && isConsequentialAction(before.actionType, before.payload as Record<string, unknown>) && !effect) {
        return { claimed: null, current: before, effectBoundary: true as const };
      }
      if (decision === "approve" && before && isDelegatedTestAction(before.actionType)) {
        const violation = !effect ? "Delegated approval requires its exact compiled Business Effect"
          : opts?.typedConfirmation !== true ? "Delegated approval requires explicit typed confirmation"
          : await delegatedEffectViolationTx(db, before, effect.effect as BusinessEffectSet, decidedBy);
        if (violation) return { claimed: null, current: before, staleApproval: violation };
      }
      const [claimed] = await db
        .update(domainActions)
        .set({ status: toStatus })
        .where(
          and(
            eq(domainActions.id, actionId),
            eq(domainActions.tenantId, tenantId),
            inArray(domainActions.status, [...fromStatuses]),
          ),
        )
        .returning();
      if (!claimed) {
        const [current] = await db.select().from(domainActions).where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId))).limit(1);
        return { claimed: null, current };
      }
      const [currentRevision] = decision === "approve" && claimed.policyId
        ? await db.select().from(domainPolicyRevisions).where(and(eq(domainPolicyRevisions.policyId, claimed.policyId), eq(domainPolicyRevisions.tenantId, tenantId), lte(domainPolicyRevisions.effectiveFrom, new Date()))).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version)).limit(1)
        : [];
      const [draftRevision] = decision === "approve" && before?.policyId && before.policyVersion
        ? await db.select().from(domainPolicyRevisions).where(and(eq(domainPolicyRevisions.policyId, before.policyId), eq(domainPolicyRevisions.version, before.policyVersion))).limit(1)
        : [];
      const policyDrift = draftRevision && currentRevision && draftRevision.version !== currentRevision.version
        ? { draftedVersion: draftRevision.version, approvedVersion: currentRevision.version, changed: {
            policy: JSON.stringify(draftRevision.policy) !== JSON.stringify(currentRevision.policy),
            requiresConfirmation: draftRevision.requiresConfirmation !== currentRevision.requiresConfirmation,
            confirmationTemplate: draftRevision.confirmationTemplate !== currentRevision.confirmationTemplate,
          } }
        : null;
      await db.insert(actionLog).values({
        tenantId,
        domainActionId: actionId,
        step: decision === "approve" ? "confirmed" : decision === "reject" ? "rejected" : "escalated",
        input: {
          by: decidedBy,
          policyVersion: before?.policyVersion ?? null,
          ...(opts?.role ? { role: opts.role } : {}),
          ...(decision === "approve" ? { typedConfirmation: opts?.typedConfirmation === true } : {}),
        },
        output: {
          channel: decidedBy.startsWith("voice:") ? "voice" : "console",
          businessEffectId: effect?.id ?? null,
          intendedEffectHash: effect?.semanticHash ?? null,
          authorizedEffectHash: decision === "approve" ? effect?.semanticHash ?? null : null,
          ...(decision === "approve" ? { note: opts?.note ?? null, policyDrift } : decision === "reject" ? { reason: opts?.reason ?? null } : { note: opts?.note ?? null }),
        },
      });
      if (approverAuthority && humanDecision) {
        await finalizeApprovalAuthorityTx(db, { tenantId, actionId, decision, approverId: decidedBy, authority: approverAuthority });
      }
      if (effect) {
        await db.update(businessEffects).set(decision === "approve"
          ? { status: "authorized", authorizedAt: new Date() }
          : decision === "reject"
            ? { status: "cancelled" }
            : { status: "compiled" })
          .where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, effect.id), eq(businessEffects.status, "compiled")));
      }
      const durableAction = decision === "approve" && effect
        ? await authorizeActionExecutionTx(db, {
            tenantId,
            actionId,
            approvedBy: decidedBy,
            authorityDecisionId: approverAuthority?.id,
            authorityRevision: approverAuthority?.authorityRevision,
            authorizationSource: "human_approval",
          })
        : null;
      if (durableAction) {
        return {
          claimed: { ...claimed, status: "executing" as const, executionStartedAt: new Date() },
          current: claimed,
          durableAction,
        };
      }
      return { claimed, current: claimed, durableAction: null, staleAuthority: false as const };
    }).catch((error: unknown) => {
      if (error instanceof ApprovalBasisChangedError) return { claimed: null, current: null, staleApproval: error.message };
      throw error;
    });
    if ("staleApproval" in transition) return { status: "failure", output: { staleApproval: true }, error: transition.staleApproval };
    if ("staleAuthority" in transition && transition.staleAuthority) {
      return { status: "failure", output: { staleAuthority: true }, error: "Authority changed while the decision was being applied; review the request again." };
    }
    if ("effectBoundary" in transition && transition.effectBoundary) {
      return { status: "failure", output: { effectBoundary: "effect_missing" }, error: "Approval refused: the consequential action has no frozen Business Effect." };
    }
    if ("effectMismatch" in transition && transition.effectMismatch) {
      return { status: "failure", output: { effectMismatch: true }, error: "The Business Effect differs from the reviewed version. Refresh and review again." };
    }
    if ("cancelledBoundary" in transition && transition.cancelledBoundary) {
      return {
        status: "failure",
        output: { cancelled: true },
        error: `${decision === "approve" ? "Approval" : "Escalation"} refused: the instruction or Work item is cancelled.`,
      };
    }
    if (!transition.current) return { status: "failure", output: {}, error: "Action not found" };
    if (!transition.claimed) {
      // For escalate specifically, an action already in needs_human_review is the
      // correct idempotent target state, not an error.
      if (decision === "escalate" && transition.current.status === "needs_human_review") {
        return { status: "success", output: { idempotent: true, status: transition.current.status } };
      }
      return { status: "success", output: { idempotent: true, status: transition.current.status } };
    }
    const row = transition.claimed;
    if ("durableAction" in transition && transition.durableAction) {
      if (row.instructionId) {
        await emitInstructionEvent(tenantId, row.instructionId, "executing", {
          actionId,
          commandId: transition.durableAction.commandId,
          workflowRunId: transition.durableAction.workflowRunId,
          queued: true,
          durable: true,
        }).catch(() => undefined);
      }
      if (row.workId) await reconcileWorkStatus(tenantId, row.workId);
      return {
        status: "success",
        output: {
          authorized: true,
          durable: true,
          queued: true,
          durableWorkerExecution: true,
          ...transition.durableAction,
        },
        expected: { durableWorkerExecution: true },
      };
    }
    if (decision === "reject") {
      // Best-effort: close a paused graph thread so it doesn't dangle waiting for a
      // resume that will never come. Never blocks the reject itself.
      await this.executor.close?.(actionId, tenantId, row.actionType).catch(() => undefined);
      // Rejection is scoped to this action. Emitting the instruction-level
      // `cancelled` phase here used to trip isInstructionCancelled() and could
      // suppress unrelated sibling actions in the same plan.
      if (row.instructionId) await emitInstructionEvent(tenantId, row.instructionId, "failed", {
        actionId,
        status: "rejected",
        rejected: true,
      }).catch(() => undefined);
      if (row.workId) await reconcileWorkStatus(tenantId, row.workId);
      await resumeObjectiveForAction(tenantId, actionId).catch(() => false);
      return { status: "success", output: { rejected: true } };
    }
    if (decision === "escalate") {
      // Stays open for a human, no executor thread to close, nothing to run yet.
      if (row.workId) await reconcileWorkStatus(tenantId, row.workId);
      return { status: "success", output: { escalated: true } };
    }
    if (row.instructionId) await emitInstructionEvent(tenantId, row.instructionId, "executing", { actionId }).catch(() => undefined);
    const result = await this.runAction(actionId, tenantId, decidedBy);
    if (row.instructionId) {
      const phase = result.status === "success" ? "completed" : "failed";
      await emitInstructionEvent(tenantId, row.instructionId, phase, { actionId, status: result.status }).catch(() => undefined);
    }
    if (row.workId) await reconcileWorkStatus(tenantId, row.workId);
    return result;
  }

  private async actionTypeForDecision(actionId: string, tenantId: string): Promise<string | null> {
    const [row] = await withTenant(tenantId, (db) =>
      db
        .select({ actionType: domainActions.actionType })
        .from(domainActions)
        .where(and(eq(domainActions.id, actionId), eq(domainActions.tenantId, tenantId)))
        .limit(1),
    );
    return row?.actionType ?? null;
  }

  /** Reflection loop: retry once on mismatch, escalate after that (§9). */
  private async reflectWithRetry(
    action: DomainAction,
    policy: DomainPolicy,
    result: ExecutionResult,
  ): Promise<void> {
    await recordPredictionDiff(action, result);
    const outcome = await this.reflection.evaluate(action, result);
    if (outcome.decision === "retry") {
      const retryResult = await this.executor.execute(action, policy);
      await this.reflection.evaluate(action, retryResult);
    }
  }

  private async rejectCancelledDrafts(tenantId: string, instructionId: string | undefined): Promise<void> {
    if (!instructionId) return;
    await withTenant(tenantId, async (db) => {
      // Keep the cancellation fence and its audit trail in one SQL statement. A
      // cancelled instruction can own many drafts; returning every id to Node just
      // to insert one audit row per id recreates the same row-egress failure mode.
      await db.execute(sql`
        WITH rejected AS (
          UPDATE finnor_os.domain_actions
             SET status = 'rejected'
           WHERE tenant_id = ${tenantId}::uuid
             AND instruction_id = ${instructionId}::uuid
             AND status = 'draft'
           RETURNING id, tenant_id
        )
        INSERT INTO finnor_os.action_log
          (tenant_id, domain_action_id, step, input, output)
        SELECT tenant_id,
               id,
               'rejected',
               jsonb_build_object('by', 'instruction_cancel', 'instructionId', ${instructionId}),
               jsonb_build_object('cancelledBeforeDispatch', true)
          FROM rejected
      `);
    });
  }

  private async instructionIdForPlan(tenantId: string, planId: string): Promise<string | null> {
    const [row] = await withTenant(tenantId, (db) =>
      db
        .select({ instructionId: domainActions.instructionId })
        .from(domainActions)
        .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.planId, planId)))
        .limit(1),
    );
    return row?.instructionId ?? null;
  }

  /** Persistent workers call this after a durable action settles. It restores the
   * same plan-DAG continuation the former synchronous runAction path performed,
   * deriving readiness only from canonical terminal action state. */
  async resumePlanForAction(actionId: string, tenantId: string): Promise<boolean> {
    const [action] = await withTenant(tenantId, (db) => db.select({
      planId: domainActions.planId,
      status: domainActions.status,
    }).from(domainActions).where(and(
      eq(domainActions.tenantId, tenantId),
      eq(domainActions.id, actionId),
    )).limit(1));
    if (!action?.planId || action.status !== "completed") return false;
    await this.dispatchReadyPlanActions(tenantId, action.planId);
    return true;
  }

  /** Sends newly-unblocked DAG nodes through the ordinary validation/gate path. */
  private async dispatchReadyPlanActions(tenantId: string, planId: string | null): Promise<void> {
    if (!planId) return;
    // Each pass consumes one topological layer. Pending approvals leave no ready
    // drafts, while auto-approved completions can make the following layer ready.
    for (;;) {
      const instructionId = await this.instructionIdForPlan(tenantId, planId);
      if (await isInstructionCancelled(tenantId, instructionId ?? undefined)) {
        await this.rejectCancelledDrafts(tenantId, instructionId ?? undefined);
        return;
      }
      const ready = await readyPlanActions(tenantId, planId);
      if (ready.length === 0) return;
      const reviewRows = await withTenant(tenantId, (db) => db.select({ domainActionId: actionLog.domainActionId }).from(actionLog).where(and(
        eq(actionLog.tenantId, tenantId),
        eq(actionLog.step, "review_required"),
        inArray(actionLog.domainActionId, ready.map((action) => action.id)),
      )));
      const reviewRequired = new Set(reviewRows.map((row) => row.domainActionId));
      await Promise.all(
        ready.map(async (action) => {
          const policy = await this.loadPolicy(action);
          const result = await this.executor.execute(action, policy, { reviewBeforeExecution: reviewRequired.has(action.id) });
          await this.reflectWithRetry(action, policy, result);
          if (action.workId) await reconcileWorkStatus(tenantId, action.workId);
        }),
      );
    }
  }
}

/** Convenience: resolve the model provider an action's policy asks for. An absent
 * policy pin follows the explicit planning/text route; it never falls through to a
 * legacy provider by accident. */
export function providerForPolicy(policy: DomainPolicy, channel: "voice" | "text" | "console" | "background" = "text") {
  return policy.modelProvider ? resolveProvider(policy.modelProvider) : resolveProviderForPurpose("planning", channel);
}
export * from "./workflow";
export { compactEmployeeConversation, ConversationCompactionJobSchema, loadWorkInputConversation } from "./conversation-memory";

export * from "./mission-memory";
