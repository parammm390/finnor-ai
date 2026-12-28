import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolRegistry } from "../../packages/tools/src/registry";
import type { ToolCallResult } from "../../packages/tools/src/wrap";
import { createHash } from "node:crypto";
import { sourceIdForUrl, citationIdForSnapshot, hashSourceSnapshot, type FirecrawlScrapeResult } from "../../packages/tools/src/firecrawl";
import webResearchPlugin from "../../packages/domain-plugins/web-research/index";

class MockToolRegistry {
  readonly calls: Array<{ name: string; input: Record<string, unknown> }> = [];

  constructor(private readonly respond: (name: string, input: Record<string, unknown>) => ToolCallResult) {
  }

  async call(name: string, input: Record<string, unknown>): Promise<ToolCallResult> {
    this.calls.push({ name, input });
    return this.respond(name, input);
  }
}

const asToolRegistry = (tools: MockToolRegistry) => tools as unknown as ToolRegistry;

function firecrawlResult(url: string, title: string, excerpt: string): FirecrawlScrapeResult {
  const contentHash = createHash("sha256").update(excerpt).digest("hex");
  const changeHash = hashSourceSnapshot({ url, title, contentHash });
  const fetchedAt = "2026-08-04T00:00:00.000Z";
  const snapshot = {
    sourceId: sourceIdForUrl(url),
    url,
    title,
    contentHash,
    changeHash,
    fetchedAt,
    freshness: "fresh" as const,
    provider: "firecrawl" as const,
  };
  return {
    provider: "firecrawl",
    url,
    title,
    content: excerpt,
    excerpt,
    snapshot,
    citation: {
      citationId: citationIdForSnapshot(url, changeHash),
      provider: "firecrawl",
      url,
      title,
      retrievedAt: fetchedAt,
      contentHash,
      changeHash,
      freshness: "fresh" as const,
    },
    truncated: false,
  };
}

function draft(query: string) {
  return {
    actionType: "search_web",
    summary: `Search the web: "${query}"`,
    payload: { query, numResults: 4 },
    requiresConfirmation: false,
  } as const;
}

describe("web-research discovery verification", () => {
  beforeEach(() => {
    // This suite verifies retrieval/citation behavior, not the answer-model
    // integration. An explicit unavailable route makes the deterministic
    // source-backed fallback immediate even on developer machines with live keys.
    vi.stubEnv("LLM_PROVIDER_ANSWER_TEXT", "test-unconfigured-provider");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("verifies only the bounded top URLs and speaks only from Firecrawl material", async () => {
    const candidates = [
      { title: "Candidate one", url: "https://one.example/page", snippet: "UNVERIFIED ONE CLAIM" },
      { title: "Candidate two", url: "https://two.example/page", snippet: "UNVERIFIED TWO CLAIM" },
      { title: "Candidate three", url: "https://three.example/page", snippet: "UNVERIFIED THREE CLAIM" },
      { title: "Candidate four", url: "https://four.example/page", snippet: "UNVERIFIED FOUR CLAIM" },
    ];
    const verified = firecrawlResult(candidates[0]!.url, "Verified source", "Verified source statement.");
    const tools = new MockToolRegistry((name, input) => {
      if (name === "web_search") return { ok: true, output: { results: candidates } };
      if (name === "firecrawl_scrape" && input.url === candidates[0]!.url) return { ok: true, output: { result: verified } };
      if (name === "firecrawl_scrape" && input.url === candidates[1]!.url) return { ok: false, output: {}, error: "[firecrawl] provider unavailable" };
      return { ok: true, output: { result: { malformed: true } } };
    });

    const result = await webResearchPlugin.execute(draft("private equity credit market pricing"), asToolRegistry(tools));
    const output = result.output as {
      results: Array<Record<string, unknown>>;
      citedResults: Array<Record<string, unknown>>;
      citations: unknown[];
      verifiedSnapshots: unknown[];
      unverifiedDiscovery: Array<Record<string, unknown>>;
      verification: { status: string; attempted: number; verified: number; unverified: number };
      spokenSummary: string;
    };

    expect(result.status).toBe("success");
    expect(tools.calls.filter((call) => call.name === "firecrawl_scrape").map((call) => call.input.url)).toEqual([
      candidates[0]!.url,
      candidates[1]!.url,
      candidates[2]!.url,
    ]);
    expect(output.verification).toEqual({
      status: "partial",
      attempted: 3,
      verified: 1,
      firecrawlVerified: 1,
      exaRetrieved: 0,
      unverified: 3,
      boundedAt: 3,
    });
    expect(output.citations).toEqual([{ ...verified.citation, evidenceKind: "WEB" }]);
    expect(output.verifiedSnapshots).toEqual([verified.snapshot]);
    expect(output.citedResults).toHaveLength(1);
    expect(output.results[0]?.verificationStatus).toBe("verified");
    expect(output.results[3]?.verificationStatus).toBe("unverified_discovery");
    expect(output.unverifiedDiscovery).toHaveLength(3);
    expect(output.spokenSummary).toContain("Verified source statement.");
    expect(output.spokenSummary).not.toContain("UNVERIFIED");
  });

  it("uses Exa-retrieved page text as cited source material when Firecrawl is unavailable", async () => {
    const candidates = [
      {
        provider: "exa" as const,
        title: "Candidate one",
        url: "https://one.example/page",
        snippet: "A retrieved source statement about competitor reviews.",
        contentRetrieved: true,
        retrievedAt: "2026-08-10T00:00:00.000Z",
      },
      {
        provider: "exa" as const,
        title: "Candidate two",
        url: "https://two.example/page",
        snippet: "A second retrieved source statement.",
        contentRetrieved: true,
        retrievedAt: "2026-08-10T00:00:00.000Z",
      },
    ];
    const tools = new MockToolRegistry((name) => name === "web_search"
      ? { ok: true, output: { results: candidates } }
      : { ok: false, output: {}, error: "[firecrawl] provider unavailable" });

    const result = await webResearchPlugin.execute(draft("competitor reviews"), asToolRegistry(tools));
    const output = result.output as {
      citations: unknown[];
      unverifiedDiscovery: Array<Record<string, unknown>>;
      verification: { status: string; attempted: number; verified: number; unverified: number };
      spokenSummary: string;
    };

    expect(result.status).toBe("success");
    expect(output.citations).toHaveLength(2);
    expect(output.verification).toEqual({
      status: "verified",
      attempted: 2,
      verified: 2,
      firecrawlVerified: 0,
      exaRetrieved: 2,
      unverified: 0,
      boundedAt: 3,
    });
    expect(output.unverifiedDiscovery).toEqual([]);
    expect(output.spokenSummary).toContain("retrieved source statement");
  });

  it("counts one page once and excludes private and credential-bearing links before verification or synthesis", async () => {
    const urls = ["https://public.example/report#notes", "https://PUBLIC.example:443/report",
      "https://localhost/finance", "https://pay.internal./finance", "https://localhost./finance", "https://127.0.0.1/report", "https://user@public.example/secret"];
    const candidates = urls.map((url, i) => ({ url, provider: "parallel", title: "Results", contentRetrieved: true,
      snippet: i < 2 ? "Operating margin rose by three points." : "WITHHOLD THIS CLAIM" }));
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["firecrawl"]');
    const tools = new MockToolRegistry(name => name === "web_search"
      ? { ok: true, output: { results: candidates } } : { ok: false, output: {}, error: "unavailable" });
    const { output } = await webResearchPlugin.execute(draft("compare margins"), asToolRegistry(tools));
    expect(tools.calls.filter(call => call.name === "firecrawl_scrape").map(call => call.input.url))
      .toEqual(["https://public.example/report"]);
    expect(output.citations).toEqual([expect.objectContaining({ url: "https://public.example/report" })]);
    expect(output.verification).toMatchObject({ verified: 1, attempted: 1 });
    expect(output.spokenSummary).toContain("three points");
    expect(JSON.stringify(output)).not.toMatch(/WITHHOLD THIS CLAIM|localhost|127\.0\.0\.1|user@/);
  });

  it("withholds a page when retrieval returned another source, detached text or inconsistent snapshot details", async () => {
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", '["firecrawl"]');
    const url = "https://source.example/filing";
    const page = firecrawlResult(url, "Filing", "Actual report");
    for (const changed of [
      firecrawlResult("https://other.example/filing", "Filing", "Another report"),
      { ...page, content: "Unrelated text", excerpt: "Unrelated text" },
      { ...page, excerpt: "Unrelated text" },
      { ...page, citation: { ...page.citation, citationId: "another-report" } },
      { ...page, snapshot: { ...page.snapshot, sourceId: "another-source" } },
      { ...page, citation: { ...page.citation, changeHash: "d".repeat(64) },
        snapshot: { ...page.snapshot, changeHash: "d".repeat(64) } },
      { ...page, citation: { ...page.citation, url: "https://other.example/filing" } },
      { ...page, snapshot: { ...page.snapshot, contentHash: "d".repeat(64) } },
    ]) {
      const tools = new MockToolRegistry(name => name === "web_search"
        ? { ok: true, output: { results: [{ url, title: "Filing", snippet: "Candidate" }] } }
        : { ok: true, output: { result: changed } });
      const { output } = await webResearchPlugin.execute(draft("research filing"), asToolRegistry(tools));
      expect(output.citations).toEqual([]);
      expect(output.verification).toMatchObject({ status: "unavailable", verified: 0 });
      expect(output.spokenSummary).not.toMatch(/Actual report|Another report|Unrelated text/);
    }
  });

  it("never treats a bare discovery snippet as factual source material", async () => {
    const candidates = [
      { title: "Candidate one", url: "https://one.example/page", snippet: "BARE DISCOVERY CLAIM" },
    ];
    const tools = new MockToolRegistry((name) => name === "web_search"
      ? { ok: true, output: { results: candidates } }
      : { ok: false, output: {}, error: "[firecrawl] provider unavailable" });

    const result = await webResearchPlugin.execute(draft("competitor reviews"), asToolRegistry(tools));
    const output = result.output as {
      citations: unknown[];
      unverifiedDiscovery: Array<Record<string, unknown>>;
      spokenSummary: string;
    };

    expect(output.citations).toEqual([]);
    expect(output.unverifiedDiscovery).toHaveLength(1);
    expect(output.spokenSummary).not.toContain("BARE DISCOVERY CLAIM");
  });
});
