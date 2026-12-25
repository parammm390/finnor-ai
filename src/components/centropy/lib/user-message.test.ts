import { describe, expect, it } from "vitest"
import { z } from "zod"
import { CentropyApiError } from "./api"
import { userMessage } from "./user-message"

describe("userMessage", () => {
  it("hides schema failures behind the fallback", () => {
    let cause: unknown
    try { z.object({ works: z.array(z.string()) }).parse({}) } catch (error) { cause = error }
    expect(userMessage(cause, "Active Work unavailable")).toBe("Active Work unavailable")
  })

  it("hides raw JSON payloads", () => {
    expect(userMessage(new Error('{"code":"invalid_type"}'), "Search unavailable")).toBe("Search unavailable")
    expect(userMessage(new Error("  [ { } ]"), "Search unavailable")).toBe("Search unavailable")
  })

  it.each([
    "GET read-models/attention unavailable: Failed to fetch",
    "POST threads returned invalid JSON",
    "DELETE works/123 failed (502)",
    "PUT user-prefs timed out after 65 seconds",
    "Centropy backend timed out after 20 seconds",
    "Centropy proxy auth timed out after 20 seconds",
    "Artifact download unavailable: Failed to fetch",
  ])("uses the action's fallback for %s without losing the recovery data", message => {
    const details = { workId: "existing" }
    const error = new CentropyApiError(message, 502, true, details)
    expect(userMessage(error, "Review requests are unavailable.")).toBe("Review requests are unavailable.")
    expect(error).toMatchObject({ message, details, status: 502, retryable: true })
  })

  it("keeps deliberate client messages", () => {
    expect(userMessage(new CentropyApiError("Test key or sign in required", 401), "Unavailable")).toBe("Sign in required")
    expect(userMessage(new CentropyApiError("Access denied", 403), "Unavailable")).toBe("Access denied")
    expect(userMessage(new CentropyApiError("Sign in required", 401, false), "Unavailable")).toBe("Sign in required")
  })

  it("falls back for empty messages and non-errors", () => {
    expect(userMessage(new Error(""), "Unavailable")).toBe("Unavailable")
    expect(userMessage("boom", "Unavailable")).toBe("Unavailable")
    expect(userMessage(undefined, "Unavailable")).toBe("Unavailable")
  })
})
