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
  for (const key of ["mixedRuntimes", "mixedMigrationRuntimes"]) {
    const body = readiness({ mixed: true })
    body.checks.runtimeRelease.detail[key] = 0
    assert.equal(evaluateProductionReadiness({ responseOk: false, status: 503, body, expectedSha: SHA }).retryable, true)
  }
})

test("mixed rollout needs explicit integer evidence for every fleet count", () => {
  const evaluate = body => evaluateProductionReadiness({ responseOk: false, status: 503, body, expectedSha: SHA })
  for (const key of ["mixedRuntimes", "mixedMigrationRuntimes", "incompatibleProtocolRuntimes"]) {
    for (const value of [undefined, null, false, "", "0", "3", -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const body = readiness({ mixed: true })
      const counts = body.checks.runtimeRelease.detail
      if (value === undefined) delete counts[key]
      else counts[key] = value
      assert.equal(evaluate(body).retryable, false, `${key} = ${String(value)}`)
    }
  }
  const unknown = readiness({ mixed: true })
  delete unknown.checks.runtimeRelease.ok
  assert.equal(evaluate(unknown).retryable, false)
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

test("a degraded release needs the certified declaration and every non-AI dependency", () => {
  const body = readiness()
  body.ok = false
  body.state = "degraded-ai-disabled"
  body.checks.workerFleet = { ok: false, state: "disabled" }
  body.checks.modelRoutes = { ok: false, state: "disabled" }
  body.checks.database = { ok: true }
  body.checks.runtimeHeartbeat = { ok: true }
  body.provenance = { ...body.provenance, service: "finnor-api", environment: "production", source: "github-actions",
    buildId: "finnor-" + SHA.slice(0, 12), version: "0.1.0+" + SHA.slice(0, 12) }
  const args = { responseOk: false, status: 503, expectedSha: SHA, expectedMigrationHead: body.checks.migrations.detail }
  assert.equal(evaluateProductionReadiness({ ...args, body }).ok, false)
  const evaluate = body => evaluateProductionReadiness({ ...args, body, ec2AiCapacity: "disabled" })
  assert.equal(evaluate(body).ok, true)
  for (const key of ["migrations", "database", "runtimeHeartbeat", "secrets", "modelRoutes", "workerFleet"]) {
    const changed = structuredClone(body)
    changed.checks[key] = { ok: false }
    assert.equal(evaluate(changed).ok, false, key)
  }
  assert.equal(evaluate({ ...body, provenance: { ...body.provenance, buildId: "wrong" } }).ok, false)
  assert.equal(evaluateProductionReadiness({ ...args, body, expectedMigrationHead: undefined, ec2AiCapacity: "disabled" }).ok, false)
  const mixed = structuredClone(body)
  mixed.state = "not-ready"
  mixed.checks.runtimeRelease = readiness({ mixed: true }).checks.runtimeRelease
  assert.equal(evaluate(mixed).retryable, true)
})

test("only the pinned disabled rollback can accept the exact ACL-only migration transition", () => {
  const sha = "f572d3e185d95c6ff15603e307ba4ce090cea16d"
  const head = "postz_zzzzzzz_migration_ledger_runtime_acl.sql"
  const body = readiness()
  Object.assign(body, { ok: false, state: "not-ready", provenance: {
    commitSha: sha, traceable: true, service: "finnor-api", environment: "production", source: "github-actions",
    buildId: "finnor-" + sha.slice(0, 12), version: "0.1.0+" + sha.slice(0, 12),
  } })
  Object.assign(body.checks, {
    migrations: { ok: false, detail: head },
    modelRoutes: { ok: false, state: "disabled" }, workerFleet: { ok: false, state: "disabled" },
    database: { ok: true }, runtimeHeartbeat: { ok: true },
    runtimeRelease: { ok: true, detail: { expectedReleaseSha: sha } },
  })
  const args = { responseOk: false, status: 503, body, ec2AiCapacity: "disabled", expectedSha: sha,
    expectedMigrationHead: head, rollbackLedgerProof: { head, restricted: true } }
  assert.equal(evaluateProductionReadiness(args).ok, true)
  for (const changed of [
    { ec2AiCapacity: undefined }, { expectedSha: OLD_SHA }, { expectedMigrationHead: "another.sql" },
    { rollbackLedgerProof: { head: "another.sql", restricted: true } },
    { rollbackLedgerProof: { head, restricted: false } }, { rollbackLedgerProof: undefined },
  ]) assert.equal(evaluateProductionReadiness({ ...args, ...changed }).ok, false)
  const unhealthy = structuredClone(body)
  unhealthy.checks.runtimeHeartbeat.ok = false
  assert.equal(evaluateProductionReadiness({ ...args, body: unhealthy }).ok, false)
})
