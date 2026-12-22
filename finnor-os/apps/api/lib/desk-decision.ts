import { z } from "zod";
import { withTenantTransaction } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { PORTFOLIO_REBATE_METHOD } from "@finnor/private-equity/src/economic-orchestration/eligibility-distribution";
import { getIcWorkspace } from "@finnor/private-equity/src/ic-repository";
import { icContext } from "./ic";
import { requireVisibleWork } from "./work-access";
import { bindCanvasChoices } from "./canvas-choices";
import { decisionHistory, verifyFinance } from "./desk-decision-view";

type Owners = {
  commercial: () => Promise<unknown>;
  finance: (selection: { id: string; workId: string; effectId: string }) => Promise<unknown>;
};

// Never look up a posting by amount, a thread by title, or a plan by recency.
// A joined detail is available only for one unambiguous original input. The
// ordinary Work and its individual obligations remain readable independently.
export async function readDeskDecision(auth: TenantContext, workId: string, settlements: readonly unknown[],
  owners: Owners, signal: AbortSignal) {
  const { tenantId, employeeId } = auth;
  if (auth.role !== "owner" || !employeeId || employeeId !== auth.userId || settlements.length > 1) return null;
  const settlement = z.object({ effectId:z.uuid(), planRevisionId:z.uuid(), decisionDigest:z.string(),
    preparedAction:z.unknown(), verifiedReceipt:z.unknown(), settledAt:z.string().nullable() }).nullable().parse(settlements[0] ?? null);
  const prepared = z.object({ workId:z.uuid(), tenantId:z.uuid(), effectId:z.uuid(), planRevisionId:z.uuid(),
    sourceVersionId:z.uuid(), sourceByteSha256:z.string(), documentId:z.uuid(), originalDeadlineAt:z.iso.datetime(),
    allocation:z.object({id:z.string(),version:z.string(),contentDigest:z.string(),owner:z.string()})
  }).safeParse(settlement?.preparedAction).data;
  async function observe() {
    return withTenantTransaction(tenantId, { userId: auth.userId, readOnly: true, isolation: "repeatable read" }, async (db, client) => {
      await requireVisibleWork(auth, workId, db);
      const result = await client.query(`
        SELECT m.thread_id,m.id message_id,p.id,p.work_input_id,p.objective_loop_id,p.planner_attempt_id,
          p.status,p.planning_snapshot->'sourcingDecision' AS sourcing,
          p.planning_snapshot->'eligibilityDecision' AS eligibility,
          coalesce(a.revision,1) rights,l.revision,
          (l.max_actions=0 AND l.state='waiting' AND w.status='waiting'
            AND coalesce(w.current_owner_id,w.created_by)=$2) AS read_only_wait,
          l.max_steps-l.step_count steps, l.max_actions-l.action_count actions, l.max_queries-l.query_count queries,
          (l.max_estimated_cost_micros-l.reserved_estimated_cost_micros)::text AS micros,
          to_char(l.deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline,
          h.version_id,v.byte_sha256,
          (SELECT max(seq) FROM finnor_os.work_events WHERE tenant_id=w.tenant_id AND work_id=w.id) seq,
          (SELECT max(checked_at)::text FROM finnor_os.standing_settlement_readbacks
            WHERE tenant_id=w.tenant_id AND effect_id=$5) readback,
          ARRAY(SELECT q.problem #> '{limits,reviewedBasis}' FROM finnor_os.s5_reservation_origins o
            JOIN finnor_os.s5_reservations r USING(tenant_id,reservation_id)
            JOIN finnor_os.s5_proposals q ON q.tenant_id=r.tenant_id AND q.content_digest=r.allocation_digest
            WHERE o.tenant_id=w.tenant_id AND o.reservation_id=$6::jsonb->>'id' AND o.body->'ref'=$6::jsonb
              AND q.problem #>> '{limits,workId}'=w.id::text LIMIT 2) AS bases,
          ARRAY(SELECT record_id FROM finnor_os.s7_economic_records r
            WHERE $5::uuid IS NOT NULL AND r.tenant_id=w.tenant_id AND r.principal_id=$2 AND r.kind='MEASUREMENT'
              AND r.body #>> '{payload,entryKind}'='ACCOUNTING_LINE'
              AND r.body #>> '{payload,entry,priceLeakageBasis,supplierCredit,effectId}'=$5::uuid::text
              ORDER BY record_id LIMIT 2) postings
        FROM finnor_os.works w
        JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=$2 AND u.status='active'
        JOIN finnor_os.work_plan_revisions p ON p.tenant_id=w.tenant_id AND p.work_id=w.id
        JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.id=p.objective_loop_id AND l.work_id=w.id
        LEFT JOIN finnor_os.employee_conversation_messages m ON m.tenant_id=w.tenant_id AND m.owner_employee_id=$2
          AND m.work_id=w.id AND m.work_input_id=p.work_input_id AND m.role='assistant'
          AND m.outcome_refs @> jsonb_build_array(jsonb_build_object('kind','objective_loop','id',l.id::text),
            jsonb_build_object('kind','work','id',w.id::text))
        LEFT JOIN finnor_os.authority_states a ON a.tenant_id=w.tenant_id
        LEFT JOIN finnor_os.document_version_heads h ON h.tenant_id=w.tenant_id AND h.kind='current' AND h.head_key='default'
          AND h.document_id::text=coalesce(p.planning_snapshot #>> '{sourcingDecision,documentId}',
            p.planning_snapshot #>> '{eligibilityDecision,documentId}')
        LEFT JOIN finnor_os.document_versions v ON v.tenant_id=w.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
        WHERE w.tenant_id=$1 AND w.id=$3
          AND (m.id IS NOT NULL OR (w.current_owner_id=$2 AND p.status='active'))
          AND (p.id=$4 OR ($4::uuid IS NULL AND p.status='active'
          AND p.work_input_id=finnor_os.current_work_input_id(w.tenant_id,w.id)))
        LIMIT 2`, [tenantId, employeeId, workId, settlement?.planRevisionId ?? null, settlement?.effectId ?? null, prepared?.allocation ?? null]);
      return result.rowCount === 1 ? result.rows[0] : null;
    });
  }
  const prior = await observe();
  if (!prior) return null;
  signal.throwIfAborted();
  const proposal = (prior.sourcing || prior.eligibility) && !settlement?.settledAt
    ? await owners.commercial().catch(() => null) : null;
  // The reservation names the committee decision. Only a lawful read of
  // the committee can identify its actual ballots, even after correction.
  const readCommittee = async () => {
    if (!prepared || prepared.tenantId!==tenantId || prepared.workId!==workId ||
        prepared.effectId!==settlement?.effectId || prepared.planRevisionId!==prior.id || prior.bases.length!==1) return null;
    const b = prior.bases[0];
    if (!b || b.workId!==workId || b.objectiveLoopId!==prior.objective_loop_id || b.documentId!==prepared.documentId ||
        b.versionId!==prepared.sourceVersionId || b.sourceByteSha256!==prepared.sourceByteSha256 ||
        Date.parse(b.originalDeadlineAt)!==Date.parse(prepared.originalDeadlineAt) || !z.uuid().safeParse(b.icCaseId).success) return null;
    const ic = await getIcWorkspace(icContext(auth), { icCaseId:b.icCaseId });
    if (ic.viewer.employeeId!==employeeId || ic.case.id!==b.icCaseId || ic.case.dealId!==b.dealId ||
        ic.decision?.id!==b.decisionId || ic.decisionProof?.decisionId!==b.decisionId ||
        ic.packetRevision?.id!==b.packetRevisionId || ic.memo?.documentVersionId!==prepared.sourceVersionId) return null;
    const votes = ic.votes.filter(v => v.packetRevisionId===b.packetRevisionId && v.memoId===ic.memo?.id);
    if (!votes.length || new Set(votes.map(v => v.id)).size!==votes.length) return null;
    return decisionHistory.shape.committee.parse({ reservationId:prepared.allocation.id, decisionId:b.decisionId,
      versionId:b.versionId, packet:b.packetRevisionId, votes });
  };
  const committee = await readCommittee().catch(() => null);
  const history = settlement?.verifiedReceipt && prior.postings.length === 1
    ? await owners.finance({ id: prior.postings[0], workId, effectId: settlement.effectId }).catch(() => null) : null;
  signal.throwIfAborted();
  const current = await observe();
  if (!current || JSON.stringify(current) !== JSON.stringify(prior)) return null;
  const checkedAt = new Date().toISOString();
  const binding = {
    tenantId, employeeId, workId, threadId: current.thread_id, messageId: current.message_id,
    workInputId: current.work_input_id, objectiveLoopId: current.objective_loop_id, planRevisionId: current.id,
    plannerAttemptId: current.planner_attempt_id, authorityRevision: current.rights, checkedAt,
  };
  const proposalData = z.object({
    workId:z.uuid(), workInputId:z.uuid(), objectiveLoopId:z.uuid(), tenantId:z.uuid(), employeeId:z.uuid(),
    planRevisionId:z.uuid(), plannerAttemptId:z.uuid().nullable(), authorityRevision:z.int(),
    deadlineAt:z.iso.datetime(), latestExclusive:z.iso.datetime(), versionId:z.uuid(), sourceByteSha256:z.string(),
    decisionDigest:z.string(), authorityGranted:z.literal(false), priorVoteAppliesToProposal:z.literal(false),
    remaining:z.object({steps:z.int(),actions:z.int(),queries:z.int(),estimatedCostMicros:z.string()}),
  }).safeParse(proposal);
  const p = proposalData.data;
  const wake = current.sourcing ?? current.eligibility;
  const bound = p && wake && p.workId===workId && p.tenantId===tenantId && p.employeeId===employeeId &&
    p.workInputId===binding.workInputId && p.objectiveLoopId===binding.objectiveLoopId && p.authorityRevision===current.rights &&
    p.planRevisionId===current.id && p.plannerAttemptId===binding.plannerAttemptId && p.decisionDigest===wake.digest &&
    p.versionId===current.version_id && p.sourceByteSha256===current.byte_sha256 && p.deadlineAt===current.deadline &&
    current.status==='active' && current.revision===wake.objectiveRevision && Date.now()<Date.parse(p.latestExclusive) &&
    p.remaining.steps===current.steps && p.remaining.actions===current.actions && p.remaining.queries===current.queries &&
    p.remaining.estimatedCostMicros===current.micros;
  const commercial = bound && current.sourcing ? bindCanvasChoices(proposal, {
    ...binding, plans:[{ id:current.id, status:current.status, planningSnapshot:{ sourcingDecision:wake } }],
    documents:[{documentId:wake.documentId,versionId:current.version_id,contentHash:current.byte_sha256}],
  }) : null;
  const rebate = bound && current.eligibility && p.decisionDigest===settlement?.decisionDigest
    ? decisionHistory.shape.rebate.safeParse(proposal).data ?? null : null;
  const monitoredRebate = bound && !settlement && current.read_only_wait && !current.sourcing
    && current.eligibility?.method === PORTFOLIO_REBATE_METHOD
    ? decisionHistory.shape.monitoredRebate.safeParse(proposal).data : undefined;
  const finance = verifyFinance(history, workId, settlements[0]);
  if (!commercial && !rebate && !monitoredRebate && !finance && !committee) return null;
  return decisionHistory.parse({ ...binding, commercial, rebate, finance, committee,
    ...(monitoredRebate ? { monitoredRebate } : {}) });
}
