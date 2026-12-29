import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { designOperatingTest, evaluateOperatingTest, useAlternative } from "../../packages/orchestration/src/operating-experiment";
import { measureTransfers } from "../../packages/orchestration/src/transfer-measurement";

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
