import { pathToFileURL } from "node:url"
import { loadContract } from "./release-policy.mjs"

const checks = [
  { origin: "frontend", path: "/api/release", service: "finnor-frontend", provenance: body => body },
  { origin: "frontend", path: "/api/centropy/health", service: "finnor-api",
    provenance: body => body?.ok === true && body.release === body.provenance?.commitSha && body.provenance },
  { origin: "realtime", path: "/healthz", service: "finnor-worker",
    provenance: body => body?.ok === true && body.realtime === true && body.release },
]

export async function verifyEc2Origins(expectedSha, readJson, { certified = false, ec2AiCapacity } = {}) {
  if (!/^[0-9a-f]{40}$/.test(expectedSha ?? "")) throw new Error("Missing exact merged release revision")
  const shortSha = expectedSha.slice(0, 12)
  const results = await Promise.allSettled(checks.map(async check => {
    const disabledRealtime = check.origin === "realtime" && ec2AiCapacity === "disabled"
    const body = await readJson(check.origin, check.path, disabledRealtime ? 503 : undefined)
    const release = disabledRealtime
      ? body?.ok === false && body.realtime === false && body.state === "disabled" && body.code === "no_upstream" && body.release
      : check.provenance(body)
    if (release?.service !== (disabledRealtime ? "finnor-realtime-origin" : check.service) || release.environment !== "production" ||
        release.traceable !== true || release.commitSha !== expectedSha) {
      throw new Error(`${check.service} did not report the certified revision ${expectedSha}`)
    }
    if (certified && (release.source !== "github-actions" || release.buildId !== `finnor-${shortSha}` ||
        release.version !== `0.1.0+${shortSha}`)) {
      throw new Error(`${check.service} did not report the certified build identity`)
    }
  }))
  const failures = results.flatMap((result, index) => {
    if (result.status === "fulfilled") return []
    const { origin, path } = checks[index]
    return [`${origin}${path}: ${result.reason.message}`]
  })
  if (failures.length) throw new Error(failures.join("; "))
  return { commitSha: expectedSha, origins: checks.map(({ origin, path }) => origin + path) }
}

export function requestEc2Origin(origin, path, timeoutMs = 20_000) {
  return fetch(new URL(path, origin), {
    // The routing change can close idle connections as readback starts.
    headers: { connection: "close" },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  }).catch(error => {
    throw new Error(error.cause?.code ?? error.message)
  })
}

export function readEc2OriginJson(origins) {
  return async (name, path, expectedStatus) => {
    const response = await requestEc2Origin(origins[name], path)
    if (expectedStatus === undefined ? !response.ok : response.status !== expectedStatus) {
      throw new Error(`returned HTTP ${response.status}`)
    }
    return response.json()
  }
}

export function publicEc2Origins() {
  const { topology } = loadContract()
  return { frontend: topology.frontend.productionUrl, realtime: topology.worker.sseGatewayUrl }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await verifyEc2Origins(process.argv[2], readEc2OriginJson(publicEc2Origins()),
    { ec2AiCapacity: loadContract().release.ec2AiCapacity })
    .then(receipt => console.log(JSON.stringify(receipt)))
    .catch(error => {
      console.error(error.message)
      process.exitCode = 1
    })
}
