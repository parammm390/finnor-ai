import { pathToFileURL } from "node:url"
import { loadContract } from "./release-policy.mjs"
import { verifySupplierCanaryRelease } from "./verify-supplier-canary-release.mjs"
import { vercelProtectionHeaders } from "./vercel-protection.mjs"

const components = ["supplierCanaryApp", "supplierCanaryAuth"]

export function supplierPublicationBlock(component, result) {
  if (!components.includes(component) || result.status === 0) return null
  if (!/team exceeded (?:our |the )?fair[- ]use limits and has been blocked/i.test(`${result.stderr}\n${result.stdout}`)) return null
  return `Vercel blocked ${component} because the team exceeded fair-use limits. Resolve the restriction with Vercel before rerunning the certified release. EC2 staging and activation require both verified supplier canaries.`
}

export async function verifySupplierCanaryPrerequisites(commitSha) {
  const topology = loadContract().topology
  for (const component of components) vercelProtectionHeaders(component)

  if (commitSha !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error("Supplier canary preflight requires the exact GitHub commit")
    const short = commitSha.slice(0, 12)
    const aliases = await Promise.allSettled(components.map(component => verifySupplierCanaryRelease(
      component, topology[component].productionUrl, commitSha, `finnor-${short}`, `0.1.0+${short}`,
    )))
    if (aliases.every(alias => alias.status === "fulfilled")) return { provider: "vercel", aliases: "current" }
  }

  const { supplierCanaryApp: app, supplierCanaryAuth: auth } = topology
  const teamId = app.organizationId
  if (!/^team_[A-Za-z0-9]+$/.test(teamId) || auth.organizationId !== teamId ||
      app.provider !== "vercel" || auth.provider !== "vercel") {
    throw new Error("Supplier canary publication requires the canonical Vercel team")
  }
  const token = process.env.VERCEL_TOKEN?.trim()
  if (!token) throw new Error("VERCEL_TOKEN is required to publish supplier canaries")

  const response = await fetch(`https://api.vercel.com/v2/teams/${teamId}`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error("Supplier canary team lookup could not reach Vercel") })
  if (!response.ok) throw new Error(`Supplier canary team lookup returned HTTP ${response.status}`)
  const team = await response.json().catch(() => null)
  if (team?.id === teamId && team.blocked) throw new Error("Vercel has blocked the supplier team. Resolve the team restriction before rerunning the release.")
  if (team?.id !== teamId || team.billing?.plan !== "hobby" || team.billing?.status !== "active") {
    throw new Error("Supplier canary publication requires the verified active Hobby team under the no-new-charge release constraint")
  }
  return { provider: "vercel", plan: "hobby", active: true }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const commitSha = process.argv[2] === "--preflight" ? process.env.GITHUB_SHA ?? "" : undefined
    console.log(JSON.stringify(await verifySupplierCanaryPrerequisites(commitSha)))
  } catch (error) {
    const message = String(error.message).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")
    console.error(`::error title=Supplier canary prerequisites::${message}`)
    process.exitCode = 1
  }
}
