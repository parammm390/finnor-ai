/** Adds an inspection-only Investigation to the existing disposable Atlas fixture. */
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const backend = resolve(process.env.CENTROPY_ROUTE_BACKEND_ROOT ?? "finnor-os")
const require = createRequire(join(backend, "package.json"))
const pg = require("pg")
const {
  appendEmployeeConversationMessage, closePool, createEmployeeConversationThread,
  transitionWork, updateEmployeeConversationThreadContext,
} = await import(pathToFileURL(join(backend, "packages/db/index.ts")).href)
const { assertDisposableDatabaseTarget } = await import(pathToFileURL(join(backend, "packages/db/production-target-guard.ts")).href)

const [stateFile, outputFile] = process.argv.slice(2)
assert(stateFile && outputFile, "Supply private Auth environment and output fixture paths")
const env = JSON.parse(await readFile(stateFile, "utf8"))
assertDisposableDatabaseTarget(env.DATABASE_URL, "Route startup inspection fixture")
assert(!process.env.AUTH_DEV_BYPASS, "The benchmark requires verified signed authentication")
const admin = new pg.Client({ connectionString: env.DATABASE_URL })
await admin.connect()
try {
  const tenantId = "00000000-0000-4000-8000-000000000001"
  const dealId = "90000000-0000-4000-8000-000000000001"
  const workId = "90000000-0000-4000-8000-000000000015"
  const owner = (await admin.query("SELECT id FROM finnor_os.users WHERE tenant_id=$1 AND email=$2", [tenantId, env.TEST_OWNER_EMAIL])).rows[0]
  assert(owner, "Seed the canonical Atlas fixture first")
  const appUrl = new URL(env.DATABASE_URL)
  appUrl.username = "finnor_app"; appUrl.password = "finnor_app"
  process.env.DATABASE_URL = appUrl.toString()
  const thread = await createEmployeeConversationThread({ tenantId, ownerEmployeeId: owner.id, title: "Atlas route inspection", workId })
  await appendEmployeeConversationMessage({ tenantId, ownerEmployeeId: owner.id, threadId: thread.id,
    role: "user", channel: "text", originalText: "Inspect the recorded Atlas decision and its evidence.",
    workId, idempotencyKey: "route-startup:inspection-question" })
  await appendEmployeeConversationMessage({ tenantId, ownerEmployeeId: owner.id, threadId: thread.id,
    role: "assistant", channel: "text", originalText: "The authored Atlas fixture is ready for inspection. Its recorded sources, Work and causal relationships are available in Canvas.",
    workId, idempotencyKey: "route-startup:inspection-answer" })
  await updateEmployeeConversationThreadContext({ tenantId, ownerEmployeeId: owner.id, threadId: thread.id,
    activeWorkId: workId, activeReferences: [{ entityType: "pe_deal", entityId: dealId }] })
  const evidence = (await admin.query(`SELECT id,source_id AS "sourceId",version_number AS "versionNumber",content_hash AS "contentHash",as_of AS "asOf"
    FROM finnor_os.evidence_source_versions WHERE tenant_id=$1 ORDER BY created_at,id LIMIT 1`, [tenantId])).rows[0]
  assert(evidence, "Atlas must contain the existing exact exhibit version")
  const existing = (await admin.query("SELECT 1 FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2 AND event_type='evidence_version_cited'", [tenantId, workId])).rows.length
  if (!existing) await transitionWork(tenantId, workId, "completed", "evidence_version_cited", { ...evidence, asOf: new Date(evidence.asOf).toISOString() })

  // A second real Auth identity makes session isolation observable. It starts
  // with no private Investigation and no assigned Work in the canonical tenant.
  const participantId = randomUUID()
  const participantEmail = `route-participant-${participantId}@verification.invalid`
  const participantPassword = randomBytes(32).toString("base64url")
  const created = await fetch(env.SUPABASE_URL + "/auth/v1/admin/users", {
    method: "POST", headers: { authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
      apikey: env.SUPABASE_ANON_KEY, "content-type": "application/json" },
    body: JSON.stringify({ email: participantEmail, password: participantPassword, email_confirm: true }),
  })
  assert.equal(created.status, 200, "Create the real disposable participant identity")
  await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
    VALUES($1,$2,$3,'participant','active','Route inspection participant')`, [participantId, tenantId, participantEmail])
  const fixture = { schema: "centropy.route-startup-fixture/v1", authored: true,
    qualification: "Existing canonical Atlas fixture and real local Supabase Auth; no live customer or provider execution",
    backendCommit: process.env.CENTROPY_ROUTE_BACKEND_COMMIT,
    backendMode: process.env.CENTROPY_ROUTE_API_MODE,
    tenantId, ownerId: owner.id, participantId, dealId, workId, threadId: thread.id,
    evidence: { ...evidence, asOf: new Date(evidence.asOf).toISOString() },
    ownerEmail: env.TEST_OWNER_EMAIL, ownerPassword: env.TEST_OWNER_PASSWORD,
    participantEmail, participantPassword, authOrigin: env.SUPABASE_URL,
    authEnvFile: stateFile, frontendOrigin: "http://127.0.0.1:3001", apiOrigin: "http://127.0.0.1:3101",
    urls: { desk: "/centropy/desk", investigation: `/centropy/investigations/${thread.id}`,
      world: `/centropy/deals/${dealId}/overview?threadId=${thread.id}` },
  }
  await writeFile(outputFile, JSON.stringify(fixture, null, 2) + "\n", { mode: 0o600, flag: "wx" })
  console.log(JSON.stringify({ status: "READY", tenantId, ownerId: owner.id, participantId, dealId, workId, threadId: thread.id, fixtureFile: outputFile }))
} finally { await closePool(); await admin.end() }
