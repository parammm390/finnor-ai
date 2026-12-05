import assert from "node:assert/strict"
import test from "node:test"
import { compareReports } from "./compare-route-startup.mjs"

function comparisonInput(candidateCpu = 20) {
  const runs = []
  const counters = cpu => ({ rendererCpuMs: cpu, mainThreadTaskMs: cpu * 0.9, scriptMs: cpu * 0.5,
    layoutMs: 1, styleMs: 1, wallMs: cpu * 4, transferredBytes: 10, decodedBytes: 20,
    usedJsHeapBytes: 1024, totalJsHeapBytes: 2048, heapGrowthBytes: 512, requests: 2,
    failedRequests: 0, cancelledRequests: 0, unfinishedRequests: 0, httpRefusals: 0,
    preloadRequests: 1, speculativeRequests: 0, server: Object.fromEntries(
    ["frontend", "api", "measurementProxy", "auth", "authTransport", "postgres"].map(name => [name, { cpuMs: 10, rssBytes: 1024 }])) })
  for (const arm of ["baseline", "candidate"]) {
    const first = arm === "baseline" ? 2000 : candidateCpu
    const journeys = ["desk", "investigation", "world"].flatMap(entry => ["cold", "warm"].map(cache => ({
      name: `${arm}-${entry}-${cache}`, entry, cache, status: "PASS", diagnostic: false,
      authenticatedBeforePrivateRead: true, errors: [], output: { firstAction: "same verified result", followUp: "same complete panel" },
      outputSha256: "equal", accessibility: { violations: [] },
      stages: [{ name: "first-action", ...counters(first) }, { name: "follow-up", ...counters(100) },
        { name: "complete", ...counters(first + 100) }],
      deferredTail: counters(40), includingDeferredTail: counters(first + 140),
    })))
    const report = { arm, source: { buildId: arm }, limits: { fixed: true }, fixture: { canonicalOutputSha256: "same-fixture",
      tenantId: "same-tenant", ownerId: "same-owner", workId: "same-work", threadId: "same-thread", dealId: "same-deal" },
      harnessSource: { scriptSha256: "same-frozen-protocol" }, authentication: { browserVersion: "same-pinned-browser" },
      backend: { mode: "next_production", commit: "pinned-api-commit", buildId: "pinned-api-build", artifactSha256: "same-api-artifact",
        proxy: "transparent_loopback", proxyScriptSha256: "same-proxy", probes: { unsignedMeStatus: 401, signedMeStatus: 200 } },
      status: "PASS", failures: [], journeys, diagnostics: [] }
    runs.push({ arm, kind: "scored", report })
    runs.push({ arm, kind: "diagnostic", report: { ...report, journeys: [], continuity: { status: "PASS", steps: [
      "investigation-world-canvas-back", "active-dictation-route-continuity", "bounded-mission-draft-across-routes",
      "settings-record-draft-and-browser-back", "native-investigation-dialog", "complete-causal-replay-and-reload",
      "exact-draft-artifact-url", "canonical-revocation-without-reload", "same-session-canonical-role-change",
      "ordinary-sign-out-and-other-signed-session",
    ].map(name => ({ name })) } } })
  }
  return runs
}

test("the claimed CPU factor never hides follow-up or deferred work", () => {
  const report = compareReports(comparisonInput(), 1)
  assert.equal(report.cpuTargetMet, true)
  assert.equal(report.cases[0].stages["first-action"].rendererCpuFactor, 100)
  assert.equal(report.cases[0].stages.complete.rendererCpuFactor, 17.5)
  assert.equal(report.cases[0].stages["including-deferred-tail"].rendererCpuFactor, 13.375)
})

test("an incomplete offered journey or a changed output fails qualification despite a faster median", () => {
  const runs = comparisonInput()
  runs[2].report.journeys[0].status = "INCOMPLETE"
  runs[2].report.journeys[1].output = { firstAction: "wrong result", followUp: "placeholder" }
  const report = compareReports(runs, 1)
  assert.equal(report.qualityPassed, false)
  assert.equal(report.cpuTargetMet, false)
  assert.equal(report.cases[0].incomplete.candidate, 1)
  assert(report.assertions.some(item => !item.pass && item.name.includes("identical completed action outputs")))
})

test("correct output with a smaller gain is explicitly below target; an omitted tail also fails", () => {
  const runs = comparisonInput(1000)
  const report = compareReports(runs, 1)
  assert.equal(report.qualityPassed, true)
  assert.equal(report.status, "QUALITY_PASS_100X_NOT_MET")
  delete runs[2].report.journeys[0].includingDeferredTail
  assert.equal(compareReports(runs, 1).qualityPassed, false)
})

test("different browser, protocol or API provenance, or continuity from another build, cannot qualify", () => {
  for (const mutate of [
    runs => { runs[2].report.authentication = { browserVersion: "another-browser" } },
    runs => { runs[2].report.harnessSource = { scriptSha256: "changed-observer" } },
    runs => { runs[2].report.backend = { ...runs[2].report.backend, mode: "tsx" } },
    runs => { delete runs[2].report.journeys[0].stages[2].server.measurementProxy },
    runs => { delete runs[2].report.journeys[0].stages[0].preloadRequests },
    runs => { runs[3].report.source = { buildId: "older-candidate" } },
    runs => { runs[3].report.continuity.steps.pop() },
    runs => { runs[3].report.limits = { different: true } },
    runs => { runs[3].report.status = "INCOMPLETE"; runs[3].report.failures = [{ stage: "hydration", error: "observed text mismatch" }] },
  ]) {
    const runs = comparisonInput()
    mutate(runs)
    assert.equal(compareReports(runs, 1).qualityPassed, false)
  }
})

test("authority-change diagnostics expose digest changes while timed business fixtures must match exactly", () => {
  const runs = comparisonInput()
  runs[3].report.fixture = { ...runs[3].report.fixture, canonicalOutputSha256: "earlier-authority-revision" }
  const result = compareReports(runs, 1)
  assert.equal(result.qualityPassed, true)
  const continuity = result.assertions.find(item => item.name.startsWith("candidate: signed navigation"))
  assert.equal(continuity.evidence[0].sameDigestAsScoredFixture, false)
  runs[2].report.fixture = { ...runs[2].report.fixture, canonicalOutputSha256: "changed-timed-data" }
  assert.equal(compareReports(runs, 1).qualityPassed, false)
})
