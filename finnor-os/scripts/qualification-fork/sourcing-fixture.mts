import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { sourcingIndicationWorkbook } from "../../tests/artifact-corpus/sourcing-indication";
import { digest, epoch, origin, setClock } from "./checkpoint.mjs";
import { sendRecorded, wire, type RecordedRequest, type WireRequest } from "./recorded-io.mjs";
import type { startRuntime, Transport } from "./runtime.mjs";

type Runtime = Awaited<ReturnType<typeof startRuntime>>;
export const originalDeadline = epoch + 60000;
export const providerTermsDeadline = epoch + 7200000;
export const indication = "4800000";

async function until(condition: () => Promise<boolean>, worker: Runtime, description: string) {
  for (let tries = 0; tries < 20; tries++) {
    if (await condition()) return;
    if (!await worker.call<boolean>("tick")) break;
  }
  assert(await condition(), description);
}

export async function registerFixture(admin: pg.Client, api: Runtime, worker: Runtime, transport: Transport) {
  const { closePool, configureTenantVertical, DOCUMENT_SOURCE_REVISION_EVENT } = await import("@finnor/db");
  const { createFund } = await import("../../packages/private-equity/src/digital-twin");
  const { ingestArtifact } = await import("../../packages/artifacts/src/service");
  const { createDefaultPluginRegistry } = await import("../../packages/orchestration/src/plugin-registry");
  const { configureAgentProfile } = await import("../../packages/orchestration/src/workforce-runtime");
  const { tenant, owner, peer, apiPort, providerPort } = transport;
  const role = randomUUID(), fund = randomUUID(), integration = randomUUID();
  const actor = { tenantId: tenant, userId: owner, employeeId: owner, role: "owner" as const };
  const title = "TEST sourcing indication.xlsx";
  const deadline = new Date(providerTermsDeadline).toISOString();
  const incumbent = sourcingIndicationWorkbook(["synthetic-target-a", "USD", "4500000", "5000000", "no", "none", deadline, "30"]);
  const revised = sourcingIndicationWorkbook(["synthetic-target-a", "USD", indication, "5000000", "yes", "asserted_by_counterparty", deadline, "45"]);

  await admin.query("SET app.test_vertical_mode='explicit'");
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Disposable sourcing qualification')", [tenant, tenant]);
  await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES
    ($1,$3,$4,'owner','active'),($2,$3,$5,'participant','active')`,
  [owner, peer, tenant, ...transport.users.map(user => user.email)]);
  await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'source-authority','Sourcing fixture authority')", [role, tenant]);
  await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
    VALUES($1,$2,$3,'{"kind":"tenant"}')`, [tenant, owner, role]);
  await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
    VALUES($1,$2,'*','*','allow','high',false)`, [tenant, role]);
  await admin.query(`INSERT INTO finnor_os.tenant_integrations(id,tenant_id,capability,binding,mode,config)
    VALUES($1,$2,'crm','sourcing_indication_test','emulator',$3::jsonb)`,
  [integration, tenant, JSON.stringify({ origin: origin(providerPort) })]);

  try {
    await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0,
      createdBy: owner, sourceSystem: "qualification:sourcing" });
    await createFund({ auth: actor }, { id: fund, name: "Disposable qualifying fund", baseCurrency: "USD", vintageYear: 2026 });
    await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
      key: "source-wait", name: "Source wait worker", actor,
      capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" }],
      autonomyLimits: { maxActions: 1, maxQueries: 1, maxReplans: 2, maxPlannerCalls: 3, maxWallClockMs: 60000 },
    });
    const source = await ingestArtifact(actor, { title, bytes: incumbent, origin: "manual_upload" });
    await worker.call("heartbeat");
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await admin.query("SELECT 1 FROM finnor_os.service_release_heartbeats WHERE service='worker'")).rowCount) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const authorization = api.authorization!;
    const call = (id: string, target: string, body: unknown, principal = authorization.actor) =>
      sendRecorded(apiPort, { id, at: Date.now(), request: wire("POST", apiPort, target, JSON.stringify(body), principal) });
    const save = await call("work-save", "/api/objectives", {
      objective: "Decide whether to submit an indication for this sourcing opportunity when its terms change.",
      channel: "text", instructionId: randomUUID(), idempotencyKey: "qualification:registered-work-save",
      activeContext: {
        version: 1, capturedAt: new Date().toISOString(), source: "text",
        selectedEntities: [{ entityType: "pe_fund", entityId: fund }], excludedEntities: [],
        surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
      },
      budgets: { maxSteps: 8, maxActions: 1, deadlineAt: new Date(originalDeadline).toISOString() },
      successCondition: {
        version: 1, source: "explicit", mode: "all", documentDecisionKind: "sourcing",
        statement: "A terms revision is necessary but independent verification is required.",
        criteria: [
          { kind: "matched_wait", minimumCount: 1, eventType: DOCUMENT_SOURCE_REVISION_EVENT },
          { kind: "manual_verification", reason: "An independently verified rollout decision is required; source arrival alone is not a business result." },
        ],
      },
    });
    assert.equal(save.status, 202, JSON.stringify(save.body));
    const { workId, objectiveLoopId, workInputId } = save.body.objective as Record<string, string>;
    assert(workId && objectiveLoopId && workInputId);
    await worker.call("registration", { workId, documentId: source.documentId });
    const waits = () => admin.query(`SELECT id,status,matched_event_id FROM finnor_os.work_event_waits
      WHERE tenant_id=$1 AND work_id=$2 AND expected_event_type=$3`, [tenant, workId, DOCUMENT_SOURCE_REVISION_EVENT]);
    await setClock(epoch + 100);
    await until(async () => (await waits()).rows.some(row => row.status === "waiting"), worker, "Original Work never waited on its registered source");
    const before = (await waits()).rows[0];
    await setClock(epoch + 200);
    const revision = await ingestArtifact(actor, {
      title, bytes: revised, origin: "manual_upload", documentId: source.documentId,
      parentVersionId: source.version.id, expectedHead: source.version.id,
    });
    const duplicate = await ingestArtifact(actor, {
      title, bytes: revised, origin: "manual_upload", documentId: source.documentId,
      parentVersionId: source.version.id, expectedHead: revision.version.id,
    });
    assert.equal(duplicate.version.id, revision.version.id);
    const [after] = (await waits()).rows;
    assert.equal(after.id, before.id);
    assert.equal(after.status, "satisfied");
    assert(after.matched_event_id);
    const effects = () => admin.query(`SELECT e.id, e.domain_action_id, e.semantic_hash, e.effect, e.status
      FROM finnor_os.business_effects e JOIN finnor_os.domain_actions a
       ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
      WHERE a.tenant_id=$1 AND a.work_id=$2 AND a.action_type='submit_sourcing_indication'`, [tenant, workId]);
    await setClock(epoch + 300);
    await until(async () => (await effects()).rowCount === 1, worker, "Original source revision never staged its effect");
    const [effect] = (await effects()).rows;
    const plans = (await admin.query(`SELECT id,revision,planning_snapshot FROM finnor_os.work_plan_revisions
      WHERE tenant_id=$1 AND work_id=$2 ORDER BY revision`, [tenant, workId])).rows;
    assert.equal(plans.length, 2);
    const plan = plans[1]!;
    const decision = plan.planning_snapshot.sourcingDecision;
    assert.match(decision.digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(decision.eventId, after.matched_event_id);
    assert.equal(decision.incumbentPlanRevisionId, plans[0]!.id);
    assert.equal(decision.latestSafeDate, new Date(providerTermsDeadline - 2700000).toISOString());
    assert.equal(decision.exclusivity.status, "evidence_hold");
    assert.equal(decision.screen.revised.terms.indicated_enterprise_value_minor, indication);
    const signedLoi = revision.ir.nodes.find(node => node.id === "cell:1!B6");
    assert.equal(signedLoi?.data.value, "yes");
    assert.deepEqual(decision.screen.revised.citations.signed_loi, {
      documentId: source.documentId, versionId: revision.version.id, byteSha256: digest(revised),
      anchorId: "cell:1!B6", labelAnchorId: "cell:1!A6", anchorHash: signedLoi!.hash,
    });
    assert.equal(plan.planning_snapshot.canonicalVersions.find((entry: { sourceRef: string }) =>
      entry.sourceRef === "objective.sourcing_indication")?.versionHash, decision.digest);
    assert.equal(effect.effect.delta.values.versionId, revision.version.id);
    assert.equal(effect.effect.delta.values.decisionDigest, decision.digest);
    assert.equal(effect.effect.reversibility.classification, "unknown_provider_dependent");
    assert.equal(effect.effect.reversibility.compensationCapability, null);
    assert.equal(effect.effect.uncertainty.unknownOutcome, "reconcile_before_retry");

    const confirmPath = `/api/actions/${effect.domain_action_id}/confirm`;
    await setClock(epoch + 400);
    const wrongHash = await call("wrong-hash", confirmPath, { typedConfirmation: true, expectedEffectHash: "0".repeat(64) });
    assert.equal(wrongHash.status, 409, JSON.stringify(wrongHash.body));
    const missingTyped = await call("missing-typing", confirmPath, { expectedEffectHash: effect.semantic_hash });
    assert([403, 409].includes(missingTyped.status), JSON.stringify(missingTyped.body));
    const denied = await call("non-owner", confirmPath, { typedConfirmation: true, expectedEffectHash: effect.semantic_hash }, authorization.other);
    assert.equal(denied.status, 404, JSON.stringify(denied.body));
    assert.equal((await effects()).rows[0].status, "compiled");
    const approved = await call("exact-approval", confirmPath, { typedConfirmation: true, expectedEffectHash: effect.semantic_hash });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const stepId = approved.body.result.output.workflowStepId as string;
    assert(stepId && approved.body.result.output.authorized === true);
    const originalAuthority = (await admin.query(`SELECT c.id,c.authority_decision_id,c.authority_revision,c.requested_by,
      c.authorized_effect_hash,c.authorized_at,c.policy_id,c.policy_version FROM finnor_os.commands c
      WHERE c.tenant_id=$1 AND c.business_effect_id=$2`, [tenant, effect.id])).rows[0];
    assert.equal(originalAuthority.authorized_effect_hash, effect.semantic_hash);
    assert.equal(originalAuthority.requested_by, owner);
    assert(originalAuthority.authority_decision_id);
    const providerBody = {
      effectId: effect.id as string, effectHash: effect.semantic_hash as string, decisionDigest: decision.digest as string,
      opportunityId: "synthetic-target-a", currency: "USD", indicatedValueMinor: indication,
      indication: "non_binding_test_only", exclusivity: "evidence_hold",
    };
    const recorded = await api.call<WireRequest[]>("recorded");
    assert.equal(recorded.length, 5);
    const apiSave: RecordedRequest = { id: "duplicate-work-save", at: epoch + 500, request: recorded[0]! };
    return {
      workId, workInputId, objectiveLoopId, tenant, owner, effectId: providerBody.effectId,
      actionId: effect.domain_action_id as string, stepId, effectHash: providerBody.effectHash,
      authorization, originalAuthority, apiSave, recorded,
      source: { document: source.documentId, incumbent: source.version.id, revision: revision.version.id, signedLoiAnchorHash: signedLoi!.hash,
        incumbentSha256: digest(incumbent), revisedSha256: digest(revised),
        bytes: [incumbent.toString("base64"), revised.toString("base64")],
        plan: plan.id, decision: decision.digest, wakeEvent: after.matched_event_id },
      expected: { receipt: { ...providerBody, status: "received" }, providerBody,
        originalDeadline: new Date(originalDeadline).toISOString(), actionBudget: 1 },
    };
  } finally {
    await closePool();
  }
}

export type Fixture = Awaited<ReturnType<typeof registerFixture>>;
