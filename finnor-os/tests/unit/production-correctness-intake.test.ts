import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const ids = {
  tenantId: "00000000-0000-4000-8000-0000000000a1",
  employeeId: "00000000-0000-4000-8000-0000000000a2",
  workId: "00000000-0000-4000-8000-0000000000a3",
  workInputId: "00000000-0000-4000-8000-0000000000a4",
  instructionId: "00000000-0000-4000-8000-0000000000a5",
  threadId: "00000000-0000-4000-8000-0000000000a6",
  userMessageId: "00000000-0000-4000-8000-0000000000a7",
  assistantMessageId: "00000000-0000-4000-8000-0000000000a8",
  objectiveLoopId: "00000000-0000-4000-8000-0000000000a9",
};

type MockReceivedWork = {
  workId: string;
  workInputId: string;
  instructionId: string;
  created: boolean;
  duplicate: boolean;
  status: "received" | "completed" | "failed" | "cancelled";
  finalOutcome: unknown;
};

type MockWorkAggregate = {
  work: { id: string; status: string; finalOutcome?: unknown } | null;
  actions: unknown[];
  objectiveLoop?: { id: string; state: string } | null;
} | null;

const mocks = vi.hoisted(() => {
  const receiveWork = vi.fn<() => Promise<MockReceivedWork>>(async () => ({
    workId: ids.workId,
    workInputId: ids.workInputId,
    instructionId: ids.instructionId,
    created: true,
    duplicate: false,
    status: "received",
    finalOutcome: null,
  }));
  const resolveOperatingInteractionContext = vi.fn(async ({ context }: { context?: unknown }) => context);
  const prepareEmployeeConversationTurn = vi.fn(async (_turn: Record<string, unknown>) => ({
    threadId: ids.threadId,
    employeeId: ids.employeeId,
    userMessage: { id: ids.userMessageId },
    duplicate: false,
    context: { resolution: { resolvedReferences: [], status: "resolved" } },
  }));
  const linkEmployeeConversationTurnToWork = vi.fn(async () => undefined);
  const persistEmployeeAssistantTurn = vi.fn(async () => ({
    id: ids.assistantMessageId,
    originalText: "Persisted assistant response",
    createdAt: "2026-08-25T00:00:00.000Z",
  }));
  const interpretOperationalQuery = vi.fn(() => ({ route: "planner" as const, reason: "mutation_or_advice" as const }));
  const interactionAwareOperationalDecision = vi.fn((decision: unknown) => decision);
  const classifyInstructionRoute = vi.fn((): { version: number; route: string; reasonCodes: string[] } => ({ version: 1, route: "ATOMIC_EFFECT", reasonCodes: ["strict_single_effect_candidate"] }));
  const handleInstructionResult = vi.fn(async (): Promise<{ actions: unknown[]; answer?: unknown }> => ({ actions: [] }));
  const startObjective = vi.fn(async () => ({
    workId: ids.workId,
    workInputId: ids.workInputId,
    instructionId: ids.instructionId,
    objectiveLoopId: ids.objectiveLoopId,
    state: "continue" as const,
    duplicate: false,
  }));
  const getOrchestrator = vi.fn(() => ({ handleInstructionResult, startObjective }));
  const enforceRouteRateLimit = vi.fn(async () => undefined);
  const enforceBatchBackpressure = vi.fn(async () => ({ action: "admit", saturated: false, reasons: [] }));
  const recordWorkResponse = vi.fn(async () => undefined);
  const readWorkInputResponse = vi.fn(async () => ({
    input: { instructionText: "Create a work order" }, queryExecutions: [], response: null,
  }));
  const transitionWork = vi.fn(async () => undefined);
  const workAggregate = vi.fn<() => Promise<MockWorkAggregate>>(async () => null);
  const ensureObjectiveIterationDelivery = vi.fn(async () => false);
  const logInfo = vi.fn();
  const assertEconomicReadReplyAccess = vi.fn(async () => undefined);
  const storedEconomicQuery = vi.fn();
  const withTenant = vi.fn(async () => []);
  const errorResponse = vi.fn((error: unknown) => Response.json({ error: String(error) }, { status: 500 }));
  return {
    receiveWork,
    resolveOperatingInteractionContext,
    prepareEmployeeConversationTurn,
    linkEmployeeConversationTurnToWork,
    persistEmployeeAssistantTurn,
    interpretOperationalQuery,
    interactionAwareOperationalDecision,
    classifyInstructionRoute,
    handleInstructionResult,
    startObjective,
    getOrchestrator,
    enforceRouteRateLimit,
    enforceBatchBackpressure,
    recordWorkResponse,
    readWorkInputResponse,
    transitionWork,
    workAggregate,
    ensureObjectiveIterationDelivery,
    logInfo,
    assertEconomicReadReplyAccess,
    storedEconomicQuery,
    withTenant,
    errorResponse,
  };
});

vi.mock("../../apps/api/lib/auth", () => ({
  requireContext: vi.fn(async () => ({ tenantId: ids.tenantId, userId: ids.employeeId, role: "owner", correlationId: "test-correlation" })),
  enforceRouteRateLimit: mocks.enforceRouteRateLimit,
  errorResponse: mocks.errorResponse,
}));
vi.mock("../../apps/api/lib/backpressure", () => ({ enforceBatchBackpressure: mocks.enforceBatchBackpressure }));
vi.mock("../../apps/api/lib/worker-readiness", () => ({ requireInteractiveWorkerReady: vi.fn(async () => undefined) }));
vi.mock("../../apps/api/lib/orchestrator", () => ({ getOrchestrator: mocks.getOrchestrator }));
vi.mock("@finnor/tools/logger", () => ({ getLogger: () => ({ info: mocks.logInfo }) }));
vi.mock("@finnor/db", () => ({
  receiveWork: mocks.receiveWork,
  recordWorkResponse: mocks.recordWorkResponse,
  readWorkInputResponse: mocks.readWorkInputResponse,
  transitionWork: mocks.transitionWork,
  recordWorkInputRoute: vi.fn(async () => undefined),
  workAggregate: mocks.workAggregate,
  WorkControlAuthorizationError: class WorkControlAuthorizationError extends Error {},
  withTenant: mocks.withTenant,
  WorkQueryInProgressError: class WorkQueryInProgressError extends Error {},
}));
vi.mock("@finnor/orchestration", async () => ({
  isStandaloneText: (await import("../../packages/orchestration/src/conversation-intent")).isStandaloneText,
  acceptedInstructionRoute: (decision: unknown) => decision,
  interpretOperationalQuery: mocks.interpretOperationalQuery,
  interactionAwareOperationalDecision: mocks.interactionAwareOperationalDecision,
  resolveInstructionRoute: mocks.classifyInstructionRoute,
  classifyInstructionRoute: mocks.classifyInstructionRoute,
  classifyConversationTurn: vi.fn(() => null),
  resolveOperatingInteractionContext: mocks.resolveOperatingInteractionContext,
  OperatingInteractionContextError: class OperatingInteractionContextError extends Error {},
  previewEmployeeConversationTurn: vi.fn(async () => ({ resolution: { resolvedReferences: [] }, exactRecentMessages: [] })),
  prepareEmployeeConversationTurn: mocks.prepareEmployeeConversationTurn,
  linkEmployeeConversationTurnToWork: mocks.linkEmployeeConversationTurnToWork,
  persistEmployeeAssistantTurn: mocks.persistEmployeeAssistantTurn,
  parseObjectiveSuccessCondition: vi.fn((condition: unknown) => condition),
  ensureObjectiveIterationDelivery: mocks.ensureObjectiveIterationDelivery,
  economicReadForInput: vi.fn(() => null),
  assertEconomicReadReplyAccess: mocks.assertEconomicReadReplyAccess,
  storedEconomicQuery: mocks.storedEconomicQuery,
  answerEconomicQuery: vi.fn(() => ({ spokenSummary: "version-specific protected answer" })),
}));

import { POST as actionsPOST } from "../../apps/api/app/api/actions/route";
import { POST as objectivesPOST } from "../../apps/api/app/api/objectives/route";
import { PeDomainError } from "@finnor/private-equity/src/types";

function request(path: string, body: Record<string, unknown>): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const received = (): MockReceivedWork => ({
  workId: ids.workId,
  workInputId: ids.workInputId,
  instructionId: ids.instructionId,
  created: true,
  duplicate: false,
  status: "received",
  finalOutcome: null,
});

const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("production-correctness intake boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.receiveWork.mockResolvedValue(received());
    mocks.workAggregate.mockReset();
    mocks.workAggregate.mockResolvedValue(null);
    mocks.persistEmployeeAssistantTurn.mockResolvedValue({
      id: ids.assistantMessageId,
      originalText: "Persisted assistant response",
      createdAt: "2026-08-25T00:00:00.000Z",
    });
  });

  afterAll(() => consoleError.mockRestore());

  it("retains a conversational answer for audit and replay without linking a Work to the thread", async () => {
    mocks.classifyInstructionRoute.mockReturnValueOnce({ version: 1, route: "CONVERSATION", reasonCodes: ["no_executable_intent"] });
    const answer = { kind: "answer", intent: "conversation", readOnly: true, spokenSummary: "Hello!" };
    mocks.handleInstructionResult.mockResolvedValueOnce({ actions: [], answer });
    const response = await actionsPOST(request("/api/actions", {
      instruction: "wassup", instructionId: ids.instructionId, threadId: ids.threadId,
    }));

    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(body).toMatchObject({ conversationOnly: true, answer, threadId: ids.threadId,
      assistantMessage: { workId: null, workInputId: null, outcomeRefs: [] } });
    expect(mocks.prepareEmployeeConversationTurn).toHaveBeenCalledWith(expect.objectContaining({ threadId: ids.threadId }));
    expect(mocks.prepareEmployeeConversationTurn.mock.calls[0]?.[0]).not.toHaveProperty("workId");
    expect(mocks.linkEmployeeConversationTurnToWork).not.toHaveBeenCalled();
    expect(mocks.persistEmployeeAssistantTurn).toHaveBeenCalledWith(expect.objectContaining({
      workId: ids.workId, linkWork: false,
      outcomeRefs: [{ kind: "conversation_answer" }],
    }));
    expect(mocks.recordWorkResponse).toHaveBeenCalled();
  });

  it("keeps action core success when assistant projection persistence fails", async () => {
    mocks.persistEmployeeAssistantTurn.mockRejectedValueOnce(new Error("assistant projection unavailable"));

    const response = await actionsPOST(request("/api/actions", { instruction: "Create a work order", channel: "text" }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body).toMatchObject({
      planned: [],
      workId: ids.workId,
      workInputId: ids.workInputId,
      instructionId: ids.instructionId,
      projectionWarnings: [{ stage: "assistant message", code: "projection_persistence_failed" }],
    });
    expect(mocks.transitionWork).not.toHaveBeenCalled();
    expect(mocks.recordWorkResponse).toHaveBeenCalledTimes(1);
  });

  it("serves the same version-bound replay only while the current access check passes", async () => {
    const stored = { query: { metadata: { queryId: "committed-original-result", durationMs: 1 }, result: { fact: "protected fixture" } } };
    const owned = { input: { instructionText: "Typed operational query: company_revenue" }, queryExecutions: [], response: stored };
    mocks.receiveWork.mockResolvedValue({ ...received(), duplicate: true, status: "completed" });
    mocks.readWorkInputResponse.mockResolvedValueOnce(owned as never).mockResolvedValueOnce(owned as never);
    mocks.storedEconomicQuery.mockReturnValue(stored.query);
    const post = () => actionsPOST(request("/api/actions", { instruction: "Typed operational query: company_revenue", channel: "text" }));

    const allowed = await post();
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toMatchObject(stored);
    expect(mocks.logInfo).toHaveBeenLastCalledWith({ event: "instruction_compute_receipt", compute: expect.objectContaining({
      reuse: "hit", resultId: "committed-original-result", executedLane: "replay", modelAttempts: [],
    }) });

    mocks.assertEconomicReadReplyAccess.mockRejectedValueOnce(new PeDomainError("PE_ENTITY_NOT_FOUND", "Revoked source permission"));
    const denied = await post();
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain("protected fixture");
    expect(denied.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenLastCalledWith({ event: "instruction_compute_receipt", compute: expect.objectContaining({
      reuse: "denied", resultId: null, status: 404,
    }) });
    mocks.storedEconomicQuery.mockReset();
  });

  it("keeps the clarification question out of the durable action reference", async () => {
    const question = "Which fixture acquisition at 7850 do you mean?";
    mocks.prepareEmployeeConversationTurn.mockResolvedValueOnce({
      threadId: ids.threadId, employeeId: ids.employeeId, userMessage: { id: ids.userMessageId }, duplicate: false,
      context: { resolution: { resolvedReferences: [], status: "clarification_required" } },
    });
    mocks.handleInstructionResult.mockResolvedValueOnce({
      actions: [{ id: ids.instructionId, actionType: "clarification_request", payload: { question }, status: "pending" }],
    });
    const response = await objectivesPOST(request("/api/objectives", { objective: "Clarify this", channel: "text" }));
    const body = await response.json();
    expect(body.planned[0].payload.question).toBe(question);
    expect(mocks.persistEmployeeAssistantTurn).toHaveBeenCalledWith(expect.objectContaining({
      workId: ids.workId, workInputId: ids.workInputId, text: question,
      referenceText: expect.stringMatching(/original Work/),
      outcomeRefs: [{ kind: "domain_action", id: ids.instructionId, status: "pending" }],
    }));
    expect(mocks.persistEmployeeAssistantTurn).not.toHaveBeenCalledWith(expect.objectContaining({
      referenceText: expect.stringMatching(/fixture|7850/),
    }));
  });

  it("keeps objective core success when assistant projection persistence fails", async () => {
    mocks.persistEmployeeAssistantTurn.mockRejectedValueOnce(new Error("assistant projection unavailable"));

    const response = await objectivesPOST(request("/api/objectives", { objective: "Own this outcome", channel: "text" }));
    const body = await response.json();

    expect(response.status).toBe(202);
    expect(body).toMatchObject({
      objective: { workId: ids.workId, objectiveLoopId: ids.objectiveLoopId, duplicate: false },
      projectionWarnings: [{ stage: "assistant message", code: "projection_persistence_failed" }],
    });
  });

  it("returns core success with an explicit warning when exact action replay persistence fails", async () => {
    mocks.recordWorkResponse.mockRejectedValueOnce(new Error("response projection unavailable"));

    const response = await actionsPOST(request("/api/actions", { instruction: "Create a work order", channel: "text" }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.projectionWarnings).toContainEqual({ stage: "response", code: "projection_persistence_failed" });
    expect(mocks.transitionWork).not.toHaveBeenCalled();
  });

  it("preserves duplicate action replay status and cached response shape", async () => {
    mocks.receiveWork.mockResolvedValueOnce({ ...received(), duplicate: true, status: "completed", finalOutcome: { response: { planned: [{ id: "cached-action" }], workId: ids.workId, threadId: ids.threadId } } });
    mocks.workAggregate.mockResolvedValueOnce({
      work: {
        id: ids.workId,
        status: "completed",
        finalOutcome: { response: { planned: [{ id: "aggregate-action" }], workId: ids.workId } },
      },
      actions: [],
    });

    const response = await actionsPOST(request("/api/actions", { instruction: "Create a work order", channel: "text" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ planned: [{ id: "cached-action" }], workId: ids.workId, duplicate: true, threadId: ids.threadId });
    expect(mocks.resolveOperatingInteractionContext).not.toHaveBeenCalled();
    expect(mocks.prepareEmployeeConversationTurn).not.toHaveBeenCalled();
    expect(mocks.interpretOperationalQuery).not.toHaveBeenCalled();
    expect(mocks.interactionAwareOperationalDecision).not.toHaveBeenCalled();
    expect(mocks.classifyInstructionRoute).not.toHaveBeenCalled();
    expect(mocks.enforceRouteRateLimit).not.toHaveBeenCalled();
    expect(mocks.linkEmployeeConversationTurnToWork).not.toHaveBeenCalled();
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
    expect(mocks.persistEmployeeAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.recordWorkResponse).not.toHaveBeenCalled();
    expect(mocks.workAggregate).not.toHaveBeenCalled();
  });

  it("truthfully replays canonical action state when the exact response projection is missing", async () => {
    mocks.receiveWork.mockResolvedValueOnce({ ...received(), duplicate: true, status: "completed", finalOutcome: null });
    mocks.workAggregate.mockResolvedValueOnce({
      work: { id: ids.workId, status: "completed" },
      actions: [{ id: "canonical-action", instructionId: ids.instructionId, status: "completed" }],
    });

    const response = await actionsPOST(request("/api/actions", { instruction: "Create a work order", channel: "text" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      planned: [{ id: "canonical-action", status: "completed" }],
      workId: ids.workId,
      duplicate: true,
      replayDegraded: true,
      projectionWarnings: [{ stage: "response", code: "projection_missing_on_replay" }],
    });
    expect(mocks.prepareEmployeeConversationTurn).not.toHaveBeenCalled();
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
  });

  it("marks an action setup failure failed and exposes explicit retry instead of replaying an empty duplicate", async () => {
    mocks.resolveOperatingInteractionContext.mockRejectedValueOnce(new Error("context resolver unavailable"));

    const first = await actionsPOST(request("/api/actions", { instruction: "Create a work order", channel: "text", idempotencyKey: "action-recovery" }));
    const firstBody = await first.json();

    expect(first.status).toBe(500);
    expect(firstBody).toMatchObject({ recoverable: true, workId: ids.workId, workInputId: ids.workInputId, instructionId: ids.instructionId });
    expect(mocks.transitionWork).toHaveBeenCalledWith(
      ids.tenantId,
      ids.workId,
      "failed",
      "intake_pre_orchestration_failed",
      expect.objectContaining({ message: "context resolver unavailable", recoverable: true }),
      expect.objectContaining({
        expectedStatus: "received",
        expectedWorkInputId: ids.workInputId,
        failure: expect.objectContaining({ message: "context resolver unavailable", recoverable: true }),
      }),
    );

    mocks.workAggregate.mockReset();
    mocks.receiveWork.mockResolvedValueOnce({ ...received(), created: false, duplicate: true, status: "failed", finalOutcome: null });
    mocks.workAggregate.mockResolvedValueOnce({ work: { id: ids.workId, status: "failed" }, actions: [], objectiveLoop: null });

    const second = await actionsPOST(request("/api/actions", { instruction: "Create a work order", channel: "text", idempotencyKey: "action-recovery" }));
    const secondBody = await second.json();

    expect(second.status).toBe(409);
    expect(secondBody).toMatchObject({ recoverable: true, retryRequired: true, duplicate: true, status: "failed", workId: ids.workId });
    expect(mocks.resolveOperatingInteractionContext).toHaveBeenCalledTimes(1);
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
  });

  it("marks an objective setup failure failed and never presents a duplicate without a loop or response as an objective replay", async () => {
    mocks.resolveOperatingInteractionContext.mockRejectedValueOnce(new Error("objective context unavailable"));

    const first = await objectivesPOST(request("/api/objectives", { objective: "Own this outcome", channel: "text", idempotencyKey: "objective-recovery" }));
    const firstBody = await first.json();

    expect(first.status).toBe(500);
    expect(firstBody).toMatchObject({ recoverable: true, workId: ids.workId, workInputId: ids.workInputId, instructionId: ids.instructionId });
    expect(mocks.transitionWork).toHaveBeenCalledWith(
      ids.tenantId,
      ids.workId,
      "failed",
      "intake_pre_orchestration_failed",
      expect.objectContaining({ message: "objective context unavailable", recoverable: true }),
      expect.objectContaining({
        expectedStatus: "received",
        expectedWorkInputId: ids.workInputId,
        failure: expect.objectContaining({ message: "objective context unavailable", recoverable: true }),
      }),
    );

    mocks.workAggregate.mockReset();
    mocks.receiveWork.mockResolvedValueOnce({ ...received(), created: false, duplicate: true, status: "failed", finalOutcome: null });
    mocks.workAggregate.mockResolvedValueOnce({ work: { id: ids.workId, status: "failed" }, actions: [], objectiveLoop: null });

    const second = await objectivesPOST(request("/api/objectives", { objective: "Own this outcome", channel: "text", idempotencyKey: "objective-recovery" }));
    const secondBody = await second.json();

    expect(second.status).toBe(409);
    expect(secondBody).toMatchObject({ recoverable: true, retryRequired: true, duplicate: true, status: "failed", workId: ids.workId });
    expect(secondBody.objective).toBeUndefined();
    expect(mocks.resolveOperatingInteractionContext).toHaveBeenCalledTimes(1);
    expect(mocks.startObjective).not.toHaveBeenCalled();
  });

  it("replays duplicate objectives from the stored response without re-entering enrichment or objective setup", async () => {
    mocks.receiveWork.mockResolvedValueOnce({
      ...received(),
      duplicate: true,
      status: "received",
      finalOutcome: {
        response: {
          objective: { workId: ids.workId, workInputId: ids.workInputId, instructionId: ids.instructionId, objectiveLoopId: ids.objectiveLoopId, state: "continue", duplicate: false },
          threadId: ids.threadId,
          assistantMessage: { id: ids.assistantMessageId },
        },
      },
    });

    const response = await objectivesPOST(request("/api/objectives", { objective: "Own this outcome", channel: "text" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      objective: { workId: ids.workId, objectiveLoopId: ids.objectiveLoopId, instructionId: ids.instructionId, duplicate: true },
      threadId: ids.threadId,
    });
    expect(mocks.resolveOperatingInteractionContext).not.toHaveBeenCalled();
    expect(mocks.prepareEmployeeConversationTurn).not.toHaveBeenCalled();
    expect(mocks.startObjective).not.toHaveBeenCalled();
    expect(mocks.linkEmployeeConversationTurnToWork).not.toHaveBeenCalled();
    expect(mocks.persistEmployeeAssistantTurn).not.toHaveBeenCalled();
    expect(mocks.recordWorkResponse).not.toHaveBeenCalled();
    expect(mocks.workAggregate).not.toHaveBeenCalled();
    expect(mocks.ensureObjectiveIterationDelivery).toHaveBeenCalledWith(ids.tenantId, ids.objectiveLoopId, "test-correlation");
  });
});
