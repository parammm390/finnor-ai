import { relayEvents } from "../event-stream"

// The JSON catch-all buffers the body, so instruction events use a dedicated streaming route.
export const runtime = "edge"

export async function GET(req: Request): Promise<Response> {
  const OS_API = process.env.FINNOR_OS_API_URL ?? process.env.NEXT_PUBLIC_OS_API_URL
  if (!OS_API) return Response.json({ error: "Centropy proxy is not configured" }, { status: 500 })

  const incoming = new URL(req.url)
  const headerAuth = req.headers.get("authorization")
  // Tokens in URLs leak into access logs, browser history, telemetry, and referrer
  // surfaces. The browser transport uses authenticated streaming fetch, so this
  // relay accepts the Authorization header only.
  const bearer = headerAuth?.startsWith("Bearer ") ? headerAuth.slice("Bearer ".length) : null
  if (!bearer) return Response.json({ error: "Sign in required" }, { status: 401 })

  const instructionId = incoming.searchParams.get("instructionId")
  if (!instructionId) return Response.json({ error: "instructionId is required" }, { status: 400 })

  const upstreamUrl = new URL(`${OS_API}/api/stream`)
  upstreamUrl.searchParams.set("instructionId", instructionId)
  if (incoming.searchParams.get("awaitIntake") === "1") upstreamUrl.searchParams.set("awaitIntake", "1")

  const headers: Record<string, string> = { authorization: `Bearer ${bearer}` }
  // Forwarded verbatim so a browser EventSource's own automatic Last-Event-ID
  // resume (P3.T9's own real resume point — instruction_events.seq itself) works
  // end-to-end through this relay, not just direct-to-backend.
  const lastEventId = req.headers.get("last-event-id")
  if (lastEventId) headers["last-event-id"] = lastEventId

  try {
    return await relayEvents(req, upstreamUrl, headers)
  } catch {
    return Response.json({ error: "Instruction stream unavailable" }, { status: 503 })
  }
}
