import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { gzipSync as encodeSecond, gunzipSync as decodeSecond } from "fflate";
import { z } from "zod";
import type { CostBatch, OperatingTerms } from "./operating-experiment";

// The source supplies a tariff and original bytes, no feature, experiment,
// split, receipt, comparison result or proposed routing rule. Only internal
// shadow measurements are permitted. Never decode an untrusted archive.
const ticks = z.number().int().nonnegative().max(1e12);
const originals = z.strictObject({
  schema: z.literal("finnor.transfer-costs.v1"), workInputId: z.uuid(), opportunity: z.string().max(256),
  unit: z.string().regex(/^[A-Z]{3}$/), ticksPerUnit: ticks.positive(),
  volume: ticks.positive().max(1e6), materiality: ticks, fixedCost: ticks,
  byteCharge: ticks.positive().max(1e6), conversionCharge: ticks,
  files: z.array(z.string().min(4).max(16384)).min(64).max(192),
});

function attributes(bytes: Buffer) {
  // With equal lengths even the alphabet can be identical. A repeated
  // four-byte word is a cheap observable proxy for a dictionary match.
  const seen = new Set<number>();
  for (let i = 0; i + 4 <= bytes.length; i++) seen.add(bytes.readUInt32BE(i));
  return [bytes.length, new Set(bytes).size, Math.max(0, bytes.length - 3 - seen.size)];
}

export function measureTransfers(input: unknown, stage: number) {
  const parsed = originals.safeParse(input);
  if (!parsed.success || ![0, 1, 2].includes(stage)) return null;
  const { files, workInputId, opportunity, unit, ticksPerUnit, volume, materiality, fixedCost,
    byteCharge, conversionCharge } = parsed.data;
  const materials = files.map(text => {
    const bytes = Buffer.from(text, "base64");
    if (bytes.toString("base64") !== text) return null;
    return { id: createHash("sha256").update(bytes).digest("hex").slice(0, 48), bytes };
  });
  if (materials.includes(null) || new Set(materials.map(m => m?.id)).size !== files.length) return null;
  const terms: OperatingTerms = { id: "gzip", features: ["bytes", "alphabet", "repeatedWords"],
    unit, ticksPerUnit, volume, fixedCost, materiality };
  const repeat = stage === 2;
  const measurements: CostBatch = { operator: "local", instrument: repeat ? "fflate" : "zlib", error: 0, rows: [] };
  // Membership depends on original content only. No outcome can move
  // across the split. Generate no compressed bytes for the other cuts.
  materials.sort((a, b) => a!.id < b!.id ? -1 : 1);
  for (const [index, item] of materials.entries()) {
    if ([0, 1, 0, 2][index % 4] !== stage) continue;
    const { id, bytes } = item!;
    const x = attributes(bytes);
    try {
      const encoded = repeat ? encodeSecond(bytes, { level: 6, mtime: 0 }) : gzipSync(bytes, { level: 6 });
      const decoded = repeat ? gunzipSync(encoded, { maxOutputLength: bytes.length }) : decodeSecond(encoded);
      // The identity reference and its no-change copy have identical
      // metered length. Pricing assumes a fixed incremental conversion fee.
      measurements.rows.push({ id, x, intact: bytes.equals(decoded), placebo: 0,
        control: byteCharge * bytes.length, alternative: conversionCharge + byteCharge * encoded.length });
    } catch {
      // One failed measurement invalidates the batch. Never drop it.
      return null;
    }
  }
  return { workInputId, opportunity, terms, measurements,
    protocol: "Meter identity vs gzip level 6. Cross-decode zlib and fflate. Use disjoint content-hash halves/quarters at " +
      byteCharge + " ticks/byte and " + conversionCharge + " ticks/conversion. CPU time is outside this tariff." };
}
