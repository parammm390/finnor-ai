import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, request } from "node:http"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { test } from "node:test"
import { activateEc2Traffic, rollbackEc2Traffic } from "./activate-ec2-traffic.mjs"
import { activatePreparedEc2Release, rollbackPreparedEc2Release } from "./activate-prepared-ec2-release.mjs"
import { verifyEc2Origins } from "./verify-ec2-origins.mjs"

const caddy = process.env.FINNOR_CADDY_BINARY
const oldSha = "1".repeat(40)
const nextSha = "2".repeat(40)
const head = "postz_zzzzzz_work_input_order.sql"
const hosts = { frontend: "finnor.test", realtime: "realtime.finnor.test", unrelated: "unrelated.finnor.test" }
const provenance = (service, commitSha) => ({ service, environment: "production", traceable: true, commitSha })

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

async function backend(t, commitSha, role, gatewaySha = commitSha) {
  const server = await listen(t, (req, res) => {
    if (role === "realtime") {
      if (req.url === "/healthz") {
        res.setHeader("Content-Type", "application/json")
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

async function fixture(t, { candidateGatewaySha = nextSha, candidateReady = readiness(nextSha, head) } = {}) {
  // Keep Unix socket names below the OS pathname limit.
  const directory = await mkdtemp(join(tmpdir(), "fcaddy-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const socketPath = join(directory, "admin.sock")
  const sentinel = await listen(t, (_, res) => res.end())
  const publicPort = sentinel.address().port
  await new Promise(resolve => sentinel.close(resolve))
  const previous = { commitSha: oldSha, migrationHead: head, frontend: await backend(t, oldSha, "frontend"), realtime: await backend(t, oldSha, "realtime") }
  const candidate = { commitSha: nextSha, migrationHead: head, frontend: await backend(t, nextSha, "frontend"), realtime: await backend(t, nextSha, "realtime", candidateGatewaySha) }
  const previousReady = readiness(oldSha, head)
  for (const [slot, body] of [[previous, previousReady], [candidate, candidateReady]]) {
    const api = await listen(t, (req, res) => {
      res.statusCode = req.url === "/api/ready" ? 200 : 404
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify(body))
    })
    slot.api = "127.0.0.1:" + api.address().port
  }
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
        route(hosts.realtime, ids.realtime, previous.realtime),
        route(hosts.unrelated, "unrelated", unrelated),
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

  const plan = { schema: "finnor.ec2-traffic.v1", hosts: { frontend: hosts.frontend, realtime: hosts.realtime }, ids, previous, candidate, migrationHead: head }
  const journalPath = join(directory, "activation.json")
  const socket = socketPath
  async function readPublic(host, path) {
    const response = await new Promise((resolve, reject) => {
      const call = request({
        host: "127.0.0.1", port: publicPort, path,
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
    assert.equal(response.status, 200)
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
  return { inputs, directory, socket, plan, verifyPrepared, verifyPublic, readPublic, journalPath, previousReady,
    restart: async () => { await stop(); await runCaddy(["--resume"]) } }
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

test("failed public verification restores both previous origins and records the reverted outcome", { skip: !caddy }, async t => {
  const fixtureState = await fixture(t)
  await assert.rejects(() => activateEc2Traffic({
    ...fixtureState.inputs,
    verifyPublic: async slot => {
      await fixtureState.verifyPublic(slot.commitSha)
      if (slot.commitSha === nextSha) throw new Error("fixture failed public product readback")
    },
  }), /reverted/)
  await fixtureState.verifyPublic(oldSha)
  const receipt = JSON.parse(await readFile(fixtureState.journalPath))
  assert.equal(receipt.state, "reverted")
  await assert.rejects(() => activateEc2Traffic(fixtureState.inputs), /reverted/)
  await fixtureState.verifyPublic(oldSha)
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

test("a later readiness failure leaves the active receipt intact until explicit rollback", { skip: !caddy }, async t => {
  const candidateReady = readiness(nextSha, head)
  const { inputs, readPublic, verifyPublic, previousReady, journalPath } = await fixture(t, { candidateReady })
  const activate = {
    ...inputs,
    previousReadiness: structuredClone(previousReady),
    readPublic: (origin, path) => readPublic(hosts[origin], path).then(response => response.json()),
  }
  await activatePreparedEc2Release(activate)
  candidateReady.checks.workerFleet.detail.computeClassCounts.HEAVY = 0
  await assert.rejects(() => activatePreparedEc2Release(activate), /failed readiness.*workerFleet/)
  await verifyPublic(nextSha)
  assert.equal(JSON.parse(await readFile(journalPath)).state, "active")

  // The historic previous-readiness receipt is still healthy. The live fleet
  // has lost a class, so it must not receive production traffic yet.
  previousReady.checks.workerFleet.detail.computeClassCounts.BACKGROUND = 0
  await assert.rejects(() => rollbackPreparedEc2Release(activate), /failed readiness.*workerFleet/)
  await verifyPublic(nextSha)
  assert.equal(JSON.parse(await readFile(journalPath)).state, "active")
  previousReady.checks.workerFleet.detail.computeClassCounts.BACKGROUND = 1
  const recovered = await rollbackPreparedEc2Release(activate)
  assert.equal(recovered.state, "reverted")
  assert.equal(recovered.commitSha, oldSha)
  assert.deepEqual(await rollbackPreparedEc2Release(activate), recovered)
  await verifyPublic(oldSha)
})

test("rollback resumes verification after a route switch without performing a second switch", { skip: !caddy }, async t => {
  const { inputs, socket, journalPath, verifyPublic } = await fixture(t)
  await activateEc2Traffic(inputs)
  await assert.rejects(() => rollbackEc2Traffic({
    ...inputs, verifyPublic: async () => { throw new Error("interrupted public verification") },
  }), /interrupted public verification/)
  assert.equal(JSON.parse(await readFile(journalPath)).state, "rolling-back")
  await verifyPublic(oldSha)
  const before = await admin(socket)
  assert.equal((await rollbackEc2Traffic(inputs)).state, "reverted")
  assert.equal((await admin(socket)).headers.etag, before.headers.etag)
})
