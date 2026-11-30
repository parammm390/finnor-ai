import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { actionLog, businessEffects, domainActions, lockTenantMaterialCutTx, workObjectiveSteps, type Db } from "@finnor/db";
import { sha256 } from "@finnor/planning";
import type { BusinessEffectSet } from "@finnor/shared-types";
import { z } from "zod";
import { sourcingProviderOrigin, sourcingProviderProfileDigest, sourcingProviderInput, SOURCING_TEST_PROVIDER } from "../../tools/src/sourcing-test-provider";
import { hasObjectiveActionReservationTx, reserveObjectiveActionTx } from "./objective-action-budget";

export const SOURCING_ACTION = "submit_sourcing_indication";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const amount = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const decisionSchema = z.object({
  digest, workId: z.uuid(), objectiveLoopId: z.uuid(), principalId: z.uuid(),
  tenantId: z.uuid(), documentId: z.uuid(), versionId: z.uuid(),
  sourceByteSha256: z.string().regex(/^[0-9a-f]{64}$/),
  inputClass: z.literal("synthetic_test_only"),
  recommendation: z.literal("submit_indication"), latestSafeDate: z.iso.datetime(),
  screen: z.object({ revised: z.object({
    withinTestScreen: z.literal(true), terms: z.object({ indicated_enterprise_value_minor: amount }),
  }) }),
  exclusivity: z.object({ status: z.literal("evidence_hold"), kind: z.literal("exclusivity_terms_required"),
    governingTermsSupplied: z.literal(false), issuerScopeSupplied: z.literal(false) }).passthrough(),
  evidenceGap: z.object({ kind: z.literal("exclusivity_terms_required"), opportunityId: z.string(), currency: z.string() }),
}).passthrough();
const bindingSchema = z.object({
  decisionDigest: digest, planRevisionId: z.uuid(), objectiveLoopId: z.uuid(), documentId: z.uuid(),
  versionId: z.uuid(), sourceByteSha256: z.string().regex(/^[0-9a-f]{64}$/), latestSafeDate: z.iso.datetime(),
  opportunityId: z.string(), currency: z.string(), indicatedValueMinor: amount, exclusivity: z.literal("evidence_hold"),
  providerProfileDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

function reviewedDecision(record: unknown) {
  const parsed = decisionSchema.safeParse(record);
  if (!parsed.success) return null;
  const { digest: recorded, ...body } = record as Record<string, unknown>;
  return sha256(body) === recorded ? parsed.data : null;
}

function bindDecision(decision: NonNullable<ReturnType<typeof reviewedDecision>>, planRevisionId: string, providerProfileDigest: string) {
  return {
    decisionDigest: decision.digest, planRevisionId, objectiveLoopId: decision.objectiveLoopId,
    documentId: decision.documentId, versionId: decision.versionId, sourceByteSha256: decision.sourceByteSha256,
    latestSafeDate: decision.latestSafeDate, opportunityId: decision.evidenceGap.opportunityId,
    currency: decision.evidenceGap.currency, indicatedValueMinor: decision.screen.revised.terms.indicated_enterprise_value_minor,
    exclusivity: "evidence_hold" as const,
    providerProfileDigest,
  };
}

export function sourcingProviderInputForEffect(effect: BusinessEffectSet) {
  const values = bindingSchema.parse(effect.delta.values);
  return sourcingProviderInput.parse({
    effectId: effect.id, effectHash: effect.semanticHash, decisionDigest: values.decisionDigest, opportunityId: values.opportunityId,
    currency: values.currency, indicatedValueMinor: values.indicatedValueMinor, indication: "non_binding_test_only",
    exclusivity: values.exclusivity, providerProfileDigest: values.providerProfileDigest,
  });
}

async function sourcingDecisionViolationTx(db: Db, action: Pick<typeof domainActions.$inferSelect,
  "id" | "actionType" | "tenantId" | "workId" | "initiatedBy">, effect: Pick<BusinessEffectSet, "source" | "operation" | "delta" | "bindings">, approver?: string): Promise<string | null> {
  if (action.actionType !== SOURCING_ACTION) return null;
  const { tenantId, workId, initiatedBy } = action;
  const bound = bindingSchema.safeParse(effect.delta.values);
  if (!bound.success || !workId || !initiatedBy || effect.operation.name !== SOURCING_ACTION
      || effect.source.workId !== workId || effect.source.domainActionId !== action.id) return "Sourcing effect has no exact reviewed decision";
  const input = bound.data;
  await lockTenantMaterialCutTx(db, tenantId);
  const [{ currentVersion, byteDigest, record, withinDeadline, ownerAuthorized } = {}] = (await db.execute<{
    currentVersion: string | null; byteDigest: string | null; record: unknown; withinDeadline: boolean; ownerAuthorized: boolean;
  }>(sql`
    SELECT h.version_id AS "currentVersion", v.byte_sha256 AS "byteDigest",
      p.planning_snapshot->'sourcingDecision' AS record,
      clock_timestamp() < ${input.latestSafeDate}::timestamptz AS "withinDeadline",
      (u.role='owner' AND u.status='active' AND u.id=${initiatedBy}::uuid) AS "ownerAuthorized"
    FROM finnor_os.work_plan_revisions p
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
  if (!decision || decision.principalId !== initiatedBy || sha256(bindDecision(decision, input.planRevisionId, input.providerProfileDigest)) !== sha256(input)) {
    return "Sourcing effect has no exact current decision";
  }
  if (!ownerAuthorized || (approver !== undefined && approver !== initiatedBy)) return "Sourcing effect requires its current authorized Work owner";
  if (currentVersion !== input.versionId || byteDigest !== input.sourceByteSha256) return "Sourcing source head changed after decision";
  if (!withinDeadline) return "Sourcing decision passed its latest safe response time";
  const integrationId = effect.bindings.find(binding => binding.provider === SOURCING_TEST_PROVIDER)?.tenantIntegrationId;
  if (!integrationId) return "Sourcing effect has no exact disposable provider binding";
  const integration = (await db.execute<{ config: unknown }>(sql`SELECT config FROM finnor_os.tenant_integrations
    WHERE tenant_id=${tenantId}::uuid AND id=${integrationId}::uuid
      AND binding=${SOURCING_TEST_PROVIDER} AND capability='crm' AND mode='emulator' AND health<>'down'`)).rows[0];
  const origin = sourcingProviderOrigin(integration?.config);
  if (!origin || sourcingProviderProfileDigest(origin) !== input.providerProfileDigest) return "Sourcing disposable provider profile changed";
  return null;
}

const actionBudgetKey = (planRevisionId: string) => `sourcing:${planRevisionId}`;

export async function sourcingEffectViolationTx(db: Db, action: Pick<typeof domainActions.$inferSelect,
  "id" | "actionType" | "tenantId" | "workId" | "initiatedBy">, effect: BusinessEffectSet, approver?: string): Promise<string | null> {
  if (action.actionType !== SOURCING_ACTION) return null;
  const violation = await sourcingDecisionViolationTx(db, action, effect, approver);
  if (violation) return violation;
  const { planRevisionId, objectiveLoopId } = bindingSchema.parse(effect.delta.values);
  const { objectiveStepId } = effect.source;
  if (!objectiveStepId || !await hasObjectiveActionReservationTx(db, {
        tenantId: action.tenantId, workId: action.workId!, objectiveLoopId, planRevisionId,
        key: actionBudgetKey(planRevisionId), stepId: objectiveStepId, actionId: action.id,
      })) return "Sourcing effect has no current Objective action reservation";
  return null;
}

export async function stageSourcingEffectTx(db: Db, tenantId: string, workId: string, planRevisionId: string, record: unknown) {
  const decision = reviewedDecision(record);
  if (!decision || decision.tenantId !== tenantId || decision.workId !== workId) return;
  const integrations = (await db.execute<{ id: string; config: unknown }>(sql`
    SELECT id, config FROM finnor_os.tenant_integrations
    WHERE tenant_id=${tenantId}::uuid AND binding=${SOURCING_TEST_PROVIDER} AND capability='crm' AND mode='emulator' AND health<>'down' LIMIT 2
  `)).rows;
  if (integrations.length !== 1) return;
  const origin = sourcingProviderOrigin(integrations[0]!.config);
  if (!origin) return;
  const values = bindDecision(decision, planRevisionId, sourcingProviderProfileDigest(origin));
  const existing = await db.execute(sql`SELECT id FROM finnor_os.domain_actions
    WHERE tenant_id=${tenantId}::uuid AND work_id=${workId}::uuid AND action_type=${SOURCING_ACTION}
      AND payload->>'planRevisionId'=${planRevisionId} LIMIT 1`);
  if (existing.rows.length) return;
  const actionId = randomUUID(), effectId = randomUUID();
  const action = { id: actionId, tenantId, workId, actionType: SOURCING_ACTION, initiatedBy: decision.principalId };
  const operation = { name: SOURCING_ACTION, class: "external_side_effect", external: true } as const;
  const targets = [{ kind: "entity", type: "document", id: decision.documentId, sourcePath: "documentId" }] as const;
  const bindings = [{ selection: "fixed", provider: SOURCING_TEST_PROVIDER, tenantIntegrationId: integrations[0]!.id }] as const;
  const delta = { operation: SOURCING_ACTION, values };
  const expected = { observation: "provider_delivery", state: { opportunityId: values.opportunityId, currency: values.currency, indicatedValueMinor: values.indicatedValueMinor, exclusivity: values.exclusivity } } as const;
  const scope = { operation, targets: [...targets], bindings: [...bindings], delta };
  const baseSource = { domainActionId: actionId, actionType: SOURCING_ACTION, workId, objectiveStepId: null };
  if (await sourcingDecisionViolationTx(db, action, { source: baseSource, ...scope })) return;
  const reservation = await reserveObjectiveActionTx(db, {
    tenantId, workId, objectiveLoopId: decision.objectiveLoopId, planRevisionId, key: actionBudgetKey(planRevisionId),
    decision: { kind: "action", actionType: SOURCING_ACTION, payload: values },
  });
  if (!reservation || reservation.alreadyReserved) return;
  const source = { ...baseSource, objectiveStepId: reservation.stepId };
  const semanticHash = sha256({ source, ...scope, expected }).slice("sha256:".length);
  const effect: BusinessEffectSet = {
    id: effectId, schemaVersion: 1, semanticHash, scopeHash: sha256(scope).slice("sha256:".length), source, ...scope, mode: "consequential",
    preconditions: [], before: [], expected, exposure: null,
    authority: { capability: `action:${SOURCING_ACTION}`, risk: "high", policyId: null, policyVersion: null },
    approval: { required: true, typedConfirmation: true, summary: "Submit the exact non-binding TEST indication to the disposable sourcing provider; exclusivity stays an evidence hold" },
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
  await db.insert(actionLog).values({ tenantId, domainActionId: actionId, step: "review_required",
    input: {}, output: { planRevisionId, decisionDigest: decision.digest },
  });
}
