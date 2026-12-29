import { createHash } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { learnMargin, replayMargin } from "../../packages/orchestration/src/margin-learning";
import { deriveMargin, drainIdleInterpreters, predictMargin } from "../../packages/capability-evolution/src/search-process";
import { designOperatingTest, evaluateOperatingTest, marginValue, useAlternative, type CostBatch } from "../../packages/orchestration/src/operating-experiment";
import { measureTransfers } from "../../packages/orchestration/src/transfer-measurement";

afterAll(drainIdleInterpreters);

const terms = { id: "batch", unit: "EUR", features: ["length"], ticksPerUnit: 100, volume: 32,
  fixedCost: 50, materiality: 5 };
function sample(stage: number, gain = 10, placebo = 0, error = 0) {
  return { instrument: stage === 2 ? "counterB" : "counterA", operator: "one", error,
    rows: Array.from({ length: 32 }, (_, i) => {
      const control = 1000 + stage * 100 + i;
      return { id: stage + "-" + i, x: [i], control, alternative: control - gain, placebo, intact: true };
    }) };
}

it("limits a projection to actual charges even when an incorrect drift adjustment would create a gain", () => {
  const test = designOperatingTest(terms, sample(0))!;
  expect(evaluateOperatingTest(test, sample(1), sample(2))).toMatchObject({
    status: "supported", forecastTicks: "260", distinctOperatorLabels: false });
  for (const limits of [[-4, -30, 1], [15, 15, 0], [10, 0, 3], [0, 0, 0]]) {
    expect(evaluateOperatingTest(test, sample(1), sample(2, ...limits))).toMatchObject({ status: "rejected", forecastTicks: null });
  }
  const quality = sample(2);
  quality.rows[4]!.intact = false;
  expect(evaluateOperatingTest(test, sample(1), quality)).toMatchObject({ status: "rejected", reason: "output mismatch" });
  expect(designOperatingTest({ ...terms, fixedCost: 400 }, sample(0))?.viable).toBe(false);
  expect(useAlternative(test.rule, [])).toBe(false);
  expect(useAlternative(test.rule, [999])).toBe(false);
  expect(useAlternative(test.rule, [12])).toBe(true);
});

it("does not count a renamed log, a repeated meter or a single jackpot as a replication", () => {
  const test = designOperatingTest(terms, sample(0))!;
  const a = sample(1), b = sample(2);
  expect(evaluateOperatingTest(test, a, { ...b, instrument: a.instrument }).status).toBe("hold");
  expect(evaluateOperatingTest(test, a, { ...b, rows: a.rows.map((r, i) => ({ ...r, id: "copy" + i })) }).status).toBe("hold");
  expect(evaluateOperatingTest(test, a, { ...b, rows: b.rows.map((r, i) => ({ ...r, id: a.rows[i]!.id })) }).status).toBe("hold");
  expect(designOperatingTest(terms, { ...a, rows: a.rows.map(r => ({ ...a.rows[0], id: r.id })) })).toBeNull();
  const rare = sample(2, 1);
  rare.rows[0]!.alternative = 0;
  expect(evaluateOperatingTest(test, a, rare)).toMatchObject({ status: "rejected", reason: "below materiality after costs" });
});

it("corrects the sign threshold for the reserved comparisons and keeps every loss", () => {
  // P(X >= 23 of 32) = 43081973/2^32, between .05/8 and .05/2.
  const b = sample(2);
  for (const r of b.rows.slice(0, 9)) r.alternative = r.control + 1;
  expect(evaluateOperatingTest(designOperatingTest(terms, sample(0))!, sample(1), b).status).toBe("supported");
  expect(evaluateOperatingTest(designOperatingTest(terms, sample(0), 4)!, sample(1), b)).toMatchObject({
    status: "rejected", replication: { wins: 23, active: 32, failure: "insufficient positive signs" } });
});

it("infers different switch points by operating class, withholds an unseen class and survives a denomination change", () => {
  const make = (stage: number, factor: number) => {
    const s = sample(stage);
    s.rows = Array.from({ length: 96 }, (_, i) => {
      const kind = i % 3, size = Math.floor(i / 3), control = 3000 + 1000 * stage + i;
      return { id: stage + "." + i, x: [kind, size], control: factor * control,
        alternative: factor * (control + (size >= [8, 20, 12][kind]! ? -15 : 20)), intact: true, placebo: 0 };
    });
    return s;
  };
  for (const factor of [1, 1000]) {
    const test = designOperatingTest({ ...terms, volume: 96, features: ["class", "size"],
      ticksPerUnit: 100 * factor, fixedCost: 50 * factor, materiality: 5 * factor }, make(0, factor))!;
    expect(useAlternative(test.rule, [0, 11])).toBe(true);
    expect(useAlternative(test.rule, [1, 11])).toBe(false);
    expect(useAlternative(test.rule, [2, 11])).toBe(false);
    expect(useAlternative(test.rule, [3, 28])).toBe(false);
    expect(evaluateOperatingTest(test, make(1, factor), make(2, factor))).toMatchObject({
      forecastTicks: String((55 * 15 - 50) * factor), status: "supported" });
  }
});

it("meters untouched payloads, holds out disjoint material, cross-decodes and respects tariff reversals", () => {
  const input = { ...terms, schema: "finnor.transfer-costs.v1", workInputId: "552b8368-8001-4f62-b18b-6b81dbdbdc1a",
    opportunity: "cache", byteCharge: 2, conversionCharge: 70, files: Array.from({ length: 128 }, (_, i) =>
      Buffer.concat(Array.from({ length: 12 }, (_, j) =>
        createHash("sha256").update(JSON.stringify([i, i % 2 ? j : 0])).digest())).subarray(0, 220 + i).toString("base64")) };
  const { features: _, id: __, ...originals } = input;
  const train = measureTransfers(originals, 0)!;
  const test = designOperatingTest(train.terms, train.measurements)!;
  const val = measureTransfers(originals, 1)!, rep = measureTransfers(originals, 2)!;
  expect(train.measurements.rows).toHaveLength(64);
  expect(val.measurements.rows).toHaveLength(32);
  expect(rep.measurements.rows).toHaveLength(32);
  expect(evaluateOperatingTest(test, val.measurements, rep.measurements)).toMatchObject({ status: "supported" });
  const expensive = measureTransfers({ ...originals, conversionCharge: 10000 }, 0)!;
  expect(designOperatingTest(expensive.terms, expensive.measurements)!.viable).toBe(false);
  expect(measureTransfers({ ...originals, files: originals.files.map(() => originals.files[0]) }, 0)).toBeNull();
  expect(measureTransfers({ ...originals, answer: "select" }, 0)).toBeNull();
});

it("counts sparse billing ties conservatively and requires joint support", () => {
  const make = (stage: number) => {
    const b = sample(stage);
    b.rows.forEach((r, i) => { r.x = [i % 2, i % 2] });
    b.rows[2] = { ...b.rows[0]!, id: b.rows[2]!.id };
    return b;
  };
  const t = designOperatingTest({ ...terms, features: ["tier", "class"] }, make(0))!;
  expect(useAlternative(t.rule, [1, 1])).toBe(true);
  expect(useAlternative(t.rule, [1, 0])).toBe(false);
  expect(evaluateOperatingTest(t, make(1), make(2))).toMatchObject({
    status: "supported", forecastTicks: "250", replication: { repeated: 1, wins: 31, active: 32 } });
  const changed = make(2);
  for (const row of changed.rows) row.x[1] = 1 - row.x[0]!;
  expect(evaluateOperatingTest(t, make(1), changed)).toMatchObject({ status: "rejected", replication: { active: 0 } });
});

it("uses the direct comparison for a discrete exception and requires every selected setting to replicate", () => {
  const make = (stage: number) => {
    const s = sample(stage);
    s.rows.forEach((r, i) => {
      const zone = i % 8;
      r.x = [zone];
      r.alternative = r.control + (zone % 2 ? -20 : 12);
    });
    return s;
  };
  const t = designOperatingTest({ ...terms, features: ["zone"] }, make(0))!;
  expect(t.rule.lookup).toEqual(["1", "3", "5", "7"]);
  expect(evaluateOperatingTest(t, make(1), make(2))).toMatchObject({ status: "supported", forecastTicks: "250" });
  const regression = make(2);
  regression.rows[5]!.alternative = regression.rows[5]!.control + 70;
  expect(evaluateOperatingTest(t, make(1), regression)).toMatchObject({
    status: "rejected", reason: "unconfirmed operating context" });
});

it("keeps a pointwise decision when all settings repeat, regardless of the order of nominal codes", () => {
  const make = (stage: number) => {
    const s = sample(stage);
    s.rows = Array.from({ length: 120 }, (_, i) => {
      const batch = i % 30;
      const control = 1000 + stage * 200 + i;
      return { id: stage + "." + i, x: [900000000000 - batch * 173], control,
        alternative: control + (batch % 3 === 0 ? 60 : -10), intact: true, placebo: 0 };
    });
    return s;
  };
  const t = designOperatingTest({ ...terms, volume: 120 }, make(0))!;
  expect(t.rule.lookup).toHaveLength(20);
  expect(useAlternative(t.rule, [899999999999])).toBe(false);
  expect(evaluateOperatingTest(t, make(1), make(2))).toMatchObject({ status: "supported", forecastTicks: "740" });
});

const envelope = { ...terms, features: ["a", "b", "c", "d"], ticksPerUnit: 1, fixedCost: 1200, volume: 96, materiality: 100 };
const until = () => Date.now() + 1500;
function charges(period: number, nested = false): CostBatch {
  let seed = 1931 + 33 * period;
  const value = () => (seed = seed * 16807 % 2147483647) % 23 + 3;
  return { operator: "o" + period, instrument: "meter" + period, error: 0,
    rows: Array.from({ length: 96 }, (_, i) => {
      const a = value(), b = value(), c = value(), d = value();
      const control = 100000 * (period + 1) + i;
      const delta = a * b - c * d - 30;
      return { x: [a,b,c,d], control, alternative: control - (nested ? delta * (c - d) - 100 : delta),
        id: period + "-" + i, placebo: 0, intact: true };
    }) };
}

it("separates unseen jobs across a moving boundary and measures what each inherited operation bought", async () => {
  const history = charges(0), first = charges(1), second = charges(2);
  const base = designOperatingTest(envelope, history)!;
  expect(BigInt(base.predicted) - BigInt(envelope.fixedCost)).toBe(2922n);
  expect(evaluateOperatingTest(base, first, second)).toMatchObject({ forecastTicks: "3518" });
  const learned = await learnMargin(base, history, until());
  const m = learned.rule.margin!;
  expect(m).toMatchObject({ misses: 19, firstMiss: 8, regret: "882", parent: null });
  expect(await replayMargin(m, [first, second], until())).toBe(true);
  expect(evaluateOperatingTest(learned, first, second)).toMatchObject({ forecastTicks: "5188",
    validation: { comparison: { changed: 16, better: 16, lift: "1186" } },
    replication: { comparison: { changed: 24, better: 24, lift: "1573" } } });
  expect(useAlternative(learned.rule, [26, 25, 3, 3])).toBe(false);

  // The same observations without the previous operand cannot identify
  // the second response surface. An unrelated prior is also insufficient.
  const follow = charges(3, true), left = charges(4, true), right = charges(5, true);
  const old = designOperatingTest(envelope, follow, 2)!;
  expect(await learnMargin(old, follow, until())).toEqual(old);
  expect(evaluateOperatingTest(old, left, right)).toMatchObject({ forecastTicks: null });
  expect(await learnMargin(old, follow, until(), { origin: "other", program: { scale: 1, terms: [[2,1,1]] } })).toEqual(old);
  const next = await learnMargin(old, follow, until(), { origin: "local", program: m.program });
  expect(next.rule.margin?.inheritedFrom).toBe("local");
  expect(evaluateOperatingTest(next, left, right)).toMatchObject({ status: "supported", forecastTicks: "34047" });
  const ablated = structuredClone(next);
  ablated.rule.margin!.parent!.terms.pop();
  expect(evaluateOperatingTest(ablated, left, right)).toMatchObject({ forecastTicks: null });
  for (const r of [...left.rows, ...right.rows]) expect(useAlternative(next.rule, r.x)).toBe(r.control > r.alternative);
});

it("keeps late losses, hears contradictions even on skipped jobs, and refuses a contaminated or incomplete replay", async () => {
  const history = charges(0), a = charges(1), b = charges(2);
  const base = designOperatingTest(envelope, history)!;
  const test = await learnMargin(base, history, until());
  const skipped = b.rows.find(r => !useAlternative(test.rule, r.x))!;
  skipped.alternative++;
  expect(evaluateOperatingTest(test, a, b)).toMatchObject({ reason: "predicted margin contradicted", forecastTicks: null });
  skipped.alternative--;
  const routed = b.rows.find(r => useAlternative(test.rule, r.x))!;
  routed.intact = false;
  expect(evaluateOperatingTest(test, a, b)).toMatchObject({ reason: "output mismatch", forecastTicks: null });
  expect(evaluateOperatingTest(test, a, { ...a, instrument: "copy" }).status).toBe("hold");
  expect(evaluateOperatingTest(test, a, null).status).toBe("hold");
  expect(await replayMargin(test.rule.margin!, [a,b], 0)).toBe(false);
  expect(await learnMargin(base, history, 0)).toEqual(base);
  const noise = charges(0);
  noise.rows[67]!.alternative++;
  expect((await learnMargin(designOperatingTest(envelope, noise)!, noise, until())).rule.margin).toBeUndefined();
  const shuffled = structuredClone(history);
  shuffled.rows.reverse();
  shuffled.rows.forEach((r, i) => r.id = "opaque" + i);
  const other = designOperatingTest({ ...envelope, features: ["w", "u", "y", "z"] }, shuffled)!;
  expect((await learnMargin(other, shuffled, until())).rule.margin?.program).toEqual(test.rule.margin!.program);
});

it("checks both integer interpreters, protects the verifier and rejects nonidentifiable responses", async () => {
  const vectors = Array.from({ length: 48 }, (_, i) => [i,i,2*i]);
  expect((await deriveMargin(vectors, null, until())).program).toBeNull();
  expect((await deriveMargin(vectors.map(([a]) => [a!, a! * (a! + 1) / 2]), null, until())).program)
    .toEqual({ scale: 2, terms: [[1,0,1],[1,1,1]] });
  const bad = { scale: 1, terms: [[1,0,1]] as [number,number,number][] };
  for (const key of ["release", "budget", "cases", "objective", "authority", "grader", "code"]) {
    await expect(predictMargin([[1]], { ...bad, [key]: true }, null, until())).rejects.toThrow();
  }
  await expect(predictMargin([[1]], { scale: 1, terms: [[1,1,2]] }, null, until())).rejects.toThrow();
  const h = charges(0);
  const m = (await learnMargin(designOperatingTest(envelope, h)!, h, until())).rule.margin!;
  const x = [1e12, 1e12 - 2, 1e12 - 1, 1e12 - 1];
  expect(marginValue(m, x)).toEqual({ numerator: -31n, denominator: 1n });
  expect(await predictMargin([x], m.program, null, until())).toBe("-");
});


it("scores a rare change across every bounded replay frame and includes the last correction", async () => {
  const history = charges(0);
  const base = designOperatingTest(envelope, history)!;
  const t = await learnMargin(base, history, until());
  const panel = (n: number) => ({ ...charges(n), rows: Array.from({ length: 8 }, (_, i) => charges(n+i).rows).flat() });
  const a = panel(10), b = panel(20);
  expect(await replayMargin(t.rule.margin!, [a, b], until())).toBe(true);
  expect(evaluateOperatingTest(t, a, b)).toMatchObject({ status: "supported", replication: { pairs: 768 } });
  b.rows.at(-1)!.alternative++;
  expect(evaluateOperatingTest(t, a, b)).toMatchObject({ status: "rejected", replication: { comparison: { errors: 1 } } });
  expect(designOperatingTest(envelope, a)).toBeNull();
  expect(evaluateOperatingTest(base, a, b).status).toBe("hold");
  b.rows.push(charges(30).rows[0]!);
  expect(evaluateOperatingTest(t, a, b).status).toBe("hold");
});

it("gives no replication credit to the same comparison rebilled under other identifiers", async () => {
  const history = charges(0), a = charges(1);
  const t = await learnMargin(designOperatingTest(envelope, history)!, history, until());
  const b = charges(2);
  b.rows = a.rows.map((r, i) => ({
    ...r, id: "new-" + i, control: r.control + i + 1, alternative: r.alternative + i + 1,
  }));
  expect(evaluateOperatingTest(t, a, b)).toMatchObject({ status: "hold", reason: "no new measurements" });
  b.rows = charges(2).rows;
  a.rows = history.rows.map((r, i) => ({
    ...r, id: "other-" + i, control: r.control - 1, alternative: r.alternative - 1,
  }));
  expect(evaluateOperatingTest(t, a, b)).toMatchObject({ status: "hold", reason: "no new measurements" });
});

it("retires a correct old formula when a cheaper control removes the opportunity", async () => {
  const history = charges(0);
  const prior = await learnMargin(designOperatingTest(envelope, history)!, history, until());
  const repriced = (period: number) => {
    const batch = charges(period);
    for (const row of batch.rows) row.control = Math.ceil(row.control / 8);
    return batch;
  };
  const a = repriced(1), b = repriced(2);
  expect(await replayMargin(prior.rule.margin!, [a, b], until())).toBe(true);
  expect(evaluateOperatingTest(prior, a, b)).toMatchObject({ status: "rejected", forecastTicks: null,
    validation: { wins: 0, comparison: { errors: 96 } }, replication: { wins: 0, comparison: { errors: 96 } } });
  const next = repriced(0);
  const fallback = designOperatingTest(envelope, next)!;
  expect(fallback.viable).toBe(false);
  expect(await learnMargin(fallback, next, until(), { origin: "old", program: prior.rule.margin!.program })).toEqual(fallback);
});
