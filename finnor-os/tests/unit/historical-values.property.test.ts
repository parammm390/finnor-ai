import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareKeysetPositions, decodeKeysetCursor, encodeKeysetCursor,
  InvalidKeysetCursorError, parseExactInstant,
} from "../../packages/db/keyset";
import { canonicalSerialize, decimal, semanticHash } from "@finnor/underwriting";
import { parseA1, translateFormula } from "../../packages/spreadsheet-ir/src/formula";

const utcDay = fc.date({ min: new Date("0001-01-01T00:00:00Z"), max: new Date("9999-12-31T23:59:59Z"), noInvalidDate: true });
const fraction = fc.integer({ min: 0, max: 999_999 });
const uuid = fc.uuid({ version: 4 });
const stamp = (date: Date, subsecond: number) => date.toISOString().slice(0, 19) + "." + String(subsecond).padStart(6, "0") + "Z";

describe("historical data boundaries", () => {
  // Regression: d83d9b9f 7a534862 08d50627
  it("preserves all six timestamp digits and the UUID tiebreak across a cursor round trip", () => {
    fc.assert(fc.property(utcDay, fraction, fraction, uuid, uuid, (day, a, b, id1, id2) => {
      const left = { at: parseExactInstant(stamp(day, a))!, id: id1 };
      const right = { at: parseExactInstant(stamp(day, b))!, id: id2.toUpperCase() };
      expect(left.at).toBe(stamp(day, a));
      expect(right.at).toBe(stamp(day, b));
      for (const position of [left, right]) {
        expect(decodeKeysetCursor(encodeKeysetCursor(position, { filter: "pending" }))).toEqual({ v: 1, filter: "pending", ...position });
      }
      const byUuid = id1 < id2 ? -1 : id1 > id2 ? 1 : 0;
      expect(compareKeysetPositions(left, right)).toBe(Math.sign(a - b) || byUuid);
      expect(compareKeysetPositions(left, { ...left, id: id1.toUpperCase() })).toBe(0);
    }), { numRuns: 200, examples: [[new Date("2024-02-29"), 100, 101, "aaaa0000-1111-4000-8000-000000000001", "aaaa0000-1111-4000-8000-000000000002"]] });
  });

  // Regression: 7a534862
  it("accepts exactly the calendar days PostgreSQL can seek within a four-digit AD year", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 9999 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 28, max: 32 }), fraction,
      (year, month, day, micros) => {
        const leap = year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0);
        const last = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
        const value = [String(year).padStart(4, "0"), String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-")
          + "T00:00:00." + String(micros).padStart(6, "0") + "Z";
        expect(parseExactInstant(value)).toBe(day <= last ? value : null);
        if (day > last) {
          const raw = Buffer.from(JSON.stringify({ v: 1, at: value, id: "00000000-0000-4000-8000-000000000001" })).toString("base64url");
          expect(() => decodeKeysetCursor(raw)).toThrow(InvalidKeysetCursorError);
        }
      }), { numRuns: 200, examples: [[1900, 2, 29, 1], [2000, 2, 29, 999999], [4, 2, 29, 0], [2026, 4, 31, 0]] });
    expect(parseExactInstant("0000-01-01T00:00:00.000000Z")).toBeNull();
    expect(parseExactInstant("2026-01-01T24:00:00.000000Z")).toBeNull();
  });

  // Regression: 6f0288fb
  it("equivalent decimal spellings agree on the value and both exponent limits", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 9 }), fc.integer({ min: -105, max: 105 }), fc.integer({ min: 0, max: 12 }), fc.boolean(),
      (digit, exponent, padding, negative) => {
        const sign = negative ? "-" : "";
        const spellings = [sign + digit + "e" + exponent, sign + digit + "0".repeat(padding) + "e" + (exponent - padding),
          sign + "0." + "0".repeat(padding) + digit + "e" + (exponent + padding + 1)];
        const expected = sign + (exponent < 0 ? "0." + "0".repeat(-exponent - 1) + digit : digit + "0".repeat(exponent));
        for (const input of spellings) {
          if (Math.abs(exponent) <= 100) expect(decimal(input)).toBe(expected);
          else expect(() => decimal(input)).toThrow(expect.objectContaining({ code: "DECIMAL_LIMIT" }));
        }
      }), { numRuns: 250, examples: [[1, -101, 1, false], [1, -100, 10, true], [1, 100, 10, false], [1, 101, 1, false]] });
  });

  // Regression: 6f0288fb
  it("canonical JSON preserves every own data key through reordering and shared subtrees", () => {
    const scalar = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null));
    fc.assert(fc.property(fc.dictionary(fc.string({ maxLength: 10 }), fc.oneof(scalar, fc.array(scalar, { maxLength: 4 })), { maxKeys: 8 }), fc.string(),
      (plain, marker) => {
        const entries = [...Object.entries(plain).filter(([k]) => k !== "__proto__"), ["__proto__", { marker }] as const];
        const a = Object.fromEntries(entries), b = Object.fromEntries(entries.reverse());
        const canonical = canonicalSerialize([a, a]);
        expect(JSON.parse(canonical)).toEqual([a, b]);
        expect(semanticHash([a, a])).toBe(semanticHash([b, structuredClone(b)]));
        expect(semanticHash(a)).not.toBe(semanticHash({ ...b, ["__proto__"]: { marker: marker + "!" } }));
      }), { numRuns: 100 });
  });

  // Regression: 6f0288fb
  it("spreadsheet copies move only relative axes and reject invalid coordinates even for absolute references", () => {
    const coordinate = fc.constantFrom(["A", 1] as const, ["Z", 26] as const, ["AA", 27] as const, ["ZZ", 702] as const, ["XFD", 16384] as const);
    fc.assert(fc.property(coordinate, fc.integer({ min: 1, max: 1_048_576 }), fc.integer({ min: -40, max: 40 }), fc.integer({ min: -40, max: 40 }),
      ([label, column], row, dx, dy) => {
        for (const absoluteColumn of [true, false]) for (const absoluteRow of [true, false]) {
          const formula = "=" + (absoluteColumn ? "$" : "") + label + (absoluteRow ? "$" : "") + row;
          const moved = { column: column + (absoluteColumn ? 0 : dx), row: row + (absoluteRow ? 0 : dy), absoluteColumn, absoluteRow };
          if (moved.column < 1 || moved.column > 16384 || moved.row < 1 || moved.row > 1_048_576) {
            expect(() => translateFormula(formula, dx, dy)).toThrow();
          } else {
            const translated = translateFormula(formula, dx, dy);
            expect(parseA1(translated.slice(1))).toEqual(moved);
            expect(translateFormula(translated, -dx, -dy)).toBe(formula);
          }
          expect(() => translateFormula(formula, dx + 0.5, dy)).toThrow();
          expect(() => translateFormula(formula, dx, dy + 0.5)).toThrow();
        }
      }), { numRuns: 100 });
  });
});
