#!/usr/bin/env node
/** Compare the complete signed journeys, including failures and deferred work. */
import assert from "node:assert/strict"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"

const entries = ["desk", "investigation", "world"]
const caches = ["cold", "warm"]
const phases = ["first-action", "follow-up", "complete"]
const serverGroups = ["frontend", "api", "measurementProxy", "auth", "authTransport", "postgres"]
const continuitySteps = ["investigation-world-canvas-back", "active-dictation-route-continuity",
  "bounded-mission-draft-across-routes", "settings-record-draft-and-browser-back", "native-investigation-dialog",
  "complete-causal-replay-and-reload", "exact-draft-artifact-url", "canonical-revocation-without-reload",
  "same-session-canonical-role-change", "ordinary-sign-out-and-other-signed-session"]
const fixtureKeys = ["tenantId", "ownerId", "workId", "threadId", "dealId"]
const metrics = ["rendererCpuMs", "mainThreadTaskMs", "scriptMs", "layoutMs", "styleMs", "wallMs",
  "transferredBytes", "decodedBytes", "usedJsHeapBytes", "totalJsHeapBytes", "heapGrowthBytes", "requests",
  "failedRequests", "cancelledRequests", "unfinishedRequests", "httpRefusals", "preloadRequests", "speculativeRequests"]
const stageFor = (journey, phase) => phase === "deferred-tail" ? journey.deferredTail
  : phase === "including-deferred-tail" ? journey.includingDeferredTail : journey.stages.find(stage => stage.name === phase)
const unique = values => [...new Set(values)]
const median = values => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const distribution = values => ({ median: median(values), minimum: values.length ? Math.min(...values) : null,
  maximum: values.length ? Math.max(...values) : null, samples: values })
const parityKey = journey => JSON.stringify(journey.output)
const accessibilityKey = journey => JSON.stringify((journey.accessibility?.violations ?? []).map(item => ({
  id: item.id, impact: item.impact, nodes: item.nodes.map(node => node.target).sort(),
})).sort((a, b) => a.id.localeCompare(b.id)))

export function compareReports(runs, minimumSamples = 3) {
  assert(Number.isInteger(minimumSamples) && minimumSamples > 0)
  for (const run of runs) {
    assert(["baseline", "candidate"].includes(run.arm))
    assert(["scored", "diagnostic", "setup"].includes(run.kind), "Every offered run needs an explicit purpose")
    assert.equal(run.report.arm, run.arm, "Run label differs from its actual build arm")
  }
  const scored = runs.filter(run => run.kind === "scored")
  const assertions = []
  const check = (name, pass, evidence) => assertions.push({ name, pass: Boolean(pass), evidence })
  check("same browser limits in every scored run", unique(scored.map(run => JSON.stringify(run.report.limits))).length === 1,
    scored.map(run => ({ arm: run.arm, limits: run.report.limits })))
  const harnesses = unique(scored.map(run => run.report.harnessSource?.scriptSha256))
  check("same frozen measurement protocol in every scored run", harnesses.length === 1 && Boolean(harnesses[0]), harnesses)
  const browsers = unique(scored.map(run => run.report.authentication?.browserVersion))
  check("same actual browser version in every scored run", browsers.length === 1 && Boolean(browsers[0]), browsers)
  const backendIdentity = backend => backend && Object.fromEntries(
    ["mode", "commit", "buildId", "artifactSha256", "proxy", "proxyScriptSha256"].map(key => [key, backend[key]]))
  const backends = unique(scored.map(run => JSON.stringify(backendIdentity(run.report.backend))))
  check("same pinned production API and measured proxy in every scored run", backends.length === 1
    && scored.every(run => {
      const backend = run.report.backend
      return backend?.mode === "next_production" && backend.proxy === "transparent_loopback"
        && [backend.commit, backend.buildId, backend.artifactSha256, backend.proxyScriptSha256].every(Boolean)
        && backend.probes?.unsignedMeStatus === 401 && backend.probes?.signedMeStatus === 200
    }), backends)
  check("same independently read canonical fixture", unique(scored.map(run => run.report.fixture?.canonicalOutputSha256)).length === 1
    && scored.every(run => run.report.fixture?.canonicalOutputSha256 && fixtureKeys.every(key => run.report.fixture[key]))
    && unique(scored.map(run => JSON.stringify(fixtureKeys.map(key => run.report.fixture?.[key])))).length === 1,
  unique(scored.map(run => run.report.fixture?.canonicalOutputSha256)))
  check("every scored run completed", scored.length && scored.every(run => run.report.status === "PASS" && !run.report.failures.length),
    scored.filter(run => run.report.status !== "PASS" || run.report.failures.length).map(run => ({ arm: run.arm, file: run.file, failures: run.report.failures })))
  for (const arm of ["baseline", "candidate"]) {
    const builds = unique(scored.filter(run => run.arm === arm).map(run => run.report.source.buildId))
    check(`${arm}: one immutable production build`, builds.length === 1, builds)
    const diagnostics = runs.filter(run => run.arm === arm && run.kind === "diagnostic"
      && run.report.source?.buildId === builds[0] && run.report.harnessSource?.scriptSha256 === harnesses[0]
      && run.report.authentication?.browserVersion === browsers[0]
      && JSON.stringify(run.report.limits) === JSON.stringify(scored[0]?.report.limits)
      && JSON.stringify(backendIdentity(run.report.backend)) === backends[0]
      && fixtureKeys.every(key => run.report.fixture?.[key] === scored[0]?.report.fixture?.[key]))
    check(`${arm}: every matching final diagnostic completed`, diagnostics.length
      && diagnostics.every(run => run.report.status === "PASS" && !run.report.failures.length),
    diagnostics.map(run => ({ file: run.file, status: run.report.status, failures: run.report.failures })))
    const continuity = diagnostics.filter(run => run.report.continuity)
    check(`${arm}: signed navigation, session and role continuity completed`, continuity.some(run =>
      run.report.continuity.status === "PASS" && continuitySteps.every(name => run.report.continuity.steps?.some(step => step.name === name))),
    continuity.map(run => ({ file: run.file, buildId: run.report.source.buildId, status: run.report.continuity.status,
      verifiedSteps: run.report.continuity.steps?.map(step => step.name), requiredSteps: continuitySteps,
      canonicalOutputSha256BeforeAuthorityChanges: run.report.fixture.canonicalOutputSha256,
      sameDigestAsScoredFixture: run.report.fixture.canonicalOutputSha256 === scored[0]?.report.fixture?.canonicalOutputSha256,
      qualification: "Exact fixture identities and independent signed outputs are required. Authority-change diagnostics may advance rights revisions; their CPU does not enter timing ratios." })))
  }
  const cases = []
  for (const entry of entries) for (const cache of caches) {
    const byArm = Object.fromEntries(["baseline", "candidate"].map(arm => [arm, scored.filter(run => run.arm === arm)
      .flatMap(run => run.report.journeys).filter(journey => journey.entry === entry && journey.cache === cache && !journey.diagnostic)]))
    const passed = Object.fromEntries(Object.entries(byArm).map(([arm, journeys]) => [arm, journeys.filter(journey => journey.status === "PASS")]))
    for (const arm of ["baseline", "candidate"]) {
      check(`${entry}/${cache}/${arm}: all offered timed journeys completed`, byArm[arm].length >= minimumSamples
        && passed[arm].length === byArm[arm].length, { offered: byArm[arm].length, passed: passed[arm].length, required: minimumSamples })
      for (const journey of passed[arm]) {
        for (const phase of phases) {
          const stage = journey.stages.find(stage => stage.name === phase)
          check(`${journey.name}/${phase}: finite observed renderer CPU`, stage && Number.isFinite(stage.rendererCpuMs)
            && stage.rendererCpuMs >= 0, stage?.rendererCpuMs)
        }
        const [first, follow, complete] = phases.map(phase => journey.stages.find(stage => stage.name === phase)?.rendererCpuMs)
        check(`${journey.name}: complete CPU includes first action and follow-up`,
          [first, follow, complete].every(Number.isFinite) && Math.abs(first + follow - complete) < 0.001,
          { first, followUp: follow, complete })
        check(`${journey.name}: signed identity verified and runtime errors absent`, journey.authenticatedBeforePrivateRead
          && !journey.errors.length, { verified: journey.authenticatedBeforePrivateRead, errors: journey.errors })
        const tail = journey.deferredTail?.rendererCpuMs
        const inclusive = journey.includingDeferredTail?.rendererCpuMs
        check(`${journey.name}: deferred work remains in the inclusive total`, Number.isFinite(tail) && Number.isFinite(inclusive)
          && Math.abs(complete + tail - inclusive) < 0.001, { complete, tail, includingDeferredTail: inclusive })
        check(`${journey.name}: every phase includes API, proxy and other server costs`,
          [...phases, "deferred-tail", "including-deferred-tail"].every(phase => serverGroups.every(service => {
            const counters = stageFor(journey, phase)?.server?.[service]
            return Number.isFinite(counters?.cpuMs) && Number.isFinite(counters?.rssBytes)
          })), { requiredGroups: serverGroups })
        check(`${journey.name}: every phase includes byte, heap, preload and other declared metrics`,
          [...phases, "deferred-tail", "including-deferred-tail"].every(phase => metrics.every(metric =>
            Number.isFinite(stageFor(journey, phase)?.[metric]))), { requiredMetrics: metrics })
      }
    }
    const both = [...passed.baseline, ...passed.candidate]
    check(`${entry}/${cache}: identical completed action outputs`, both.length && unique(both.map(parityKey)).length === 1,
      unique(both.map(journey => journey.outputSha256)))
    check(`${entry}/${cache}: identical accessibility violations`, both.length && unique(both.map(accessibilityKey)).length === 1,
      unique(both.map(accessibilityKey)))
    const stages = Object.fromEntries([...phases, "deferred-tail", "including-deferred-tail"].map(phase => {
      const armMetrics = Object.fromEntries(["baseline", "candidate"].map(arm => {
        const stages = passed[arm].map(journey => stageFor(journey, phase)).filter(Boolean)
        return [arm, {
          ...Object.fromEntries(metrics.map(metric => [metric, distribution(stages.map(stage => stage[metric]).filter(Number.isFinite))])),
          server: Object.fromEntries(serverGroups.map(service => [service,
            Object.fromEntries(["cpuMs", "rssBytes"].map(metric => [metric,
              distribution(stages.map(stage => stage.server?.[service]?.[metric]).filter(Number.isFinite))]))])),
        }]
      }))
      const before = armMetrics.baseline.rendererCpuMs.median
      const after = armMetrics.candidate.rendererCpuMs.median
      return [phase, { ...armMetrics, rendererCpuFactor: before > 0 && after > 0 ? before / after : null,
        candidateCpuFraction: before > 0 && after !== null ? after / before : null }]
    }))
    cases.push({ entry, cache, offered: Object.fromEntries(Object.entries(byArm).map(([arm, rows]) => [arm, rows.length])),
      incomplete: Object.fromEntries(Object.entries(byArm).map(([arm, rows]) => [arm, rows.filter(row => row.status !== "PASS").length])),
      stages, firstActionTargetMet: stages["first-action"].rendererCpuFactor !== null && stages["first-action"].rendererCpuFactor >= 100 })
  }
  const qualityPassed = assertions.every(assertion => assertion.pass)
  const cpuTargetMet = qualityPassed && cases.every(item => item.firstActionTargetMet)
  const inventory = runs.map(run => ({ file: run.file, arm: run.arm, kind: run.kind, status: run.report.status,
    buildId: run.report.source?.buildId, timedOffered: run.report.journeys?.length ?? 0,
    timedIncomplete: run.report.journeys?.filter(journey => journey.status !== "PASS").length ?? 0,
    diagnosticOffered: run.report.diagnostics?.length ?? 0,
    continuityStatus: run.report.continuity?.status ?? null, continuitySteps: run.report.continuity?.steps?.length ?? 0,
    hydrationProbeStatus: run.report.hydrationProbe?.status ?? null, hydrationAttempts: run.report.hydrationProbe?.attempts?.length ?? 0,
    failures: run.report.failures ?? [] }))
  return { schema: "centropy.route-startup-comparison/v1", status: !qualityPassed ? "QUALITY_OR_MEASUREMENT_FAILURE"
    : cpuTargetMet ? "PASS_100X" : "QUALITY_PASS_100X_NOT_MET", qualityPassed, cpuTargetMet,
    target: { metric: "renderer process CPU through first complete verified action", maximumCandidateFraction: 0.01,
      aggregation: "median of all successful timed samples; any incomplete scored run fails qualification", minimumSamples },
    qualifications: unique(scored.map(run => run.report.qualification)),
    measurement: scored[0]?.report.measurement ?? null, cases, assertions, inventory }
}

async function main() {
  const options = Object.fromEntries(process.argv.slice(2).map(arg => {
    const match = /^--([^=]+)=(.+)$/.exec(arg)
    assert(match, "Use --manifest=<file> --out=<file> [--require-target=1]")
    return [match[1], match[2]]
  }))
  assert(options.manifest && options.out)
  const manifest = JSON.parse(await readFile(options.manifest, "utf8"))
  const runs = await Promise.all(manifest.runs.map(async run => {
    const bytes = await readFile(resolve(dirname(options.manifest), run.file))
    // Published diagnostic coverage is large and losslessly compressed. Read
    // those exact observations without requiring an untracked extraction step.
    return { ...run, report: JSON.parse((run.file.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8")) }
  }))
  const report = compareReports(runs, manifest.minimumSamples ?? 3)
  await mkdir(dirname(resolve(options.out)), { recursive: true })
  await writeFile(options.out, JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify({ status: report.status, cases: report.cases.map(item => ({ entry: item.entry, cache: item.cache,
    firstActionFactor: item.stages["first-action"].rendererCpuFactor, entireJourneyFactor: item.stages.complete.rendererCpuFactor,
    firstActionTargetMet: item.firstActionTargetMet })), failures: report.assertions.filter(assertion => !assertion.pass) }, null, 2))
  assert(report.qualityPassed, "Route output, accessibility or measurement qualification failed")
  if (options["require-target"] === "1") assert(report.cpuTargetMet, "The measured 100x renderer CPU target was not met")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error => { console.error(error.stack ?? error); process.exitCode = 1 })
