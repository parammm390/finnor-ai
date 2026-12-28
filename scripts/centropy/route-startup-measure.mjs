/** Paired production browser journeys. See route-startup-stack.mjs for the
 * real local Auth, canonical database and actual API handler fixture owners.
 * Timed trials use CDP counters only. Precise coverage and Playwright tracing
 * run in separately identified diagnostic trials and never enter the speedup.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { chromium, expect } from "@playwright/test"

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const fixture = JSON.parse(await readFile(argument("fixture"), "utf8"))
const output = resolve(argument("output"))
const repo = resolve(argument("repo"))
const arm = argument("arm")
const repeat = Number(argument("repeat") ?? 3)
const selected = argument("only")?.split(",") ?? ["desk", "investigation", "world"]
const job = await readFile(output.replace(/-evidence$/, ".json"), "utf8").then(JSON.parse).catch(() => ({}))
assert(fixture.authored && ["baseline", "candidate"].includes(arm) && Number.isInteger(repeat) && repeat > 0)
await mkdir(output, { recursive: false, mode: 0o700 })
const source = { commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
  patchSha256: createHash("sha256").update(execFileSync("git", ["diff", "--binary", "HEAD"], { cwd: repo })).digest("hex"),
  buildId: (await readFile(join(repo, ".next/BUILD_ID"), "utf8")).trim() }
const harnessSource = { commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), encoding: "utf8" }).trim(),
  scriptSha256: createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex") }
const require = createRequire(join(repo, "package.json"))
const backendRequire = createRequire(join(process.env.CENTROPY_ROUTE_BACKEND_ROOT ?? join(repo, "finnor-os"), "package.json"))
const backend = process.env.CENTROPY_ROUTE_BACKEND_PROVENANCE
  ? JSON.parse(await readFile(process.env.CENTROPY_ROUTE_BACKEND_PROVENANCE, "utf8"))
  : { mode: "tsx_fixture_unpinned_setup", qualification: "Earlier setup epoch only; cannot qualify final production scores" }
const ownedAuth = JSON.parse(await readFile(resolve(fixture.authEnvFile, "../state.json"), "utf8"))
const ownedAuthTransportPid = Number(ownedAuth.pids.harness)
assert(Number.isInteger(ownedAuthTransportPid) && ownedAuthTransportPid > 0)
assert.equal(Number(process.env.CENTROPY_ROUTE_AUTH_PID), Number(ownedAuth.pids.auth), "Auth process PID must match the owned Auth receipt")
if (process.env.CENTROPY_ROUTE_AUTH_TRANSPORT_PID)
  assert.equal(Number(process.env.CENTROPY_ROUTE_AUTH_TRANSPORT_PID), ownedAuthTransportPid, "Auth transport PID must match the owned receipt")
const axeFile = require.resolve("axe-core/axe.min.js")
const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim())
const limits = { viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, locale: "en-US", timezoneId: "UTC",
  reducedMotion: "reduce", cpuThrottlingRate: 4, network: { offline: false, latency: 40,
    downloadThroughput: 1_250_000, uploadThroughput: 625_000 }, javascriptHeapLimitMiB: 512 }
const qualification = backend.mode === "next_production"
  ? "Actual production Next frontend and pinned production Next API, real locally signed Supabase sessions, canonical migrated PostgreSQL Atlas fixture, ordinary finnor_app SQL role, transparent loopback measurement proxy counted separately. No live customer, provider, or deployed-host performance claim."
  : "Earlier unscored setup: production Next frontend with real local Auth and canonical handlers under tsx; dependency workspace roots were not the pinned final backend."
const report = { schema: "centropy.route-startup-browser/v1", status: "RUNNING", arm, source, harnessSource, backend, qualification,
  capturedAt: new Date().toISOString(), jobQualification: job.qualification ?? "SCORED", pair: job.pair ?? null,
  limits, repeat, journeys: [], diagnostics: [], continuity: null, failures: [], admissionWaits: [],
  measurement: { cold: "Fresh Chromium process/context and empty HTTP/module cache with storage obtained by ordinary form login",
    warm: "Second same-context navigation with HTTP cache enabled, same signed session and identical actions",
    firstActionIncludes: "Document, auth restoration, verified /me, hydration, route reads, user action and complete independent output checks",
    rendererCpu: "CDP SystemInfo renderer process CPU counters; main-thread TaskDuration uses threadTicks when supported",
    serverCpu: "Linux per-service process trees: root plus live descendants, including waited-child CPU; frontend/API/measurement proxy/Auth/PostgreSQL recorded separately. Auth transport counts only its own CPU/RSS, excluding its already-counted Go/PostgreSQL children.",
    serverClockTicksPerSecond: hz,
    instrumentation: "Timed trials: network/counter observers. Separate diagnostics: precise JS coverage, snapshots and Playwright trace. Accessibility audit runs after two-action endpoint and has its own CPU counters.",
    cacheAndPreload: "No page.route interception; all script/CSS/font/RSC responses remain in network totals. Preload counts are requests matched to observed DOM/response Link preload/modulepreload hints or explicit CDP preload; original initiators are retained. Speculation additionally uses prefetch hints, request headers and prefetch-cache evidence.",
    downloadBytes: "Response/download bytes, not upload totals. Completed requests use CDP loadingFinished encodedDataLength. Until completion, encoded body chunks and response encoded-length metadata are retained; their maximum is a conservative partial lower bound, avoiding overlap or silent zeroing on cancellation.",
    hydration: "Auth/ready milestones, navigation timing and browser trace; no unsupported claim that all startup JS is hydration CPU" } }
const write = (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 })
const save = () => write("measurements.json", report)
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().filter(key => !["asOf", "recordedAt", "updatedAt", "generatedAt", "observedAt", "lastSeenAt", "correlationId"].includes(key)).map(key => [key, stable(value[key])])) : value
function canonicalFixture(value) {
  const snapshot = structuredClone(value)
  // The projection owner creates a new belief-view envelope for each query.
  // Its query clock also determines its aggregate ID/hash; the canonical
  // claims, their exact snapshots/content hashes, rights revision, nodes,
  // edges and every other fixture value remain in the comparison digest.
  const view = snapshot.projection?.beliefView
  const normalize = (object, keys) => { if (object) for (const key of keys) if (key in object) object[key] = "[per-query envelope]" }
  normalize(view, ["id", "contentDigest", "validAt", "knowledgeAt"])
  normalize(view?.pin, ["validAt", "knowledgeAt"])
  normalize(view?.rights, ["evaluatedAt"])
  for (const cut of view?.sourceCuts ?? []) normalize(cut, ["knownThrough"])
  normalize(view?.experience?.event, ["contentDigest", "episodeId", "eventId", "freshnessRef", "revisionRef", "validAt", "knowledgeAt"])
  return stable(snapshot)
}
const normalizedText = text => text.replace(/As of [^\n]+/g, "As of [clock]").replace(/Updated (?:just now|[^\n]+ ago|in [^\n]+)/g, "Updated [clock]").replace(/\s+/g, " ").trim()
const base = fixture.frontendOrigin
let accessToken
let storageState
let expected
let browserVersion
const additionalSessionSecrets = []

async function launch() {
  return chromium.launch({ executablePath: argument("chrome"), headless: true,
    args: ["--no-sandbox", "--disable-background-networking", "--disable-extensions", "--no-first-run", "--no-default-browser-check", "--js-flags=--max-old-space-size=512"] })
}
async function contextFor(browser, state = storageState) {
  return browser.newContext({ baseURL: base, viewport: limits.viewport, deviceScaleFactor: limits.deviceScaleFactor,
    locale: limits.locale, timezoneId: limits.timezoneId, reducedMotion: limits.reducedMotion,
    ...(state ? { storageState: state } : {}) })
}
async function signed(path, body) {
  const response = await fetch(base + "/api/centropy/" + path, { method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + accessToken, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) })
  assert.equal(response.status, 200, `Canonical read ${path}: ${response.status}`)
  return response.json()
}
async function processStats() {
  const roots = { frontend: [], api: [], measurementProxy: [], auth: [], authTransport: [ownedAuthTransportPid], postgres: [] }
  for (const [kind, key] of [["frontend", "CENTROPY_ROUTE_FRONTEND_PID"], ["api", "CENTROPY_ROUTE_API_PID"],
    ["measurementProxy", "CENTROPY_ROUTE_PROXY_PID"], ["auth", "CENTROPY_ROUTE_AUTH_PID"]]) if (process.env[key]) roots[kind].push(Number(process.env[key]))
  const processes = new Map()
  for (const entry of await readdir("/proc")) if (/^\d+$/.test(entry)) {
    try {
      const line = await readFile(`/proc/${entry}/stat`, "utf8")
      const fields = line.slice(line.lastIndexOf(")") + 2).split(" ")
      const comm = line.slice(line.indexOf("(") + 1, line.lastIndexOf(")"))
      const ownCpuMs = (Number(fields[11]) + Number(fields[12])) * 1000 / hz
      const waitedChildrenCpuMs = (Number(fields[13]) + Number(fields[14])) * 1000 / hz
      processes.set(Number(entry), { pid: Number(entry), ppid: Number(fields[1]), comm, ownCpuMs,
        waitedChildrenCpuMs, cpuMs: ownCpuMs + waitedChildrenCpuMs, rssBytes: Number(fields[21]) * 4096 })
    } catch {}
  }
  const ownedByAuthHarness = row => {
    const visited = new Set()
    for (let current = row; current && !visited.has(current.pid); current = processes.get(current.ppid)) {
      if (current.ppid === ownedAuthTransportPid) return true
      visited.add(current.pid)
    }
    return false
  }
  const ownedPostgres = new Set([...processes.values()].filter(row => row.comm === "postgres" && ownedByAuthHarness(row)).map(row => row.pid))
  roots.postgres = [...ownedPostgres].filter(pid => !ownedPostgres.has(processes.get(pid).ppid))
  assert.equal(roots.postgres.length, 1, "Exactly one PostgreSQL cluster must descend from the owned Auth harness")
  const result = {}
  for (const [kind, pids] of Object.entries(roots)) {
    const members = new Set(pids)
    if (kind !== "authTransport") {
      let expanded
      do {
        expanded = false
        for (const row of processes.values()) if (members.has(row.ppid) && !members.has(row.pid)) { members.add(row.pid); expanded = true }
      } while (expanded)
    }
    const rows = [...members].map(pid => processes.get(pid)).filter(Boolean)
      .map(row => kind === "authTransport" ? { ...row, cpuMs: row.ownCpuMs, countedWaitedChildrenCpuMs: 0 } : row)
    result[kind] = { cpuMs: rows.reduce((n, row) => n + row.cpuMs, 0), rssBytes: rows.reduce((n, row) => n + row.rssBytes, 0),
      membership: kind === "authTransport" ? "owned harness PID own CPU/RSS only; Go Auth and PostgreSQL counted in their own groups"
        : "owned root PID plus live descendants; CPU includes children already waited for", roots: pids, processes: rows }
  }
  return result
}
async function admit(label) {
  const statistics = await fetch(fixture.apiOrigin + "/__route_startup_stats").then(response => response.json())
  const currentWindow = Math.floor(Date.now() / 60_000)
  const requests = statistics.requests.filter(row => Math.floor(Date.parse(row.at) / 60_000) === currentWindow).length
  if (requests <= 45) return
  const waitMs = 60_000 - Date.now() % 60_000 + 1200
  report.admissionWaits.push({ label, requests, waitMs, reason: "Retain canonical fixed-minute rate limits; wait outside the measured user journey" })
  await save()
  await new Promise(done => setTimeout(done, waitMs))
}
async function bootstrap() {
  await admit("before ordinary login and canonical readback")
  report.serverBeforeLogin = await processStats()
  const browser = await launch()
  browserVersion = browser.version()
  const context = await contextFor(browser, null)
  const page = await context.newPage()
  try {
    await page.goto("/centropy/login")
    await page.getByLabel("Email", { exact: true }).fill(fixture.ownerEmail)
    await page.getByLabel("Password", { exact: true }).fill(fixture.ownerPassword)
    const identity = page.waitForResponse(response => new URL(response.url()).pathname === "/api/centropy/me")
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    const me = await identity
    assert.equal(me.status(), 200, "Real signed identity verification")
    const value = await me.json()
    assert.equal(value.userId, fixture.ownerId)
    assert.equal(value.role, "owner")
    const authorization = await me.request().headerValue("authorization")
    assert(authorization?.startsWith("Bearer "))
    accessToken = authorization.slice(7)
    await expect(page.getByRole("heading", { name: "New investigation", exact: true })).toBeVisible({ timeout: 30_000 })
    storageState = await context.storageState()
    const authResponse = await fetch(fixture.authOrigin + "/auth/v1/user", { headers: { authorization } })
    assert.equal(authResponse.status, 200, "Independent real Auth token verification")
    report.authentication = { ordinaryFormLogin: true, verifiedMe: { userId: value.userId, tenantId: value.tenantId, role: value.role },
      realAuthUserStatus: authResponse.status, tokenSha256: hash(accessToken), browserVersion, rawSessionStoredInEvidence: false }
    if (report.backend.mode === "next_production") {
      const signedMe = await fetch(fixture.apiOrigin + "/api/me", { headers: { authorization } })
      assert.equal(signedMe.status, 200, "Independent signed identity read reaches the compiled production API")
      const signedIdentity = await signedMe.json()
      assert.equal(signedIdentity.userId, fixture.ownerId)
      assert.equal(signedIdentity.role, "owner")
      report.backend.probes = { ...report.backend.probes, signedMeStatus: signedMe.status,
        signedUserId: signedIdentity.userId, signedRole: signedIdentity.role }
      const connection = new (backendRequire("pg").Client)({ connectionString: process.env.DATABASE_URL })
      await connection.connect()
      try {
        const sqlRole = (await connection.query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0]
        assert.deepEqual({ ...sqlRole }, { current_user: "finnor_app", rolsuper: false, rolbypassrls: false })
        report.backend.databaseRole = { ...sqlRole,
          verification: "Independent connection using the identical DATABASE_URL supplied to the production API process" }
      } finally { await connection.end() }
    }
  } finally { await context.close(); await browser.close() }
  const root = { entityType: "pe_deal", entityId: fixture.dealId }
  const ref = { namespace: "private_equity", owner: "@finnor/private-equity", type: "pe_deal", id: fixture.dealId }
  const desk = await signed("me/desk")
  const work = await signed(`works/${fixture.workId}?view=desk`)
  const investigation = await signed(`threads/${fixture.threadId}`)
  const aggregate = await signed(`works/${fixture.workId}`)
  const replay = await signed(`works/${fixture.workId}/replay`)
  const projection = await signed("company-brain/projection", { root })
  const rootNode = projection.nodes.find(node => node.ref.type === "pe_deal" && node.ref.id === fixture.dealId)
  assert(rootNode)
  const relationships = await signed("company-brain/traverse", { root, ref: rootNode.ref, depth: 2, direction: "both", limit: 80 })
  const provenance = await signed("company-brain/provenance", { root, ref: rootNode.ref })
  const connections = await signed("connections/microsoft-graph/status")
  const coverage = await signed(`integrations/microsoft-graph/coverage?rootType=pe_deal&rootId=${fixture.dealId}&limit=100`)
  expected = { desk, work, investigation, aggregate, replay: replay.replay, projection, rootNode, relationships, provenance, connections, coverage, root, ref }
  assert.equal(work.work.id, fixture.workId)
  assert(work.work.evidence.length > 0, "Decision brief must have actual recorded provenance")
  report.fixture = { tenantId: fixture.tenantId, ownerId: fixture.ownerId, workId: fixture.workId, threadId: fixture.threadId, dealId: fixture.dealId,
    canonicalOutputSha256: hash(canonicalFixture(expected)), source: "Existing authored canonical Atlas fixture; read back through production frontend proxy",
    operationsDuringTimedTrials: "Read endpoints and UI state changes; no record, mission, approval or provider action submitted",
    digestNormalization: "Generic response clocks plus projection.beliefView per-query ID/digest/clock envelope only; canonical claim snapshots/content hashes, rights revision, nodes/edges and all action outputs retained" }
  await write("canonical-outputs.json", expected)
  report.serverAfterWarmup = await processStats()
}

async function instrument(browser, page, diagnostic) {
  const cdp = await page.context().newCDPSession(page)
  const browserCdp = await browser.newBrowserCDPSession()
  let timeDomain = "threadTicks"
  try { await cdp.send("Performance.enable", { timeDomain: "threadTicks" }) }
  catch { timeDomain = "timeTicks"; await cdp.send("Performance.enable", { timeDomain }) }
  await cdp.send("Network.enable")
  await cdp.send("Network.emulateNetworkConditions", limits.network)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: limits.cpuThrottlingRate })
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: false })
  const resources = []
  const requests = new Map()
  const preloadHints = new Map()
  const speculativeHints = new Map()
  const executed = new Set()
  const coverage = []
  const urlKey = (value, relativeTo = base) => { try { const parsed = new URL(value, relativeTo); parsed.hash = ""; return parsed.href } catch { return null } }
  function rememberHint(href, rel, source, relativeTo = base) {
    const url = urlKey(href, relativeTo)
    if (!url) return
    for (const relation of String(rel).toLowerCase().split(/\s+/)) {
      const target = ["preload", "modulepreload"].includes(relation) ? preloadHints : relation === "prefetch" ? speculativeHints : null
      if (!target) continue
      if (!target.has(url)) target.set(url, new Set())
      target.get(url).add(`${source}:${relation}`)
    }
  }
  function responseHints(response) {
    if (!response) return
    const headers = Object.fromEntries(Object.entries(response.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]))
    for (const match of String(headers.link ?? "").matchAll(/<([^>]+)>([^<>]*)/g)) {
      const relation = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;,\s]+))/i.exec(match[2])
      if (relation) rememberHint(match[1], relation[1] ?? relation[2] ?? relation[3], "response-link", response.url)
    }
  }
  function classifyHints() {
    for (const row of resources) {
      const key = urlKey(row.url)
      const preload = preloadHints.get(key)
      const speculative = speculativeHints.get(key)
      if (preload) { row.preload = true; row.preloadEvidence = [...new Set([...(row.preloadEvidence ?? []), ...preload])] }
      if (speculative) { row.speculative = true; row.speculationEvidence = [...new Set([...(row.speculationEvidence ?? []), ...speculative])] }
    }
  }
  cdp.on("Network.requestWillBeSent", event => {
    responseHints(event.redirectResponse)
    if (event.redirectResponse) {
      const previous = requests.get(event.requestId)
      assert(previous, "A redirected request must retain its preceding observed hop")
      const response = event.redirectResponse
      const total = response.encodedDataLength
      const exact = Number.isFinite(total) && total >= 0
      Object.assign(previous, { status: response.status, mimeType: response.mimeType,
        fromDiskCache: Boolean(response.fromDiskCache), fromServiceWorker: Boolean(response.fromServiceWorker),
        fromPrefetchCache: Boolean(response.fromPrefetchCache), responseEncodedDataLength: exact ? total : previous.responseEncodedDataLength,
        encodedBytes: exact ? total : Math.max(previous.responseEncodedDataLength, previous.encodedBodyBytesObserved),
        finishedTimestamp: event.timestamp, complete: true, redirected: true, redirectTo: event.request.url,
        byteAccounting: exact ? "completed_cdp_redirect_response_total" : "redirect_partial_lower_bound" })
    }
    const headers = Object.fromEntries(Object.entries(event.request.headers).map(([name, value]) => [name.toLowerCase(), value]))
    const purposePrefetch = /prefetch/i.test(`${headers.purpose ?? ""} ${headers["sec-purpose"] ?? ""}`)
    const routerPrefetch = String(headers["next-router-prefetch"] ?? "") === "1"
    const row = { requestId: event.requestId, url: event.request.url, method: event.request.method, type: event.type,
      timestamp: event.timestamp, initiator: event.initiator.type, redirectStatus: event.redirectResponse?.status,
      speculative: purposePrefetch || routerPrefetch,
      speculationEvidence: [...(purposePrefetch ? ["request:purpose-or-sec-purpose"] : []), ...(routerPrefetch ? ["request:next-router-prefetch"] : [])],
      preload: event.initiator.type === "preload", preloadEvidence: event.initiator.type === "preload" ? ["cdp:preload"] : [],
      encodedBytes: 0, decodedBytes: 0, encodedBodyBytesObserved: 0, responseEncodedDataLength: 0,
      byteAccounting: "pending_unobserved" }
    resources.push(row); requests.set(event.requestId, row)
  })
  cdp.on("Network.responseReceived", event => {
    responseHints(event.response)
    const row = requests.get(event.requestId)
    if (row) {
      Object.assign(row, { status: event.response.status, mimeType: event.response.mimeType, fromDiskCache: Boolean(event.response.fromDiskCache),
        fromServiceWorker: Boolean(event.response.fromServiceWorker), fromPrefetchCache: Boolean(event.response.fromPrefetchCache),
        responseTimestamp: event.timestamp, responseEncodedDataLength: Math.max(0, event.response.encodedDataLength ?? 0) })
      row.encodedBytes = Math.max(row.responseEncodedDataLength, row.encodedBodyBytesObserved)
      row.byteAccounting = "partial_lower_bound_max_of_response_metadata_and_encoded_body_chunks"
      if (row.fromPrefetchCache) { row.speculative = true; row.speculationEvidence.push("response:prefetch-cache") }
    }
  })
  cdp.on("Network.dataReceived", event => {
    const row = requests.get(event.requestId)
    if (row) {
      row.decodedBytes += event.dataLength
      row.encodedBodyBytesObserved += Math.max(0, event.encodedDataLength ?? 0)
      if (!row.complete) {
        row.encodedBytes = Math.max(row.responseEncodedDataLength, row.encodedBodyBytesObserved)
        row.byteAccounting = "partial_lower_bound_max_of_response_metadata_and_encoded_body_chunks"
      }
    }
  })
  cdp.on("Network.loadingFinished", event => { const row = requests.get(event.requestId); if (row) Object.assign(row, {
    encodedBytes: event.encodedDataLength, finishedTimestamp: event.timestamp, complete: true, byteAccounting: "completed_cdp_loading_finished_total" }) })
  cdp.on("Network.loadingFailed", event => { const row = requests.get(event.requestId); if (row) Object.assign(row, { failed: true, error: event.errorText, canceled: Boolean(event.canceled) }) })
  if (diagnostic) {
    await cdp.send("Profiler.enable")
    await cdp.send("Profiler.setSamplingInterval", { interval: 1000 })
    await cdp.send("Profiler.startPreciseCoverage", { callCount: true, detailed: true })
  }
  async function snapshot() {
    const [processes, metricValues, server, dom] = await Promise.all([
      browserCdp.send("SystemInfo.getProcessInfo"), cdp.send("Performance.getMetrics"), processStats(),
      page.evaluate(() => ({ now: performance.now(), timeOrigin: performance.timeOrigin,
        navigation: performance.getEntriesByType("navigation").map(entry => entry.toJSON()),
        resources: performance.getEntriesByType("resource").map(entry => entry.toJSON()),
        hints: [...document.querySelectorAll('link[rel~="preload"],link[rel~="modulepreload"],link[rel~="prefetch"]')].map(link => ({ rel: link.rel, href: link.href, as: link.as })),
        nodes: document.querySelectorAll("*").length, heap: performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null })) ])
    for (const hint of dom.hints) rememberHint(hint.href, hint.rel, "dom")
    classifyHints()
    if (diagnostic) {
      const current = (await cdp.send("Profiler.takePreciseCoverage")).result.filter(item => item.url.startsWith(base))
      coverage.push(...current)
      for (const item of current) if (item.functions.some(fn => fn.ranges.some(range => range.count > 0))) executed.add(item.url)
    }
    return { timestamp: Date.now(), timeDomain, processInfo: processes.processInfo,
      metrics: Object.fromEntries(metricValues.metrics.map(value => [value.name, value.value])), server, dom,
      network: resources.map(row => ({ ...row })),
      observedHints: { preload: Object.fromEntries([...preloadHints].map(([url, evidence]) => [url, [...evidence]])),
        speculative: Object.fromEntries([...speculativeHints].map(([url, evidence]) => [url, [...evidence]])) },
      scriptUrls: [...new Set(resources.filter(row => row.type === "Script" || /javascript/.test(row.mimeType ?? "")).map(row => row.url))],
      executedScriptUrls: [...executed], ...(diagnostic ? { coverage: structuredClone(coverage) } : {}) }
  }
  return { cdp, snapshot, clearNetwork: async () => {
    if (diagnostic) await cdp.send("Profiler.takePreciseCoverage")
    resources.length = 0; requests.clear(); preloadHints.clear(); speculativeHints.clear(); executed.clear(); coverage.length = 0
  } }
}
function delta(from, to) {
  const before = new Map(from.processInfo.map(row => [row.id, row]))
  const rendererCpuMs = to.processInfo.filter(row => row.type === "renderer").reduce((total, row) => total + Math.max(0, row.cpuTime - (before.get(row.id)?.cpuTime ?? 0)) * 1000, 0)
  const change = key => Math.max(0, (to.metrics[key] ?? 0) - (from.metrics[key] ?? 0))
  return { rendererCpuMs, mainThreadTaskMs: change("TaskDuration") * 1000,
    mainThreadTimeDomain: to.timeDomain, scriptMs: change("ScriptDuration") * 1000,
    layoutMs: change("LayoutDuration") * 1000, styleMs: change("RecalcStyleDuration") * 1000,
    wallMs: to.timestamp - from.timestamp, usedJsHeapBytes: to.metrics.JSHeapUsedSize, totalJsHeapBytes: to.metrics.JSHeapTotalSize,
    heapGrowthBytes: (to.metrics.JSHeapUsedSize ?? 0) - (from.metrics.JSHeapUsedSize ?? 0), domNodes: to.dom.nodes,
    transferredBytes: to.network.reduce((n, row) => n + row.encodedBytes, 0) - from.network.reduce((n, row) => n + row.encodedBytes, 0),
    downloadByteAccounting: to.network.some(row => !row.complete || row.byteAccounting?.includes("lower_bound")) ? "includes_unfinished_or_failed_partial_lower_bounds" : "all_completed_cdp_totals",
    partialResponseBytesLowerBoundAtEndpoint: to.network.filter(row => !row.complete || row.byteAccounting?.includes("lower_bound")).reduce((n, row) => n + row.encodedBytes, 0),
    decodedBytes: to.network.reduce((n, row) => n + row.decodedBytes, 0) - from.network.reduce((n, row) => n + row.decodedBytes, 0),
    requests: to.network.length - from.network.length, failedRequests: to.network.filter(row => row.failed).length - from.network.filter(row => row.failed).length,
    httpRefusals: to.network.filter(row => row.status >= 400).length - from.network.filter(row => row.status >= 400).length,
    unfinishedRequests: to.network.filter(row => !row.complete && !row.failed).length,
    cancelledRequests: to.network.filter(row => row.canceled).length - from.network.filter(row => row.canceled).length,
    preloadRequests: to.network.filter(row => row.preload).length - from.network.filter(row => row.preload).length,
    speculativeRequests: to.network.filter(row => row.speculative || row.fromPrefetchCache).length - from.network.filter(row => row.speculative || row.fromPrefetchCache).length,
    server: Object.fromEntries(Object.keys(to.server).map(key => [key, { cpuMs: Math.max(0, to.server[key].cpuMs - (from.server[key]?.cpuMs ?? 0)), rssBytes: to.server[key].rssBytes }])) }
}
async function verifyReady(page, entry) {
  if (entry === "desk") {
    await expect(page.getByRole("heading", { name: "Your desk", exact: true })).toBeVisible()
    await expect(page.getByRole("heading", { name: expected.work.work.instruction, exact: true })).toBeVisible({ timeout: 30_000 })
  } else if (entry === "investigation") {
    await expect(page.getByText("Inspect the recorded Atlas decision and its evidence.", { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Why did this happen?", exact: false })).toBeVisible({ timeout: 30_000 })
  } else {
    await expect(page).toHaveURL(/\/centropy\/world\?/)
    await expect(page.locator(".ct-world__header").getByRole("heading", { level: 2 })).toHaveText(expected.rootNode.label, { timeout: 30_000 })
    const query = new URL(page.url()).searchParams
    assert.deepEqual(JSON.parse(query.get("root")), expected.root)
    assert.equal(query.get("threadId"), fixture.threadId)
  }
}
async function firstAction(page, entry) {
  if (entry === "desk") {
    const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: expected.work.work.instruction, exact: true }) })
    await card.getByRole("link", { name: "Open decision brief", exact: false }).click()
    await expect(page).toHaveURL(new RegExp(`/centropy/desk/work\\?workId=${fixture.workId}`))
    await expect(page.getByRole("heading", { name: "Decision brief", exact: true })).toBeVisible()
    await expect(page.getByRole("heading", { name: expected.work.work.instruction, exact: true })).toBeVisible()
    await expect(page.getByRole("region", { name: "Who acts next", exact: true })).toBeVisible()
    await expect(page.getByRole("region", { name: "Impact", exact: true })).toContainText("Financial impact isn’t known from this record.")
    return { workId: fixture.workId, evidence: expected.work.work.evidence, instruction: expected.work.work.instruction,
      text: normalizedText(await page.locator(".ed-card").innerText()) }
  }
  if (entry === "investigation") {
    await page.getByRole("button", { name: "Show source status", exact: true }).click()
    const region = page.getByRole("region", { name: "Connection and evidence coverage", exact: true })
    await expect(region).toBeVisible()
    await expect(region).toContainText("No Microsoft Graph connection", { timeout: 30_000 })
    assert.equal(expected.connections.summary.total, 0)
    assert.deepEqual(expected.coverage.sourceCoverage, [])
    await expect(region).toContainText("No Microsoft source scope is bound to this selected root.", { timeout: 30_000 })
    await expect(region.getByRole("button", { name: "Refresh Microsoft 365 source diagnostics", exact: true })).toBeEnabled()
    return { workId: fixture.workId, threadId: fixture.threadId, text: normalizedText(await region.innerText()) }
  }
  await page.getByRole("button", { name: "Relationships", exact: true }).click()
  await expect(page.locator(".ct-world__detail-count")).toContainText(`${expected.relationships.nodes.length} objects`, { timeout: 30_000 })
  await expect(page.locator(".ct-world__detail-count")).toContainText(`${expected.relationships.edges.length} links`)
  return { root: expected.root, canonicalRelationships: hash(stable(expected.relationships)),
    text: normalizedText(await page.locator(".ct-world__detail").innerText()) }
}
async function followUp(page, entry) {
  if (entry === "desk") {
    await page.locator(".ed-brief-sections").getByText("Provenance", { exact: true }).click()
    const source = expected.work.work.evidence[0]
    const provenance = page.locator(".ed-provenance")
    await expect(provenance).toBeVisible()
    await expect(provenance).toContainText(source.sourceId)
    await expect(provenance).toContainText(source.cited.id)
    await expect(provenance).toContainText(source.cited.contentHash)
    return { sourceId: source.sourceId, versionId: source.cited.id, contentHash: source.cited.contentHash,
      text: normalizedText(await provenance.innerText()) }
  }
  if (entry === "investigation") {
    await page.getByRole("button", { name: "Hide source status", exact: true }).click()
    await page.getByRole("button", { name: "Why did this happen?", exact: false }).click()
    await expect(page.getByRole("heading", { name: "Why did this happen?", exact: true })).toBeVisible()
    await expect(page.locator(".ct-replay__meta .ct-facts > span")).toHaveText([`${expected.replay.completeness.provenEdges} proven`, `${expected.replay.completeness.missingEdges} missing links`], { timeout: 30_000 })
    await expect(page.locator(".ct-replay__objective")).toHaveText(expected.replay.work.objective)
    for (const key of ["trigger", "context", "plan", "governance", "execution", "verification", "outcome"]) if (expected.replay.explanation[key])
      await expect(page.locator(".ct-replay__narrative")).toContainText(expected.replay.explanation[key])
    await expect(page.locator(".ct-replay__edge")).toHaveCount(Math.min(24, expected.replay.edges.length))
    for (const label of ["Causal path", "Recorded moments", "Missing links"]) await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible()
    assert.equal(new URL(page.url()).searchParams.get("replayWorkId"), fixture.workId)
    return { workId: fixture.workId, replaySha256: hash(stable(expected.replay)),
      text: normalizedText(await page.locator(".ct-replay").innerText()) }
  }
  await page.getByRole("button", { name: "Provenance", exact: true }).click()
  await expect(page.locator(".ct-world__detail nav").getByRole("button", { name: "Provenance", exact: true })).toHaveAttribute("aria-current", "page")
  const sources = page.getByLabel("Source records and evidence")
  await expect(sources).toBeVisible({ timeout: 30_000 })
  await expect(sources.locator(".ct-world__source code")).toHaveText(expected.provenance.sourceRefs.map(item => item.id))
  await expect(sources.locator(".ct-world__related")).toHaveText(expected.provenance.evidenceNodes.map(item => item.label))
  return { root: expected.root, canonicalProvenance: hash(stable(expected.provenance)),
    text: normalizedText(await page.locator(".ct-world__detail").innerText()) }
}
async function accessibility(page) {
  await page.addScriptTag({ path: axeFile })
  const result = await page.evaluate(async () => window.axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } }))
  return { violations: result.violations, incomplete: result.incomplete, passes: result.passes.length,
    viewport: await page.evaluate(() => ({ width: innerWidth, documentWidth: document.documentElement.scrollWidth })) }
}
async function sanitizeTrace(rawFile, target) {
  // Traces retain DOM/network proof while removing credentials, cookies and API
  // keys structurally. Raw archives remain private and are never published.
  const privateEnvironment = JSON.parse(await readFile(fixture.authEnvFile, "utf8"))
  const secrets = [accessToken, fixture.ownerPassword, fixture.participantPassword,
    privateEnvironment.SUPABASE_SERVICE_ROLE_KEY, privateEnvironment.SUPABASE_ANON_KEY, ...additionalSessionSecrets]
  for (const origin of storageState.origins) for (const item of origin.localStorage) {
    try { const value = JSON.parse(item.value); for (const key of ["access_token", "refresh_token"]) if (typeof value[key] === "string") secrets.push(value[key]) } catch {}
  }
  execFileSync("python3", ["-c", `import json,zipfile,sys,re
src,dst=sys.argv[1:]
settings=json.loads(sys.stdin.read())
secrets=[x for x in settings['secrets'] if isinstance(x,str) and len(x)>8]
paths=sorted(set(settings['paths']),key=len,reverse=True)
sensitive=re.compile(r'^(authorization|proxy-authorization|cookie|set-cookie|apikey|password|access_token|refresh_token|id_token|client_secret)$',re.I)
def redact(s):
 for secret in secrets: s=s.replace(secret,'[REDACTED]')
 for path in paths: s=s.replace('file://'+path,'').replace(path,'')
 s=re.sub(r'(?:file://)?/workspace/(?:scratch/[^/]+/)?','[local]/',s)
 s=re.sub(r'Bearer [A-Za-z0-9._~-]+','Bearer [REDACTED]',s)
 return re.sub(r'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}','[REDACTED-JWT]',s)
def clean(v):
 if isinstance(v,list): return [clean(x) for x in v]
 if isinstance(v,dict):
  if sensitive.match(str(v.get('name',''))): return {**v,'value':'[REDACTED]'}
  return {k:('[REDACTED]' if sensitive.match(k) else clean(x)) for k,x in v.items()}
 if isinstance(v,str):
  try: return json.dumps(clean(json.loads(v))) if v[:1] in ('{','[') else redact(v)
  except ValueError: return redact(v)
 return v
with zipfile.ZipFile(src) as source,zipfile.ZipFile(dst,'x',compression=zipfile.ZIP_DEFLATED) as out:
 for item in source.infolist():
  data=source.read(item.filename)
  try:
   text=data.decode()
   if item.filename.endswith(('.trace','.network','.json')):
    text='\\n'.join(json.dumps(clean(json.loads(line)),separators=(',',':')) for line in text.splitlines() if line)+'\\n'
   else:
    try: text=json.dumps(clean(json.loads(text)),separators=(',',':'))
    except ValueError: pass
   data=redact(text).encode()
  except UnicodeDecodeError: pass
  for secret in secrets:
   if secret.encode() in data: raise RuntimeError('TRACE_SECRET_REMAINS')
  if re.search(rb'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}',data): raise RuntimeError('TRACE_JWT_REMAINS')
  out.writestr(item.filename,data)
`, rawFile, target], { input: JSON.stringify({ secrets, paths: [repo, process.cwd(), output, resolve(output, ".."), resolve(repo, "..")].map(path => path + "/") }) })
}
async function runJourney(entry, trial, diagnostic) {
  const browser = await launch()
  const context = await contextFor(browser)
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  const errors = []
  const errorEvents = []
  let phase = "entry"
  page.on("pageerror", error => {
    errors.push(error.message)
    errorEvents.push({ message: error.message, url: page.url(), epochMs: Date.now(), phase })
  })
  const instrumented = await instrument(browser, page, diagnostic)
  try {
    for (const cache of ["cold", "warm"]) {
      phase = cache + ":entry"
      const name = `${arm}-${entry}-${trial}-${cache}${diagnostic ? "-diagnostic" : ""}`
      const journey = { name, entry, cache, trial, diagnostic, status: "RUNNING", stages: [], output: {}, errors: [], source }
      ;(diagnostic ? report.diagnostics : report.journeys).push(journey)
      await save()
      await admit(name)
      if (cache === "warm") await page.goto("about:blank")
      await instrumented.clearNetwork()
      if (diagnostic) await context.tracing.start({ screenshots: true, snapshots: true, sources: false })
      const before = await instrumented.snapshot()
      let profiling = false
      if (diagnostic) { await instrumented.cdp.send("Profiler.start"); profiling = true; journey.profileMarkers = { startEpochMs: Date.now() } }
      try {
        const mePromise = page.waitForResponse(response => new URL(response.url()).pathname === "/api/centropy/me")
        await page.goto(fixture.urls[entry], { waitUntil: "domcontentloaded" })
        const me = await mePromise
        assert.equal(me.status(), 200)
        assert.equal((await me.json()).userId, fixture.ownerId)
        await verifyReady(page, entry)
        const ready = await instrumented.snapshot()
        journey.ready = delta(before, ready)
        phase = cache + ":first-action"
        journey.output.firstAction = await firstAction(page, entry)
        const first = await instrumented.snapshot()
        if (diagnostic) journey.profileMarkers.firstActionEpochMs = Date.now()
        journey.stages.push({ name: "first-action", ...delta(before, first), scriptUrls: first.scriptUrls, executedScriptUrls: first.executedScriptUrls,
          ...(diagnostic ? { coverage: first.coverage } : {}) })
        phase = cache + ":follow-up"
        journey.output.followUp = await followUp(page, entry)
        const follow = await instrumented.snapshot()
        if (diagnostic) {
          journey.profileMarkers.completeEpochMs = Date.now()
          const { profile } = await instrumented.cdp.send("Profiler.stop"); profiling = false
          journey.cpuProfile = `${name}.cpuprofile`
          await write(journey.cpuProfile, profile)
        }
        journey.stages.push({ name: "follow-up", ...delta(first, follow), scriptUrls: follow.scriptUrls, executedScriptUrls: follow.executedScriptUrls,
          ...(diagnostic ? { coverage: follow.coverage } : {}) })
        journey.stages.push({ name: "complete", ...delta(before, follow), scriptUrls: follow.scriptUrls, executedScriptUrls: follow.executedScriptUrls,
          ...(diagnostic ? { coverage: follow.coverage } : {}) })
        journey.outputSha256 = hash(journey.output)
        journey.network = follow.network
        journey.browserTiming = { ready: ready.dom, complete: follow.dom }
        const authenticated = follow.network.find(row => row.url.endsWith("/api/centropy/me") && row.status === 200)
        journey.authenticatedBeforePrivateRead = Boolean(authenticated && follow.network.filter(row =>
          row.url.includes("/api/centropy/") && !row.url.endsWith("/api/centropy/me"))
          .every(row => row.timestamp >= authenticated.responseTimestamp))
        assert(journey.authenticatedBeforePrivateRead)
        let settledWithinBound = true
        phase = cache + ":deferred-tail"
        await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => { settledWithinBound = false })
        const settled = await instrumented.snapshot()
        journey.deferredTail = { ...delta(follow, settled), settledWithinBound, boundMs: 3000,
          explanation: "Post-action background, preload and speculative work before accessibility instrumentation",
          scriptUrls: settled.scriptUrls, executedScriptUrls: settled.executedScriptUrls,
          ...(diagnostic ? { coverage: settled.coverage } : {}) }
        journey.includingDeferredTail = delta(before, settled)
        journey.network = settled.network
        journey.hintInventory = settled.observedHints
        phase = cache + ":accessibility"
        journey.accessibility = await accessibility(page)
        const audited = await instrumented.snapshot()
        journey.accessibilityCpu = delta(settled, audited)
        assert.equal(journey.accessibility.viewport.documentWidth <= journey.accessibility.viewport.width, true, "No horizontal overflow")
        if (journey.accessibility.violations.length) journey.accessibilityStatus = "EXISTING_OR_NEW_VIOLATIONS_RECORDED_FOR_COMPARISON"
        else journey.accessibilityStatus = "PASS"
        assert.deepEqual(errors, [], "Runtime errors")
        if (diagnostic) {
          const screenshot = `${name}.png`
          await page.screenshot({ path: join(output, screenshot), animations: "disabled", fullPage: true })
          journey.screenshot = { file: screenshot, sha256: createHash("sha256").update(await readFile(join(output, screenshot))).digest("hex") }
        }
        journey.status = "PASS"
      } catch (error) {
        journey.status = "INCOMPLETE"
        journey.error = error instanceof Error ? error.message : String(error)
        report.failures.push({ entry, cache, trial, diagnostic, error: journey.error })
        await page.screenshot({ path: join(output, `${name}-failure.png`), animations: "disabled" }).catch(() => undefined)
      } finally {
        journey.errors = [...errors]
        journey.errorEvents = [...errorEvents]
        if (profiling) {
          const { profile } = await instrumented.cdp.send("Profiler.stop")
          journey.cpuProfile = `${name}-incomplete.cpuprofile`
          await write(journey.cpuProfile, profile)
        }
        if (diagnostic) {
          const raw = join(output, `${name}.private.zip`)
          await context.tracing.stop({ path: raw })
          const sanitized = `${name}.trace.zip`
          await sanitizeTrace(raw, join(output, sanitized))
          journey.trace = { file: sanitized, sha256: createHash("sha256").update(await readFile(join(output, sanitized))).digest("hex"), credentialsRedacted: true }
        }
        await save()
      }
      console.log(JSON.stringify({ name, status: journey.status, cpuMs: journey.stages.find(stage => stage.name === "complete")?.rendererCpuMs,
        error: journey.error?.slice(0, 600) }))
      if (journey.status !== "PASS") break
    }
  } finally { await context.close(); await browser.close() }
}

async function hydrationProbe() {
  assert(job.qualification !== "SCORED", "A hydration breakpoint probe must never enter timing scores")
  const browser = await launch()
  const context = await contextFor(browser)
  const page = await context.newPage()
  const { cdp } = await instrument(browser, page, false)
  const result = { status: "RUNNING", limits, attempts: [], errors: [], mismatches: [], breakpoints: [],
    qualification: "Diagnostic-only production Replay hard reloads with a CDP breakpoint at React's hydration mismatch; no performance qualification" }
  report.hydrationProbe = result
  page.on("pageerror", error => result.errors.push({ message: error.message, url: page.url(), epochMs: Date.now() }))
  await cdp.send("Debugger.enable")
  for (const filename of await readdir(join(repo, ".next/static/chunks"))) {
    if (!filename.endsWith(".js")) continue
    const source = await readFile(join(repo, ".next/static/chunks", filename), "utf8")
    const pattern = /function (\w+)\((\w+)\)\{var \w+=Error\(\w+\(418,/g
    for (const match of source.matchAll(pattern)) {
      const offset = match.index + match[0].indexOf("{") + 1
      const prefix = source.slice(0, offset).split("\n")
      const location = { url: `${base}/_next/static/chunks/${filename}`, lineNumber: prefix.length - 1,
        columnNumber: prefix.at(-1).length }
      const breakpoint = await cdp.send("Debugger.setBreakpointByUrl", location)
      result.breakpoints.push({ ...location, breakpointId: breakpoint.breakpointId, parameter: match[2] })
    }
  }
  assert(result.breakpoints.length, "Locate the emitted React hydration mismatch function before probing")
  cdp.on("Debugger.paused", async event => {
    try {
      const breakpoint = result.breakpoints.find(item => event.hitBreakpoints?.includes(item.breakpointId))
      if (breakpoint && event.callFrames[0]) {
        const parameter = breakpoint.parameter
        const observation = await cdp.send("Debugger.evaluateOnCallFrame", {
          callFrameId: event.callFrames[0].callFrameId, returnByValue: true,
          expression: `(() => { const fiber = ${parameter}; const parents = []; for (let node = fiber; node && parents.length < 16; node = node.return) parents.push(typeof node.type === "string" ? node.type : node.type?.name ?? "tag:" + node.tag); return { url: location.href, tag: typeof fiber.type === "string" ? fiber.type : null, className: fiber.stateNode?.className, actualText: fiber.stateNode?.textContent, expectedText: typeof fiber.memoizedProps?.children === "string" ? fiber.memoizedProps.children : null, parents }; })()` })
        result.mismatches.push({ epochMs: Date.now(), ...observation.result.value })
      }
    } catch (error) { result.inspectionError = error.message }
    finally { await cdp.send("Debugger.resume").catch(() => undefined) }
  })
  let tracing = false
  try {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false }); tracing = true
    const root = encodeURIComponent(JSON.stringify(expected.root))
    const url = fixture.urls.investigation + `?root=${root}&replayWorkId=${fixture.workId}`
    const attempts = Number(job.probeRepetitions ?? 10)
    assert(Number.isInteger(attempts) && attempts > 0 && attempts <= 20)
    for (let index = 0; index < attempts; index++) {
      await admit(`hydration reload probe ${index}`)
      const attempt = { index, startedAt: new Date().toISOString(), operation: index ? "reload" : "direct-navigation" }
      result.attempts.push(attempt)
      if (index) await page.reload()
      else await page.goto(url)
      await expect(page.locator(".ct-replay__objective")).toHaveText(expected.replay.work.objective, { timeout: 30_000 })
      await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => undefined)
      attempt.outputVerified = true
      attempt.completedAt = new Date().toISOString()
      await save()
      if (result.mismatches.length || result.errors.length) break
    }
    result.status = result.errors.length ? "OBSERVED_HYDRATION_FAILURE" : "NOT_REPRODUCED"
    if (result.errors.length) report.failures.push({ stage: "hydration-probe", error: result.errors[0].message })
  } finally {
    if (tracing) {
      const raw = join(output, `${arm}-hydration-probe.private.zip`)
      await context.tracing.stop({ path: raw })
      result.trace = `${arm}-hydration-probe.trace.zip`
      await sanitizeTrace(raw, join(output, result.trace))
    }
    await context.close(); await browser.close(); await save()
  }
}

async function continuity() {
  await admit("navigation, session and role continuity")
  const browser = await launch()
  const context = await contextFor(browser)
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  const meter = await instrument(browser, page, false)
  let phaseStart = await meter.snapshot()
  const result = { status: "RUNNING", steps: [], errors: [], errorEvents: [], traces: [], limits,
    measurement: "Same browser limits as timed routes; continuity uses active trace instrumentation and is excluded from performance ratios" }
  await page.addInitScript(() => {
    // Only the microphone event source is synthetic. Session verification,
    // navigation, input and canonical reads remain the production application.
    const state = { instances: [], starts: 0, aborts: 0 }
    class RouteRecognition {
      constructor() { state.instances.push(this) }
      start() { state.starts++; this.onstart?.() }
      stop() { this.onend?.() }
      abort() { state.aborts++; this.onend?.() }
    }
    window.SpeechRecognition = RouteRecognition
    window.__routeVoice = state
  })
  report.continuity = result
  const record = async (name, observed) => {
    const end = await meter.snapshot()
    result.steps.push({ name, observed, metrics: delta(phaseStart, end) })
    await save()
    await admit("after continuity: " + name)
    phaseStart = await meter.snapshot()
  }
  const env = JSON.parse(await readFile(fixture.authEnvFile, "utf8"))
  const { Client } = backendRequire("pg")
  const admin = new Client({ connectionString: env.DATABASE_URL })
  await admin.connect()
  const initial = (await admin.query("SELECT role,status FROM finnor_os.users WHERE id=$1 AND tenant_id=$2", [fixture.ownerId, fixture.tenantId])).rows[0]
  page.on("pageerror", error => {
    result.errors.push(error.message)
    result.errorEvents.push({ message: error.message, url: page.url(), epochMs: Date.now(),
      afterCompletedStep: result.steps.at(-1)?.name ?? "entry" })
  })
  let tracing = false
  try {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false }); tracing = true
    await page.goto(fixture.urls.investigation)
    await verifyReady(page, "investigation")
    const draft = "Unsubmitted route-boundary draft: inspect the exact Atlas evidence."
    const composer = () => page.getByRole("textbox", { name: "Message Centropy", exact: true })
    const modelPicker = () => page.getByRole("combobox", { name: "Intelligence model", exact: true })
    await composer().fill(draft)
    await expect(modelPicker()).toHaveValue("auto")
    await modelPicker().selectOption("sonnet")
    await page.getByRole("button", { name: "Open World", exact: true }).click()
    await expect(page.locator(".ct-world__header").getByRole("heading", { level: 2 })).toHaveText(expected.rootNode.label)
    await expect(composer()).toHaveValue(draft)
    await expect(modelPicker()).toHaveValue("sonnet")
    await expect(page.getByRole("button", { name: "Open Canvas", exact: true })).toBeFocused()
    const selectedNode = expected.projection.nodes.find(node => node.type === "pe_deal_risk") ?? expected.rootNode
    await page.locator(".ct-world__objects").getByRole("button").filter({ has: page.getByText(selectedNode.label, { exact: true }) }).click()
    const selectedHeading = selectedNode === expected.rootNode ? ".ct-world__header h2" : ".ct-world__detail > header h3"
    await expect(page.locator(selectedHeading)).toHaveText(selectedNode.label)
    await expect.poll(() => JSON.parse(new URL(page.url()).searchParams.get("object")), { message: "Selected object commits to the existing World URL" }).toEqual(selectedNode.ref)
    await page.getByRole("button", { name: "Open Canvas", exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/centropy/investigations/${fixture.threadId}`))
    await expect(composer()).toHaveValue(draft)
    await expect(modelPicker()).toHaveValue("sonnet")
    assert.deepEqual(JSON.parse(new URL(page.url()).searchParams.get("root")), expected.root)
    assert.deepEqual(JSON.parse(new URL(page.url()).searchParams.get("object")), selectedNode.ref)
    await expect(page.getByRole("button", { name: "Open World", exact: true })).toBeFocused()
    await composer().focus()
    await composer().evaluate(element => element.setSelectionRange(3, 15))
    await page.goBack()
    await expect(page).toHaveURL(/\/centropy\/world\?/)
    await expect(composer()).toHaveValue(draft)
    await expect(composer()).toBeFocused()
    assert.deepEqual(await composer().evaluate(element => [element.selectionStart, element.selectionEnd]), [3, 15])
    assert.deepEqual(JSON.parse(new URL(page.url()).searchParams.get("object")), selectedNode.ref)
    await expect(modelPicker()).toHaveValue("sonnet")
    await modelPicker().focus()
    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`/centropy/investigations/${fixture.threadId}$`))
    await expect(composer()).toHaveValue(draft)
    await expect(modelPicker()).toHaveValue("sonnet")
    await expect(modelPicker()).toBeFocused()
    await record("investigation-world-canvas-back", { sameThread: true, exactRoot: expected.root, exactObject: selectedNode.ref,
      unsentDraftPreserved: true, modeButtonFocusPreserved: true, composerSelectionPreserved: [3, 15], backStackPreserved: true,
      selectedModel: "sonnet", modelSelectionAcrossRoutesPreserved: true, modelPickerBackFocusPreserved: true })

    await page.getByRole("button", { name: "Start voice input", exact: true }).click()
    await expect(page.getByRole("button", { name: "Stop voice input", exact: true })).toBeVisible()
    await page.evaluate(() => {
      window.__routeVoice.queuedResultCallback = window.__routeVoice.instances.at(-1).onresult
      window.__routeVoice.queuedResultCallback({ results: [{ 0: { transcript: "Synthetic microphone continuation." }, isFinal: true }] })
    })
    await expect(composer()).toHaveValue(draft + " Synthetic microphone continuation.")
    await page.getByRole("button", { name: "Open World", exact: true }).click()
    await expect(page.locator(".ct-world__header").getByRole("heading", { level: 2 })).toHaveText(expected.rootNode.label)
    await expect(page.getByRole("button", { name: "Stop voice input", exact: true })).toBeVisible()
    assert.deepEqual(await page.evaluate(() => ({ starts: window.__routeVoice.starts, aborts: window.__routeVoice.aborts, instances: window.__routeVoice.instances.length })), { starts: 1, aborts: 0, instances: 1 })
    await page.getByRole("button", { name: "Open Canvas", exact: true }).click()
    await expect(page.getByRole("button", { name: "Stop voice input", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Cancel voice input and restore draft", exact: true }).click()
    await expect(composer()).toHaveValue(draft)
    await page.evaluate(() => window.__routeVoice.queuedResultCallback({ results: [{ 0: { transcript: "Late stale microphone output" }, isFinal: true }] }))
    await expect(composer()).toHaveValue(draft)
    await record("active-dictation-route-continuity", { eventSource: "DETERMINISTIC_SYNTHETIC_SPEECH_RECOGNITION",
      realMicrophoneQualified: false, startsAcrossRoutes: 1, abortsDuringNavigation: 0, cancelRestoredOriginalDraft: true, lateCallbackIgnored: true })

    if (job.secondaryDrafts === true) {
      const missions = page.getByRole("region", { name: "Outcome Pack missions", exact: true })
      const missionDraft = "Unsubmitted bounded mission: reconcile the recorded Atlas evidence."
      await missions.getByRole("button", { name: "Explore bounded missions", exact: false }).click()
      await missions.getByRole("button", { name: /Bounded operator objective to verified resolution/ }).click()
      await missions.getByPlaceholder("State the bounded outcome for this Deal", { exact: true }).fill(missionDraft)
      await missions.getByLabel("Completion check", { exact: false }).selectOption("open_requests")
      await missions.getByLabel("Execution mode", { exact: false }).selectOption("shadow")
      await page.getByRole("button", { name: "Open World", exact: true }).click()
      await expect(page.locator(".ct-world__header").getByRole("heading", { level: 2 })).toHaveText(expected.rootNode.label)
      await expect(missions.getByPlaceholder("State the bounded outcome for this Deal", { exact: true })).toHaveValue(missionDraft, { timeout: 30_000 })
      await expect(missions.getByLabel("Completion check", { exact: false })).toHaveValue("open_requests")
      await expect(missions.getByLabel("Execution mode", { exact: false })).toHaveValue("shadow")
      await page.getByRole("button", { name: "Open Canvas", exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/centropy/investigations/${fixture.threadId}`))
      await expect(missions.getByPlaceholder("State the bounded outcome for this Deal", { exact: true })).toHaveValue(missionDraft, { timeout: 30_000 })
      await expect(missions.getByLabel("Completion check", { exact: false })).toHaveValue("open_requests")
      await missions.getByRole("button", { name: "Close bounded missions", exact: false }).click()
      await record("bounded-mission-draft-across-routes", { exactDeal: fixture.dealId, objective: missionDraft,
        selectedPack: "general_operator_objective", completionCheck: "open_requests", executionMode: "shadow", recordedMutation: false })

      await page.getByRole("button", { name: "Open World", exact: true }).click()
      await expect(page.locator(".ct-world__header").getByRole("heading", { level: 2 })).toHaveText(expected.rootNode.label)
      await page.getByLabel("Account menu", { exact: true }).click()
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      const settings = page.getByRole("dialog", { name: "Settings", exact: true })
      await expect(settings).toBeVisible()
      await settings.getByLabel("Record area", { exact: false }).selectOption("operating-profile")
      await expect(settings.getByLabel("Record operation", { exact: false })).toHaveValue("http.put.operating-profile")
      await settings.getByRole("checkbox", { name: "Include employee", exact: true }).check()
      const title = settings.getByRole("group", { name: "title *", exact: true })
      await title.getByLabel("Value format", { exact: true }).selectOption("0")
      const titleDraft = "Unsubmitted Atlas evidence analyst"
      await title.getByRole("textbox").fill(titleDraft)
      await settings.getByRole("button", { name: "Review record change", exact: true }).click()
      await expect(settings.locator(".ct-record-review")).toContainText(titleDraft)
      const acknowledgement = settings.getByRole("checkbox", { name: "I reviewed this exact record change.", exact: true })
      await acknowledgement.check()
      await title.getByRole("textbox").focus()
      await title.getByRole("textbox").evaluate(element => element.setSelectionRange(4, 14))
      for (const navigate of [() => page.goBack(), () => page.goForward()]) {
        await navigate()
        await expect(settings).toBeVisible()
        await expect(settings.getByLabel("Record area", { exact: false })).toHaveValue("operating-profile")
        await expect(settings.getByLabel("Record operation", { exact: false })).toHaveValue("http.put.operating-profile")
        await expect(title.getByRole("textbox")).toHaveValue(titleDraft)
        await expect(settings.locator(".ct-record-review")).toContainText(titleDraft)
        await expect(acknowledgement).toBeChecked()
        await expect(title.getByRole("textbox")).toBeFocused()
        assert.deepEqual(await title.getByRole("textbox").evaluate(element => [element.selectionStart, element.selectionEnd]), [4, 14])
      }
      await settings.getByRole("button", { name: "Close Settings", exact: true }).click()
      await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeFocused()
      await page.goBack()
      await expect(page).toHaveURL(new RegExp(`/centropy/investigations/${fixture.threadId}`))
      await expect(composer()).toHaveValue(draft)
      await record("settings-record-draft-and-browser-back", { selectedArea: "operating-profile", selectedOperation: "http.put.operating-profile",
        titleDraft, exactReviewPreserved: true, acknowledgementPreserved: true, exactFieldFocusPreserved: true,
        fieldSelectionPreserved: [4, 14], settingsOpenerFocusPreserved: true, recordedMutation: false })
      result.pendingEffectsBrowserCoverage = { covered: false,
        reason: "The existing canonical Atlas fixture has one completed action and no pending governed effect; pending note/ack remount behavior is covered separately by component tests, not claimed as a signed effect execution." }
    }

    await page.getByRole("button", { name: "Investigations", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Recent Investigations", exact: true })
    await expect(dialog).toBeVisible()
    assert(await dialog.evaluate(element => element.contains(document.activeElement)))
    await page.keyboard.press("Escape")
    await expect(dialog).not.toBeVisible()
    await expect(page.getByRole("button", { name: "Investigations", exact: true })).toBeFocused()
    await record("native-investigation-dialog", { focusEntered: true, escapeClosed: true, openerRegainedFocus: true })

    await page.getByRole("button", { name: "Why did this happen?", exact: false }).click()
    await expect(page.locator(".ct-replay__meta")).toContainText(`${expected.replay.completeness.provenEdges} proven`)
    await page.getByRole("button", { name: "Recorded moments", exact: true }).click()
    await expect(page.locator(".ct-replay__moments > div")).toHaveCount(expected.replay.moments.length)
    await page.getByRole("button", { name: "Missing links", exact: true }).click()
    for (const gap of new Set([...expected.replay.explanation.gaps, ...expected.replay.completeness.missing]))
      await expect(page.locator(".ct-replay__gaps")).toContainText(gap)
    await page.reload()
    await expect(page.locator(".ct-replay__objective")).toHaveText(expected.replay.work.objective)
    await expect(page.locator(".ct-replay__meta")).toContainText(`${expected.replay.completeness.provenEdges} proven`)
    assert.equal(new URL(page.url()).searchParams.get("replayWorkId"), fixture.workId)
    await record("complete-causal-replay-and-reload", { narrativeSections: 7, moments: expected.replay.moments.length,
      edges: expected.replay.edges.length, representationGaps: [...new Set([...expected.replay.explanation.gaps, ...expected.replay.completeness.missing])], exactWork: fixture.workId, restoredQuery: true })

    const draftUrl = fixture.urls.investigation + "?artifactMode=draft&artifactDocumentId=90000000-0000-4000-8000-000000000028&artifactVersionId=90000000-0000-4000-8000-000000000029"
    await page.goto(draftUrl)
    await expect(page.getByRole("heading", { name: "Document structure", exact: true })).toBeVisible({ timeout: 30_000 })
    const artifactBefore = normalizedText(await page.locator(".ct-artifact").innerText())
    await page.reload()
    await expect(page.getByRole("heading", { name: "Document structure", exact: true })).toBeVisible({ timeout: 30_000 })
    assert.equal(normalizedText(await page.locator(".ct-artifact").innerText()), artifactBefore)
    await record("exact-draft-artifact-url", { documentId: "90000000-0000-4000-8000-000000000028",
      versionId: "90000000-0000-4000-8000-000000000029", reloadOutputSha256: hash(artifactBefore) })

    await page.goto(fixture.urls.investigation + `?replayWorkId=${fixture.workId}`)
    await expect(page.locator(".ct-replay__objective")).toHaveText(expected.replay.work.objective)
    await composer().fill("PRIVATE DRAFT BEFORE CANONICAL SUSPENSION")
    if (job.secondaryDrafts === true) {
      const missions = page.getByRole("region", { name: "Outcome Pack missions", exact: true })
      await missions.getByRole("button", { name: "Explore bounded missions", exact: false }).click()
      await missions.getByRole("button", { name: /Bounded operator objective to verified resolution/ }).click()
      await missions.getByPlaceholder("State the bounded outcome for this Deal", { exact: true }).fill("PRIVATE MISSION DRAFT BEFORE CANONICAL SUSPENSION")
      await missions.getByLabel("Completion check", { exact: false }).selectOption("open_requests")
    }
    await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE id=$1 AND tenant_id=$2", [fixture.ownerId, fixture.tenantId])
    const rejection = page.waitForResponse(response => new URL(response.url()).pathname === `/api/centropy/works/${fixture.workId}/replay`)
    await page.getByRole("button", { name: "Refresh causal replay", exact: true }).click()
    const denied = await rejection
    assert([401, 403].includes(denied.status()))
    await expect(page.getByRole("heading", { name: "Workspace unavailable", exact: true })).toBeVisible()
    await expect(page.locator(".ct-replay")).toHaveCount(0)
    await expect(composer()).toHaveCount(0)
    await admin.query("UPDATE finnor_os.users SET status=$3 WHERE id=$1 AND tenant_id=$2", [fixture.ownerId, fixture.tenantId, initial.status])
    await page.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(page.locator(".ct-replay__objective")).toHaveText(expected.replay.work.objective)
    await expect(composer()).toHaveValue("")
    if (job.secondaryDrafts === true) {
      const missions = page.getByRole("region", { name: "Outcome Pack missions", exact: true })
      await missions.getByRole("button", { name: "Explore bounded missions", exact: false }).click()
      await missions.getByRole("button", { name: /Bounded operator objective to verified resolution/ }).click()
      await expect(missions.getByPlaceholder("State the bounded outcome for this Deal", { exact: true })).toHaveValue("")
      await expect(missions.getByLabel("Completion check", { exact: false })).toHaveValue("closing_readiness")
      await missions.getByRole("button", { name: "Close bounded missions", exact: false }).click()
      await page.getByLabel("Account menu", { exact: true }).click()
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      const settings = page.getByRole("dialog", { name: "Settings", exact: true })
      await expect(settings.getByLabel("Record area", { exact: false })).toHaveValue("preferences")
      await expect(settings.locator(".ct-record-review")).toHaveCount(0)
      await settings.getByRole("button", { name: "Close Settings", exact: true }).click()
      result.secondaryMissionDraftWithdrawnOnCanonicalRefusal = true
      result.settingsDefaultsAfterCanonicalRefusal = true
    }
    await record("canonical-revocation-without-reload", { status: denied.status(), privatePanelWithdrawn: true,
      oldDraftWithdrawn: true, authorizedRetryReread: true, originalDocument: true })

    await admin.query("UPDATE finnor_os.users SET role='participant' WHERE id=$1 AND tenant_id=$2", [fixture.ownerId, fixture.tenantId])
    await page.reload()
    await expect(page.getByRole("heading", { name: "Participant workspace", exact: true })).toBeVisible()
    await expect(page.locator(".ct-replay")).toHaveCount(0)
    await expect(composer()).toHaveCount(0)
    await record("same-session-canonical-role-change", { currentRole: "participant", ownerShellAbsent: true, oldPanelAbsent: true })
    await admin.query("UPDATE finnor_os.users SET role=$3 WHERE id=$1 AND tenant_id=$2", [fixture.ownerId, fixture.tenantId, initial.role])

    const raw = join(output, `${arm}-continuity.private.zip`)
    await context.tracing.stop({ path: raw }); tracing = false
    await sanitizeTrace(raw, join(output, `${arm}-continuity.trace.zip`))
    result.traces.push(`${arm}-continuity.trace.zip`)
    const providerLogout = page.waitForResponse(response => new URL(response.url()).pathname === "/auth/v1/logout")
    await page.getByRole("button", { name: "Sign out", exact: true }).click()
    assert.equal((await providerLogout).status(), 204, "Real Auth sign-out completes before navigating to another login")
    await expect.poll(async () => (await context.storageState()).origins.every(origin => origin.localStorage.every(item => {
      try { return !JSON.parse(item.value)?.access_token } catch { return true }
    })), { message: "The Auth SDK removes the old locally persisted session before the next login" }).toBe(true)
    await expect(page.locator(".ct-replay")).toHaveCount(0)
    await expect(composer()).toHaveCount(0)
    await page.goto("/centropy/login")
    await page.getByLabel("Email", { exact: true }).fill(fixture.participantEmail)
    await page.getByLabel("Password", { exact: true }).fill(fixture.participantPassword)
    const identity = page.waitForResponse(response => new URL(response.url()).pathname === "/api/centropy/me")
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    const participantMe = await identity
    assert.equal(participantMe.status(), 200)
    const participantIdentity = await participantMe.json()
    assert.equal(participantIdentity.userId, fixture.participantId)
    assert.equal(participantIdentity.role, "participant")
    const participantAuthorization = await participantMe.request().headerValue("authorization")
    additionalSessionSecrets.push(participantAuthorization?.replace(/^Bearer /, ""))
    for (const origin of (await context.storageState()).origins) for (const item of origin.localStorage) {
      try { const value = JSON.parse(item.value); for (const key of ["access_token", "refresh_token"]) if (typeof value[key] === "string") additionalSessionSecrets.push(value[key]) } catch {}
    }
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false }); tracing = true
    const privateRead = await page.request.get(base + `/api/centropy/threads/${fixture.threadId}`, { headers: { authorization: participantAuthorization } })
    assert([403, 404].includes(privateRead.status()), "Another signed employee cannot read the old private Investigation")
    await page.goto(fixture.urls.investigation + `?replayWorkId=${fixture.workId}`)
    await expect(page.getByRole("heading", { name: "Participant workspace", exact: true })).toBeVisible()
    await expect(page.locator(".ct-replay")).toHaveCount(0)
    await expect(composer()).toHaveCount(0)
    await page.goto("/centropy/desk")
    await expect(page.getByRole("heading", { name: "No work assigned", exact: true })).toBeVisible()
    await record("ordinary-sign-out-and-other-signed-session", { sameBrowserContext: true, realFormLogin: true,
      oldSessionRemovedBeforeLogin: true, canonicalParticipant: fixture.participantId,
      previousPrivateThreadStatus: privateRead.status(), previousWorkAbsent: true, previousDraftAbsent: true })
    await page.screenshot({ path: join(output, `${arm}-participant-session.png`), fullPage: true, animations: "disabled" })
    const participantRaw = join(output, `${arm}-participant-session.private.zip`)
    await context.tracing.stop({ path: participantRaw }); tracing = false
    await sanitizeTrace(participantRaw, join(output, `${arm}-participant-session.trace.zip`))
    result.traces.push(`${arm}-participant-session.trace.zip`)
    assert.deepEqual(result.errors, [])
    result.network = (await meter.snapshot()).network
    result.status = "PASS"
  } catch (error) {
    result.status = "INCOMPLETE"
    result.error = error instanceof Error ? error.message : String(error)
    report.failures.push({ stage: "continuity", error: result.error })
    await page.screenshot({ path: join(output, `${arm}-continuity-failure.png`), animations: "disabled" }).catch(() => undefined)
  } finally {
    await admin.query("UPDATE finnor_os.users SET role=$3,status=$4 WHERE id=$1 AND tenant_id=$2", [fixture.ownerId, fixture.tenantId, initial.role, initial.status])
    await admin.end()
    if (tracing) {
      const raw = join(output, `${arm}-continuity-failed.private.zip`)
      await context.tracing.stop({ path: raw })
      await sanitizeTrace(raw, join(output, `${arm}-continuity-failed.trace.zip`))
    }
    await context.close(); await browser.close(); await save()
    console.log(JSON.stringify({ continuity: result.status, steps: result.steps.map(step => step.name), error: result.error }))
  }
}

try {
  await bootstrap()
  await save()
  for (const entry of selected) {
    if (entry === "hydration") { await hydrationProbe(); continue }
    if (entry === "continuity") { await continuity(); continue }
    if (job.timed !== false) for (let trial = 0; trial < repeat; trial++) await runJourney(entry, trial, false)
    if (job.diagnostics !== false) await runJourney(entry, 0, true)
  }
  report.status = report.failures.length ? "INCOMPLETE" : "PASS"
} catch (error) {
  report.status = "INCOMPLETE"
  report.failures.push({ stage: "setup", error: error instanceof Error ? error.stack : String(error) })
} finally {
  report.completedAt = new Date().toISOString()
  await save()
  await write("runtime-chunks.json", { schema: "centropy.route-startup-runtime-chunks/v1", arm, source,
    journeys: report.diagnostics.map(({ entry, cache, trial, status, stages, deferredTail }) => ({ entry, cache, trial, status,
      stages: deferredTail ? [...stages, { name: "deferred-tail", ...deferredTail }] : stages })) })
  console.log(JSON.stringify({ status: report.status, output, timedJourneys: report.journeys.length,
    diagnosticJourneys: report.diagnostics.length, failures: report.failures.length }))
  if (report.status !== "PASS") process.exitCode = 1
}
