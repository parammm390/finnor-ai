/** Read-only financial evidence must stay attached to the authenticated Work. */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { bindArtifact, createBlankArtifactBytes, ingestArtifact } from "@finnor/artifacts"
import { closePool, configureTenantVertical } from "@finnor/db"
import { OfficePackage } from "@finnor/ooxml"
import { migrate } from "../../packages/db/migrate"
import { disposablePostgres, fixturePassword } from "../recovery/disposable-postgres.mjs"
import { browserHttpFixture } from "../v2/browser-http-fixture.mjs"

const temp = await mkdtemp(join(tmpdir(), "signed-review-"))
const cluster = await disposablePostgres(temp, "review")
const admin = new pg.Client({ connectionString: cluster.url() })
const tenant = randomUUID(), actor = randomUUID(), peer = randomUUID(), role = randomUUID()
const root = { entityType: "external_organization", entityId: randomUUID() } as const
const principal = { tenantId: tenant, userId: actor, employeeId: actor, role: "owner" } as const
async function publish(amount: number, previous?: { documentId: string; version: { id: string } }) {
  const book = new OfficePackage(createBlankArtifactBytes("xlsx"))
  const main = "xl/workbook.xml", sheet = "xl/worksheets/sheet1.xml"
  const columns = "entityId metricKey value periodStart periodEnd currencyCode frequency unit calendar consolidation instrument scale sign"
  const rows = [columns.split(" "), [root.entityId, "DueNow", String(amount), "2025-12-31", "2025-12-31",
    "USD", "instant", "currency", "GREGORIAN", "STANDALONE", "payables", "1", "AS_RECORDED"]]
  const xml = rows.map((fields, r) => '<row r="' + (r+1) + '">' + fields.map((v, i) => {
    const ref = String.fromCharCode(65+i) + (r+1)
    return '<c r="' + ref + '"' + (ref === "C2" ? '><v>' + v + '</v>' : ' t="inlineStr"><is><t>' + v + '</t></is>') + '</c>'
  }).join("") + '</row>').join("")
  const bytes = book.patch(new Map([
    [main, Buffer.from(book.text(main).replace('name="Sheet1"', 'name="Financials"'))],
    [sheet, Buffer.from(book.text(sheet).replace('ref="A1"', 'ref="A1:M2"').replace(/<sheetData>.*<\/sheetData>/,
      "<sheetData>" + xml + "</sheetData>"))],
  ]), [main, sheet])
  const saved = await ingestArtifact(principal, { bytes, origin: "manual_upload", title: "Financials.xlsx",
    documentId: previous?.documentId, parentVersionId: previous?.version.id, expectedHead: previous?.version.id })
  const cell = saved.ir.nodes.find(n => n.id === "cell:1!C2")!
  await bindArtifact(principal, saved.documentId, { versionId: saved.version.id, anchorId: cell.id, anchorHash: cell.hash,
    targetKind: "canonical_entity", targetId: root.entityId, targetEntityType: root.entityType })
  return { ...saved, bytes }
}

try {
  Object.assign(process.env, { NODE_ENV: "test", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", DATABASE_URL: cluster.url("finnor","finnor_app") })
  await cluster.start()
  await cluster.createDatabase()
  await migrate(cluster.url())
  await admin.connect()
  await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD '" + fixturePassword + "'")
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES ($1,'Review')", [tenant])
  for (const person of [actor, peer]) await admin.query(
    "INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$2,$3,'owner','active','Viewer')",
    [person, tenant, person + "@test.invalid"])
  await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: actor, sourceSystem: "test:signed-review" })
  await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Company','other')", [root.entityId,tenant,randomUUID()])
  await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Review')", [role,tenant,randomUUID()])
  await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenant,actor,role])
  await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)",[tenant,role])
  const signed = await browserHttpFixture(admin, tenant, actor, peer)
  try {
    // Load the real handler after the signed fixture configures auth. Keep the
    // cold TS module graph inside the job budget, outside the HTTP deadline.
    await import("../../apps/api/app/api/actions/route.ts")
    const base = await publish(0)
    const intake = await signed.request("actions", {
      instruction: "Identify conflicting financial figures across this company's documents. Show both values and their sources.",
      channel: "text", idempotencyKey: randomUUID(), activeContext: {
        version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
        businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
      },
    })
    assert.equal(intake.status, 201)
    const path = "works/" + intake.body.workId
    const date = "2025-12-31T00:00:00.000Z"
    const query = { view: "financial-evidence", metric: "DueNow", basis: JSON.stringify({ ...root, periodStart: date,
      periodEnd: date, unit: "currency", currencyCode: "USD", frequency: "instant", calendar: "GREGORIAN",
      consolidation: "STANDALONE", instrument: "payables", scale: "1", sign: "AS_RECORDED" }) }
    const read = async () => {
      const response = await signed.readResponse(path, query)
      assert.equal(response.status, 200)
      assert.match(response.headers.get("cache-control")!, /no-store/)
      const { evidence } = await response.json()
      assert.equal(evidence.executable, false)
      assert.equal(evidence.boundary.complete, false)
      assert.equal(evidence.scope.workId, intake.body.workId)
      assert.equal(evidence.facts.length, 1)
      return evidence
    }
    const old = await read()
    assert.equal(old.facts[0].value, "0")
    assert.equal(old.reviewState, "as_reviewed")
    const changed = await publish(3, base)
    const current = await read()
    assert.equal(current.reviewedDigest, old.reviewedDigest)
    assert.equal(current.reviewState, "superseded")
    assert.equal(current.facts[0].versionId, changed.version.id)
    assert.equal(current.facts[0].value, "3")
    async function refusal(response: Response, status: number) {
      await response.arrayBuffer()
      assert.equal(response.status, status)
    }
    await refusal(await signed.readResponse(path, { ...query, complete: "true" }), 400)
    await refusal(await signed.readResponse(path, query, "other"), 404)
    const document = "documents/" + base.documentId
    const exact = { versionId: base.version.id }
    const response = await signed.readResponse(document, exact)
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), base.bytes)
    const pin = { ...exact, view: "version-access" }
    assert.equal((await (await signed.readResponse(document, pin)).json()).sha256, base.version.byte_sha256)
    await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenant, actor])
    await refusal(await signed.readResponse(document, pin), 403)
    await refusal(await signed.readResponse(path, query), 403)
    console.log(JSON.stringify({ signedRead: "pass", sameWork: true, amendment: [0, 3], historicalBytes: "exact", unsolicitedGrant: 400, foreignWork: 404, suspended: 403 }))
  } finally { await signed.close() }
} finally {
  // The .mts driver and the CommonJS API routes under tsx may own
  // distinct instances of @finnor/db. Drain both before stopping Postgres.
  try {
    const routes = createRequire(import.meta.url)("@finnor/db") as typeof import("@finnor/db")
    const shutdowns = new Set([closePool, routes.closePool])
    const results = await Promise.allSettled([admin.end(), ...Array.from(shutdowns, close => close())])
    for (const result of results) if (result.status === "rejected") throw result.reason
  } finally {
    await cluster.stop()
    await rm(temp, { recursive: true, force: true })
  }
}
console.log("Signed review fixture closed")
