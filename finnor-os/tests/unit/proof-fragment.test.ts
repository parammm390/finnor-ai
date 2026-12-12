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
