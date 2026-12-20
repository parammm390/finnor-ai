import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool } from "@finnor/db";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { migrate } from "../../packages/db/migrate";
import { createDefaultRegistry, ScopedToolRegistry } from "@finnor/tools";
import { executePublicSearch } from "../../packages/orchestration/src/capabilities/public-search";
import { CapabilityRequestSchema, type CapabilityRun } from "../../packages/orchestration/src/capabilities/contracts";
import webResearch from "../../packages/domain-plugins/web-research/index";

describe.skipIf(!process.env.DATABASE_URL)("Scoped employee tools", () => {
  beforeAll(async () => {
    assertDisposableDatabaseTarget(process.env.DATABASE_URL, "scoped research");
    await migrate(process.env.DATABASE_URL);
  }, 30000);
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => { await closePool(); });

  it("executes employee research through the scoped registry without exposing business identity to search", async () => {
    const tenantId = randomUUID(), actorId = randomUUID(), domainActionId = randomUUID();
    const tools = new ScopedToolRegistry(createDefaultRegistry(), { tenantId, actorId, domainActionId });
    vi.stubEnv("EXA_API_KEY", "fixture");
    vi.stubEnv("FIRECRAWL_API_KEY", undefined);
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["exa"]');
    vi.stubEnv("LLM_PROVIDER_ANSWER_TEXT", "unconfigured");
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push(String(url));
      expect(String(init.body)).not.toContain(tenantId);
      expect(String(init.body)).not.toContain(actorId);
      expect(String(init.body)).not.toContain(domainActionId);
      return Response.json({ results: [{ title: "Annual report", url: "https://example.org/report",
        highlights: ["The company opened three offices in June."] }] });
    });
    const result = await webResearch.execute({ actionType: "search_web", summary: "Research office openings",
      payload: { tenantId, query: "How many offices opened in June?" }, requiresConfirmation: false }, tools);
    expect(result.status, result.error).toBe("success");
    expect(calls).toEqual(["https://api.exa.ai/search"]);
    expect(JSON.stringify(result.output)).toContain("three offices");
    const forged = await tools.call("web_search", { query: "Public company", tenantId: randomUUID() });
    expect(forged.ok).toBe(false);
    const unsafe = await tools.call("firecrawl_scrape", { url: "http://127.0.0.1/private" });
    expect(unsafe.ok).toBe(false);
    expect(unsafe.error).not.toContain("Invalid input");
    expect(calls).toHaveLength(1);
  });

  it("uses one Parallel search without sending identity, invoking a second vendor or citing empty results", async () => {
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["parallel_search"]');
    vi.stubEnv("PARALLEL_API_KEY", "test-parallel");
    vi.stubEnv("EXA_API_KEY", undefined);
    vi.stubEnv("LLM_PROVIDER_ANSWER_TEXT", "unconfigured");
    const tenantId = randomUUID(), actorId = randomUUID(), domainActionId = randomUUID();
    const tools = new ScopedToolRegistry(createDefaultRegistry(), { tenantId, actorId, domainActionId });
    const fetch = vi.fn(async (_url: URL, _options: RequestInit) => Response.json({ results: [
      { url: "https://example.org/report", title: "Report", excerpts: ["Six stores opened."] },
      { url: "https://example.org/news", title: "No evidence", excerpts: [] },
    ] }));
    vi.stubGlobal("fetch", fetch);
    const query = "Store openings in June";
    const result = await webResearch.execute({ actionType: "search_web", summary: "Read results",
      payload: { tenantId, query, numResults: 2 }, requiresConfirmation: false }, tools);
    expect(result.status, result.error).toBe("success");
    expect(result.output.citations).toEqual([expect.objectContaining({ provider: "parallel", url: "https://example.org/report" })]);
    expect(result.output.verification).toMatchObject({ parallelRetrieved: 1, exaRetrieved: 0, unverified: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.parallel.ai/v1/search");
    expect(JSON.parse(String(init.body))).toEqual({ search_queries: [query], mode: "fast", max_chars_total: 3600 });
    expect(new Headers(init.headers).get("x-api-key")).toBe("test-parallel");
    expect(init.redirect).toBe("error");
  });

  it("binds public lookups to their owner and journals one isolated read before contacting the provider", async () => {
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["parallel_search"]');
    vi.stubEnv("PARALLEL_API_KEY", "test-parallel");
    vi.stubEnv("LLM_PROVIDER_ANSWER_TEXT", "unconfigured");
    const actor = { tenantId: randomUUID(), userId: randomUUID(), role: "owner" as const };
    const query = "What are example domains for?";
    const request = CapabilityRequestSchema.parse({ kind: "public_search", query, idempotencyKey: randomUUID() });
    expect(CapabilityRequestSchema.safeParse({ ...request, context: { documentId: randomUUID() } }).success).toBe(false);
    const run: CapabilityRun = {
      tenantId: actor.tenantId, principalId: actor.userId, id: randomUUID(), request, kind: "public_search",
      status: "RUNNING", requestDigest: "a".repeat(64), sources: [], remoteState: {}, failureCode: null,
      result: null, resultDigest: null, deadlineAt: new Date(Date.now() + 60_000).toISOString(), correlationId: randomUUID(),
    };
    const sequence: string[] = [];
    const checkpoint = async (_state: unknown, event: string) => { sequence.push(event); };
    const fetch = vi.fn(async (_url: URL, _options: RequestInit) => {
      sequence.push("search");
      return Response.json({ results: [{ url: "https://www.iana.org/help/example-domains", title: "Example domains",
        excerpts: ["These domains are maintained for documentation purposes."] }] });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(executePublicSearch({ ...actor, userId: randomUUID() }, run, checkpoint)).rejects.toThrow();
    await expect(executePublicSearch(actor, { ...run, remoteState: { phase: "dispatching" } }, checkpoint)).rejects.toThrow();
    await expect(executePublicSearch(actor, run, async () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
    expect(sequence).toEqual([]);
    const result = await executePublicSearch(actor, run, checkpoint);
    expect(result).toMatchObject({ status: "complete", result: { schema: "finnor.public-search.v1",
      citations: [expect.objectContaining({ provider: "parallel", evidenceKind: "WEB" })], verification: { verified: 1 } } });
    expect(sequence).toEqual(["PROVIDER_DISPATCH", "search", "PROVIDER_ACCEPTED"]);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ search_queries: [query], mode: "fast", max_chars_total: 9000 });
  });

  it("does not spend another scrape credit after losing the Firecrawl response", async () => {
    vi.stubEnv("FIRECRAWL_API_KEY", "fixture");
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["firecrawl"]');
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(String(url));
      if (String(url).endsWith("/robots.txt")) return new Response("", { status: 404 });
      throw new TypeError("connection reset");
    });
    const tools = new ScopedToolRegistry(createDefaultRegistry(), { tenantId: randomUUID(), domainActionId: randomUUID() });
    const result = await tools.call("firecrawl_scrape", { url: "https://93.184.216.34/" });
    expect(result.ok).toBe(false);
    expect(requests).toEqual(["https://93.184.216.34/robots.txt", "https://api.firecrawl.dev/v2/scrape"]);
  });

  it("does not retry a refused Parallel request or fall back to another provider", async () => {
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["parallel_search"]');
    vi.stubEnv("PARALLEL_API_KEY", "test-parallel");
    vi.stubEnv("EXA_API_KEY", "unselected");
    const fetch = vi.fn(async () => Response.json({}, { status: 402 }));
    vi.stubGlobal("fetch", fetch);
    const tools = new ScopedToolRegistry(createDefaultRegistry(), { tenantId: randomUUID(), domainActionId: randomUUID() });
    expect((await tools.call("web_search", { query: "Public announcements" })).ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
