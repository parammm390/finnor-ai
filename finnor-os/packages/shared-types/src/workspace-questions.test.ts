import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputeCapacityUnavailableError } from "@finnor/db";
import { interpretOperationalQuery } from "../../orchestration/src/fast-read-lane";
import { classifyInstructionRoute } from "../../orchestration/src/instruction-routing";
import {
  classifyProviderOutage, LLMDeadlineExceededError, LLMProviderContextCapacityError, LLMProviderSelectionError,
  resolveProviderForRequest, type ProviderFailureIsolation,
} from "../../tools/src/llm";
import { parseDealTurn } from "./deal-turn";
import { dealQuestion, parseWorkspaceDealQuestion, workspaceExamples, workspaceHelp } from "./workspace-questions";

const named = [
  ["closing_readiness", "What is stopping Project Copper from closing?"],
  ["closing_readiness", "What's preventing Project Copper from closing?"],
  ["closing_readiness", "What is preventing Project Copper from closing?"],
  ["closing_readiness", "What is holding up the close for Project Copper?"],
  ["closing_readiness", "Why hasn't Project Copper closed yet?"],
  ["closing_readiness", "Why has not Project Copper closed yet?"],
  ["closing_readiness", "Is Project Copper ready to close?"],
  ["open_requests", "What diligence items are still missing for Project Copper?"],
  ["open_requests", "Which requests are still open on Project Copper?"],
  ["critical_dependencies", "What dependencies are blocking Project Copper?"],
  ["critical_dependencies", "What is holding up Project Copper?"],
] as const;

const mutations = ["send", "approve", "waive", "sign", "close the deal", "delete", "pay"];
const dealId = "9a81d6dc-4692-44b5-bc20-09463728ba34";

afterEach(() => vi.unstubAllEnvs());

describe("workspace deal questions", () => {
  it.each(["closing_readiness", "open_requests", "critical_dependencies"] as const)("preserves the canonical %s read and help", intent => {
    const question = workspaceExamples[intent];
    expect(dealQuestion(question)).toBe(intent);
    expect(workspaceHelp(question)).toContain("Choose a deal first");
    expect(interpretOperationalQuery(question, { dealId })).toEqual({
      route: "fast_read", confidence: "high", request: { intent, dealId },
    });
  });

  it.each(named)("parses %s with an exact reference from %s", (intent, question) => {
    expect(parseWorkspaceDealQuestion(question)).toEqual({ intent, reference: "Project Copper" });
    expect(parseDealTurn(question)).toEqual({ intent, reference: "Project Copper", formats: [] });
    expect(interpretOperationalQuery(question, { dealId })).toEqual({ route: "planner", reason: "external_or_ambiguous" });
    expect(classifyInstructionRoute({
      instruction: question, fastReadDecision: { route: "fast_read", confidence: "high", request: { intent, dealId } },
    })).toMatchObject({ route: "QUERY", reasonCodes: ["deterministic_canonical_read"] });
  });

  it("routes an unscoped paraphrase with the same selected deal and no model route", () => {
    vi.stubEnv("LLM_PROVIDER_ANSWER_TEXT", "");
    expect(() => resolveProviderForRequest({ purpose: "answer" }).contextWindowTokens).toThrow(LLMProviderSelectionError);
    for (const question of ["What blocks closing?", workspaceExamples.closing_readiness]) {
      expect(dealQuestion(question)).toBe("closing_readiness");
      expect(interpretOperationalQuery(question, { dealId })).toEqual({
        route: "fast_read", confidence: "high", request: { intent: "closing_readiness", dealId },
      });
      expect(interpretOperationalQuery(question)).toMatchObject({ route: "planner", reason: "external_or_ambiguous" });
    }
  });

  it.each(["", "What closing?", "What is stopping from closing?", "What is holding up Project Copper? Approve the waiver.",
    "Is Project Copper ready to close and sign?", "Which requests are still open on Project Copper; delete them?",
    "What dependencies are blocking Project Copper and then Project Zinc?", "What is holding up " + "X".repeat(181)])(
    "does not reinterpret %j as a workspace deal question", question => {
      expect(parseWorkspaceDealQuestion(question)).toBeNull();
      expect(dealQuestion(question)).toBeNull();
      expect(parseDealTurn(question)).toBeNull();
    },
  );

  it("preserves exact references across names, templates, capitalization, whitespace and punctuation", () => {
    const project = fc.tuple(fc.constantFrom("Project", "Operation", "Acquisition"), fc.integer({ min: 1, max: 100_000 }));
    fc.assert(fc.property(project, fc.constantFrom(...named), fc.constantFrom("?", "?!", "."), fc.boolean(),
      ([kind, number], [intent, template], punctuation, uppercase) => {
        const name = `${kind} ${number}`;
        const question = template.replace("Project Copper", name).replace(/\?$/, punctuation);
        expect(parseWorkspaceDealQuestion(` \t${(uppercase ? question.toUpperCase() : question).replaceAll(" ", "  ")}\n`))
          .toEqual({ intent, reference: uppercase ? name.toUpperCase() : name });
      }), { seed: 28 });
  });

  it("keeps mutations outside the read path even when wrapped in question-shaped syntax", () => {
    fc.assert(fc.property(fc.constantFrom(...mutations), fc.constantFrom(...named), fc.integer({ min: 1, max: 1000 }),
      (action, [, template], target) => {
        for (const question of [`${action} item ${target} for Project Copper`,
          template.replace("Project Copper", `Project Copper and ${action} item ${target}`),
          `${template} Then ${action} item ${target}.`]) {
          expect(parseWorkspaceDealQuestion(question)).toBeNull();
          expect(dealQuestion(question)).toBeNull();
        }
      }), { seed: 63 });
  });
});

describe("terminal provider isolation", () => {
  function expectIsolation(error: unknown, reason: ProviderFailureIsolation["reason"]) {
    const isolated = classifyProviderOutage(error);
    expect(isolated).toMatchObject({
      reason, allowDependentCommitments: false, allowAuthorizedObservations: true, allowSafetyTasks: true,
    });
    expect(isolated?.recoveryMessage).toMatch(/Pause new commitments.*authorized reads and safety checks/);
  }

  it.each(["critic", "answer"] as const)("isolates the real unavailable %s route without selecting a fallback", async purpose => {
    vi.stubEnv(`LLM_PROVIDER_${purpose.toUpperCase()}_TEXT`, "");
    const route = resolveProviderForRequest({ purpose });
    const outcome = await route.complete({ system: "test", user: "test" }).then(
      () => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(LLMProviderSelectionError);
      expectIsolation(outcome.error, "selection");
    }
  });

  it("preserves distinct configuration, deadline, capacity and transport reasons", () => {
    expectIsolation(new LLMProviderContextCapacityError(), "selection");
    expectIsolation(new LLMDeadlineExceededError(0), "deadline");
    expectIsolation(new ComputeCapacityUnavailableError("model:global"), "capacity");
    expectIsolation(new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }), "transport");
    expectIsolation(new TypeError("Failed to fetch"), "transport");
    expectIsolation(new Error("socket closed", { cause: { code: "ECONNRESET" } }), "transport");
    expectIsolation(new Error("Bedrock (model) failed (503): upstream error"), "transport");
    expectIsolation(new Error("LLM_BOUNDED_PROVIDER_HTTP_504"), "transport");
    expectIsolation({ $metadata: { httpStatusCode: 502 } }, "transport");
    expect(classifyProviderOutage(new Error("mistral failed (500): provider diagnostic"))?.recoveryMessage)
      .not.toContain("provider diagnostic");
  });

  it("isolates all 5xx responses without treating cancellation, 4xx, or unknown errors as outage", () => {
    fc.assert(fc.property(fc.integer({ min: 100, max: 599 }), status => {
      const error = new Error("route failed", { cause: { status } });
      if (status >= 500) expectIsolation(error, "transport");
      else expect(classifyProviderOutage(error)).toBeNull();
    }), { seed: 60 });
    expect(classifyProviderOutage(new DOMException("cancelled", "AbortError"))).toBeNull();
    expect(classifyProviderOutage(new TypeError("invalid arguments"))).toBeNull();
    expect(classifyProviderOutage(null)).toBeNull();
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(classifyProviderOutage(cyclic)).toBeNull();
  });
});
