import { afterEach, expect, test, vi } from "vitest"

const sdk = vi.hoisted(() => ({ init: vi.fn(), captureRequestError: vi.fn() }))
vi.mock("@sentry/nextjs", () => sdk)
vi.mock("./browser-monitoring", () => ({ browserMonitoring: sdk }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.resetModules()
})

test("the browser skips reporting when only a server DSN is configured", async () => {
  vi.stubGlobal("window", {})
  vi.stubEnv("SENTRY_DSN", "https://server@example.invalid/2")
  vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "")
  const { browserMonitoring } = await vi.importActual<typeof import("./browser-monitoring")>("./browser-monitoring")
  expect(browserMonitoring).toBeUndefined()
})

test("the EC2 browser build uses the public destination and certified commit", async () => {
  vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://browser@example.invalid/1")
  vi.stubEnv("NEXT_PUBLIC_FINNOR_COMMIT_SHA", "a".repeat(40))
  vi.stubEnv("NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA", "b".repeat(40))
  await import("../../instrumentation-client")
  expect(sdk.init).toHaveBeenCalledWith(expect.objectContaining({
    dsn: "https://browser@example.invalid/1",
    release: "a".repeat(40),
  }))
})

test("server reporting requires its own DSN and prefers runtime release metadata", async () => {
  vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://browser@example.invalid/1")
  vi.stubEnv("NEXT_PUBLIC_FINNOR_COMMIT_SHA", "a".repeat(40))
  vi.stubEnv("SENTRY_DSN", "")
  const { register, onRequestError } = await import("../../instrumentation")
  register()
  expect(sdk.init).not.toHaveBeenCalled()
  vi.stubEnv("SENTRY_DSN", "https://server@example.invalid/2")
  vi.stubEnv("FINNOR_COMMIT_SHA", "c".repeat(40))
  vi.stubEnv("FINNOR_ENVIRONMENT", "production")
  register()
  expect(sdk.init).toHaveBeenCalledWith(expect.objectContaining({
    dsn: "https://server@example.invalid/2",
    release: "c".repeat(40),
    environment: "production",
  }))
  expect(onRequestError).toBe(sdk.captureRequestError)
})
