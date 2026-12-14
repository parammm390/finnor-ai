import type { PoolClient } from 'pg';
import { z } from 'zod';
import { DOCUMENT_SOURCE_REVISION_EVENT, DOCUMENT_SOURCE_REVISION_SOURCE } from '@finnor/db';
import { canExerciseAuthorityBatchTx, lockCurrentAuthorityTx } from '@finnor/authority';
import { ExperimentRefSchema } from '../../epistemic-runtime/src/experiments';
import { AllocationContractError, sameAllocationRef } from '../../epistemic-runtime/src/allocation-contracts';
import { requireCurrentFinalizedIcPacketTx } from './ic-repository';
import type { PeMutationContext } from './types';

// A one-slot qualification of the installed disposable rebate owner. This is
// not an approval to move money, exercise the rebate, or recognize any profit.
const uuid = z.string().uuid();
export const reviewedRebateBasisSchema = z.object({
  icCaseId: uuid, decisionId: uuid, packetRevisionId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  reviewId: uuid, workId: uuid, objectiveLoopId: uuid, dealId: uuid,
  documentId: uuid, versionId: uuid, sourceByteSha256: z.string().regex(/^[a-f0-9]{64}$/),
  originalDeadlineAt: z.string().datetime({ offset: true }), resourceRef: ExperimentRefSchema,
}).strict();
export type ReviewedRebateBasis = z.infer<typeof reviewedRebateBasisSchema>;
export function reviewedRebateIntent(b: Omit<ReviewedRebateBasis, 'icCaseId'|'decisionId'|'packetRevisionId'>) {
  return { schema: 'finnor.reviewed-rebate-slot.v1', purpose: 'DISPOSABLE_PORTFOLIO_REBATE',
    workId: b.workId, objectiveLoopId: b.objectiveLoopId, dealId: b.dealId, originalDeadlineAt: b.originalDeadlineAt,
    documentId: b.documentId, versionId: b.versionId, sourceByteSha256: b.sourceByteSha256, reviewId: b.reviewId,
    resourceRef: b.resourceRef, quantity: '1', unit: 'test-award-slot' };
}
const stale = () => new AllocationContractError('STALE_INPUT', 'Current approved Work, workbook and committee packet are required');
const denied = () => new AllocationContractError('PERMITTED_CONTEXT_UNAVAILABLE', 'Permitted reviewed allocation is unavailable');

/** Re-resolve from original owners, including on idempotent replay and first
 * dispatch. Never re-label a different INVEST vote as permission for this slot. */
export async function lockReviewedArtifactVersionTx(c:Pick<PoolClient,'query'>,tenantId:string,versionId:string){
  await c.query('SELECT pg_advisory_xact_lock_shared(finnor_os.artifact_review_cut_key($1::uuid,$2::uuid))',[tenantId,versionId]);
}
export async function assertReviewedRebateBasisTx(ctx: PeMutationContext, c: PoolClient, b: ReviewedRebateBasis) {
  if (ctx.auth.role !== 'owner' || b.resourceRef.owner !== 'S5') throw denied();
  const actor = ctx.auth.employeeId ?? ctx.auth.userId;
  // The supplier decision's existing S1 read contract, under the aggregate
  // owner's current authority lock. Do not substitute a synthetic capability.
  await lockCurrentAuthorityTx(ctx.auth,c);
  const [workSourceAllowed, committeeAllowed] = await canExerciseAuthorityBatchTx(ctx.auth,[
    {operation:'query',capability:'query:pe_world_state',risk:'low',workId:b.workId,
      resources:[{type:'work',id:b.workId},{type:'document',id:b.documentId}]},
    {operation:'query',capability:'query:pe_world_state',risk:'low',resource:{type:'pe_ic_case',id:b.icCaseId}},
  ],c);
  if (!workSourceAllowed || !committeeAllowed) throw denied();
  // S5 portfolio -> current authority -> exact review version -> Work/IC.
  // Review-only writes never take the S5 portfolio lock. Acquire separately:
  // the next READ COMMITTED statement must see the writer that just released.
  await lockReviewedArtifactVersionTx(c,ctx.auth.tenantId,b.versionId);
  const result = await c.query(`
    SELECT m.semantic_checks, d.target_organization_id, v.byte_sha256, review.id review_id
      FROM finnor_os.works w
      JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id AND l.id=$4
      JOIN finnor_os.documents document ON document.tenant_id=w.tenant_id AND document.id=$9 AND document.archived_at IS NULL
      JOIN finnor_os.work_entity_links wl ON wl.tenant_id=w.tenant_id AND wl.work_id=w.id
        AND wl.entity_type='pe_ic_case' AND wl.entity_id=$5
      JOIN finnor_os.pe_ic_cases ic ON ic.tenant_id=w.tenant_id AND ic.id=$5 AND ic.state='DECIDED'
      JOIN finnor_os.pe_deals d ON d.tenant_id=ic.tenant_id AND d.id=ic.deal_id AND d.id=$6 AND d.status='active'
      JOIN finnor_os.pe_ic_decision_links dl ON dl.tenant_id=ic.tenant_id AND dl.ic_case_id=ic.id
        AND dl.decision_id=ic.final_decision_id AND dl.decision_id=$7
      JOIN finnor_os.pe_decisions decision ON decision.tenant_id=dl.tenant_id AND decision.id=dl.decision_id
        AND decision.state='final' AND decision.decision='INVEST'
      JOIN finnor_os.pe_ic_decision_proposals p ON p.tenant_id=dl.tenant_id AND p.id=dl.decision_proposal_id
        AND p.proposed_decision->>'packetRevisionId'=$8 AND p.proposed_outcome='INVEST' AND p.process_status='PROCESS_ELIGIBLE'
      JOIN finnor_os.pe_ic_memos m ON m.tenant_id=ic.tenant_id AND m.id=ic.current_memo_id AND m.id=p.memo_id
        AND m.document_id=$9 AND m.document_version_id=$10 AND m.source_completeness='COMPLETE'
      JOIN finnor_os.document_version_heads h ON h.tenant_id=m.tenant_id AND h.document_id=m.document_id
        AND h.version_id=m.document_version_id AND h.kind='current' AND h.head_key='default'
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.id=h.version_id AND v.document_id=h.document_id
        AND v.format='xlsx'
      JOIN LATERAL (SELECT r.id,r.state,r.created_at FROM finnor_os.artifact_reviews r
        WHERE r.tenant_id=v.tenant_id AND r.version_id=v.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1) review
        ON review.state='approved' AND review.id=$11 AND review.created_at<=m.created_at
      WHERE w.tenant_id=$1 AND w.id=$2 AND coalesce(w.current_owner_id,w.created_by)=$3::uuid
        AND l.deadline_at=$12::timestamptz AND clock_timestamp()<l.deadline_at
        AND l.success_condition->>'documentDecisionKind'='portfolio_rebate'
        AND l.state IN ('continue','awaiting_approval','waiting') AND w.status NOT IN ('cancelled','completed')
        AND EXISTS(SELECT 1 FROM finnor_os.work_event_waits sw
          JOIN finnor_os.integration_events e ON e.tenant_id=sw.tenant_id AND e.id=sw.matched_event_id
          JOIN finnor_os.document_versions previous ON previous.tenant_id=document.tenant_id AND previous.document_id=document.id
            AND previous.id::text=e.payload->>'previousVersionId'
          WHERE sw.tenant_id=w.tenant_id AND sw.work_id=w.id AND sw.objective_loop_id=l.id AND sw.status='satisfied'
            AND sw.resource_type='document' AND sw.resource_id=document.id AND sw.application_ref='current:default'
            AND e.source=$13 AND e.event_type=$14 AND e.trust_class='trusted_runtime' AND e.application_ref=sw.application_ref
            AND e.resource_type=sw.resource_type AND e.resource_id=sw.resource_id AND e.payload->>'versionId'=v.id::text
            AND e.payload->>'byteSha256'=v.byte_sha256 AND (document.created_by=$3::text OR EXISTS(
              SELECT 1 FROM finnor_os.external_refs r WHERE r.tenant_id=document.tenant_id AND r.internal_id=document.id AND r.entity='document'
                AND r.provider='microsoft_graph' AND r.external_object_type='microsoft_drive_item' AND r.mapping_status='mapped'
                AND NOT r.provider_deleted AND r.external_id=document.external_id AND r.provider=document.source_system
                AND r.external_id=previous.source_ref AND r.external_id=v.source_ref AND r.provider=previous.source_system AND r.provider=v.source_system)))

        AND NOT EXISTS(SELECT 1 FROM finnor_os.pe_ic_conditions con WHERE con.tenant_id=ic.tenant_id
          AND con.ic_case_id=ic.id AND con.required AND con.state NOT IN ('SATISFIED','WAIVED','SUPERSEDED'))
      FOR SHARE OF w,l,h,decision,document`, [ctx.auth.tenantId,b.workId,actor,b.objectiveLoopId,b.icCaseId,b.dealId,b.decisionId,
      b.packetRevisionId,b.documentId,b.versionId,b.reviewId,b.originalDeadlineAt, DOCUMENT_SOURCE_REVISION_SOURCE, DOCUMENT_SOURCE_REVISION_EVENT]);
  if (result.rowCount !== 1 || result.rows[0].byte_sha256!==b.sourceByteSha256 ||
      !sameAllocationRef(result.rows[0].semantic_checks?.reviewedRebateSlot,reviewedRebateIntent(b))) throw stale();
  await requireCurrentFinalizedIcPacketTx(c,ctx.auth.tenantId,b.icCaseId,b.decisionId,b.packetRevisionId);
  return String(result.rows[0].target_organization_id);
}
