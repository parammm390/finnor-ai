import { expect, test, vi } from "vitest"
import { POST } from "./route"

const sinks = vi.hoisted(() => ({ save: vi.fn(), notify: vi.fn() }))
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ from: () => ({ insert: sinks.save }) }) }))
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: sinks.notify }) } }))
vi.mock("@/lib/env", () => ({
  serverEnv: {
    supabaseUrl: "https://example.invalid",
    supabaseServiceRoleKey: "test",
    gmailUser: "noreply@example.invalid",
    gmailAppPassword: "test",
  },
}))

async function request() {
  const body = new FormData()
  body.set("name", "Test Analyst")
  body.set("email", "analyst@example.com")
  body.set("company", "Fictional Capital")
  body.set("workflow", "Centropy demo request · Principal · Diligence")
  return POST(new Request("https://example.invalid/api/contact", { method: "POST", body }))
}

test("no confirmation when neither destination accepted the demo request", async () => {
  sinks.save.mockResolvedValue({ error: { message: "storage offline" } })
  sinks.notify.mockRejectedValue(new Error("transport unavailable"))
  const response = await request()
  expect(response.status).toBe(503)
  expect((await response.json()).success).not.toBe(true)
})
test("either a persisted lead or an accepted notification is a valid receipt", async () => {
  sinks.save.mockResolvedValue({ error: null })
  sinks.notify.mockRejectedValue(new Error("transport unavailable"))
  expect((await request()).status).toBe(200)
  sinks.save.mockRejectedValue(new Error("storage unavailable"))
  sinks.notify.mockResolvedValue({ accepted: ["sales@example.invalid"] })
  expect((await request()).status).toBe(200)
})
