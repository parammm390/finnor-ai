import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import http, { createServer, request } from "node:http"
import { existsSync, createWriteStream } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { verifyEc2Origins } from "./verify-ec2-origins.mjs"

const [mode, previousRoot, candidateRoot, baselineRoot, state, authBinary, caddy] = process.argv.slice(2)
assert.ok(["baseline", "rollback", "paired"].includes(mode) &&
  [previousRoot, candidateRoot, baselineRoot, state, authBinary, caddy].every(path => path && isAbsolute(path)))
assert.ok(!existsSync(state), "Rehearsal state must be new")
const previousSha = "4f250aea7a886cb780cafbee7f6d37cfd80f662b"
const candidateSha = "da69265f0c2bf42c431e5b8d53fbee33b9fcbb5a"
const activationSha = "78cc5ae40b49eade837a016c96c391aec197d927"
for (const [root, sha] of [[previousRoot, previousSha], [candidateRoot, candidateSha], [baselineRoot, activationSha]]) {
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), sha)
}
const baseline = await import(join(baselineRoot, "scripts/release/activate-prepared-ec2-release.mjs"))
const implementation = await import("./activate-prepared-ec2-release.mjs")
const activate = mode === "rollback" ? implementation.activatePreparedEc2Release : baseline.activatePreparedEc2Release
const migrationHead = "postz_zzzzzz_work_input_order.sql"
const adminSocket = join(state, "admin.sock")
const tcpAdmin = process.env.FINNOR_REHEARSAL_CADDY_TCP === "1"
if (tcpAdmin) {
  // Some disposable Linux runners cannot open AF_UNIX sockets. Keep the
  // compiled Caddy process and its conditional admin API in the rehearsal.
  const originalRequest = http.request
  http.request = function (options, ...args) {
    if (options?.socketPath !== adminSocket) return originalRequest.call(this, options, ...args)
    const { socketPath, ...rest } = options
    return originalRequest.call(this, { ...rest, host: "127.0.0.1", port: 20190, agent: false }, ...args)
  }
  syncBuiltinESMExports()
}
const classes = ["REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY"]
const hosts = { frontend: "127.0.0.1", realtime: "127.0.0.2" }
const loopback = "127.0.0.1"
const surface = "http://127.0.0.1:3001"
const objectiveInstruction = "Wait for the rehearsal checkpoint"
const digest = value => createHash("sha256").update(value).digest("hex")
const clean = { PATH: process.env.PATH, LANG: "C.UTF-8", NEXT_TELEMETRY_DISABLED: "1", NO_PROXY: "*", GOMAXPROCS: "2" }
const require = createRequire(join(previousRoot, "finnor-os/package.json"))
const { Client } = require("pg")
const playwright = createRequire(join(previousRoot, "package.json"))("playwright")
const started = performance.now()
const trace = []
const children = new Set()
const openStreams = new Set()
const services = []
const dbClients = []
await mkdir(state, { mode: 0o700 })
const report = { mode, previousSha, candidateSha, activationSha, migrationHead, trace, caddyAdmin: tcpAdmin ? "loopback TCP" : "Unix socket", result: "INCOMPLETE" }
const mark = (event, detail = {}) => {
  const row = { event, elapsedMs: +(performance.now() - started).toFixed(1), ...detail }
  trace.push(row)
  console.log(JSON.stringify(row))
}
function child(name, cwd, env, args, executable = process.execPath) {
  const log = createWriteStream(join(state, name + ".log"), { mode: 0o600 })
  const proc = spawn(executable, args, { cwd, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] })
  proc.stdout.pipe(log, { end: false })
  proc.stderr.pipe(log, { end: false })
  children.add(proc)
  proc.on("exit", () => { children.delete(proc); log.end() })
  return proc
}
async function step(name, cwd, env, args, executable) {
  const proc = child(name, cwd, env, args, executable)
  const code = await new Promise((done, reject) => { proc.once("error", reject); proc.once("exit", done) })
  assert.equal(code, 0, name + " failed")
}
async function poll(name, fn, timeout = 35_000, interval = 125) {
  const until = performance.now() + timeout
  let last
  while (performance.now() < until) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await delay(interval)
  }
  throw new Error(name + " exceeded its deadline", { cause: last })
}
async function stop(proc) {
  if (!children.has(proc)) return
  proc.kill("SIGTERM")
  await Promise.race([new Promise(done => proc.once("exit", done)), delay(6000)])
  if (children.has(proc)) proc.kill("SIGKILL")
}
const jsonFile = async name => JSON.parse(await readFile(name, "utf8"))
async function json(path, { origin = surface, body, token, expected = 200 } = {}) {
  const response = await fetch(origin + path, { cache: "no-store", redirect: "manual",
    headers: { ...(token && { authorization: "Bearer " + token }), ...(body && { "content-type": "application/json" }) },
    ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(12_000) })
  const result = await response.json()
  assert.equal(response.status, expected, path + " " + JSON.stringify(result).slice(0, 550))
  return result
}
function ingress(host, path, headers = {}) {
  return new Promise((done, reject) => {
    const call = request({ host: loopback, port: 3001, path, agent: false, headers: { Host: host, ...headers } }, done)
    call.on("error", reject)
    call.setTimeout(12_000, () => call.destroy(new Error("Ingress timeout")))
    call.end()
  })
}
const readPublic = async (role, path) => {
  const response = await ingress(hosts[role], path)
  assert.equal(response.statusCode, 200, path)
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}
async function stream(token, cursor) {
  const response = await ingress(hosts.realtime, "/events", {
    authorization: "Bearer " + token, ...(cursor && { "last-event-id": cursor }),
  })
  assert.equal(response.statusCode, 200)
  openStreams.add(response)
  const events = []
  let buffer = ""
  response.setTimeout(0)
  response.setEncoding("utf8")
  response.on("data", chunk => {
    buffer += chunk
    for (let index = buffer.indexOf("\n\n"); index >= 0; index = buffer.indexOf("\n\n")) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const id = /^id: (.+)$/m.exec(frame)?.[1]
      const data = /^data: (.+)$/m.exec(frame)?.[1]
      if (id && data) events.push({ id, ...JSON.parse(data) })
    }
  })
  response.on("error", () => {})
  response.on("close", () => openStreams.delete(response))
  return { response, events }
}
const slots = [
  { name: "previous", sha: previousSha, root: previousRoot, front: 3021, api: 3121, startPort: 8121 },
  { name: "candidate", sha: candidateSha, root: candidateRoot, front: 3022, api: 3122, startPort: 8131 },
]
const url = port => "http://127.0.0.1:" + port
const endpoint = port => "127.0.0.1:" + port
let db, browser, runningReader, readerLoop, auth
async function database(connectionString) {
  const client = new Client({ connectionString })
  client.on("error", error => console.error("Rehearsal PostgreSQL connection:", error.code ?? error.message))
  await client.connect()
  dbClients.push(client)
  return client
}
try {
  const providerCalls = []
  const provider = createServer(async (req, res) => {
    if (req.url === "/receipt") {
      res.setHeader("content-type", "application/json")
      return res.end(JSON.stringify(providerCalls))
    }
    if (req.url.endsWith("/task")) {
      res.setHeader("content-type", "application/json")
      return res.end(JSON.stringify({ TaskARN: "arn:aws:ecs:us-east-1:111111111111:task/finnor-disposable/" + req.url.split("/")[1] }))
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end()
    let input = ""
    for await (const chunk of req) input += chunk
    const call = JSON.parse(input)
    const prompt = JSON.parse(call.messages.find(message => message.role === "user").content)
    if (prompt.instruction !== objectiveInstruction || !prompt.goal?.criteria?.length || !prompt.constraints?.deadlineAt) {
      return res.writeHead(422).end("Unexpected fixture request")
    }
    const deadlineAt = prompt.constraints.deadlineAt
    const supports = prompt.goal.criteria.map(criterion => criterion.id)
    const proposal = { candidates: [{ version: 1, candidateKey: "rehearsal-checkpoint", nodes: [
      { key: "wait_at_checkpoint", kind: "wait", waitFor: { eventType: "deadline.reached" }, deadlineAt, supports },
      ...supports.map((criterionId, index) => ({ key: "check_" + index, kind: "check", criterionId, dependsOn: ["wait_at_checkpoint"] })),
    ] }] }
    const output = JSON.stringify(proposal)
    providerCalls.push({ inputSha256: digest(input), outputSha256: digest(output), deadlineAt, workId: prompt.goal.workId,
      eventType: "deadline.reached", model: call.model })
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ choices: [{ message: { content: output } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 } }))
  })
  await new Promise(done => provider.listen(0, loopback, done))
  services.push(provider)
  const providerOrigin = url(provider.address().port)
  auth = child("auth", previousRoot, {}, ["scripts/project-z/start-isolated-auth.mjs",
    "--state=" + join(state, "auth"), "--auth-binary=" + authBinary])
  const authEnv = await poll("GoTrue", async () => {
    if (auth.exitCode !== null) throw new Error("Authentication issuer exited")
    return jsonFile(join(state, "auth/environment.private.json"))
  }, 75_000)
  const dbEnv = { DATABASE_URL: authEnv.DATABASE_URL, FINNOR_TEST_MANAGED_EXTENSIONS: "omit" }
  const deskPath = join(state, "desk.json")
  await step("desk-seed", join(previousRoot, "finnor-os"), { ...dbEnv, NODE_ENV: "test", EMPLOYEE_DESK_ARTIFACT_PATH: deskPath },
    ["node_modules/vitest/vitest.mjs", "run", "tests/integration/employee-desk.test.ts", "-t", "shows the amended exhibit"])
  const fixed = await jsonFile(deskPath)
  db = await database(authEnv.DATABASE_URL)
  const q = (sql, args) => db.query(sql, args).then(result => result.rows)
  const configurationRole = randomUUID()
  await q(`INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name)
    VALUES($1,$2,'rehearsal-configurer','Rehearsal workforce configurer')`, [configurationRole, fixed.tenantId])
  await q(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
    VALUES($1,$2,$3,'{"kind":"tenant"}'::jsonb)`, [fixed.tenantId, fixed.approver, configurationRole])
  await q(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
    VALUES($1,$2,'workforce:configure_agent','agent_profile','allow','medium',false)`, [fixed.tenantId, configurationRole])
  const appPassword = randomBytes(24).toString("hex")
  const workerPassword = randomBytes(24).toString("hex")
  // Disposable fixture role provisioning and authoritative compute snapshot.
  await q(`ALTER ROLE finnor_app LOGIN PASSWORD '${appPassword}'; ALTER ROLE finnor_worker LOGIN PASSWORD '${workerPassword}'`)
  await q(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,
    minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
    activated_at=clock_timestamp(),activated_release_sha=$1 WHERE singleton=true`, [previousSha])
  await q(`UPDATE finnor_os.product_runtime_authority SET epoch=6,state='water_retired',
    water_intake_frozen_at=clock_timestamp(),water_retired_at=clock_timestamp(),
    activated_by='disposable-rehearsal',updated_at=clock_timestamp() WHERE authority_key='product'`)
  assert.equal((await q("SELECT state FROM finnor_os.product_runtime_authority WHERE authority_key='product'"))[0].state, "water_retired")
  const dsn = (user, password) => {
    const loc = new URL(authEnv.DATABASE_URL)
    assert.equal(loc.hostname, loopback)
    loc.username = user
    loc.password = password
    return loc.href
  }
  const actors = {}
  for (const role of ["associate", "peer", "approver"]) {
    const email = fixed[role] + "@example.test"
    const password = randomBytes(24).toString("base64url")
    await json("/auth/v1/admin/users", { origin: authEnv.SUPABASE_URL, token: authEnv.SUPABASE_SERVICE_ROLE_KEY,
      body: { email, password, email_confirm: true } })
    const session = await json("/auth/v1/token?grant_type=password", { origin: authEnv.SUPABASE_URL, body: { email, password } })
    actors[role] = { email, password, token: session.access_token }
  }
  const mounted = join(state, "secrets")
  await mkdir(mounted, { mode: 0o700 })
  const secretMap = { SUPABASE_SERVICE_ROLE_KEY: "supabase", MISTRAL_API_KEY: "model" }
  await writeFile(join(mounted, secretMap.SUPABASE_SERVICE_ROLE_KEY), authEnv.SUPABASE_SERVICE_ROLE_KEY, { mode: 0o600 })
  await writeFile(join(mounted, secretMap.MISTRAL_API_KEY), randomBytes(24).toString("hex"), { mode: 0o600 })
  const appEnv = { NODE_ENV: "production", FINNOR_ENVIRONMENT: "production", FINNOR_RELEASE_SOURCE: "disposable-rehearsal",
    SUPABASE_URL: authEnv.SUPABASE_URL, SUPABASE_ANON_KEY: authEnv.SUPABASE_ANON_KEY, FINNOR_AUTH_PROVIDER: "supabase",
    SECRETS_PROVIDER: "mounted-files", FINNOR_SECRET_IDS: JSON.stringify(secretMap), FINNOR_RUNTIME_SECRETS_DIR: mounted,
    MISTRAL_API_BASE_URL: providerOrigin + "/v1", CENTROPY_SSE_ALLOWED_ORIGINS: surface, WORKER_CONCURRENCY: "1",
    FINNOR_LLM_CONTEXT_WINDOWS: JSON.stringify({ ["openai-compatible:mistral:" + digest(providerOrigin + "/v1/chat/completions") + ":mistral-small-latest"]: 128_000 }),
    RATE_LIMIT_PER_MINUTE: "1200", RATE_LIMIT_IP_PER_MINUTE: "1200" }

  await Promise.all(slots.map(async slot => {
    slot.env = { FINNOR_COMMIT_SHA: slot.sha, FINNOR_BUILD_ID: "finnor-" + slot.sha.slice(0, 12),
      FINNOR_DEPLOYMENT_ID: "disposable-" + slot.name, FINNOR_CORE_CERTIFICATION_ID: "post-merge:" + slot.sha }
    const backend = join(slot.root, "finnor-os")
    await poll(slot.name + " compiled API", () => existsSync(join(backend, "apps/api/.next/BUILD_ID")), 300_000, 500)
    assert.equal((await readFile(join(backend, "apps/api/.next/BUILD_ID"), "utf8")).trim(), slot.env.FINNOR_BUILD_ID)
    const bundle = join(state, "web-" + slot.name)
    // The anon key and issuer are the same ones the browsers use during this rehearsal.
    await step(slot.name + "-frontend-build", slot.root, {
      NEXT_PUBLIC_SUPABASE_URL: authEnv.SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY: authEnv.SUPABASE_ANON_KEY,
      FINNOR_Z1_INSTALLED_DEVELOPMENT: "1", FINNOR_ENVIRONMENT: "ordinary_disposable", FINNOR_Z1_PROFILE: "ordinary_disposable",
    }, ["scripts/release/build-standalone-frontend.sh", bundle], "/bin/bash")
    const frontend = child(slot.name + "-frontend", bundle, {
      ...slot.env, ...appEnv, HOSTNAME: loopback, PORT: String(slot.front), FINNOR_OS_API_URL: url(slot.api),
    }, ["server.js"])
    slot.apiProcess = child(slot.name + "-api", join(backend, "apps/api"), {
      ...slot.env, ...appEnv, DATABASE_URL: dsn("finnor_app", appPassword), FINNOR_API_INSTANCE_ID: "api:" + slot.name,
    }, [join(backend, "node_modules/next/dist/bin/next"), "start", "-H", loopback, "-p", String(slot.api)])
    await poll(slot.name + " frontend health", () => frontend.exitCode === null && json("/api/release", { origin: url(slot.front) }))
    await poll(slot.name + " API health", () => json("/api/health", { origin: url(slot.api) }))
  }))
  const [previous, candidate] = slots
  async function startFleet(slot, phase) {
    slot.workers = classes.map((name, index) => child(slot.name + "-" + phase + "-" + name,
      join(slot.root, "finnor-os"), { ...slot.env, ...appEnv, DATABASE_URL: dsn("finnor_worker", workerPassword),
        FINNOR_WORKLOAD_CLASS: name, PORT: String(slot.startPort + index), FINNOR_WORKER_DEPLOYMENT_ID: slot.env.FINNOR_DEPLOYMENT_ID,
        ECS_CONTAINER_METADATA_URI_V4: providerOrigin + "/" + slot.name + "-" + name, NODE_OPTIONS: "--max-old-space-size=768" },
      ["--import", "tsx", "apps/worker/src/index.ts"]))
    await Promise.all(classes.map(async (name, index) => {
      const worker = await poll(slot.name + " " + name, () => json("/healthz", { origin: url(slot.startPort + index) }), 90_000)
      assert.equal(worker.release.commitSha, slot.sha)
      assert.equal(index === 0 ? worker.realtime : worker.serviceClass, index === 0 ? true : name)
    }))
  }
  const ready = slot => json("/api/ready", { origin: url(slot.api) })
  const ids = { frontend: "finnor-frontend", realtime: "finnor-realtime" }
  const slotPlan = slot => ({ commitSha: slot.sha, migrationHead, frontend: endpoint(slot.front), api: endpoint(slot.api), realtime: endpoint(slot.startPort) })
  const plan = { schema: "finnor.ec2-traffic.v1", hosts, ids, migrationHead, previous: slotPlan(previous), candidate: slotPlan(candidate) }
  const cfg = { admin: { listen: tcpAdmin ? "127.0.0.1:20190" : "unix/" + adminSocket },
    apps: { http: { servers: { fixture: { listen: [endpoint(3001)], automatic_https: { disable: true },
      routes: Object.entries(ids).map(([role, id]) => ({ match: [{ host: [hosts[role]] }],
        handle: [{ "@id": id, handler: "reverse_proxy", upstreams: [{ dial: plan.previous[role] }] }] })),
    } } } } }
  const configPath = join(state, "caddy.json")
  await writeFile(configPath, JSON.stringify(cfg))
  child("caddy", state, { XDG_CONFIG_HOME: state, XDG_DATA_HOME: state }, ["run", "--config", configPath], caddy)
  await startFleet(previous, "initial")
  const previousReadiness = await poll("previous production readiness", () => ready(previous))
  await poll("previous ingress", () => verifyEc2Origins(previousSha, readPublic))
  const controls = { plan, adminSocket, journalPath: join(state, "activation.json"), readPublic, previousReadiness }
  const openWork = "/api/centropy/works/" + fixed.diligence + "?view=desk"
  async function identities(origin = surface) {
    const [associate, approver, peer] = await Promise.all([
      json(openWork, { origin, token: actors.associate.token }),
      json(openWork, { origin, token: actors.approver.token }),
      json(openWork, { origin, token: actors.peer.token, expected: 404 }),
    ])
    assert.deepEqual(associate, fixed.observations.destination.assigned)
    assert.deepEqual(approver.work.approvals, fixed.observations.reviewer.works[0].approvals)
    assert.deepEqual(peer, fixed.observations.destination.foreign)
  }
  await identities()
  await json("/api/centropy/workforce/profiles", { token: actors.approver.token, expected: 201,
    body: { key: "rollback-checkpoint-worker", name: "Rollback checkpoint worker", maxConcurrentAssignments: 2,
      capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" }],
      autonomyLimits: { maxActions: 1, maxQueries: 1, maxWallClockMs: 600_000 } } })
  let openInBrowser = async () => {}
  if (process.env.FINNOR_REHEARSAL_CHROMIUM) {
    browser = await playwright.chromium.launch({ executablePath: process.env.FINNOR_REHEARSAL_CHROMIUM, args: ["--no-sandbox"] })
    const page = await browser.newPage()
    await page.goto(surface + "/centropy/login")
    await page.getByLabel("Email", { exact: true }).fill(actors.associate.email)
    await page.getByLabel("Password", { exact: true }).fill(actors.associate.password)
    const signed = page.waitForResponse(response => new URL(response.url()).pathname === "/auth/v1/token" && response.status() === 200)
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    await signed
    await page.waitForURL(surface + "/centropy", { waitUntil: "domcontentloaded" })
    openInBrowser = async () => {
      const workHref = fixed.observations.associate.works[0].href
      const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/api/centropy/works/" + fixed.diligence && response.status() === 200)
      await page.goto(surface + workHref)
      await loaded
    }
    await openInBrowser()
  }
  const reads = []
  runningReader = true
  readerLoop = (async () => {
    while (runningReader) {
      const now = performance.now()
      let ok = false
      try { ok = (await json(openWork, { token: actors.associate.token })).work.id === fixed.diligence } catch {}
      reads.push({ at: now, ms: performance.now() - now, ok })
      await delay(250)
    }
  })()
  const approval = fixed.observations.reviewer.works[0].approvals[0].actionId
  const initialStream = await stream(actors.approver.token)
  const initialCursor = (await q(`SELECT scope::text||':'||last_seq::text AS cursor
    FROM finnor_os.tenant_operational_delta_cursors WHERE tenant_id=$1`, [fixed.tenantId]))[0].cursor
  mark("previous-serving", { browser: Boolean(browser), approval, cursor: initialCursor })
  await Promise.all(previous.workers.map(stop))
  await startFleet(candidate, "forward")
  // The previous API's last real readiness heartbeat must expire. The old
  // realtime listener is required by the activation owner, so retain a gateway
  // from the exact previous source separately from its drained job worker.
  previous.gateway = child("previous-gateway-standby", join(previous.root, "finnor-os"),
    { ...previous.env, ...appEnv, DATABASE_URL: dsn("finnor_worker", workerPassword), PORT: String(previous.startPort) },
    ["--import", "tsx", "apps/worker/src/sse-server.ts"])
  await poll("previous gateway", () => json("/healthz", { origin: url(previous.startPort) }))
  await poll("candidate production readiness", () => ready(candidate), 110_000, 500)
  assert.equal((await activate(controls)).state, "active")
  await verifyEc2Origins(candidateSha, readPublic)
  await identities()
  await openInBrowser()
  mark("candidate-serving")
  const token = actors.approver.token
  const connected = await stream(token, initialCursor)
  initialStream.response.destroy()
  const deadlineAt = new Date(Date.now() + 600_000).toISOString()
  const startObjective = () => ({ objective: objectiveInstruction, idempotencyKey: "rollback-" + randomUUID(),
    successCondition: { version: 1, mode: "all", source: "explicit", statement: objectiveInstruction,
      criteria: [{ kind: "matched_wait", minimumCount: 1 }] },
    budgets: { deadlineAt, maxSteps: 2, maxActions: 0, maxQueries: 1, maxPlannerFailures: 1 } })
  const submitted = body => json("/api/centropy/objectives", { body, token, expected: 202 })
  const waitRows = objectiveId => q(`SELECT status,expected_event_type,deadline_at FROM finnor_os.work_event_waits
    WHERE objective_loop_id=$1`, [objectiveId])
  const firstBody = startObjective()
  const { objective: firstObjective } = await submitted(firstBody)
  const providerOutcome = await poll("candidate provider outcome", async () => {
    const observed = await json("/receipt", { origin: providerOrigin })
    const [{ state: objectiveState }] = await q("SELECT state FROM finnor_os.work_objective_loops WHERE id=$1", [firstObjective.objectiveLoopId])
    if (objectiveState === "failed" || objectiveState === "blocked") {
      const attempts = await q("SELECT status,failure FROM finnor_os.work_objective_planner_attempts WHERE objective_loop_id=$1", [firstObjective.objectiveLoopId])
      throw new Error("The candidate fixture did not reach its wait: " + JSON.stringify(attempts))
    }
    return observed.length === 1 && objectiveState === "waiting" && observed[0]
  })
  assert.equal(providerOutcome.workId, firstObjective.workId)
  assert.deepEqual(await waitRows(firstObjective.objectiveLoopId),
    [{ status: "waiting", expected_event_type: providerOutcome.eventType, deadline_at: new Date(deadlineAt) }])
  const candidateJob = await poll("candidate job acknowledgement", async () => (await q(`SELECT a.outcome,a.worker_id
    FROM finnor_os.job_delivery_attempts a JOIN finnor_os.jobs j ON j.id=a.job_id WHERE j.type='run_objective_iteration'
    AND j.payload->>'objectiveLoopId'=$1 AND a.outcome='completed'`, [firstObjective.objectiveLoopId]))[0])
  assert.match(candidateJob.worker_id, /\/candidate-INTERACTIVE$/)
  assert.equal(candidateJob.outcome, "completed")
  mark("candidate-provider-outcome-committed", { workId: firstObjective.workId, objectiveId: firstObjective.objectiveLoopId, providerOutcome })

  candidate.workers[1].kill("SIGSTOP")
  const objectiveBody = startObjective()
  const { objective } = await submitted(objectiveBody)
  const job = (await q(`SELECT id,status FROM finnor_os.jobs WHERE type='run_objective_iteration'
    AND payload->>'objectiveLoopId'=$1`, [objective.objectiveLoopId]))[0]
  assert.equal(job?.status, "queued")
  const candidateEvent = await poll("candidate Work cursor", () => connected.events.find(event => event.workId === objective.workId))
  const artifact = await json("/api/centropy/artifacts", { body: { kind: "xlsx", title: "Rollback rehearsal workbook" }, token, expected: 201 })
  const jobLock = await database(authEnv.DATABASE_URL)
  await jobLock.query("BEGIN")
  await jobLock.query("SELECT id FROM finnor_os.jobs WHERE id=$1 FOR UPDATE", [job.id])
  candidate.workers[1].kill("SIGCONT")
  await stop(previous.gateway)
  await startFleet(previous, "standby")
  const populatedCount = (await q("SELECT count(*)::int AS n FROM finnor_os.works"))[0].n
  const before = await q("SELECT name FROM finnor_os._migrations ORDER BY name COLLATE \"C\"")
  await step("populated-candidate-migration", join(candidate.root, "finnor-os"), dbEnv, ["--import", "tsx", "packages/db/migrate.ts"])
  assert.deepEqual(await q("SELECT name FROM finnor_os._migrations ORDER BY name COLLATE \"C\""), before)
  assert.equal((await q("SELECT count(*)::int AS n FROM finnor_os.works"))[0].n, populatedCount)
  await identities(url(previous.front))
  const objectivePath = "/api/centropy/works/" + objective.workId + "/objective"
  const preRollbackObjective = await json(objectivePath, { token, origin: url(previous.front) })
  assert.equal(preRollbackObjective.objective.id, objective.objectiveLoopId)
  assert.equal(preRollbackObjective.objective.deadlineAt, deadlineAt)
  mark("populated-migration-no-op-with-both-fleets", { workRows: populatedCount, migrations: before.length })
  const draftPath = "/api/centropy/documents/" + artifact.documentId + "/artifact/drafts"
  const documentLock = await database(authEnv.DATABASE_URL)
  await documentLock.query("BEGIN")
  await documentLock.query("LOCK TABLE finnor_os.document_version_heads IN SHARE MODE")
  const saving = json(draftPath, { body: { baseVersionId: artifact.version.id }, token, expected: 201 })
  saving.catch(() => {})
  await poll("in-flight artifact draft insert", async () => (await q(`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE wait_event_type='Lock' AND query LIKE '%INSERT INTO finnor_os.document_version_heads%'`))[0].n === 1)
  mark("candidate-writes-committed", { workId: objective.workId, objectiveId: objective.objectiveLoopId,
    jobId: job.id, deadlineAt, cursor: candidateEvent.id, documentId: artifact.documentId, versionId: artifact.version.id })
  await stop(candidate.workers[3])
  const fault = await json("/api/ready", { origin: url(candidate.api), expected: 503 })
  assert.equal(fault.checks.workerFleet.detail.computeClassCounts.HEAVY, 0)
  assert.ok(!connected.response.destroyed)
  const detected = performance.now()
  mark("readiness-failure-detected", { checks: Object.keys(fault.checks).filter(name => !fault.checks[name].ok) })
  await documentLock.query("COMMIT")
  const draft = await saving
  mark("in-flight-draft-saved", { draftKey: draft.draftKey })

  if (mode !== "rollback") {
    await assert.rejects(() => baseline.activatePreparedEc2Release(controls), /\/api\/ready|HTTP 503/)
    await verifyEc2Origins(candidateSha, readPublic)
    assert.equal((await jsonFile(controls.journalPath)).state, "active")
    const observedMs = +(performance.now() - detected).toFixed(1)
    mark("baseline-still-serving-failed-release", { observedMs })
    report.baseline = { result: "NO_SAFE_POST_ACTIVE_ROLLBACK", observedMs }
  }
  if (mode === "baseline") report.result = report.baseline.result
  else {
    // No application writer is replayed or substituted. SIGTERM drains the
    // candidate fleet through its existing claim fences and releases its beats.
    for (const worker of candidate.workers) worker.kill("SIGTERM")
    candidate.workers[1].kill("SIGCONT")
    await Promise.all(candidate.workers.map(stop))
    const cursor = connected.events.at(-1)?.id ?? candidateEvent.id
    mark("candidate-workers-drained", { lastCursor: cursor })
    await jobLock.query("COMMIT")
    await poll("previous production readiness after candidate failure", () => ready(previous), 110_000, 500)
    mark("previous-production-ready")
    assert.equal((await implementation.rollbackPreparedEc2Release(controls)).state, "reverted")
    const routed = performance.now()
    mark("previous-routed")
    await verifyEc2Origins(previousSha, readPublic)
    await identities()
    await openInBrowser()
    mark("previous-signed-work-verified", { browser: Boolean(browser) })
    const recovered = await json(objectivePath, { token })
    assert.equal(recovered.objective.id, objective.objectiveLoopId)
    assert.equal(recovered.objective.deadlineAt, deadlineAt)
    const exactReplay = await json("/api/centropy/objectives", { body: objectiveBody, token })
    assert.equal(exactReplay.objective.workId, objective.workId)
    assert.equal(exactReplay.objective.duplicate, true)
    assert.equal((await json("/api/centropy/objectives", { body: firstBody, token })).objective.workId, firstObjective.workId)
    assert.equal((await json("/api/centropy/documents/" + artifact.documentId + "/artifact", { token })).version.id, artifact.version.id)
    const storedDraft = await q("SELECT version_id FROM finnor_os.document_version_heads WHERE document_id=$1 AND head_key=$2", [artifact.documentId, draft.draftKey])
    assert.deepEqual(storedDraft, [{ version_id: draft.versionId }])
    assert.equal((await q("SELECT count(*)::int AS n FROM finnor_os.document_version_heads WHERE document_id=$1 AND kind='draft'", [artifact.documentId]))[0].n, 1)
    mark("accepted-writes-verified")
    const replayed = await stream(token, cursor)
    await poll("SSE resumed after candidate cursor", () => replayed.events.find(event => event.workId === objective.workId))
    assert.ok(replayed.events.every(event => event.id.split(":")[0] === cursor.split(":")[0] &&
      BigInt(event.id.split(":")[1]) > BigInt(cursor.split(":")[1])))
    assert.equal(new Set(replayed.events.map(event => event.id)).size, replayed.events.length)
    mark("stream-cursor-resumed", { observedEvents: replayed.events.length })

    const jobs = [[job.id, "INTERACTIVE"]]
    for (const [name, type, payload] of [
      ["REALTIME", "release_probe", { commitSha: previousSha }],
      ["BACKGROUND", "project_read_models", { tenantId: fixed.tenantId }],
      ["HEAVY", "purge_retention", { tenantId: fixed.tenantId }],
    ]) {
      const inserted = await q("INSERT INTO finnor_os.jobs(tenant_id,type,payload,idempotency_key) VALUES($1,$2,$3,$4) RETURNING id",
        [payload.tenantId ?? null, type, JSON.stringify(payload), "rollback-" + randomUUID()])
      jobs.push([inserted[0].id, name])
    }
    const executed = await poll("four original worker handlers", async () => {
      const dispositions = await q(`SELECT j.id,j.status,j.workload_class,a.worker_id,a.outcome
        FROM finnor_os.jobs j JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id WHERE j.id=ANY($1::uuid[])`,
      [jobs.map(([id]) => id)])
      return dispositions.length === jobs.length && dispositions.every(row => row.status === "completed") && dispositions
    })
    for (const [id, name] of jobs) {
      const observed = executed.find(row => row.id === id)
      assert.equal(observed.workload_class, name)
      assert.match(observed.worker_id, new RegExp("/previous-" + name + "$"))
    }
    mark("worker-jobs-verified", { jobs: executed })
    const fixtureReceipt = await json("/receipt", { origin: providerOrigin })
    assert.equal(fixtureReceipt.length, 2)
    assert.deepEqual(fixtureReceipt[0], providerOutcome)
    assert.deepEqual(fixtureReceipt.map(receipt => receipt.workId), [firstObjective.workId, objective.workId])
    for (const [index, id] of [firstObjective.objectiveLoopId, objective.objectiveLoopId].entries()) {
      assert.equal(fixtureReceipt[index].deadlineAt, deadlineAt)
      assert.match(fixtureReceipt[index].outputSha256, /^[0-9a-f]{64}$/)
      assert.deepEqual(await waitRows(id), [{ status: "waiting", expected_event_type: fixtureReceipt[index].eventType, deadline_at: new Date(deadlineAt) }])
    }
    const guard = await json(objectivePath, { token })
    assert.equal(guard.objective.state, "waiting")
    report.recoveryMs = +(performance.now() - detected).toFixed(1)
    report.routeRecoveryMs = +(routed - detected).toFixed(1)
    report.provider = fixtureReceipt
    mark("full-workload-passed", { recoveryMs: report.recoveryMs, workerClasses: classes, providerCalls: fixtureReceipt.length })
    for (let i = 0; i < 3; i++) {
      await delay(1000)
      await verifyEc2Origins(previousSha, readPublic)
      await identities()
    }
    const load = reads.filter(item => item.at >= routed)
    assert.ok(load.length >= 8 && load.every(item => item.ok), JSON.stringify(load))
    const times = load.map(item => item.ms).sort((a, b) => a - b)
    report.underLoad = { requests: load.length, p95Ms: +times[Math.ceil(times.length * .95) - 1].toFixed(1) }
    assert.ok(report.underLoad.p95Ms < 2500)
    report.result = "PASS_DISPOSABLE"
    report.sustainedMs = +(performance.now() - detected).toFixed(1)
    mark("sustained-under-load", report.underLoad)
  }
} catch (error) {
  mark("verification-error", { message: error.message })
  throw error
} finally {
  await writeFile(join(state, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
  runningReader = false
  await readerLoop
  for (const stream of openStreams) stream.destroy()
  await browser?.close()
  for (const proc of children) if (proc !== auth) proc.kill("SIGCONT")
  await Promise.all([...children].filter(proc => proc !== auth).map(stop))
  await Promise.all(dbClients.map(client => client.end().catch(() => {})))
  if (auth) await stop(auth)
  await Promise.all(services.map(server => new Promise(done => { server.closeAllConnections?.(); server.close(done) })))
}
