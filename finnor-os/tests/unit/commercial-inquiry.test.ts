import { expect, it } from "vitest";
import { commonAction, nominationPolicies } from "../../packages/epistemic-runtime/src/commercial-inquiry";
import { preliminaryBilateralFit, searchBilateralStructures } from "../../packages/epistemic-runtime/src/bilateral-mechanics";
import type { BilateralCompanyRecord, BilateralMandate } from "@finnor/shared-types";

it("requires one first move shared by the entire indistinguishable class", () => {
  const rows = ["AB", "BC", "AC"].map(history => ({ history, moves: [...history] }));
  for (const omitted of rows) expect(commonAction(rows.filter(r => r !== omitted)).move).toBeTruthy();
  expect(commonAction([...rows, { history: "redundant", moves: ["A", "B", "C"] }]))
    .toEqual({ move: null, conflict: ["AB", "BC", "AC"] });
  expect(commonAction(rows.map(r => ({ ...r, moves: r.moves.concat("hold-option") }))).move).toBe("hold-option");
});

const assignments = Array.from({ length: 128 }, (_, i) => i.toString(2).padStart(7, "0"));
const mismatch = (a: string, b: string) => [...a].filter((x, i) => x !== b[i]).length;
function domain(radius: number, pattern: string) {
  return assignments.filter(h => [mismatch(h, pattern), 7 - mismatch(h, pattern)].some(n => n <= radius));
}

it.each([[1, "0000000", 5, 4], [1, "1011001", 5, 4], [2, "0101101", 6, 5]] as const)(
  "replays every allocation at radius %i and centre %s without future information", (radius, centre, noAnswer, raw) => {
    const histories = domain(radius, centre);
    const policy = nominationPolicies([...histories].reverse());
    expect(policy.none[0]!.relief).toBe(noAnswer);
    expect(policy.raw.map(rows => Math.max(...rows.map(row => row.relief)))).toEqual(Array(7).fill(raw));
    expect(Math.max(...policy.binary.map(row => row.relief))).toBe(radius);
    for (const groups of [policy.none, ...policy.raw, policy.binary]) {
      expect(groups.flatMap(g => g.members).sort()).toEqual(histories);
      for (const branch of groups) {
        const collisions = (h: string) => [...h].filter((job, i) => job === branch.assignEarly[i]).length;
        expect(Math.max(...branch.members.map(collisions))).toBe(branch.relief);
        expect(collisions(branch.worst)).toBe(branch.relief);
        expect(Math.min(...assignments.map(free => Math.max(...branch.members.map(h => mismatch(h, free)))))).toBe(branch.relief);
      }
    }
  });

it("matches an equally informed exhaustive rival and rules out every other sufficient binary partition", () => {
  const histories = domain(1, "1010110");
  // Independent partition enumeration. Precompute the histories each real
  // assignment could deliver using one relief unit, and ignore label flips.
  const covers = assignments.map(y => histories.reduce((mask, h, i) =>
    mask | (mismatch(h, y) <= 1 ? 1 << i : 0), 0));
  const sufficient = (bits: number) => covers.some(mask => (bits & ~mask) === 0);
  const viable: number[] = [];
  for (let bits = 1; bits < 32768; bits++) if (sufficient(bits) && sufficient(65535 ^ bits)) viable.push(bits);
  const [first] = nominationPolicies(histories).binary;
  const discovered = first!.members.reduce((mask, h) => mask | (1 << histories.indexOf(h)), 0);
  expect(viable).toEqual([Math.min(discovered, discovered ^ 65535)]);
  expect(() => nominationPolicies(["11", "11"])).toThrow();
  expect(() => nominationPolicies(["010", "11"])).toThrow();
});

it("keeps future facts and owner objectives out of the worker's current mandate screen", () => {
  const now = "2026-09-01T00:00:00.000Z", future = "2026-09-01T00:00:00.100Z";
  const source = { exactFields: ["cash"], observedAt: now, effectiveAt: future };
  const company = { facts: { cash: "180" }, factSources: { cash: source },
    ownerObjectives: { majoritySaleConsidered: true, source } } as unknown as BilateralCompanyRecord;
  const mandate = { preliminaryPredicates: [{ field: "cash", id: "liquidity", operator: "GTE",
    expected: "100", maximumAgeMs: 1000 }] } as BilateralMandate;
  expect(preliminaryBilateralFit(mandate, company, now)[0]).toMatchObject({ status: "UNRESOLVED", evidence: null });
  expect(searchBilateralStructures(mandate, company, now)).toEqual([]);
  expect(preliminaryBilateralFit(mandate, company, future)[0]!.status).toBe("SUPPORTED");
  company.facts.cash = "99";
  expect(preliminaryBilateralFit(mandate, company, future)[0]!.status).toBe("CONTRADICTED");
});

it("checks histories beyond the first machine word and never drops the last contested lane", () => {
  const rows = assignments.concat();
  const policy = nominationPolicies(rows);
  expect(policy.binary.flatMap(b => b.members).sort()).toEqual(rows);
  expect(Math.max(...policy.binary.map(b => b.relief))).toBe(3);
  for (const branch of policy.binary) {
    expect(branch.members.every(h => mismatch(branch.free, h) <= 3)).toBe(true);
  }
});
