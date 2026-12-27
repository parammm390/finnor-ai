// Zep consolidation layer — unconfigured state must be explicit and never attempt a
// real network call or throw into the gated pipeline it's layered onto, same contract
// every other adapter (quickbooks.ts, ads.ts, exa.ts) holds.

import { describe, it, expect, beforeEach, vi } from "vitest";

const mirror = vi.hoisted(() => ({
  write: vi.fn(),
  search: vi.fn(async () => ({ edges: [
    { fact: "Review operating.business.v1", uuid: "private-edge", score: 1 },
    { fact: "Prefer a morning review", uuid: "ordinary-edge", score: 0.8 },
  ] })),
}));
vi.mock("@getzep/zep-cloud", () => ({
  ZepClient: class {
    user = { add: mirror.write };
    thread = { create: mirror.write, addMessages: mirror.write };
    graph = { search: mirror.search };
  },
}));

it("keeps current Work evidence, stale graph IDs and source links out of employee digests", async () => {
  vi.stubEnv("ZEP_API_KEY", "local-adapter-only");
  try {
    const { mirrorConversationMessageToZep, queryConsolidatedFacts } = await import("@finnor/memory");
    for (const content of ['{"schema":"operating-cut.v1"}', "/works/id?view=financial-evidence", "Outcome recorded for Work id"]) {
      await mirrorConversationMessageToZep({tenantId:"t",employeeId:"u",threadId:"h",messageId:"m",
        role:"assistant",content,createdAt:new Date(0).toISOString()});
      expect(await queryConsolidatedFacts("t","u",content)).toEqual([]);
    }
    expect(mirror.write).not.toHaveBeenCalled();
    expect(mirror.search).not.toHaveBeenCalled();
    const hits = await queryConsolidatedFacts("t","u","review");
    expect(hits.map(hit => hit.sourceDocId)).toEqual(["ordinary-edge"]);
    expect(JSON.stringify(hits)).not.toContain("private-edge");
  } finally { vi.unstubAllEnvs(); }
});

describe("consolidated memory (Zep) — unconfigured state", () => {
  beforeEach(() => {
    delete process.env.ZEP_API_KEY;
  });

  it("queryConsolidatedFacts returns [] — never guessed, never a fabricated hit", async () => {
    const { queryConsolidatedFacts } = await import("@finnor/memory");
    const hits = await queryConsolidatedFacts("tenant-1", "what's the renewal price?");
    expect(hits).toEqual([]);
  });

});

describe("buildMemorySnapshot — Zep is additive, never a regression when unconfigured", () => {
  beforeEach(() => {
    delete process.env.ZEP_API_KEY;
  });

  it("semantic array is populated from pgvector alone when no semanticQuery is given, without erroring", async () => {
    const { buildMemorySnapshot } = await import("@finnor/memory");
    const snapshot = await buildMemorySnapshot({ tenantId: "00000000-0000-4000-8000-000000000001" });
    expect(snapshot.semantic).toEqual([]);
    expect(snapshot.shortTerm).toBeNull();
    expect(snapshot.longTerm).toBeNull();
  });
});
