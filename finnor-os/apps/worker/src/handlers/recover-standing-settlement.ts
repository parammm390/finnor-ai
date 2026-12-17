import { enqueueJobAt, withTenant } from "@finnor/db";
import { ensureObjectiveIterationDelivery, resumeObjectiveForAction } from "@finnor/orchestration/objective-loop";
import { advanceWorkflow, enqueueStep, recoverStaleSteps } from "@finnor/workflow-runtime/steps";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { JobHandler } from "../queue";
import { recoverPublication } from "./standing-publication";

const delivery = z.object({ tenantId: z.uuid(), effectId: z.uuid(), workId: z.uuid(), generation: z.number().int().nonnegative() });

/** The commitment is the repair frontier. The workflow runtime owns sends and
 * the existing observer owns GETs. Recovery cannot mint approval or a new effect. */
export const recoverStandingSettlement: JobHandler = async (payload, execution) => {
  const { tenantId, effectId, workId, generation } = delivery.parse(payload);
  if (payload.publication !== undefined) {
    if (execution) await recoverPublication({ tenantId, workId }, effectId, execution);
    return;
  }
  const load = async () => withTenant(tenantId, async db => {
    const { rows } = await db.execute<{
      action_id: string; objective_id: string | null; objective_state: string | null;
      step_id: string; step_status: string; step_key: string; run_id: string; run_status: string;
      lease_expired: boolean; expired: boolean; settled: boolean; conditional: boolean;
      operation_key: string | null; possible_egress: boolean; observation_in_progress: boolean;
    }>(sql`
      SELECT c.action_id,p.objective_loop_id AS objective_id,l.state AS objective_state,
        EXISTS (SELECT FROM finnor_os.business_effects e WHERE e.tenant_id=c.tenant_id AND e.id=c.effect_id
          AND e.effect #> '{delta,values,supplierRight}' IS NOT NULL) AS conditional,
        s.id AS step_id,s.status AS step_status,s.idempotency_key AS step_key,r.id AS run_id,r.status AS run_status,
        coalesce(s.lease_expires_at<=statement_timestamp(),false) AS lease_expired,
        c.original_deadline_at<=statement_timestamp() AS expired,c.settled_at IS NOT NULL AS settled,
        member.operation_key,coalesce(member.possible_egress,false) AS possible_egress,
        coalesce(member.observation_in_progress,false) AS observation_in_progress
      FROM finnor_os.standing_settlement_commitments c
      JOIN finnor_os.work_plan_revisions p ON p.tenant_id=c.tenant_id AND p.id=c.plan_revision_id
      LEFT JOIN finnor_os.work_objective_loops l ON l.tenant_id=c.tenant_id AND l.id=p.objective_loop_id
      JOIN finnor_os.workflow_runs r ON r.tenant_id=c.tenant_id AND r.command_id=c.command_id AND r.work_id=c.work_id
      JOIN finnor_os.workflow_steps s ON s.tenant_id=r.tenant_id AND s.workflow_run_id=r.id
        AND s.step_type='execute_authorized_effect' AND s.business_effect_id=c.effect_id AND s.domain_action_id=c.action_id
      LEFT JOIN LATERAL (
        SELECT o.operation_key, EXISTS (
          SELECT FROM finnor_os.provider_operation_attempts a JOIN finnor_os.provider_invocations i
            ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
          WHERE a.tenant_id=o.tenant_id AND a.external_operation_id=o.id AND i.request_may_have_left_at IS NOT NULL
        ) AS possible_egress, EXISTS (
          SELECT FROM finnor_os.jobs j WHERE j.tenant_id=c.tenant_id AND j.type='observe_external_effect'
            AND (j.status='queued' OR (j.status='running' AND j.lease_expires_at>statement_timestamp()))
            AND (j.idempotency_key='observe-effect:'||c.tenant_id::text||':'||c.action_id::text||':'||o.operation_key||':1'
              OR j.idempotency_key LIKE 'standing-settlement-read:'||c.tenant_id::text||':'||c.effect_id::text||':%'
              OR EXISTS (SELECT FROM finnor_os.integration_operations i
                WHERE i.tenant_id=c.tenant_id AND i.workflow_step_id=s.id AND i.provider='finnor_plugin_runtime'
                  AND j.idempotency_key IN ('observe-recovered-attempt:'||i.id::text||':'||s.dispatch_generation::text,
                    'observe-unknown-native-attempt:'||i.id::text||':'||s.dispatch_generation::text)))
        ) AS observation_in_progress
        FROM finnor_os.external_operations o
        WHERE o.tenant_id=c.tenant_id AND o.business_effect_id=c.effect_id AND o.domain_action_id=c.action_id
          AND o.provider='eligibility_distribution_test'
      ) member ON true
      WHERE c.tenant_id=${tenantId}::uuid AND c.effect_id=${effectId}::uuid
        AND c.work_id=${workId}::uuid AND c.delivery_generation=${generation} AND c.next_check_at IS NOT NULL
      LIMIT 2
    `);
    return rows.length === 1 ? rows[0] : undefined;
  });
  const stopChecking = () => withTenant(tenantId, db => db.execute(sql`
    UPDATE finnor_os.standing_settlement_commitments SET next_check_at=NULL
    WHERE tenant_id=${tenantId}::uuid AND effect_id=${effectId}::uuid AND delivery_generation=${generation}
  `));

  let commitment = await load();
  if (!commitment) return;
  if (commitment.step_status === "leased") {
    if (!commitment.lease_expired) {
      // The earlier-due trigger wakes the existing scheduler. Only the exact
      // step's lease makes recovery eligible, including a subsequent renewal.
      const stepId = commitment.step_id;
      await withTenant(tenantId, db => db.execute(sql`
        UPDATE finnor_os.standing_settlement_commitments c
        SET next_check_at=greatest(s.lease_expires_at,statement_timestamp())
        FROM finnor_os.workflow_steps s
        WHERE c.tenant_id=${tenantId}::uuid AND c.effect_id=${effectId}::uuid
          AND c.work_id=${workId}::uuid AND c.delivery_generation=${generation}
          AND s.tenant_id=c.tenant_id AND s.id=${stepId}::uuid AND s.business_effect_id=c.effect_id
          AND s.domain_action_id=c.action_id AND s.status='leased' AND s.lease_expires_at IS NOT NULL
          AND c.original_deadline_at>statement_timestamp()
          AND c.next_check_at>greatest(s.lease_expires_at,statement_timestamp())
      `));
      return;
    }
    await recoverStaleSteps(tenantId, commitment.step_id);
    commitment = await load();
    if (!commitment || commitment.step_status === "leased") return;
  }
  if (commitment.step_status === "pending" && !commitment.possible_egress && commitment.run_status === "running") {
    // Also redeliver an expired pending step so its owner records the refusal.
    await enqueueStep(tenantId, commitment.step_id, commitment.step_key);
    return;
  }
  if (commitment.settled && commitment.step_status === "completed") {
    if (commitment.run_status === "running") await advanceWorkflow(tenantId, commitment.run_id);
    if (commitment.expired || !commitment.objective_id
        || ["blocked", "completed", "failed", "cancelled"].includes(commitment.objective_state ?? "")) {
      await stopChecking();
      return;
    }
    if (commitment.conditional && execution && await recoverPublication({ tenantId, workId }, effectId, execution)) return;
    await resumeObjectiveForAction(tenantId, commitment.action_id);
    await ensureObjectiveIterationDelivery(tenantId, commitment.objective_id);
    return;
  }
  if (commitment.settled && ["cancelled", "compensated"].includes(commitment.run_status)) {
    await stopChecking();
    return;
  }
  if (commitment.possible_egress && commitment.operation_key) {
    if (!commitment.observation_in_progress) await enqueueJobAt("observe_external_effect", {
      tenantId, domainActionId: commitment.action_id, externalOperationKey: commitment.operation_key,
      standingCommitmentEffectId: effectId,
    }, new Date(), `standing-settlement-read:${tenantId}:${effectId}:${generation}`);
    return;
  }
  if (commitment.step_status === "failed" || (commitment.run_status !== "running" && commitment.expired)) {
    await stopChecking();
  }
};
