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
import { activatePreparedEc2Release } from "./activate-prepared-ec2-release.mjs"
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
