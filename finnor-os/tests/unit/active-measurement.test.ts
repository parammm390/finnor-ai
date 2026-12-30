import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { gzipSync as gzipOther } from "fflate";
import { expect, it } from "vitest";
import { runActiveTest, type ProbeCut } from "../../packages/orchestration/src/active-measurement";
import { minimumGzipBytes } from "../../packages/orchestration/src/deflate-floor";
import { designOperatingTest, evaluateOperatingTest, signGate, useAlternative,
  type CostBatch } from "../../packages/orchestration/src/operating-experiment";
import { designScreen, screenForReplication } from "../../packages/orchestration/src/research-screen";
import { discoveryPanel, prepareTransfers, testTransfers } from "../../packages/orchestration/src/transfer-measurement";

const terms = { id: "store", unit: "EUR", features: ["kind"], ticksPerUnit: 100, volume: 64, fixedCost: 50, materiality: 10 };
function sample(stage: number, selected = 16): CostBatch {
  return { instrument: "meter" + stage, operator: "local", error: 0, rows: Array.from({ length: 64 }, (_, i) => {
    const cheap = i < selected;
    const control = (cheap ? 800 : 5) + stage * 64 + i;
    return { id: stage + "." + i, x: [+cheap], control, alternative: control + (cheap ? -300 : 400), placebo: 0, intact: true };
  }) };
}
function cut(batch: CostBatch, calls: string[] = []): ProbeCut {
  const { rows, ...description } = batch;
  return { frame: { ...description, cases: rows.map(({ id, x, control }) => ({ id, x, control })) },
    meter: indices => indices.map(index => {
      const row = rows[index]!;
      calls.push(row.id);
      return { alternative: row.alternative, placebo: row.placebo, intact: row.intact };
    }) };
}
const free = { maxProbes: 128, probeCost: 0 };

it("counts the denominator, tests all routed originals and defeats even the best unseen rival", () => {
  const t = designOperatingTest(terms, sample(0))!;
  const calls: string[] = [], a = sample(1), b = sample(2);
  const result = runActiveTest(t, cut(a, calls), cut(b, calls), free);
  expect(result.status).toBe("supported");
  expect(result.panels.map(p => [p.wins, p.active, p.pairs])).toEqual([[16, 16, 64], [16, 16, 64]]);
  expect(result.forecastTicks).toBe(evaluateOperatingTest(t, a, b).forecastTicks);
  expect(result.forecastTicks).toBe("4450");
  expect(calls.length).toBeLessThan(128);
  expect(calls.length).toBe(result.probes);
  const paid = runActiveTest(t, cut(a), cut(b), { ...free, probeCost: 2, alreadySpent: 37 });
  expect(paid.forecastTicks).toBe(String(4450 - 37 - paid.probes * 2));
  const limited = runActiveTest(t, cut(a), cut(b), { maxProbes: 32, probeCost: 1 });
  expect(limited).toMatchObject({ status: "hold", forecastTicks: null, reason: "unresolved alternative within remaining budget" });
  for (const row of b.rows) row.alternative = row.control - 10;
  expect(runActiveTest(t, cut(a), cut(b), free)).toMatchObject({ status: "hold", reason: "unconditional switch is as good or better" });
});

it("requires fresh support before paying and leaves the failed original comparison unchanged", () => {
  const t = designOperatingTest(terms, sample(0))!;
  const calls: string[] = [], a = sample(1, 4), b = sample(2, 4);
  expect(runActiveTest(t, cut(a, calls), cut(b, calls), free)).toMatchObject({
    status: "hold", need: [2, 2], probes: 0, forecastTicks: null });
  expect(runActiveTest(t, cut(sample(3, 6)), cut(sample(4, 6)), free).status).toBe("supported");
  expect(evaluateOperatingTest(t, a, b)).toMatchObject({ status: "rejected", forecastTicks: null });
  for (const second of [sample(1), { ...b, instrument: t.history.instrument }])
    expect(runActiveTest(t, cut(a, calls), cut(second, calls), free).status).toBe("hold");
  expect(runActiveTest(t, cut(sample(1), calls), cut(sample(2), calls), { ...free, displacedTicks: 100000n }).status).toBe("hold");
  expect(runActiveTest(t, cut(sample(1), calls), cut(sample(2), calls), { ...free, probeCost: 1000 }).status).toBe("hold");
  expect(calls).toEqual([]);
});

it("charges the full request on a partial or interrupted attempt and never retries the meter", () => {
  const t = designOperatingTest(terms, sample(0))!;
  for (const fail of [false, true]) {
    const a = cut(sample(1));
    let requests = 0;
    a.meter = () => {
      requests++;
      if (fail) throw new Error("interrupted");
      return [];
    };
    expect(runActiveTest(t, a, cut(sample(2)), { ...free, probeCost: 3, alreadySpent: 11 }))
      .toMatchObject({ status: "hold", cost: "59", probes: 16, forecastTicks: null });
    expect(requests).toBe(1);
  }
});

function archive() {
  const files = Array.from({ length: 128 }, (_, i) => Buffer.concat(Array.from({ length: 14 }, (_, j) =>
    createHash("sha256").update(JSON.stringify([i + 7, i % 2 ? j : 0])).digest())).subarray(0, 245 + i).toString("base64"));
  return prepareTransfers({ schema: "finnor.transfer-costs.v1", workInputId: "04138a7e-c980-4310-b50b-d0255cbd9da0",
    unit: "EUR", ticksPerUnit: 100, opportunity: "store", volume: 10000, byteCharge: 3, conversionCharge: 130,
    fixedCost: 25, materiality: 50, probeCharge: 7, files })!;
}

it("can reject a false pilot consensus when one unprobed selected output is damaged", () => {
  const plan = archive(), [train, a, b] = plan.panels;
  const history = discoveryPanel(plan)!;
  train!.meter = () => { throw new Error("history must not be remeasured") };
  expect(discoveryPanel(plan, history.receipt)).toEqual(history);
  expect(discoveryPanel(plan, "18,19")).toBeNull();
  const screen = designScreen(plan.terms, history.measurements)!;
  const used = new Set<number>(), encode = b!.meter;
  b!.meter = indices => { indices.forEach(i => used.add(i)); return encode(indices) };
  const pilot = screenForReplication(screen, a!, b!, { ...free, probeCost: 7, reservedCost: 112n });
  expect(pilot.status).toBe("request_verification");
  expect(pilot).not.toHaveProperty("forecastTicks");
  const target = b!.frame.cases.findIndex((r, i) => !used.has(i) && useAlternative(screen.test.rule, r.x));
  expect(target).toBeGreaterThanOrEqual(0);
  const reads: number[] = [];
  b!.meter = indices => {
    reads.push(...indices);
    return encode(indices).map((row, i) => indices[i] === target ? { ...row, intact: false } : row);
  };
  const result = testTransfers(plan, screen, 112, 0n);
  expect(result).toMatchObject({ status: "hold", reason: "output mismatch", forecastTicks: null });
  expect(result.cost).toBe(String(112 + 7 * result.probes));
  expect(reads).toContain(target);
  expect(reads.length).toBe(new Set(reads).size);
  b!.meter = () => { throw new Error("lost pilot") };
  const failed = testTransfers(plan, screen, 112, 0n);
  expect(failed.status).toBe("hold");
  expect(failed.cost).toBe(String(112 + 7 * failed.probes));
  expect(failed.probes).toBeGreaterThan(0);
});

it("bounds stored, fixed, dynamic and overlapping-copy bytes across independent codecs", () => {
  for (const length of [1, 2, 3, 63, 128, 255, 512, 513, 12288]) {
    for (const alphabet of [1, 3, 17, 256]) {
      const source = Buffer.concat(Array.from({ length: Math.ceil(length / 32) }, (_, i) =>
        createHash("sha256").update(String(i)).digest())).subarray(0, length).map(n => n % alphabet);
      const floor = minimumGzipBytes(source);
      for (const level of [0, 1, 6, 9] as const) {
        expect(floor).toBeLessThanOrEqual(gzipSync(source, { level }).length);
        expect(floor).toBeLessThanOrEqual(gzipOther(source, { level, mtime: 0 }).length);
      }
    }
  }
  expect(minimumGzipBytes(Uint8Array.from({ length: 192 }, (_, i) => i))).toBeGreaterThan(180);
});

it("preserves the exact sign boundary and matches exhaustive economic decisions on changing originals", () => {
  for (const n of [6, 15, 96, 255, 1024]) {
    let coefficient = 1n, tail = 1n << BigInt(n);
    for (let wins = 0; wins <= n; wins++) {
      for (const d of [40, 160, 640])
        expect(signGate(wins, n, d)).toBe(tail * BigInt(d) <= (1n << BigInt(n)));
      tail -= coefficient;
      coefficient = coefficient * BigInt(n - wins) / BigInt(wins + 1);
    }
  }
  let state = 44023;
  const random = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 2 ** 32;
  const t = designOperatingTest(terms, sample(0))!;
  for (let i = 0; i < 80; i++) {
    const a = sample(1), b = sample(2);
    for (const batch of [a, b]) for (const row of batch.rows) {
      if (random() < 0.1) row.alternative = row.control + 10;
      if (random() < 0.01) row.intact = false;
      row.placebo = Math.floor(18 * random()) - 4;
    }
    expect(runActiveTest(t, cut(a), cut(b), free).forecastTicks).toBe(evaluateOperatingTest(t, a, b).forecastTicks);
  }
});

it("challenges a nominal universal rule when its domain leaves even one original out", () => {
  const t = designOperatingTest(terms, sample(0, 64))!;
  expect(t.rule.cuts).toEqual([]);
  const a = sample(1, 64), b = sample(2, 64);
  b.rows[33]!.x = [2];
  expect(useAlternative(t.rule, [2])).toBe(false);
  expect(runActiveTest(t, cut(a), cut(b), free)).toMatchObject({
    status: "hold", reason: "unconditional switch is as good or better", forecastTicks: null });
  expect(evaluateOperatingTest(t, a, b).forecastTicks).toBeNull();
  b.rows[33]!.alternative = b.rows[33]!.control + 1;
  expect(runActiveTest(t, cut(a), cut(b), free).status).toBe("supported");
});

it("does not make a selective rule win by erasing a rival's repeated positive outcome", () => {
  const test = designOperatingTest(terms, sample(0))!;
  const fresh = (stage: number) => {
    const b = sample(stage);
    for (const r of b.rows.slice(16)) r.alternative = r.control + 6;
    for (const r of b.rows.slice(16,18)) {
      r.control = 700 + stage;
      r.alternative = r.control - 200;
    }
    // Even if a copy gets no independent vote, its economic value cannot
    // simply vanish from the competitor. Outside gain is 400 - 46*6.
    return b;
  };
  const a = fresh(3), b = fresh(4);
  expect(evaluateOperatingTest(test, a, b).forecastTicks).toBeNull();
  expect(runActiveTest(test, cut(a), cut(b), free).forecastTicks).toBeNull();
});

it("stops buying measurements when permission ends between probes, charging only attempted work", () => {
  const plan = archive();
  const history = discoveryPanel(plan)!;
  const screen = designScreen(plan.terms,history.measurements)!;
  let sent = 0;
  for (const panel of plan.panels.slice(1)) {
    const meter = panel.meter;
    panel.meter = indices => { sent += indices.length; return meter(indices) };
  }
  const result = testTransfers(plan,screen,112,0n,() => sent === 0);
  expect(sent).toBe(1);
  expect(result).toMatchObject({status:"hold",probes:1,cost:"119",forecastTicks:null});
});
