import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { gzipSync as encodeSecond, gunzipSync as decodeSecond } from "fflate";
import { z } from "zod";
import { runActiveTest, type Meter, type ProbeFrame, type ProbeCut } from "./active-measurement";
import { screenForReplication, type designScreen } from "./research-screen";
import { minimumGzipBytes } from "./deflate-floor";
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
  probeCharge: ticks.max(1e6).default(0),
  files: z.array(z.string().min(4).max(16384)).min(64).max(192),
});

// This is a hypothesis about compressibility, never a billed saving or
// a physical floor. Ask if a literal code at empirical entropy plus a
// dictionary description, or estimated copying of repeated four-byte
// windows, would pay for the actual conversion. Retain only its sign as
// the operating class. The experiment can contradict either prediction.
function modelSurplus(bytes: Buffer, byteCharge: number, conversionCharge: number) {
  const seen = new Set<number>(), counts = new Uint32Array(256);
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]!;
    counts[c] = counts[c]! + 1;
    if (i + 4 <= bytes.length) seen.add(bytes.readUInt32BE(i));
  }
  let bits = 0, alphabet = 0;
  for (const f of counts) if (f) {
    alphabet++;
    bits += f * Math.log2(bytes.length / f);
  }
  const literal = Math.ceil(bits / 8) + Math.ceil(alphabet / 2) + 12;
  const repeated = Math.max(0, bytes.length - 3 - seen.size);
  const copied = bytes.length - repeated + 5 * Math.ceil(repeated / 258) + 8;
  return (bytes.length - 18 - Math.min(literal, copied)) * byteCharge - conversionCharge;
}

export function transferClass(bytes: Buffer, byteCharge: number, conversionCharge: number) {
  return Number(modelSurplus(bytes, byteCharge, conversionCharge) > 0);
}

export function prepareTransfers(input: unknown) {
  const parsed = originals.safeParse(input);
  if (!parsed.success) return null;
  const { files, workInputId, opportunity, unit, ticksPerUnit, volume, materiality, fixedCost,
    byteCharge, conversionCharge } = parsed.data;
  const materials = files.map(text => {
    const bytes = Buffer.from(text, "base64");
    if (bytes.toString("base64") !== text) return null;
    return { id: createHash("sha256").update(bytes).digest("hex").slice(0, 48), bytes };
  });
  if (materials.includes(null) || new Set(materials.map(m => m?.id)).size !== files.length) return null;
  const terms: OperatingTerms = { id: "gzip", features: ["modelPays"],
    unit, ticksPerUnit, volume, fixedCost, materiality };
  // Commit membership before computing a single alternative. A control
  // charge is observable from the source bytes. It costs no compression.
  materials.sort((a, b) => a!.id < b!.id ? -1 : 1);
  const panels = [0, 1, 2].map(stage => {
    const repeat = stage === 2;
    const items = materials.filter((_, i) => [0, 1, 0, 2][i % 4] === stage).map(item => item!);
    const frame: ProbeFrame = {
      operator: "local", instrument: repeat ? "fflate" : "zlib", error: 0,
      cases: items.map(({ id, bytes }) => ({ id, x: [transferClass(bytes, byteCharge, conversionCharge)], control: byteCharge * bytes.length })),
    };
    const meter: Meter = indices => indices.map(i => {
      const bytes = items[i]!.bytes;
      const encoded = repeat ? encodeSecond(bytes, { level: 6, mtime: 0 }) : gzipSync(bytes, { level: 6 });
      const decoded = repeat ? gunzipSync(encoded, { maxOutputLength: bytes.length }) : decodeSecond(encoded);
      return { intact: bytes.equals(decoded), placebo: 0, alternative: conversionCharge + byteCharge * encoded.length };
    });
    const minimum = (i: number) => conversionCharge + byteCharge * minimumGzipBytes(items[i]!.bytes);
    const order = stage === 0 ? items.map(({ bytes }, index) =>
      ({ index, score: modelSurplus(bytes, byteCharge, conversionCharge) })).sort((a, b) => a.score - b.score) : [];
    return { frame, meter, minimum, order, original: (i: number) => items[i]!.bytes };
  });
  // One actual measurement per equal-mass rank stratum. Membership
  // depends on no paid outcome. All verification rows remain untouched.
  const { order } = panels[0]!;
  const discovery = parsed.data.probeCharge
    ? Array.from({ length: 16 }, (_, i) => order[Math.floor((i + 0.5) * order.length / 16)]!.index).sort((a, b) => a - b)
    : order.map(row => row.index).sort((a, b) => a - b);
  return {
    workInputId, opportunity, terms, panels, discovery, byteCharge, conversionCharge, probeCharge: parsed.data.probeCharge,
    // RFC 1952 requires at least a ten-byte header and eight-byte trailer.
    // The actual compressed body can only raise this physical floor.
    minAlternative: conversionCharge + 18 * byteCharge,
    protocol: "Compare identity and gzip level 6 on hash halves/quarters. Cross-decode zlib and fflate. " +
      "modelPays = 1 if entropy or repeated windows predict savings. Discovery measured " + discovery.length +
      " of " + order.length + " by predicted rank. " +
      byteCharge + " ticks/byte, " + conversionCharge + " per conversion, " + parsed.data.probeCharge +
      " per local probe. Clock time outside tariff. Pilot extremes may veto. Check every routed output before forecasting. Bound other cases by framing and mandatory literals.",
  };
}

export type Transfers = NonNullable<ReturnType<typeof prepareTransfers>>;

// Reviewer only. Neither the donor examples nor the set of block hashes
// travel with the program. Reject a renamed original and common aligned
// copies with small edits. This cannot establish statistical independence.
export function separateArchives(previous: Transfers, incoming: Transfers) {
  const ids = new Set(previous.panels.flatMap(p => p.frame.cases.map(c => c.id)));
  const chunks = new Set<string>();
  function blocks(bytes: Buffer) {
    const pieces = [];
    for (let i = 0; i + 32 <= bytes.length; i += 32)
      pieces.push(createHash("sha256").update(bytes.subarray(i, i + 32)).digest("hex"));
    return pieces;
  }
  for (const p of previous.panels) for (const i of p.frame.cases.keys())
    for (const key of blocks(p.original(i))) chunks.add(key);
  return incoming.panels.every(p => p.frame.cases.every((r,i) => {
    if (ids.has(r.id)) return false;
    const keys = blocks(p.original(i));
    return keys.length < 4 || keys.filter(k => chunks.has(k)).length * 3 < keys.length * 2;
  }));
}

export function measurePanel(plan: Transfers, stage: number) {
  const panel = plan.panels[stage];
  if (!panel) return null;
  const { cases, ...descriptor } = panel.frame;
  try {
    const results = panel.meter(cases.map((_, i) => i));
    const measurements: CostBatch = { ...descriptor, rows: cases.map((item, i) => ({ ...item, ...results[i]! })) };
    return { workInputId: plan.workInputId, opportunity: plan.opportunity, terms: plan.terms, measurements, protocol: plan.protocol };
  } catch { return null }
}

export function measureTransfers(input: unknown, stage: number) {
  const plan = prepareTransfers(input);
  return plan ? measurePanel(plan, stage) : null;
}

// The proposed Work revision is immutable. Retain only the measured
// lengths in original hash order so a different worker can reconstruct
// discovery without re-running the codec or moving validation rows.
export function discoveryPanel(plan: Transfers, locked?: string) {
  const { cases: population, ...description } = plan.panels[0]!.frame;
  const { discovery, byteCharge, conversionCharge } = plan;
  const cases = discovery.map(i => population[i]!);
  let lengths: number[];
  if (locked !== undefined) {
    if (!/^\d+(,\d+)*$/.test(locked)) return null;
    lengths = locked.split(",").map(Number);
  } else {
    try {
      const measured = plan.panels[0]!.meter(discovery.slice());
      if (measured.some(row => !row.intact)) return null;
      lengths = measured.map(row => (row.alternative - conversionCharge) / byteCharge);
    } catch { return null }
  }
  if (lengths.length !== cases.length || lengths.some(n => !Number.isSafeInteger(n) || n < 18 || n > 16384)) return null;
  const measurements: CostBatch = { ...description, rows: cases.map((row, i) => ({
    ...row, placebo: 0, intact: true, alternative: conversionCharge + byteCharge * lengths[i]!,
  })) };
  return { measurements, receipt: lengths.join(",") };
}

// The screen only buys a chance at validation. Cache actual readings so
// the subsequent complete comparison pays exactly once per original.
// Account for every requested observation even if the instrument fails.
export function testTransfers(plan: Transfers, screen: NonNullable<ReturnType<typeof designScreen>>,
  alreadySpent: number, displacedTicks: bigint, stillEligible?: () => boolean) {
  let attempts = 0, pilots = 0;
  const { panels, probeCharge } = plan;
  function reuse(panel: Transfers["panels"][number]): ProbeCut {
    const cache = new Map<number, ReturnType<Meter>[number]>();
    const meter: Meter = indices => {
      const missing = indices.filter(i => !cache.has(i));
      if (missing.length) {
        if (stillEligible && !stillEligible()) throw new Error("measurement permission ended");
        attempts += missing.length;
        const rows = panel.meter(missing);
        if (rows.length !== missing.length) throw new Error("partial receipt");
        missing.forEach((i, j) => cache.set(i, rows[j]!));
      }
      return indices.map(i => cache.get(i)!);
    };
    return { frame: panel.frame, meter, minimum: probeCharge ? panel.minimum : undefined };
  }
  const a = reuse(panels[1]!), b = reuse(panels[2]!);
  const maxProbes = a.frame.cases.length + b.frame.cases.length;
  const limits = { maxProbes, probeCost: probeCharge, displacedTicks, alreadySpent, minAlternative: plan.minAlternative };
  const result = runActiveTest(screen.test, a, b, limits, () => {
    const pilot = screenForReplication(screen, a, b, { ...limits, reservedCost: BigInt(alreadySpent) });
    pilots = attempts;
    return pilot.status === "hold" ? pilot.reason : null;
  });
  const cost = result.cost === null ? null : String(BigInt(alreadySpent) + BigInt(attempts) * BigInt(probeCharge));
  if (result.status === "supported") {
    // The pilot reads only selected originals. All must be accounted for
    // by the final test, so the price used in the forecast cannot differ.
    if (result.probes !== attempts || result.cost !== cost) throw new Error("inconsistent probe ledger");
    if (stillEligible && !stillEligible()) return { ...result, status:"hold" as const, reason:"measurement permission ended",
      forecastTicks:null, need:undefined, pilots };
    return { ...result, pilots };
  }
  return { ...result, probes: attempts, pilots, cost };
}
