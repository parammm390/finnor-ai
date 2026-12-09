import { expect, it } from "vitest";
import { decodeKeysetCursor, encodeKeysetCursor, InvalidKeysetCursorError, parseExactInstant } from "../../packages/db/keyset";

const ID = "b0f063d8-8ee1-40a1-8c64-2d6ff5401bca";

it("accepts exactly the valid Gregorian days across one 400-year cycle", () => {
  const daysByMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  for (let year = 2000; year < 2400; year++) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    for (const [monthIndex, days] of daysByMonth.entries()) {
      const month = String(monthIndex + 1).padStart(2, "0");
      const lastDay = days + (monthIndex === 1 && leap ? 1 : 0);
      for (let day = 1; day <= 31; day++) {
        const value = `${year}-${month}-${String(day).padStart(2, "0")}T23:59:59.987654Z`;
        const expected = day <= lastDay ? value : null;
        if (parseExactInstant(value) !== expected) {
          throw new Error(`Unexpected calendar validity for ${value}`);
        }
      }
    }
  }
});

it.each([
  "0000-01-01T00:00:00.000000Z",
  "1900-02-29T12:00:00.123456Z",
  "2026-02-30T12:00:00.123456Z",
  "2026-01-01T24:00:00.000000Z",
  "2026-09-30T23:59:60.000000Z",
])("rejects an unrepresentable cursor instant %s before querying PostgreSQL", (at) => {
  const encoded = Buffer.from(JSON.stringify({ v: 1, at, id: ID })).toString("base64url");
  expect(() => decodeKeysetCursor(encoded)).toThrow(InvalidKeysetCursorError);
});

it("round-trips all microseconds within the same millisecond and preserves extra fields", () => {
  for (let micros = 123_000; micros < 124_000; micros++) {
    const value = `2024-02-29T23:59:59.${micros}Z`;
    const at = parseExactInstant(value);
    if (!at) throw new Error(`Rejected valid instant ${value}`);
    const decoded = decodeKeysetCursor(encodeKeysetCursor({ at, id: ID }, { filter: "blocked" }));
    expect(decoded).toEqual({ v: 1, at: value, id: ID, filter: "blocked" });
  }
});
