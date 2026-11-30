import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { closePool, DOCUMENT_SOURCE_REVISION_EVENT, getPool, withTenant } from "@finnor/db";
import { appendDocumentVersion, createDocument } from "@finnor/data-platform";
import { createDeal, type PeMutationContext } from "@finnor/private-equity";
import type { DiligenceAssertion } from "@finnor/shared-types";
import { DELEGATED_DILIGENCE_FINDING_EVENT } from "../../packages/private-equity/src/primary-diligence/decision";
import { readWorkerFleetReadiness } from "../../apps/api/lib/worker-readiness";
import { createWorker } from "../../apps/worker/src/index";
import { startHeartbeat } from "../../apps/worker/src/heartbeat";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { createDefaultPluginRegistry } from "../../packages/orchestration/src/plugin-registry";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { browserHttpFixture } from "./browser-http-fixture.mts";

export async function prepareEarningsDelegation(admin: pg.Client, workerUrl: string, ctx: PeMutationContext, other: string, company: string) {
  const { tenantId, userId: actor } = ctx.auth, roleId = randomUUID();
  await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Disposable diligence reviewer')", [roleId, tenantId, "diligence-" + roleId]);
  await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}'::jsonb)", [tenantId, actor, roleId]);
  await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)", [tenantId, roleId]);
  await configureAgentProfile(tenantId, createDefaultPluginRegistry(), {
    key: "test-diligence-review", name: "Disposable diligence reviewer", actor: ctx.auth,
    capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" }],
    autonomyLimits: { maxActions: 1, maxQueries: 1, maxReplans: 2, maxPlannerCalls: 3, maxWallClockMs: 120000 },
  });
  const deal = await createDeal(ctx, { targetOrganizationId: company, name: "Disposable diligence Deal", dealLeadEmployeeId: actor,
    signedLoiAt: new Date("2026-09-01"), targetClosingAt: new Date("2026-12-31") });
  const root = { entityType: "pe_deal" as const, entityId: String(deal.row.id) };
  return { root, delegate: (input: DiligenceAssertion, maxActions: number, findingBeforeWait = false, deadlineMs = 300000) =>
    delegateEarnings(admin, workerUrl, ctx, other, input, root.entityId, randomUUID(), maxActions, findingBeforeWait, deadlineMs) };
}

async function delegateEarnings(admin: pg.Client, workerUrl: string, ctx: PeMutationContext, other: string, input: DiligenceAssertion, dealId: string, roleId: string, maxActions: number, findingBeforeWait: boolean, deadlineMs: number) {
  const { tenantId, userId: actor } = ctx.auth;
  const { documentId } = await withTenant(tenantId, db => createDocument(db, {
    tenantId, kind: "json", title: "Reported earnings revision", provenance: { createdBy: actor, sourceSystem: "manual_upload" },
  }), actor);
  const amended = { ...input, revision: 2 };
  const incumbent = { ...amended, revision: 1, amountOrState: { kind: "EXACT", quantity: { numerator: "75000001", denominator: "2" } } };
  const append = (assertion: unknown, prior: string | null) => withTenant(tenantId, db => appendDocumentVersion(db, {
    tenantId, documentId, bytes: Buffer.from(JSON.stringify({ schema: "finnor.reported-diligence-earnings.v1", assertion })),
    format: "unknown", mediaType: "application/json", origin: "manual_upload", actor, parentVersionId: prior ?? undefined,
    head: { kind: "current", key: "default", expectedVersionId: prior },
  }), actor);
  const original = await append(incumbent, null);
  const waitFor = { eventType: DOCUMENT_SOURCE_REVISION_EVENT, resource: { type: "document", id: documentId }, applicationRef: "current:default" };
  const provider = "diligence-plan-" + roleId, priorProvider = process.env.LLM_PROVIDER_PLANNING_TEXT, applicationUrl = process.env.DATABASE_URL!;
  registerProvider(provider, () => ({ name: provider, contextWindowTokens: 131072, async complete(options) {
    const { goal } = JSON.parse(options.user) as { goal: { criteria: Array<{ id: string }> } };
    return JSON.stringify({ candidates: [{ version: 1, candidateKey: "diligence-await-source", nodes: [
      { key: "source_revision", kind: "wait", waitFor, supports: goal.criteria.map(c => c.id) },
      ...goal.criteria.map((c, i) => ({ key: "check_" + i, kind: "check", criterionId: c.id, dependsOn: ["source_revision"] })),
    ] }] });
  } }));
  const stop = new AbortController(), beat = startHeartbeat(1000, stop.signal);
  const session = await browserHttpFixture(admin, tenantId, actor, other);
  let admitted;
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      const fleet = await readWorkerFleetReadiness();
      if (fleet.legacyCompatibleWorkers || fleet.computeReady) break;
      await new Promise(yes => setTimeout(yes, 50));
    }
    admitted = await session.request("objectives", {
      objective: "Compare reported earnings under the registered definition and obtain independent ledger evidence.",
      channel: "text", idempotencyKey: "diligence:" + roleId, activeContext: {
        version: 1, capturedAt: new Date().toISOString(), source: "text", surface: { id: "world", route: "/centropy", spatialState: "detail" },
        selectedEntities: [{ entityType: "pe_deal", entityId: dealId }], excludedEntities: [], filters: [],
      },
      budgets: { maxSteps: 8, maxActions, deadlineAt: new Date(Date.now() + deadlineMs).toISOString() },
      successCondition: { version: 1, source: "explicit", mode: "all", statement: "Source arrival cannot verify earnings.",
        criteria: [{ kind: "delegated_diligence_finding" }] },
    });
  } finally { await session.close(); await beat.markDraining(); stop.abort(); }
  assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
  const { workId, objectiveLoopId } = admitted.body.objective;
  try {
    await closePool(); process.env.DATABASE_URL = workerUrl; process.env.LLM_PROVIDER_PLANNING_TEXT = provider;
    const role = (await getPool().query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
    assert.deepEqual(role, { current_user: "finnor_worker", rolsuper: false, rolbypassrls: false });
    const queue = createWorker();
    const tick = async () => {
      await admin.query("UPDATE finnor_os.jobs SET priority=10000 WHERE tenant_id=$1 AND payload->>'workId'=$2 AND status='queued' AND run_at<=now()", [tenantId, workId]);
      return queue.tick();
    };
    const waiting = async () => (await admin.query("SELECT 1 FROM finnor_os.work_event_waits WHERE tenant_id=$1 AND work_id=$2 AND status='waiting'", [tenantId, workId])).rowCount;
    for (let i = 0; i < 12 && !await waiting(); i++) if (!await tick()) break;
    assert(await waiting(), "DILIGENCE_SOURCE_WAIT_NOT_DURABLE");
    const revised = await append(amended, original.id);
    const plans = async () => (await admin.query("SELECT id,work_input_id,objective_loop_id,status,planning_snapshot->'diligenceDecision' AS decision FROM finnor_os.work_plan_revisions WHERE tenant_id=$1 AND work_id=$2 ORDER BY revision", [tenantId, workId])).rows;
    for (let i = 0; i < 12 && (await plans()).length < 2; i++) if (!await tick()) break;
    const [before, after] = await plans();
    assert.equal(before?.status, "superseded");
    assert.equal(after?.status, "active");
    assert.equal(after.objective_loop_id, objectiveLoopId);
    assert.equal(after.decision?.evidenceGap?.kind, "primary_earnings_source_required");
    assert.equal(after.decision?.sourceByteSha256, revised.byte_sha256);
    assert.deepEqual(after.decision?.calculation?.difference, { numerator: (37000000n * 2n - 75000001n).toString(), denominator: "2" });
    const pendingFinding = async () => (await admin.query(
      "SELECT id FROM finnor_os.work_event_waits WHERE tenant_id=$1 AND objective_loop_id=$2 AND plan_revision_id=$3 AND status='waiting' AND expected_event_type=$4",
      [tenantId, objectiveLoopId, after.id, DELEGATED_DILIGENCE_FINDING_EVENT],
    )).rows[0];
    if (!findingBeforeWait) for (let i = 0; i < 12 && !await pendingFinding(); i++) if (!await tick()) break;
    const findingWaitRow = await pendingFinding();
    assert.equal(Boolean(findingWaitRow), !findingBeforeWait, "UNEXPECTED_DILIGENCE_FINDING_WAIT_STATE");
    return { role, workId, objectiveLoopId, incumbent, amended, before, after, original, revised, append };
  } finally {
    await closePool(); process.env.DATABASE_URL = applicationUrl;
    if (priorProvider === undefined) delete process.env.LLM_PROVIDER_PLANNING_TEXT;
    else process.env.LLM_PROVIDER_PLANNING_TEXT = priorProvider;
  }
}
