import type { PoolClient } from "pg";
import { z } from "zod";
import { sha256 } from "../../../../packages/planning/src/canonical";
import { supplierRightForWork } from "../../../../packages/tools/src/supplier-acceptance";
import { eligibilityProviderOrigin, eligibilityProviderProfileDigest, ELIGIBILITY_TEST_PROVIDER } from "../../../../packages/tools/src/eligibility-test-provider";

const scope = z.object({tenantId:z.uuid(), workId:z.uuid(), rightDigest:z.string().regex(/^sha256:[a-f0-9]{64}$/)}).strict();
type Scope = z.infer<typeof scope>;

export function supplierScope(raw: string): Scope {
  if (process.env.NODE_ENV !== "test") throw Error("Disposable supplier sender outside test installation");
  return scope.parse(JSON.parse(raw));
}

// Locate a candidate only. The normal class scheduler must still lock and admit
// this job, and the live right is checked after that lock, not at launch.
export async function supplierCandidate(client: PoolClient, {tenantId,workId}: Scope) {
  await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenantId]);
  const result = await client.query<{id:string}>(`SELECT j.id
    FROM finnor_os.standing_settlement_commitments c
    JOIN finnor_os.workflow_steps s ON s.tenant_id=c.tenant_id AND s.business_effect_id=c.effect_id
    JOIN finnor_os.jobs j ON j.tenant_id=s.tenant_id AND j.payload->>'workflowStepId'=s.id::text
    WHERE c.tenant_id=$1 AND c.work_id=$2 AND j.type='run_workflow_step_v2'
      AND j.status='queued' AND j.run_at<=now() AND s.status='pending'
      AND j.payload->'workflowStepGeneration'=to_jsonb(s.dispatch_generation)
    ORDER BY j.run_at,j.id LIMIT 2`,[tenantId,workId]);
  return result.rows.length===1 ? { tenantId, jobId:result.rows[0]!.id } : null;
}

/** Called inside the queue admission transaction. A valid signature alone is
 * not authority: the retained approval and current account must still agree. */
export async function liveSupplierClaim(client: PoolClient, jobId: string, {tenantId,workId,rightDigest}: Scope) {
  const time = await client.query(`SELECT s.id AS step_id, c.effect_id,
      to_char(least(l.deadline_at,c.original_deadline_at)
      AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline
    FROM finnor_os.jobs j
    JOIN finnor_os.workflow_steps s ON s.tenant_id=j.tenant_id AND j.payload->>'workflowStepId'=s.id::text
    JOIN finnor_os.standing_settlement_commitments c ON c.tenant_id=s.tenant_id AND c.effect_id=s.business_effect_id
    JOIN finnor_os.work_plan_revisions p ON p.tenant_id=c.tenant_id AND p.id=c.plan_revision_id AND p.work_id=c.work_id
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=p.tenant_id AND l.id=p.objective_loop_id AND l.work_id=c.work_id
    WHERE j.id=$1 AND j.tenant_id=$2 AND c.work_id=$3 AND p.status='active'
      AND least(l.deadline_at,c.original_deadline_at)>greatest(clock_timestamp(),$4::timestamptz)
    FOR SHARE OF l,c,s SKIP LOCKED`,[jobId,tenantId,workId,new Date()]);
  if (time.rowCount!==1) return null;
  const {step_id, effect_id, deadline} = time.rows[0];
  // Separate the locked step's approval from the current owner and supplier
  // lookups. Each stage starts with one identity, not a tenant-wide search.
  const result = await client.query(`WITH approved AS MATERIALIZED (
      SELECT c.tenant_id,c.work_id,c.action_id,c.effect_id,c.original_owner_id,
        c.decision_digest,c.original_deadline_at,cmd.authorized_effect_hash
      FROM finnor_os.workflow_steps s
      JOIN finnor_os.jobs j ON j.tenant_id=s.tenant_id AND j.payload->>'workflowStepId'=s.id::text
      JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id
      JOIN finnor_os.commands cmd ON cmd.tenant_id=r.tenant_id AND cmd.id=r.command_id
      JOIN finnor_os.standing_settlement_commitments c ON c.tenant_id=s.tenant_id AND c.effect_id=s.business_effect_id
      WHERE j.id=$1 AND s.tenant_id=$2 AND s.id=$5 AND s.business_effect_id=$6
        AND j.payload->>'tenantId'=j.tenant_id::text AND j.type='run_workflow_step_v2'
        AND j.payload->'workflowStepGeneration'=to_jsonb(s.dispatch_generation)
        AND c.work_id=$3 AND c.work_id=r.work_id AND c.action_id=s.domain_action_id AND c.settled_at IS NULL
        AND c.command_id=cmd.id AND c.approved_at=cmd.authorized_at AND c.approved_at<=clock_timestamp()
        AND cmd.business_effect_id=c.effect_id AND cmd.status='running' AND cmd.cancellation_requested_at IS NULL
        AND r.status='running' AND s.status='pending' AND s.cancellation_requested_at IS NULL
        AND s.step_type='execute_authorized_effect'
      FOR SHARE OF s,r,cmd,c SKIP LOCKED
    ), owned AS MATERIALIZED (
      SELECT c.* FROM approved c
      JOIN finnor_os.works w ON w.tenant_id=c.tenant_id AND w.id=c.work_id
      JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=coalesce(w.current_owner_id,w.created_by)
      JOIN finnor_os.domain_actions a ON a.tenant_id=c.tenant_id AND a.id=c.action_id AND a.work_id=c.work_id
      WHERE a.status='executing' AND a.business_effect_id=c.effect_id AND a.initiated_by=u.id
        AND u.id=c.original_owner_id AND u.role='owner' AND u.status='active'
        AND w.status NOT IN ('completed','cancelled','failed')
      FOR SHARE OF w,u,a SKIP LOCKED
    )
    SELECT i.config,i.id AS integration,c.original_owner_id AS principal,
      e.effect #> '{delta,values}' AS v,
      to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now
    FROM owned c
    JOIN finnor_os.business_effects e ON e.tenant_id=c.tenant_id AND e.id=c.effect_id AND e.domain_action_id=c.action_id
    JOIN finnor_os.tenant_integrations i ON i.tenant_id=e.tenant_id AND i.id::text=e.effect #>> '{bindings,0,tenantIntegrationId}'
    WHERE e.id=$6 AND e.tenant_id=$2 AND e.status='authorized' AND e.semantic_hash=c.authorized_effect_hash
      AND i.binding=$4 AND i.mode='emulator' AND i.capability='payments' AND i.health<>'down'
      AND c.decision_digest=e.effect #>> '{delta,values,decisionDigest}'
      AND c.original_deadline_at=(e.effect #>> '{delta,values,supplierRight,originalDeadlineAt}')::timestamptz
      AND clock_timestamp()<c.original_deadline_at
      AND EXISTS (SELECT FROM finnor_os.action_log l WHERE l.tenant_id=c.tenant_id AND l.domain_action_id=c.action_id
        AND l.step='confirmed' AND l.output->>'businessEffectId'=e.id::text AND l.output->>'authorizedEffectHash'=e.semantic_hash)
    FOR SHARE OF e,i SKIP LOCKED`,[jobId,tenantId,workId,ELIGIBILITY_TEST_PROVIDER,step_id,effect_id]);
  if (result.rowCount!==1) return null;
  const {config,integration,principal,v,now} = result.rows[0];
  const origin=eligibilityProviderOrigin(config);
  if (!origin || eligibilityProviderProfileDigest(origin)!==v.providerProfileDigest || sha256(v.supplierRight)!==rightDigest) return null;
  const live=supplierRightForWork(config,{
    tenantId,workId,principalId:principal,integrationId:integration,documentId:v.documentId,versionId:v.versionId,
    sourceByteSha256:v.sourceByteSha256,contractId:v.contractId,currency:v.currency,grossMinor:v.grossMinor,
    costMinor:v.costMinor,rebateScope:v.rebateScope,testCapacity:v.testCapacity,providerProfileDigest:v.providerProfileDigest,
  },now);
  return live.ok && live.right?.schema==="finnor.conditional-rebate.v2" && sha256(live.right)===rightDigest
    ? {acceptBefore:live.right.acceptBefore,deadline} : null;
}
