import assert from "node:assert/strict"
import test from "node:test"
import { readdirSync } from "node:fs"
import handler from "../../finnor-os/apps/supplier-canary/api/index.mjs"
import { loadContract } from "./release-policy.mjs"
import { supplierPublicationBlock } from "./vercel-auth.mjs"
import { verifySupplierCanaryPrerequisites } from "./verify-supplier-canary-team.mjs"

const managedEnvironment = [
  "PORTAL_ROLE",
  "CANARY_SIGNING_KEY",
  "APP_ORIGIN",
  "AUTH_ORIGIN",
  "FINNOR_COMMIT_SHA",
  "FINNOR_BUILD_ID",
  "FINNOR_VERSION",
  "FINNOR_ENVIRONMENT",
  "FINNOR_RELEASE_SOURCE",
  "VERCEL_DEPLOYMENT_ID",
  "VERCEL_GIT_COMMIT_SHA", "VERCEL_ENV", "FINNOR_DEPLOYMENT_ID", "NODE_ENV",
  "VERCEL_TOKEN",
  "VERCEL_SUPPLIER_CANARY_APP_AUTOMATION_BYPASS_SECRET",
  "VERCEL_SUPPLIER_CANARY_AUTH_AUTOMATION_BYPASS_SECRET",
]

function response() {
  return {
    statusCode: 200,
    headers: new Map(),
    body: "",
    setHeader(name, value) { this.headers.set(name.toLowerCase(), value) },
    end(value = "") { this.body = String(value) },
  }
}

async function withEnvironment(values, run) {
  const previous = Object.fromEntries(managedEnvironment.map((name) => [name, process.env[name]]))
  for (const name of managedEnvironment) delete process.env[name]
  Object.assign(process.env, values)
  try { return await run() } finally {
    for (const name of managedEnvironment) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  }
}

test("supplier canary health exposes exact Phase 8 release provenance", () => {
  return withEnvironment({
    PORTAL_ROLE: "app",
    CANARY_SIGNING_KEY: "test-key",
    APP_ORIGIN: "https://app.example.invalid",
    AUTH_ORIGIN: "https://auth.example.invalid",
    FINNOR_COMMIT_SHA: "a".repeat(40),
    FINNOR_BUILD_ID: `finnor-${"a".repeat(12)}`,
    FINNOR_VERSION: `0.1.0+${"a".repeat(12)}`,
    FINNOR_ENVIRONMENT: "production",
    FINNOR_RELEASE_SOURCE: "github-actions",
    VERCEL_DEPLOYMENT_ID: "dpl_exact",
  }, () => {
    const res = response()
    handler({ url: "/health", headers: {} }, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      service: "supplier-canary",
      role: "app",
      commitSha: "a".repeat(40),
      buildId: `finnor-${"a".repeat(12)}`,
      version: `0.1.0+${"a".repeat(12)}`,
      environment: "production",
      source: "github-actions",
      deploymentId: "dpl_exact",
      migrationHead: loadContract().release.requiredMigrationHead,
      cutoverProtocol: 5,
      traceable: true,
    })
  })
})

test("supplier canary health fails closed when portal or release provenance is incomplete", () => {
  return withEnvironment({}, () => {
    const res = response()
    handler({ url: "/health", headers: {} }, res)
    assert.equal(res.statusCode, 503)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, false)
    assert.equal(body.traceable, false)
  })
})

const canaryProtection = {
  VERCEL_SUPPLIER_CANARY_APP_AUTOMATION_BYPASS_SECRET: "app-fixture",
  VERCEL_SUPPLIER_CANARY_AUTH_AUTOMATION_BYPASS_SECRET: "auth-fixture",
}
const sha = "a".repeat(40)
const { topology, release } = loadContract()

test("both current canary aliases allow staging without publication access", t => withEnvironment(canaryProtection, async () => {
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const target = [topology.supplierCanaryApp, topology.supplierCanaryAuth].find(
      item => url === `${item.productionUrl}${item.releasePath}`,
    )
    assert.ok(target)
    assert.equal(headers["x-vercel-protection-bypass"], `${target.portalRole}-fixture`)
    assert.equal(headers.authorization, undefined)
    return Response.json({
      ok: true, service: "supplier-canary", role: target.portalRole, commitSha: sha,
      buildId: `finnor-${sha.slice(0, 12)}`, version: `0.1.0+${sha.slice(0, 12)}`,
      environment: "production", source: "github-actions", deploymentId: "dpl_fixture",
      migrationHead: release.requiredMigrationHead, cutoverProtocol: 5, traceable: true,
    })
  })
  assert.deepEqual(await verifySupplierCanaryPrerequisites(sha), { provider: "vercel", aliases: "current" })
}))

test("an unverified alias needs working protected credentials and an active free team", t => withEnvironment({
  ...canaryProtection, VERCEL_TOKEN: "team-fixture",
}, async () => {
  const teamId = topology.supplierCanaryApp.organizationId
  let plan = "hobby"
  const fetch = t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    if (url === `${topology.supplierCanaryApp.productionUrl}/health` || url === `${topology.supplierCanaryAuth.productionUrl}/health`) {
      assert.equal(headers.authorization, undefined)
      return new Response(null, { status: 404 })
    }
    assert.equal(url, `https://api.vercel.com/v2/teams/${teamId}`)
    assert.equal(headers.authorization, "Bearer team-fixture")
    return Response.json({ id: teamId, billing: { plan, status: "active" } })
  })
  assert.deepEqual(await verifySupplierCanaryPrerequisites(sha), { provider: "vercel", plan: "hobby", active: true })
  plan = "pro"
  await assert.rejects(verifySupplierCanaryPrerequisites(sha), /verified active Hobby team/)
  fetch.mock.resetCalls()
  delete process.env.VERCEL_SUPPLIER_CANARY_AUTH_AUTOMATION_BYPASS_SECRET
  await assert.rejects(verifySupplierCanaryPrerequisites(sha), /VERCEL_SUPPLIER_CANARY_AUTH_AUTOMATION_BYPASS_SECRET is required/)
  assert.equal(fetch.mock.callCount(), 0)
}))

test("diagnoses an explicit publication refusal without copying provider output or treating it as success", () => {
  const result = { status: 1, stderr: "Error: Your Team exceeded our fair use limits and has been blocked. private-diagnostic" }
  const message = supplierPublicationBlock("supplierCanaryApp", result)
  assert.match(message, /Resolve the restriction with Vercel/)
  assert.doesNotMatch(message, /private-diagnostic/)
  assert.equal(supplierPublicationBlock("supplierCanaryAuth", { ...result, status: 0 }), null)
  assert.equal(supplierPublicationBlock("frontend", result), null)
  assert.equal(supplierPublicationBlock("supplierCanaryAuth", { status: 1, stderr: "connection timeout" }), null)
})

test("active billing cannot override a Vercel usage suspension", t => withEnvironment({
  ...canaryProtection, VERCEL_TOKEN: "team-fixture",
}, async () => {
  const team = { id: topology.supplierCanaryApp.organizationId, blocked: null, billing: { plan: "hobby", status: "active" },
    softBlock: { reason: "FAIR_USE_LIMITS_EXCEEDED", blockedDueToOverageType: "fluidCpuDuration", unpauseAt: Date.UTC(2025, 0, 1) } }
  t.mock.method(globalThis, "fetch", async () => Response.json(team))
  // Even a past estimate cannot authorize publishing while the restriction remains.
  await assert.rejects(verifySupplierCanaryPrerequisites(), /fair-use CPU limit.*2025-01-01T00:00:00.000Z/)
  team.softBlock = { reason: "private-provider-response", unpauseAt: Number.MAX_SAFE_INTEGER }
  await assert.rejects(verifySupplierCanaryPrerequisites(), error =>
    error.message.includes("team restriction") && !error.message.includes("private-provider-response"))
  team.softBlock = null
  assert.equal((await verifySupplierCanaryPrerequisites()).active, true)
}))

// Regression: d3271afb 97340f04 d083761d 99dcf9d6 7f128c49 120d1063 ac4df669
test("canary health reports the actual migration head for every portal and provenance combination", () => {
  const directory = new URL("../../finnor-os/packages/db/migrations/", import.meta.url)
  const names = readdirSync(directory).filter(name => name.endsWith(".sql")).sort()
  const head = names.at(-1)
  assert(head)
  assert.equal(loadContract().release.requiredMigrationHead, head)
  const values = {
    CANARY_SIGNING_KEY: "test-only", APP_ORIGIN: "https://app.example.invalid", AUTH_ORIGIN: "https://auth.example.invalid",
    FINNOR_COMMIT_SHA: "a".repeat(40), FINNOR_ENVIRONMENT: "test", FINNOR_RELEASE_SOURCE: "fixture", FINNOR_DEPLOYMENT_ID: "test-build",
  }
  const fields = Object.entries(values)
  for (const role of ["app", "auth"]) for (let mask = 0; mask < 2 ** fields.length; mask++) {
    const selected = Object.fromEntries(fields.filter((_, i) => (mask & (1 << i)) !== 0))
    withEnvironment({ PORTAL_ROLE: role, ...selected }, () => {
      const result = response()
      handler({ url: "/health", headers: {} }, result)
      const health = JSON.parse(result.body)
      const ready = mask === 2 ** fields.length - 1
      assert.equal(result.statusCode, ready ? 200 : 503)
      assert.equal(health.ok, ready)
      assert.equal(health.migrationHead, head)
    })
  }
})
