import { createHash } from "node:crypto";
import type { PeClient } from "./repository";

export interface IcCanvasEvidence {
  revision: string;
  documents: Array<{
    documentId: string;
    pinnedVersionId: string;
    pinnedContentHash: string;
    currentVersionId: string | null;
    currentContentHash: string | null;
  }>;
  evidence: Array<{
    sourceId: string;
    pinnedVersionId: string;
    pinnedContentHash: string;
    currentVersionId: string;
    currentContentHash: string;
  }>;
  historical: boolean;
}

/** Read the immutable IC dependencies and their live owner heads separately.
 * A newer head does not rewrite the document or run that the case pins. */
export async function readIcCanvasEvidenceTx(
  client: PeClient,
  tenantId: string,
  basis: { caseId: string; memoId: string; recommendationId: string; runId: string },
): Promise<IcCanvasEvidence | null> {
  const params = [tenantId, basis.caseId, basis.memoId, basis.recommendationId, basis.runId];
  const { rows: [pins] } = await client.query<{ documents: string[]; evidence: string[] }>(`
    WITH refs AS (
      SELECT link.document_version_id::text AS document, link.evidence_version_id::text AS evidence
        FROM finnor_os.pe_ic_source_links link
       WHERE link.tenant_id=$1 AND link.ic_case_id=$2 AND link.owner_id IN ($3,$4)
      UNION
      SELECT memo.document_version_id::text, NULL
        FROM finnor_os.pe_ic_memos memo
       WHERE memo.tenant_id=$1 AND memo.ic_case_id=$2 AND memo.id=$3
      UNION
      SELECT CASE WHEN ref->>'kind' IN ('artifact_anchor','committee_financial_assertion','cited_entry_exhibit')
                  THEN ref->>'versionId' END,
             CASE WHEN ref->>'kind'='evidence_version' THEN ref->>'versionId' END
        FROM finnor_os.underwriting_runs run
       CROSS JOIN LATERAL jsonb_each(run.input_snapshot->'values') AS input(node_id, body)
       CROSS JOIN LATERAL jsonb_array_elements(input.body->'provenance') AS ref
       WHERE run.tenant_id=$1 AND run.id=$5
    )
    SELECT coalesce(array_agg(document ORDER BY document) FILTER (WHERE document IS NOT NULL),'{}') AS documents,
           coalesce(array_agg(evidence ORDER BY evidence) FILTER (WHERE evidence IS NOT NULL),'{}') AS evidence
    FROM refs`, params);
  const documentPins = [...new Set(pins?.documents ?? [])];
  const evidencePins = [...new Set(pins?.evidence ?? [])];
  const documents = documentPins.length ? (await client.query<IcCanvasEvidence["documents"][number]>(`
    SELECT pinned.document_id::text AS "documentId", pinned.id::text AS "pinnedVersionId",
           pinned.byte_sha256 AS "pinnedContentHash", current.id::text AS "currentVersionId",
           current.byte_sha256 AS "currentContentHash"
      FROM finnor_os.document_versions pinned
      JOIN finnor_os.documents d ON d.tenant_id=pinned.tenant_id AND d.id=pinned.document_id AND d.archived_at IS NULL
      LEFT JOIN finnor_os.document_version_heads head ON head.tenant_id=d.tenant_id AND head.document_id=d.id
        AND head.kind='current' AND head.head_key='default'
      LEFT JOIN finnor_os.document_versions current ON current.tenant_id=head.tenant_id
        AND current.document_id=head.document_id AND current.id=head.version_id
     WHERE pinned.tenant_id=$1 AND pinned.id=ANY($2::uuid[])
     ORDER BY pinned.document_id,pinned.id`, [tenantId, documentPins])).rows : [];
  const evidence = evidencePins.length ? (await client.query<IcCanvasEvidence["evidence"][number]>(`
    SELECT pinned.source_id::text AS "sourceId", pinned.id::text AS "pinnedVersionId",
           pinned.content_hash AS "pinnedContentHash", current.id::text AS "currentVersionId",
           current.content_hash AS "currentContentHash"
      FROM finnor_os.evidence_source_versions pinned
      JOIN LATERAL (
        SELECT id,content_hash FROM finnor_os.evidence_source_versions
        WHERE tenant_id=pinned.tenant_id AND source_id=pinned.source_id ORDER BY version_number DESC LIMIT 1
      ) current ON true
     WHERE pinned.tenant_id=$1 AND pinned.id=ANY($2::uuid[])
     ORDER BY pinned.source_id,pinned.id`, [tenantId, evidencePins])).rows : [];
  if (documents.length !== documentPins.length || evidence.length !== evidencePins.length) return null;
  const historical = [...documents, ...evidence].some(ref => ref.currentVersionId !== null && ref.currentVersionId !== ref.pinnedVersionId);
  const revision = createHash("sha256").update(JSON.stringify([basis, documents, evidence])).digest("hex");
  return { revision, documents, evidence, historical };
}
