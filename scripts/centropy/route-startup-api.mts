/** Runs actual API route handlers over the signed disposable fixture.
 * Frontend measurements use next build/next start. This API host deliberately
 * records that its handlers run under tsx; it makes no API bundle performance claim.
 */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { readdir, readFile, appendFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Readable } from "node:stream"
import { closePool, getPool } from "../../finnor-os/packages/db/index.ts"
import { assertDisposableDatabaseTarget } from "../../finnor-os/packages/db/production-target-guard.ts"

assertDisposableDatabaseTarget(process.env.DATABASE_URL, "Route startup signed API host")
assert(!process.env.AUTH_DEV_BYPASS, "Authentication bypass is forbidden")
const root = join(dirname(fileURLToPath(import.meta.url)), "../..")
const api = join(root, "finnor-os/apps/api/app/api")
const fixture = JSON.parse(await readFile(process.env.CENTROPY_ROUTE_FIXTURE!, "utf8"))
const role = (await getPool().query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0]
assert.deepEqual({ ...role }, { current_user: "finnor_app", rolsuper: false, rolbypassrls: false })
const routes: Array<{ file: string; parts: string[] }> = []
async function scan(path: string) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name)
    if (entry.isDirectory()) await scan(file)
    else if (entry.name === "route.ts") routes.push({ file, parts: relative(api, path).split("/") })
  }
}
await scan(api)
routes.sort((a, b) => a.parts.filter(p => p.startsWith("[")).length - b.parts.filter(p => p.startsWith("[")).length)
function routeFor(parts: string[]) {
  for (const route of routes) {
    const params: Record<string, string | string[]> = {}
    let index = 0
    for (const part of route.parts) {
      if (index === parts.length) break
      if (part.startsWith("[...")) { params[part.slice(4, -1)] = parts.slice(index); index = parts.length; break }
      if (part.startsWith("[")) params[part.slice(1, -1)] = parts[index]!
      else if (part !== parts[index]) { index = -1; break }
      index++
    }
    if (index === parts.length && (index === route.parts.length || route.parts.some(p => p.startsWith("[...")))) return { file: route.file, params }
  }
}
const requests: Array<Record<string, unknown>> = []
const server = createServer(async (incoming, outgoing) => {
  const started = performance.now()
  const before = process.cpuUsage()
  try {
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1:3101")
    if (url.pathname === "/__route_startup_stats") {
      outgoing.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
      outgoing.end(JSON.stringify({ pid: process.pid, cpu: process.cpuUsage(), memory: process.memoryUsage(),
        qualification: "tsx actual route handlers, real auth and ordinary SQL role", requests }))
      return
    }
    const route = url.pathname.startsWith("/api/") && routeFor(url.pathname.slice(5).split("/").map(decodeURIComponent))
    if (!route) { outgoing.writeHead(404).end(); return }
    const method = incoming.method ?? "GET"
    const handler = (await import(pathToFileURL(route.file).href))[method]
    if (!handler) { outgoing.writeHead(405).end(); return }
    const headers = new Headers()
    for (const [key, value] of Object.entries(incoming.headers)) if (typeof value === "string") headers.set(key, value)
    const chunks: Buffer[] = []
    let size = 0
    if (!["GET", "HEAD"].includes(method)) for await (const chunk of incoming) {
      size += chunk.length
      if (size > 1_048_576) { outgoing.writeHead(413).end(); return }
      chunks.push(chunk)
    }
    const request = new Request(url, { method, headers, ...(size ? { body: Buffer.concat(chunks) } : {}) })
    const response: Response = await handler(request, { params: Promise.resolve(route.params) })
    const cpu = process.cpuUsage(before)
    const row = { path: url.pathname, method, status: response.status, at: new Date().toISOString(),
      wallMs: performance.now() - started, inclusiveProcessCpuMs: (cpu.user + cpu.system) / 1000 }
    requests.push(row)
    if (process.env.CENTROPY_ROUTE_API_LOG) await appendFile(process.env.CENTROPY_ROUTE_API_LOG, JSON.stringify(row) + "\n")
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    if (response.body) Readable.fromWeb(response.body as never).pipe(outgoing)
    else outgoing.end()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error("Route host failure:", message)
    if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json" })
    outgoing.end(JSON.stringify({ error: "Disposable route host failure" }))
  }
})
server.listen(3101, "127.0.0.1", () => console.log(JSON.stringify({ status: "READY", port: 3101, pid: process.pid, authBypass: false, fixtureWork: fixture.workId })))
process.once("SIGTERM", () => { server.closeAllConnections(); server.close(); void closePool().finally(() => process.exit(0)) })
