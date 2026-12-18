import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool } from "@finnor/db";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { migrate } from "../../packages/db/migrate";
import { createDefaultRegistry, ScopedToolRegistry } from "@finnor/tools";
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
});
