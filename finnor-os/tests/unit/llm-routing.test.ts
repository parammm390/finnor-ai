import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  CompositeProvider,
  LLM_MODEL_CATALOG,
  MistralProvider,
  describeLLMRoute,
  LLMProviderSelectionError,
  recordOutcome,
  resetProviderHealth,
  resolveLLMContextBudget,
  resolveProvider,
  resolveProviderForPurpose,
  resolveProviderForRequest,
} from "@finnor/tools";
import { LLMProviderContextCapacityError, verifyLLMReadiness } from "@finnor/tools/llm";
import { SubmitInstructionSchema } from "@finnor/policy-schema";

describe("Centropy model routing", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    for (const name of ["MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "AWS_BEDROCK_API_KEY", "GROQ_API_KEY"]) vi.stubEnv(name, "");
    vi.unstubAllGlobals();
    resetProviderHealth();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetProviderHealth();
  });

  it("fails closed for an unnamed provider and never treats Groq as the route default", () => {
    vi.stubEnv("GROQ_API_KEY", "unit-test-only");

    expect(() => resolveProvider()).toThrow(/No LLM provider selected/);
    expect(describeLLMRoute("planning", "voice").providerNames).toEqual([]);
    expect(resolveProviderForPurpose("planning", "voice").name).toBe("route:planning:voice");
  });

  it("fails closed for an invalid explicit route instead of falling back to defaults", async () => {
    vi.stubEnv("MISTRAL_API_KEY", "unit-test-only");
    vi.stubEnv("LLM_PROVIDER_PLANNING_VOICE", "not-configured");
    vi.stubEnv("LLM_FALLBACKS_PLANNING_VOICE", "mistral");

    expect(describeLLMRoute("planning", "voice").providerNames).toEqual([]);
    const provider = resolveProviderForPurpose("planning", "voice");
    expect(provider.name).toBe("route:planning:voice");
    await expect(provider.complete({ system: "s", user: "u", purpose: "planning", channel: "voice" }))
      .rejects.toBeInstanceOf(LLMProviderSelectionError);
  });

  it("resolves Mistral from runtime configuration and preserves structured JSON mode", async () => {
    vi.stubEnv("MISTRAL_API_KEY", "unit-test-only");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"actions":[]}' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new MistralProvider();
    const deadlineAt = Date.now() + 1_000;
    const result = await provider.complete({ system: "system", user: "user", json: true, purpose: "planning", channel: "voice", deadlineAt });

    expect(result).toBe('{"actions":[]}');
    expect(provider.lastUsage).toEqual({ model: "mistral-small-latest", inputTokens: 3, outputTokens: 2 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.mistral.ai/v1/chat/completions");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "mistral-small-latest", response_format: { type: "json_object" } });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer unit-test-only");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("passes one absolute deadline and caller signal through every fallback attempt", async () => {
    const seen: Array<{ deadlineAt?: number; signal?: AbortSignal }> = [];
    const first = {
      name: "deadline-first",
      async complete(opts: { deadlineAt?: number; signal?: AbortSignal }) {
        seen.push(opts);
        throw new Error("first provider failed");
      },
    };
    const second = {
      name: "deadline-second",
      async complete(opts: { deadlineAt?: number; signal?: AbortSignal }) {
        seen.push(opts);
        return "ok";
      },
    };
    const signal = new AbortController().signal;
    const deadlineAt = Date.now() + 1_000;

    await expect(new CompositeProvider([first, second]).complete({ system: "s", user: "u", channel: "voice", signal, deadlineAt })).resolves.toBe("ok");
    expect(seen).toHaveLength(2);
    expect(seen[0]!.deadlineAt).toBe(deadlineAt);
    expect(seen[1]!.deadlineAt).toBe(deadlineAt);
    expect(seen[0]!.signal).toBe(signal);
    expect(seen[1]!.signal).toBe(signal);
  });

  it("routes through Mantle without falling back to another transport", async () => {
    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    vi.stubEnv("FINNOR_BEDROCK_MANTLE_API_KEY", "unit-test-only");
    vi.stubEnv("AWS_BEDROCK_API_KEY", "other-provider");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: "ok" } }] }));
    vi.stubGlobal("fetch", fetchMock);

    expect(describeLLMRoute("planning").providerNames).toEqual(["mantle-glm-5", "mantle-deepseek", "mantle-openai-oss"]);
    expect(describeLLMRoute("answer").providerNames).toEqual(["mantle-kimi-k2-5", "mantle-openai-oss", "mantle-qwen"]);
    expect(describeLLMRoute("repair").providerNames).toEqual(["mantle-minimax-m2-5", "mantle-openai-oss", "mantle-deepseek"]);
    expect(describeLLMRoute("classification").providerNames).toEqual(["mantle-qwen", "mantle-openai-oss"]);
    expect(resolveProvider("deepseek").name).toBe("mantle-deepseek");
    expect(() => resolveProvider("ergo")).toThrow(/unavailable. Choose another model/);
    expect(() => resolveProvider("sonnet")).toThrow(/unavailable. Choose another model/);
    expect(resolveProvider("mantle-openai-oss").name).toBe("mantle-openai-oss");
    expect(resolveProvider("mantle-qwen").name).toBe("mantle-qwen");
    for (const modelSelection of ["mantle-glm-5", "mantle-kimi-k2-5", "mantle-minimax-m2-5"]) {
      expect(SubmitInstructionSchema.safeParse({ instruction: "Analyze Q4 margin", modelSelection }).success).toBe(true);
      expect(resolveProvider(modelSelection).name).toBe(modelSelection);
    }
    for (const modelSelection of ["display:claude-fable-5.2", "display:gpt-6.2-astra", "anthropic.claude-fable-5-2", "openai.gpt-6.2-astra"]) {
      expect(SubmitInstructionSchema.safeParse({ instruction: "Analyze Q4 margin", modelSelection }).success).toBe(false);
      expect(() => resolveProvider(modelSelection)).toThrow(LLMProviderSelectionError);
    }
    expect(() => resolveProvider("mistral")).toThrow(LLMProviderSelectionError);
    const provider = resolveProviderForPurpose("answer");
    await expect(resolveLLMContextBudget(provider)).resolves.toMatchObject({ contextWindowTokens: 32_000 });
    await expect(provider.complete({ system: "", user: "say ok", json: true })).resolves.toBe("ok");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions");
    expect(init.headers).toMatchObject({ Authorization: "Bearer unit-test-only" });
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "moonshotai.kimi-k2.5", response_format: { type: "json_object" } });
    await expect(resolveProvider("deepseek").complete({ system: "", user: "say ok", model: "other" }))
      .rejects.toThrow(/configured model/);
    vi.stubEnv("FINNOR_BEDROCK_MANTLE_API_KEY", "");
    expect(describeLLMRoute("answer").providerNames).toEqual([]);
  });

  it("routes stale explicit and automatic demo requests to the working model", async () => {
    vi.stubEnv("FINNOR_ENVIRONMENT", "ordinary_disposable");
    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    vi.stubEnv("FINNOR_BEDROCK_MANTLE_API_KEY", "unit-test-only");
    vi.stubEnv("FINNOR_DEMO_MODEL", "mantle-openai-oss");
    for (const purpose of ["planning", "answer"] as const) {
      expect(describeLLMRoute(purpose).providerNames).toEqual(["mantle-openai-oss"]);
      await expect(resolveLLMContextBudget(resolveProviderForRequest({ purpose, provider: "deepseek" })))
        .resolves.toMatchObject({ contextWindowTokens: 128_000 });
    }
    vi.stubEnv("FINNOR_ENVIRONMENT", "production");
    expect(resolveProviderForRequest({ purpose: "answer", provider: "deepseek" }).name).toBe("mantle-deepseek");
  });

  it("keeps the configured Mantle planner eligible for bounded conversation context", () => {
    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    vi.stubEnv("FINNOR_BEDROCK_MANTLE_API_KEY", "unit-test-only");
    vi.stubEnv("FINNOR_LLM_CONTEXT_WINDOWS", "{}");
    const provider = resolveProviderForPurpose("planning");
    expect(provider.withContextWindow?.(1)?.contextWindowTokens).toBe(128_000);
    expect(provider.withContextWindow?.(140_000)?.contextWindowTokens).toBe(160_000);
    expect(provider.withContextWindow?.(160_001)?.contextWindowTokens).toBe(200_000);
    expect(() => provider.withContextWindow?.(200_001)).toThrow(LLMProviderContextCapacityError);
  });

  it.each([
    ["none", true], ["default", true], ["aws_review", true],
    ["provider_data_share", false], [null, false],
  ])("reports routed Mantle retention evidence (%s)", async (mode, configured) => {
    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    vi.stubEnv("FINNOR_BEDROCK_MANTLE_API_KEY", "unit-test-only");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      data: [
        { id: "zai.glm-5", data_retention: { mode: "none" } },
        { id: "moonshotai.kimi-k2.5", data_retention: { mode: "none" } },
        { id: "minimax.minimax-m2.5", data_retention: { mode: "none" } },
        { id: "deepseek.v3.2", data_retention: { mode: "none" } },
        { id: "openai.gpt-oss-120b", data_retention: { mode: "none" } },
        ...(mode ? [{ id: "qwen.qwen3-32b", data_retention: { mode } }] : []),
      ],
    }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await verifyLLMReadiness()).toMatchObject({
      configured, mantleModels: expect.arrayContaining([{ model: "qwen.qwen3-32b", mode, ok: configured }]),
    });
    expect(fetchMock).toHaveBeenCalledWith("https://bedrock-mantle.us-east-1.api.aws/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer unit-test-only" } }));
  });

  it("moves a predictably slow provider behind a fast one for voice", async () => {
    for (let i = 0; i < 3; i++) {
      recordOutcome("voice-slow", true, 2_000);
      recordOutcome("voice-fast", true, 100);
    }
    const calls: string[] = [];
    const slow = { name: "voice-slow", async complete() { calls.push("slow"); return "slow"; } };
    const fast = { name: "voice-fast", async complete() { calls.push("fast"); return "fast"; } };

    await expect(new CompositeProvider([slow, fast]).complete({ system: "s", user: "u", channel: "voice" })).resolves.toBe("fast");
    expect(calls).toEqual(["fast"]);
  });

  it("supports explicit user model selection from the Ergo/Sonnet/DeepSeek catalog and rejects unapproved models", () => {
    vi.stubEnv("AWS_BEDROCK_API_KEY", "unit-test-only");

    expect(LLM_MODEL_CATALOG.map((entry) => entry.id)).toEqual(["auto", "ergo", "sonnet", "deepseek"]);
    expect(resolveProviderForRequest({ purpose: "answer", channel: "text", provider: "ergo" }).name).toBe("ergo");
    expect(resolveProviderForRequest({ purpose: "planning", channel: "console", provider: "sonnet" }).name).toBe("sonnet");
    expect(resolveProviderForRequest({ purpose: "planning", channel: "console", provider: "deepseek" }).name).toBe("deepseek");
    expect(resolveProviderForRequest({ purpose: "planning", channel: "console", provider: "auto" }).name).toBe("composite");
    expect(describeLLMRoute("planning", "console").providerNames).toEqual(["ergo", "sonnet", "deepseek"]);
    expect(() => resolveProvider("glm")).toThrow(LLMProviderSelectionError);

    expect(SubmitInstructionSchema.safeParse({ instruction: "Analyze Q4 margin", modelSelection: "ergo" }).success).toBe(true);
    expect(SubmitInstructionSchema.safeParse({ instruction: "Analyze Q4 margin", modelSelection: "auto" }).success).toBe(true);
    expect(SubmitInstructionSchema.safeParse({ instruction: "Analyze Q4 margin", modelSelection: "glm" }).success).toBe(false);
    expect(SubmitInstructionSchema.safeParse({ instruction: "Analyze Q4 margin", modelSelection: "openai" }).success).toBe(false);
  });
});
