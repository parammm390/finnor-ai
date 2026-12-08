import { afterEach, describe, expect, it, vi } from "vitest"

describe("CENTROPY browser authentication configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.doUnmock("@supabase/supabase-js")
    vi.resetModules()
  })

  it("fails closed with an actionable error when public Supabase settings are absent", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "")
    const auth = await import("./supabase-browser")
    expect(auth.isSupabaseBrowserConfigured()).toBe(false)
    await expect(auth.getSupabaseBrowser()).rejects.toThrow("CENTROPY authentication is not configured for this deployment.")
  })

  it("uses the page origin for preview auth while retaining the local session key", async () => {
    vi.stubEnv("NEXT_PUBLIC_CENTROPY_PREVIEW_AUTH", "1")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321")
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test-key")
    vi.stubGlobal("window", { location: { origin: "https://forwarded.example" } })
    const createClient = vi.fn()
    vi.doMock("@supabase/supabase-js", () => ({ createClient }))

    const auth = await import("./supabase-browser")
    await auth.getSupabaseBrowser()
    expect(createClient).toHaveBeenCalledWith("https://forwarded.example", "anon-test-key", {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: "sb-127-auth-token" },
    })
  })
})
