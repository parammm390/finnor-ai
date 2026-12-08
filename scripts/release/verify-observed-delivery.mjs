import { randomUUID } from "node:crypto"
import { appendFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { expectedRelease, loadContract } from "./release-policy.mjs"

const shaPattern = /^[0-9a-f]{40}$/
const migrationPattern = /^[a-z0-9_-]+\.sql$/
const components = ["frontend", "api", "worker", "realtime", "policySchema", "aiProvider", "publicReadback"]
const source = { frontend: "public-web-release", api: "origin-api", worker: "worker-heartbeats",
  realtime: "public-realtime-health", policySchema: "origin-database-readiness", aiProvider: "origin-model-readiness",
  publicReadback: "public-centropy-proxy" }

export function deliveryPrerequisites(target, jobs, configuration) {
  const failure = (stage, component, expected, observed) => ({ stage, component, expected, observed: observed ?? null })
  const legacy = /^true$/i.test(configuration.legacyEnabled)
  if (legacy && configuration.ec2Configured) return failure("configuration", "target", "exclusive target", "both")
  if (jobs.target !== "success") return failure("configuration", "target selection", "success", jobs.target)
  if (target !== (legacy ? "legacy" : configuration.ec2Configured ? "ec2" : null)) {
    return failure("configuration", "selected target", "configured exclusive target", target)
  }
  for (const [stage, component, expected, observed] of [
    ["configuration", "unselected deploy", "skipped", target === "ec2" ? jobs.legacy : jobs.activation],
    ["certification", "source certification", "success", jobs.certification],
    ["staging", "EC2 stage", target === "ec2" ? "success" : "skipped", jobs.stage],
    ["activation", target, "success", target === "ec2" ? jobs.activation : jobs.legacy],
  ]) if (expected !== observed) return failure(stage, component, expected, observed)
  return null
}

export function verifyObservedDelivery({ contract, commitSha, target, jobs, configuration, observations = {},
  priorCompatible, now = Date.now() }) {
  const profile = Object.hasOwn(contract.release.deliveryProfiles, target) ? contract.release.deliveryProfiles[target] : null
  const intended = {
    commitSha: shaPattern.test(commitSha) ? commitSha : null,
    target: profile ? target : null,
    migrationHead: contract.release.requiredMigrationHead,
    providerProfile: profile?.providerProfile ?? null,
  }
  let firstFailure = deliveryPrerequisites(target, jobs, configuration)
  const fail = (stage, component, expected, observed) => {
    firstFailure ??= { stage, component, expected, observed: observed ?? null }
  }
  if (!intended.commitSha) fail("configuration", "revision", "full Git SHA", null)
  if (!profile?.providerProfile || !Number.isSafeInteger(profile.maxObservationAgeSeconds) ||
      profile.maxObservationAgeSeconds <= 0 || !migrationPattern.test(intended.migrationHead)) {
    fail("configuration", "delivery profile", "complete production contract", null)
  }
  const extra = Object.keys(observations).filter(name => !components.includes(name))
  if (extra.length) fail("readback", "unexpected components", [], extra)
  for (const component of components) {
    const observation = observations[component]
    if (!observation) {
      fail("readback", component, source[component], null)
      continue
    }
    const observedAt = Date.parse(observation.observedAt)
    const age = now - observedAt
    if (!Number.isFinite(age) || age < 0 || age > profile?.maxObservationAgeSeconds * 1000) {
      fail("freshness", component, `0–${profile?.maxObservationAgeSeconds ?? 0} seconds old`, observation.observedAt)
    }
    const expected = { source: source[component], commitSha: intended.commitSha, target, ready: true,
      ...(component === "policySchema" ? { migrationHead: intended.migrationHead } : {}),
      ...(component === "aiProvider" ? { providerProfile: intended.providerProfile } : {}) }
    for (const [field, value] of Object.entries(expected)) {
      if (observation[field] !== value) fail("readback", component, { [field]: value }, { [field]: observation[field] ?? null })
    }
  }
  const compatible = shaPattern.test(priorCompatible?.commitSha) && priorCompatible.commitSha !== commitSha &&
    priorCompatible.migrationHead === intended.migrationHead
  return {
    schema: "finnor.observed-delivery.v1",
    verdict: firstFailure ? "not_delivered" : "delivered",
    verifiedAt: new Date(now).toISOString(),
    intended,
    observations,
    firstFailure,
    priorCompatible: compatible ? priorCompatible : null,
  }
}

async function fetchObservation(base, path) {
  const observedAt = new Date().toISOString()
  const url = new URL(path, base)
  url.searchParams.set("_release_readback", randomUUID())
  const response = await fetch(url, {
    headers: { "cache-control": "no-cache, no-store" },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20_000),
  })
  if (Number(response.headers.get("age")) !== 0) return null
  return { observedAt, status: response.status, body: await response.json() }
}

function routeProfile(release, role, instance) {
  const id = release?.deploymentId
  if (typeof id !== "string") return null
  if (/^dpl_[a-z0-9]+$/i.test(id)) return "legacy"
  if (role === "frontend" && /^i-[a-f0-9]{17}$/.test(instance ?? "") && id === `${instance}-frontend`) return "ec2"
  if (role === "api" && /^finnor-[0-9a-f]{12}-[0-9a-f]{16}-api$/.test(id)) return "ec2"
  return null
}

export async function collectDeliveryObservations({ contract, commitSha, instance, runtime, read = fetchObservation }) {
  const { frontend, worker } = contract.topology
  const expected = expectedRelease(commitSha)
  const observations = {}
  function record(component, observedAt, release, target, ready, detail) {
    observations[component] = { source: source[component], observedAt,
      commitSha: shaPattern.test(release?.commitSha) ? release.commitSha : null,
      target: target === "ec2" || target === "legacy" ? target : null, ready, ...detail }
  }
  function certified(release, service) {
    return release?.service === service && release.traceable === true &&
      ["source", "environment", "buildId", "version"].every(field => release[field] === expected[field])
  }
  const [site, proxy, realtime] = await Promise.all([
    [frontend.productionUrl, "/api/release"],
    [frontend.productionUrl, "/api/centropy/health"],
    [worker.sseGatewayUrl, "/healthz"],
  ].map(([base, path]) => Promise.resolve().then(() => read(base, path)).catch(() => null)))
  if (site) record("frontend", site.observedAt, site.body, routeProfile(site.body, "frontend", instance),
    site.status === 200 && certified(site.body, "finnor-frontend"))
  if (proxy) {
    const release = proxy.body?.provenance
    record("publicReadback", proxy.observedAt, release, routeProfile(release, "api", instance),
      proxy.status === 200 && proxy.body?.ok === true && proxy.body.release === release?.commitSha &&
      certified(release, "finnor-api") && release?.deploymentId === runtime?.deploymentId)
  }
  if (realtime) {
    const release = realtime.body?.release
    record("realtime", realtime.observedAt, release, realtime.body?.target,
      realtime.status === 200 && realtime.body?.ok === true && realtime.body.realtime === true &&
      certified(release, "finnor-worker") && ["jobs", "realtime", "sse"].every(
        capability => Array.isArray(realtime.body.capabilities) && realtime.body.capabilities.includes(capability)))
  }
  if (runtime) {
    const target = routeProfile(runtime, "api", instance)
    record("api", runtime.observedAt, runtime, target, runtime.apiReady === true)
    const workerTarget = runtime.workerPlacement === `ec2:${contract.release.deliveryProfiles.ec2.accountId}:${worker.region}:${instance}`
      ? "ec2" : runtime.workerPlacement === `ecs:${worker.region}:${worker.accountId}` ? "legacy" : null
    record("worker", runtime.oldestComputeHeartbeatAt, runtime, workerTarget, runtime.workerReady === true)
    record("policySchema", runtime.observedAt, runtime, target, runtime.policyReady === true,
      { migrationHead: migrationPattern.test(runtime.migrationHead) ? runtime.migrationHead : null })
    record("aiProvider", runtime.observedAt, runtime, target, runtime.providerReady === true,
      { providerProfile: ["bedrock-mantle", "bedrock-iam", "other"].includes(runtime.providerProfile) ? runtime.providerProfile : null })
  }
  return observations
}

function fromOutput(value) {
  try { return JSON.parse(value) } catch { return null }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const env = process.env
  const contract = loadContract()
  const [mode, output] = process.argv.slice(2)
  if (mode === "--output" && output) {
    const target = env.RELEASE_TARGET
    const configuration = { legacyEnabled: env.LEGACY_ENABLED, ec2Configured: env.EC2_CONFIGURED === "true" }
    const jobs = { target: env.TARGET_RESULT, certification: env.CERTIFICATION_RESULT,
      legacy: env.DEPLOY_RESULT, stage: env.EC2_STAGE_RESULT, activation: env.EC2_DEPLOY_RESULT }
    const evidence = fromOutput(target === "ec2" ? env.EC2_DELIVERY_READBACK : env.LEGACY_DELIVERY_READBACK)
    const commitSha = env.GITHUB_SHA
    const observations = shaPattern.test(commitSha) && !deliveryPrerequisites(target, jobs, configuration)
      ? await collectDeliveryObservations({ contract, commitSha, instance: env.EC2_INSTANCE, runtime: evidence?.runtime }) : {}
    const receipt = verifyObservedDelivery({ contract, commitSha, target, jobs, configuration, observations,
      priorCompatible: target === "ec2" ? evidence?.priorCompatible : null })
    const summary = JSON.stringify(receipt, null, 2) + "\n"
    writeFileSync(output, summary)
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY,
      `### Production delivery: ${receipt.verdict}\n\n\`\`\`json\n${summary}\`\`\`\n`)
    console.log(`Production delivery: ${receipt.verdict}`)
    process.exitCode = receipt.verdict === "delivered" ? 0 : 1
  } else {
    throw new Error("Use --output <receipt.json>")
  }
}
