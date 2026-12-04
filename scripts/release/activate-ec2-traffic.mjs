import { createHash, randomUUID } from "node:crypto"
import { open, readFile, rename, unlink } from "node:fs/promises"
import { request } from "node:http"
import { dirname, isAbsolute } from "node:path"
import { canonicalJson } from "./production-mutation-guard.mjs"

const routeKinds = ["frontend", "realtime"]
const caddyScope = "/config/apps/http/servers"
const journalSchema = "finnor.ec2-traffic-receipt.v1"

function validatePlan(plan, adminSocket, journalPath) {
  if (!isAbsolute(adminSocket) || !isAbsolute(journalPath) || plan?.schema !== "finnor.ec2-traffic.v1") {
    throw new Error("An absolute local admin socket, journal and route plan are required")
  }
  if (!/^[a-z0-9][a-z0-9_-]*\.sql$/.test(plan.migrationHead ?? "") || plan.previous?.migrationHead !== plan.migrationHead) {
    throw new Error("The rollback release must support the observed database migration head")
  }
  if (plan.candidate?.migrationHead !== plan.migrationHead) {
    throw new Error("The candidate release must support the observed database migration head")
  }
  if (![plan.previous, plan.candidate].every(slot => /^[0-9a-f]{40}$/.test(slot.commitSha ?? ""))) {
    throw new Error("Both releases must identify a full commit SHA")
  }
  for (const role of routeKinds) {
    if (!/^[a-z0-9][a-z0-9.-]*\.[a-z0-9]+$/.test(plan.hosts?.[role] ?? "")
      || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(plan.ids?.[role] ?? "")) {
      throw new Error("Missing owned hostname and Caddy handler identity for " + role)
    }
    for (const slot of [plan.previous, plan.candidate]) {
      const address = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(slot[role] ?? "")
      if (!address || Number(address[1]) > 65535) throw new Error("A loopback upstream is required for " + role)
    }
    if (plan.previous[role] === plan.candidate[role]) throw new Error("Candidate needs its own " + role + " listener")
  }
  if (plan.ids.frontend === plan.ids.realtime || plan.hosts.frontend === plan.hosts.realtime) {
    throw new Error("Frontend and realtime ingress must have distinct identities")
  }
}

function admin(socketPath, method, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath, method, path: caddyScope, headers }, response => {
      const chunks = []
      response.on("data", chunk => chunks.push(chunk))
      response.on("error", reject)
      response.on("end", () => resolve({
        status: response.statusCode,
        etag: response.headers.etag,
        body: Buffer.concat(chunks).toString("utf8"),
      }))
    })
    call.on("error", reject)
    call.setTimeout(8000, () => call.destroy(new Error("Caddy admin request timed out")))
    call.end(body)
  })
}

function ownedHandlers(servers, plan) {
  const found = { frontend: [], realtime: [] }
  function readRoutes(routes, parentHosts = null) {
    for (const route of routes ?? []) {
      const alternatives = (route.match?.length ? route.match : [{}]).map(matcher => {
        if (!matcher.host?.length) return parentHosts
        return parentHosts === null ? matcher.host : matcher.host.filter(host => parentHosts.includes(host))
      })
      const hosts = alternatives.includes(null) ? null : [...new Set(alternatives.flat())]
      for (const handler of route.handle ?? []) {
        for (const role of routeKinds) {
          if (handler["@id"] !== plan.ids[role]) continue
          if (hosts?.length !== 1 || hosts[0] !== plan.hosts[role] || handler.handler !== "reverse_proxy"
              || handler.dynamic_upstreams || handler.upstreams?.length !== 1) {
            throw new Error("The installed Caddy handler differs from the owned " + role + " route")
          }
          found[role].push(handler)
        }
        if (handler.handler === "subroute") readRoutes(handler.routes, hosts)
      }
    }
  }
  for (const server of Object.values(servers)) readRoutes(server.routes)
  for (const role of routeKinds) {
    if (found[role].length !== 1) throw new Error("Expected exactly one owned Caddy handler for " + role)
  }
  return { frontend: found.frontend[0], realtime: found.realtime[0] }
}

async function snapshot(socket, plan) {
  const response = await admin(socket, "GET")
  if (response.status !== 200 || !response.etag) throw new Error("Caddy route snapshot has no conditional-write ETag")
  const config = JSON.parse(response.body)
  const handlers = ownedHandlers(config, plan)
  const upstreams = Object.fromEntries(routeKinds.map(role => [role, handlers[role].upstreams[0].dial]))
  return { config, etag: response.etag, upstreams }
}

function pointsTo(current, slot) {
  return routeKinds.every(role => current.upstreams[role] === slot[role])
}

async function changeRoutes(socket, plan, current, slot) {
  const config = structuredClone(current.config)
  const handlers = ownedHandlers(config, plan)
  for (const role of routeKinds) handlers[role].upstreams[0].dial = slot[role]

  // An interrupted response may follow a successful reload. Reconcile the
  // installed route pair before deciding whether the write achieved its effect.
  const result = await admin(socket, "PATCH", {
    "If-Match": current.etag,
    "Content-Type": "application/json",
  }, JSON.stringify(config)).catch(error => ({ transportError: error }))
  if (result.status === 412) throw new Error("Caddy routing changed concurrently")
  if (result.status && (result.status < 200 || result.status >= 300)) {
    throw new Error("Caddy routing rejected the conditional change with HTTP " + result.status)
  }
  const observed = await snapshot(socket, plan)
  if (!pointsTo(observed, slot)) {
    throw new Error("Caddy route change could not be confirmed", { cause: result.transportError })
  }
}

async function readJournal(path) {
  try { return JSON.parse(await readFile(path, "utf8")) }
  catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

export async function writeReleaseRecord(path, value) {
  const temporary = path + "." + randomUUID()
  try {
    const file = await open(temporary, "wx", 0o600)
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + "\n")
      await file.sync()
    } finally { await file.close() }
    await rename(temporary, path)
    const directory = await open(dirname(path), "r")
    try { await directory.sync() } finally { await directory.close() }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error })
  }
}

async function openTransaction(adminSocket, journalPath, plan) {
  validatePlan(plan, adminSocket, journalPath)
  const { previous, candidate, migrationHead } = plan
  const planDigest = createHash("sha256").update(canonicalJson(plan)).digest("hex")
  const recorded = await readJournal(journalPath)
  if (recorded) {
    const revisions = new Map([
      ["prepared", previous.commitSha],
      ["active", candidate.commitSha],
      ["rolling-back", candidate.commitSha],
      ["reverted", previous.commitSha],
    ])
    if (recorded.schema !== journalSchema || recorded.planDigest !== planDigest ||
        recorded.migrationHead !== migrationHead || !revisions.has(recorded.state) ||
        recorded.commitSha !== revisions.get(recorded.state)) {
      throw new Error("Existing traffic transaction does not match this release")
    }
  }
  const persist = async (state, slot) => {
    const receipt = { schema: journalSchema, planDigest, state, commitSha: slot.commitSha, migrationHead }
    await writeReleaseRecord(journalPath, receipt)
    return receipt
  }
  return { recorded, persist }
}

/** Called with the host activation lock after a readiness failure has been
 * detected. Recover the recorded routes on the same database and queue. */
export async function rollbackEc2Traffic({ adminSocket, journalPath, plan, verifyPrepared, verifyPublic }) {
  const { recorded, persist } = await openTransaction(adminSocket, journalPath, plan)
  if (!["active", "rolling-back", "reverted"].includes(recorded?.state)) {
    throw new Error("Rollback requires a recorded activation")
  }
  const { previous, candidate } = plan
  const current = await snapshot(adminSocket, plan)
  if (pointsTo(current, candidate) && recorded.state !== "reverted") {
    await verifyPrepared(previous)
    if (recorded.state === "active") await persist("rolling-back", candidate)
    await changeRoutes(adminSocket, plan, current, previous)
  } else if (!pointsTo(current, previous) || recorded.state === "active") {
    throw new Error("A different release now owns routing")
  }
  await verifyPublic(previous)
  if (!pointsTo(await snapshot(adminSocket, plan), previous)) {
    throw new Error("Rollback lost ownership of live routing")
  }
  return recorded.state === "reverted" ? recorded : persist("reverted", previous)
}

/** The host release owner serializes this transaction with its
 * activation lock. It supplies the verified live head and prepared slot
 * checks. The traffic owner never advances a schema or starts workers. */
export async function activateEc2Traffic({ adminSocket, journalPath, plan, verifyPrepared, verifyRollback = verifyPrepared, verifyPublic }) {
  const { previous, candidate } = plan
  const { recorded, persist } = await openTransaction(adminSocket, journalPath, plan)
  const current = await snapshot(adminSocket, plan)
  if (recorded?.state === "active") {
    if (!pointsTo(current, candidate)) throw new Error("Recorded activation no longer owns live routing")
    await verifyPublic(candidate)
    return recorded
  }
  if (recorded?.state === "reverted") throw new Error("This traffic transaction was already reverted")

  async function revert() {
    await verifyRollback(previous)
    const live = await snapshot(adminSocket, plan)
    if (pointsTo(live, candidate)) await changeRoutes(adminSocket, plan, live, previous)
    else if (!pointsTo(live, previous)) throw new Error("A different release now owns routing")
    await verifyPublic(previous)
    await persist("reverted", previous)
  }

  if (recorded?.state === "rolling-back") {
    await revert()
    throw new Error("Interrupted traffic transaction reverted")
  }
  if (pointsTo(current, previous)) {
    await verifyPrepared(previous)
    await verifyPrepared(candidate)
    if (!recorded) await persist("prepared", previous)
    await changeRoutes(adminSocket, plan, current, candidate)
  } else if (!recorded || !pointsTo(current, candidate)) {
    throw new Error("Live routes differ from the recorded production release")
  }

  try {
    await verifyPublic(candidate)
    if (!pointsTo(await snapshot(adminSocket, plan), candidate)) throw new Error("Candidate lost ownership of live routing")
  } catch (error) {
    await persist("rolling-back", candidate)
    await revert()
    throw new Error("Public release verification failed and traffic was reverted", { cause: error })
  }
  return persist("active", candidate)
}
