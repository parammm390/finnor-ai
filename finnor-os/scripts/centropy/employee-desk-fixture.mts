import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import EmbeddedPostgres from "embedded-postgres"
import pg from "pg"

const frontend = "http://127.0.0.1:4590"
const backend = "http://127.0.0.1:4591"
const issuer = "http://127.0.0.1:4592"
const out = resolve(process.argv[2] ?? "../test-results/employee-desk-fixture")
const id = (n: number) => `90000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const tenant = id(100)
const operatorSlot = process.env.CENTROPY_DESK_OPERATOR_SLOT ?? "1"
if (operatorSlot !== "1" && operatorSlot !== "2") throw new Error("Choose EmployeeDesk operator slot 1 or 2")
type Actor = { id: string; email: string; role: "owner" | "participant" }
const reviewer: Actor = operatorSlot === "1"
  ? { id: id(101), email: "reviewer@desk-fixture.invalid", role: "owner" }
  : { id: id(105), email: "reviewer-2@desk-fixture.invalid", role: "owner" }
const employee: Actor = { id: id(102), email: "employee@desk-fixture.invalid", role: "participant" }
const other: Actor = { id: id(103), email: "other@desk-fixture.invalid", role: "participant" }
const actors = [reviewer, employee, other]
const password = "disposable-employee-desk"
const secret = randomBytes(32)
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
const digest = (value: string) => createHash("sha256").update(value).digest("hex")

function sign(user: Actor) {
  const now = Math.floor(Date.now() / 1000)
  const claims = { session_id: randomUUID(), sub: user.id, email: user.email, aud: "authenticated", role: "authenticated",
    iat: now, exp: now + 3600, iss: issuer + "/auth/v1" }
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`
}

function verifiedActor(header: string) {
  const [head, payload, signature] = header.replace(/^Bearer /, "").split(".")
  if (!head || !payload || !signature) return null
  const expected = createHmac("sha256", secret).update(`${head}.${payload}`).digest()
  const actual = Buffer.from(signature, "base64url")
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString())
  return claims.exp > Date.now() / 1000 ? actors.find(actor => actor.id === claims.sub && actor.email === claims.email) : null
}

function authUser(actor: Actor) {
  return { id: actor.id, email: actor.email, aud: "authenticated", role: "authenticated",
    app_metadata: { provider: "email" }, user_metadata: {}, created_at: "2026-11-01T00:00:00Z" }
}

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify(body))
}

async function text(request: IncomingMessage) {
  const parts: Buffer[] = []
  let length = 0
  for await (const part of request) {
    const bytes = Buffer.from(part)
    length += bytes.length
    if (length > 65536) throw new Error("Fixture body limit")
    parts.push(bytes)
  }
  return Buffer.concat(parts).toString()
}

const auth = createServer(async (request, response) => {
  response.setHeader("access-control-allow-origin", frontend)
  response.setHeader("access-control-allow-headers", "authorization, apikey, content-type, x-client-info, x-supabase-api-version")
  response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS")
  if (request.method === "OPTIONS") { response.end(); return }
  const path = new URL(request.url ?? "/", issuer).pathname
  if (path === "/auth/v1/token" && request.method === "POST") {
    try {
      const input = JSON.parse(await text(request))
      const actor = actors.find(item => item.email === input.email && input.password === password)
      if (actor) {
        json(response, { access_token: sign(actor), token_type: "bearer", expires_in: 3600,
          refresh_token: "fixture-only", user: authUser(actor) })
        return
      }
    } catch { /* Return the same credential error. */ }
    json(response, { msg: "Invalid fixture sign-in" }, 400)
  } else if (path === "/auth/v1/user") {
    const actor = verifiedActor(request.headers.authorization ?? "")
    if (actor) json(response, authUser(actor))
    else json(response, { msg: "Invalid fixture bearer" }, 401)
  } else if (path === "/auth/v1/logout") json(response, {})
  else json(response, {}, 404)
})

const pgDir = await mkdtemp(join(tmpdir(), "centropy-employee-postgres-"))
const pgPassword = randomBytes(20).toString("hex")
const pgPort = 55444
const postgres = new EmbeddedPostgres({ databaseDir: pgDir, user: "desk_admin", password: pgPassword,
  port: pgPort, persistent: true, postgresFlags: ["-c", "track_commit_timestamp=on", "-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1"], onLog: () => {} })
const adminUrl = `postgres://desk_admin:${pgPassword}@127.0.0.1:${pgPort}/desk_e2e`
const admin = new pg.Client({ connectionString: adminUrl })
Object.assign(process.env, {
  NODE_ENV: "test", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", AUTH_DEV_BYPASS: "0",
  FINNOR_AUTH_PROVIDER: "supabase", SUPABASE_URL: issuer, SUPABASE_SERVICE_ROLE_KEY: "disposable-auth-key",
  SECRETS_PROVIDER: "env", ALLOW_PLAINTEXT_ENV_SECRETS: "1", DATABASE_URL: adminUrl,
  RATE_LIMIT_IP_PER_MINUTE: "1000", RATE_LIMIT_PER_MINUTE: "1000",
})

const specimens = [
  { name: "Juniper", citedText: "Q3 recurring revenue was USD 10.0 million.", currentText: "Q3 recurring revenue was USD 9.0 million." },
  { name: "Cedar", citedText: "Q3 recurring revenue was USD 20.0 million.", currentText: "Q3 recurring revenue was USD 18.0 million." },
  { name: "Maple", citedText: "Q3 recurring revenue was USD 30.0 million.", currentText: "Q3 recurring revenue was USD 27.0 million." },
  { name: "Alder", citedText: "Q3 recurring revenue was USD 40.0 million.", currentText: "Q3 recurring revenue was USD 36.0 million." },
]
const oracle = async () => (await admin.query(`
  SELECT w.id::text AS "workId", w.initial_instruction AS brief, a.id::text AS "actionId",
         a.summary, a.status, s.sequence, s.status AS "stepStatus",
         citation.payload->>'sourceId' AS "sourceId",
         (SELECT jsonb_agg(jsonb_build_object('id', v.id, 'number', v.version_number,
            'content', v.content, 'hash', v.content_hash, 'asOf', v.as_of) ORDER BY v.version_number)
            FROM finnor_os.evidence_source_versions v WHERE v.tenant_id=w.tenant_id AND v.source_id=(citation.payload->>'sourceId')::uuid) AS versions,
         (SELECT count(*)::int FROM finnor_os.decision_receipts r WHERE r.work_id=w.id AND r.finalized_at IS NOT NULL) AS decisions
  FROM finnor_os.works w
  JOIN finnor_os.domain_actions a ON a.work_id=w.id
  JOIN finnor_os.authority_approval_requests r ON r.domain_action_id=a.id
  JOIN finnor_os.authority_approval_request_steps s ON s.approval_request_id=r.id AND s.sequence=r.current_step
  JOIN finnor_os.work_events citation ON citation.work_id=w.id AND citation.tenant_id=w.tenant_id
    AND citation.event_type='evidence_version_cited'
  WHERE w.tenant_id=$1 ORDER BY w.id`, [tenant])).rows

let api: ReturnType<typeof createServer> | undefined
let appPool: { closePool: () => Promise<void> } | undefined
let started = false
let connected = false
try {
  await mkdir(out, { recursive: true })
  await postgres.initialise()
  await postgres.start()
  started = true
  await postgres.createDatabase("desk_e2e")
  const { migrate } = await import("../../packages/db/migrate")
  await migrate(adminUrl)
  await admin.connect()
  connected = true
  const db = await import("@finnor/db")
  appPool = db
  const { sql } = await import("drizzle-orm")
  const { createBlankArtifact, createDraft } = await import("@finnor/artifacts")
  await db.withTenant(tenant, async (connection) => {
    await connection.execute(sql`SET LOCAL app.test_vertical_mode='explicit'`)
    await connection.insert(db.tenants).values({ id: tenant, name: "Disposable employee desk" })
    await connection.insert(db.users).values(actors.map(actor => ({
      id: actor.id, tenantId: tenant, role: actor.role, email: actor.email,
    })))
    await connection.execute(sql`INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
      VALUES (${tenant},'private_equity','browser:employee-desk','fixture')`)
    for (const [index, item] of specimens.entries()) {
      const offset = 200 + index * 20
      const org = id(offset), deal = id(offset + 1), work = id(offset + 2), source = id(offset + 3), action = id(offset + 4)
      const chain = id(offset + 5), decision = id(offset + 6), request = id(offset + 7), thread = id(offset + 8)
      const newerWork = id(offset + 12)
      const root = { entityType: "pe_deal", entityId: deal }
      await connection.execute(sql`INSERT INTO external_organizations(id,tenant_id,organization_key,name,kind)
        VALUES (${org},${tenant},${item.name.toLowerCase()},${item.name},'other')`)
      await connection.execute(sql`INSERT INTO pe_deals(id,tenant_id,target_organization_id,name,deal_lead_employee_id,
        signed_loi_at,target_closing_at,source_system,created_by) VALUES
        (${deal},${tenant},${org},${item.name},${reviewer.id},'2026-11-01','2026-12-31','browser:employee-desk','fixture')`)
      await connection.insert(db.works).values({ id: work, tenantId: tenant, initialChannel: "text",
        initialInstruction: `Check ${item.name} Q3 diligence exhibit`, assignedTo: employee.id, currentOwnerId: reviewer.id,
        createdBy: reviewer.id, status: "awaiting_approval" })
      await db.attachWorkEntityTx(connection, { tenantId: tenant, workId: work, entity: root })
      await connection.insert(db.evidenceSources).values({ tenantId: tenant, id: source, sourceKey: `${item.name}-q3`,
        sourceType: "exhibit", title: `${item.name} recurring revenue exhibit` })
      for (const [versionIndex, content] of [item.citedText, item.currentText].entries()) {
        const version = { id: id(offset + 10 + versionIndex), versionNumber: versionIndex + 1,
          contentHash: digest(content), asOf: new Date(`2026-11-0${versionIndex + 1}T12:00:00Z`) }
        await connection.insert(db.evidenceSourceVersions).values({ ...version, sourceId: source, tenantId: tenant,
          scope: "tenant", content, snapshot: { worldRoot: root } })
        await db.transitionWorkTx(connection, tenant, work, "awaiting_approval",
          versionIndex ? "evidence_version_observed" : "evidence_version_cited", { sourceId: source, ...version, asOf: version.asOf.toISOString() })
      }
      await connection.insert(db.domainActions).values({ id: action, tenantId: tenant, workId: work,
        actionType: "pe_diligence_review", summary: `Review ${item.name} recurring revenue`, status: "pending",
        authorityContext: { resources: [{ type: "pe_deal", id: deal }], risk: "medium" } })
      await connection.insert(db.approvalChains).values({ id: chain, tenantId: tenant, name: "Diligence review", key: item.name.toLowerCase() })
      await connection.insert(db.authorityDecisions).values({ id: decision, tenantId: tenant, employeeId: employee.id,
        workId: work, domainActionId: action, authorityRevision: 1, operation: "action", capability: "action:pe_diligence_review",
        risk: "medium", outcome: "approval_required", reasonCode: "REVIEW", approvalChainId: chain })
      await connection.insert(db.authorityApprovalRequests).values({ id: request, tenantId: tenant,
        requesterId: employee.id, domainActionId: action, authorityDecisionId: decision, approvalChainId: chain, currentStep: 2 })
      await connection.insert(db.authorityApprovalRequestSteps).values([
        { tenantId: tenant, approvalRequestId: request, sequence: 1, approverCapability: "approve:triage", status: "approved" },
        { tenantId: tenant, approvalRequestId: request, sequence: 2, approverCapability: "approve:pe_diligence_review" },
      ])
      await connection.insert(db.works).values({ id: newerWork, tenantId: tenant, initialChannel: "text",
        initialInstruction: `Newer ${item.name} follow-up`, createdBy: reviewer.id, status: "ready" })
      await connection.insert(db.employeeConversationThreads).values({ id: thread, tenantId: tenant,
        ownerEmployeeId: reviewer.id, title: `${item.name} diligence`, activeWorkId: newerWork })
      await connection.insert(db.employeeConversationMessages).values({ tenantId: tenant, threadId: thread, ownerEmployeeId: reviewer.id,
        sequence: 1, role: "assistant", channel: "text", originalText: `${item.name} brief is ready for diligence review.`,
        workId: work, idempotencyKey: `fixture-${item.name}` })
    }
    const roleId = id(104)
    await connection.insert(db.employeeRoles).values({ id: roleId, tenantId: tenant, key: "diligence_reviewer", name: "Diligence reviewer" })
    await connection.insert(db.employeeRoleAssignments).values({ tenantId: tenant, employeeId: reviewer.id, roleId })
    await connection.insert(db.roleAuthorityGrants).values([
      { tenantId: tenant, roleId, capability: "approve:pe_diligence_review", resourceType: "pe_deal" },
      { tenantId: tenant, roleId, capability: "query:pe_world_state", resourceType: "pe_deal" },
    ])
  })
  const drafts = await Promise.all(specimens.map(async (item, index) => {
    const actor: import("@finnor/artifacts").ArtifactActor = { tenantId: tenant, userId: reviewer.id, role: "owner" }
    const title = `${item.name} diligence notes`
    const artifact = await createBlankArtifact(actor, { kind: "docx", title })
    const draft = await createDraft(actor, artifact.documentId, artifact.version.id)
    await db.withTenant(tenant, connection => db.attachWorkEntityTx(connection, {
      tenantId: tenant, workId: id(202 + index * 20), entity: { entityType: "document", entityId: artifact.documentId, relationship: "result" },
    }))
    const { rows } = await admin.query(`SELECT document_id::text, version_id::text FROM finnor_os.document_version_heads
      WHERE tenant_id=$1 AND document_id=$2 AND kind='draft' AND head_key=$3`, [tenant, artifact.documentId, draft.draftKey])
    if (rows.length !== 1 || rows[0].version_id !== artifact.version.id) throw new Error("Draft owner readback mismatch")
    return { title, workId: id(202 + index * 20), threadId: id(208 + index * 20),
      documentId: rows[0].document_id, versionId: rows[0].version_id, activeWorkId: id(212 + index * 20) }
  }))

  await db.closePool()
  const restricted = new URL(adminUrl)
  restricted.searchParams.set("options", "-c role=finnor_app")
  process.env.DATABASE_URL = restricted.href
  const applicationRole = (await db.getPool().query("SELECT current_user AS role")).rows[0]?.role
  if (applicationRole !== "finnor_app") throw new Error("Fixture API needs the restricted database role")

  const [me, desk, work, investigation, listThreads, thread, queue, artifact, artifactAction, preferences, brain] = await Promise.all([
    import("../../apps/api/app/api/me/route"),
    import("../../apps/api/app/api/me/desk/route"),
    import("../../apps/api/app/api/works/[id]/route"),
    import("../../apps/api/app/api/works/[id]/investigation/route"),
    import("../../apps/api/app/api/threads/route"),
    import("../../apps/api/app/api/threads/[id]/route"),
    import("../../apps/api/app/api/actions/pending/route"),
    import("../../apps/api/app/api/documents/[id]/artifact/route"),
    import("../../apps/api/app/api/documents/[id]/artifact/[...action]/route"),
    import("../../apps/api/app/api/threads/[id]/canvas/route"),
    import("../../apps/api/app/api/company-brain/[operation]/route"),
  ])
  api = createServer(async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url ?? "/", backend)
      const [, apiPrefix, kind, resource, sub, ...rest] = url.pathname.split("/")
      if (url.pathname === "/__fixture/oracle") { json(outgoing, await oracle()); return }
      const canvasRead = incoming.method === "POST" && url.pathname === "/api/company-brain/canvas-cut"
      const analysis = incoming.method === "POST" && kind === "works" && resource && sub === "investigation" && !rest.length
      if (apiPrefix !== "api" || (incoming.method !== "GET" && !canvasRead && !analysis)) { json(outgoing, {}, 404); return }
      const incomingHeaders = new Headers()
      for (const [key, value] of Object.entries(incoming.headers)) if (typeof value === "string") incomingHeaders.set(key, value)
      const request = new Request(url, { headers: incomingHeaders, method: incoming.method,
        body: canvasRead || analysis ? await text(incoming) : undefined })
      const params = (id: string) => ({ params: Promise.resolve({ id }) })
      let response: Response | undefined
      if (analysis) response = await investigation.POST(request, params(resource!))
      if (canvasRead) response = await brain.POST(request, { params: Promise.resolve({ operation: "canvas-cut" }) })
      if (kind === "me" && !resource) response = await me.GET(request)
      if (kind === "me" && resource === "desk") response = await desk.GET(request)
      if (kind === "works" && resource && !sub) response = await work.GET(request, params(resource))
      if (kind === "threads" && !resource) response = await listThreads.GET(request)
      if (kind === "threads" && resource && !sub) response = await thread.GET(request, params(resource))
      if (kind === "threads" && resource && sub === "canvas") response = await preferences.GET(request, params(resource))
      if (kind === "actions" && resource === "pending") response = await queue.GET(request)
      if (kind === "documents" && resource && sub === "artifact") response = rest.length
        ? await artifactAction.GET(request, { params: Promise.resolve({ id: resource, action: rest }) })
        : await artifact.GET(request, params(resource))
      if (!response) { json(outgoing, {}, 404); return }
      response.headers.forEach((value, name) => outgoing.setHeader(name, value))
      outgoing.writeHead(response.status)
      outgoing.end(Buffer.from(await response.arrayBuffer()))
    } catch (cause) {
      console.error(cause instanceof Error ? cause.message : cause)
      if (!outgoing.headersSent) json(outgoing, { error: "Fixture route failed" }, 500)
      else outgoing.end()
    }
  })
  await Promise.all([
    new Promise<void>(done => api!.listen(4591, "127.0.0.1", done)),
    new Promise<void>(done => auth.listen(4592, "127.0.0.1", done)),
  ])
  const expected = await oracle()
  if (expected.length !== specimens.length || expected.some((row, index) =>
    !specimens[index] || row.status !== "pending" || row.stepStatus !== "pending" || row.decisions !== 0 ||
    row.versions[0]?.content !== specimens[index].citedText || row.versions[1]?.content !== specimens[index].currentText)) {
    throw new Error("Independent SQL oracle does not match the authored corpus")
  }
  await writeFile(join(out, "answer-key.json"), JSON.stringify({ applicationRole, actors, expected, drafts }, null, 2) + "\n")
  console.log(`Ready: ${out}/answer-key.json`)
  await new Promise<void>(done => {
    process.once("SIGTERM", done)
    process.once("SIGINT", done)
  })
} finally {
  api?.close()
  auth.close()
  await appPool?.closePool()
  if (connected) await admin.end()
  if (started) await postgres.stop()
  await rm(pgDir, { recursive: true, force: true })
}
