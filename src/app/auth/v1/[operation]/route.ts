async function forward(request: Request, { params }: { params: Promise<{ operation: string }> }) {
  if (process.env.NODE_ENV !== "development" || process.env.FINNOR_ENVIRONMENT !== "ordinary_disposable"
    || process.env.NEXT_PUBLIC_CENTROPY_PREVIEW_AUTH !== "1") return new Response(null, { status: 404 })

  const { operation } = await params
  const grant = new URL(request.url).searchParams.get("grant_type")
  const upstream = new URL("http://127.0.0.1:54321/auth/v1/")
  if (operation === "token" && request.method === "POST" && (grant === "password" || grant === "refresh_token")) {
    upstream.pathname += "token"
    upstream.searchParams.set("grant_type", grant)
  } else if (operation === "logout" && request.method === "POST") {
    upstream.pathname += "logout"
    const scope = new URL(request.url).searchParams.get("scope")
    if (scope === "local" || scope === "global" || scope === "others") upstream.searchParams.set("scope", scope)
  } else if (operation === "user" && request.method === "GET") {
    upstream.pathname += "user"
  } else {
    return new Response(null, { status: 404 })
  }

  if (!request.headers.get("apikey")) return new Response(null, { status: 400 })
  const headers = new Headers()
  for (const key of ["authorization", "apikey", "content-type", "x-client-info", "x-supabase-api-version"]) {
    const value = request.headers.get(key)
    if (value) headers.set(key, value)
  }
  try {
    const response = await fetch(upstream, {
      method: request.method, headers, body: request.method === "POST" ? await request.text() : undefined,
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000),
    })
    const responseHeaders = new Headers({ "cache-control": "no-store" })
    for (const key of ["content-type", "x-sb-error-code", "x-supabase-api-version"]) {
      const value = response.headers.get(key)
      if (value) responseHeaders.set(key, value)
    }
    return new Response(response.body, { status: response.status, headers: responseHeaders })
  } catch {
    return new Response(null, { status: 502 })
  }
}

export { forward as GET, forward as POST }
