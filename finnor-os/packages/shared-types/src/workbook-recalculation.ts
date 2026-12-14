import type { z as Zod } from "zod";

// Public HTTP readback, not current-head or publication authority. Keep the
// sourceVersionId and the immutable verified versionId distinct on the wire.
export function workbookRecalculationReplySchema(z: typeof Zod) {
  const version = z.string().uuid();
  const output = z.object({ worksheetId: z.string(), address: z.string(), value: z.record(z.string(), z.unknown()) });
  const outputs = z.array(output).max(100);
  const zero = z.array(output).max(0);
  return z.union([
    z.object({ status: z.literal("stale"), versionId: version, reason: z.string(), outputs: zero }).strict(),
    z.object({ status: z.literal("ranges_verified"), sourceVersionId: version, readbackSemanticHash: z.string().regex(/^[0-9a-f]{64}$/), coveredFormulas: z.number().int().nonnegative(), formulaCount: z.number().int().positive(), outputs }).strict(),
    // Older deployed owners returned a verified version without an outputSource.
    // That response establishes the saved version only, not freshness.
    z.object({ status: z.literal("verified"), versionId: version, outputSource: z.literal("provider_readback").optional(), outputs }).strict(),
    z.object({ status: z.literal("verified"), versionId: version, outputSource: z.literal("stored_readback"), outputStatus: z.literal("available"), outputs }).strict(),
    z.object({ status: z.literal("verified"), versionId: version, outputSource: z.literal("stored_readback"), outputStatus: z.literal("unavailable"), outputs: zero, reason: z.string() }).strict(),
  ]);
}
