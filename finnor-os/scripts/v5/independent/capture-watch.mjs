// Run against the candidate, never in the offline reader. Only draft text
// uses a disposable transport; admission, storage and replay use the HTTP routes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(git("status", "--porcelain"), "");
const revision = git("rev-parse", "HEAD");
const load = (path) => import(pathToFileURL(resolve(path)).href);
const { createNativeOwnerDatabase } = await load("scripts/s7/native-owner-database.mjs");
const db = await createNativeOwnerDatabase();
const { admin } = db;
try {
  const { browserHttpFixture } = await load("scripts/v2/browser-http-fixture.mts");
  const { configureTenantVertical } = await load("packages/db/index.ts");
  const { registerProvider } = await load("packages/orchestration/src/index.ts");
  const { createDeal } = await load("packages/private-equity/src/index.ts");
  const tenantId = randomUUID(), actor = randomUUID(), peer = randomUUID(), company = randomUUID();
  await admin.query("SET app.test_vertical_mode='explicit'");
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Watch rehearsal')",
    [tenantId, randomUUID()]);
  await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status)
    VALUES($1,$3,$4,'owner','active'),($2,$3,$5,'owner','active')`,
    [actor, peer, tenantId, actor + "@watch.invalid", peer + "@watch.invalid"]);
  await configureTenantVertical({tenantId, verticalKey: "private_equity", expectedVersion: 0,
    createdBy: actor, sourceSystem: "disposable:watch"});
  await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
    VALUES($1,$2,$3,'Watch target','other')`, [company, tenantId, company]);
  const auth = {tenantId, userId: actor, employeeId: actor, role: "owner"};
  const deal = await createDeal({auth}, {name: "Watch rehearsal", targetOrganizationId: company,
    dealLeadEmployeeId: actor, signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86400000)});
  const provider = "watch-" + randomUUID();
  process.env.LLM_PROVIDER_ANSWER_TEXT = provider;
  const draft = () => ({name: provider, contextWindowTokens: 131072,
    async complete() { return "Draft: the waiver is pending confirmation."; }});
  registerProvider(provider, draft);
  // The HTTP app loads the provider registry through CommonJS.
  createRequire(import.meta.url)(resolve("packages/tools/src/llm.ts")).registerProvider(provider, draft);
  const http = await browserHttpFixture(admin, tenantId, actor, peer);
  try {
    assert.equal(process.env.AUTH_DEV_BYPASS, "0");
    const cases = [];
    for (const [clause, timezone] of [
      ["Watch the waiver", "Asia/Kolkata"],
      ["Watch the waiver until  Thursday  ", "Asia/Kolkata"],
      ["Watch the waiver until Monday", "America/New_York"],
      ["Watch the waiver until tomorrow", "Asia/Kolkata"],
      ["Watch the waiver until Friday or Saturday", "Asia/Kolkata"],
      ["Watch the waiver until Thursday until Friday", "Asia/Kolkata"],
    ]) {
      const instruction = clause + ". Draft the bank update now. Don’t send.";
      const input = {instruction, channel: "text", idempotencyKey: randomUUID(),
        activeContext: {version: 1, capturedAt: new Date().toISOString(), source: "text",
          businessRoot: {entityType: "pe_deal", entityId: deal.row.id},
          timeContext: {timezone}, selectedEntities: [], excludedEntities: [], filters: [],
          surface: {id: "home", spatialState: "canvas", route: "/centropy"}}};
      const submit = async () => {
        const {status, body} = await http.request("actions", input);
        return {status, thread: body.threadId, instruction: body.instructionId,
          readOnly: body.answer?.readOnly, planned: body.planned, watch: body.watch};
      };
      const first = await submit(), retry = await submit();
      const thread = "threads/" + first.thread;
      const reopened = await http.read(thread);
      const last = reopened.body.messages?.at(-1);
      const denied = (await http.read(thread, "other")).status;
      cases.push({instruction, timezone, first, retry, denied, reopened: {
        status: reopened.status, work: last?.workId, watch: last?.watch, refs: last?.outcomeRefs}});
    }
    const rows = async sql => (await admin.query(sql)).rows;
    const messages = await rows(`SELECT tenant_id,owner_employee_id,thread_id,instruction_id,original_text,created_at
      FROM finnor_os.employee_conversation_messages WHERE role='user' ORDER BY created_at`);
    const works = await rows(`SELECT w.id,w.tenant_id,w.created_by,w.current_owner_id,w.idempotency_key,
        l.id AS loop,l.created_by AS creator,l.max_actions,l.objective,l.created_at,l.deadline_at,l.state
      FROM finnor_os.works w LEFT JOIN finnor_os.work_objective_loops l
        ON (l.tenant_id,l.work_id)=(w.tenant_id,w.id) ORDER BY w.created_at`);
    const jobs = await rows(`SELECT tenant_id,status,payload->>'objectiveLoopId' AS loop
      FROM finnor_os.jobs WHERE payload ? 'objectiveLoopId'`);
    const [counts] = await rows(`SELECT
      (SELECT count(*)::int FROM finnor_os.domain_actions) AS actions,
      (SELECT count(*)::int FROM finnor_os.business_effects) AS effects,
      (SELECT count(*)::int FROM finnor_os.s7_economic_records
        WHERE body->'payload'->>'entryKind'='ACCOUNTING_LINE') AS postings,
      (SELECT count(*)::int FROM finnor_os.provider_invocations) AS invocations,
      (SELECT count(*)::int FROM finnor_os.work_objective_loops) AS loops`);
    assert.equal(git("rev-parse", "HEAD"), revision);
    assert.equal(git("status", "--porcelain"), "");
    console.log(JSON.stringify({revision, tenantId, actor, peer, cases, messages, works, jobs, counts}));
  } finally {
    await http.close();
  }
} finally {
  await db.stop();
}
