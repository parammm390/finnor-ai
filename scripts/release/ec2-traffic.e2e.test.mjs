import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createServer, request } from "node:http"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { test } from "node:test"
import { promisify } from "node:util"
import { activateEc2Traffic } from "./activate-ec2-traffic.mjs"
import { activatePreparedEc2Release, assertFallbackReadiness } from "./activate-prepared-ec2-release.mjs"
import { verifyEc2Origins } from "./verify-ec2-origins.mjs"

const caddy = process.env.FINNOR_CADDY_BINARY
const oldSha = "1".repeat(40)
const nextSha = "2".repeat(40)
const head = "postz_zzzzzz_work_input_order.sql"
const hosts = { frontend: "finnor.test", realtime: "realtime.finnor.test", unrelated: "unrelated.finnor.test" }
const provenance = (service, commitSha) => ({
  service, environment: "production", traceable: true, commitSha,
  source: commitSha === oldSha ? "aws-bootstrap-uncertified" : "github-actions",
  buildId: "finnor-" + commitSha.slice(0, 12), version: "0.1.0+" + commitSha.slice(0, 12),
})

function admin(socketPath, method = "GET", path = "/config/apps/http/servers", headers = {}, body) {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath, method, path, headers }, response => {
      const chunks = []
      response.on("data", data => chunks.push(data))
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
      response.on("error", reject)
    })
    call.on("error", reject)
    call.setTimeout(3000, () => call.destroy(new Error("Caddy fixture request timed out")))
    call.end(body)
  })
}

async function listen(t, handler, path) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    if (path) server.listen(path, resolve)
    else server.listen(0, "127.0.0.1", resolve)
  })
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return server
}

async function backend(t, commitSha, role, gatewaySha = commitSha, disabled = false) {
  const server = await listen(t, (req, res) => {
    if (role === "realtime") {
      if (req.url === "/healthz") {
        res.setHeader("Content-Type", "application/json")
        if (disabled) {
          res.statusCode = 503
          res.end(JSON.stringify({ ok: false, realtime: false, state: "disabled", code: "no_upstream",
            release: provenance("finnor-realtime-origin", gatewaySha) }))
          return
        }
        res.end(JSON.stringify({ ok: true, realtime: true, release: provenance("finnor-worker", gatewaySha) }))
        return
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" })
      res.write("event: release\ndata: " + commitSha + "\n\n")
      setTimeout(() => res.end("event: complete\ndata: " + commitSha + "\n\n"), 15)
      return
    }
    const service = req.url === "/api/centropy/health" ? "finnor-api" : role === "frontend" ? "finnor-frontend" : "unrelated"
    const release = provenance(service, commitSha)
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(service === "finnor-api"
      ? { ok: true, service, environment: "production", release: commitSha, provenance: release }
      : release))
  })
  return "127.0.0.1:" + server.address().port
}

function readiness(commitSha, migrationHead) {
  return {
    ok: true,
    provenance: provenance("finnor-api", commitSha),
    checks: {
      migrations: { ok: true, detail: migrationHead },
      productAuthority: { ok: true, detail: {
        state: "water_retired", activeProductVertical: "private_equity", finalPeGateRequired: true,
      } },
      runtimeEpoch: { ok: true },
      runtimeRelease: { ok: true, detail: { expectedReleaseSha: commitSha } },
      workerFleet: { ok: true, detail: { computeClassCounts: { REALTIME: 1, INTERACTIVE: 1, BACKGROUND: 1, HEAVY: 1 } } },
      secrets: { ok: true, detail: "mounted-files" },
      modelRoutes: { ok: true, detail: { configured: true } },
    },
  }
}

async function fixture(t, { candidateGatewaySha = nextSha, candidateReady = readiness(nextSha, head), previousReady,
  disabled = false, bootstrapStatic = false, previousSha = oldSha, migrationHead = head, previousDisabled = disabled } = {}) {
  // Keep Unix socket names below the OS pathname limit.
  const directory = await mkdtemp(join(tmpdir(), "fcaddy-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const socketPath = join(directory, "admin.sock")
  const sentinel = await listen(t, (_, res) => res.end())
  const publicPort = sentinel.address().port
  await new Promise(resolve => sentinel.close(resolve))
  const previous = { commitSha: previousSha, migrationHead, frontend: await backend(t, previousSha, "frontend"), realtime: await backend(t, previousSha, "realtime", previousSha, previousDisabled) }
  const candidate = { commitSha: nextSha, migrationHead, frontend: await backend(t, nextSha, "frontend"), realtime: await backend(t, nextSha, "realtime", candidateGatewaySha, disabled) }
  const readyApi = async readiness => listen(t, async (req, res) => {
    if (req.url !== "/api/ready") {
      res.writeHead(404).end()
      return
    }
    const body = typeof readiness === "function" ? await readiness() : readiness
    res.statusCode = body.ok === true ? 200 : 503
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify(body))
  })
  const candidateApi = await readyApi(candidateReady)
  candidate.api = "127.0.0.1:" + candidateApi.address().port
  if (previousReady) previous.api = "127.0.0.1:" + (await readyApi(previousReady)).address().port
  const unrelated = await backend(t, "untouched", "unrelated")
  const ids = { frontend: "finnor-production-frontend", realtime: "finnor-production-realtime" }
  const route = (host, id, dial) => ({
    match: [{ host: [host] }],
    handle: [{ "@id": id, handler: "reverse_proxy", upstreams: [{ dial }] }],
  })
  const config = {
    admin: { listen: "unix/" + socketPath },
    apps: { http: { servers: { fixture: {
      listen: ["127.0.0.1:" + publicPort],
      automatic_https: { disable: true },
      routes: [
        route(hosts.frontend, ids.frontend, previous.frontend),
        bootstrapStatic
          ? { match: [{ host: [hosts.realtime] }], handle: [{ handler: "static_response", status_code: 503, body: "Realtime is not available on this origin." }] }
          : route(hosts.realtime, ids.realtime, previous.realtime),
        route(hosts.unrelated, "unrelated", unrelated),
        { match: [{ host: ["redirect.finnor.test"] }], handle: [{ handler: "static_response", status_code: 308,
          headers: { Location: ["https://finnor.test{http.request.uri}"] } }] },
      ],
    } } } },
  }
  const configPath = join(directory, "Caddy.json")
  await writeFile(configPath, JSON.stringify(config))
  let process
  let logs = ""
  async function runCaddy(args) {
    process = spawn(caddy, ["run", ...args], {
      env: { ...globalThis.process.env, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory, HOME: directory },
      stdio: ["ignore", "ignore", "pipe"],
    })
    process.stderr.on("data", data => { logs = (logs + data).slice(-12_000) })
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      const ready = await admin(socketPath).catch(() => null)
      if (ready?.status === 200) return
      if (process.exitCode !== null) break
      await wait(40)
    }
    throw new Error("Caddy fixture failed to start\n" + logs)
  }
  async function stop() {
    if (!process || process.exitCode !== null || process.signalCode !== null) return
    await new Promise(resolve => {
      process.once("exit", resolve)
      process.kill("SIGTERM")
    })
  }
  t.after(stop)
  await runCaddy(["--config", configPath])

  const plan = { schema: "finnor.ec2-traffic.v1", hosts: { frontend: hosts.frontend, realtime: hosts.realtime }, ids, previous, candidate, migrationHead }
  const journalPath = join(directory, "activation.json")
  const socket = socketPath
  async function readPublic(host, path, expectedStatus = 200) {
    const response = await new Promise((resolve, reject) => {
      const call = request({
        host: "127.0.0.1", port: publicPort, path,
        agent: false,
        headers: { Host: host, "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(3000),
      }, response => {
        const chunks = []
        response.on("data", chunk => chunks.push(chunk))
        response.on("end", () => resolve(new Response(Buffer.concat(chunks), {
          status: response.statusCode, headers: response.headers,
        })))
        response.on("error", reject)
      })
      call.on("error", reject)
      call.end()
    })
    assert.equal(response.status, expectedStatus)
    return response
  }
  async function verifyPublic(revision) {
    await verifyEc2Origins(revision, (origin, path) => readPublic(hosts[origin], path).then(result => result.json()))
    const events = await readPublic(hosts.realtime, "/stream").then(result => result.text())
    assert.equal(events, "event: release\ndata: " + revision + "\n\nevent: complete\ndata: " + revision + "\n\n")
  }
  async function verifyPrepared(slot) {
    const front = await fetch("http://" + slot.frontend + "/api/release", { signal: AbortSignal.timeout(3000) })
    assert.equal((await front.json()).commitSha, slot.commitSha)
    const events = await fetch("http://" + slot.realtime + "/stream", { signal: AbortSignal.timeout(3000) })
    assert.match(await events.text(), new RegExp(slot.commitSha))
  }
  const inputs = { adminSocket: socket, journalPath, plan, verifyPrepared, verifyPublic: slot => verifyPublic(slot.commitSha) }
  return { inputs, directory, socket, plan, verifyPrepared, verifyPublic, readPublic, journalPath, candidateApi,
    restart: async () => { await stop(); await runCaddy(["--resume"]) } }
}

function degradedReady(sha, bootstrap = false) {
  const body = readiness(sha, head)
  body.ok = false
  body.checks.database = { ok: true }
  body.checks.runtimeHeartbeat = { ok: true }
  if (bootstrap) {
    body.checks.workerFleet = { ok: false, detail: { computeClassCounts: { REALTIME: 0, INTERACTIVE: 0, BACKGROUND: 0, HEAVY: 0 } } }
    body.checks.modelRoutes = { ok: false, detail: { configured: false } }
  } else {
    body.state = "degraded-ai-disabled"
    body.checks.workerFleet = { ok: false, state: "disabled" }
    body.checks.modelRoutes = { ok: false, state: "disabled" }
  }
  return body
}

test("preparation adopts the live Caddy 503 placeholder without changing the HTTPS redirect", { skip: !caddy }, async t => {
  const { directory, plan, socket, readPublic } = await fixture(t, { bootstrapStatic: true, disabled: true })
  const before = await readPublic("redirect.finnor.test", "/preserve", 308)
  assert.equal(await (await readPublic(hosts.realtime, "/healthz", 503)).text(), "Realtime is not available on this origin.")
  await writeFile(join(directory, oldSha + ".json"), JSON.stringify({ slot: plan.previous }))
  const prepareScript = new URL("../../infra/aws/finnor-virginia-origin/prepare-activation.py", import.meta.url).pathname
  await promisify(execFile)("python3", ["-c", `
import json, runpy, sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]).parent))
prepare = runpy.run_path(sys.argv[1])
control = prepare["control"]
control.SOCKET = Path(sys.argv[2])
control.HOSTS = json.loads(sys.argv[3])
record, edit = prepare["previous_slot"](Path(sys.argv[4]), sys.argv[5], sys.argv[6])
assert record["slot"]["commitSha"] == sys.argv[5]
config, etag = edit
prepare["caddy"]("PATCH", json.dumps(config), {"If-Match": etag, "Content-Type": "application/json"})
`, prepareScript, socket, JSON.stringify(plan.hosts), directory, oldSha, head], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, timeout: 12000,
  })
  const realtime = await (await readPublic(hosts.realtime, "/healthz", 503)).json()
  assert.equal(realtime.release.commitSha, oldSha)
  const after = await readPublic("redirect.finnor.test", "/preserve", 308)
  assert.equal(after.headers.get("location"), before.headers.get("location"))
})

for (const outcome of ["active", "reverted", "previous-rejected"]) {
  test(`real Caddy keeps both origins consistent for a declared disabled release: ${outcome}`, { skip: !caddy }, async t => {
    const previousReady = degradedReady(oldSha, true)
    const candidateReady = degradedReady(nextSha)
    if (outcome === "previous-rejected") previousReady.checks.runtimeHeartbeat.ok = false
    const { plan, journalPath, socket, readPublic } = await fixture(t, { disabled: true, candidateReady, previousReady })
    const read = async (origin, path, status) => (await readPublic(hosts[origin], path, status)).json()
    const activate = () => activatePreparedEc2Release({
      plan, journalPath, adminSocket: socket, previousReadiness: previousReady, previousReadinessStatus: 503,
      ec2AiCapacity: "disabled", ec2BootstrapRollbackSha: oldSha,
      readPublic: async (...args) => {
        const body = await read(...args)
        if (outcome === "reverted" && body?.release?.commitSha === nextSha) return { ...body, code: "not_the_certified_listener" }
        return body
      },
    })
    if (outcome === "active") assert.equal((await activate()).state, "active")
    else await assert.rejects(activate, outcome === "reverted" ? /reverted/ : /runtimeHeartbeat/)
    const served = outcome === "active" ? nextSha : oldSha
    await verifyEc2Origins(served, read, { certified: outcome === "active", ec2AiCapacity: "disabled" })
  })
}

for (const outcome of ["active", "reverted", "writable-ledger"]) {
  test(`real Caddy uses distinct full and disabled readiness policies during the Mantle transition: ${outcome}`, { skip: !caddy }, async t => {
    const previousSha = "f572d3e185d95c6ff15603e307ba4ce090cea16d"
    const migrationHead = "postz_zzzzzzz_migration_ledger_runtime_acl.sql"
    const previousReady = degradedReady(previousSha)
    previousReady.state = "not-ready"
    previousReady.checks.migrations = { ok: false, detail: migrationHead }
    const candidateReady = readiness(nextSha, migrationHead)
    candidateReady.checks.migrationLedgerAcl = {
      ok: outcome !== "writable-ledger", detail: { head: migrationHead, restricted: outcome !== "writable-ledger" },
    }
    const { plan, journalPath, socket, readPublic } = await fixture(t, {
      previousSha, migrationHead, previousDisabled: true, previousReady, candidateReady,
    })
    const read = async (origin, path, status) => (await readPublic(hosts[origin], path, status)).json()
    let restores = 0
    const activate = () => activatePreparedEc2Release({
      plan, journalPath, adminSocket: socket, previousReadiness: previousReady, previousReadinessStatus: 503,
      ec2AiDisabledRollbackSha: previousSha, restoreWorkers: async () => { restores += 1 },
      readLedgerProof: () => candidateReady.checks.migrationLedgerAcl.detail,
      readPublic: async (...args) => {
        const body = await read(...args)
        if (outcome === "reverted" && body?.release?.commitSha === nextSha) return { ...body, realtime: false }
        return body
      },
    })
    if (outcome === "active") assert.equal((await activate()).state, "active")
    else await assert.rejects(activate, outcome === "reverted" ? /reverted/ : /runtime ACL/)
    assert.equal(restores, outcome === "reverted" ? 1 : 0)
    await verifyEc2Origins(outcome === "active" ? nextSha : previousSha, read,
      { certified: true, ec2AiCapacity: outcome === "active" ? undefined : "disabled" })
  })
}

test("real Caddy promotes the site, API and SSE together, preserves unrelated routes and resumes the same config", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  await fixtureState.verifyPublic(oldSha)
  const receipt = await activateEc2Traffic(fixtureState.inputs)
  assert.equal(receipt.state, "active")
  assert.equal(receipt.commitSha, nextSha)
  await fixtureState.verifyPublic(nextSha)
  assert.equal((await (await fixtureState.readPublic(hosts.unrelated, "/")).json()).commitSha, "untouched")
  await fixtureState.restart()
  await fixtureState.verifyPublic(nextSha)
  assert.deepEqual(await activateEc2Traffic(fixtureState.inputs), receipt)
})

test("after a rejected journaled switch, recovery verifies the pinned rollback without the cleaned-up API", { skip: !caddy }, async t => {
  const previousSha = "f572d3e185d95c6ff15603e307ba4ce090cea16d"
  const migrationHead = "postz_zzzzzzz_migration_ledger_runtime_acl.sql"
  const previousReadiness = degradedReady(previousSha)
  previousReadiness.state = "not-ready"
  previousReadiness.checks.migrations = { ok: false, detail: migrationHead }
  const f = await fixture(t, { previousSha, migrationHead, previousDisabled: true, previousReady: previousReadiness,
    candidateReady: readiness(nextSha, migrationHead) })
  const relayPath = join(f.directory, "reject.sock")
  await listen(t, async (req, res) => {
    if (req.method === "PATCH") return res.writeHead(500).end()
    const result = await admin(f.socket)
    res.writeHead(result.status, result.headers).end(result.body)
  }, relayPath)
  const readPublic = (origin, path, status) => f.readPublic(hosts[origin], path, status).then(result => result.json())
  const inputs = { plan: f.plan, journalPath: f.journalPath, previousReadiness, previousReadinessStatus: 503,
    ec2AiDisabledRollbackSha: previousSha, readPublic,
    readLedgerProof: () => ({ head: migrationHead, restricted: true }) }
  await assert.rejects(() => activatePreparedEc2Release({ ...inputs, adminSocket: relayPath }), /rejected.*HTTP 500/)
  assert.equal(JSON.parse(await readFile(f.journalPath, "utf8")).state, "prepared")
  await new Promise(resolve => f.candidateApi.close(resolve))
  await assert.rejects(() => fetch("http://" + f.plan.candidate.api + "/api/ready"))
  const recovery = await activatePreparedEc2Release({ ...inputs, adminSocket: f.socket, recoveryMigrationHead: migrationHead })
  assert.equal(recovery.state, "reverted")
  await verifyEc2Origins(previousSha, readPublic, { certified: true, ec2AiCapacity: "disabled" })
})

test("a new protected release recovers an interrupted switch by restoring the verified previous origins", { skip: !caddy }, async t => {
  const previousReadiness = degradedReady(oldSha, true)
  const { plan, journalPath, socket, readPublic } = await fixture(t, {
    disabled: true, candidateReady: degradedReady(nextSha), previousReady: previousReadiness,
  })
  const read = (origin, path, status) => readPublic(hosts[origin], path, status).then(result => result.json())
  const inputs = { plan, journalPath, adminSocket: socket, previousReadiness, previousReadinessStatus: 503,
    ec2AiCapacity: "disabled", ec2BootstrapRollbackSha: oldSha, readPublic: read }
  const active = await activatePreparedEc2Release(inputs)
  await writeFile(journalPath, JSON.stringify({ ...active, state: "prepared", commitSha: oldSha }))
  await assert.rejects(() => activatePreparedEc2Release({ ...inputs, recoveryMigrationHead: "different.sql" }), /migration/)
  await verifyEc2Origins(nextSha, read, { certified: true, ec2AiCapacity: "disabled" })
  const reverted = await activatePreparedEc2Release({ ...inputs, recoveryMigrationHead: head })
  assert.equal(reverted.state, "reverted")
  await verifyEc2Origins(oldSha, read, { certified: false, ec2AiCapacity: "disabled" })
})

test("failed public verification restores both previous origins and records the reverted outcome", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  let rollback
  await assert.rejects(() => activateEc2Traffic({
    ...fixtureState.inputs,
    verifyPublic: async slot => {
      await fixtureState.verifyPublic(slot.commitSha)
      if (slot.commitSha === nextSha) throw new Error("fixture failed public product readback")
    },
  }), error => {
    assert.match(error.message, /reverted/)
    rollback = error.rollback
    return true
  })
  await fixtureState.verifyPublic(oldSha)
  const receipt = JSON.parse(await readFile(fixtureState.journalPath))
  assert.equal(receipt.state, "reverted")
  assert.deepEqual(rollback, receipt)
  assert.equal(rollback.commitSha, oldSha)
  assert.equal(rollback.migrationHead, head)
  await assert.rejects(() => activateEc2Traffic(fixtureState.inputs), /reverted/)
  await fixtureState.verifyPublic(oldSha)
})

test("resuming a rolling-back transaction reports the verified previous release and still fails", { skip: !caddy }, async t => {
  const f = await fixture(t)
  const active = await activateEc2Traffic(f.inputs)
  await writeFile(f.journalPath, JSON.stringify({ ...active, state: "rolling-back" }))
  await assert.rejects(() => activateEc2Traffic(f.inputs), error => {
    assert.match(error.message, /Interrupted traffic transaction reverted/)
    assert.equal(error.rollback.state, "reverted")
    assert.equal(error.rollback.commitSha, oldSha)
    assert.equal(error.rollback.migrationHead, head)
    return true
  })
  await f.verifyPublic(oldSha)
})

test("a stale realtime release read through real Caddy reverts the two production routes", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t, { candidateGatewaySha: oldSha })
  await assert.rejects(() => activateEc2Traffic(fixtureState.inputs), error => {
    assert.match(error.message, /reverted/)
    assert.match(error.cause.message, /realtime/)
    return true
  })
  await fixtureState.verifyPublic(oldSha)
})

test("the host caller reads runtime readiness before real Caddy accepts the staged release", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  const { plan, journalPath, socket, readPublic } = fixtureState
  const receipt = await activatePreparedEc2Release({
    plan, journalPath, adminSocket: socket,
    previousReadiness: readiness(oldSha, head),
    readPublic: (origin, path) => readPublic(hosts[origin], path).then(result => result.json()),
  })
  assert.equal(receipt.state, "active")
  assert.equal(receipt.commitSha, nextSha)
  await fixtureState.verifyPublic(nextSha)
})

test("a worker exiting before candidate inspection restores the previous fleet without switching real Caddy", { skip: !caddy }, async t => {
  const { plan, journalPath, socket, verifyPublic, readPublic } = await fixture(t)
  let restored = false
  await assert.rejects(() => activatePreparedEc2Release({
    plan, journalPath, adminSocket: socket, previousReadiness: readiness(oldSha, head),
    verifyCandidateContainers: () => { throw new Error("candidate worker exited") },
    restoreWorkers: async () => { restored = true },
    readPublic: (origin, path) => readPublic(hosts[origin], path).then(result => result.json()),
  }), /candidate worker exited/)
  assert.equal(restored, true)
  await verifyPublic(oldSha)
})

test("real Caddy stays on the previous origins while the matching candidate waits for old heartbeats to expire", { skip: !caddy }, async t => {
  const mixed = readiness(nextSha, head)
  mixed.ok = false
  mixed.checks.runtimeRelease = {
    ok: false,
    detail: { expectedReleaseSha: nextSha, releaseShas: [oldSha, nextSha], mixedRuntimes: 4, mixedMigrationRuntimes: 0, incompatibleProtocolRuntimes: 0 },
  }
  let probes = 0
  const fixtureState = await fixture(t, { candidateReady: async () => {
    probes++
    if (probes === 1) return mixed
    if (probes === 2) await fixtureState.verifyPublic(oldSha)
    return readiness(nextSha, head)
  } })
  const { plan, journalPath, socket, readPublic } = fixtureState
  const receipt = await activatePreparedEc2Release({
    plan, journalPath, adminSocket: socket,
    previousReadiness: readiness(oldSha, head),
    readPublic: (origin, path) => readPublic(hosts[origin], path).then(result => result.json()),
  })
  assert.equal(receipt.state, "active")
  assert.ok(probes >= 3)
  await fixtureState.verifyPublic(nextSha)
})

test("the host caller keeps the real Caddy routes when a candidate worker class is absent", { skip: !caddy }, async t => {
  const candidateReady = readiness(nextSha, head)
  candidateReady.checks.workerFleet.detail.computeClassCounts.HEAVY = 0
  const fixtureState = await fixture(t, { candidateReady })
  const { plan, journalPath, socket, readPublic } = fixtureState
  await assert.rejects(() => activatePreparedEc2Release({
    plan, journalPath, adminSocket: socket,
    previousReadiness: readiness(oldSha, head),
    readPublic: (origin, path) => readPublic(hosts[origin], path).then(result => result.json()),
  }), /workerFleet/)
  await fixtureState.verifyPublic(oldSha)
})

test("an unrelated concurrent Caddy edit rejects the stale conditional write", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  await assert.rejects(() => activateEc2Traffic({
    ...fixtureState.inputs,
    verifyPrepared: async slot => {
      await fixtureState.verifyPrepared(slot)
      if (slot.commitSha !== nextSha) return
      const current = await admin(fixtureState.socket)
      const servers = JSON.parse(current.body)
      servers.fixture.routes[2].handle[0].upstreams[0].dial = slot.frontend
      const changed = await admin(fixtureState.socket, "PATCH", "/config/apps/http/servers",
        { "If-Match": current.headers.etag, "Content-Type": "application/json" }, JSON.stringify(servers))
      assert.equal(changed.status, 200)
    },
  }), /changed concurrently/)
  await fixtureState.verifyPublic(oldSha)
  assert.equal((await (await fixtureState.readPublic(hosts.unrelated, "/")).json()).commitSha, nextSha)
})

test("a lost PATCH response reconciles against real live Caddy state", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  const relayPath = join(fixtureState.directory, "relay.sock")
  let lost = false
  await listen(t, async (req, res) => {
    const input = []
    for await (const chunk of req) input.push(chunk)
    const forwarded = await admin(fixtureState.socket, req.method, req.url, req.headers, Buffer.concat(input))
    if (!lost && req.method === "PATCH" && forwarded.status === 200) {
      lost = true
      req.socket.destroy()
      return
    }
    res.writeHead(forwarded.status, forwarded.headers)
    res.end(forwarded.body)
  }, relayPath)
  const receipt = await activateEc2Traffic({ ...fixtureState.inputs, adminSocket: relayPath })
  assert.equal(lost, true)
  assert.equal(receipt.state, "active")
  await fixtureState.verifyPublic(nextSha)
})

test("a schema head mismatch refuses traffic activation before touching Caddy", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  const before = await admin(fixtureState.socket)
  await assert.rejects(() => activateEc2Traffic({
    ...fixtureState.inputs, plan: { ...fixtureState.plan,
      previous: { ...fixtureState.plan.previous, migrationHead: "postx_y9_ic_terminal_basis_fence.sql" } },
  }), /rollback.*migration head/)
  const after = await admin(fixtureState.socket)
  assert.equal(after.headers.etag, before.headers.etag)
  await fixtureState.verifyPublic(oldSha)
})

const displacedSha = "08678b0a06c48fe648da22c3266d69b890ff6be9"
const fallbackSha = "4de9a533f4e5862dd869fcbd980b234996915df5"
const recoveryHead = "postz_zzzzzzzzzzzzzzzzzz_0230_ic_artifact_packets.sql"

function fallbackEvidence() {
  const body = readiness(fallbackSha, recoveryHead)
  const proof = { restricted: true, head: recoveryHead }
  Object.assign(body.checks, {
    database: { ok: true }, runtimeHeartbeat: { ok: true },
    migrationLedgerAcl: { ok: true, detail: { ...proof } },
  })
  body.checks.runtimeRelease.detail.releaseShas = [fallbackSha]
  body.checks.modelRoutes.detail = { configured: true, providerProfile: "bedrock-mantle", mantleModels: [{ ok: true }] }
  return { proof, capture: { body, status: 200, slot: { commitSha: fallbackSha, migrationHead: recoveryHead } } }
}

test("an independent fallback needs positive HTTP, origin, model, worker and ledger evidence", () => {
  const verify = ({ capture, proof }) => assertFallbackReadiness(capture, proof, recoveryHead)
  verify(fallbackEvidence())
  for (const mutate of [
    x => { x.capture.status = 503 },
    x => { x.capture.body.ok = false },
    x => { x.capture.slot.commitSha = displacedSha },
    x => { x.capture.body.provenance.source = "unverified" },
    x => { x.capture.body.checks.database.ok = false },
    x => { x.capture.body.checks.migrations.ok = false },
    x => { x.capture.body.checks.runtimeRelease.detail.releaseShas.push(displacedSha) },
    x => { x.capture.body.checks.workerFleet.detail.computeClassCounts.HEAVY = 0 },
    x => { x.capture.body.checks.modelRoutes.detail.mantleModels[0].ok = false },
    x => { x.capture.body.checks.migrationLedgerAcl.detail.restricted = false },
    x => { x.proof.restricted = false },
    x => { x.proof.head = head },
  ]) {
    const input = fallbackEvidence()
    mutate(input)
    assert.throws(() => verify(input), /fallback|failed readiness/, String(mutate))
  }
})

for (const outcome of ["active", "reverted", "bad fallback", "candidate 503", "unknown source"]) {
  test("real Caddy only rolls back to a certified same-schema standby: " + outcome, { skip: !caddy }, async t => {
    const { proof, capture } = fallbackEvidence()
    const candidateReady = readiness(nextSha, recoveryHead)
    if (outcome === "candidate 503") candidateReady.ok = false
    const f = await fixture(t, { previousSha: displacedSha, candidateReady, migrationHead: recoveryHead })
    const api = await listen(t, (_req, res) => res.end(JSON.stringify(capture.body)))
    f.plan.displaced = { ...f.plan.previous, migrationHead: "postz_zzzzzzzzzzzzzzz_0227_combined_work_wakes.sql" }
    f.plan.previous = { ...capture.slot, api: "127.0.0.1:" + api.address().port,
      frontend: await backend(t, fallbackSha, "frontend"), realtime: await backend(t, fallbackSha, "realtime") }
    if (outcome === "unknown source") f.plan.displaced.commitSha = oldSha
    if (outcome === "bad fallback") capture.body.checks.migrationLedgerAcl.ok = false
    let restores = 0
    const run = () => activatePreparedEc2Release({
      plan: f.plan, journalPath: f.journalPath, adminSocket: f.socket,
      previousReadiness: capture.body, previousReadinessStatus: capture.status,
      readLedgerProof: () => proof, restoreWorkers: async () => { restores++ },
      readPublic: async (origin, path, status) => {
        const body = await (await f.readPublic(hosts[origin], path, status)).json()
        if (outcome === "reverted" && body.release?.commitSha === nextSha) return { ...body, realtime: false }
        return body
      },
    })
    if (outcome === "active") assert.equal((await run()).state, "active")
    else await assert.rejects(run, {
      reverted: /reverted/, "bad fallback": /fallback/, "candidate 503": /failed readiness/,
      "unknown source": /Unrecognized schema recovery plan/,
    }[outcome])
    assert.equal(restores, ["active", "unknown source"].includes(outcome) ? 0 : 1)
    await f.verifyPublic(outcome === "active" ? nextSha : outcome === "reverted" ? fallbackSha : displacedSha)
    assert.equal((await (await f.readPublic(hosts.unrelated, "/")).json()).commitSha, "untouched")
  })
}

test("host prepares a certified fallback before the candidate and restores the source on preflight failure", async () => {
  const script = new URL("../../infra/aws/finnor-virginia-origin/prepare-activation.py", import.meta.url).pathname
  await promisify(execFile)("python3", ["-B", "-c", `
import json, runpy, sys, tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(sys.argv[1]).parent))
prepare = runpy.run_path(sys.argv[1])["prepare_release"]
g = prepare.__globals__
control = g["control"]
head, old, fallback = g["RECOVERY_HEAD"], g["DISPLACED_SHA"], g["FALLBACK"]
assert (head, old, fallback[0]) == ("${recoveryHead}", "${displacedSha}", "${fallbackSha}")
contract_path = Path("infra/deployment/production.contract.json")
contract = json.loads((g["ROOT"]/contract_path).read_text())
profile = contract["release"]["deliveryProfiles"]["ec2"]
caps = contract["topology"]["capabilityUpgrades"]
profile.update(enabledTools=["parallel_search", "steel"], steelProjectId="11111111-1111-4111-8111-111111111111",
               toolParameterVersions={"PARALLEL_API_KEY": 1, "STEEL_API_KEY": 1})
installed = g["tool_environments"](contract, False)
assert installed["HEAVY"][0]["STEEL_PROJECT_ID"] == profile["steelProjectId"]
assert installed["HEAVY"][1]["STEEL_API_KEY"] == "ssm:/finnor/prod/tools/steel-api-key:1"
assert "STEEL_PROJECT_ID" not in installed["API"][0]
assert "STEEL_API_KEY" not in installed["INTERACTIVE"][1]
assert installed["BACKGROUND"][1]["PARALLEL_API_KEY"] == "ssm:/finnor/prod/tools/parallel-api-key:1"
profile["enabledTools"] = []
off = g["tool_environments"](contract, False)
stale = {"FINNOR_SECRET_IDS":json.dumps({"WORKOS_API_KEY":"keep","NANGO_API_KEY":"stale"})}
clean = g["with_tools"](stale, off["API"])
assert json.loads(clean["FINNOR_SECRET_IDS"]) == {"WORKOS_API_KEY":"keep"}
assert json.loads(clean["FINNOR_CONFIGURED_TOOLS"]) == []
for selection in (["modal","modal"],["exa","parallel_search"],["unknown"],["shinka"],["parallel_monitors"]):
    profile["enabledTools"] = selection
    try: g["tool_environments"](contract, False)
    except RuntimeError: pass
    else: raise AssertionError(selection)
profile["enabledTools"] = ["parallel_search"]
single = g["tool_environments"](contract, False)
assert set(single["INTERACTIVE"][1]) == set(single["BACKGROUND"][1]) == {"PARALLEL_API_KEY"}
assert all(not single[role][1] for role in ("API", "HEAVY", "REALTIME"))
assert "FINNOR_PARALLEL_ENABLED" not in single["INTERACTIVE"][0]
profile["enabledTools"] = [name for name in g["TOOL_ROUTES"] if name != "parallel_search"]
for field in ("MODAL_TOKEN_SECRET","NANGO_WEBHOOK_SIGNING_KEY"):
    ref = caps["secrets"].pop(field)
    try: g["tool_environments"](contract, False)
    except RuntimeError as error: assert field in str(error)
    else: raise AssertionError(field)
    caps["secrets"][field] = ref
assert g["tool_environments"](contract, True) == off
launched = {}
args = ("a"*40, "b"*64, "sha256:"+"c"*64, "sha256:"+"d"*64, "e"*64, "f"*64)
record = g["slot_record"](old, "postz_zzzzzzzzzzzzzzz_0227_combined_work_wakes.sql", (9100,9101,9102), ("api","web","sse"))
record["workers"] = ["old-"+key for key in g["CLASSES"]]
routes = {"main":{"routes":[{"match":[{"host":[host]}],"handle":[{"@id":control.IDS[role],
    "handler":"reverse_proxy","upstreams":[{"dial":record["slot"][role]}]}]} for role,host in control.HOSTS.items()]}}
def docker(*cmd, **kwargs):
    if cmd[0] == "image":
        return (fallback[3] if cmd[-1].endswith(fallback[2]) else args[3])+" linux/arm64"
    if cmd[0] == "stop": running.remove(cmd[-1])
    if cmd[0] == "start": running.add(cmd[-1])
    if cmd[0] == "rm": running.discard(cmd[-1])
def start(name, *a):
    env = a[1]
    if args[0][:12] in name:
        role = env.get("FINNOR_WORKLOAD_CLASS","SSE" if "SSE_PORT" in env else name.rsplit("-",1)[-1].upper())
        launched[role] = env
    running.add(name)
    assert sum("-worker-" in n or n.startswith("old-") for n in running) <= 4
def inspect(name):
    return {"Image":fallback[3],"Config":{"Cmd":["node","server.js"],"Env":[
        "FINNOR_DEPLOYMENT_ID=i-0123456789abcdef0-frontend","SECRETS_PROVIDER=aws-secrets-manager",
        "FINNOR_API_INSTANCE_ID=host","FINNOR_SECRET_IDS={}"]}}
def read(address,path,status,**kwargs):
    checks={key:{"ok":True} for key in ("database","migrations","migrationLedgerAcl","secrets","modelRoutes",
        "productAuthority","runtimeHeartbeat","runtimeEpoch","workerFleet","runtimeRelease")}
    checks["migrations"]["detail"]=head
    checks["migrationLedgerAcl"]["detail"]={"head":head,"restricted":True}
    if address == record["slot"]["api"]:
        checks["migrations"]["ok"]=checks["migrationLedgerAcl"]["ok"]=False
        return {"ok":False,"provenance":{"commitSha":old},"checks":checks}
    sha = fallback[0] if any(fallback[0][:12] in name and "-worker-" in name for name in running) or not any(args[0][:12] in name for name in running) else args[0]
    return {"ok":True,"provenance":{"commitSha":sha},"checks":checks}
def capture(slot, **kwargs):
    if newer_schema:
        assert slot["commitSha"] == old
        return {"slot":slot,"body":read(slot["api"],"",503),"status":503}
    assert slot["commitSha"] == fallback[0]
    data={"slot":slot,"body":read(slot["api"],"",200),"status":200}
    control.atomic_json(control.CONFIG/"previous-readiness.json",data)
    return data
def activate(values):
    data=json.loads((control.CONFIG/"prepared-activation.json").read_text())
    assert data["plan"]["displaced"]==record["slot"]
    assert data["plan"]["previous"]["commitSha"]==fallback[0]
    assert data["plan"]["candidate"]["commitSha"]==args[0]
    assert len(data["previousWorkers"])==len(data["candidateWorkers"])==4
    assert all(n in running for n in data["candidateWorkers"])
    assert not any(n in running for n in data["previousWorkers"])
    def keys(role): return set(json.loads(launched[role]["FINNOR_SECRET_IDS"])) & g["TOOL_KEYS"]
    assert keys("API") == {"NANGO_API_KEY","NANGO_WEBHOOK_SIGNING_KEY"}
    assert not keys("REALTIME") and not keys("SSE") and not keys("FRONTEND")
    assert keys("INTERACTIVE") == keys("BACKGROUND") == {"EXA_API_KEY","FIRECRAWL_API_KEY","EMBEDDINGS_API_KEY","LANGFUSE_PUBLIC_KEY","LANGFUSE_SECRET_KEY"}
    assert all(launched[role]["FINNOR_VOYAGE_MODEL"] == "voyage-4" for role in ("HEAVY","INTERACTIVE","BACKGROUND"))
    assert keys("HEAVY") == (set(caps["secrets"]) - {"NANGO_WEBHOOK_SIGNING_KEY"}) | {"STEEL_API_KEY","EMBEDDINGS_API_KEY"}
    assert all(launched["HEAVY"].get(k) == v for k,v in caps["environment"].items())
    assert launched["HEAVY"]["FINNOR_PAGEINDEX_MAX_DOCUMENT_CHATS_PER_TENANT_DAY"] == "1"
    assert all(not (set(env) & g["TOOL_KEYS"]) for env in launched.values())
    if fail: raise RuntimeError("rejected candidate")
control.capture_readiness=capture
g.update(docker=docker,inspect=inspect,start=start,activate=activate,read=read,wait_release=lambda *a:None,
    verify_tree=lambda *a:None,caddy=lambda *a:(routes,"tag"),require_memory=lambda n:None)
for fail, newer_schema in ((False,False), (True,False), (False,True)):
    with tempfile.TemporaryDirectory() as temp, patch("shutil.which",return_value="psql"), patch("subprocess.run") as verify:
        control.CONFIG=control.STATE=g["ROOT"]=Path(temp)
        # A certified fallback is valid only at its original migration head.
        contract["release"]["requiredMigrationHead"] = "later_schema.sql" if newer_schema else head
        (g["ROOT"]/contract_path).parent.mkdir(parents=True)
        (g["ROOT"]/contract_path).write_text(json.dumps(contract))
        running=set(record["workers"])
        (control.CONFIG/"slots").mkdir()
        control.atomic_json(control.CONFIG/"slots"/"source.json",record)
        for rev,_,_,_,web,tree in (fallback,args):
            location=Path("frontend-slots")/(rev+"-"+web)
            folder=control.STATE/location
            (folder/"standalone").mkdir(parents=True)
            (folder/"standalone/server.js").touch()
            control.atomic_json(folder/"receipt.json",{"treeSha256":tree,"sha256":web,"commitSha":rev,
                "relativeDirectory":str(location/"standalone")})
        try:
            prepare(args)
            assert not fail and not newer_schema
        except RuntimeError as error:
            if newer_schema:
                assert "Previous slot did not prove the same production migration head" in str(error), str(error)
            else:
                assert fail and str(error)=="rejected candidate", str(error)
            assert running==set(record["workers"])
            assert list((control.CONFIG/"slots").iterdir())==[control.CONFIG/"slots"/"source.json"]
        if newer_schema:
            verify.assert_not_called()
        else:
            assert verify.call_count==1 and verify.call_args.args[0][-1]=="--verify-fallback"
`, script])
})
