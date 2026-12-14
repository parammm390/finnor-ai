// L6. Historical preimages are language-level contracts, including spelling.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import { canonical, CanonicalPreimageV1, EVIDENCE_BYTE_LIMIT, referencePreimageDigest } from "../../packages/governed-execution/src/protocol";

it("keeps exact PostgreSQL JSON text separate from structured canonical content", () => {
  const content = '{"value": 9007199254740993.0100, "at": "2026-01-01T01:00:00.000001+01:00"}';
  const native = (value: string) => referencePreimageDigest({ content: value, digestEncoding: "NATIVE_UTF8_SHA256_V1" });
  expect(native(content)).toBe(createHash("sha256").update(Buffer.from(content)).digest("hex"));
  expect(native(content)).not.toBe(native(content.replace(".0100", ".01")));
  expect(native(content)).not.toBe(native(content.replace("+01:00", "Z")));
  expect(native(content)).not.toBe(referencePreimageDigest({ content: JSON.parse(content) }));
});

it("charges each use of a shared fragment and independently rejects changed bytes", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const references = Array.from({ length: 256 }, (_, id) => ({ id, label: "α", exact: "9007199254740993.01" }));
  const plain = { references, tenant: "isolated", sequence: 1 };
  const expected = canonical(plain), signature = sign(null, Buffer.from(expected), privateKey);
  const fragment = CanonicalPreimageV1.fromJson(references);
  const encoded = CanonicalPreimageV1.encode({ ...plain, references: fragment });
  expect(encoded.text).toBe(expected);
  expect(encoded.verify(publicKey, signature)).toBe(true);
  encoded.copyBytes().fill(0);
  expect(encoded.verify(publicKey, signature)).toBe(true);
  references[0]!.label = "altered";
  expect(CanonicalPreimageV1.fromJson(plain).verify(publicKey, signature)).toBe(false);
  expect(() => CanonicalPreimageV1.fromJson({ fragment })).toThrow(/NON_CANONICAL/);
  expect(() => CanonicalPreimageV1.encode(Array(100).fill(fragment))).toThrow(/COMPLEXITY/);
  expect(() => CanonicalPreimageV1.parseExact('"' + "é".repeat(EVIDENCE_BYTE_LIMIT / 2) + '"')).toThrow(/BYTE_BOUND/);
});

it("rejects fabricated fragment footprints and extra or lossy JSON encodings", () => {
  const forged = Object.create(CanonicalPreimageV1.prototype);
  Object.assign(forged, { text: "false", nodes: -10, depth: 0 });
  expect(() => CanonicalPreimageV1.encode({ forged })).toThrow(/NON_CANONICAL/);
  expect(() => Reflect.construct(CanonicalPreimageV1, [Symbol(), "false", 1, 0])).toThrow(/NON_CANONICAL/);
  for (const changed of ['{"a":0,"a":0}', "9007199254740993", "-0", '{"b":0,"a":0}', '[1.00]']) {
    expect(() => CanonicalPreimageV1.parseExact(changed, true)).toThrow(/NON_CANONICAL/);
  }
});

it("freezes decoded children on both canonical and reordered integer key paths", () => {
  for (const input of [{ plain: { list: ["é"] } }, { 2: ["é"], 10: { stamp: "2026-01-01T00:00:00.000001Z" } }]) {
    const text = canonical(input);
    const { value, preimage } = CanonicalPreimageV1.parseExact(text, true);
    expect(preimage.text).toBe(text);
    expect(preimage.byteLength).toBe(Buffer.byteLength(text));
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.values(value as object).every(Object.isFrozen)).toBe(true);
    expect(value).toEqual(input);
    expect(Object.isFrozen(input)).toBe(false);
  }
});
