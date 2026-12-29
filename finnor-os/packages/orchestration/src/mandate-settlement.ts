import type { ObjectiveSuccessCondition } from "../../shared-types/src/objectives";
import type { PoolClient } from "pg";
import type { AcceptedMandate, Intent } from "../../shared-types/src/mandate-v1";
import type { FinanceAssessment, MissionPolicyState } from "../../shared-types/src/mission-ports";
import { economicRequirements, fixed, proofDuties } from "./mandate-intake";

type Measures = FinanceAssessment["supplementary"];

// Re-evaluate old Work without changing its accepted JSON. A later direction
// can add a duty but cannot discharge one by omitting it.
export function settlementDuties(m: AcceptedMandate, policy?: MissionPolicyState, values?: Measures) {
  const required = economicRequirements(m.wording);
  const merge = (terms?: Intent["requirements"]) => {
    if (terms) for (const key of Object.keys(terms) as (keyof typeof terms)[]) required[key] ||= terms[key];
  };
  merge(m.intent.requirements);
  if (policy) {
    merge(policy.requirements);
    merge(economicRequirements(policy.instruction));
  }
  const missing: string[] = [];
  const cash = values?.programme && values.collectedCash;
  if (required.collections && !cash) missing.push(proofDuties.collections);
  else if (required.collections && required.positive && cash && fixed(cash.lower) <= fixed(values?.laterRefunds ?? "0"))
    missing.push("positive collections after ledger refunds");
  const delta = values?.programme && values.incrementalCash;
  if (required.incremental && !delta) missing.push(proofDuties.incremental);
  else if (required.incremental && required.positive && delta &&
      (fixed(delta.lower) <= 0n || fixed(values?.lifecycleCashLower ?? "0") <= 0n))
    missing.push("positive incremental cash after ledger costs");
  const minimum = values?.programme && values.minimumUnrestrictedCash;
  if (required.liquidity && minimum === undefined) missing.push(proofDuties.liquidity);
  if (minimum !== undefined && m.basis?.liquidityFloor && fixed(minimum) < fixed(m.basis.liquidityFloor))
    missing.push("resolution of the dated ledger cash floor breach");
  if (values?.programmeProfitLower && m.intent.target && fixed(values.programmeProfitLower) < fixed(m.intent.target))
    missing.push("independent ledger reconciliation of the lower programme result after corrections");
  if (values?.financialExceptions?.length) missing.push("resolution of independent finance exceptions");
  if (m.basis?.commitments?.some(c => c.supply) && !values?.obligationStatement?.treasury)
    missing.push("independent reconciliation of deliveries, service release, invoices and clearing");
  else if (required.obligations && !values?.obligationStatement) missing.push(proofDuties.obligations);
  if (required.unbound) missing.push("independent evidence for the additional completion terms in the owner instruction");
  return missing;
}

// Only the server prefix can use the independent assessment in place of
// manual verification. Do not issue an unbudgeted query or use prior Work
// as proof of an extra condition.
export function additionalDuties(criteria: ObjectiveSuccessCondition["criteria"]) {
  return criteria.slice(3).flatMap((c, n) => {
    if (c.kind === "no_open_execution" || c.kind === "independently_attributed_net_profit") return [];
    if (c.kind === "all_objective_effects_verified") return c.minimumCount === 0 ? [] :
      [`proof of at least ${c.minimumCount} new verified objective effects for condition ${n + 4}`];
    return [`independent proof of condition ${n + 4} (${c.kind.replaceAll("_", " ")})`];
  });
}

type Proof = { action: string; approval: string; effect: string; task: string; receipt: string; event: string };

// This lane has no authority to initiate or repair an action. A task already
// settled under a different instruction can cease to be a blocker, but cannot
// count toward new work or authorize a write. Unknown action classes stay open.
export async function inspectSettlementTx(client: PoolClient, m: AcceptedMandate) {
  const { rows: [state] } = await client.query<{ open: boolean; proofs: Proof[] }>(`
    WITH actions AS (
      SELECT * FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2
    ), settled AS (
      SELECT a.id AS action, approval.id AS approval, e.id AS effect, t.id AS task, d.id AS receipt, b.id AS event
      FROM actions a
      JOIN finnor_os.business_effects e ON e.tenant_id=$1 AND e.id=a.business_effect_id AND e.domain_action_id=a.id
      JOIN finnor_os.work_inputs prior ON prior.tenant_id=$1 AND prior.work_id=$2
        AND prior.instruction_id=a.instruction_id
      JOIN finnor_os.work_events intake ON intake.tenant_id=$1 AND intake.work_id=$2
        AND intake.event_type IN ('input_received','recovery_input_received') AND intake.payload->>'workInputId'=$4
      JOIN finnor_os.authority_approval_requests approval ON approval.tenant_id=$1 AND approval.domain_action_id=a.id
        AND approval.business_effect_id=e.id AND approval.business_effect_hash=e.semantic_hash AND approval.status='approved'
      JOIN finnor_os.tasks t ON t.tenant_id=$1 AND t.work_id=$2 AND t.id::text=a.payload#>>'{taskRef,taskId}'
      JOIN finnor_os.business_events b ON b.tenant_id=$1 AND b.entity_type='task' AND b.entity_id=t.id
        AND b.source='universal_action' AND b.event_type='task_updated'
        AND b.payload->>'domainActionId'=a.id::text AND b.payload->>'status'='done'
      JOIN finnor_os.workflow_steps s ON s.tenant_id=$1 AND s.domain_action_id=a.id AND s.business_effect_id=e.id
      JOIN finnor_os.workflow_runs r ON r.tenant_id=$1 AND r.id=s.workflow_run_id AND r.work_id=$2
      JOIN finnor_os.commands c ON c.tenant_id=$1 AND c.id=r.command_id
      JOIN finnor_os.integration_operations i ON i.tenant_id=$1 AND i.business_effect_id=e.id AND i.workflow_step_id=s.id
      JOIN finnor_os.decision_receipts d ON d.tenant_id=$1 AND d.work_id=$2 AND d.workflow_step_id=s.id
        AND d.domain_action_id=a.id AND d.business_effect_id=e.id AND d.workflow_run_id=r.id
      WHERE a.status='completed' AND a.action_type='update_task' AND a.instruction_id<>$3 AND a.objective_step_id IS NULL
        AND a.payload=jsonb_build_object('taskRef',jsonb_build_object('taskId',t.id),'status','done')
        AND t.status='done' AND t.archived_at IS NULL AND t.updated_at<=e.observed_at
        AND e.operation_class='operational_change' AND e.authorized_at IS NOT NULL AND e.status='verified'
        AND e.effect->>'id'=e.id::text AND e.effect->>'semanticHash'=e.semantic_hash
        AND e.effect#>>'{source,workId}'=$2::uuid::text AND e.effect#>>'{source,domainActionId}'=a.id::text
        AND e.effect#>>'{source,actionType}'=a.action_type AND e.effect#>'{delta,values}'=a.payload
        AND e.effect#>'{expected}'='{"observation":"canonical_state","state":{"status":"done"}}'::jsonb
        AND e.verification->>'state'='verified' AND e.verification#>>'{observed,id}'=t.id::text
        AND e.verification#>>'{observed,status}'='done' AND s.evidence->'verification'=e.verification
        AND s.step_type='execute_authorized_effect' AND s.status='completed' AND s.execution_state='verified'
        AND s.effect_commit_at IS NOT NULL AND r.status='completed' AND c.status='completed'
        AND c.business_effect_id=e.id AND c.authorized_effect_hash=e.semantic_hash
        AND i.status='succeeded' AND i.capability='action:update_task'
        AND c.cancellation_requested_at IS NULL AND s.cancellation_requested_at IS NULL
        AND d.approval->>'approvedBy'=c.requested_by AND d.failure IS NULL
        AND d.finalized_at<=intake.created_at AND e.observed_at<=intake.created_at AND d.proposed_action=e.effect AND d.verification=e.verification
        AND d.intended_effect_hash=e.semantic_hash AND d.authorized_effect_hash=e.semantic_hash
        AND d.executed_effect_hash=e.semantic_hash
    ), unresolved AS (
      SELECT 1 FROM actions a WHERE (SELECT count(*) FROM settled p WHERE p.action=a.id)<>1
      UNION ALL SELECT 1 FROM actions a JOIN finnor_os.business_effects e ON e.tenant_id=$1
        AND e.domain_action_id=a.id AND e.id IS DISTINCT FROM a.business_effect_id
      UNION ALL SELECT 1 FROM actions a JOIN finnor_os.authority_approval_requests p
        ON p.tenant_id=$1 AND p.domain_action_id=a.id WHERE p.status='pending'
      UNION ALL SELECT 1 FROM actions a JOIN finnor_os.workflow_steps s ON s.tenant_id=$1 AND s.domain_action_id=a.id
        WHERE s.status<>'completed' OR EXISTS (SELECT FROM finnor_os.reconciliation_cases rc
          WHERE rc.tenant_id=$1 AND (rc.related_step_id=s.id OR rc.business_effect_id=a.business_effect_id) AND rc.status='open')
          OR EXISTS (SELECT FROM finnor_os.compensation_cases cc WHERE cc.tenant_id=$1
            AND (cc.workflow_step_id=s.id OR cc.business_effect_id=a.business_effect_id) AND cc.status IN ('pending','failed'))
          OR EXISTS (SELECT FROM finnor_os.integration_operations io WHERE io.tenant_id=$1
            AND (io.workflow_step_id=s.id OR io.business_effect_id=a.business_effect_id) AND io.status<>'succeeded')
      UNION ALL SELECT 1 FROM finnor_os.workforce_assignments WHERE tenant_id=$1 AND work_id=$2
        AND state IN ('queued','claimed','running','waiting')
      UNION ALL SELECT 1 FROM finnor_os.standing_settlement_commitments WHERE tenant_id=$1 AND work_id=$2 AND settled_at IS NULL
      UNION ALL SELECT 1 FROM finnor_os.tasks WHERE tenant_id=$1 AND work_id=$2 AND status NOT IN ('done','cancelled')
      UNION ALL SELECT 1 FROM finnor_os.business_operations WHERE tenant_id=$1 AND work_id=$2 AND status NOT IN ('completed','cancelled')
      UNION ALL SELECT 1 FROM finnor_os.work_event_waits WHERE tenant_id=$1 AND work_id=$2 AND status='waiting'
      UNION ALL SELECT 1 FROM finnor_os.delegations WHERE tenant_id=$1 AND work_id=$2 AND status NOT IN ('completed','cancelled')
      UNION ALL SELECT 1 FROM finnor_os.computer_runs WHERE tenant_id=$1 AND work_id=$2 AND status<>'succeeded'
    )
    SELECT EXISTS(SELECT FROM unresolved) AS open,
      coalesce((SELECT jsonb_agg(p ORDER BY p.action) FROM settled p),'[]'::jsonb) AS proofs
  `, [m.tenantId, m.workId, m.instructionId, m.workInputId]);
  return state!;
}
