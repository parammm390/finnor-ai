import { sql } from "drizzle-orm";
import type { ExternalEffectObservation } from "@finnor/shared-types";
import { employeeVisibleWork, withTenantTransaction, works, type Db } from "./index";
import { exactInstant } from "./keyset";
import { projectSupplierCredit } from "./supplier-credit-receipt";

// The historical v1 contract had only Work and source upper bounds. A v2
// dispatch must have exactly one immutable authorization for this invocation.
// e = business_effects, c = standing_settlement_commitments in all callers.
export function supplierInvocationDeadline(alias: "i" | "v") {
  const invocation = sql.identifier(alias);
  return exactInstant(sql`CASE WHEN e.effect #>> '{delta,values,supplierRight,schema}'='finnor.conditional-rebate.v2'
    THEN (SELECT (grant_log.input->>'acceptBefore')::timestamptz
      FROM finnor_os.action_log grant_log
      WHERE grant_log.tenant_id=e.tenant_id AND grant_log.domain_action_id=e.domain_action_id
        AND grant_log.step='provider_dispatch_authorized'
        AND grant_log.input->>'authorizedEffectHash'=e.semantic_hash
        AND grant_log.input->>'businessEffectId'=e.id::text AND grant_log.input->>'workId'=c.work_id::text
        AND grant_log.input->>'commandId'=c.command_id::text
        AND grant_log.input->>'invocationId'=${invocation}.id::text
        AND grant_log.input->>'attemptId'=${invocation}.provider_operation_attempt_id::text
        AND grant_log.input->>'integrationId'=${invocation}.integration_id::text
        AND grant_log.input->>'requestHash'=${invocation}.request_hash
        AND grant_log.input->'reservationRef'=e.effect #> '{delta,values,testCapacity}'
        AND (grant_log.input->>'acceptBefore')::timestamptz<=least(c.original_deadline_at,
          (e.effect #>> '{delta,values,latestSafeDate}')::timestamptz,
          (e.effect #>> '{delta,values,supplierRight,acceptBefore}')::timestamptz))
    ELSE least(c.original_deadline_at,(e.effect #>> '{delta,values,latestSafeDate}')::timestamptz) END`);
}

export async function trackPortfolioRebateSettlementTx(db: Db, tenantId: string, effectId: string): Promise<void> {
  await db.execute(sql`SELECT finnor_os.track_portfolio_rebate_settlement(${tenantId}::uuid,${effectId}::uuid)`);
}

export async function recordStandingSettlementReadbackTx(
  db: Db,
  observation: ExternalEffectObservation,
  operationId: string,
): Promise<void> {
  const { tenantId, businessEffectId, classification, observedAt } = observation;
  if (classification === "absent") throw new Error("Absence does not close a standing commitment");
  // Bind the independent read to an actual dispatch on this exact operation.
  // Retain the first verification when replay repairs publication after a crash.
  const receipt = await db.execute(sql`
    WITH readback AS (
      INSERT INTO finnor_os.standing_settlement_readbacks
        (tenant_id,effect_id,operation_id,checked_at,classification,evidence)
      SELECT c.tenant_id,c.effect_id,o.id,${observedAt}::timestamptz,${classification},${JSON.stringify(observation)}::jsonb
      FROM finnor_os.standing_settlement_commitments c
      JOIN finnor_os.commands cmd ON cmd.tenant_id=c.tenant_id AND cmd.id=c.command_id
        AND cmd.business_effect_id=c.effect_id AND cmd.authorized_at=c.approved_at
      JOIN finnor_os.business_effects e ON e.tenant_id=c.tenant_id AND e.id=c.effect_id AND e.semantic_hash=cmd.authorized_effect_hash
      JOIN finnor_os.external_operations o ON o.tenant_id=c.tenant_id AND o.business_effect_id=c.effect_id
        AND o.domain_action_id=c.action_id AND o.id=${operationId}::uuid
        AND o.provider=${observation.provider} AND o.integration_id=${observation.integrationId}::uuid
        AND o.integration_id::text=e.effect #>> '{bindings,0,tenantIntegrationId}'
      WHERE c.tenant_id=${tenantId}::uuid AND c.effect_id=${businessEffectId}::uuid AND c.command_id IS NOT NULL
        AND NOT EXISTS (SELECT FROM finnor_os.external_operations other
          WHERE other.tenant_id=o.tenant_id AND other.business_effect_id=c.effect_id AND other.id<>o.id)
        AND EXISTS (
          SELECT FROM finnor_os.provider_operation_attempts a JOIN finnor_os.provider_invocations i
            ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
          WHERE a.tenant_id=o.tenant_id AND a.external_operation_id=o.id
            AND i.provider=o.provider AND i.integration_id=o.integration_id AND i.request_hash=o.request_hash
            AND i.request_may_have_left_at>=c.approved_at AND i.request_may_have_left_at<c.original_deadline_at
            AND i.request_may_have_left_at<=${observedAt}::timestamptz
        )
      ON CONFLICT DO NOTHING
      RETURNING tenant_id,effect_id,operation_id,classification,recorded_at,checked_at
    ), advanced AS (
    UPDATE finnor_os.standing_settlement_commitments c
    SET settled_at=CASE WHEN r.classification='present' THEN
      CASE WHEN o.verified_at=r.checked_at AND o.verified_at<c.recorded_at THEN o.verified_at ELSE r.recorded_at END
      ELSE c.settled_at END,
      -- One prompt follow-up after an inconclusive first read. Persistent
      -- ambiguity stays on the bounded scheduler, including after the cutoff.
      next_check_at=CASE WHEN r.classification='divergent' AND ${observation.observed?.status === "closed_unaccepted"}
        THEN NULL WHEN r.classification<>'present' AND c.next_check_at IS NOT NULL
        AND c.original_deadline_at>statement_timestamp()
        AND NOT EXISTS (SELECT FROM finnor_os.standing_settlement_readbacks prior
          WHERE prior.tenant_id=c.tenant_id AND prior.effect_id=c.effect_id)
        THEN least(c.next_check_at,statement_timestamp()+interval '150 milliseconds') ELSE c.next_check_at END
    FROM readback r JOIN finnor_os.external_operations o ON o.tenant_id=r.tenant_id AND o.id=r.operation_id
    WHERE r.tenant_id=c.tenant_id AND r.effect_id=c.effect_id
      AND c.settled_at IS NULL RETURNING c.effect_id
    )
    SELECT 1 FROM readback UNION ALL
    SELECT 1 FROM finnor_os.standing_settlement_readbacks prior
    WHERE prior.tenant_id=${tenantId}::uuid AND prior.effect_id=${businessEffectId}::uuid
      AND prior.operation_id=${operationId}::uuid AND prior.checked_at=${observedAt}::timestamptz
      AND prior.classification=${classification} AND prior.evidence=${JSON.stringify(observation)}::jsonb
  `);
  if (receipt.rows.length !== 1) throw new Error("Standing readback conflicts with prior evidence or lacks an authorized dispatch");
}

/** Signed Work reads call this after the normal employee-visible Work check.
 * Attempts and readbacks refer to the original effect even after ownership changes. */
export async function readStandingSettlement(tenantId: string, workId: string, userId: string, snapshot?: Db) {
  const read = async (db: Db) => {
    const { rows } = await db.execute(sql`
      SELECT c.effect_id AS "effectId",e.semantic_hash AS "effectHash",c.action_id AS "actionId",
        c.command_id AS "commandId",c.plan_revision_id AS "planRevisionId",
        c.responsibility_version AS "responsibilityVersion",c.material_event_id AS "materialEventId",
        ${exactInstant(sql`src.occurred_at`)} AS "materialEventAt",c.source_version_id AS "sourceVersionId",
        c.decision_digest AS "decisionDigest",c.original_owner_id AS "originalOwnerId",
        coalesce(w.current_owner_id,w.created_by) AS "currentOwnerId",
        ${exactInstant(sql`c.original_deadline_at`)} AS "originalDeadlineAt",${exactInstant(sql`c.approved_at`)} AS "approvedAt",${exactInstant(sql`c.settled_at`)} AS "settledAt",
        c.currency,c.exposure_minor::text AS "exposureMinor",
        CASE WHEN c.approved_at IS NOT NULL AND c.settled_at IS NULL THEN c.exposure_minor::text ELSE '0' END AS "outstandingMinor",
        CASE WHEN c.original_deadline_at>statement_timestamp() THEN NULL
          WHEN c.approved_at<=c.original_deadline_at AND (c.settled_at IS NULL OR c.settled_at>c.original_deadline_at)
            THEN c.exposure_minor::text ELSE '0' END AS "outstandingAtDeadlineMinor",
        e.status AS "effectStatus",a.status AS "actionStatus",s.status AS "stepStatus",
        s.terminal_reason AS "stepFailure",${exactInstant(sql`c.next_check_at`)} AS "nextCheckAt",
        CASE
          WHEN c.settled_at<=c.original_deadline_at THEN 'settled_on_time'
          WHEN c.settled_at IS NOT NULL THEN 'settled_late'
          WHEN e.status='divergent' THEN 'divergent_readback'
          WHEN e.status='reconciliation_required' THEN 'provider_uncertain'
          WHEN a.status='rejected' OR e.status='cancelled' THEN 'declined_or_cancelled'
          WHEN c.original_deadline_at<=statement_timestamp() THEN 'outstanding_past_deadline'
          WHEN c.approved_at IS NULL THEN 'awaiting_approval'
          WHEN coalesce(w.current_owner_id,w.created_by)<>c.original_owner_id OR s.status='failed' THEN 'held'
          ELSE 'authorized'
        END AS disposition,
        CASE WHEN src.trust_class='trusted_runtime' AND src.resource_type='document'
          AND src.resource_id::text=e.effect #>> '{delta,values,documentId}'
          AND src.payload->>'versionId'=c.source_version_id::text
          AND src.payload->>'byteSha256'=e.effect #>> '{delta,values,sourceByteSha256}'
          AND e.effect #>> '{source,workId}'=c.work_id::text AND e.effect #>> '{source,domainActionId}'=c.action_id::text
          AND e.effect->>'semanticHash'=e.semantic_hash AND e.effect->>'id'=c.effect_id::text
          THEN (e.effect #> '{delta,values}') || jsonb_build_object(
            'operationName',e.effect #>> '{operation,name}', 'provider',e.effect #>> '{bindings,0,provider}',
            'integrationId',e.effect #>> '{bindings,0,tenantIntegrationId}') END AS "_boundTerms",
        first_read.proof AS "_retainedRead",
        e.effect #> '{delta,values,supplierRight}' AS "supplierRight",
        closed.proof AS "terminalNegative",
        CASE WHEN closed.proof IS NOT NULL AND c.settled_at IS NULL
          THEN c.exposure_minor::text ELSE '0' END AS "closedHeldMinor",
        CASE WHEN first_read.proof IS NOT NULL AND EXISTS (
          SELECT FROM finnor_os.standing_settlement_readbacks later
          WHERE later.tenant_id=c.tenant_id AND later.effect_id=c.effect_id
            AND later.checked_at>=(first_read.proof->>'checkedAt')::timestamptz
            AND (later.classification='divergent' OR (later.classification='present'
              AND later.evidence->'observed' IS DISTINCT FROM first_read.proof #> '{evidence,observed}')))
          THEN c.exposure_minor::text ELSE '0' END AS "disputedMinor",
        coalesce(attempts.items,'[]'::jsonb) AS attempts,
        coalesce(readbacks.items,'[]'::jsonb) AS readbacks
      FROM finnor_os.standing_settlement_commitments c
      JOIN finnor_os.works w ON w.tenant_id=c.tenant_id AND w.id=c.work_id
      JOIN finnor_os.business_effects e ON e.tenant_id=c.tenant_id AND e.id=c.effect_id
      JOIN finnor_os.domain_actions a ON a.tenant_id=c.tenant_id AND a.id=c.action_id
      LEFT JOIN finnor_os.integration_events src ON src.tenant_id=c.tenant_id AND src.id=c.material_event_id
      LEFT JOIN finnor_os.workflow_runs r ON r.tenant_id=c.tenant_id AND r.command_id=c.command_id AND r.work_id=c.work_id
      LEFT JOIN finnor_os.workflow_steps s ON s.tenant_id=r.tenant_id AND s.workflow_run_id=r.id AND s.business_effect_id=c.effect_id
      LEFT JOIN LATERAL (
        SELECT jsonb_agg((CASE WHEN i."acceptBefore" IS NULL THEN to_jsonb(i)-'acceptBefore' ELSE to_jsonb(i) END) ORDER BY i.ordinal,i."preparedAt",i."invocationId") AS items FROM (
          SELECT o.id AS "operationId",o.operation_key AS "operationKey",p.id AS "attemptId",p.ordinal,
            v.id AS "invocationId",${exactInstant(sql`v.started_at`)} AS "preparedAt",${exactInstant(sql`v.request_may_have_left_at`)} AS "requestMayHaveLeftAt",
            v.outcome,o.execution_state AS "operationState",p.workflow_step_claim_id AS "workflowStepClaimId",
            p.authorization_basis AS "authorizationBasis",v.request_hash AS "requestHash",v.integration_id AS "integrationId",
            CASE WHEN e.effect #>> '{delta,values,supplierRight,schema}'='finnor.conditional-rebate.v2'
              THEN ${supplierInvocationDeadline("v")} END AS "acceptBefore",
            v.ordinal AS "invocationOrdinal"
          FROM finnor_os.external_operations o JOIN finnor_os.provider_operation_attempts p
            ON p.tenant_id=o.tenant_id AND p.external_operation_id=o.id
          LEFT JOIN finnor_os.provider_invocations v ON v.tenant_id=p.tenant_id AND v.provider_operation_attempt_id=p.id
          WHERE o.tenant_id=c.tenant_id AND o.business_effect_id=c.effect_id
          ORDER BY p.ordinal,v.started_at,v.id LIMIT 100
        ) i
      ) attempts ON true
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(to_jsonb(b) ORDER BY b."checkedAt",b.classification) AS items FROM (
          SELECT rb.operation_id AS "operationId",${exactInstant(sql`rb.checked_at`)} AS "checkedAt",${exactInstant(sql`rb.recorded_at`)} AS "recordedAt",
            rb.classification,rb.evidence
          FROM finnor_os.standing_settlement_readbacks rb
          WHERE rb.tenant_id=c.tenant_id AND rb.effect_id=c.effect_id
          ORDER BY rb.checked_at DESC,rb.classification LIMIT 100
        ) b
      ) readbacks ON true
      -- A closed key proves non-acceptance, never a release of reserved capacity.
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('operationId',rb.operation_id,'checkedAt',${exactInstant(sql`rb.checked_at`)},
          'recordedAt',${exactInstant(sql`rb.recorded_at`)},'evidence',rb.evidence) AS proof
        FROM finnor_os.standing_settlement_readbacks rb
        WHERE e.effect #> '{delta,values,supplierRight}' IS NOT NULL
          AND rb.tenant_id=c.tenant_id AND rb.effect_id=c.effect_id AND rb.classification='divergent'
          AND rb.evidence #>> '{observed,status}'='closed_unaccepted'
        ORDER BY rb.recorded_at,rb.checked_at,rb.operation_id LIMIT 1
      ) closed ON true
      -- Keep the first settlement proof independent of the 100-row display window.
      -- An unapproved/unfinished row requires no proof lookup. In particular, a
      -- second GET with a later clock cannot change the receipt digest.
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('operationId',o.id,'operationKey',o.operation_key,'integrationId',o.integration_id,
          'checkedAt',${exactInstant(sql`rb.checked_at`)},'evidence',rb.evidence) AS proof
        FROM finnor_os.standing_settlement_readbacks rb
        JOIN finnor_os.external_operations o ON o.tenant_id=rb.tenant_id AND o.id=rb.operation_id
          AND o.business_effect_id=c.effect_id AND o.domain_action_id=c.action_id
          AND o.provider='eligibility_distribution_test' AND o.integration_id::text=e.effect #>> '{bindings,0,tenantIntegrationId}'
        JOIN finnor_os.commands cmd ON cmd.tenant_id=c.tenant_id AND cmd.id=c.command_id
          AND cmd.business_effect_id=c.effect_id AND cmd.authorized_effect_hash=e.semantic_hash AND cmd.authorized_at=c.approved_at
        WHERE c.settled_at IS NOT NULL AND rb.tenant_id=c.tenant_id AND rb.effect_id=c.effect_id
          AND rb.classification='present' AND c.settled_at IN (rb.recorded_at, rb.checked_at)
          AND NOT EXISTS (SELECT FROM finnor_os.external_operations other
            WHERE other.tenant_id=c.tenant_id AND other.business_effect_id=c.effect_id AND other.id<>o.id)
          AND EXISTS (SELECT FROM finnor_os.provider_operation_attempts p
            JOIN finnor_os.provider_invocations i ON i.tenant_id=p.tenant_id AND i.provider_operation_attempt_id=p.id
            WHERE p.tenant_id=o.tenant_id AND p.external_operation_id=o.id AND i.provider=o.provider AND i.integration_id=o.integration_id
              AND i.request_may_have_left_at>=c.approved_at AND i.request_may_have_left_at<c.original_deadline_at
              AND i.request_may_have_left_at<=rb.checked_at)
        ORDER BY rb.recorded_at,rb.checked_at,rb.operation_id LIMIT 1
      ) first_read ON true
      WHERE c.tenant_id=${tenantId}::uuid AND c.work_id=${workId}::uuid
        AND EXISTS (SELECT FROM ${works} WHERE ${works.tenantId}=c.tenant_id AND ${works.id}=c.work_id
          AND ${employeeVisibleWork(userId)})
      ORDER BY c.recorded_at,c.effect_id LIMIT 100
    `);
    return rows.map(({ _boundTerms, _retainedRead, ...row }) => ({
      ...row, ...projectSupplierCredit({ ...row, tenantId, workId }, _boundTerms, _retainedRead),
    }));
  };
  return snapshot ? read(snapshot) : withTenantTransaction(tenantId, { userId, readOnly: true }, read);
}
