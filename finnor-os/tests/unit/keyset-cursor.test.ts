import { describe, expect, it } from "vitest";
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  InvalidKeysetCursorError,
  parseExactInstant,
} from "../../packages/db/keyset";

const id = "00000000-0000-4000-8000-000000000001";

describe("exact Work and activity cursor instants", () => {
  it.each([
    "0001-01-01T00:00:00.000001Z",
    "0096-02-29T23:59:59.999999Z",
    "1900-02-28T00:00:00.000001Z",
    "2000-02-29T00:00:00.000002Z",
    "9999-12-31T23:59:59.999999Z",
  ])("round-trips all six fractional digits of %s", (value) => {
    const at = parseExactInstant(value);
    expect(at).toBe(value);
    expect(decodeKeysetCursor(encodeKeysetCursor({ at: at!, id }, { lane: "work" }))).toEqual({
      v: 1, at: value, id, lane: "work",
    });
  });

  it.each([
    "0000-01-01T00:00:00.000000Z",
    "1900-02-29T00:00:00.000001Z",
    "2025-02-29T00:00:00.000001Z",
    "2024-02-30T00:00:00.000001Z",
    "2024-04-31T00:00:00.000001Z",
    "2024-12-31T24:00:00.000000Z",
    "2024-12-31T23:59:60.000000Z",
    "2024-12-31T00:00:00.000000Z\n",
  ])("rejects impossible or noncanonical instants (%j)", (at) => {
    expect(parseExactInstant(at)).toBeNull();
    const cursor = Buffer.from(JSON.stringify({ v: 1, at, id })).toString("base64url");
    expect(() => decodeKeysetCursor(cursor)).toThrow(InvalidKeysetCursorError);
  });
});
