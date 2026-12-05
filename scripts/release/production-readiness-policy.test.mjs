import assert from "node:assert/strict"
import test from "node:test"
import { evaluateProductionReadiness } from "./production-readiness-policy.mjs"

const SHA = "a".repeat(40)
const OLD_SHA = "b".repeat(40)

function readiness({ mixed = false } = {}) {
  return {
    ok: !mixed,
    checks: {
      migrations: { ok: true, detail: "0170_p6_procedure_induction.sql" },
      workerFleet: {
        ok: true,
        detail: { computeClassCounts: { REALTIME: 1, INTERACTIVE: 1, BACKGROUND: 1, HEAVY: 1 } },
      },
      secrets: { ok: true, detail: "mounted-files" },
      modelRoutes: { ok: true, detail: { configured: true, unavailableRoutes: [] } },
      productAuthority: {
        ok: true,
        detail: {
          state: "water_retired",
          activeProductVertical: "private_equity",
          epoch: 6,
          minimumCutoverProtocol: 5,
          finalPeGateRequired: true,
        },
      },
      runtimeEpoch: { ok: true, detail: { productEpochs: [6], mixedRuntimes: 0, expectedEpoch: 6 } },
      runtimeRelease: {
        ok: !mixed,
        detail: {
          releaseShas: mixed ? [SHA, OLD_SHA] : [SHA],
          mixedRuntimes: mixed ? 3 : 0,
          mixedMigrationRuntimes: mixed ? 3 : 0,
          incompatibleProtocolRuntimes: 0,
          expectedReleaseSha: SHA,
        },
      },
    },
    provenance: { commitSha: SHA, traceable: true },
  }
}

test("accepts exact converged Private Equity production readiness", () => {
  const result = evaluateProductionReadiness({ responseOk: true, status: 200, body: readiness(), expectedSha: SHA })
  assert.equal(result.ok, true)
  assert.equal(result.retryable, false)
  assert.equal(Object.values(result.checks).every(Boolean), true)
})

test("retries only the bounded old-runtime heartbeat drain window", () => {
  const result = evaluateProductionReadiness({ responseOk: false, status: 503, body: readiness({ mixed: true }), expectedSha: SHA })
  assert.equal(result.ok, false)
  assert.equal(result.retryable, true)
  assert.equal(result.checks.runtimeRelease, false)
  assert.equal(result.checks.provenanceRelease, true)
})

test("requires complete integer heartbeat counts before retrying rollout convergence", () => {
  const evaluate = body => evaluateProductionReadiness({ responseOk: false, status: 503, body, expectedSha: SHA })
  const release = body => body.checks.runtimeRelease.detail
  const body = readiness({ mixed: true })

  release(body).mixedRuntimes = 0
  assert.equal(evaluate(body).retryable, true, "migration-only convergence")
  release(body).mixedMigrationRuntimes = 0
  assert.equal(evaluate(body).retryable, false, "neither count indicates convergence")
  release(body).mixedRuntimes = 1
  assert.equal(evaluate(body).retryable, true, "release-only convergence")

  const fields = ["mixedRuntimes", "mixedMigrationRuntimes", "incompatibleProtocolRuntimes"]
  const invalid = [undefined, null, "0", "2", [0], false, -1, 0.25, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]
  for (const field of fields) {
    for (const value of invalid) {
      const malformed = readiness({ mixed: true })
      release(malformed)[field] = value
      assert.equal(evaluate(malformed).retryable, false, `${field}: ${String(value)} (${typeof value})`)
    }
  }
})

test("fails closed instead of retrying wrong provenance or unsafe runtime state", () => {
  const wrongProvenance = readiness({ mixed: true })
  wrongProvenance.provenance.commitSha = OLD_SHA
  assert.equal(evaluateProductionReadiness({ responseOk: false, status: 503, body: wrongProvenance, expectedSha: SHA }).retryable, false)

  const incompatible = readiness({ mixed: true })
  incompatible.checks.runtimeRelease.detail.incompatibleProtocolRuntimes = 1
  assert.equal(evaluateProductionReadiness({ responseOk: false, status: 503, body: incompatible, expectedSha: SHA }).retryable, false)

  const authorityFailure = readiness({ mixed: true })
  authorityFailure.checks.productAuthority.ok = false
  assert.equal(evaluateProductionReadiness({ responseOk: false, status: 503, body: authorityFailure, expectedSha: SHA }).retryable, false)
})

test("a successful HTTP response still needs four workers, managed secrets and model routes", () => {
  const missingWorker = readiness()
  missingWorker.checks.workerFleet.detail.computeClassCounts.HEAVY = 0
  const unmanagedSecrets = readiness()
  unmanagedSecrets.checks.secrets.detail = "env"
  const missingRoutes = readiness()
  delete missingRoutes.checks.modelRoutes
  for (const body of [missingWorker, unmanagedSecrets, missingRoutes]) {
    assert.equal(evaluateProductionReadiness({ responseOk: true, status: 200, body, expectedSha: SHA }).ok, false)
  }
})
