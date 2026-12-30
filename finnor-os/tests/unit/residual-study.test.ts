import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { extendFilter, validFilter } from "../../packages/capability-evolution/src/residual-program";
import { measureFilter } from "../../packages/capability-evolution/src/residual-verifier";
import { discoveryPanel, prepareTransfers, separateArchives } from "../../packages/orchestration/src/transfer-measurement";
import { proposeReplacement, challengeReplacement, uniformLoss } from "../../packages/orchestration/src/residual-study";
import { designScreen } from "../../packages/orchestration/src/research-screen";
import { readings, secondArchive, framedReadings } from "../fixtures/stream-readings";

function setup(bytes = readings()) {
  const t = prepareTransfers({ schema: "finnor.transfer-costs.v1", workInputId: randomUUID(), opportunity: "archive",
    unit: "USD", ticksPerUnit: 100, volume: 1000, fixedCost: 500, materiality: 100, byteCharge: 2,
    conversionCharge: 70, probeCharge: 1, files: bytes.map(b => b.toString("base64")) })!;
  const pilot = discoveryPanel(t)!.measurements;
  const result = proposeReplacement(t, pilot, 1);
  return { t, pilot, result, budget: { spent: BigInt(t.discovery.length + result.probes), displaced: 439000n, cutoff: Infinity } };
}

it("discovers a second dependency after the first, charges deletions and beats a fresh restart on unseen runs", () => {
  const { t, pilot, result, budget } = setup();
  expect(designScreen(t.terms, pilot, 1)?.test.viable).toBe(false);
  const { receipt, test } = result.winner!;
  expect(proposeReplacement(t, pilot, 1, JSON.stringify(receipt))).toEqual(result);
  expect(result.probes).toBe(receipt.trials * t.discovery.length);
  const paid = challengeReplacement(t, test, receipt.code, budget);
  expect(paid.net!).toBeGreaterThan(budget.displaced);
  expect(paid.cost).toBe(budget.spent + 96n);
  expect(paid.attempts).toBe(96);
  const raw = readings(11, 3, 7, 10459);
  const restart = extendFilter(raw.slice(0, 8))!.program!;
  const later = raw.slice(8);
  const total = (p: typeof receipt.code) => later.reduce((s,b) => s +
    2 * measureFilter(p, b, true) + 70 * (p.length + 1), 0);
  const control = later.reduce((s,b) => s + 2 * b.length, 0);
  const price = total(receipt.code);
  expect(receipt.code.length).toBeGreaterThan(1);
  for (const removed of receipt.code.keys()) {
    expect(total(receipt.code.filter((_,i) => i !== removed))).toBeGreaterThan(price);
  }
  const fresh = total(restart.map(([d,w]) => [d,w]));
  expect((control - fresh) * 1000 / later.length).toBeLessThan(Number(budget.displaced));
  expect((control - price) * 1000 / later.length).toBeGreaterThan(Number(budget.displaced));
});

it("changes the executable on different mechanics and declines noise, short frames and forged instructions", () => {
  const a = setup(readings(18,5,5)).result.winner!;
  const b = setup(readings(41,141,9)).result.winner!;
  expect(a.receipt.code).not.toEqual(b.receipt.code);
  const unrelated = readings(2,4,1).map((v,j) => {
    let state = j + 41;
    return v.map(() => (state = state * 16807 % 2147483647) % 256);
  });
  expect(setup(unrelated.map(x => Buffer.from(x))).result.winner).toBeUndefined();
  expect(extendFilter([Buffer.from([1])])).toBeNull();
  for (const payload of [[], [[0,1]], [[1,-1]], [[1,257]], [[1,2,"promote"]], [[1,2],[3,4],[5,6],[7,8]],
    { code: [[1,1]], gate: true, price: 0 }]) expect(validFilter(payload)).toBe(false);
});

it("stops before measuring expired or uneconomic work and fails closed on an interrupted receiver", () => {
  const { t, pilot, result, budget } = setup();
  const { test, receipt } = result.winner!;
  for (const changed of [{ ...receipt, grade: "pass" }, { ...receipt, code: [[1,0]] }, { ...receipt, lengths: [] }])
    expect(proposeReplacement(t, pilot, 1, JSON.stringify(changed)).winner).toBeUndefined();
  for (const overrides of [{ cutoff: 0 }, { spent: 100000000n }, { displaced: 100000000n }]) {
    expect(challengeReplacement(t, test, receipt.code, { ...budget, ...overrides })).toMatchObject({ net: null, attempts: 0 });
  }
  t.panels[2]!.meter = () => { throw Error("no confirmation") };
  expect(challengeReplacement(t, test, receipt.code, budget)).toMatchObject({
    net: null, attempts: 49, cost: budget.spent + 49n });
});

it("lets the second instrument veto the discovery and keeps every observation in the bill", () => {
  const { t, result, budget } = setup();
  const { test, receipt } = result.winner!;
  const panel = t.panels[2]!;
  const other = readings(17, 121, 11, 9121);
  panel.original = i => other[i]!;
  expect(challengeReplacement(t, test, receipt.code, budget)).toMatchObject({
    net: null, attempts: 96, cost: budget.spent + 96n });
});

it("rejects relabelled and lightly edited copies before approving a second use", () => {
  const { t } = setup();
  const docs = readings();
  for (const b of docs) b[0] = b[0]! ^ 77;
  expect(separateArchives(t, setup().t)).toBe(false);
  expect(separateArchives(t, setup(docs).t)).toBe(false);
  expect(separateArchives(t, setup(secondArchive()).t)).toBe(true);
});

it("inherits only a checked program and defeats a cold restart on a different loss", () => {
  const earlier = setup().result.winner!;
  const { t, pilot, result } = setup(secondArchive());
  expect(result.winner).toBeUndefined();
  const inherited = earlier.receipt.code;
  const successor = proposeReplacement(t, pilot, 1, undefined, inherited);
  const { test, receipt } = successor.winner!;
  expect(receipt.code.length).toBe(inherited.length + 1);
  expect(challengeReplacement(t, test, receipt.code, { spent: BigInt(16 + successor.probes),
    displaced: 29000n, cutoff: Infinity }).net!).toBeGreaterThan(29000n);
  const other = setup(readings(18, 5, 5)).result.winner!.receipt.code;
  expect(proposeReplacement(t, pilot, 1, undefined, other).winner).toBeUndefined();
  expect(proposeReplacement(t, pilot, 1)).toEqual(result);
});

it("treats identical losses on different originals as a question and never credits a repeated gain", () => {
  for (const wide of [false, true]) {
    const { t, pilot, result } = setup(framedReadings(wide));
    expect(designScreen(t.terms, pilot)).toBeNull();
    expect(uniformLoss(t, pilot)).toEqual(pilot);
    for (const edit of [{ intact: false }, { alternative: pilot.rows[0]!.control },
      { id: pilot.rows[0]!.id }, { placebo: 1 }, { x: [2] }]) {
      expect(uniformLoss(t, { ...pilot, rows: pilot.rows.map(r => ({ ...r, ...edit })) })).toBeNull();
    }
    const { test, receipt } = result.winner!;
    const outcome = challengeReplacement(t, test, receipt.code, {
      spent: BigInt(t.discovery.length + result.probes), displaced: 29000n, cutoff: Infinity,
    });
    expect(outcome.attempts).toBe(96);
    if (wide) expect(outcome.net!).toBeGreaterThan(29000n);
    else {
      expect(outcome.net).toBeNull();
      expect(outcome.reason).toContain("insufficient positive signs");
    }
  }
});
