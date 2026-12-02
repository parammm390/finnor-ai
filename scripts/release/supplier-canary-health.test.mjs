import assert from "node:assert/strict"
import test from "node:test"
import { readdirSync } from "node:fs"
import handler from "../../finnor-os/apps/supplier-canary/api/index.mjs"
import { loadContract } from "./release-policy.mjs"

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

function withEnvironment(values, run) {
  const previous = Object.fromEntries(managedEnvironment.map((name) => [name, process.env[name]]))
  for (const name of managedEnvironment) delete process.env[name]
  Object.assign(process.env, values)
  try { return run() } finally {
    for (const name of managedEnvironment) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  }
}

test("supplier canary health exposes exact Phase 8 release provenance", () => {
  withEnvironment({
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
  withEnvironment({}, () => {
    const res = response()
    handler({ url: "/health", headers: {} }, res)
    assert.equal(res.statusCode, 503)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, false)
    assert.equal(body.traceable, false)
  })
})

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
