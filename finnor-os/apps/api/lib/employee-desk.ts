import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import {
  actionLog, authorityApprovalRequests, authorityApprovalRequestSteps, businessEffects, domainActions, employeeVisibleWork,
  withTenantTransaction, workEvents, works,
} from "@finnor/db";
import type { AuthorityRequest, AuthorityResource, TenantContext } from "@finnor/shared-types";
import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { requestEmployee } from "./work-access";

const evidenceCited = "evidence_version_cited";
const evidenceObserved = "evidence_version_observed";
const evidenceHistoryGap = "malformed_evidence_history";
const evidenceHashPattern = /^[0-9a-f]{64}$/i;
const versionRecord = z.object({
  sourceId: z.string().uuid(), id: z.string().uuid(), versionNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  contentHash: z.string().regex(evidenceHashPattern), asOf: z.string().datetime(),
});
type Version = Omit<z.infer<typeof versionRecord>, "sourceId">;

export function evidenceFromWorkEvents(events: { type: string; version: unknown }[]) {
  const citations = new Map<string, Version>();
  const current = new Map<string, Version>();
  for (const event of events) {
    if (event.type !== evidenceCited && event.type !== evidenceObserved) continue;
    const record = versionRecord.safeParse(event.version);
    if (!record.success) continue;
    const { sourceId, ...version } = record.data;
    if (event.type === evidenceCited) citations.set(sourceId, version);
    const known = current.get(sourceId);
    if (!known || version.versionNumber > known.versionNumber) current.set(sourceId, version);
  }
  return Array.from(citations, ([sourceId, cited]) => {
    const latest = current.get(sourceId) ?? cited;
    return { sourceId, cited, current: latest, changed: latest.versionNumber > cited.versionNumber };
  });
}

/** Seek to the first 51 cited sources. The 51st establishes truncation. For
 *  each returned source, seek to the highest recorded version, breaking ties
 *  by the first event sequence. */
export function employeeDeskEvidenceQuery(tenantId: string, workIds: string[]) {
  return sql`
    WITH RECURSIVE selected_work AS (
      SELECT unnest(ARRAY[${sql.join(workIds.map(id => sql`${id}::uuid`), sql`, `)}]::uuid[]) AS work_id
    ), cited_sources AS (
      SELECT work_id, 0 AS seq, ''::text AS source_id, NULL::jsonb AS payload, 0 AS source_rank
      FROM selected_work
      UNION ALL
      SELECT previous.work_id, citation.seq, citation.source_id, citation.payload, previous.source_rank + 1
      FROM cited_sources previous
      CROSS JOIN LATERAL (
        SELECT seq, desk_evidence_source_id AS source_id, payload
        FROM finnor_os.work_events
        WHERE tenant_id = ${tenantId}::uuid AND work_id = previous.work_id
          AND event_type = 'evidence_version_cited' AND desk_evidence_source_id > previous.source_id
        ORDER BY desk_evidence_source_id, seq DESC
        LIMIT 1
      ) citation
      WHERE previous.source_rank < 51
    ), selected_sources AS (
      SELECT * FROM cited_sources WHERE source_rank BETWEEN 1 AND 50
    ), selected_events AS (
      SELECT source.work_id, source.seq, ${evidenceCited}::text AS type, source.payload
      FROM selected_sources source
      UNION ALL
      SELECT source.work_id, best.seq, ${evidenceObserved}::text, best.payload
      FROM selected_sources source
      CROSS JOIN LATERAL (
        SELECT seq, payload
        FROM finnor_os.work_events
        WHERE tenant_id = ${tenantId}::uuid AND work_id = source.work_id
          AND desk_evidence_source_id = source.source_id
        ORDER BY desk_evidence_version DESC, seq
        LIMIT 1
      ) best
      UNION ALL
      SELECT work.work_id, 0, ${evidenceHistoryGap}::text, NULL::jsonb
      FROM selected_work work
      LEFT JOIN LATERAL (
        SELECT true AS found FROM finnor_os.work_events
        WHERE tenant_id = ${tenantId}::uuid AND work_id = work.work_id
          AND event_type IN ('evidence_version_cited', 'evidence_version_observed')
          AND desk_evidence_source_id IS NULL
        LIMIT 1
      ) gap ON true
      WHERE gap.found OR EXISTS (
        SELECT 1 FROM cited_sources WHERE work_id = work.work_id AND source_rank = 51
      )
    )
    SELECT work_id::text AS "workId", seq AS sequence, type,
      jsonb_build_object('sourceId', payload->'sourceId', 'id', payload->'id',
        'versionNumber', payload->'versionNumber', 'contentHash', payload->'contentHash', 'asOf', payload->'asOf') AS version
    FROM selected_events
    ORDER BY "workId", sequence
  `;
}

type EvidenceRow = { workId: string; sequence: number; type: string; version: unknown };
export async function readEmployeeDesk(ctx: TenantContext, workId?: string) {
  const { tenantId } = ctx;
  const employeeId = requestEmployee(ctx);
  const visibility = and(eq(works.tenantId, tenantId), employeeVisibleWork(employeeId),
    workId ? eq(works.id, workId) : or(eq(works.currentOwnerId, employeeId), eq(works.assignedTo, employeeId)));
  const { rows, eventRows, evidenceRows, approvals } = await withTenantTransaction(
    tenantId, { userId: employeeId, readOnly: true, isolation: "repeatable read" }, async (db, client) => {
      const rows = await db.select({
        id: works.id, instruction: works.initialInstruction, status: works.status, updatedAt: works.updatedAt,
      }).from(works).where(visibility).orderBy(desc(works.updatedAt), desc(works.id)).limit(workId ? 1 : 20);
      if (!rows.length) return { rows, eventRows: [], evidenceRows: [], approvals: [] };
      const selected = inArray(works.id, rows.map(row => row.id));

      const recentEvents = db.select({
        sequence: workEvents.seq, type: workEvents.eventType, status: workEvents.toStatus, createdAt: workEvents.createdAt,
      }).from(workEvents)
        .where(and(eq(workEvents.tenantId, tenantId), eq(workEvents.workId, works.id)))
        .orderBy(desc(workEvents.seq)).limit(5).as("recent_event");
      const eventRows = await db.select({ workId: works.id, event: {
        sequence: recentEvents.sequence, type: recentEvents.type, status: recentEvents.status, createdAt: recentEvents.createdAt,
      } }).from(works)
        .innerJoinLateral(recentEvents, sql`true`).where(and(visibility, selected))
        .orderBy(desc(recentEvents.sequence));

      const { rows: evidenceRows } = await db.execute<EvidenceRow>(employeeDeskEvidenceQuery(tenantId, rows.map(row => row.id)));

      const directReview = and(isNull(authorityApprovalRequests.id), eq(domainActions.status, "pending"),
        exists(db.select({ id: actionLog.id }).from(actionLog).where(and(
          eq(actionLog.tenantId, tenantId), eq(actionLog.domainActionId, domainActions.id),
          inArray(actionLog.step, ["gate", "review_required"]),
        ))));
      const nextApproval = db.select({
        actionId: domainActions.id, actionType: domainActions.actionType, summary: domainActions.summary,
        sequence: authorityApprovalRequestSteps.sequence,
        approverCapability: sql<string>`coalesce(${authorityApprovalRequestSteps.approverCapability},
          'approve:' || ${domainActions.actionType})`.as("review_capability"),
        authorityContext: domainActions.authorityContext,
        businessEffectId: domainActions.businessEffectId,
        effectHash: businessEffects.semanticHash,
        effectBound: sql<boolean>`(${domainActions.businessEffectId} IS NULL OR (
          ${businessEffects.semanticHash} IS NOT NULL
          AND (${authorityApprovalRequests.id} IS NULL OR (
            ${authorityApprovalRequests.businessEffectId} IS NOT DISTINCT FROM ${domainActions.businessEffectId}
            AND ${authorityApprovalRequests.businessEffectHash} IS NOT DISTINCT FROM ${businessEffects.semanticHash}
          ))
        ))`.as("effect_bound"),
      }).from(domainActions)
        .leftJoin(authorityApprovalRequests, and(eq(authorityApprovalRequests.tenantId, tenantId),
          eq(authorityApprovalRequests.domainActionId, domainActions.id)))
        .leftJoin(authorityApprovalRequestSteps, and(eq(authorityApprovalRequestSteps.tenantId, tenantId),
          eq(authorityApprovalRequestSteps.approvalRequestId, authorityApprovalRequests.id),
          eq(authorityApprovalRequestSteps.sequence, authorityApprovalRequests.currentStep),
          eq(authorityApprovalRequestSteps.status, "pending")))
        .leftJoin(businessEffects, and(eq(businessEffects.id, domainActions.businessEffectId),
          eq(businessEffects.tenantId, tenantId)))
        .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.workId, works.id), or(
          and(inArray(domainActions.status, ["pending", "needs_human_review"]),
            eq(authorityApprovalRequests.status, "pending"), eq(authorityApprovalRequestSteps.status, "pending")),
          directReview,
        )))
        .orderBy(desc(sql`coalesce(${authorityApprovalRequests.createdAt}, ${domainActions.createdAt})`), desc(domainActions.id))
        .limit(5).as("next_approval");
      const approvalRows = await db.select({ workId: works.id, approval: {
        actionId: nextApproval.actionId, actionType: nextApproval.actionType, summary: nextApproval.summary,
        sequence: nextApproval.sequence, approverCapability: nextApproval.approverCapability,
      }, authorityContext: nextApproval.authorityContext, businessEffectId: nextApproval.businessEffectId,
        effectHash: nextApproval.effectHash, effectBound: nextApproval.effectBound }).from(works)
        .innerJoinLateral(nextApproval, sql`true`).where(and(visibility, selected))
        .orderBy(nextApproval.actionId);
      const pending = approvalRows.map(item => {
        const capability = item.approval.approverCapability.replaceAll("$action", item.approval.actionType);
        const context = item.authorityContext as Record<string, unknown> | null;
        const resources = Array.isArray(context?.resources) ? context.resources.filter(
          (value): value is AuthorityResource => Boolean(value && typeof value === "object" && typeof value.type === "string"),
        ) : [];
        const request: AuthorityRequest = {
          operation: "approval", capability, resources, workId: item.workId, domainActionId: item.approval.actionId,
          risk: context?.risk === "low" || context?.risk === "high" ? context.risk : "medium",
          amountUsd: typeof context?.amountUsd === "number" ? context.amountUsd : undefined,
          businessEffectId: item.businessEffectId ?? undefined,
          businessEffectHash: item.effectHash ?? undefined,
        };
        return { workId: item.workId, approval: { ...item.approval, approverCapability: capability }, request, bound: item.effectBound };
      });
      const eligible = await canExerciseAuthorityBatchTx(ctx, pending.map(item => item.request), client);
      const approvals = pending.map(({ workId, approval, bound }, index) => ({
        workId, approval: { ...approval, actorCanReview: bound && eligible[index] === true },
      }));
      return { rows, eventRows, evidenceRows, approvals };
    });
  return rows.map(row => {
    const evidence = evidenceRows.filter(item => item.workId === row.id);
    return {
      ...row, href: `/centropy/desk/work?workId=${row.id}`,
      events: eventRows.filter(item => item.workId === row.id).map(item => item.event),
      evidence: evidenceFromWorkEvents(evidence),
      evidenceComplete: evidence.every(item =>
        item.type !== evidenceHistoryGap && versionRecord.safeParse(item.version).success),
      approvals: approvals.filter(item => item.workId === row.id).map(item => item.approval),
    };
  });
}
