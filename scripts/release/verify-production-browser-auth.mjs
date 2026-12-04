import { loadContract } from "./release-policy.mjs"

const origin = loadContract().topology.database.supabaseUrl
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

console.log(`NEXT_PUBLIC_SUPABASE_URL=${origin}`)
