import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { actionLog, businessEffects, domainActions, lockTenantMaterialCutTx, workObjectiveSteps, type Db } from "@finnor/db";
import { sha256 } from "@finnor/planning";
import { PORTFOLIO_REBATE_METHOD } from "@finnor/private-equity/src/economic-orchestration/eligibility-distribution";
import type { BusinessEffectSet } from "@finnor/shared-types";
import { z } from "zod";
import { eligibilityProviderOrigin, eligibilityProviderProfileDigest, eligibilityProviderInput, ELIGIBILITY_TEST_PROVIDER, rebateScopeSchema } from "../../tools/src/eligibility-test-provider";
import { supplierRight, supplierRightForWork } from "../../tools/src/supplier-acceptance";
import { trackPortfolioRebateSettlementTx } from "../../db/standing-settlement";
import { eligibilityCapacityForWork, eligibilityCapacityRef as testCapacityRef } from "./eligibility-capacity-scope";
import { hasObjectiveActionReservationTx, reserveObjectiveActionTx } from "./objective-action-budget";

export const ELIGIBILITY_ACTION = "exercise_eligibility_distribution";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const amount = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const decisionSchema = z.object({
  digest, workId: z.uuid(), objectiveLoopId: z.uuid(), principalId: z.uuid(),
  tenantId: z.uuid(), documentId: z.uuid(), versionId: z.uuid(),
  sourceByteSha256: z.string().regex(/^[0-9a-f]{64}$/),
  recommendation: z.literal("switch_to_revised"), latestSafeDate: z.iso.datetime(),
  calculation: z.object({ revised: z.object({
    grossMinor: amount, netMinor: amount, terms: z.object({ cost_minor_units: amount }),
  }) }),
  method: z.enum(["eligibility_distribution_exact_cap_v1", PORTFOLIO_REBATE_METHOD]),
  evidenceGap: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("award_readback_required"), contractId: z.string(), currency: z.string() }),
    z.object({ kind: z.literal("rebate_credit_readback_required"), contractId: z.string(), currency: z.string(), rebateScope: rebateScopeSchema }),
  ]),
}).passthrough();
const bindingSchema = z.object({
  decisionDigest: digest, planRevisionId: z.uuid(), objectiveLoopId: z.uuid(), documentId: z.uuid(),
  versionId: z.uuid(), sourceByteSha256: z.string().regex(/^[0-9a-f]{64}$/), latestSafeDate: z.iso.datetime(),
  contractId: z.string(), currency: z.string(), grossMinor: amount, costMinor: amount,
  rebateScope: rebateScopeSchema.optional(),
  providerProfileDigest: z.string().regex(/^[a-f0-9]{64}$/),
  testCapacity: testCapacityRef.optional(), supplierRight: supplierRight.optional(),
}).strict();

function reviewedDecision(record: unknown) {
  const parsed = decisionSchema.safeParse(record);
  if (!parsed.success) return null;
  if ((parsed.data.method === PORTFOLIO_REBATE_METHOD) !== (parsed.data.evidenceGap.kind === "rebate_credit_readback_required")) return null;
  const { digest: recorded, ...body } = record as Record<string, unknown>;
  return sha256(body) === recorded ? parsed.data : null;
}

function bindDecision(decision: NonNullable<ReturnType<typeof reviewedDecision>>, planRevisionId: string, providerProfileDigest: string,
  testCapacity?: z.infer<typeof testCapacityRef>) {
  return {
    decisionDigest: decision.digest, planRevisionId, objectiveLoopId: decision.objectiveLoopId,
    documentId: decision.documentId, versionId: decision.versionId, sourceByteSha256: decision.sourceByteSha256,
    latestSafeDate: decision.latestSafeDate, contractId: decision.evidenceGap.contractId,
    currency: decision.evidenceGap.currency, grossMinor: decision.calculation.revised.grossMinor,
    costMinor: decision.calculation.revised.terms.cost_minor_units,
    ...(decision.evidenceGap.kind === "rebate_credit_readback_required" ? { rebateScope: decision.evidenceGap.rebateScope } : {}),
    providerProfileDigest,
    ...(testCapacity ? { testCapacity } : {}),
  };
}

function rightForDecision(config: unknown, integrationId: string, decision: NonNullable<ReturnType<typeof reviewedDecision>>,
  values: ReturnType<typeof bindDecision>, now: string) {
  return supplierRightForWork(config, {
    tenantId: decision.tenantId, workId: decision.workId, principalId: decision.principalId, integrationId,
    documentId: values.documentId, versionId: values.versionId, sourceByteSha256: values.sourceByteSha256,
    contractId: values.contractId, currency: values.currency, grossMinor: values.grossMinor, costMinor: values.costMinor,
    rebateScope: values.rebateScope, testCapacity: values.testCapacity, providerProfileDigest: values.providerProfileDigest,
  }, now);
}

export function eligibilityTestCapacityForEffect(effect: BusinessEffectSet) {
  if (effect?.operation?.name !== ELIGIBILITY_ACTION) return;
  const { testCapacity, decisionDigest } = bindingSchema.parse(effect.delta.values);
  if (!testCapacity) return;
  return { reservationRef: testCapacity, decisionDigest,
    effectRef: { owner: "S6", id: effect.id, version: "finnor.business-effect.v1", contentDigest: effect.semanticHash } };
}

export function eligibilityProviderInputForEffect(effect: BusinessEffectSet) {
  const values = bindingSchema.parse(effect.delta.values);
  return eligibilityProviderInput.parse({
    effectId: effect.id, effectHash: effect.semanticHash, decisionDigest: values.decisionDigest, contractId: values.contractId,
    currency: values.currency, grossMinor: values.grossMinor, costMinor: values.costMinor, providerProfileDigest: values.providerProfileDigest,
    ...(values.rebateScope ? { rebateScope: values.rebateScope } : {}),
  });
}

async function eligibilityDecisionViolationTx(db: Db, action: Pick<typeof domainActions.$inferSelect,
  "id" | "actionType" | "tenantId" | "workId" | "initiatedBy">, effect: Pick<BusinessEffectSet, "source" | "operation" | "delta" | "bindings">, approver?: string): Promise<string | null> {
  if (action.actionType !== ELIGIBILITY_ACTION) return null;
  const { tenantId, workId, initiatedBy } = action;
  const bound = bindingSchema.safeParse(effect.delta.values);
  if (!bound.success || !workId || !initiatedBy || effect.operation.name !== ELIGIBILITY_ACTION
      || effect.source.workId !== workId || effect.source.domainActionId !== action.id) return "Eligibility effect has no exact reviewed decision";
  const { supplierRight: approvedRight, ...input } = bound.data;
  await lockTenantMaterialCutTx(db, tenantId);
  const [{ currentVersion, byteDigest, record, withinDeadline, ownerAuthorized, deadline } = {}] = (await db.execute<{
    currentVersion: string | null; byteDigest: string | null; record: unknown; withinDeadline: boolean; ownerAuthorized: boolean; deadline: string;
  }>(sql`
    SELECT h.version_id AS "currentVersion", v.byte_sha256 AS "byteDigest",
      p.planning_snapshot->'eligibilityDecision' AS record,
      to_char(l.deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline,
      clock_timestamp() < least(${input.latestSafeDate}::timestamptz,l.deadline_at) AS "withinDeadline",
      (u.role='owner' AND u.status='active' AND u.id=${initiatedBy}::uuid) AS "ownerAuthorized"
    FROM finnor_os.work_plan_revisions p
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=p.tenant_id AND l.id=p.objective_loop_id
    JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id
    JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=coalesce(w.current_owner_id,w.created_by)
    JOIN finnor_os.documents d ON d.tenant_id=p.tenant_id AND d.id=${input.documentId}::uuid AND d.archived_at IS NULL
    LEFT JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      AND h.kind='current' AND h.head_key='default'
    LEFT JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
    WHERE p.tenant_id=${tenantId}::uuid AND p.work_id=${workId}::uuid AND p.id=${input.planRevisionId}::uuid
      AND p.objective_loop_id=${input.objectiveLoopId}::uuid AND p.status='active'
  `)).rows;
  const decision = reviewedDecision(record);
  if (!decision || decision.tenantId !== tenantId || decision.workId !== workId || decision.principalId !== initiatedBy
      || sha256(bindDecision(decision, input.planRevisionId, input.providerProfileDigest, input.testCapacity)) !== sha256(input)) {
    return "Eligibility effect has no exact current decision";
  }
  if (!ownerAuthorized || (approver !== undefined && approver !== initiatedBy)) return "Eligibility effect requires its current authorized Work owner";
  if (currentVersion !== input.versionId || byteDigest !== input.sourceByteSha256) return "Eligibility source head changed after decision";
  if (approvedRight?.schema === "finnor.conditional-rebate.v2" && approvedRight.originalDeadlineAt.slice(0, -1) + "000Z" !== deadline)
    return "Supplier answer belongs to a different Work deadline";
  if (!withinDeadline) return "Eligibility decision passed its latest safe exercise time";
  const integrationId = effect.bindings.find(binding => binding.provider === ELIGIBILITY_TEST_PROVIDER)?.tenantIntegrationId;
  if (!integrationId) return "Eligibility effect has no exact disposable provider binding";
  const integration = (await db.execute<{ config: unknown; now: string }>(sql`SELECT config,
    to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now FROM finnor_os.tenant_integrations
    WHERE tenant_id=${tenantId}::uuid AND id=${integrationId}::uuid
      AND binding=${ELIGIBILITY_TEST_PROVIDER} AND capability='payments' AND mode='emulator' AND health<>'down'`)).rows[0];
  const origin = eligibilityProviderOrigin(integration?.config);
  if (!origin || eligibilityProviderProfileDigest(origin) !== input.providerProfileDigest) return "Eligibility disposable provider profile changed";
  if (!integration) return "Eligibility account unavailable";
  const conditional = rightForDecision(integration.config, integrationId, decision, input, integration.now);
  if (!conditional.ok || sha256(conditional.right) !== sha256(approvedRight)) return "The exact supplier right is no longer available";
  // The approval and dispatch owner use the same S5 origin. An unsigned
  // one-slot reservation cannot acquire a cash claim by changing the profile.
  // S5 independently reconstructs the entire signed cut at invocation.
  if (approvedRight?.portfolio) {
    const reservation = input.testCapacity, terms = approvedRight.portfolio;
    if (!reservation || !input.rebateScope) return "The reviewed portfolio has no reservation";
    const check = await db.execute(sql`
      SELECT 1 FROM finnor_os.s5_reservation_origins o
      JOIN finnor_os.s5_reservations r USING (tenant_id,reservation_id,allocation_digest)
      JOIN finnor_os.s5_proposals p ON p.tenant_id=r.tenant_id AND p.content_digest=r.allocation_digest
      WHERE o.tenant_id=${tenantId}::uuid AND o.principal_id=${initiatedBy}::uuid
        AND o.reservation_id=${reservation.id} AND o.body->'ref'=${JSON.stringify(reservation)}::jsonb
        AND p.problem #>> '{limits,workId}'=${workId}
        AND p.problem #>> '{limits,reviewedBasis,versionId}'=${input.versionId}
        AND p.problem #>> '{limits,reviewedBasis,originalDeadlineAt}'=${terms.originalDeadlineAt}
        AND p.problem #>> '{portfolio,cutDigest}'=${terms.cutDigest}
        AND p.problem #>> '{portfolio,collectionRight}'=${terms.collectionRight}
        AND p.certificate #> '{check,portfolio,plan,portfolio}'=${JSON.stringify(terms)}::jsonb
        AND r.envelopes=p.certificate #> '{check,envelopes}' AND jsonb_array_length(r.envelopes)=2
        AND r.revocation_reason IS NULL AND r.status='RESERVED'
        AND clock_timestamp()<(p.certificate->>'validUntil')::timestamptz
      LIMIT 2`);
    if (check.rows.length !== 1) return "The exact reviewed portfolio is unavailable";
  }
  const capacity = eligibilityCapacityForWork(integration.config, workId);
  if (!capacity.ok || sha256(capacity.ref ?? null) !== sha256(input.testCapacity ?? null)) return "Eligibility disposable S5 capacity profile changed";
  return null;
}

const actionBudgetKey = (planRevisionId: string) => `eligibility:${planRevisionId}`;

export async function eligibilityEffectViolationTx(db: Db, action: Pick<typeof domainActions.$inferSelect,
  "id" | "actionType" | "tenantId" | "workId" | "initiatedBy">, effect: BusinessEffectSet, approver?: string): Promise<string | null> {
  if (action.actionType !== ELIGIBILITY_ACTION) return null;
  const violation = await eligibilityDecisionViolationTx(db, action, effect, approver);
  if (violation) return violation;
  const { planRevisionId, objectiveLoopId } = bindingSchema.parse(effect.delta.values);
  const { objectiveStepId } = effect.source;
  if (!objectiveStepId || !await hasObjectiveActionReservationTx(db, {
        tenantId: action.tenantId, workId: action.workId!, objectiveLoopId, planRevisionId,
        key: actionBudgetKey(planRevisionId), stepId: objectiveStepId, actionId: action.id,
      })) return "Eligibility effect has no current Objective action reservation";
  return null;
}

export async function stageEligibilityEffectTx(db: Db, tenantId: string, workId: string, planRevisionId: string, record: unknown) {
  const decision = reviewedDecision(record);
  if (!decision || decision.tenantId !== tenantId || decision.workId !== workId) return;
  const integrations = (await db.execute<{ id: string; config: unknown }>(sql`
    SELECT id, config FROM finnor_os.tenant_integrations
    WHERE tenant_id=${tenantId}::uuid AND binding=${ELIGIBILITY_TEST_PROVIDER} AND capability='payments' AND mode='emulator' AND health<>'down' LIMIT 2
  `)).rows;
  if (integrations.length !== 1) return;
  const origin = eligibilityProviderOrigin(integrations[0]!.config);
  if (!origin) return;
  const capacity = eligibilityCapacityForWork(integrations[0]!.config, workId);
  if (!capacity.ok) return;
  const terms = bindDecision(decision, planRevisionId, eligibilityProviderProfileDigest(origin), capacity.ref);
  const selected = rightForDecision(integrations[0]!.config, integrations[0]!.id, decision, terms, new Date().toISOString());
  if (!selected.ok) return;
  const values = selected.right ? { ...terms, supplierRight: selected.right } : terms;
  const existing = await db.execute(sql`SELECT id FROM finnor_os.domain_actions
    WHERE tenant_id=${tenantId}::uuid AND work_id=${workId}::uuid AND action_type=${ELIGIBILITY_ACTION}
      AND payload->>'planRevisionId'=${planRevisionId} LIMIT 1`);
  if (existing.rows.length) return;
  if (values.rebateScope) {
    const duplicate = await db.execute(sql`SELECT 1 FROM finnor_os.standing_settlement_commitments
      WHERE tenant_id=${tenantId}::uuid AND work_id=${workId}::uuid AND source_version_id=${values.versionId}::uuid`);
    if (duplicate.rows.length) return;
  }
  const actionId = randomUUID(), effectId = randomUUID();
  const action = { id: actionId, tenantId, workId, actionType: ELIGIBILITY_ACTION, initiatedBy: decision.principalId };
  const operation = { name: ELIGIBILITY_ACTION, class: "external_side_effect", external: true } as const;
  const targets = [{ kind: "entity", type: "document", id: decision.documentId, sourcePath: "documentId" }] as const;
  const bindings = [{ selection: "fixed", provider: ELIGIBILITY_TEST_PROVIDER, tenantIntegrationId: integrations[0]!.id }] as const;
  const delta = { operation: ELIGIBILITY_ACTION, values };
  const expected = { observation: "provider_delivery", state: {
    contractId: values.contractId, currency: values.currency, grossMinor: values.grossMinor,
    ...(values.rebateScope ? { rebateScope: values.rebateScope, status: "credit_posted", postedCreditMinor: values.grossMinor } : {}),
  } } as const;
  const scope = { operation, targets: [...targets], bindings: [...bindings], delta };
  const baseSource = { domainActionId: actionId, actionType: ELIGIBILITY_ACTION, workId, objectiveStepId: null };
  if (await eligibilityDecisionViolationTx(db, action, { source: baseSource, ...scope })) return;
  const reservation = await reserveObjectiveActionTx(db, {
    tenantId, workId, objectiveLoopId: decision.objectiveLoopId, planRevisionId, key: actionBudgetKey(planRevisionId),
    decision: { kind: "action", actionType: ELIGIBILITY_ACTION, payload: values },
  });
  if (!reservation || reservation.alreadyReserved) return;
  const source = { ...baseSource, objectiveStepId: reservation.stepId };
  const semanticHash = sha256({ source, ...scope, expected }).slice("sha256:".length);
  const effect: BusinessEffectSet = {
    id: effectId, schemaVersion: 1, semanticHash, scopeHash: sha256(scope).slice("sha256:".length), source, ...scope, mode: "consequential",
    preconditions: [], before: [], expected, exposure: null,
    authority: { capability: `action:${ELIGIBILITY_ACTION}`, risk: "high", policyId: null, policyVersion: null },
    approval: { required: true, typedConfirmation: true, summary: values.rebateScope
      ? "Exercise the exact revised portfolio service rebate through the disposable provider"
      : "Exercise the exact revised eligibility distribution through the disposable provider" },
    reversibility: { classification: "unknown_provider_dependent", compensationCapability: null },
    uncertainty: { unknownOutcome: "reconcile_before_retry", stalePrecondition: "block_and_recompile" },
    provenance: { compiler: "finnor_effect_compiler", compilerVersion: 1, compiledAt: new Date().toISOString(), replacementForEffectId: null, compensationForEffectId: null },
  };
  await db.insert(domainActions).values({ ...action, payload: values, summary: effect.approval.summary, status: "pending",
    authorityContext: { risk: "high", resources: [{ type: "document", id: decision.documentId }, { type: "work", id: workId }] },
  });
  await db.insert(businessEffects).values({ id: effectId, tenantId, domainActionId: actionId,
    semanticHash, scopeHash: effect.scopeHash, operationClass: operation.class, effect, status: "compiled" });
  await db.update(domainActions).set({ businessEffectId: effectId })
    .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId)));
  await db.update(workObjectiveSteps).set({ domainActionId: actionId, iterationOutcome: "awaiting_approval" })
    .where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, reservation.stepId)));
  if (values.rebateScope) await trackPortfolioRebateSettlementTx(db, tenantId, effectId);
  await db.insert(actionLog).values({ tenantId, domainActionId: actionId, step: "review_required",
    input: {}, output: { planRevisionId, decisionDigest: decision.digest },
  });
}
