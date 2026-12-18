import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../infra/deployment/production.contract.json", async (importOriginal) => {
  const { default: contract } = await importOriginal<{ default: { release: Record<string, unknown> } }>();
  return { default: { ...contract, release: { ...contract.release, ec2AiCapacity: "disabled" } } };
});

const mocks = vi.hoisted(() => {
  const requireContext = vi.fn(async () => ({
    tenantId: "00000000-0000-4000-8000-0000000000a1",
    userId: "00000000-0000-4000-8000-0000000000a2",
    role: "owner" as const,
    correlationId: "test-correlation",
  }));
  const enforceRouteRateLimit = vi.fn(async () => undefined);
  const startOutcomePack = vi.fn();
  const bindOutcomePack = vi.fn();
  const enforceBatchBackpressure = vi.fn(async () => ({ action: "admit", saturated: false, reasons: [] }));
  const receiveWork = vi.fn(async () => ({
    workId: "00000000-0000-4000-8000-0000000000a3",
    workInputId: "00000000-0000-4000-8000-0000000000a4",
    instructionId: "00000000-0000-4000-8000-0000000000a5",
    created: true,
    duplicate: false,
    status: "received" as const,
    finalOutcome: null,
  }));
  const recordWorkResponse = vi.fn(async () => undefined);
  const transitionWork = vi.fn(async () => undefined);
  const recordWorkInputRoute = vi.fn(async () => undefined);
  const workAggregate = vi.fn(async () => null);
  const latestRoutedWorkInput = vi.fn();
  const claimWorkRecovery = vi.fn();
  const prepareEmployeeConversationTurn = vi.fn(async () => ({
    threadId: "00000000-0000-4000-8000-0000000000a6",
    employeeId: "00000000-0000-4000-8000-0000000000a2",
    userMessage: { id: "00000000-0000-4000-8000-0000000000a7" },
    duplicate: false,
    context: { resolution: { resolvedReferences: [] } },
  }));
  const linkEmployeeConversationTurnToWork = vi.fn(async () => undefined);
  const persistEmployeeAssistantTurn = vi.fn(async () => ({
    id: "00000000-0000-4000-8000-0000000000a8",
    originalText: "Persisted assistant response",
    createdAt: "2026-08-25T00:00:00.000Z",
  }));
  const interpretOperationalQuery = vi.fn((instruction: string) => instruction.startsWith("Find")
    ? {
        route: "fast_read" as const,
        intent: "company_context" as const,
        confidence: "high" as const,
        request: { intent: "company_context" as const, query: "Apex Holdings" },
      }
    : { route: "planner" as const, reason: "mutation_or_advice" as const });
  const handleInstructionResult = vi.fn(async (_instruction: string, _ctx: unknown, options: Record<string, unknown>) => ({
    actions: options.fastReadDecision && (options.fastReadDecision as { route?: string }).route === "planner"
      ? [{ id: "planner-action" }]
      : [],
    query: options.fastReadDecision && (options.fastReadDecision as { route?: string }).route === "fast_read"
      ? { metadata: { queryId: "query-1", durationMs: 1 }, request: { intent: "company_context" }, result: { intent: "company_context", asOf: "2026-08-25T00:00:00.000Z" } }
      : undefined,
  }));
  const getOrchestrator = vi.fn(() => ({ handleInstructionResult }));
  const logInfo = vi.fn();
  const errorResponse = vi.fn((err: unknown) => Response.json({ error: String(err) }, { status: 500 }));
  return {
    requireContext,
    startOutcomePack,
    bindOutcomePack,
    enforceRouteRateLimit,
    enforceBatchBackpressure,
    receiveWork,
    recordWorkResponse,
    transitionWork,
    recordWorkInputRoute,
    workAggregate,
    latestRoutedWorkInput,
    claimWorkRecovery,
    prepareEmployeeConversationTurn,
    linkEmployeeConversationTurnToWork,
    persistEmployeeAssistantTurn,
    interpretOperationalQuery,
    handleInstructionResult,
    getOrchestrator,
    logInfo,
    errorResponse,
  };
});

vi.mock("../../apps/api/lib/auth", () => ({
  requireContext: mocks.requireContext,
  enforceRouteRateLimit: mocks.enforceRouteRateLimit,
  errorResponse: mocks.errorResponse,
}));
vi.mock("../../apps/api/lib/backpressure", () => ({ enforceBatchBackpressure: mocks.enforceBatchBackpressure }));
vi.mock("../../apps/api/lib/worker-readiness", () => ({ requireInteractiveWorkerReady: vi.fn(async () => undefined) }));
vi.mock("../../apps/api/lib/orchestrator", () => ({ getOrchestrator: mocks.getOrchestrator }));
vi.mock("@finnor/tools/logger", () => ({ getLogger: () => ({ info: mocks.logInfo }) }));
vi.mock("@finnor/db", () => ({
  WorkQueryInProgressError: class WorkQueryInProgressError extends Error {},
  receiveWork: mocks.receiveWork,
  recordWorkResponse: mocks.recordWorkResponse,
  transitionWork: mocks.transitionWork,
  recordWorkInputRoute: mocks.recordWorkInputRoute,
  workAggregate: mocks.workAggregate,
  latestRoutedWorkInput: mocks.latestRoutedWorkInput,
  claimWorkRecovery: mocks.claimWorkRecovery,
}));
vi.mock("@finnor/orchestration", async () => ({
  isStandaloneText: (await import("../../packages/orchestration/src/conversation-intent")).isStandaloneText,
  ...await import("../../packages/orchestration/src/instruction-routing"),
  startOutcomePack: mocks.startOutcomePack,
  bindOutcomePack: mocks.bindOutcomePack,
  deterministicQueryHash: () => "original-query-hash",
  interpretOperationalQuery: mocks.interpretOperationalQuery,
  classifyInstructionRoute: vi.fn(({ fastReadDecision }: { fastReadDecision: { route: string } }) => fastReadDecision.route === "fast_read"
    ? { version: 1, route: "QUERY", reasonCodes: ["deterministic_canonical_read"], queryDecision: fastReadDecision }
    : { version: 1, route: "ATOMIC_EFFECT", reasonCodes: ["strict_single_effect_candidate"] }),
  resolveInstructionRoute: vi.fn(() => ({ version: 1, route: "ATOMIC_EFFECT", reasonCodes: ["strict_single_effect_candidate"] })),
  classifyConversationTurn: vi.fn(() => null),
  resolveOperatingInteractionContext: vi.fn(async ({ context }: { context?: unknown }) => context),
  interactionAwareOperationalDecision: vi.fn((decision: unknown) => decision),
  OperatingInteractionContextError: class OperatingInteractionContextError extends Error {},
  previewEmployeeConversationTurn: vi.fn(async () => ({ resolution: { resolvedReferences: [] }, exactRecentMessages: [] })),
  prepareEmployeeConversationTurn: mocks.prepareEmployeeConversationTurn,
  linkEmployeeConversationTurnToWork: mocks.linkEmployeeConversationTurnToWork,
  persistEmployeeAssistantTurn: mocks.persistEmployeeAssistantTurn,
  economicReadForInput: vi.fn(() => null),
}));
vi.mock("@finnor/authority", () => ({ employeeAuthoritySnapshot: vi.fn(async () => ({})) }));

import { POST as actionsPOST } from "../../apps/api/app/api/actions/route";
import { POST as outcomePacksPOST } from "../../apps/api/app/api/outcome-packs/route";
import { POST as retryPOST } from "../../apps/api/app/api/works/[id]/retry/route";
import { DeepSeekProvider } from "@finnor/tools/llm";

function request(instruction: string): Request {
  return new Request("http://localhost/api/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ instruction, channel: "text" }),
  });
}

describe("POST /api/actions deterministic-vs-planner controls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("rejects Outcome Pack intake before binding or queueing work in declared AI-disabled production", async () => {
    vi.stubEnv("FINNOR_ENVIRONMENT", "production");
    vi.stubEnv("FINNOR_EC2_AI_CAPACITY", "disabled");
    try {
      const response = await outcomePacksPOST(new Request("http://localhost/api/outcome-packs", {
        method: "POST",
        body: JSON.stringify({ packId: "general_operator_objective", input: {} }),
      }));
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({ state: "disabled", code: "ai_capacity_disabled" });
      expect(mocks.bindOutcomePack).not.toHaveBeenCalled();
      expect(mocks.startOutcomePack).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["ergo", "sonnet"])("rejects an unavailable saved %s choice only on Mantle requests that need a model", async (modelSelection) => {
    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    const response = await actionsPOST(new Request("http://localhost/api/actions", {
      method: "POST", body: JSON.stringify({ instruction: "Record a diligence finding for the Apex deal", channel: "text", modelSelection }),
    }));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: "model_unavailable", error: "This model is unavailable. Choose another model." });
    expect(mocks.receiveWork).not.toHaveBeenCalled();
    expect(mocks.prepareEmployeeConversationTurn).not.toHaveBeenCalled();
    expect(mocks.transitionWork).not.toHaveBeenCalled();
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
    const direct = await actionsPOST(new Request("http://localhost/api/actions", {
      method: "POST", body: JSON.stringify({ instruction: "Find company context for Apex Holdings", channel: "text", modelSelection }),
    }));
    expect(direct.status).toBe(201);
    expect(mocks.receiveWork).toHaveBeenCalledWith(expect.objectContaining({ modelSelection: undefined }));
    expect(mocks.handleInstructionResult).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ modelSelection: undefined }));
  });

  it("stores the chosen model at intake and requires that same model on Work retry", async () => {
    const instruction = "Record a diligence finding for the Apex deal";
    const response = await actionsPOST(new Request("http://localhost/api/actions", {
      method: "POST",
      body: JSON.stringify({ instruction, channel: "text", modelSelection: "sonnet" }),
    }));
    expect(response.status).toBe(201);
    expect(mocks.receiveWork).toHaveBeenCalledWith(expect.objectContaining({ modelSelection: "sonnet" }));

    const { workId, workInputId, instructionId } = await response.json();
    const input = { id: workInputId, instructionId, instructionText: instruction, channel: "text", modelSelection: "sonnet" };
    const owner = (await mocks.requireContext()).userId;
    mocks.workAggregate.mockResolvedValue({ work: { currentOwnerId: owner } } as never);
    mocks.latestRoutedWorkInput.mockResolvedValue(input);
    mocks.claimWorkRecovery.mockResolvedValue({ claimed: true, input });
    mocks.handleInstructionResult.mockClear();
    const retry = () => retryPOST(new Request(`http://localhost/api/works/${workId}/retry`, {
      method: "POST", body: JSON.stringify({ idempotencyKey: "retry-original-model" }),
    }), { params: Promise.resolve({ id: workId }) });

    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    const rejected = await retry();
    expect(rejected.status).toBe(422);
    await expect(rejected.json()).resolves.toMatchObject({ code: "model_unavailable" });
    expect(mocks.claimWorkRecovery).not.toHaveBeenCalled();
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();

    vi.unstubAllEnvs();
    expect((await retry()).status).toBe(201);
    expect(mocks.claimWorkRecovery).toHaveBeenCalledWith(expect.objectContaining({ expectedWorkInputId: workInputId }));
    expect(mocks.handleInstructionResult).toHaveBeenCalledWith(instruction, expect.anything(),
      expect.objectContaining({ modelSelection: "sonnet" }));
  });

  it("records the semantic decision on the exact input before checking worker readiness", async () => {
    const response = await actionsPOST(request("The Cedar team needs a final pass prepared."));
    expect(response.status).toBe(201);
    const { workId, workInputId } = await response.json();
    expect(mocks.recordWorkInputRoute).toHaveBeenCalledWith({
      tenantId: expect.any(String), workId, workInputId, status: "received",
      decision: expect.objectContaining({ route: "ATOMIC_EFFECT" }),
    });
  });

  it("reports declared AI capacity as unavailable without dispatching planner work or disabling direct reads", async () => {
    vi.stubEnv("FINNOR_ENVIRONMENT", "production");
    vi.stubEnv("FINNOR_EC2_AI_CAPACITY", "disabled");
    try {
      const unavailable = await actionsPOST(request("Record a diligence finding for the Apex deal"));
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toMatchObject({ state: "disabled", code: "ai_capacity_disabled" });
      expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
      const direct = await actionsPOST(request("Find company context for Apex Holdings"));
      expect(direct.status).toBe(201);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes a supported read to the fast path without planner-only gates", async () => {
    const response = await actionsPOST(request("Find company context for Apex Holdings"));
    expect(response.status).toBe(201);
    expect(mocks.interpretOperationalQuery).toHaveBeenCalledWith("Find company context for Apex Holdings");
    expect(mocks.enforceRouteRateLimit).not.toHaveBeenCalled();
    expect(mocks.enforceBatchBackpressure).not.toHaveBeenCalled();
    expect(mocks.handleInstructionResult).toHaveBeenCalledWith(
      "Find company context for Apex Holdings",
      expect.objectContaining({ tenantId: "00000000-0000-4000-8000-0000000000a1" }),
      expect.objectContaining({
        fastReadDecision: expect.objectContaining({ route: "fast_read" }),
        skipFastReadClassification: true,
      }),
    );
    expect((await response.json()).query).toMatchObject({ result: { intent: "company_context" } });
    expect(mocks.logInfo).toHaveBeenCalledWith({ event: "instruction_compute_receipt", compute: expect.objectContaining({
      selectedLane: "deterministic_read", executedLane: "deterministic_read", resultId: "query-1",
      modelCalls: 0, modelAttempts: [], configuredModelCostUsd: 0, workerStarted: false, fastRouteMismatch: false,
    }) });
  });

  it("blocks real adapter entry even if a read handler swallows the error", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const normal = mocks.handleInstructionResult.getMockImplementation()!;
      mocks.handleInstructionResult.mockImplementationOnce(async (...args) => {
        await new DeepSeekProvider("test-not-a-secret").complete({ system: "fixture", user: "fixture" }).catch(() => undefined);
        return normal(...args);
      });
      const response = await actionsPOST(request("Find company context for Apex Holdings"));
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ code: "deterministic_route_mismatch" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mocks.recordWorkResponse).not.toHaveBeenCalled();
      expect(mocks.transitionWork).toHaveBeenCalledWith(expect.any(String), expect.any(String), "failed",
        "intake_processing_failed", expect.objectContaining({ deterministicRequestHash: "original-query-hash" }), expect.anything());
      expect(mocks.logInfo).toHaveBeenCalledWith({ event: "instruction_compute_receipt", compute: expect.objectContaining({
        selectedLane: "deterministic_read", status: 409, blockedModelAttempts: 1, modelCalls: 0,
        modelAttempts: [], fastRouteMismatch: true,
      }) });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not publish a non-query result from a declared deterministic route", async () => {
    mocks.handleInstructionResult.mockResolvedValueOnce({ actions: [{ id: "incorrect-plan" }], query: undefined });
    const response = await actionsPOST(request("Find company context for Apex Holdings"));
    expect(response.status).toBe(409);
    expect(mocks.recordWorkResponse).not.toHaveBeenCalled();
    expect(mocks.logInfo).toHaveBeenCalledWith({ event: "instruction_compute_receipt", compute: expect.objectContaining({
      fastRouteMismatch: true, blockedModelAttempts: 0,
    }) });
  });

  it("pins a deterministic retry to the original input and excludes its stored model preference", async () => {
    const owner = (await mocks.requireContext()).userId;
    const { workId, workInputId, instructionId } = await mocks.receiveWork();
    const input = { id: workInputId, instructionId, instructionText: "Find company context for Apex Holdings", channel: "text", modelSelection: "sonnet",
      createdBy: owner, contextSnapshot: { originalScope: "only-this-record" } };
    mocks.workAggregate.mockResolvedValueOnce({ work: { currentOwnerId: owner }, events: [
      { eventType: "intake_processing_failed", payload: { workInputId, deterministicRequestHash: "original-query-hash" } },
    ] } as never);
    mocks.workAggregate.mockResolvedValueOnce(null);
    mocks.latestRoutedWorkInput.mockResolvedValueOnce(input);
    mocks.claimWorkRecovery.mockResolvedValueOnce({ claimed: true, input });
    mocks.handleInstructionResult.mockResolvedValueOnce({ actions: [], query: undefined });
    const response = await retryPOST(new Request(`http://localhost/api/works/${workId}/retry`, {
      method: "POST", body: JSON.stringify({ idempotencyKey: "retry-original-read" }),
    }), { params: Promise.resolve({ id: workId }) });
    expect(response.status).toBe(409);
    expect(mocks.handleInstructionResult).toHaveBeenCalledWith(input.instructionText, expect.anything(), expect.objectContaining({
      expectedDeterministicRequestHash: "original-query-hash", workInputId, modelSelection: undefined, activeContext: input.contextSnapshot,
    }));
    expect(mocks.logInfo).toHaveBeenCalledWith({ event: "instruction_compute_receipt", compute: expect.objectContaining({
      endpoint: "retry", fastRouteMismatch: true,
    }) });
  });

  it("does not claim a deterministic retry under an authority revision different from the original", async () => {
    const owner = (await mocks.requireContext()).userId;
    const { workId, workInputId, instructionId } = await mocks.receiveWork();
    mocks.workAggregate.mockResolvedValueOnce({ work: { currentOwnerId: owner }, events: [
      { eventType: "understanding_started", payload: { workInputId, deterministicRequestHash: "original-query-hash", authorityRevision: 3 } },
    ] } as never);
    mocks.latestRoutedWorkInput.mockResolvedValueOnce({ id: workInputId, instructionId, createdBy: owner,
      instructionText: "Find company context for Apex Holdings", channel: "text" });
    const response = await retryPOST(new Request(`http://localhost/api/works/${workId}/retry`, {
      method: "POST", body: JSON.stringify({ idempotencyKey: "retry-after-authority-change" }),
    }), { params: Promise.resolve({ id: workId }) });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "original_read_authority_changed" });
    expect(mocks.claimWorkRecovery).not.toHaveBeenCalled();
    expect(mocks.handleInstructionResult).not.toHaveBeenCalled();
  });

  it("keeps mutation/advice instructions on the planner path and observes pressure without rejecting accepted Work", async () => {
    const response = await actionsPOST(request("Record a diligence finding for the Apex deal"));
    expect(response.status).toBe(201);
    expect(mocks.enforceRouteRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.enforceBatchBackpressure).toHaveBeenCalledTimes(1);
    expect(mocks.enforceBatchBackpressure).toHaveBeenCalledWith({
      tenantId: "00000000-0000-4000-8000-0000000000a1",
      workloadClass: "INTERACTIVE",
      phase: "after_acceptance",
      obligationKind: "required",
    });
    expect(mocks.handleInstructionResult).toHaveBeenCalledWith(
      "Record a diligence finding for the Apex deal",
      expect.anything(),
      expect.objectContaining({
        fastReadDecision: expect.objectContaining({ route: "planner" }),
        skipFastReadClassification: true,
      }),
    );
    expect((await response.json()).planned).toEqual([{ id: "planner-action" }]);
  });
});
