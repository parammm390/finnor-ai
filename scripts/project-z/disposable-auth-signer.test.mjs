import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import test from "node:test"
import { createDisposableAuthSigner, validateDisposableAuthSigner } from "./disposable-auth-signer.mjs"

const context = { authOrigin: "http://127.0.0.1:54321", frontendOrigin: "http://127.0.0.1:3001", now: 1_800_000_000 }
const replaceClaims = (material, field, changed) => {
  const [header, payload] = material[field].split(".")
  const body = `${header}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), ...changed })).toString("base64url")}`
  return { ...material, [field]: `${body}.${createHmac("sha256", material.signingSecret).update(body).digest("base64url")}` }
}
test("recovery retains the exact normally signed integration keys", () => {
  const material = createDisposableAuthSigner(context)
  assert.equal(validateDisposableAuthSigner(material, context), material)
  assert.equal(material.anonKey, validateDisposableAuthSigner(JSON.parse(JSON.stringify(material)), context).anonKey)
})
test("a new signer cannot claim an old public or service integration key", () => {
  const first = createDisposableAuthSigner(context), second = createDisposableAuthSigner(context)
  assert.throws(() => validateDisposableAuthSigner({ ...second, anonKey: first.anonKey }, context), /signature does not match/)
  assert.throws(() => validateDisposableAuthSigner({ ...second, serviceRoleKey: first.serviceRoleKey }, context), /signature does not match/)
})
test("valid signatures cannot bypass role, expiry or endpoint restrictions", () => {
  const material = createDisposableAuthSigner(context)
  assert.throws(() => validateDisposableAuthSigner(replaceClaims(material, "anonKey", { role: "service_role" }), context), /wrong issuer or role/)
  assert.throws(() => validateDisposableAuthSigner(replaceClaims(material, "serviceRoleKey", { exp: context.now - 1 }), context), /expired/)
  assert.throws(() => validateDisposableAuthSigner(material, { ...context, authOrigin: "https://example.invalid" }), /endpoints differ/)
  assert.throws(() => validateDisposableAuthSigner({ ...material, productionAccess: true }, context), /owned disposable/)
})
