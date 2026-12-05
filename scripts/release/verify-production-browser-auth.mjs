import { loadContract } from "./release-policy.mjs"

const { database, frontend } = loadContract().topology
const origin = database.supabaseUrl
if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(origin)) {
  throw new Error("The production contract must identify a canonical Supabase origin")
}

const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key ?? "")) {
  throw new Error("Set FINNOR_PRODUCTION_SUPABASE_PUBLISHABLE_KEY to the publishable key for the production Supabase project")
}

const response = await fetch(new URL("/auth/v1/settings", origin), {
  headers: { apikey: key, accept: "application/json" },
  redirect: "error",
  signal: AbortSignal.timeout(10_000),
})
if (!response.ok) {
  throw new Error(`The production Supabase project rejected the browser key (HTTP ${response.status})`)
}
const settings = await response.json()
if (!settings?.external || typeof settings.external !== "object") {
  throw new Error("The production Supabase project did not return Auth settings")
}

const callback = new URL("/api/auth/callback", frontend.productionUrl)
const signIn = new URL("/api/auth/sign-in", frontend.productionUrl)
signIn.searchParams.set("returnTo", "/centropy")
const redirect = await fetch(signIn, {
  cache: "no-store",
  redirect: "manual",
  signal: AbortSignal.timeout(10_000),
})
const authorize = URL.parse(redirect.headers.get("location") ?? "")
const query = authorize?.searchParams
if (![302, 303, 307].includes(redirect.status) || authorize?.origin !== "https://api.workos.com"
    || authorize.pathname !== "/user_management/authorize"
    || authorize.username || authorize.password || authorize.hash
    || query.getAll("redirect_uri").length !== 1 || query.get("redirect_uri") !== callback.href
    || query.get("provider") !== "authkit" || query.get("response_type") !== "code"
    || !/^client_[A-Za-z0-9]+$/.test(query.get("client_id") ?? "")) {
  throw new Error("Live FINNOR sign-in did not confirm the WorkOS provider and production callback")
}

console.log(`NEXT_PUBLIC_SUPABASE_URL=${origin}`)
console.log("NEXT_PUBLIC_FINNOR_AUTH_PROVIDER=workos")
console.log(`NEXT_PUBLIC_WORKOS_REDIRECT_URI=${callback.href}`)
