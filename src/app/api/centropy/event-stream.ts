// The framework may abort with its own ResponseAborted error. End the local
// read normally and cancel the upstream stream without forwarding that error
// across runtimes. Pull one chunk at a time so the browser sets the pace.
export async function relayEvents(request: Request, url: URL, headers: Record<string, string>) {
  const signal = request.signal
  const disconnected = () => new Response(null, { status: 499 })
  if (signal.aborted) return disconnected()
  const opening = new AbortController()
  const stopOpening = () => opening.abort()
  signal.addEventListener("abort", stopOpening, { once: true })
  let upstream: Response
  try {
    upstream = await fetch(url, { headers, cache: "no-store", redirect: "error", signal: opening.signal })
  } catch (error) {
    if (signal.aborted) return disconnected()
    throw error
  } finally {
    signal.removeEventListener("abort", stopOpening)
  }
  const init = {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "text/event-stream",
      "cache-control": "private, no-store, no-transform",
    },
  }
  if (!upstream.body) return new Response(null, init)
  const reader = upstream.body.getReader()
  let closed = false
  let cancelled = false
  const finish = () => {
    closed = true
    signal.removeEventListener("abort", cancel)
  }
  const cancel = () => {
    if (closed) return
    finish()
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) {
    cancel()
    return disconnected()
  }
  return new Response(new ReadableStream<Uint8Array>({
    async pull(target) {
      if (closed) return target.close()
      try {
        const chunk = await reader.read()
        if (cancelled) return
        if (closed || chunk.done) {
          finish()
          target.close()
        } else target.enqueue(chunk.value)
      } catch (error) {
        finish()
        if (cancelled) return
        if (signal.aborted) target.close()
        else target.error(error)
      }
    },
    cancel() { cancelled = true; cancel() },
  }, { highWaterMark: 0 }), init)
}
