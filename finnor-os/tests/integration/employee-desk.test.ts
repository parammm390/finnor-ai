import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  approvalChains, attachWorkEntityTx, authorityApprovalRequests, authorityApprovalRequestSteps, authorityDecisions,
  closePool, domainActions, evidenceSources, evidenceSourceVersions, tenants, transitionWorkTx, users, withTenant, works,
  employeeRoles, employeeRoleAssignments, roleAuthorityGrants, withTenantTransaction,
} from "@finnor/db";
import { appendEpisode } from "@finnor/memory/episodic";
import { migrate } from "../../packages/db/migrate";
import { GET } from "../../apps/api/app/api/me/desk/route";
import { GET as getWork } from "../../apps/api/app/api/works/[id]/route";
import { employeeDeskEvidenceQuery } from "../../apps/api/lib/employee-desk";

const databaseUrl = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const tenantId = randomUUID(), dealId = randomUUID(), targetId = randomUUID();
const associate = randomUUID(), controller = randomUUID(), peer = randomUUID();
const approver = randomUUID(), reviewerRole = randomUUID();
const diligence = randomUUID(), treasury = randomUUID(), sourceId = randomUUID();
const actionId = randomUUID(), chainId = randomUUID(), decisionId = randomUUID(), requestId = randomUUID();
const exhibit = (versionNumber: number, content: string, asOf: string) => ({
  id: randomUUID(), sourceId, scope: "tenant" as const, tenantId, versionNumber, content,
  contentHash: createHash("sha256").update(content).digest("hex"), asOf: new Date(asOf),
});
const cited = exhibit(1, "Synthetic exhibit: $10m recurring revenue.", "2026-11-01T12:00:00Z");
const amended = exhibit(2, "Synthetic exhibit: $9m recurring revenue.", "2026-11-02T12:00:00Z");
const unrecorded = exhibit(3, "Synthetic exhibit not recorded on Work.", "2026-11-03T12:00:00Z");
const reviewer = "approve:pe_diligence_review";
const affectedDecision = "Review Q3 recurring revenue";
const version = ({ id, versionNumber, contentHash, asOf }: typeof cited) => ({ id, versionNumber, contentHash, asOf: asOf.toISOString() });

function desk(employee: string, query = "") {
  return GET(new Request(`http://localhost/api/me/desk${query}`, {
    headers: { "x-tenant-id": tenantId, "x-user-id": employee, "x-user-role": employee === approver ? "owner" : "participant" },
  }));
}

function exactWork(employee: string, id: string, tenant = tenantId, isOwner = employee === approver) {
  return getWork(new Request(`http://localhost/api/works/${id}?view=desk`, {
    headers: { "x-tenant-id": tenant, "x-user-id": employee, "x-user-role": isOwner ? "owner" : "participant" },
  }), { params: Promise.resolve({ id }) });
}

async function counts() {
  return withTenant(tenantId, async db => (await db.execute(sql`
    SELECT (SELECT count(*)::int FROM works WHERE tenant_id=${tenantId}) AS works,
           (SELECT count(*)::int FROM work_events WHERE tenant_id=${tenantId}) AS events,
           (SELECT count(*)::int FROM work_entity_links WHERE tenant_id=${tenantId}) AS links,
           (SELECT count(*)::int FROM evidence_sources WHERE tenant_id=${tenantId}) AS sources,
           (SELECT count(*)::int FROM evidence_source_versions WHERE tenant_id=${tenantId}) AS versions,
           (SELECT count(*)::int FROM domain_actions WHERE tenant_id=${tenantId}) AS actions,
           (SELECT count(*)::int FROM action_log WHERE tenant_id=${tenantId}) AS action_log,
           (SELECT count(*)::int FROM authority_decisions WHERE tenant_id=${tenantId}) AS decisions,
           (SELECT count(*)::int FROM authority_approval_requests WHERE tenant_id=${tenantId}) AS approvals,
           (SELECT count(*)::int FROM authority_approval_request_steps WHERE tenant_id=${tenantId}) AS approval_steps
  `)).rows[0]);
}

const historyProofPath = process.env.EMPLOYEE_DESK_HISTORY_PROOF_PATH;
const preUpgradeProofPath = process.env.EMPLOYEE_DESK_PRE_UPGRADE_PROOF_PATH;
const p95 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

describe("read-only employee desk pilot", () => {
  let migration: { applied: string[]; milliseconds: number };
  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    vi.stubEnv("AUTH_DEV_BYPASS", "1");
    if (historyProofPath) {
      expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(databaseUrl).hostname);
      vi.stubEnv("RATE_LIMIT_PER_MINUTE", "10000");
    }
    const start = performance.now();
    const applied = await migrate(databaseUrl);
    migration = { applied, milliseconds: performance.now() - start };
    await withTenant(tenantId, async db => {
      await db.execute(sql`SET LOCAL app.test_vertical_mode = 'explicit'`);
      await db.insert(tenants).values({ id: tenantId, name: "Synthetic employee desk" });
      await db.insert(users).values([associate, controller, peer, approver].map(id => ({
        id, tenantId, role: id === approver ? "owner" as const : "participant" as const, email: `${id}@example.test`,
      })));
      await db.insert(employeeRoles).values({ id: reviewerRole, tenantId, key: "diligence_reviewer", name: "Diligence reviewer" });
      await db.insert(employeeRoleAssignments).values({ tenantId, employeeId: approver, roleId: reviewerRole });
      await db.insert(roleAuthorityGrants).values({ tenantId, roleId: reviewerRole, capability: reviewer,
        resourceType: "pe_deal", maxAmountUsd: "100" });
      await db.execute(sql`
        INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
        VALUES (${tenantId},'private_equity','integration:employee-desk','synthetic-fixture')
      `);
      await db.execute(sql`
        INSERT INTO external_organizations(id,tenant_id,organization_key,name,kind)
        VALUES (${targetId},${tenantId},'synthetic-target','Synthetic target','other')
      `);
      await db.execute(sql`
        INSERT INTO pe_deals(id,tenant_id,target_organization_id,name,deal_lead_employee_id,
          signed_loi_at,target_closing_at,source_system,created_by)
        VALUES (${dealId},${tenantId},${targetId},'Synthetic deal',${controller},
          '2026-11-01','2026-12-01','integration:employee-desk','synthetic-fixture')
      `);
      await db.insert(works).values([
        { id: diligence, tenantId, initialChannel: "text", initialInstruction: "Check Q3 diligence exhibit",
          assignedTo: associate, currentOwnerId: approver, status: "awaiting_approval" },
        { id: treasury, tenantId, initialChannel: "text", initialInstruction: "Check closing funds",
          currentOwnerId: controller, status: "ready" },
        { tenantId, initialChannel: "text", initialInstruction: "An unassigned Work originated by the peer", createdBy: peer },
      ]);
      await db.insert(evidenceSources).values({ id: sourceId, tenantId, sourceKey: "diligence-exhibit",
        sourceType: "exhibit", title: "Q3 diligence exhibit" });
      await db.insert(evidenceSourceVersions).values(cited);
      for (const workId of [diligence, treasury]) {
        await attachWorkEntityTx(db, { tenantId, workId, entity: { entityType: "pe_deal", entityId: dealId } });
      }
      await transitionWorkTx(db, tenantId, diligence, "awaiting_approval", "evidence_version_cited", {
        sourceId, ...version(cited),
      });
      await db.insert(evidenceSourceVersions).values(amended);
      await transitionWorkTx(db, tenantId, diligence, "awaiting_approval", "evidence_version_observed", {
        sourceId, ...version(amended),
      });
      await db.insert(evidenceSourceVersions).values(unrecorded);
      await transitionWorkTx(db, tenantId, diligence, "awaiting_approval", "approval_requested", {
        privateContext: "Not desk data",
      });
      await db.insert(domainActions).values({
        id: actionId, tenantId, workId: diligence, actionType: "pe_diligence_review", summary: affectedDecision, status: "pending",
        authorityContext: { resources: [{ type: "pe_deal", id: dealId }], amountUsd: 50, risk: "medium" },
      });
      await db.insert(approvalChains).values({ id: chainId, tenantId, name: "Diligence review", key: "diligence" });
      await db.insert(authorityDecisions).values({
        id: decisionId, tenantId, employeeId: associate, workId: diligence, domainActionId: actionId,
        authorityRevision: 1, operation: "action", capability: "action:pe_diligence_review",
        risk: "medium", outcome: "approval_required", reasonCode: "REVIEW", approvalChainId: chainId,
      });
      await db.insert(authorityApprovalRequests).values({
        id: requestId, tenantId, requesterId: associate, domainActionId: actionId,
        authorityDecisionId: decisionId, approvalChainId: chainId, currentStep: 2,
      });
      await db.insert(authorityApprovalRequestSteps).values([
        { tenantId, approvalRequestId: requestId, sequence: 1, approverCapability: "approve:triage", status: "approved" },
        { tenantId, approvalRequestId: requestId, sequence: 2, approverCapability: reviewer },
        { tenantId, approvalRequestId: requestId, sequence: 3, approverCapability: "approve:final" },
      ]);
    });
  }, 120_000);

  afterAll(async () => { await closePool(); vi.unstubAllEnvs(); });

  async function verifyDirectApproval() {
    const direct = randomUUID(), unmarked = randomUUID(), draft = randomUUID();
    const workId = randomUUID();
    const summary = "Confirm the amended diligence checklist";
    await withTenant(tenantId, async db => {
      await db.insert(works).values({ id: workId, tenantId, initialChannel: "text", initialInstruction: summary,
        assignedTo: associate, currentOwnerId: approver, status: "awaiting_approval" });
      await db.insert(domainActions).values(([
        { id: direct, status: "pending" }, { id: unmarked, status: "pending" }, { id: draft, status: "draft" },
      ] as const).map(({ id, status }) => ({
        id, tenantId, workId, summary, status, actionType: "pe_diligence_review",
        authorityContext: { resources: [{ type: "pe_deal", id: dealId }], amountUsd: 50, risk: "medium" },
      })));
    });
    await appendEpisode(tenantId, direct, "gate", {}, { gated: true, summary });
    await appendEpisode(tenantId, draft, "review_required", {}, {});
    const before = await counts();
    const appUrl = new URL(databaseUrl);
    appUrl.searchParams.set("options", "-c role=finnor_app");
    process.env.DATABASE_URL = appUrl.href;
    try {
      for (const employee of [associate, approver]) {
        const projection = { actionId: direct, actionType: "pe_diligence_review",
          summary, sequence: null, approverCapability: reviewer, actorCanReview: employee === approver };
        const brief = await exactWork(employee, workId);
        expect(brief.status).toBe(200);
        expect((await brief.json()).work.approvals).toEqual([projection]);
        const overview = await desk(employee);
        expect(overview.status).toBe(200);
        expect((await overview.json()).works.find((work: { id: string }) => work.id === workId)?.approvals).toEqual([projection]);
      }
      const foreign = await exactWork(peer, workId);
      const missing = await exactWork(peer, randomUUID());
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await foreign.json()).toEqual(await missing.json());
    } finally {
      process.env.DATABASE_URL = databaseUrl;
    }
    expect(await counts()).toEqual(before);
  }

  it("shows the amended exhibit, affected decision and next step without exposing or changing other Work", async () => {
    const before = await counts();
    const appUrl = new URL(databaseUrl);
    appUrl.searchParams.set("options", "-c role=finnor_app");
    let observations: Record<string, unknown>;
    process.env.DATABASE_URL = appUrl.href;
    try {
      const associateResponse = await desk(associate);
      expect(associateResponse.status).toBe(200);
      expect(associateResponse.headers.get("cache-control")).toBe("private, no-store");
      const associateDesk = await associateResponse.json();
      expect(associateDesk.works).toHaveLength(1);
      expect(associateDesk.works[0]).toMatchObject({
        id: diligence, href: `/centropy/desk/work?workId=${diligence}`, instruction: "Check Q3 diligence exhibit",
        status: "awaiting_approval", updatedAt: expect.any(String),
        approvals: [{ actionId, summary: affectedDecision, sequence: 2, approverCapability: reviewer, actorCanReview: false }],
      });
      expect(associateDesk.works[0].evidence).toEqual([{ sourceId, cited: version(cited), current: version(amended), changed: true }]);
      expect(associateDesk.works[0].events).toEqual([
        { sequence: 3, type: "approval_requested", status: "awaiting_approval", createdAt: expect.any(String) },
        { sequence: 2, type: "evidence_version_observed", status: "awaiting_approval", createdAt: expect.any(String) },
        { sequence: 1, type: "evidence_version_cited", status: "awaiting_approval", createdAt: expect.any(String) },
      ]);
      const controllerResponse = await desk(controller);
      expect(controllerResponse.status).toBe(200);
      const controllerDesk = await controllerResponse.json();
      expect(controllerDesk.works).toHaveLength(1);
      expect(controllerDesk.works[0]).toMatchObject({
        id: treasury, href: `/centropy/desk/work?workId=${treasury}`,
        instruction: "Check closing funds", evidence: [], approvals: [],
      });
      const peerResponse = await desk(peer);
      expect(peerResponse.status).toBe(200);
      const peerDesk = await peerResponse.json();
      expect(peerDesk).toEqual({ works: [] });
      expect((await desk("not-an-employee")).status).toBe(403);
      const requestedById = await desk(associate, `?workId=${diligence}&versionId=${cited.id}`);
      expect(await requestedById.json()).toEqual(associateDesk);
      const assignedResponse = await exactWork(associate, diligence);
      const reviewerResponse = await desk(approver);
      expect(reviewerResponse.status).toBe(200);
      const reviewerDesk = await reviewerResponse.json();
      expect(reviewerDesk.works).toHaveLength(1);
      expect(reviewerDesk.works[0].approvals).toEqual([{ ...associateDesk.works[0].approvals[0], actorCanReview: true }]);
      const reviewerWork = await exactWork(approver, diligence);
      expect(reviewerWork.status).toBe(200);
      expect(await reviewerWork.json()).toEqual({ work: reviewerDesk.works[0] });
      const ownedResponse = await exactWork(controller, treasury);
      const foreignResponse = await exactWork(peer, diligence);
      const missingResponse = await exactWork(peer, randomUUID());
      expect(assignedResponse.status).toBe(200);
      expect(assignedResponse.headers.get("cache-control")).toBe("private, no-store");
      expect(ownedResponse.status).toBe(200);
      const assigned = await assignedResponse.json();
      const owned = await ownedResponse.json();
      expect(assigned).toEqual({ work: associateDesk.works[0] });
      expect(owned).toEqual({ work: controllerDesk.works[0] });
      expect(foreignResponse.status).toBe(404);
      expect(missingResponse.status).toBe(404);
      expect(foreignResponse.headers.get("cache-control")).toBe("private, no-store");
      expect(missingResponse.headers.get("cache-control")).toBe("private, no-store");
      const foreign = await foreignResponse.json();
      expect(foreign).toEqual(await missingResponse.json());
      observations = { associate: associateDesk, reviewer: reviewerDesk, controller: controllerDesk, peer: peerDesk, destination: { assigned, owned, foreign } };
    } finally {
      process.env.DATABASE_URL = databaseUrl;
    }
    const after = await counts();
    expect(after).toEqual(before);
    const artifact = JSON.stringify({
      pilot: "employee-desk", tenantId, dealId, associate, controller, peer, approver, diligence, treasury,
      fixture: "Synthetic setup inserts deal, Work, exhibit and approval rows. It records evidence metadata via the existing transitionWorkTx writer; no live exhibit-to-Work publisher is part of this pilot.",
      inputs: { sourceId, cited: version(cited), latestRecorded: version(amended), unrecorded: unrecorded.id, reviewer },
      steps: ["cite exhibit v1 on Work", "record v2 on Work", "leave v3 outside Work", "read as each participant",
        "verify exact Work destinations", "compare row counts"],
      observations: { ...observations, before, after },
    });
    const artifactPath = process.env.EMPLOYEE_DESK_ARTIFACT_PATH;
    if (artifactPath) writeFileSync(artifactPath, artifact + "\n");
    else console.info(artifact);
  });

  it("shows direct approval without a chain step only when the Work has a recorded pending review gate", verifyDirectApproval);

  it("marks the admitted 51-source history incomplete while retaining both versions for a selected source", async () => {
    const workId = randomUUID();
    const ids = Array.from({ length: 51 }, () => randomUUID()).sort();
    const updatedSource = ids[0]!;
    let original: ReturnType<typeof exhibit> | undefined;
    let observed: ReturnType<typeof exhibit> | undefined;
    await withTenant(tenantId, async db => {
      await db.insert(works).values({ id: workId, tenantId, initialChannel: "text", initialInstruction: "Review fixture exhibits",
        currentOwnerId: approver, status: "ready" });
      for (const id of ids) {
        const first = { ...exhibit(1, `Fixture exhibit ${id}`, "2026-11-01T12:00:00Z"), sourceId: id };
        await db.insert(evidenceSources).values({ id, tenantId, sourceKey: id, sourceType: "exhibit", title: "Fixture exhibit" });
        await db.insert(evidenceSourceVersions).values(first);
        await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_cited", { sourceId: id, ...version(first) });
        if (id === updatedSource) {
          original = first;
          observed = { ...exhibit(2, "Fixture exhibit amendment", "2026-11-02T12:00:00Z"), sourceId: id };
          await db.insert(evidenceSourceVersions).values(observed);
          await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_observed", { sourceId: id, ...version(observed) });
        }
      }
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_cited", {
        sourceId: updatedSource, ...version(original!),
      });
    });
    const response = await exactWork(approver, workId);
    expect(response.status).toBe(200);
    const { work } = await response.json();
    const returnedIds = work.evidence.map((item: { sourceId: string }) => item.sourceId);
    const reference = work.evidence.find((item: { sourceId: string }) => item.sourceId === updatedSource);
    const evidence = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (evidence) writeFileSync(resolve(evidence, "desk-projection-limit.json"), JSON.stringify({
      workId, recordedSources: ids, returnedSources: returnedIds, reportedComplete: work.evidenceComplete, reference,
      steps: ["cite 51 canonical sources", "observe version 2", "cite version 1 again", "read exact Work via Employee Desk"],
    }, null, 2) + "\n");
    expect(returnedIds).toEqual([...ids.slice(1, 50), updatedSource]);
    expect(work.evidenceComplete).toBe(false);
    expect(reference).toEqual({ sourceId: updatedSource, cited: version(original!), current: version(observed!), changed: true });
  });

  it("keeps the last valid cited and observed evidence when later entries are incomplete", async () => {
    const workId = randomUUID();
    await withTenant(tenantId, async db => {
      await db.insert(works).values({
        id: workId, tenantId, initialChannel: "text", initialInstruction: "Inspect previously recorded diligence",
        currentOwnerId: approver, status: "ready",
      });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_cited", { sourceId, ...version(cited) });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_observed", { sourceId, ...version(amended) });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_observed", {
        sourceId, ...version(unrecorded), asOf: "2026-02-29T10:00:00Z",
      });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_cited", {
        sourceId, ...version(unrecorded), versionNumber: Number.MAX_SAFE_INTEGER + 1,
      });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_cited", {
        sourceId, ...version(unrecorded), contentHash: 1e63,
      });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_observed", {
        sourceId, ...version(amended), id: randomUUID(),
      });
      await transitionWorkTx(db, tenantId, workId, "ready", "evidence_version_observed", {
        sourceId: randomUUID(), ...version(unrecorded),
      });
    });
    const response = await exactWork(approver, workId);
    expect(response.status).toBe(200);
    const { work } = await response.json();
    const evidence = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (evidence) writeFileSync(resolve(evidence, "desk-incomplete-evidence.json"), JSON.stringify({
      workId, valid: { cited: version(cited), observed: version(amended) },
      expected: { complete: false, cited: cited.id, current: amended.id },
      observed: { complete: work.evidenceComplete, evidence: work.evidence },
      steps: ["record a citation and an observation", "append two malformed entries", "read the exact Work on Employee Desk"],
    }, null, 2) + "\n");
    expect(work.evidenceComplete).toBe(false);
    expect(work.evidence).toEqual([{ sourceId, cited: version(cited), current: version(amended), changed: true }]);
  });

  it.skipIf(!historyProofPath)("measures a 100× Work history through the real brief with concurrent writers", async () => {
    const owner = new pg.Client({ connectionString: databaseUrl });
    const appUrl = new URL(databaseUrl);
    appUrl.searchParams.set("options", "-c role=finnor_app");
    const smallCount = 64, largeCount = 100 * smallCount, writerCount = 4;
    const assignments = [
      { workId: diligence, employee: approver, status: "awaiting_approval" as const, seeded: 3, complete: false,
        evidence: [{ sourceId, cited: version(cited), current: version(amended), changed: true }],
        approvals: [{ actionId, actionType: "pe_diligence_review", summary: affectedDecision, sequence: 2,
          approverCapability: reviewer, actorCanReview: true }] },
      { workId: treasury, employee: controller, status: "ready" as const, seeded: 0, complete: true,
        evidence: [], approvals: [] },
    ];
    const eventInput = (workId: string, ordinal: number) => {
      if (workId === diligence && ordinal % 8 === 0) return {
        type: "evidence_version_cited", payload: { sourceId, ...version(cited) },
      };
      if (workId === diligence && ordinal % 4 === 1) return {
        type: "evidence_version_observed", payload: { sourceId, ...version(amended) },
      };
      if (workId === diligence && ordinal % 8 === 2) return {
        type: "evidence_version_observed", payload: { sourceId, ...version(unrecorded), asOf: "2026-02-29T10:00:00Z" },
      };
      return ordinal % 32 < 12
        ? { type: "objective_iteration_finished", payload: { iteration: ordinal, progress: "continue" } }
        : { type: "context_resolved", payload: { detail: `Assignment progress update ${ordinal}` } };
    };
    const brief = async (workId: string, employee: string, tenant = tenantId, isOwner = employee === approver) => {
      const start = performance.now();
      const response = await exactWork(employee, workId, tenant, isOwner);
      const body = await response.text();
      const { work } = JSON.parse(body);
      const milliseconds = performance.now() - start;
      expect(response.status, body).toBe(200);
      return { milliseconds, bytes: Buffer.byteLength(body), work };
    };
    const currentLsn = async () => (await owner.query("SELECT pg_current_wal_insert_lsn() AS lsn")).rows[0].lsn;
    const append = async (from: number, to: number) => {
      const timings: number[] = [];
      const walStart = await currentLsn();
      const start = performance.now();
      await Promise.all(Array.from({ length: writerCount }, async (_, offset) => {
        for (const assignment of assignments) {
          for (let ordinal = Math.max(from, assignment.seeded) + offset; ordinal < to; ordinal += writerCount) {
            const input = eventInput(assignment.workId, ordinal);
            const started = performance.now();
            await withTenant(tenantId, db => transitionWorkTx(db, tenantId, assignment.workId,
              assignment.status, input.type, { ...input.payload, fixtureOrdinal: ordinal }));
            timings.push(performance.now() - started);
          }
        }
      }));
      const milliseconds = performance.now() - start;
      const wal = await owner.query("SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1) AS bytes", [walStart]);
      return { commits: timings.length, milliseconds, p95Ms: p95(timings), walBytes: Number(wal.rows[0].bytes) };
    };
    const snapshot = async (assignment: typeof assignments[number], count: number) => {
      // Fixture inputs determine evidence and eligibility. Canonical SQL supplies
      // committed sequence and timestamps independently of the brief query.
      const { rows } = await owner.query(`SELECT seq, event_type, to_status, created_at, payload
        FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2 ORDER BY seq`, [tenantId, assignment.workId]);
      expect(rows.map(row => row.seq)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      const appended = rows.slice(assignment.seeded);
      expect(appended.map(row => row.payload.fixtureOrdinal as number).sort((a, b) => a - b))
        .toEqual(Array.from({ length: count - assignment.seeded }, (_, i) => i + assignment.seeded));
      for (const row of appended) {
        const input = eventInput(assignment.workId, row.payload.fixtureOrdinal);
        expect([row.event_type, row.payload]).toEqual([input.type, { ...input.payload, fixtureOrdinal: row.payload.fixtureOrdinal }]);
      }
      const { rows: [work] } = await owner.query(
        "SELECT initial_instruction, status, updated_at FROM finnor_os.works WHERE tenant_id=$1 AND id=$2", [tenantId, assignment.workId]);
      expect(work.status).toBe(assignment.status);
      return {
        id: assignment.workId, instruction: work.initial_instruction, status: assignment.status,
        updatedAt: work.updated_at.toISOString(), href: `/centropy/desk/work?workId=${assignment.workId}`,
        evidence: assignment.evidence, evidenceComplete: assignment.complete, approvals: assignment.approvals,
        events: rows.slice(-5).reverse().map(row => ({ sequence: row.seq, type: row.event_type,
          status: row.to_status, createdAt: row.created_at.toISOString() })),
      };
    };
    const measure = async (count: number) => {
      await owner.query("ANALYZE finnor_os.work_events");
      const expected = await Promise.all(assignments.map(assignment => snapshot(assignment, count)));
      const measurements = [];
      for (const { workId, employee } of assignments) {
        const workSnapshot = expected.find(work => work.id === workId);
        for (let i = 0; i < 20; i++) await brief(workId, employee);
        const windows = [];
        for (let window = 0; window < 5; window++) {
          const latencyMs: number[] = [];
          const sizes = new Set<number>();
          for (let i = 0; i < 60; i++) {
            const result = await brief(workId, employee);
            expect(result.work).toEqual(workSnapshot);
            latencyMs.push(result.milliseconds);
            sizes.add(result.bytes);
          }
          windows.push({ p95Ms: p95(latencyMs), bytes: [...sizes], latencyMs });
        }
        const plan = (await withTenantTransaction(tenantId, { userId: employee, readOnly: true, isolation: "repeatable read" }, db =>
          db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${employeeDeskEvidenceQuery(tenantId, [workId])}`))).rows[0];
        measurements.push({ workId, windows, plan });
      }
      return { expected, measurements };
    };
    try {
      await owner.connect();
      process.env.DATABASE_URL = appUrl.href;
      const settings = (await owner.query(`SELECT name, setting, unit FROM pg_settings WHERE name IN
        ('server_version','shared_buffers','work_mem','max_connections','effective_cache_size',
         'max_parallel_workers_per_gather','fsync','synchronous_commit','jit') ORDER BY name`)).rows;
      const before = preUpgradeProofPath ? JSON.parse(readFileSync(preUpgradeProofPath, "utf8")) : undefined;
      if (before) {
        expect(settings).toEqual(before.settings);
        for (const expected of before.large.expected) {
          const isOwner = expected.id === before.diligence;
          expect((await brief(expected.id, isOwner ? before.approver : before.controller, before.tenantId, isOwner)).work).toEqual(expected);
          const { rows: [history] } = await owner.query(
            "SELECT count(*)::int AS count FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2", [before.tenantId, expected.id]);
          expect(history.count).toBe(largeCount);
        }
      }
      await append(0, 32);
      const smallResponseSizes = [];
      for (let count = 36; count <= smallCount; count += 4) {
        await append(count - 4, count);
        for (const { workId, employee } of assignments) {
          smallResponseSizes.push({ count, workId, bytes: (await brief(workId, employee)).bytes });
        }
      }
      const small = await measure(smallCount);
      const overlapEnd = smallCount + 128;
      const writing = append(smallCount, overlapEnd);
      const overlappingSequences: number[] = [];
      try {
        let previous = smallCount;
        for (let i = 0; i < 20; i++) {
          const { work } = await brief(diligence, approver);
          const head: number = work.events[0].sequence;
          expect(head).toBeGreaterThanOrEqual(previous);
          expect(head).toBeLessThanOrEqual(overlapEnd);
          previous = head;
          overlappingSequences.push(head);
          expect(work.events.map((event: { sequence: number }) => event.sequence)).toEqual([head, head - 1, head - 2, head - 3, head - 4]);
          expect(work.evidence).toEqual(assignments[0]!.evidence);
          expect(work.evidenceComplete).toBe(false);
          expect(work.approvals).toEqual(assignments[0]!.approvals);
        }
        expect(previous).toBeGreaterThan(smallCount);
      } finally {
        await writing;
      }
      const appendCost = await append(overlapEnd, largeCount);
      const large = await measure(largeCount);
      const indexes = (await owner.query(`SELECT indexname, pg_relation_size(('finnor_os.' || indexname)::regclass)::int AS bytes
        FROM pg_indexes WHERE schemaname='finnor_os' AND tablename='work_events' AND indexname LIKE 'work_events_desk_%'
        ORDER BY indexname`)).rows;
      const recovery = [];
      for (const { indexname } of indexes) {
        const start = performance.now();
        await owner.query(`REINDEX INDEX CONCURRENTLY finnor_os."${String(indexname).replaceAll('"', '""')}"`);
        recovery.push({ indexname, milliseconds: performance.now() - start });
      }
      for (const { workId, employee } of assignments) {
        expect((await brief(workId, employee)).work).toEqual(large.expected.find(work => work.id === workId));
      }
      writeFileSync(historyProofPath!, JSON.stringify({
        tenantId, diligence, approver, controller, settings, smallCount, largeCount, writerCount,
        migration, existingBriefsVerified: before?.large.expected.length ?? 0, smallResponseSizes,
        overlappingSequences, appendCost, small, large, indexes, recovery,
      }, null, 2) + "\n");
    } finally {
      process.env.DATABASE_URL = databaseUrl;
      await owner.end();
    }
  }, 240_000);

  it("reads Work and approval eligibility at the same database snapshot", async () => {
    const writer = new pg.Client({ connectionString: databaseUrl, statement_timeout: 3_000 });
    const observer = new pg.Client({ connectionString: databaseUrl, statement_timeout: 3_000 });
    const shape = async (response: Response) => {
      expect(response.status).toBe(200);
      const { work } = await response.json();
      return { status: work.status, canReview: work.approvals.find((item: { actionId: string }) => item.actionId === actionId)?.actorCanReview };
    };
    const preimage = await shape(await exactWork(approver, diligence));
    expect(preimage).toEqual({ status: "awaiting_approval", canReview: true });
    await writer.connect();
    await observer.connect();
    let reading: Promise<Response> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE finnor_os.role_authority_grants IN ACCESS EXCLUSIVE MODE");
      const { rows: [identity] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      if (!identity) throw new Error("Disposable writer PID unavailable");
      const writerPid = identity.pid;
      reading = exactWork(approver, diligence);
      const cutoff = Date.now() + 3_000;
      let waiter;
      do {
        const { rows } = await observer.query<{ pid: number; wait_event: string }>(`
          SELECT pid, wait_event FROM pg_stat_activity
          WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%role_authority_grants%'
        `, [writerPid]);
        waiter = rows[0];
        if (!waiter) await delay(20);
      } while (!waiter && Date.now() < cutoff);
      expect(waiter).toBeDefined();
      await writer.query("UPDATE finnor_os.works SET status = 'blocked' WHERE id = $1", [diligence]);
      await writer.query("UPDATE finnor_os.role_authority_grants SET effect = 'deny' WHERE role_id = $1", [reviewerRole]);
      await writer.query("COMMIT");
      const stagedRead = await shape(await reading);
      const freshRead = await shape(await exactWork(approver, diligence));
      const evidence = process.env.FINNOR_TEST_EVIDENCE_DIR;
      if (evidence) writeFileSync(resolve(evidence, "desk-snapshot.json"), JSON.stringify({
        workId: diligence, actionId, preimage, waiter, writerPid, stagedRead, freshRead,
        steps: ["read Work and review permission", "block the authority query on the real policy table", "commit the new Work and policy together", "check the staged and fresh reads"],
      }, null, 2) + "\n");
      expect(freshRead).toEqual({ status: "blocked", canReview: false });
      expect(stagedRead).toEqual(preimage);
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      await reading?.catch(() => undefined);
      await writer.end();
      await observer.end();
    }
  });
});
