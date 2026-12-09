import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { sql } from "drizzle-orm";
import {
  approvalChains, attachWorkEntityTx, authorityApprovalRequests, authorityApprovalRequestSteps, authorityDecisions,
  closePool, domainActions, evidenceSources, evidenceSourceVersions, tenants, transitionWorkTx, users, withTenant, works,
  employeeRoles, employeeRoleAssignments, roleAuthorityGrants,
} from "@finnor/db";

// The original PR's independent assignment, citation and approval fixtures.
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

export { tenantId, diligence, treasury, associate, controller, approver, peer, reviewer, reviewerRole, sourceId, actionId, version, cited, amended, unrecorded };
export const assignments = [
  { id: diligence, actor: approver, status: "awaiting_approval", retainedStart: 3 },
  { id: treasury, actor: controller, status: "ready", retainedStart: 0 },
] as const;
export const actors = [approver, associate, controller, peer] as const;
export function fixtureEvent(workId: string, ordinal: number) {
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
}

export async function seedFixture(client: pg.Client, count: number) {
  await withTenant(tenantId, async db => {
    await db.execute(sql`SET LOCAL app.test_vertical_mode = 'explicit'`);
    await db.insert(tenants).values({ id: tenantId, name: "Synthetic employee desk" });
    await db.insert(users).values([associate, controller, peer, approver].map(id => ({
      id, tenantId, role: id === approver ? "owner" as const : "participant" as const, email: `${id}@test.invalid`,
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
  // Bulk-load only the retained fixture. Every timed and mixed-version append
  // uses transitionWorkTx with one of the actual deployment roles.
  for (const assignment of assignments) {
    const rows = Array.from({ length: count - assignment.retainedStart }, (_, offset) => {
      const ordinal = assignment.retainedStart + offset;
      const { type, payload } = fixtureEvent(assignment.id, ordinal);
      return { seq: ordinal + 1, event_type: type, payload: { ...payload, fixtureOrdinal: ordinal } };
    });
    await client.query(`INSERT INTO finnor_os.work_events (tenant_id, work_id, seq, event_type, from_status, to_status, payload)
      SELECT $1,$2,seq,event_type,$3,$3,payload
      FROM jsonb_to_recordset($4::jsonb) AS fixture(seq int,event_type text,payload jsonb)`,
      [tenantId, assignment.id, assignment.status, JSON.stringify(rows)]);
  }
  await client.query("ANALYZE finnor_os.work_events");
}

export async function expectedBrief(client: pg.Client, workId: string, employeeId: string,
  { eligible = true, treasuryVersion = false, treasuryMalformed = false } = {}) {
  const { rows } = await client.query(`SELECT seq,event_type,to_status,created_at
    FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2 ORDER BY seq DESC LIMIT 5`, [tenantId, workId]);
  const { rows: [work] } = await client.query("SELECT initial_instruction,status,updated_at FROM finnor_os.works WHERE id=$1", [workId]);
  const isDiligence = workId === diligence;
  return {
    id: workId, instruction: work.initial_instruction, status: work.status, updatedAt: work.updated_at.toISOString(),
    href: `/centropy/desk/work?workId=${workId}`,
    evidence: isDiligence ? [{ sourceId, cited: version(cited), current: version(amended), changed: true }]
      : treasuryVersion ? [{ sourceId, cited: version(cited), current: version(cited), changed: false }] : [],
    evidenceComplete: !isDiligence && !treasuryMalformed,
    approvals: isDiligence ? [{ actionId, actionType: "pe_diligence_review", summary: affectedDecision, sequence: 2,
      approverCapability: reviewer, actorCanReview: eligible && employeeId === approver }] : [],
    events: rows.map(row => ({ sequence: row.seq, type: row.event_type, status: row.to_status, createdAt: row.created_at.toISOString() })),
  };
}
