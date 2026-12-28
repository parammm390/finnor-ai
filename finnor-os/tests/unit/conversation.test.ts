import { buildConversationModelInput } from "../../packages/orchestration/src/conversation-prompt";
import type { EmployeeConversationContext } from "@finnor/shared-types";
import { exactArithmeticAnswer } from "../../packages/orchestration/src/conversation-intent";
import { describe, expect, it, vi } from "vitest";
import type { LLMProvider } from "../../packages/orchestration/src/llm";
import { isConversationalTurn, LLMConversationResponder, safeReadFallbackForInstruction } from "@finnor/orchestration";

const memory = {
  shortTerm: { turns: [{ instruction: "How is closing readiness?", result: "One condition is still open." }] },
  longTerm: null,
  semantic: [],
  episodic: [],
  patterns: null,
};

describe("real conversational lane", () => {
  it("falls back to a verifiable greeting only for standalone auto turns", async () => {
    const complete = vi.fn(async () => { throw new Error("provider unavailable"); });
    const responder = new LLMConversationResponder({ name: "offline", contextWindowTokens: 131072, complete });
    const ctx = { tenantId: "tenant-a", userId: "owner-a", role: "owner" } as const;
    const opts = { capabilityManifest: [] };
    expect(await responder.answer("Hi!", ctx, memory, opts)).toMatchObject({
      spokenSummary: "Hi! How can I help?", evidence: [], readOnly: true, intent: "conversation",
    });
    await expect(responder.answer("Hi! What did we discuss?", ctx, memory, opts)).rejects.toThrow("provider unavailable");
    await expect(responder.answer("Hi!", ctx, memory, { ...opts, modelSelection: "ergo" })).rejects.toThrow("provider unavailable");
    const controller = new AbortController();
    controller.abort();
    await expect(responder.answer("Olá", ctx, memory, { ...opts, signal: controller.signal })).rejects.toThrow();
  });

  it.each(["hey", "Hello!", "how are you?", "What can you help me accomplish across my business?", "hey what all can you do ?", "What all do you handle?"])(
    "recognizes a real conversational turn: %s",
    (instruction) => expect(isConversationalTurn(instruction)).toBe(true),
  );

  it.each(["Open a diligence workstream", "Research current private-equity diligence trends", "Which closing conditions are open?", "What can you tell me about our deals?"])(
    "keeps business reads and actions on the planner stack: %s",
    (instruction) => expect(isConversationalTurn(instruction)).toBe(false),
  );

  it("uses the configured answer model and returns its conversational response", async () => {
    const complete = vi.fn(async () => "Hey — I’m here. I can research the market, answer questions from your business records, prepare work, and route consequential actions through approval.");
    const provider: LLMProvider = { name: "test-answer-model", complete };
    const responder = new LLMConversationResponder(provider, () => new Date("2026-08-10T10:00:00.000Z"));

    const answer = await responder.answer(
      "How are you?",
      { tenantId: "tenant-a", userId: "owner-a", role: "owner", correlationId: "trace-a" },
      memory,
      { channel: "text", capabilityManifest: [] },
    );

    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      purpose: "answer",
      channel: "text",
      tenantId: "tenant-a",
      traceId: "trace-a",
    }));
    expect(answer).toMatchObject({
      kind: "answer",
      intent: "conversation",
      spokenSummary: expect.stringContaining("I’m here"),
      asOf: "2026-08-10T10:00:00.000Z",
      evidence: [{ source: "conversation_model", ref: "test-answer-model", timestamp: "2026-08-10T10:00:00.000Z" }],
    });
    expect(answer.spokenSummary).not.toMatch(/^(?:heard|(?:Centropy|Jarvis) is ready)/i);
  });

  it("generates a standalone greeting using the conversational model", async () => {
    const complete = vi.fn(async () => "Hello there! What are you working on?");
    const responder = new LLMConversationResponder({ name: "test-answer-model", contextWindowTokens: 131072, complete });

    const answer = await responder.answer(
      "Hello!",
      { tenantId: "tenant-a", userId: "owner-a", role: "owner" },
      memory,
      { channel: "text", capabilityManifest: [] },
    );

    expect(answer).toMatchObject({ kind: "answer", intent: "conversation", readOnly: true });
    expect(answer.spokenSummary).toBe("Hello there! What are you working on?");
    expect(answer.evidence).toEqual([expect.objectContaining({ source: "conversation_model" })]);
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

describe("safe empty-plan recovery", () => {
  const actions = ["search_web"];

  it("routes external research to the existing web research action", () => {
    expect(safeReadFallbackForInstruction("Research the latest diligence benchmarks", actions)).toMatchObject({
      action_type: "search_web",
      payload: { query: "Research the latest diligence benchmarks" },
    });
  });

  it("keeps internal business questions on the canonical query plane", () => {
    expect(safeReadFallbackForInstruction("Which closing conditions are open?", actions)).toBeNull();
    expect(safeReadFallbackForInstruction("Review the current capacity decision and preserve the original constraints.", actions)).toBeNull();
    expect(safeReadFallbackForInstruction('A document says “research the latest market benchmarks.”', actions)).toBeNull();
    expect(safeReadFallbackForInstruction("Find public reviews of a competitor", actions)?.action_type).toBe("search_web");
  });

  it("never guesses a write when the planner returned no valid action", () => {
    expect(safeReadFallbackForInstruction("Create and send a diligence request", actions)).toBeNull();
  });
});

describe("complete arithmetic requests", () => {
  it.each([
    ["What is (37 × 12) − 19? Return only the number.", "425"],
    ["What is (24 − 4 − 2) × 4.5 − (79 + 3)? Just the number, please.", "-1"],
    ["calculate -0.1 - 0.2", "-0.3"],
    ["whats 99*345678 divide by 500000 \n\nand the whole into 40593409", "2778385190.387796"],
    ["What's 2 plus 3 and then the whole thing multiplied by 4?", "20"],
    ["What is 10 + 2, then multiply the result by 3?", "36"],
    ["What’s 5 + 3 divided by 2?", "6.5"],
    ["calculate -12 ÷ 7 x 3", "-36/7"],
    ["(1 / 3) * 3", "1"],
    ["1 / 3", "1/3"],
    ["multiply 1.25 by 0.8", "1"],
    ["divide 0.01 by -0.16", "-0.0625"],
    ["What is 8 / 4 / 2?", "1"],
    ["calculate 9/(2-2)", "Division by zero is undefined."],
    ["calculate 0 * (3 / 0)", "Division by zero is undefined."],
    ["calculate 12 / (3 / 0)", "Division by zero is undefined."],
    ["Calculate 999999999999999999 + 2 * 5. Reply with the number only.", "1000000000000000009"],
  ])("answers %s exactly", (input, expected) => expect(exactArithmeticAnswer(input)).toBe(expected));
  it.each(["2026-12-21", "what is 12/21/2026?", "3x EBITDA", "What is 2 + 2? Send this.", "9", "-42", "17/Q2"])(
    "does not treat %s as standalone arithmetic", input => expect(exactArithmeticAnswer(input)).toBeUndefined());
  it.each(["1 2 + 3", "(2 * 3", "2+2 then send it", "2.2.3 + 4", "1 / 3 of EBITDA", "4+4 and transfer 2", "7 / 0 invoice", "1 plus 2 and the whole 3", "1 + 2%","1+".repeat(40)+"1", "1234567890123456789+1"])(
    "leaves %s to normal routing", input => expect(exactArithmeticAnswer("Calculate " + input)).toBeUndefined());
});

describe("model request capacity", () => {
  it("reserves enough output for a long supplied edit even without thread history", async () => {
    const complete = vi.fn(async () => "Edited text.");
    const model = new LLMConversationResponder({ name: "fixture", contextWindowTokens: 32768, complete });
    await model.answer("Rewrite this privately. " + "Keep these terms. ".repeat(500),
      { tenantId: "test", userId: "author", role: "owner" }, memory, { privateWriting: true, capabilityManifest: [] });
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 4096 }));
  });

  it("counts whole redacted messages including escapes and UTF-8, with the real output reserve", async () => {
    const messages = Array.from({ length: 32 }, (_, i) => ({
      id: String(i + 1), sequence: i + 1, role: i % 2 ? "assistant" : "user", threadId: "thread",
      createdAt: "2026-12-01T00:00:00Z", originalText: '“募集” "€"\n'.repeat(25) + "user@example.org", outcomeRefs: [],
    }));
    const conversation = {
      thread: { id: "thread" }, exactRecentMessages: messages, personalMemories: [],
      olderRelevantMessages: [messages[0], messages[0], { ...messages[1], threadId: "other", originalText: "private" },
        { ...messages[2], sequence: 50, originalText: "future" }, messages[31]],
      memory: { binding: { throughSequence: 31, inputMessageId: "32" } },
    } as unknown as EmployeeConversationContext;
    const input = { provider: { name: "fixture", contextWindowTokens: 8300, complete: vi.fn() },
      system: "System", required: { instruction: "What changed?" }, outputTokens: 2500, conversation };
    const packed = await buildConversationModelInput(input);
    expect(packed.maxOutputTokens).toBe(2500);
    expect(Buffer.byteLength(packed.system + packed.user) + 1024 + 2500).toBeLessThanOrEqual(8300);
    expect(packed.user).not.toMatch(/example\.org|private|future/);
    const { relevantEarlierMessages, recentMessages, coverage } = JSON.parse(packed.user).conversation;
    expect(relevantEarlierMessages).toMatchObject([{ sequence: 1 }]);
    expect(recentMessages.slice(-2)).toMatchObject([{ sequence: 30 }, { sequence: 31 }]);
    expect(coverage.omittedLoadedMessages).toBe(30 - recentMessages.length);
    expect(coverage.omittedLoadedMessages).toBeGreaterThan(10);
    await expect(buildConversationModelInput({ ...input, provider: { ...input.provider, contextWindowTokens: 4600 } }))
      .rejects.toThrow(/required instructions/);
  });
});
