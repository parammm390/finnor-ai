export const dynamic = "force-dynamic"

export async function GET(): Promise<Response> {
  const upstream = process.env.FINNOR_OS_API_URL ?? process.env.NEXT_PUBLIC_OS_API_URL
  try {
    if (upstream) {
      const response = await fetch(new URL("/api/ready", upstream), {
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      })
      return Response.json(await response.json(), {
        status: response.status, headers: { "cache-control": "no-store" },
      })
    }
  } catch {
    // A frontend with an unreachable API is not ready.
  }
  return Response.json({ ok: false, state: "not-ready" }, {
    status: 503, headers: { "cache-control": "no-store" },
  })
}
