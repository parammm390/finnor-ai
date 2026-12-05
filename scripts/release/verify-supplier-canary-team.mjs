import { loadContract } from "./release-policy.mjs"

const { supplierCanaryApp: app, supplierCanaryAuth: auth } = loadContract().topology
const teamId = app.organizationId
const token = process.env.VERCEL_TOKEN?.trim()
if (!token || !/^team_[A-Za-z0-9]+$/.test(teamId) || auth.organizationId !== teamId ||
    app.provider !== "vercel" || auth.provider !== "vercel") {
  throw new Error("Supplier canary publication requires the canonical Vercel team and release credential")
}

const response = await fetch(`https://api.vercel.com/v2/teams/${teamId}`, {
  headers: { authorization: `Bearer ${token}` },
  redirect: "error",
  signal: AbortSignal.timeout(15_000),
})
if (!response.ok) throw new Error(`Supplier canary team lookup returned HTTP ${response.status}`)
const team = await response.json()
if (team.id !== teamId || team.blocked || team.billing?.plan !== "hobby" || team.billing?.status !== "active") {
  throw new Error("Supplier canary publication requires the verified active Hobby team under the no-new-charge release constraint")
}
console.log(JSON.stringify({ provider: "vercel", plan: "hobby", active: true }))
