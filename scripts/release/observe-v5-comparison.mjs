// Read-only capture. A matching public release is not supplier, worker-fleet or protected delivery admission.
import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { expectedRelease, loadContract } from "./release-policy.mjs"

export const frozen = Object.freeze({
  integrated: "6d73961b32493ed0584f8d98058e7421b0d6c151",
  served: "df83594d4b7378d3d81be51482084386b398ad65",
  candidate313: "4d40c473af168abbc70733125e7215691225d071",
})
const specs = [
  ["frontend", "/api/release", "finnor-frontend"],
  ["api", "/api/centropy/health", "finnor-api"],
  ["realtime", "/healthz", "finnor-worker"],
]
const hex = /^[0-9a-f]{40}$/

export function publicEvidence(name, service, response) {
  if (!response) return { matched: false, sha: null }
  const { status, body, cacheAge } = response
  const value = name === "frontend" ? body : name === "api" ? body?.provenance : body?.release
  const sha = hex.test(value?.commitSha) ? value.commitSha : null
  const metadata = expectedRelease(frozen.served)
  const healthy = name === "frontend" || (body?.ok === true && (
    name === "api" ? body.release === sha : body.realtime === true &&
      ["jobs","realtime","sse"].every(cap => Array.isArray(body.capabilities) && body.capabilities.includes(cap))))
  return { matched: status === 200 && (cacheAge === null || /^0+$/.test(cacheAge)) && healthy &&
    value?.service === service && value.traceable === true && Object.entries(metadata).every(([k,v]) => value[k] === v),
    sha, httpStatus: status, cacheAge, observedAt: response.observedAt, responseSha256: response.responseSha256 }
}

export function qualifyCuts(refs, observations) {
  const get = ref => refs.match(new RegExp("^([0-9a-f]{40})\\s+" + ref + "$", "m"))?.[1] ?? null
  const integrated = get("refs/heads/main"), candidate313 = get("refs/pull/313/head")
  const publicServices = Object.fromEntries(specs.map(([name,,service]) => [name, publicEvidence(name,service,observations[name])]))
  return { schema:"finnor.v5.comparison-cuts.v1", capturedAt:new Date().toISOString(), expected:frozen,
    integrated, candidate313, publicServices, matched: integrated===frozen.integrated &&
      candidate313===frozen.candidate313 && Object.values(publicServices).every(row=>row.matched),
    qualification:"SOURCE_REFS_AND_PUBLIC_PROVENANCE_ONLY", protectedDelivery:"UNVERIFIED" }
}

async function main() {
  const [out,...extra] = process.argv.slice(2)
  if (!out || extra.length) throw Error("Usage: node scripts/release/observe-v5-comparison.mjs NEW_JSON_FILE")
  const { topology, canonicalGit } = loadContract()
  // Do not silently refreeze if a new merge, candidate, or publication appears.
  const refs = execFileSync("git",["ls-remote","https://github.com/"+canonicalGit.repository+".git",
    "refs/heads/main","refs/pull/313/head"],{encoding:"utf8",timeout:25000})
  const observations = Object.fromEntries(await Promise.all(specs.map(async ([name,pathname]) => {
    const url = new URL(pathname, name==="realtime" ? topology.worker.sseGatewayUrl : topology.frontend.productionUrl)
    url.searchParams.set("_release_readback",randomUUID())
    try {
      const response = await fetch(url,{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(20000),
        headers:{"cache-control":"no-cache, no-store"}})
      const raw = await response.text()
      return [name,{status:response.status,cacheAge:response.headers.get("age"),observedAt:new Date().toISOString(),
        responseSha256:createHash("sha256").update(raw).digest("hex"),body:JSON.parse(raw)}]
    } catch { return [name,null] }
  })))
  const receipt=qualifyCuts(refs,observations)
  writeFileSync(out,JSON.stringify(receipt,null,2)+"\n",{flag:"wx",mode:0o600})
  if (!receipt.matched) process.exitCode=1
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main()
