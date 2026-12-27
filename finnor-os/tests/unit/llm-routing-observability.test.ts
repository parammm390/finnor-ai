import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";

const state = vi.hoisted(() => ({
  ledgerRows: [] as Array<Record<string, unknown>>,
  breadcrumbs: [] as Array<{ category?: string; message?: string }>,
}));

vi.mock("@finnor/db", async () => {
  const { outsideRequestRead, requestReadBudget } = await import("../../packages/db/execution-deadline");
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({ values: async (values: Record<string, unknown>) => { state.ledgerRows.push(values); } }),
  };
  return {
    withTenantClientTransaction: (_t: string, _o: unknown, cb: (c: unknown) => Promise<unknown>) => cb(db),
    reserveModelBudgetTx: async (_c: unknown, intent: Record<string,unknown>) =>
      ({ state: "held", hold: intent, envelope: {} }),
    settleModelBudgetTx: async (_c: unknown, hold: Record<string,unknown>, debit: Record<string,unknown>) => {
      state.ledgerRows.push({ ...hold, ...debit, model: debit.returnedModel ?? hold.model });
      return "settled";
    },
    markModelUsageUnknownTx: async (_c: unknown, hold: Record<string,unknown>, completed: boolean) => {
      state.ledgerRows.push({ ...hold, status: completed ? "completed" : "failed", inputTokens:null, outputTokens:null });
    },
    withTenant: async (_tenantId: string, callback: (database: typeof db) => Promise<unknown>) => callback(db),
    decisionReceipts: {},
    llmCalls: {},
    tenantLlmBudgets: {},
    ComputeCapacityUnavailableError: class extends Error {},
    outsideRequestRead,
    requestReadBudget,
    withGovernedModelInvocation: (_input: unknown, invoke: (signal: AbortSignal, leases: never[]) => Promise<unknown>) => invoke(new AbortController().signal, []),
  };
});

vi.mock("drizzle-orm", () => ({
  and: vi.fn(),
  eq: vi.fn(),
  gte: vi.fn(),
  sql: vi.fn(() => ({})),
}));

vi.mock("@sentry/node", () => ({
  init: vi.fn(),
  addBreadcrumb: (breadcrumb: { category?: string; message?: string }) => state.breadcrumbs.push(breadcrumb),
  captureMessage: vi.fn(),
}));

import { CompositeProvider, registerProvider, resolveProvider, type LLMProvider } from "../../packages/tools/src/llm";
import { healthSnapshot, resetProviderHealth } from "../../packages/tools/src/provider-health";
import { withDatabaseExecutionDeadline } from "../../packages/db/execution-deadline";

describe("LLM composite provenance", () => {
  beforeEach(() => {
    state.ledgerRows.length = 0;
    state.breadcrumbs.length = 0;
    resetProviderHealth();
  });

  it("records the concrete fallback provider and does not add a composite health sample", async () => {
    const first: LLMProvider = {
      name: "provenance-first",
      async complete() { throw new Error("first provider failed"); },
    };
    const second: LLMProvider = {
      name: "provenance-second",
      lastUsage: { model: "selected-model", inputTokens: 4, outputTokens: 2 },
      async complete() { return "ok"; },
    };
    registerProvider("provenance-composite-test", () => new CompositeProvider([first, second]));

    const provider = resolveProvider("provenance-composite-test");
    await expect(provider.complete({
      system: "system",
      user: "user",
      tenantId: "tenant-for-routing-test",
      traceId: "routing-provenance",
      purpose: "answer",
    })).resolves.toBe("ok");

    expect(provider.selectedProviderName).toBe("provenance-second");
    expect(state.ledgerRows).toHaveLength(2);
    expect(state.ledgerRows[0]).toMatchObject({ provider: "provenance-first", status: "failed" });
    expect(state.ledgerRows[1]).toMatchObject({ provider: "provenance-second", model: "selected-model", status: "completed" });
    expect(state.breadcrumbs).toContainEqual(expect.objectContaining({ category: "llm", message: "provenance-second" }));
    expect(healthSnapshot("provenance-first").window).toBe(1);
    expect(healthSnapshot("provenance-second").window).toBe(1);
    expect(healthSnapshot("composite").window).toBe(0);
  });

  it("closes an abandoned read's model socket and records the attempted usage", async () => {
    const transport = new EventEmitter();
    const entered = once(transport, "entered");
    const closed = once(transport, "closed");
    let requests = 0;
    const server = createServer((req, res) => {
      requests += 1;
      res.once("close", () => transport.emit("closed", res.writableFinished));
      req.once("end", () => transport.emit("entered"));
      req.resume();
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Provider fixture failed to listen");
    vi.stubEnv("GROQ_BASE_URL", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("GROQ_API_KEY", "read-cancellation-fixture");
    const caller = new AbortController();
    const deadline = AbortSignal.timeout(2_000);
    const read = withDatabaseExecutionDeadline(performance.now() + 2_000, () => resolveProvider("groq").complete({
      system: "system", user: "request-owned read", tenantId: "tenant-for-routing-test", traceId: "abandoned-model-read",
    }), AbortSignal.any([caller.signal, deadline]));
    const rejected = expect(read).rejects.toThrow();
    try {
      await Promise.race([entered, read.then(() => { throw new Error("Provider returned before cancellation"); })]);
      caller.abort();
      await rejected;
      expect(await closed).toEqual([false]);
      expect(requests).toBe(1);
      expect(healthSnapshot("groq").window).toBe(0);
      expect(state.ledgerRows).toMatchObject([{ status: "failed", inputTokens: null, outputTokens: null, traceId: "abandoned-model-read" }]);
    } finally {
      caller.abort();
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
