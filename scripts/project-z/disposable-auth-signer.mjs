import assert from "node:assert/strict"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

const SCHEMA = "finnor.disposable-auth-signer.v1"
const encoded = value => Buffer.from(JSON.stringify(value)).toString("base64url")
const sign = (secret, payload) => {
  const body = `${encoded({ alg: "HS256", typ: "JWT" })}.${encoded(payload)}`
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`
}

export function createDisposableAuthSigner({ authOrigin, frontendOrigin, now = Math.floor(Date.now() / 1000) }) {
  const signingSecret = randomBytes(48).toString("base64url")
  const payload = role => ({ iss: "supabase", role, iat: now, exp: now + 86400 })
  return { schema: SCHEMA, productionAccess: false, authOrigin, frontendOrigin,
    signingSecret, anonKey: sign(signingSecret, payload("anon")), serviceRoleKey: sign(signingSecret, payload("service_role")) }
}

export function validateDisposableAuthSigner(material, { authOrigin, frontendOrigin, now = Math.floor(Date.now() / 1000) }) {
  assert(material?.schema === SCHEMA && material.productionAccess === false, "An owned disposable signer receipt is required")
  assert(material.authOrigin === authOrigin && material.frontendOrigin === frontendOrigin, "Signer endpoints differ from the owned loopback fixture")
  assert(typeof material.signingSecret === "string" && /^[A-Za-z0-9_-]{64}$/.test(material.signingSecret), "Disposable signer material is malformed")
  for (const [field, role] of [["anonKey", "anon"], ["serviceRoleKey", "service_role"]]) {
    const token = material[field]
    assert(typeof token === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token), "A retained integration JWT is malformed")
    const parts = token.split(".")
    let header, payload
    try { header = JSON.parse(Buffer.from(parts[0], "base64url")); payload = JSON.parse(Buffer.from(parts[1], "base64url")) }
    catch { throw Error("A retained integration JWT has invalid JSON") }
    assert(header.alg === "HS256" && header.typ === "JWT", "Unexpected retained JWT algorithm")
    const expected = createHmac("sha256", material.signingSecret).update(`${parts[0]}.${parts[1]}`).digest()
    const observed = Buffer.from(parts[2], "base64url")
    assert(observed.length === expected.length && timingSafeEqual(observed, expected), "Retained integration JWT signature does not match its signer")
    assert(payload.iss === "supabase" && payload.role === role, "Retained integration JWT has the wrong issuer or role")
    assert(Number.isInteger(payload.iat) && Number.isInteger(payload.exp) && payload.iat <= now + 60
      && payload.exp > now + 300 && payload.exp > payload.iat && payload.exp - payload.iat <= 86400,
    "Retained integration JWT is expired, near expiry or outside the disposable lifetime")
  }
  return material
}
