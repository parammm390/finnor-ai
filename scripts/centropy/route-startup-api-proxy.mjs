/** Transparent loopback measurement transport for the actual production API.
 * No auth, authorization, data, rate-limit, or application response is invented
 * here. The only local response is the instrumentation statistics endpoint.
 */
import assert from "node:assert/strict"
import { createServer, request, Agent } from "node:http"
import { appendFile } from "node:fs/promises"

const upstream = new URL(process.env.CENTROPY_ROUTE_API_UPSTREAM ?? "http://127.0.0.1:3102")
assert.equal(upstream.hostname, "127.0.0.1")
assert(!process.env.AUTH_DEV_BYPASS, "Authentication bypass is forbidden")
const agent = new Agent({ keepAlive: true, maxSockets: 32 })
const requests = []
const server = createServer((incoming, outgoing) => {
  const path = new URL(incoming.url ?? "/", "http://127.0.0.1:3101")
  if (path.pathname === "/__route_startup_stats") {
    outgoing.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
    outgoing.end(JSON.stringify({ pid: process.pid, cpu: process.cpuUsage(), memory: process.memoryUsage(),
      qualification: "transparent loopback proxy to the actual compiled production Next API", requests }))
    return
  }
  const started = performance.now()
  const before = process.cpuUsage()
  const row = { path: path.pathname, method: incoming.method ?? "GET", at: new Date().toISOString(),
    status: null, requestBytes: 0, responseBytes: 0, complete: false }
  requests.push(row)
  const forwarded = request(new URL(incoming.url ?? "/", upstream), {
    method: incoming.method, agent, headers: { ...incoming.headers, host: upstream.host },
  }, response => {
    row.status = response.statusCode
    outgoing.writeHead(response.statusCode ?? 502, response.headers)
    response.on("data", chunk => { row.responseBytes += chunk.length })
    response.once("end", () => {
      const cpu = process.cpuUsage(before)
      row.complete = true
      row.wallMs = performance.now() - started
      row.inclusiveProxyProcessCpuMs = (cpu.user + cpu.system) / 1000
      if (process.env.CENTROPY_ROUTE_API_LOG) void appendFile(process.env.CENTROPY_ROUTE_API_LOG, JSON.stringify(row) + "\n")
    })
    response.pipe(outgoing)
  })
  forwarded.on("error", error => {
    row.transportError = error.code ?? "UPSTREAM_ERROR"
    if (!outgoing.headersSent) outgoing.writeHead(502, { "content-type": "application/json" })
    outgoing.end(JSON.stringify({ error: "Disposable measurement transport could not reach the production API" }))
  })
  incoming.on("data", chunk => { row.requestBytes += chunk.length })
  incoming.once("aborted", () => { row.canceled = true; forwarded.destroy() })
  outgoing.once("close", () => { if (!row.complete) { row.canceled = true; forwarded.destroy() } })
  incoming.pipe(forwarded)
})
server.listen(3101, "127.0.0.1", () => console.log(JSON.stringify({ status: "READY_TRANSPARENT_MEASUREMENT_PROXY", port: 3101, pid: process.pid })))
process.once("SIGTERM", () => {
  agent.destroy(); server.closeAllConnections(); server.close(() => process.exit(0))
})
