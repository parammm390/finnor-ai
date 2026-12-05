import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { cachedAsymmetricBearerIdentity, verifyBearerToken } from "./auth";

beforeEach(() => {
  vi.stubEnv("FINNOR_AUTH_PROVIDER", "supabase");
  vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:12345");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "disposable-auth-test-key");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const fixtureToken = (expires: number) => [
  encode({ alg: "HS256", typ: "JWT" }),
  encode({ exp: expires, email: "owner@test.invalid" }),
  "AA",
].join(".");

it.each([401, 429, 503])("classifies a provider response of %s without accepting the caller", async (status) => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ message: "Refused" }), { status }));
  vi.stubGlobal("fetch", request);
  await expect(verifyBearerToken(fixtureToken(Math.floor(Date.now() / 1000) + 60)))
    .rejects.toMatchObject({ status: status === 401 ? 401 : 503 });
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not report a failed auth transport as a denied identity", async () => {
  const request = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Fixture transport unavailable"));
  vi.stubGlobal("fetch", request);
  await expect(verifyBearerToken(fixtureToken(Math.floor(Date.now() / 1000) + 60)))
    .rejects.toMatchObject({ status: 503 });
  expect(request).toHaveBeenCalledTimes(1);
});

it("continues rejecting expired tokens without sending them to the provider", async () => {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
  await expect(verifyBearerToken(fixtureToken(Math.floor(Date.now() / 1000) - 60)))
    .rejects.toMatchObject({ status: 401 });
  expect(request).not.toHaveBeenCalled();
});

it("reuses a verified ES256 proof only for the exact token, key epoch, issuer and lifetime", async () => {
  const first = await generateKeyPair("ES256");
  const second = await generateKeyPair("ES256");
  const expires = Math.floor(Date.now() / 1000) + 60;
  const issuer = "https://proof-rotation.test.invalid";
  vi.stubEnv("SUPABASE_URL", issuer);
  const sign = (key: typeof first.privateKey, kid: string) => new SignJWT({ email: "owner@test.invalid" })
    .setProtectedHeader({ alg: "ES256", kid }).setExpirationTime(expires).sign(key);
  const token = await sign(first.privateKey, "first");
  const next = await sign(second.privateKey, "second");
  let currentKey = { ...await exportJWK(first.publicKey), kid: "first", alg: "ES256" };
  const request = vi.fn<typeof fetch>().mockImplementation(async input => {
    expect(String(input)).toBe(`${issuer}/auth/v1/.well-known/jwks.json`);
    return Response.json({ keys: [currentKey] });
  });
  vi.stubGlobal("fetch", request);
  const identity = await verifyBearerToken(token, { rememberAsymmetricProof: true });
  expect(cachedAsymmetricBearerIdentity(token)).toEqual(identity);
  expect(cachedAsymmetricBearerIdentity(token + "A")).toBeUndefined();
  vi.stubEnv("SUPABASE_URL", "https://other-project.test.invalid");
  expect(cachedAsymmetricBearerIdentity(token)).toBeUndefined();
  vi.stubEnv("SUPABASE_URL", issuer);
  currentKey = { ...await exportJWK(second.publicKey), kid: "second", alg: "ES256" };
  expect(await verifyBearerToken(next, { rememberAsymmetricProof: true })).toEqual(identity);
  expect(cachedAsymmetricBearerIdentity(next)).toEqual(identity);
  expect(cachedAsymmetricBearerIdentity(token)).toBeUndefined();
  vi.spyOn(Date, "now").mockReturnValue(expires * 1000);
  expect(cachedAsymmetricBearerIdentity(next)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
});
