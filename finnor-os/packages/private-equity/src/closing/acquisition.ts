import type { PoolClient } from "pg";
import { sha256 } from "@finnor/planning";
import type { ClosingSpec, ClosingWorkContinuation } from "@finnor/shared-types";
import { z } from "zod";
import { ClosingError } from "./contracts";

const decisionSchema = z.object({
  digest: z.string(), workId: z.uuid(), workInputId: z.uuid(), objectiveLoopId: z.uuid(),
  objectiveRevision: z.number().int().positive(), dealId: z.uuid(), tenantId: z.uuid(), principalId: z.uuid(),
  documentId: z.uuid(), versionId: z.uuid(), sourceByteSha256: z.string(),
  profileId: z.string(), profileDigest: z.string(),
  recommendation: z.enum(["keep_incumbent_schedule", "accelerate_subject_to_conditions"]),
  latestSafeDate: z.iso.date(),
}).passthrough();

export async function isClosingAcquisitionHeadCurrent(c: PoolClient, tenantId: string,
  binding: NonNullable<ClosingSpec["acquisitionDecision"]>) {
  const current = await c.query(`
    SELECT 1 FROM finnor_os.documents d
    JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      AND h.kind='current' AND h.head_key='default'
    JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
    WHERE d.tenant_id=$1 AND d.id=$2 AND d.archived_at IS NULL AND h.version_id=$3 AND v.byte_sha256=$4
  `, [tenantId, binding.documentId, binding.versionId, binding.byteSha256]);
  return current.rows.length === 1;
}

export async function bindClosingAcquisitionDecision(c: PoolClient, input: {
  spec: ClosingSpec; workId: string; workInputId: string; principalId: string; profileDigest: string;
  continuation?: ClosingWorkContinuation;
}) {
  const { spec, workId, workInputId, principalId, profileDigest, continuation } = input;
  const anchor = spec.acquisitionDecision;
  const [{ id, status, record } = {}] = (await c.query<{
    id: string; status: string; record: unknown;
  }>(`
    SELECT id, status, planning_snapshot->'acquisitionDecision' AS record
    FROM finnor_os.work_plan_revisions
    WHERE tenant_id=$1 AND work_id=$2 AND work_input_id=$3 AND planning_snapshot ? 'acquisitionDecision'
    ORDER BY revision DESC LIMIT 1
  `, [spec.tenantId, workId, workInputId])).rows;
  if (!id && !anchor) return null;
  const parsed = decisionSchema.safeParse(record);
  if (!anchor || !continuation || spec.environment !== "DEVELOPMENT" || status !== "active"
      || id !== anchor.planRevisionId || !parsed.success) {
    throw new ClosingError("CLOSING_ACQUISITION_DECISION_CHANGED_OR_UNAVAILABLE", 409);
  }
  const { digest, ...decision } = parsed.data;
  if (digest !== anchor.decisionDigest || sha256(decision) !== digest || decision.workId !== workId
      || decision.workInputId !== workInputId || decision.objectiveLoopId !== continuation.objectiveLoopId
      || decision.objectiveRevision !== continuation.objectiveRevision || decision.dealId !== spec.transactionId
      || decision.tenantId !== spec.tenantId || decision.principalId !== principalId
      || decision.documentId !== anchor.documentId || decision.versionId !== anchor.versionId
      || decision.sourceByteSha256 !== anchor.byteSha256 || decision.profileId !== spec.profileId
      || decision.profileDigest !== profileDigest) {
    throw new ClosingError("CLOSING_ACQUISITION_DECISION_CHANGED_OR_UNAVAILABLE", 409);
  }
  if (!await isClosingAcquisitionHeadCurrent(c, spec.tenantId, anchor)) {
    throw new ClosingError("CLOSING_ACQUISITION_SOURCE_HEAD_CHANGED", 409);
  }
  return { documentKey: `document:${anchor.documentId}`,
    deadlineAt: Date.parse(decision.latestSafeDate + "T00:00:00.000Z") + 86_400_000 };
}
