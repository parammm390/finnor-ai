import { once } from "node:events"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import { relayEvents } from "./event-stream"

// stopping a live feed retires the upstream reader even during an outstanding read.
// Regression property
it("streams and resumes from the last event without leaving a disconnected reader", async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    const next = Number(req.headers["last-event-id"] ?? 0) + 1
    res.write(`id: ${next}\ndata: open\n\n`)
    res.once("close", () => server.emit("retired", next))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const address = server.address()
    if (!address || typeof address === "string") throw Error("Missing loopback listener")
    const url = new URL("http://127.0.0.1:" + address.port + "/events")
    for (const last of [0, 1]) {
      const controller = new AbortController()
      const request = new Request(url, { signal: controller.signal })
      const retired = once(server, "retired")
      const response = await relayEvents(request, url, { "last-event-id": String(last) })
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toContain("no-store")
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(`id: ${last + 1}\ndata: open\n\n`)
      const pending = reader.read()
      if (last === 0) controller.abort(new Error("ResponseAborted"))
      else await reader.cancel()
      expect((await pending).done).toBe(true)
      expect(await retired).toEqual([last + 1])
    }
    const cancelled = new Request(url, { signal: AbortSignal.abort() })
    expect((await relayEvents(cancelled, url, {})).status).toBe(499)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
