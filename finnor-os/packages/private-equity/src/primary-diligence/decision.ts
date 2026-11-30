import type { PoolClient } from "pg";
import { transactionClient, type Db } from "@finnor/db";
import { sha256 } from "@finnor/planning";
import { EvidenceRootSchema, VReferenceSchema, type PrimaryIntake } from "@finnor/shared-types";
import { z } from "zod";
import type { PeMutationContext } from "../types";
import { actor, currentFinding, hash, programme, reference } from "./store";

export const DELEGATED_DILIGENCE_FINDING_EVENT = "v2.delegated_diligence_finding_checked";

export async function currentDelegatedDiligenceFinding(
  db: Db, tenantId: string, workId: string, loopId: string, lock = false,
) {
  const c = transactionClient(db);
  const [candidate] = (await c.query<{ programmeId: string; findingId: string; principalId: string }>(`
    SELECT p.id AS "programmeId", p.principal_artifact_id AS "findingId", p.principal_id AS "principalId"
    FROM finnor_os.work_plan_revisions plan
    JOIN finnor_os.works w ON w.tenant_id=plan.tenant_id AND w.id=plan.work_id
    JOIN finnor_os.v2_programmes p ON p.tenant_id=plan.tenant_id AND p.work_id=plan.work_id
      AND p.work_input_id=plan.work_input_id AND p.principal_id=COALESCE(w.current_owner_id,w.created_by)
      AND p.intake->'diligenceDecision'->>'planRevisionId'=plan.id::text
    WHERE plan.tenant_id=$1 AND plan.work_id=$2 AND plan.objective_loop_id=$3 AND plan.status='active'
      AND p.principal_artifact_id IS NOT NULL
    LIMIT 1`, [tenantId, workId, loopId])).rows;
  if (!candidate) return null;
  const ctx: PeMutationContext = { auth: { tenantId, userId: candidate.principalId, employeeId: candidate.principalId, role: "owner" } };
  try {
    if (lock) await programme(ctx, candidate.programmeId, c, true);
    const { finding, programme: p } = await currentFinding(ctx, candidate.findingId, c, lock);
    const d = await assertPrimaryDecisionCurrent(ctx, p.intake, c);
    if (p.id !== candidate.programmeId || d?.objectiveLoopId !== loopId || finding.tenantRef !== tenantId
        || finding.workRef !== workId || finding.workRevision !== d.workInputId
        || !["SUPPORTED", "CONTRADICTED"].includes(finding.conclusion)
        || !finding.actualPrimaryObservationRefs.length
        || !finding.acceptedClaims.some(ref => hash(ref) === hash(d.evidenceGap.assertionRef))) return null;
    return { id: finding.artifactId, contentDigest: finding.contentDigest, conclusion: finding.conclusion };
  } catch {
    return null;
  }
}

const decisionSchema = z.object({
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  tenantId: z.string().uuid(), principalId: z.string().uuid(),
  workId: z.string().uuid(), workInputId: z.string().uuid(), objectiveLoopId: z.string().uuid(),
  documentId: z.string().uuid(), versionId: z.string().uuid(),
  root: EvidenceRootSchema,
  sourceByteSha256: z.string().regex(/^[a-f0-9]{64}$/),
  recommendation: z.literal("obtain_primary_earnings_source"),
  evidenceGap: z.object({ kind: z.literal("primary_earnings_source_required"), assertionRef: VReferenceSchema }),
});

export async function assertPrimaryDecisionCurrent(ctx: PeMutationContext, intake: PrimaryIntake, c: PoolClient) {
  const pin = intake.diligenceDecision;
  const [plan] = (await c.query<{
    id: string; objective_loop_id: string | null; work_input_id: string; principal_id: string; record: Record<string, unknown> | null;
  }>(
    `SELECT p.id,p.objective_loop_id,p.work_input_id,COALESCE(w.current_owner_id,w.created_by) AS principal_id,
      p.planning_snapshot->'diligenceDecision' AS record
     FROM finnor_os.work_plan_revisions p
     JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id
     WHERE p.tenant_id=$1 AND p.work_id=$2 AND p.status='active'`,
    [ctx.auth.tenantId, intake.workId],
  )).rows;
  if (!pin && !plan?.record) return;
  const parsed = decisionSchema.safeParse(plan?.record);
  if (!pin || !plan || !parsed.success || plan.id !== pin.planRevisionId) throw Error("PRIMARY_DILIGENCE_DECISION_REVISION_FENCED");
  const { digest, ...preimage } = plan.record!;
  const d = parsed.data;
  const [assertion] = intake.assertions;
  if (digest !== pin.digest || digest !== sha256(preimage)
      || d.tenantId !== ctx.auth.tenantId || d.principalId !== actor(ctx) || plan.principal_id !== actor(ctx)
      || d.workId !== intake.workId || d.workInputId !== intake.expectedWorkInputId || plan.work_input_id !== d.workInputId
      || d.objectiveLoopId !== plan.objective_loop_id || intake.idempotencyKey !== `diligence-decision:${pin.planRevisionId}`
      || intake.assertions.length !== 1 || !assertion || intake.sourceProfileRefs.length !== 1
      || hash(d.evidenceGap.assertionRef) !== hash(reference("V2", assertion.assertionId, assertion.revision, assertion))) {
    throw Error("PRIMARY_DILIGENCE_DECISION_REVISION_FENCED");
  }
  if (d.root.entityType !== intake.root.entityType || d.root.entityId !== intake.root.entityId) {
    throw Error("PRIMARY_DILIGENCE_INVESTMENT_ROOT_FENCED");
  }
  const current = (await c.query(
    `SELECT 1 FROM finnor_os.documents d
     JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
       AND h.kind='current' AND h.head_key='default'
     JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
     JOIN finnor_os.work_objective_loops o ON o.tenant_id=d.tenant_id AND o.id=$5 AND o.work_id=$6
     WHERE d.tenant_id=$1 AND d.id=$2 AND d.archived_at IS NULL AND h.version_id=$3 AND v.byte_sha256=$4
       AND o.deadline_at>clock_timestamp() AND o.state NOT IN ('completed','failed','cancelled')`,
    [ctx.auth.tenantId, d.documentId, d.versionId, d.sourceByteSha256, d.objectiveLoopId, intake.workId],
  )).rowCount;
  if (!current) throw Error("PRIMARY_DILIGENCE_SOURCE_OR_DEADLINE_FENCED");
  return d;
}
