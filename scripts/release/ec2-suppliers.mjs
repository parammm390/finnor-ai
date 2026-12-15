import { createHash } from "node:crypto"
import { resolve4 } from "node:dns/promises"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { assertSupplierCanaryRelease } from "./p8-water-retirement-policy.mjs"
import { expectedRelease, loadContract } from "./release-policy.mjs"

const origins = { app: "https://supplier-canary.finnorai.com", auth: "https://supplier-auth.finnorai.com" }
export const sha = value => createHash("sha256").update(value).digest("hex")

export function credentials(env = process.env) {
  const keys = { app: env.FINNOR_SUPPLIER_APP_ACCESS, auth: env.FINNOR_SUPPLIER_AUTH_ACCESS, password: env.FINNOR_SUPPLIER_PASSWORD }
  const values = Object.values(keys)
  if (!values.every(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) || new Set(values).size !== 3)
    throw new Error("Three independent 32-byte supplier secrets are required")
  return keys
}

export async function preflight(resolve = resolve4) {
  credentials()
  const [site, app, auth] = await Promise.all(["finnorai.com", ...Object.values(origins).map(origin => new URL(origin).hostname)].map(host => resolve(host)))
  if (site.length !== 1 || [app, auth].some(records => records.length !== 1 || records[0] !== site[0]))
    throw new Error("Both supplier hosts must resolve to the production EC2 origin")
}

export async function verifyPair(commit, slot, preview, keys, send = fetch) {
  const contract = loadContract()
  const identity = expectedRelease(commit)
  const candidate = preview ? { "x-finnor-candidate": slot } : {}
  const request = async (role, path, status, options = {}, access = keys[role]) => {
    const response = await send(origins[role] + path, {
      ...options, headers: { ...options.headers, ...candidate, ...(access ? { "x-finnor-supplier-access": access } : {}) },
      redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8000),
    })
    if (response.status !== status) throw new Error("Supplier " + role + " expected " + status + ", received " + response.status)
    return response
  }
  for (const role of ["app", "auth"]) {
    await request(role, "/health", 403, {}, null)
    await request(role, "/health", 403, {}, keys[role === "app" ? "auth" : "app"])
    const body = await (await request(role, "/health", 200)).json()
    assertSupplierCanaryRelease(role, body, identity, { portalRole: role }, contract.release.requiredMigrationHead)
    if (body.deploymentId !== "ec2-" + slot + "-" + role) throw new Error("Unexpected supplier slot")
  }
  const login = password => ({
    method: "POST", headers: { origin: origins.auth, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "supplier@canary.invalid", password }),
  })
  await request("auth", "/login", 401, login("invalid"))
  const signed = await request("auth", "/login", 303, login(keys.password))
  const location = new URL(signed.headers.get("location"))
  if (location.origin !== origins.app || location.pathname !== "/callback" || !location.searchParams.get("access"))
    throw new Error("Unexpected supplier login destination")
  const callback = await request("app", location.pathname + location.search, 303)
  const cookie = callback.headers.get("set-cookie") || ""
  if (callback.headers.get("location") !== "/records" || !/^canary_session=[^;]+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/.test(cookie))
    throw new Error("Supplier session missing or insecure")
  const record = await request("app", "/records/DD-48", 200, { headers: { cookie: cookie.split(";")[0] } })
  if (!(await record.text()).includes("SYNTHETIC-REFERENCE-001")) throw new Error("Synthetic supplier record missing")
}

export async function certifySuppliers(artifact, commit, keys, invoke, verify = verifyPair) {
  const digests = [keys.app, keys.auth, keys.password].map(sha)
  const slot = sha(artifact + digests.join("")).slice(0, 24)
  async function stage(phase) {
    const result = await invoke({ SupplierPhase: [phase], SupplierHashes: [digests.join(",")] })
    const receipt = result.receipt.supplier
    if (receipt?.slot !== slot || !(receipt.phase === phase || (phase === "prepare" && receipt.phase === "current")))
      throw new Error("Unexpected EC2 supplier receipt")
    return result
  }
  const staged = await stage("prepare")
  if (staged.receipt.supplier.phase === "current") {
    await verify(commit, slot, false, keys)
    return staged
  }
  try {
    // A newly added DNS name may still be waiting for its first certificate.
    for (let attempt = 0; ; attempt++) {
      try { await verify(commit, slot, true, keys); break }
      catch (error) {
        if (attempt >= 5 || error.cause?.code !== "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR") throw error
        await delay(5000)
      }
    }
    const promoted = await stage("promote")
    await verify(commit, slot, false, keys)
    return promoted
  } catch (error) {
    try { await stage("revert") }
    catch { throw new Error("Supplier verification failed and rollback could not be confirmed. Inspect EC2 routing.") }
    throw error
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await preflight()
