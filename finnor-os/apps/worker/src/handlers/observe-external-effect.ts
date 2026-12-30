import {
  businessEffects,
  enqueueJobAt,
  externalOperations,
  integrationOperations,
  tenantIntegrations,
  withTenant,
  workflowRuns,
  workflowSteps,
} from "@finnor/db";
import { advanceWorkflow } from "@finnor/workflow-runtime/steps";
import { materializeSourceRecord, observeExternalEffect } from "@finnor/data-platform";
import { createSourceAdapterRegistry, IntegrationError, recoverStaleProviderOperations } from "@finnor/tools";
import { observeRecoveredAuthorizedAttempt, settleRecoveredEligibilityRefusal } from "@finnor/orchestration/durable-execution";
import { observeDelegatedEffect, resumeVerifiedObservation, settleExternalEffectObservation } from "@finnor/orchestration/external-observation";
import { delegatedTestDispatch } from "../../../../packages/orchestration/src/delegated-test-effects";
import { ELIGIBILITY_TEST_PROVIDER, readEligibilityTestProvider } from "../../../../packages/tools/src/eligibility-test-provider";
import { readSourcingTestProvider, SOURCING_TEST_PROVIDER } from "../../../../packages/tools/src/sourcing-test-provider";
import type { BusinessEffectSet, ExternalEffectObservation } from "@finnor/shared-types";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { JobHandler } from "../queue";
import { loadSourceCredentialContext } from "./sync-source";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}


async function reschedule(
  payload: Record<string, unknown>,
  tenantId: string,
  operationIdentity: string,
  attempt: number,
): Promise<void> {
  const next = attempt + 1;
  const seconds = Math.min(300, 5 * 2 ** Math.min(attempt - 1, 6));
  await enqueueJobAt(
    "observe_external_effect",
    { ...payload, attempt: next },
    new Date(Date.now() + seconds * 1000),
    `observe-effect:${tenantId}:${operationIdentity}:${next}`,
  );
}

export const observeExternalEffectHandler: JobHandler = payload => handleObservation(payload);

async function handleObservation(payload: Record<string, unknown>, parkedRuntimeId?: string): Promise<void> {
  const tenantId = typeof payload.tenantId === "string" ? payload.tenantId : "";
  const integrationOperationId = typeof payload.integrationOperationId === "string" ? payload.integrationOperationId : undefined;
  const domainActionId = typeof payload.domainActionId === "string" ? payload.domainActionId : undefined;
  const externalOperationKey = typeof payload.externalOperationKey === "string" ? payload.externalOperationKey : undefined;
  const attempt = Math.max(1, Number(payload.attempt ?? 1));
  const standingCommitmentEffectId = typeof payload.standingCommitmentEffectId === "string"
    ? payload.standingCommitmentEffectId : null;
  if (!tenantId || (!integrationOperationId && !(domainActionId && externalOperationKey))) {
    throw new Error("observe_external_effect requires an exact integration or external operation identity");
  }

  const operation = integrationOperationId
    ? (await withTenant(tenantId, (db) => db.select({
        businessEffectId: integrationOperations.businessEffectId,
        integrationId: integrationOperations.integrationId,
        provider: integrationOperations.provider,
        response: integrationOperations.response,
        observation: integrationOperations.observation,
        verificationStatus: integrationOperations.verificationStatus,
        workflowStepId: integrationOperations.workflowStepId,
      }).from(integrationOperations).where(and(
        eq(integrationOperations.tenantId, tenantId),
        eq(integrationOperations.id, integrationOperationId),
      )).limit(1)))[0]
    : (await withTenant(tenantId, (db) => db.select({
        externalOperationId: externalOperations.id,
        executionState: externalOperations.executionState,
        possibleEgress: sql<boolean>`EXISTS (SELECT 1 FROM finnor_os.provider_operation_attempts a
          JOIN finnor_os.provider_invocations i ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
          WHERE a.tenant_id=${externalOperations.tenantId} AND a.external_operation_id=${externalOperations.id}
            AND i.provider=${externalOperations.provider} AND i.integration_id=${externalOperations.integrationId}
            AND i.request_hash=${externalOperations.requestHash} AND i.request_may_have_left_at IS NOT NULL)`,
        businessEffectId: externalOperations.businessEffectId,
        integrationId: externalOperations.integrationId,
        provider: externalOperations.provider,
        response: externalOperations.response,
        observation: externalOperations.observation,
        verificationStatus: externalOperations.verificationStatus,
        workflowStepId: workflowSteps.id,
      }).from(externalOperations).leftJoin(workflowSteps, and(
        eq(workflowSteps.tenantId, tenantId),
        eq(workflowSteps.businessEffectId, externalOperations.businessEffectId),
      )).where(and(
        eq(externalOperations.tenantId, tenantId),
        eq(externalOperations.domainActionId, domainActionId!),
        eq(externalOperations.operationKey, externalOperationKey!),
      )).limit(1)))[0];
  if (operation?.provider === "finnor_plugin_runtime" && integrationOperationId && !operation.integrationId) {
    if (operation.businessEffectId) {
      const eligibilityMembers = await withTenant(tenantId, db => db.select({
        domainActionId: externalOperations.domainActionId, externalOperationKey: externalOperations.operationKey,
      }).from(externalOperations).where(and(
        eq(externalOperations.tenantId, tenantId), eq(externalOperations.businessEffectId, operation.businessEffectId!),
        inArray(externalOperations.provider, [ELIGIBILITY_TEST_PROVIDER, SOURCING_TEST_PROVIDER]),
      )).limit(2));
      if (eligibilityMembers.length > 1) throw new Error("Eligibility exercise has more than one logical provider operation");
      if (eligibilityMembers[0]?.domainActionId) {
        await handleObservation({ tenantId, attempt, ...eligibilityMembers[0] }, integrationOperationId);
        return;
      }
    }
    await observeRecoveredAuthorizedAttempt(tenantId, integrationOperationId);
    return;
  }
  if (!operation?.businessEffectId || !operation.integrationId || !operation.provider) return;
  if (operation.provider === "finnor_closing_provider") {
    // The closing adapter reads original operations through separate credential
    // custody and qualified signed evidence, not a generic source-sync adapter.
    const linked = await withTenant(tenantId, async db => (await db.execute((await import("drizzle-orm")).sql`
      SELECT q.id,q.generation FROM finnor_os.pe_closing_node_links l JOIN finnor_os.pe_closing_programmes q
        ON q.tenant_id=l.tenant_id AND q.id=l.programme_id
      WHERE l.tenant_id=${tenantId}::uuid AND l.business_effect_id=${operation.businessEffectId}::uuid`)).rows[0]) as { id: string; generation: number } | undefined;
    if (linked) await enqueueJobAt("advance_closing_programme_v1", {
      tenantId, programmeId: linked.id, generation: linked.generation,
    }, new Date(), `v3:${linked.id}:${linked.generation}:original-operation:${operation.businessEffectId}:${attempt}`);
    return;
  }
  const standing = standingCommitmentEffectId === operation.businessEffectId && operation.provider === ELIGIBILITY_TEST_PROVIDER
    && "possibleEgress" in operation && operation.possibleEgress && await withTenant(tenantId, async db => {
      const match = await db.execute(sql`SELECT 1 FROM finnor_os.standing_settlement_commitments c
        JOIN finnor_os.workflow_steps s ON s.tenant_id=c.tenant_id AND s.business_effect_id=c.effect_id
        WHERE c.tenant_id=${tenantId}::uuid AND c.effect_id=${operation.businessEffectId}::uuid
          AND c.action_id=${domainActionId}::uuid AND c.command_id IS NOT NULL
          AND s.id=${operation.workflowStepId}::uuid AND s.status<>'leased'`);
      return match.rows.length === 1;
    });
  if (standingCommitmentEffectId && !standing) return;
  if (standing && operation.verificationStatus === "verified" && operation.observation) {
    // The previous process may have committed exact verification before it
    // published workflow/Work progress. Reuse that observation with no new GET.
    await settleExternalEffectObservation(operation.observation as ExternalEffectObservation, { domainActionId, externalOperationKey });
    return;
  }
  if ((!standing && operation.verificationStatus === "divergent") || operation.verificationStatus === "verified") {
    // Settlement may have completed the step and then died before advancing its run.
    if (operation.verificationStatus === "verified" && operation.workflowStepId) {
      if (operation.observation && await resumeVerifiedObservation(tenantId, operation.businessEffectId, operation.workflowStepId,
        { integrationOperationId, domainActionId, externalOperationKey })) return;
      const [settled] = await withTenant(tenantId, (db) => db.select({ runId: workflowSteps.workflowRunId }).from(workflowSteps)
        .innerJoin(workflowRuns, and(eq(workflowRuns.tenantId, workflowSteps.tenantId), eq(workflowRuns.id, workflowSteps.workflowRunId)))
        .where(and(
          eq(workflowSteps.tenantId, tenantId),
          eq(workflowSteps.id, operation.workflowStepId!),
          eq(workflowSteps.status, "completed"),
          eq(workflowRuns.status, "running"),
        )).limit(1));
      if (settled) await advanceWorkflow(tenantId, settled.runId);
    }
    return;
  }

  const [effectRow, integration] = await Promise.all([
    withTenant(tenantId, (db) => db.select({ effect: businessEffects.effect }).from(businessEffects).where(and(
      eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, operation.businessEffectId!),
    )).limit(1)).then((rows) => rows[0]),
    withTenant(tenantId, (db) => db.select().from(tenantIntegrations).where(and(
      eq(tenantIntegrations.tenantId, tenantId), eq(tenantIntegrations.id, operation.integrationId!),
    )).limit(1)).then((rows) => rows[0]),
  ]);
  if (!effectRow || !integration || integration.binding !== operation.provider) throw new Error("Observation operation/effect/integration linkage is invalid");
  const effect = effectRow.effect as BusinessEffectSet;
  if (operation.provider === ELIGIBILITY_TEST_PROVIDER || operation.provider === SOURCING_TEST_PROVIDER) {
    const delegated = delegatedTestDispatch(effect.operation.name);
    if (!domainActionId || !externalOperationKey || delegated?.provider !== operation.provider
        || effect.source.domainActionId !== domainActionId || effect.bindings[0]?.tenantIntegrationId !== integration.id) {
      throw new Error("Delegated test observation is not bound to the exact native effect");
    }
    if (operation.provider === ELIGIBILITY_TEST_PROVIDER && "externalOperationId" in operation && !operation.possibleEgress) {
      if (parkedRuntimeId) {
        if (operation.executionState !== "known_failed") {
          await recoverStaleProviderOperations(tenantId, { operationId: operation.externalOperationId, staleBefore: new Date() });
        }
        if (await settleRecoveredEligibilityRefusal(tenantId, parkedRuntimeId, operation.externalOperationId)) return;
      } else if (operation.executionState === "known_failed") return;
    }
    // A queued poll or a pre-egress refusal confers no observation right.
    if (!("possibleEgress" in operation) || !operation.possibleEgress) return;
    if (!standing && !parkedRuntimeId && operation.workflowStepId) {
      const [step] = await withTenant(tenantId, async db => (await db.execute<{
        status: string; runtime_readback_scheduled: boolean;
      }>(sql`
        SELECT s.status, EXISTS (
          SELECT 1 FROM finnor_os.integration_operations i
          JOIN finnor_os.jobs j ON j.tenant_id=i.tenant_id
            AND j.idempotency_key='observe-recovered-attempt:'||i.id||':'||s.dispatch_generation
          WHERE i.tenant_id=s.tenant_id AND i.workflow_step_id=s.id AND i.provider='finnor_plugin_runtime'
        ) AS runtime_readback_scheduled FROM finnor_os.workflow_steps s
        WHERE s.tenant_id=${tenantId}::uuid AND s.id=${operation.workflowStepId}::uuid
      `)).rows);
      if (step?.status === "leased" || step?.runtime_readback_scheduled) return;
    }
    const { providerProfileDigest, ...expected } = delegated.input(effect);
    const sourcing = operation.provider === SOURCING_TEST_PROVIDER;
    const rebate = "rebateScope" in expected && expected.rebateScope;
    const observed = await (sourcing ? readSourcingTestProvider : readEligibilityTestProvider)(
      tenantId, integration.id, effect.id, providerProfileDigest).catch(() => undefined);
    await settleExternalEffectObservation(observeDelegatedEffect({
      tenantId, businessEffectId: effect.id, integrationId: integration.id, provider: operation.provider,
      externalObjectType: sourcing ? "sourcing_indication" : rebate ? "portfolio_service_rebate_credit" : "eligibility_award",
      externalId: effect.id, observedAt: new Date().toISOString(),
      expected: rebate ? { ...expected, status: "credit_posted", postedCreditMinor: expected.grossMinor }
        : { ...expected, status: sourcing ? "received" : "exercised" },
      observed, evidence: { mechanism: "read_after_write" },
    }), { domainActionId, externalOperationKey });
    // A lost read is not evidence of absence. Retry only observation, bound
    // to the same parked operation. Never create another dispatch reservation.
    if (sourcing && !observed && attempt < 5) {
      const retry = parkedRuntimeId ? { tenantId, integrationOperationId: parkedRuntimeId }
        : { tenantId, domainActionId, externalOperationKey };
      await reschedule(retry, tenantId, domainActionId + ":" + externalOperationKey, attempt);
    }
    return;
  }
  const registry = createSourceAdapterRegistry();
  let adapter;
  try {
    adapter = registry.get(integration.binding);
  } catch (error) {
    if (attempt < 5) return reschedule(payload, tenantId, integrationOperationId ?? `${domainActionId}:${externalOperationKey}`, attempt);
    await settleExternalEffectObservation({
      tenantId,
      businessEffectId: operation.businessEffectId,
      integrationId: integration.id,
      provider: integration.binding,
      externalObjectType: "unknown",
      observedAt: new Date().toISOString(),
      classification: "unknown",
      expected: {},
      evidence: { mechanism: "poll" },
    }, { integrationOperationId, domainActionId, externalOperationKey });
    return;
  }

  const target = adapter.observationTarget?.(object(operation.response), effect) ?? null;
  if (!target) {
    if (attempt < 5) return reschedule(payload, tenantId, integrationOperationId ?? `${domainActionId}:${externalOperationKey}`, attempt);
    await settleExternalEffectObservation({
      tenantId, businessEffectId: operation.businessEffectId, integrationId: integration.id, provider: integration.binding,
      externalObjectType: "unknown", observedAt: new Date().toISOString(), classification: "unknown", expected: {},
      evidence: { mechanism: "poll" },
    }, { integrationOperationId, domainActionId, externalOperationKey });
    return;
  }

  try {
    const credentialContext = await loadSourceCredentialContext(tenantId, {
      ...integration,
      binding: integration.binding,
    } as Parameters<typeof loadSourceCredentialContext>[1]);
    let record = await adapter.readObject(target.objectType, target.externalId, {
      tenantId, integrationId: integration.id, config: object(integration.config), credentialContext,
    });
    if ((!record || (adapter.isTerminalObservation && !adapter.isTerminalObservation(record))) && attempt < 8) {
      return reschedule(payload, tenantId, integrationOperationId ?? `${domainActionId}:${externalOperationKey}`, attempt);
    }
    if (record) {
      record = { ...record, businessEffectId: operation.businessEffectId };
      if (record.materialization === "observe_only") {
        await withTenant(tenantId, (db) => materializeSourceRecord(db, record!));
      }
    }
    const observation = observeExternalEffect({
      tenantId,
      businessEffectId: operation.businessEffectId,
      integrationId: integration.id,
      provider: integration.binding,
      externalObjectType: target.objectType,
      externalId: target.externalId,
      observedAt: record?.observedAt ?? new Date().toISOString(),
      expected: target.expected,
      observed: record?.data,
      // A query miss, including after recovery or polling exhaustion, is not
      // authoritative whole-operation absence and must never authorize replay.
      definitelyAbsent: false,
      evidence: { mechanism: "read_after_write" },
    });
    await settleExternalEffectObservation(observation, { integrationOperationId, domainActionId, externalOperationKey });
  } catch (error) {
    const retryable = error instanceof IntegrationError && error.retryable;
    if (retryable && attempt < 8) return reschedule(payload, tenantId, integrationOperationId ?? `${domainActionId}:${externalOperationKey}`, attempt);
    throw error;
  }
}
