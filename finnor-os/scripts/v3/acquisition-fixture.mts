import assert from "node:assert/strict";
import { randomUUID, sign, type KeyObject } from "node:crypto";
import type { Client } from "pg";
import { appendDocumentVersion, createDocument } from "@finnor/data-platform";
import { closePool, DOCUMENT_SOURCE_REVISION_EVENT, getPool, withTenant } from "@finnor/db";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { createDefaultPluginRegistry } from "../../packages/orchestration/src/plugin-registry";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { closingCanonical, closingDigest } from "../../packages/private-equity/src/closing/compiler";

export async function admitWithWorkerHeartbeat<T>(workerUrl: string, admit: () => Promise<T>) {
  const priorUrl = process.env.DATABASE_URL;
  const { startHeartbeat } = await import("../../apps/worker/src/heartbeat");
  const { readWorkerFleetReadiness } = await import("../../apps/api/lib/worker-readiness");
  const stop = new AbortController();
  await closePool();
  process.env.DATABASE_URL = workerUrl;
  const heartbeat = startHeartbeat(30_000, stop.signal);
  try {
    for (let i = 0; i < 40; i++) {
      const fleet = await readWorkerFleetReadiness();
      if (fleet.legacyCompatibleWorkers || fleet.computeReady) return await admit();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error("Installed restricted worker is not ready for signed acquisition intake");
  } finally {
    await heartbeat.markDraining();
    stop.abort();
    await closePool();
    if (priorUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorUrl;
  }
}

export async function prepareAcquisitionSource(input: {
  admin: Client; tenant: string; principal: string; deal: string; buyer: string; profileId: string;
  profileDigest: string; validUntil: string; counsel: string; lender: string; filingAuthority: string;
  keys: { counsel: KeyObject; lender: KeyObject; filing: KeyObject };
}) {
  const { admin, tenant, principal, deal, buyer, profileId, profileDigest, validUntil, keys } = input;
  const role = randomUUID();
  await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'test-acquisition-source','Test-only acquisition source access')", [role, tenant]);
  await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk) VALUES($1,$2,'query:pe_world_state','*','allow','low')", [tenant, role]);
  await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenant, principal, role]);
  await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
    key: "test-acquisition-source-wait", name: "Test-only acquisition source worker",
    actor: { tenantId: tenant, userId: principal, employeeId: principal, role: "owner" },
    capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" }],
    autonomyLimits: { maxActions: 1, maxQueries: 1, maxReplans: 2, maxPlannerCalls: 3, maxWallClockMs: 60_000 },
  });
  const { documentId } = await withTenant(tenant, db => createDocument(db, { tenantId: tenant, kind: "json",
    title: "Test-only signed acquisition agreement and amendment", provenance: { createdBy: principal, sourceSystem: "manual_upload" } }), principal);
  const append = (value: unknown, previous: string | null) => withTenant(tenant, db => appendDocumentVersion(db, {
    tenantId: tenant, documentId, bytes: Buffer.from(JSON.stringify(value)), format: "unknown", mediaType: "application/json",
    actor: principal, origin: "manual_upload", parentVersionId: previous ?? undefined,
    head: { kind: "current", key: "default", expectedVersionId: previous },
  }), principal);
  const today = new Date().toISOString().slice(0, 10);
  const day = (offset: number) => new Date(Date.parse(today) + offset * 86_400_000).toISOString().slice(0, 10);
  const attest = (suffix: string, kind: string, issuerId: string, actorId: string, key: KeyObject, claims: object) => {
    const body = { schema: "finnor.closing-observation.v1", factId: randomUUID(), tenantId: tenant, transactionId: deal,
      specDigest: profileDigest, approvedTermsRevision: "normalized-acquisition-v1", requirementKey: "acquisition-" + suffix,
      predicateDigest: closingDigest(claims), kind, issuerId, actorId, channel: "disposable-contract",
      professionalScope: kind === "PROFESSIONAL_CONDITION" ? "acquisition-funding" : null,
      observedAt: new Date().toISOString(), validUntil, status: "CONFIRMED", claims, supersedesFactIds: [] };
    return { ...body, signature: sign(null, Buffer.from(closingCanonical(body)), key).toString("base64") };
  };
  const counsel = (suffix: string, claims: object) => attest(suffix, "PROFESSIONAL_CONDITION", "counsel-authority", input.counsel, keys.counsel, claims);
  const basis = { dealId: deal, legalEntityId: buyer, shareClass: "common", currency: "USD", eligibleShares: "100" };
  const agreement = counsel("agreement", { basis, incumbentCloseDate: day(11),
    terms: { baseMinorPerShare: "119999970", dailyIncrementNumerator: "1", dailyIncrementDenominator: "1",
      filingReferenceDate: day(-1), feeStartDate: day(1), feeEndDate: day(61), outsideDate: day(61) } });
  const envelope = { schema: "finnor.acquisition-evidence.v1", profileId, profileDigest, dealId: deal };
  const original = await append({ ...envelope, agreement }, null);
  const amended = (price: string) => ({
    ...envelope,
    amendment: counsel("amendment", { corrects: { id: agreement.factId, digest: agreement.predicateDigest }, replaces: { baseMinorPerShare: price } }),
    filing: attest("filing", "OBSERVABLE_CONDITION", "registry-authority", input.filingAuthority, keys.filing,
      { dealId: deal, initialFilingDate: day(-1) }),
    funding: attest("funding", "FUNDING_AVAILABLE", "receiving-authority", input.lender, keys.lender,
      { basis, maxAggregateMinor: "12000000000" }),
    readiness: counsel("readiness", { dealId: deal, earliestPermittedDate: day(1) }),
  });
  return { documentId, original, append, amended, latestSafeDate: day(10) };
}

export async function driveAcquisitionWake(input: {
  admin: Client; tenant: string; workId: string; objectiveLoopId: string; workerUrl: string;
  source: Awaited<ReturnType<typeof prepareAcquisitionSource>>; advanceHead: () => Promise<{ id: string; byte_sha256: string }>;
}) {
  const priorUrl = process.env.DATABASE_URL;
  const priorProvider = process.env.LLM_PROVIDER_PLANNING_TEXT;
  const { admin, tenant, workId, objectiveLoopId, source } = input;
  const provider = "test-acquisition-wait-" + workId;
  registerProvider(provider, () => ({ name: provider, contextWindowTokens: 131072, async complete(options) {
    const { goal } = JSON.parse(options.user) as { goal: { criteria: { id: string }[] } };
    return JSON.stringify({ candidates: [{ version: 1, candidateKey: "await_acquisition_amendment", nodes: [
      { key: "wait_amendment", kind: "wait", waitFor: { eventType: DOCUMENT_SOURCE_REVISION_EVENT,
        resource: { type: "document", id: source.documentId }, applicationRef: "current:default" },
      supports: goal.criteria.map(c => c.id) },
      ...goal.criteria.map((c, i) => ({ key: `check_${i}`, kind: "check", criterionId: c.id, dependsOn: ["wait_amendment"] })),
    ] }] });
  } }));
  const wait = async () => (await admin.query("SELECT id,status,plan_revision_id FROM finnor_os.work_event_waits WHERE tenant_id=$1 AND work_id=$2 AND objective_loop_id=$3 ORDER BY created_at", [tenant, workId, objectiveLoopId])).rows[0];
  const { createWorker } = await import("../../apps/worker/src/index");
  try {
    await closePool();
    process.env.DATABASE_URL = input.workerUrl;
    process.env.LLM_PROVIDER_PLANNING_TEXT = provider;
    assert.equal((await getPool().query("SELECT current_user")).rows[0].current_user, "finnor_worker");
    const worker = createWorker();
    const tick = async () => {
      await admin.query("UPDATE finnor_os.jobs SET priority=10000 WHERE tenant_id=$1 AND payload->>'workId'=$2 AND status='queued' AND run_at<=now()", [tenant, workId]);
      return worker.tick();
    };
    for (let i = 0; i < 16 && (await wait())?.status !== "waiting"; i++) {
      if (!await tick()) break;
    }
    const waiting = await wait();
    if (waiting?.status !== "waiting") {
      const loop = (await admin.query("SELECT state,reason FROM finnor_os.work_objective_loops WHERE id=$1", [objectiveLoopId])).rows[0];
      const jobs = (await admin.query("SELECT type,status,attempts FROM finnor_os.jobs WHERE tenant_id=$1 AND payload->>'workId'=$2", [tenant, workId])).rows;
      assert.fail("Original Work must be durably waiting for custody: " + JSON.stringify({ loop, jobs }));
    }
    const version = await input.advanceHead();
    assert.equal((await wait()).status, "satisfied");
    for (let i = 0; i < 16; i++) {
      const plan = (await admin.query("SELECT id,planning_snapshot->'acquisitionDecision' AS decision FROM finnor_os.work_plan_revisions WHERE tenant_id=$1 AND work_id=$2 AND status='active'", [tenant, workId])).rows[0];
      if (!plan?.decision) { await tick(); continue; }
      assert.equal(plan.decision.recommendation, "accelerate_subject_to_conditions");
      assert.equal(plan.decision.latestSafeDate, source.latestSafeDate);
      assert.equal(plan.decision.incumbentPlanRevisionId, waiting.plan_revision_id);
      assert.equal(plan.decision.versionId, version.id);
      assert.equal(plan.decision.sourceByteSha256, version.byte_sha256);
      assert.equal(plan.decision.calculation.proposed.aggregateMinor.numerator, "12000000000");
      assert.equal(plan.decision.calculation.proposed.aggregateMinor.denominator, "1");
      return { decision: plan.decision, anchor: { planRevisionId: plan.id, decisionDigest: plan.decision.digest as string,
        documentId: source.documentId, versionId: version.id, byteSha256: version.byte_sha256 } };
    }
    throw Error("Restricted worker did not select the revised acquisition decision");
  } finally {
    await closePool();
    if (priorUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorUrl;
    if (priorProvider === undefined) delete process.env.LLM_PROVIDER_PLANNING_TEXT; else process.env.LLM_PROVIDER_PLANNING_TEXT = priorProvider;
  }
}
