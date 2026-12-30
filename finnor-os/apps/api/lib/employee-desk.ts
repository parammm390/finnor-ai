import { readSupplierExceptions } from "./desk-supplier-exceptions";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import {
  actionLog, authorityApprovalRequests, authorityApprovalRequestSteps, businessEffects, domainActions,
  employeeConversationMessages, employeeConversationThreads, employeeVisibleWork, evidenceSources, evidenceSourceVersions,
  withTenantTransaction, workEntityLinks, workEvents, works, type Db,
} from "@finnor/db";
import { PE_WORLD_ROOT_TYPES, type AuthorityRequest, type AuthorityResource, type TenantContext } from "@finnor/shared-types";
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
export function employeeDeskEvidenceQuery(tenantId: string, workIds: string[]) {
  return sql`
    WITH projected_history AS (
      SELECT work_id, seq, event_type, payload->>'sourceId' AS source_id,
        jsonb_build_object('sourceId', payload->'sourceId', 'id', payload->'id',
          'versionNumber', payload->'versionNumber', 'contentHash', payload->'contentHash', 'asOf', payload->'asOf') AS version,
        CASE WHEN jsonb_typeof(payload->'versionNumber') = 'number'
          THEN (payload->>'versionNumber')::numeric ELSE NULL END AS version_number
      FROM finnor_os.work_events
      WHERE tenant_id = ${tenantId}::uuid AND work_id = ANY(ARRAY[${sql.join(workIds.map(id => sql`${id}::uuid`), sql`, `)}]::uuid[])
        AND event_type IN (${evidenceCited}, ${evidenceObserved})
    ), history AS MATERIALIZED (
      SELECT *, (
        version_number BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
        AND version_number = trunc(version_number)
        AND source_id COLLATE "C" ~ ${uuidPattern}
        AND (version->>'id') COLLATE "C" ~ ${uuidPattern}
        AND jsonb_typeof(version->'contentHash') = 'string'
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

/** The readiness row and projection are read at the same repeatable-read cut.
 * A null Work id tells the caller to use the canonical query. */
function indexedEmployeeDeskEvidenceQuery(tenantId: string, workIds: string[]) {
  return sql`
    WITH RECURSIVE ready AS (
      SELECT 1 FROM finnor_os.work_event_evidence_upgrade WHERE singleton AND certified_at IS NOT NULL
    ), selected_work AS (
      SELECT unnest(ARRAY[${sql.join(workIds.map(id => sql`${id}::uuid`), sql`, `)}]::uuid[]) AS work_id FROM ready
    ), cited_sources AS (
      SELECT work_id, 0 AS seq, ''::text AS source_id, NULL::jsonb AS version, 0 AS source_rank
      FROM selected_work
      UNION ALL
      SELECT previous.work_id, citation.seq, citation.source_id, citation.version, previous.source_rank + 1
      FROM cited_sources previous
      CROSS JOIN LATERAL (
        SELECT seq, source_id, version FROM finnor_os.work_event_evidence
        WHERE tenant_id = ${tenantId}::uuid AND work_id = previous.work_id
          AND event_type = 'evidence_version_cited' AND source_id > previous.source_id
        ORDER BY source_id, seq DESC LIMIT 1
      ) citation
      WHERE previous.source_rank < 51
    ), selected_sources AS (
      SELECT * FROM cited_sources WHERE source_rank BETWEEN 1 AND 50
    )
    SELECT source.work_id::text AS "workId", source.seq AS sequence, ${evidenceCited}::text AS type,
      source.version, '0'::text AS "sourceCount" FROM selected_sources source
    UNION ALL
    SELECT source.work_id::text, best.seq, ${evidenceObserved}::text, best.version, '0'::text
    FROM selected_sources source
    CROSS JOIN LATERAL (
      SELECT seq, version FROM finnor_os.work_event_evidence
      WHERE tenant_id = ${tenantId}::uuid AND work_id = source.work_id AND source_id = source.source_id
      ORDER BY version_number DESC, seq LIMIT 1
    ) best
    UNION ALL
    SELECT work.work_id::text, 0, ${evidenceHistoryGap}::text, NULL::jsonb, '0'::text FROM selected_work work
    WHERE EXISTS (SELECT 1 FROM finnor_os.work_event_evidence
      WHERE tenant_id = ${tenantId}::uuid AND work_id = work.work_id AND source_id IS NULL)
      OR EXISTS (SELECT 1 FROM cited_sources WHERE work_id = work.work_id AND source_rank = 51)
    UNION ALL
    SELECT NULL::text, 0, ''::text, NULL::jsonb, '0'::text WHERE NOT EXISTS (SELECT 1 FROM ready)
    ORDER BY "workId", sequence
  `;
}

type EvidenceRow = { workId: string | null; sequence: number; type: string; version: unknown; sourceCount: string };
export const deskExhibitSelection = z.object({
  sourceId: z.uuid(), versionId: z.uuid(), compare: z.literal("1").optional(),
});
type DeskExhibitSelection = z.infer<typeof deskExhibitSelection>;
const exhibitRoot = z.object({ entityType: z.enum(PE_WORLD_ROOT_TYPES), entityId: z.uuid() });

async function readDeskExhibit(
  ctx: TenantContext,
  db: Db,
  client: PoolClient,
  workId: string,
  entry: ReturnType<typeof evidenceFromWorkEvents>[number],
  selected: DeskExhibitSelection,
  dealId?: string,
) {
  const exact = [entry.cited, entry.current].find(version => version.id === selected.versionId);
  if (!exact || (selected.compare && (!entry.changed || exact.id !== entry.current.id))) return null;
  const expected = selected.compare ? [entry.cited, exact] : [exact];
  const v = evidenceSourceVersions;
  const rows = await db.select({
    id: v.id, versionNumber: v.versionNumber, contentHash: v.contentHash, asOf: v.asOf,
    root: sql<unknown>`${v.snapshot}->'worldRoot'`,
  }).from(v).where(and(eq(v.tenantId, ctx.tenantId), eq(v.scope, "tenant"),
    eq(v.sourceId, entry.sourceId), inArray(v.id, expected.map(item => item.id))));
  const root = exhibitRoot.safeParse(rows.find(row => row.id === exact.id)?.root);
  if (!root.success) return null;
  if (dealId && (root.data.entityType !== "pe_deal" || root.data.entityId !== dealId)) return null;
  if (!expected.every(version => rows.some(row => {
    const bound = exhibitRoot.safeParse(row.root);
    return row.id === version.id && row.versionNumber === version.versionNumber
      && row.asOf.getTime() === Date.parse(version.asOf) && row.contentHash === version.contentHash
      && bound.success && bound.data.entityType === root.data.entityType && bound.data.entityId === root.data.entityId;
  }))) return null;

  const [link] = await db.select({ id: workEntityLinks.id }).from(workEntityLinks)
    .where(and(eq(workEntityLinks.tenantId, ctx.tenantId), eq(workEntityLinks.workId, workId),
      eq(workEntityLinks.entityType, root.data.entityType), eq(workEntityLinks.entityId, root.data.entityId))).limit(1);
  if (!link) return null;
  const { authorize } = await import("@finnor/private-equity/src/owner-context");
  const { PeDomainError } = await import("@finnor/private-equity/src/types");
  try {
    await authorize({ auth: ctx }, root.data, [], [entry.sourceId], client);
  } catch (error) {
    if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND") return null;
    throw error;
  }

  const [source] = await db.select({ title: evidenceSources.title }).from(evidenceSources)
    .where(and(eq(evidenceSources.id, entry.sourceId), eq(evidenceSources.tenantId, ctx.tenantId))).limit(1);
  const [latest] = await db.select({ id: v.id }).from(v)
    .where(and(eq(v.tenantId, ctx.tenantId), eq(v.scope, "tenant"), eq(v.sourceId, entry.sourceId)))
    .orderBy(desc(v.versionNumber)).limit(1);
  const contents = await db.select({ id: v.id, content: v.content }).from(v)
    .where(and(eq(v.tenantId, ctx.tenantId), eq(v.scope, "tenant"), eq(v.sourceId, entry.sourceId),
      inArray(v.id, expected.map(item => item.id)), sql`octet_length(${v.content}) <= 262144`));
  const versions = expected.flatMap(item => {
    const content = contents.find(row => row.id === item.id)?.content;
    return content !== undefined && createHash("sha256").update(content).digest("hex") === item.contentHash
      ? [{ id: item.id, content }] : [];
  });
  if (!source || !latest || versions.length !== expected.length) return null;
  return { title: source.title, current: latest.id === exact.id, versions };
}

export async function readEmployeeDesk(ctx: TenantContext, workId?: string, selected?: DeskExhibitSelection) {
  const { tenantId } = ctx;
  const employeeId = requestEmployee(ctx);
  const visibility = and(eq(works.tenantId, tenantId), employeeVisibleWork(employeeId),
    workId ? eq(works.id, workId) : or(eq(works.currentOwnerId, employeeId), eq(works.assignedTo, employeeId)));
  const { rows, eventRows, evidenceRows, approvals, exceptions, investigationId, exhibit, drafts } = await withTenantTransaction(
    tenantId, { userId: employeeId, readOnly: true, isolation: "repeatable read" }, async (db, client) => {
      const rows = await db.select({
        id: works.id, instruction: works.initialInstruction, status: works.status, updatedAt: works.updatedAt,
        hasDecision: workId && ctx.role === "owner" ? sql<boolean>`EXISTS (
          SELECT 1 FROM finnor_os.work_plan_revisions p
          JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id
          WHERE p.tenant_id=${tenantId}::uuid AND p.work_id=${workId}::uuid AND p.status='active'
            AND coalesce(w.current_owner_id,w.created_by)=${employeeId}::uuid
            AND p.work_input_id=finnor_os.current_work_input_id(p.tenant_id,p.work_id)
            AND (p.planning_snapshot ? 'sourcingDecision' OR p.planning_snapshot ? 'eligibilityDecision')
        )` : sql<boolean>`false`,
        evidenceIndexInstalled: sql<boolean>`to_regclass('finnor_os.work_event_evidence_upgrade') IS NOT NULL`,
      }).from(works).where(visibility).orderBy(desc(works.updatedAt), desc(works.id)).limit(workId ? 1 : 20);
      if (!rows.length) return { rows, eventRows: [], evidenceRows: [], approvals: [], exceptions: undefined, investigationId: null, exhibit: null, drafts: [] };
      const selectedWorks = inArray(works.id, rows.map(row => row.id));

      const recentEvents = db.select({
        sequence: workEvents.seq, type: workEvents.eventType, status: workEvents.toStatus, createdAt: workEvents.createdAt,
      }).from(workEvents)
        .where(and(eq(workEvents.tenantId, tenantId), eq(workEvents.workId, works.id)))
        .orderBy(desc(workEvents.seq)).limit(5).as("recent_event");
      const eventRows = await db.select({ workId: works.id, event: {
        sequence: recentEvents.sequence, type: recentEvents.type, status: recentEvents.status, createdAt: recentEvents.createdAt,
      } }).from(works)
        .innerJoinLateral(recentEvents, sql`true`).where(and(visibility, selectedWorks))
        .orderBy(desc(recentEvents.sequence));

      const workIds = rows.map(row => row.id);
      const indexedRows = rows[0]!.evidenceIndexInstalled
        ? (await db.execute<EvidenceRow>(indexedEmployeeDeskEvidenceQuery(tenantId, workIds))).rows
        : undefined;
      const evidenceRows = indexedRows && !indexedRows.some(row => row.workId === null)
        ? indexedRows
        : (await db.execute<EvidenceRow>(employeeDeskEvidenceQuery(tenantId, workIds))).rows;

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
        .innerJoinLateral(nextApproval, sql`true`).where(and(visibility, selectedWorks))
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
      const exceptions = !workId && ctx.role === "owner"
        ? await readSupplierExceptions(db, tenantId, employeeId, { ids: workIds }) : undefined;
      const threads = employeeConversationThreads;
      const messages = employeeConversationMessages;
      const [investigation] = workId && ctx.role === "owner" ? await db.select({ id: threads.id }).from(threads)
        .where(and(eq(threads.tenantId, tenantId), eq(threads.ownerEmployeeId, employeeId),
          or(eq(threads.activeWorkId, workId), exists(db.select({ id: messages.id }).from(messages).where(and(
            eq(messages.tenantId, tenantId), eq(messages.ownerEmployeeId, employeeId),
            eq(messages.threadId, threads.id), eq(messages.workId, workId),
          ))))))
        .orderBy(desc(threads.lastActivityAt), desc(threads.id)).limit(1) : [];
      const entry = selected && evidenceFromWorkEvents(evidenceRows).find(item => item.sourceId === selected.sourceId);
      const exhibit = ctx.role === "owner" && workId && selected && entry ? await readDeskExhibit(ctx, db, client, workId, entry, selected) : null;
      const drafts = !selected && investigation && workId ? await client.query<{
        documentId: string; versionId: string; title: string; ordinal: number;
      }>(`
        SELECT d.id::text AS "documentId", v.id::text AS "versionId", d.title, v.version_ordinal AS ordinal
        FROM finnor_os.work_entity_links l
        JOIN finnor_os.documents d ON d.tenant_id=l.tenant_id AND d.id=l.entity_id AND d.archived_at IS NULL
        JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id AND h.kind='draft'
        JOIN finnor_os.document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.id=h.version_id
        WHERE l.tenant_id=$1 AND l.work_id=$2 AND l.entity_type='document' AND l.relationship='result'
          AND d.created_by=$3 AND split_part(h.head_key, ':', 1)=$3
        GROUP BY d.id,v.id,v.version_ordinal ORDER BY max(h.updated_at) DESC,v.id DESC LIMIT 10
      `, [tenantId, workId, employeeId]).then(result => result.rows) : [];
      return { rows, eventRows, evidenceRows, approvals, exceptions, investigationId: investigation?.id ?? null, exhibit, drafts };
    });
  const readableDrafts: typeof drafts = [];
  if (drafts.length) {
    // Release the desk snapshot before invoking the artifact owner's independent read gates.
    const { requireReadableArtifact } = await import("./artifacts");
    const { ArtifactError } = await import("@finnor/artifacts");
    for (const draft of drafts) {
      try {
        await requireReadableArtifact(ctx, draft.documentId);
        readableDrafts.push(draft);
      } catch (error) {
        if (!(error instanceof ArtifactError && error.code === "DOCUMENT_NOT_FOUND")) throw error;
      }
    }
  }
  return rows.map(({ id, instruction, status, updatedAt, hasDecision }) => {
    const evidence = evidenceRows.filter(item => item.workId === id);
    return {
      ...(exceptions?.has(id) ? { supplierExceptions: exceptions.get(id) } : {}),
      ...(hasDecision ? { hasDecision: true } : {}),
      id, instruction, status, updatedAt, href: `/centropy/desk/work?workId=${id}`,
      events: eventRows.filter(item => item.workId === id).map(item => item.event),
      ...(investigationId ? { investigationId } : {}),
      ...(exhibit ? { exhibit } : {}),
      ...(readableDrafts.length ? { drafts: readableDrafts } : {}),
      evidence: evidenceFromWorkEvents(evidence),
      evidenceComplete: evidence.every(item =>
        item.type !== evidenceHistoryGap && Number(item.sourceCount) <= 50 && versionRecord.safeParse(item.version).success),
      approvals: approvals.filter(item => item.workId === id).map(item => item.approval),
    };
  });
}

/** Require a single linked deal and complete citation coverage. A newer source
 * head, an unauthorized version or ambiguous root invalidates the entire cut. */
export async function readInvestigationExhibits(ctx: TenantContext, workId: string) {
  if (ctx.role !== "owner") return null;
  const employeeId = requestEmployee(ctx);
  const { tenantId } = ctx;
  return withTenantTransaction(tenantId, { userId: employeeId, readOnly: true, isolation: "repeatable read" }, async (db, client) => {
    const links = await db.selectDistinct({ dealId: workEntityLinks.entityId }).from(works)
      .innerJoin(workEntityLinks, and(eq(works.tenantId, workEntityLinks.tenantId), eq(works.id, workEntityLinks.workId)))
      .where(and(eq(works.tenantId, tenantId), eq(works.id, workId), employeeVisibleWork(employeeId),
        eq(workEntityLinks.entityType, "pe_deal"))).limit(2);
    const deal = links[0]?.dealId;
    if (links.length !== 1 || !deal) return null;
    const rows = (await db.execute<EvidenceRow>(employeeDeskEvidenceQuery(tenantId, [workId]))).rows;
    if (rows.some(row => row.type === evidenceHistoryGap || Number(row.sourceCount) > 12 ||
      !versionRecord.safeParse(row.version).success)) return null;
    const result = [];
    for (const entry of evidenceFromWorkEvents(rows)) {
      const { sourceId, current, cited, changed } = entry;
      const source = await readDeskExhibit(ctx, db, client, workId, entry, {
        sourceId, versionId: current.id, compare: changed ? "1" : undefined,
      }, deal);
      if (!source?.current) return null;
      const version = (v: Version) => ({ versionId: v.id, hash: v.contentHash, asOf: v.asOf,
        content: source.versions.find(r => r.id === v.id)!.content });
      result.push({ sourceId, ...version(current), ...(changed ? { prior: version(cited) } : {}) });
    }
    return { deal, exhibits: result.sort((a,b) => a.sourceId.localeCompare(b.sourceId)) };
  });
}
