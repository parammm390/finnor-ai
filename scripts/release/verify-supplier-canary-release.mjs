import { pathToFileURL } from "node:url"
import { assertSupplierCanaryRelease } from "./p8-water-retirement-policy.mjs"
import { loadContract } from "./release-policy.mjs"
import { vercelProtectionHeaders } from "./vercel-protection.mjs"

export async function verifySupplierCanaryRelease(component, baseUrl, commitSha, buildId, version) {
  const contract = loadContract()
  const target = contract.topology[component]
  const expected = {
    commitSha,
    buildId,
    version,
    environment: "production",
    source: process.env.FINNOR_RELEASE_SOURCE || "github-actions",
  }
  const url = `${baseUrl.replace(/\/$/, "")}${target.releasePath}`
  const response = await fetch(url, {
    headers: vercelProtectionHeaders(component),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(`${component} release endpoint failed with HTTP ${response.status}`)
  assertSupplierCanaryRelease(component, body, expected, target, contract.release.requiredMigrationHead)
  return {
    ok: true,
    component,
    url,
    role: body.role,
    commitSha: body.commitSha,
    deploymentId: body.deploymentId,
    migrationHead: body.migrationHead,
    cutoverProtocol: body.cutoverProtocol,
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [component, baseUrl, commitSha, buildId, version] = process.argv.slice(2)
  if (!["supplierCanaryApp", "supplierCanaryAuth"].includes(component) || !baseUrl || !commitSha || !buildId || !version) {
    console.error("Usage: node scripts/release/verify-supplier-canary-release.mjs <supplierCanaryApp|supplierCanaryAuth> <url> <commit-sha> <build-id> <version>")
    process.exit(2)
  }
  console.log(JSON.stringify(await verifySupplierCanaryRelease(component, baseUrl, commitSha, buildId, version), null, 2))
}
