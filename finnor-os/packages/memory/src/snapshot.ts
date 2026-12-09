import type { MemorySnapshot, PatternContext } from "@finnor/shared-types";
import { readShortTerm } from "./short-term";
import { querySemantic, refreshCurrentSemanticHits, type SemanticHit } from "./semantic";
import { readEpisodes } from "./episodic";
import { queryConsolidatedFacts } from "./consolidated";
import { buildPatternContext } from "./patterns";

export async function buildMemorySnapshot(opts: {
  tenantId: string;
  /** Required before private session or Zep context may be loaded. */
  employeeId?: string;
  canonicalThreadId?: string;
  sessionId?: string;
  semanticQuery?: string;
  semanticLimit?: number;
}): Promise<MemorySnapshot> {
  const { tenantId, employeeId, sessionId, semanticQuery } = opts;
  const semanticLimit = Math.max(0, Math.min(opts.semanticLimit ?? 5, 10));
  const [shortTerm, longTerm, pgvectorHits, zepHits, episodic, patterns] = await Promise.all([
    employeeId && sessionId ? readShortTerm(tenantId, employeeId, sessionId).catch(() => null) : Promise.resolve(null),
    Promise.resolve(null),
    semanticQuery && semanticLimit > 0 ? querySemantic(tenantId, semanticQuery, semanticLimit).catch(() => []) : Promise.resolve([] as SemanticHit[]),
    // Additive, not a replacement: absent ZEP_API_KEY this resolves to [] instantly
    // (see consolidated.ts's honest-fallback contract) — pgvector results are always
    // present either way.
    employeeId && semanticQuery && semanticLimit > 0
      ? queryConsolidatedFacts(tenantId, employeeId, semanticQuery, semanticLimit)
      : Promise.resolve([] as SemanticHit[]),
    readEpisodes(tenantId, { limit: 10 }).catch(() => []),
    // Phase 9 — same graceful-degradation convention every other memory source here
    // already follows: a pattern-query failure must never break planning.
    buildPatternContext(tenantId).catch(
      (): PatternContext => ({ scanSignals: [] }),
    ),
  ]);
  // Other providers can finish after an archive/head change. Recheck the exact
  // PostgreSQL members before merging and deduplicating, so a withdrawn duplicate
  // does not displace an eligible source. Independent employee facts keep their
  // existing provider boundary if this read is temporarily unavailable.
  const semantic = await refreshCurrentSemanticHits(tenantId, semanticQuery, [...pgvectorHits, ...zepHits], semanticLimit)
    .catch(() => zepHits.slice(0, semanticLimit));
  return {
    shortTerm,
    longTerm: longTerm as Record<string, unknown> | null,
    semantic,
    episodic,
    patterns,
  };
}
