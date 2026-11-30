import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { loadDocumentVersion } from "@finnor/data-platform";
import { exactInstant, withTenant } from "@finnor/db";
import { sha256 } from "@finnor/planning";
import { DiligenceAssertionSchema, EvidenceRootSchema, type TenantContext } from "@finnor/shared-types";
import { z } from "zod";
import { compareDiligenceEarnings } from "./diligence-earnings";
import { authorizedDocumentWake, type DocumentWakeBinding } from "./document-wake";

const mediaType = "application/json";
const evidence = z.object({
  schema: z.literal("finnor.reported-diligence-earnings.v1"),
  assertion: DiligenceAssertionSchema,
}).strict();

function readEvidence(retained: Awaited<ReturnType<typeof loadDocumentVersion>>) {
  if (!retained || retained.version.media_type !== mediaType || retained.bytes.length > 65_536
      || createHash("sha256").update(retained.bytes).digest("hex") !== retained.version.byte_sha256) return null;
  try {
    const parsed = evidence.safeParse(JSON.parse(retained.bytes.toString("utf8")));
    return parsed.success ? { assertion: parsed.data.assertion, byteSha256: retained.version.byte_sha256 } : null;
  } catch { return null; }
}

export async function evaluateDiligenceWake(ctx: TenantContext, binding: DocumentWakeBinding, investment: unknown) {
  if (process.env.NODE_ENV === "production") return null;
  const root = EvidenceRootSchema.safeParse(investment);
  if (!root.success) return null;
  const source = await authorizedDocumentWake(ctx, binding);
  if (!source) return null;
  const { tenantId, principalId, documentId, versionId, previousVersionId, digest } = source;
  return withTenant(tenantId, async db => {
    const [{ decisionAt } = {}] = (await db.execute<{ decisionAt: string }>(sql`
      SELECT ${exactInstant(sql`clock_timestamp()`)} AS "decisionAt"
      FROM finnor_os.documents d
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
        AND h.kind='current' AND h.head_key='default'
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
      WHERE d.tenant_id=${tenantId}::uuid AND d.id=${documentId}::uuid AND d.archived_at IS NULL
        AND d.created_by=${principalId} AND h.version_id=${versionId}::uuid AND v.media_type=${mediaType}
        AND v.parent_version_id=${previousVersionId}::uuid AND v.byte_sha256=${digest}
    `)).rows;
    if (!decisionAt) return null;
    const original = readEvidence(await loadDocumentVersion(db, tenantId, documentId, previousVersionId));
    const revised = readEvidence(await loadDocumentVersion(db, tenantId, documentId, versionId));
    if (!original || !revised || original.assertion.assertionId !== revised.assertion.assertionId
        || revised.assertion.revision !== original.assertion.revision + 1) return null;
    const target = original.assertion.subject.entityId;
    const anchored = (await db.execute(sql`
      SELECT 1 FROM finnor_os.work_entity_links l
      LEFT JOIN finnor_os.pe_deals d ON d.tenant_id=l.tenant_id AND l.entity_type='pe_deal' AND d.id=l.entity_id
      LEFT JOIN finnor_os.pe_opportunities o ON o.tenant_id=l.tenant_id AND l.entity_type='pe_opportunity' AND o.id=l.entity_id
      WHERE l.tenant_id=${tenantId}::uuid AND l.work_id=${binding.workId}::uuid
        AND l.entity_type=${root.data.entityType} AND l.entity_id=${root.data.entityId}::uuid
        AND (d.target_organization_id=${target}::uuid OR o.target_organization_id=${target}::uuid
          OR (l.entity_type='external_organization' AND l.entity_id=${target}::uuid))
      LIMIT 1
    `)).rows.length > 0;
    if (!anchored) return null;
    const body = {
      ...binding, tenantId, principalId, decisionAt, eventId: source.eventId, documentId, versionId, previousVersionId,
      root: root.data, incumbentByteSha256: original.byteSha256, sourceByteSha256: revised.byteSha256,
      ...compareDiligenceEarnings(original.assertion, revised.assertion),
    };
    return { ...body, digest: sha256(body) };
  }, principalId);
}
