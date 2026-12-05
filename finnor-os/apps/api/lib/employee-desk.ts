import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import {
  actionLog, authorityApprovalRequests, authorityApprovalRequestSteps, businessEffects, domainActions, employeeVisibleWork,
  isUuid, withTenantTransaction, workHistoryRows, works,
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
const uuidPattern = z.regexes.uuid().source;
const timestampPattern = z.regexes.datetime({}).source;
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

/** Bound projected sources, rather than discarding the history that establishes each citation. */
export function employeeDeskEvidenceQuery(tenantId: string, workIds: string[], includeArchive = true) {
  const evidenceHistory = includeArchive
    ? workHistoryRows(tenantId, workIds, { types: [evidenceCited, evidenceObserved] })
    : sql`finnor_os.work_events`;
  return sql`
    WITH projected_history AS (
      SELECT work_id, seq, event_type, payload->>'sourceId' AS source_id,
        jsonb_build_object('sourceId', payload->'sourceId', 'id', payload->'id',
          'versionNumber', payload->'versionNumber', 'contentHash', payload->'contentHash', 'asOf', payload->'asOf') AS version,
        CASE WHEN jsonb_typeof(payload->'versionNumber') = 'number'
          THEN (payload->>'versionNumber')::numeric ELSE NULL END AS version_number
      FROM ${evidenceHistory}
      WHERE tenant_id = ${tenantId}::uuid AND work_id = ANY(ARRAY[${sql.join(workIds.map(id => sql`${id}::uuid`), sql`, `)}]::uuid[])
        AND event_type IN (${evidenceCited}, ${evidenceObserved})
    ), history AS MATERIALIZED (
      SELECT *, (
        version_number BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
        AND version_number = trunc(version_number)
        AND source_id COLLATE "C" ~ ${uuidPattern}
        AND (version->>'id') COLLATE "C" ~ ${uuidPattern}
        AND (version->>'contentHash') COLLATE "C" ~* ${evidenceHashPattern.source}
        AND (version->>'asOf') COLLATE "C" ~ ${timestampPattern}
      ) IS TRUE AS valid
      FROM projected_history
    ), latest_citations AS (
      SELECT DISTINCT ON (work_id, source_id) work_id, source_id, seq, event_type, version
      FROM history WHERE valid AND event_type = ${evidenceCited}
      ORDER BY work_id, source_id, seq DESC
    ), sources AS (
      SELECT *, count(*) OVER (PARTITION BY work_id) AS source_count,
        row_number() OVER (PARTITION BY work_id ORDER BY source_id NULLS FIRST) AS source_rank
      FROM latest_citations
    ), selected_sources AS (
      SELECT * FROM sources WHERE source_rank <= 50
    ), latest_known AS (
      SELECT DISTINCT ON (history.work_id, history.source_id) history.*
      FROM history JOIN selected_sources source ON source.work_id = history.work_id
        AND source.source_id IS NOT DISTINCT FROM history.source_id
      WHERE history.valid
      ORDER BY history.work_id, history.source_id, history.version_number DESC NULLS LAST, history.seq ASC
    )
    SELECT source.work_id::text AS "workId", source.seq AS sequence, source.event_type AS type,
      source.version, source.source_count::text AS "sourceCount"
    FROM selected_sources source
    UNION ALL
    SELECT known.work_id::text AS "workId", known.seq AS sequence, ${evidenceObserved} AS type,
      known.version, source.source_count::text AS "sourceCount"
    FROM latest_known known JOIN selected_sources source ON source.work_id = known.work_id
      AND source.source_id IS NOT DISTINCT FROM known.source_id
    UNION ALL
    SELECT work_id::text AS "workId", 0 AS sequence, ${evidenceHistoryGap} AS type, NULL::jsonb, '0'::text
    FROM history WHERE NOT valid GROUP BY work_id
    ORDER BY "workId", sequence
  `;
}

type EvidenceRow = { workId: string; sequence: number; type: string; version: unknown; sourceCount: string };
export async function readEmployeeDesk(ctx: TenantContext, workId?: string) {
  const { tenantId } = ctx;
  const employeeId = requestEmployee(ctx);
  if (!isUuid(employeeId) || (workId !== undefined && !isUuid(workId))) return [];
  const visibility = and(eq(works.tenantId, tenantId), employeeVisibleWork(employeeId),
    workId ? eq(works.id, workId) : or(eq(works.currentOwnerId, employeeId), eq(works.assignedTo, employeeId)));
  const { rows, eventRows, evidenceRows, approvals } = await withTenantTransaction(
    tenantId, { userId: employeeId, readOnly: true, isolation: "repeatable read" }, async (db, client) => {
      const rows = await db.select({
        id: works.id, instruction: works.initialInstruction, status: works.status, updatedAt: works.updatedAt,
        archivedHistory: sql<boolean>`EXISTS (SELECT 1 FROM finnor_os.work_event_archive_bounds b
          WHERE b.tenant_id = ${works.tenantId} AND b.work_id = ${works.id})`,
      }).from(works).where(visibility).orderBy(desc(works.updatedAt), desc(works.id)).limit(workId ? 1 : 20);
      if (!rows.length) return { rows, eventRows: [], evidenceRows: [], approvals: [] };
      const selected = inArray(works.id, rows.map(row => row.id));

      const workIds = rows.map(row => row.id);
      const includeArchive = rows.some(row => row.archivedHistory);
      const recentHistory = includeArchive
        ? sql`finnor_os.work_history_rows(${tenantId}::uuid, ARRAY[scope.work_id], NULL, 5, true)`
        : sql`finnor_os.work_events`;
      const { rows: [history] } = await db.execute<{
        events: { workId: string; event: { sequence: number; type: string; status: string | null; createdAt: string } }[];
        evidence: EvidenceRow[];
      }>(sql`
        WITH recent AS (
          SELECT scope.work_id AS "workId",
            jsonb_build_object('sequence', e.seq, 'type', e.event_type, 'status', e.to_status, 'createdAt', e.created_at) AS event,
            e.seq
          FROM unnest(ARRAY[${sql.join(workIds.map(id => sql`${id}::uuid`), sql`, `)}]) scope(work_id)
          CROSS JOIN LATERAL (
            SELECT seq, event_type, to_status, created_at FROM ${recentHistory}
            WHERE tenant_id = ${tenantId}::uuid AND work_id = scope.work_id
            ORDER BY seq DESC LIMIT 5
          ) e
        ), evidence AS (${employeeDeskEvidenceQuery(tenantId, workIds, includeArchive)})
        SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('workId', r."workId", 'event', r.event) ORDER BY r.seq DESC)
          FROM recent r), '[]'::jsonb) AS events,
          coalesce((SELECT jsonb_agg(e ORDER BY e."workId", e.sequence) FROM evidence e), '[]'::jsonb) AS evidence
      `);
      const eventRows = history!.events.map(({ workId, event }) => ({ workId, event: { ...event, createdAt: new Date(event.createdAt) } }));
      const evidenceRows = history!.evidence;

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
  return rows.map(({ archivedHistory: _archivedHistory, ...row }) => {
    const evidence = evidenceRows.filter(item => item.workId === row.id);
    return {
      ...row, href: `/centropy/desk/work?workId=${row.id}`,
      events: eventRows.filter(item => item.workId === row.id).map(item => item.event),
      evidence: evidenceFromWorkEvents(evidence),
      evidenceComplete: evidence.every(item =>
        item.type !== evidenceHistoryGap && Number(item.sourceCount) <= 50 && versionRecord.safeParse(item.version).success),
      approvals: approvals.filter(item => item.workId === row.id).map(item => item.approval),
    };
  });
}
