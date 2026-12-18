import { sql, type SQL } from "drizzle-orm";
import { evaluateAuthority } from "@finnor/authority";
import { DOCUMENT_SOURCE_REVISION_EVENT, DOCUMENT_SOURCE_REVISION_SOURCE, withTenant } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { z } from "zod";

const wakeSource = z.object({
  eventId: z.uuid(), documentId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  previousVersionId: z.uuid(), versionId: z.uuid(),
});

export type DocumentWakeBinding = {
  workId: string; workInputId: string; objectiveLoopId: string; objectiveRevision: number;
  incumbentPlanRevisionId: string; incumbentPlanRevision: number;
};

type WakeVersion = { source_ref: string | null | SQL; source_system: string | null | SQL };

/** The principal created the document, or both versions arrive through its mapped SharePoint drive item. */
export function wakeDocumentReadable(tenantId: string, documentId: string, principalId: string, before: WakeVersion, after: WakeVersion) {
  return sql`d.tenant_id=${tenantId}::uuid AND d.id=${documentId}::uuid AND d.archived_at IS NULL
    AND (d.created_by=${principalId} OR EXISTS (
      SELECT 1 FROM finnor_os.external_refs r
      WHERE r.tenant_id=d.tenant_id AND r.internal_id=d.id AND r.entity='document'
        AND r.provider='microsoft_graph' AND r.external_object_type='microsoft_drive_item'
        AND r.mapping_status='mapped' AND NOT r.provider_deleted
        AND r.external_id=d.external_id AND r.provider=d.source_system
        AND r.external_id=${before.source_ref} AND r.external_id=${after.source_ref}
        AND r.provider=${before.source_system} AND r.provider=${after.source_system}
    ))`;
}

async function canReadWorkDocument(ctx: TenantContext, workId: string, documentId: string) {
  const authority = await evaluateAuthority(ctx, { operation: "query", capability: "query:pe_world_state",
    risk: "low", workId, resources: [{ type: "work", id: workId }, { type: "document", id: documentId }],
  });
  return authority.outcome === "allowed" && authority.reasonCode === "grant_allows";
}

/** Registration needs a readable live head. Consumption checks both versions and the current owner again. */
export async function canRegisterDocumentWake(ctx: TenantContext, workId: string, documentId: string) {
  const { tenantId, employeeId } = ctx;
  if (!employeeId || !z.uuid().safeParse(documentId).success || !(await canReadWorkDocument(ctx, workId, documentId))) return false;
  return withTenant(tenantId, async db => {
    const head = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
    const readable = wakeDocumentReadable(tenantId, documentId, employeeId, head, head);
    const result = await db.execute(sql`
      SELECT 1 FROM finnor_os.documents d
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
      WHERE ${readable} AND h.kind='current' AND h.head_key='default'`);
    return result.rows.length === 1;
  }, employeeId);
}

export async function authorizedDocumentWake(ctx: TenantContext, binding: DocumentWakeBinding) {
  const principalId = ctx.employeeId;
  if (!principalId) return null;
  const { tenantId } = ctx;
  const source = await withTenant(tenantId, async db => {
    const result = await db.execute(sql`
      SELECT e.id AS "eventId", e.resource_id AS "documentId", e.payload->>'byteSha256' AS digest,
        e.payload->>'versionId' AS "versionId", e.payload->>'previousVersionId' AS "previousVersionId"
      FROM finnor_os.work_wake_claims c
      JOIN finnor_os.work_event_waits w
        ON w.tenant_id=c.tenant_id AND w.id=c.wait_id AND w.objective_loop_id=c.objective_loop_id
        AND w.work_id=c.work_id AND w.matched_event_id=c.integration_event_id
      JOIN finnor_os.integration_events e ON e.tenant_id=c.tenant_id AND e.id=c.integration_event_id
        AND e.resource_type='document' AND e.resource_id=w.resource_id AND e.application_ref=w.application_ref
      JOIN finnor_os.documents d ON d.tenant_id=e.tenant_id AND d.id=e.resource_id
      JOIN finnor_os.works work ON work.tenant_id=c.tenant_id AND work.id=c.work_id
      JOIN finnor_os.users principal ON principal.tenant_id=c.tenant_id
        AND principal.id=coalesce(work.current_owner_id,work.created_by) AND principal.status='active'
      WHERE c.tenant_id=${tenantId}::uuid AND c.work_id=${binding.workId}::uuid
        AND c.objective_loop_id=${binding.objectiveLoopId}::uuid AND c.objective_revision=${binding.objectiveRevision}
        AND w.plan_revision_id=${binding.incumbentPlanRevisionId}::uuid AND c.cause='event' AND w.status='satisfied'
        AND e.event_type=${DOCUMENT_SOURCE_REVISION_EVENT} AND w.expected_event_type=e.event_type
        AND e.source=${DOCUMENT_SOURCE_REVISION_SOURCE} AND e.trust_class='trusted_runtime'
        AND w.resource_type='document' AND w.application_ref='current:default'
        AND d.archived_at IS NULL AND principal.id=${principalId}::uuid
      ORDER BY c.claimed_at DESC,c.id DESC LIMIT 1
    `);
    return wakeSource.safeParse(result.rows[0]);
  }, principalId);
  if (!source.success) return null;
  const { documentId } = source.data;
  if (!(await canReadWorkDocument(ctx, binding.workId, documentId))) return null;
  return { ...source.data, tenantId, principalId };
}
