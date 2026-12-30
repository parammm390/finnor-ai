import {
  businessEffects,
  decisionReceipts,
  domainActions,
  externalOperations,
  externalRefs,
  integrationOperations,
  providerOperationAttempts,
  reconciliationCases,
  reconcileWorkStatus,
  tenantIntegrations,
  transactionClient,
  withTenant,
  workflowSteps,
} from "@finnor/db";
import { observeExternalEffect } from "@finnor/data-platform";
import { recordStandingSettlementReadbackTx, supplierInvocationDeadline } from "../../db/standing-settlement";
import type { BusinessEffectSet, ExternalEffectObservation } from "@finnor/shared-types";
import { advanceWorkflow, completeReconciledStep, completeStep, failStep, type StepObservationFence } from "@finnor/workflow-runtime/steps";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { resumeObjectiveForAction } from "./objective-loop";
import { createHash } from "node:crypto";
import { exactInstant } from "../../db/keyset";
import { supplierRight, verifySupplierResult, type SupplierAttempt } from "../../tools/src/supplier-acceptance";
import { delegatedTestDispatch } from "./delegated-test-effects";
import { awardSchema } from "../../tools/src/eligibility-test-provider";
import { ingestIntegrationEvent } from "./event-waits";
import { ELIGIBILITY_ACTION, eligibilityTestCapacityForEffect } from "./eligibility-effect";

/** A signed refusal has no credit fields. Do not invent them or hash
 * undefined through the generic credit comparator. This is provisional until
 * the settlement transaction authenticates the independent result key. */
export function observeDelegatedEffect(input: Omit<ExternalEffectObservation, "classification" | "mismatches">): ExternalEffectObservation {
  if (input.externalObjectType === "portfolio_service_rebate_credit" && input.observed) {
    if (input.observed.status === "closed_unaccepted") {
      return { ...input, classification: "divergent",
        mismatches: [{ path: "status", expected: "credit_posted", observed: "closed_unaccepted" }] };
    }
    const { supplierProof, ...credit } = input.observed;
    const parsed = awardSchema.safeParse(credit);
    if (!parsed.success || parsed.data.status !== "credit_posted") {
      return { ...input, observed: undefined, classification: "unknown", mismatches: [] };
    }
  }
  return observeExternalEffect(input);
}

export interface ExternalObservationReferences {
  integrationOperationId?: string;
  domainActionId?: string;
  externalOperationKey?: string;
  providerEventId?: string;
}

interface MemberSummary {
  memberCount: number;
  verifiedCount: number;
  knownFailedCount: number;
  uncertainCount: number;
  divergentCount: number;
  incompleteCount: number;
  compensatedCount: number;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function operationMemberSummary(rows: Array<typeof externalOperations.$inferSelect>): MemberSummary {
  const summary: MemberSummary = {
    memberCount: rows.length,
    verifiedCount: 0,
    knownFailedCount: 0,
    uncertainCount: 0,
    divergentCount: 0,
    incompleteCount: 0,
    compensatedCount: 0,
  };
  for (const row of rows) {
    const reconciliationOutcome = record(row.response).reconciliationOutcome;
    if (row.executionState === "verified"
        || (row.executionState === "reconciled" && reconciliationOutcome === "happened_as_intended")) {
      summary.verifiedCount += 1;
    } else if (row.executionState === "known_failed"
        || (row.executionState === "reconciled" && reconciliationOutcome === "definitely_did_not_happen")) {
      summary.knownFailedCount += 1;
    } else if (row.executionState === "unknown_outcome" || row.executionState === "reconciliation_required") {
      summary.uncertainCount += 1;
    } else if (row.executionState === "divergent") {
      summary.divergentCount += 1;
    } else if (row.executionState === "compensated") {
      summary.compensatedCount += 1;
    } else {
      summary.incompleteCount += 1;
    }
  }
  return summary;
}

/**
 * The sole terminal boundary for exact provider read-back/events.
 *
 * A BusinessEffect is an aggregate authorization envelope, not a synonym for one
 * provider request. This first settles the referenced logical provider operation,
 * then derives aggregate effect truth from every member. Verified members are
 * monotonic and never become replay candidates merely because another member is
 * incomplete, failed, divergent, or unknown.
 */
export async function settleExternalEffectObservation(
  observation: ExternalEffectObservation,
  refs: ExternalObservationReferences = {},
): Promise<void> {
  const [loaded] = await withTenant(observation.tenantId, (db) => db.select({
    effectId: businessEffects.id,
    effectStatus: businessEffects.status,
    semanticHash: businessEffects.semanticHash,
    effectActionId: businessEffects.domainActionId,
    actionWorkId: domainActions.workId,
    actionOwnerId: domainActions.initiatedBy,
    effect: businessEffects.effect,
  }).from(businessEffects).innerJoin(domainActions, and(
    eq(domainActions.tenantId, observation.tenantId),
    eq(domainActions.id, businessEffects.domainActionId),
  )).where(and(
    eq(businessEffects.tenantId, observation.tenantId),
    eq(businessEffects.id, observation.businessEffectId),
  )).limit(1));
  if (!loaded || !loaded.effectActionId) throw new Error("External observation does not match a tenant Business Effect/action");
  if (refs.domainActionId && refs.domainActionId !== loaded.effectActionId) throw new Error("External observation action/effect mismatch");
  const effect = loaded.effect as BusinessEffectSet;
  const eligibilityCapacity = eligibilityTestCapacityForEffect(effect);
  const isPortfolioRebate = effect.operation.name === ELIGIBILITY_ACTION && Boolean(effect.delta.values.rebateScope);
  const delegated = delegatedTestDispatch(effect.operation.name);
  const input = delegated?.input(effect);
  const right = isPortfolioRebate && effect.delta.values.supplierRight !== undefined
    ? supplierRight.parse(effect.delta.values.supplierRight) : null;
  if (delegated && input) {
    const { providerProfileDigest, ...request } = input;
    const sourcing = effect.operation.name !== ELIGIBILITY_ACTION;
    const expected = isPortfolioRebate && "grossMinor" in request
      ? { ...request, status: "credit_posted", postedCreditMinor: request.grossMinor }
      : { ...request, status: sourcing ? "received" : "exercised" };
    const { tenantId, businessEffectId, integrationId, provider, externalObjectType, externalId, observedAt, observed } = observation;
    // Never forward caller-supplied classification, mismatches or an unproved
    // definitelyAbsent flag. Missing and failed GETs keep the original exposure.
    const checked = observeDelegatedEffect({ tenantId, businessEffectId, integrationId, provider,
      externalObjectType, externalId, observedAt, observed, expected, evidence: { mechanism: "read_after_write" } });
    if (refs.integrationOperationId || !refs.externalOperationKey || !refs.domainActionId
        || effect.id !== businessEffectId || effect.semanticHash !== loaded.semanticHash || effect.source.workId !== loaded.actionWorkId
        || effect.source.domainActionId !== loaded.effectActionId || provider !== delegated.provider
        || externalObjectType !== (sourcing ? "sourcing_indication" : isPortfolioRebate ? "portfolio_service_rebate_credit" : "eligibility_award")
        || integrationId !== effect.bindings[0]?.tenantIntegrationId || externalId !== effect.id
        || observation.evidence.mechanism !== "read_after_write" || checked.classification !== observation.classification
        || !Number.isFinite(Date.parse(observedAt)) || new Date(observedAt).toISOString() !== observedAt) {
      throw new Error("Delegated settlement requires the independent read of its exact operation");
    }
    observation = checked;
  }

  const [integration] = await withTenant(observation.tenantId, (db) => db.select({
    id: tenantIntegrations.id,
    binding: tenantIntegrations.binding,
  }).from(tenantIntegrations).where(and(
    eq(tenantIntegrations.tenantId, observation.tenantId),
    eq(tenantIntegrations.id, observation.integrationId),
  )).limit(1));
  if (!integration || integration.binding !== observation.provider) {
    throw new Error("External observation does not match the configured tenant integration/account");
  }

  const checkedAt = new Date(observation.observedAt);
  if (Number.isNaN(checkedAt.getTime())) throw new Error("External observation timestamp is invalid");
  if (!refs.integrationOperationId && !(refs.domainActionId && refs.externalOperationKey)) {
    throw new Error("External observation requires an exact logical-operation reference");
  }

  const settlement = await withTenant(observation.tenantId, async (db) => {
    // Serialize observers for different members through the aggregate Effect row.
    await db.execute(sql`SELECT id FROM ${businessEffects}
      WHERE ${businessEffects.tenantId}=${observation.tenantId}
        AND ${businessEffects.id}=${observation.businessEffectId}::uuid FOR UPDATE`);
    const [currentEffect] = await db.select({ status: businessEffects.status }).from(businessEffects).where(and(
      eq(businessEffects.tenantId, observation.tenantId),
      eq(businessEffects.id, observation.businessEffectId),
    )).limit(1);
    if (!currentEffect) throw new Error("Business Effect disappeared during observation settlement");

    let dispatchedAttemptId: string | undefined;
    let exactExternalOperationId: string | null = null;
    if (refs.externalOperationKey && refs.domainActionId) {
      await db.execute(sql`SELECT id FROM ${externalOperations}
        WHERE ${externalOperations.tenantId}=${observation.tenantId}
          AND ${externalOperations.domainActionId}=${refs.domainActionId}::uuid
          AND ${externalOperations.operationKey}=${refs.externalOperationKey} FOR UPDATE`);
      const [member] = await db.select().from(externalOperations).where(and(
        eq(externalOperations.tenantId, observation.tenantId),
        eq(externalOperations.domainActionId, refs.domainActionId),
        eq(externalOperations.operationKey, refs.externalOperationKey),
        eq(externalOperations.integrationId, observation.integrationId),
        eq(externalOperations.businessEffectId, observation.businessEffectId),
      )).limit(1);
      if (!member) throw new Error("Observation does not bind to the exact logical provider operation/account/effect");
      exactExternalOperationId = member.id;

      // Exact member verification is monotonic. A late poll or out-of-order event
      // cannot turn already-proven state back into uncertainty or divergence.
      if (delegated && input) {
        const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const key = delegated.tool + ":semantic:" + createHash("sha256").update(effect.id).digest("hex").slice(0, 32);
        const marker = await db.execute<SupplierAttempt & { timely: boolean }>(sql`
          SELECT a.id AS "attemptId",i.id AS "invocationId",${exactInstant(sql`i.request_may_have_left_at`)} AS "dispatchedAt",
            ${supplierInvocationDeadline("i")} AS deadline,
            i.request_may_have_left_at<=${checkedAt} AND ${checkedAt}::timestamptz<=clock_timestamp() AS timely
          FROM finnor_os.provider_operation_attempts a
          JOIN finnor_os.provider_invocations i ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
          JOIN finnor_os.business_effects e ON e.tenant_id=i.tenant_id AND e.id=${effect.id}::uuid
          LEFT JOIN finnor_os.standing_settlement_commitments c ON c.tenant_id=e.tenant_id AND c.effect_id=e.id
          WHERE a.tenant_id=${observation.tenantId}::uuid AND a.external_operation_id=${member.id}::uuid
            AND e.effect=${JSON.stringify(effect)}::jsonb AND i.request_may_have_left_at IS NOT NULL
            AND i.provider=${delegated.provider} AND i.integration_id=${observation.integrationId}::uuid
            AND i.request_hash=${requestHash} LIMIT 2`);
        const dispatch = marker.rows[0];
        if (marker.rows.length !== 1 || !dispatch?.timely || member.provider !== delegated.provider
            || member.operationKey !== key || member.requestHash !== requestHash) {
          throw new Error("Delegated readback requires the original provider dispatch reservation");
        }
        dispatchedAttemptId = dispatch.attemptId;
        if (isPortfolioRebate && "grossMinor" in input) {
          const { providerProfileDigest, ...request } = input;
          const state = observation.observed;
          if (state) {
            const { supplierProof, ...award } = state;
            const parsed = awardSchema.safeParse(award);
            const credit = parsed.success && parsed.data.status === "credit_posted"
              && parsed.data.creditPostedOn >= parsed.data.rebateScope.servicePeriodEndExclusive
              && parsed.data.creditPostedOn <= observation.observedAt.slice(0, 10);
            const authentic = right ? verifySupplierResult(right, request, dispatch, state, observation.observedAt)
              : supplierProof === undefined;
            if (!authentic || (!credit && !(right && state.status === "closed_unaccepted"))) {
              observation = { ...observation, observed: undefined, mismatches: [], classification: "unknown" };
            }
          }
          // An independently witnessed closure permanently excludes acceptance
          // of this key. A later signed credit would contradict the destination
          // contract. Preserve both statements for review without posting it.
          if (right && observation.classification === "present") {
            const prior = await db.execute(sql`SELECT 1 FROM finnor_os.standing_settlement_readbacks b
              WHERE b.tenant_id=${observation.tenantId}::uuid AND b.effect_id=${effect.id}::uuid
                AND b.operation_id=${member.id}::uuid AND b.classification='divergent'
                AND b.evidence #>> '{observed,status}'='closed_unaccepted' LIMIT 1`);
            if (prior.rows.length) observation = { ...observation, classification: "divergent",
              mismatches: [{ path: "status", expected: "closed_unaccepted", observed: "credit_posted" }] };
          }
          await recordStandingSettlementReadbackTx(db, observation, member.id);
        }
      }
      const retainedDivergence = isPortfolioRebate && member.executionState === "divergent" && observation.classification === "unknown";
      const mayAdvanceMember = !retainedDivergence && (member.executionState !== "verified" || (!isPortfolioRebate && observation.classification === "present"));
      if (mayAdvanceMember) {
        const response = {
          ...record(member.response),
          ...(observation.classification === "absent"
            ? { reconciliationOutcome: "definitely_did_not_happen" }
            : observation.classification === "present"
              ? { reconciliationOutcome: "happened_as_intended" }
              : {}),
        };
        const executionState = observation.classification === "present" ? "verified" as const
          : observation.classification === "divergent" ? "divergent" as const
            : observation.classification === "absent" ? "reconciled" as const
              : "reconciliation_required" as const;
        const [updated] = await db.update(externalOperations).set({
          status: observation.classification === "present" ? "succeeded"
            : observation.classification === "absent" ? "failed"
              : observation.classification === "unknown" ? "unknown" : member.status,
          response,
          externalObservedAt: checkedAt,
          verificationStatus: observation.classification === "present" ? "verified"
            : observation.classification === "divergent" ? "divergent" : "unknown",
          observation,
          executionState,
          verifiedAt: observation.classification === "present" ? checkedAt : member.verifiedAt,
          version: sql`${externalOperations.version} + 1`,
          updatedAt: new Date(),
        }).where(and(
          eq(externalOperations.tenantId, observation.tenantId),
          eq(externalOperations.id, member.id),
          eq(externalOperations.version, member.version),
        )).returning({ id: externalOperations.id });
        if (!updated) throw new Error("Logical provider operation changed during observation settlement");
        if (eligibilityCapacity && observation.classification === "present") {
          const allocation = await import("../../private-equity/src/allocation-store");
          if (isPortfolioRebate) {
            // A durable dispatch has already happened. Record what this exact provider read
            // proved, not a new allocation decision on behalf of the former approver.
            await allocation.reconcileObservedRebateCapacityTx(transactionClient(db), observation.tenantId, updated.id, checkedAt);
          } else {
            await allocation.reconcileEligibilityTestCapacity({ auth: {
              tenantId: observation.tenantId, userId: loaded.actionOwnerId!, role: "owner",
            } }, transactionClient(db), { ...eligibilityCapacity, externalOperationId: updated.id });
          }
        }

        const [latestAttempt] = dispatchedAttemptId ? [{ id: dispatchedAttemptId }] : await db.select({ id: providerOperationAttempts.id }).from(providerOperationAttempts).where(and(
          eq(providerOperationAttempts.tenantId, observation.tenantId),
          eq(providerOperationAttempts.externalOperationId, member.id),
        )).orderBy(desc(providerOperationAttempts.ordinal)).limit(1);
        if (latestAttempt) await db.update(providerOperationAttempts).set({
          status: observation.classification === "present" ? "verified"
            : observation.classification === "divergent" ? "divergent"
              : observation.classification === "absent" ? "reconciled" : "reconciliation_required",
          finishedAt: checkedAt,
          outcomeDetail: { observation },
        }).where(and(
          eq(providerOperationAttempts.tenantId, observation.tenantId),
          eq(providerOperationAttempts.id, latestAttempt.id),
        ));
      }
    }

    if (refs.integrationOperationId) {
      const [legacyOperation] = await db.update(integrationOperations).set({
        externalObservedAt: checkedAt,
        verificationStatus: observation.classification === "present" ? "verified"
          : observation.classification === "divergent" ? "divergent" : "unknown",
        observation,
        updatedAt: new Date(),
      }).where(and(
        eq(integrationOperations.tenantId, observation.tenantId),
        eq(integrationOperations.id, refs.integrationOperationId),
        eq(integrationOperations.integrationId, observation.integrationId),
        eq(integrationOperations.businessEffectId, observation.businessEffectId),
        ...(observation.classification === "present"
          ? []
          : [sql`${integrationOperations.verificationStatus} <> 'verified'`]),
      )).returning({ id: integrationOperations.id });
      if (!legacyOperation && currentEffect.status !== "verified") {
        const [exists] = await db.select({ id: integrationOperations.id }).from(integrationOperations).where(and(
          eq(integrationOperations.tenantId, observation.tenantId),
          eq(integrationOperations.id, refs.integrationOperationId),
          eq(integrationOperations.integrationId, observation.integrationId),
          eq(integrationOperations.businessEffectId, observation.businessEffectId),
        )).limit(1);
        if (!exists) throw new Error("Observation does not bind to the exact legacy integration operation/account/effect");
      }
    }

    if (observation.externalId) await db.update(externalRefs).set({
      lastEffectId: observation.businessEffectId,
      updatedAt: new Date(),
    }).where(and(
      eq(externalRefs.tenantId, observation.tenantId),
      eq(externalRefs.integrationId, observation.integrationId),
      eq(externalRefs.externalObjectType, observation.externalObjectType),
      eq(externalRefs.externalId, observation.externalId),
    ));

    const members = await db.select().from(externalOperations).where(and(
      eq(externalOperations.tenantId, observation.tenantId),
      eq(externalOperations.businessEffectId, observation.businessEffectId),
    ));
    const summary = operationMemberSummary(members);
    // Historical protocol-1 effects may have only the aggregate integration row.
    if (summary.memberCount === 0) {
      summary.memberCount = 1;
      if (observation.classification === "present") summary.verifiedCount = 1;
      else if (observation.classification === "absent") summary.knownFailedCount = 1;
      else if (observation.classification === "divergent") summary.divergentCount = 1;
      else summary.uncertainCount = 1;
    }

    const immutableVerified = currentEffect.status === "verified";
    const immutableCompensated = currentEffect.status === "compensated";
    const contested = immutableVerified && isPortfolioRebate && observation.classification === "divergent";
    const allVerified = !contested && (immutableVerified || summary.verifiedCount === summary.memberCount);
    const aggregateState = immutableVerified ? "verified" as const
      : immutableCompensated ? "compensated" as const
        : summary.divergentCount > 0 ? "divergent" as const
          : summary.uncertainCount > 0 ? "reconciliation_required" as const
            : allVerified ? "verified" as const
              : summary.knownFailedCount === summary.memberCount ? "failed" as const
                : "partially_verified" as const;
    const verificationState = aggregateState === "verified" ? "verified" as const
      : aggregateState === "divergent" ? "divergent" as const
        : aggregateState === "reconciliation_required" ? "reconciliation_required" as const
          : aggregateState === "partially_verified" ? "partially_verified" as const
            : "unverified" as const;
    const verification = {
      state: verificationState,
      basis: aggregateState === "verified"
        ? "Every logical provider-operation member is verified against its exact provider/account target"
        : aggregateState === "divergent"
          ? "At least one logical provider-operation member diverges from the authorized intent"
          : aggregateState === "reconciliation_required"
            ? "At least one logical provider-operation member remains uncertain; replay is prohibited"
            : aggregateState === "partially_verified"
              ? "BusinessEffect members are only partially settled; verified members remain final and are not replay candidates"
              : aggregateState === "compensated"
                ? "The original effect remains in compensated history"
                : "Every settled logical provider-operation member is known not to have produced the intended state",
      checkedAt: checkedAt.toISOString(),
      observed: {
        latestObservation: observation,
        operationMembers: summary,
        exactExternalOperationId,
      },
    };

    const preserveDivergence = isPortfolioRebate && currentEffect.status === "divergent" && observation.classification === "unknown";
    if (!immutableVerified && !immutableCompensated && !preserveDivergence) await db.update(businessEffects).set({
      status: aggregateState,
      observedResult: { latestObservation: observation, operationMembers: summary },
      verification,
      observedAt: checkedAt,
    }).where(and(
      eq(businessEffects.tenantId, observation.tenantId),
      eq(businessEffects.id, observation.businessEffectId),
    ));

    const hasTerminalProblem = summary.divergentCount > 0
      || summary.uncertainCount > 0
      || summary.knownFailedCount > 0
      || summary.compensatedCount > 0;
    const actionStatus = allVerified ? "completed" as const
      : hasTerminalProblem ? "needs_human_review" as const
        : "executing" as const;
    await db.update(domainActions).set({
      status: actionStatus,
      ...(actionStatus === "executing" ? {} : { executionStartedAt: null }),
    }).where(and(
      eq(domainActions.tenantId, observation.tenantId),
      eq(domainActions.id, loaded.effectActionId!),
      inArray(domainActions.status, ["executing", "needs_human_review", "blocked_integration_unavailable", "failed"]),
    ));
    if (!immutableVerified || !isPortfolioRebate) await db.update(decisionReceipts).set({ executedEffectHash: loaded.semanticHash, verification }).where(and(
      eq(decisionReceipts.tenantId, observation.tenantId),
      eq(decisionReceipts.businessEffectId, observation.businessEffectId),
    ));

    const resolutionOutcome = observation.classification === "present" ? "happened_as_intended" as const
      : observation.classification === "absent" ? "definitely_did_not_happen" as const
        : null;
    if (resolutionOutcome && exactExternalOperationId) {
      await db.update(reconciliationCases).set({
        status: "resolved",
        resolution: { classification: observation.classification, observedAt: checkedAt.toISOString() },
        resolutionOutcome,
        resolutionEvidence: { observation, exactExternalOperationId },
        resolvedBy: "system:external-observer",
        resolutionProvider: String(observation.provider),
        resolutionIntegrationId: observation.integrationId,
        resolvedAt: new Date(),
        version: sql`${reconciliationCases.version} + 1`,
      }).where(and(
        eq(reconciliationCases.tenantId, observation.tenantId),
        eq(reconciliationCases.relatedExternalOperationId, exactExternalOperationId),
        eq(reconciliationCases.status, "open"),
      ));
    }
    if (allVerified && observation.classification === "present") {
      await db.update(reconciliationCases).set({
        status: "resolved",
        resolution: { classification: "present", observedAt: checkedAt.toISOString(), aggregate: summary },
        resolutionOutcome: "happened_as_intended",
        resolutionEvidence: { observation, operationMembers: summary },
        resolvedBy: "system:external-observer",
        resolutionProvider: String(observation.provider),
        resolutionIntegrationId: observation.integrationId,
        resolvedAt: new Date(),
        version: sql`${reconciliationCases.version} + 1`,
      }).where(and(
        eq(reconciliationCases.tenantId, observation.tenantId),
        eq(reconciliationCases.businessEffectId, observation.businessEffectId),
        eq(reconciliationCases.status, "open"),
      ));
    } else if (observation.classification === "divergent" || (!allVerified && observation.classification === "unknown")) {
      const openPredicate = exactExternalOperationId
        ? and(
            eq(reconciliationCases.tenantId, observation.tenantId),
            eq(reconciliationCases.relatedExternalOperationId, exactExternalOperationId),
            eq(reconciliationCases.status, "open"),
          )
        : and(
            eq(reconciliationCases.tenantId, observation.tenantId),
            eq(reconciliationCases.businessEffectId, observation.businessEffectId),
            eq(reconciliationCases.status, "open"),
          );
      const [open] = await db.select({ id: reconciliationCases.id }).from(reconciliationCases).where(openPredicate).limit(1);
      if (!open) await db.insert(reconciliationCases).values({
        tenantId: observation.tenantId,
        caseType: observation.classification === "divergent" ? "external_drift" : "unknown_delivery",
        businessEffectId: observation.businessEffectId,
        integrationId: observation.integrationId,
        relatedExternalOperationId: exactExternalOperationId,
        classification: observation.classification === "divergent" ? "operation_after_state_mismatch" : "operation_observation_inconclusive",
        authoritativeSide: "external",
        details: { observation, operationMembers: summary },
      });
    }

    const steps = await db.select({
      id: workflowSteps.id,
      runId: workflowSteps.workflowRunId,
      status: workflowSteps.status,
      executionState: workflowSteps.executionState,
      dispatchGeneration: workflowSteps.dispatchGeneration,
    }).from(workflowSteps).where(and(
      eq(workflowSteps.tenantId, observation.tenantId),
      eq(workflowSteps.businessEffectId, observation.businessEffectId),
    ));
    return { aggregateState, allVerified, hasTerminalProblem, verification, summary, steps };
  });

  // Observation settlement owns waiting-observation steps, and steps it failed as
  // reconciling once every member is verified. If evidence races a still-leased
  // worker, the durable member truth is already stored; that worker must consult it
  // before parking/completing under its own claim fence.
  for (const step of settlement.steps) {
    const fence: StepObservationFence = { kind: "observation", dispatchGeneration: step.dispatchGeneration };
    if (step.status === "failed" && step.executionState === "reconciling" && settlement.allVerified) {
      const reconciled = await completeReconciledStep(observation.tenantId, step.id, {
        latestObservation: observation,
        verification: settlement.verification,
        operationMembers: settlement.summary,
      }, fence);
      if (reconciled) await advanceWorkflow(observation.tenantId, step.runId);
      continue;
    }
    if (step.status !== "waiting_observation") continue;
    if (settlement.allVerified) {
      await completeStep(observation.tenantId, step.id, {
        latestObservation: observation,
        verification: settlement.verification,
        operationMembers: settlement.summary,
      }, fence);
      await advanceWorkflow(observation.tenantId, step.runId);
    } else if (settlement.hasTerminalProblem && !(eligibilityCapacity && settlement.aggregateState === "reconciliation_required")) {
      const unknown = settlement.aggregateState === "reconciliation_required";
      await failStep(
        observation.tenantId,
        step.id,
        settlement.verification.basis,
        unknown ? "unknown_outcome" : settlement.aggregateState === "divergent" ? "conflict" : "retryable",
        fence,
        unknown || settlement.aggregateState === "divergent" ? "reconciling" : "failed_after_possible_effect",
      );
      await advanceWorkflow(observation.tenantId, step.runId);
    }
  }

  await publishObservation(observation, refs, loaded, settlement.summary, checkedAt);
}

/** Redeliver the committed result after a crash. The job supplies identities
 * only. Require the exact provider member, final aggregate and linked action
 * to agree in one snapshot before using the existing dispatch fence. */
export async function resumeVerifiedObservation(
  tenantId: string, effectId: string, stepId: string, refs: ExternalObservationReferences,
): Promise<boolean> {
  const binding = refs.integrationOperationId
    ? sql`EXISTS (SELECT FROM finnor_os.integration_operations i
        WHERE i.tenant_id=e.tenant_id AND i.id=${refs.integrationOperationId}::uuid
          AND i.workflow_step_id=s.id AND i.business_effect_id=e.id AND i.verification_status='verified'
          AND i.integration_id::text=proof.value->>'integrationId' AND i.provider=proof.value->>'provider'
          AND i.observation=proof.value)`
    : sql`EXISTS (SELECT FROM finnor_os.external_operations o
        WHERE o.tenant_id=e.tenant_id AND o.business_effect_id=e.id AND o.domain_action_id=a.id
          AND a.id=${refs.domainActionId}::uuid AND o.operation_key=${refs.externalOperationKey}
          AND o.verification_status='verified' AND o.id::text=e.verification#>>'{observed,exactExternalOperationId}'
          AND o.integration_id::text=proof.value->>'integrationId' AND o.provider=proof.value->>'provider'
          AND o.observation=proof.value)`;
  const [committed] = await withTenant(tenantId, async db => (await db.execute<{
    observation: ExternalEffectObservation; summary: MemberSummary; verification: Record<string, unknown>;
    runId: string; generation: number; status: string; effectActionId: string; actionWorkId: string | null;
  }>(sql`
    SELECT proof.value AS observation, e.verification, e.verification#>'{observed,operationMembers}' AS summary,
      s.workflow_run_id AS "runId", s.dispatch_generation AS generation, s.status,
      a.id AS "effectActionId", a.work_id AS "actionWorkId"
    FROM finnor_os.business_effects e
    JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id AND a.business_effect_id=e.id
    JOIN finnor_os.workflow_steps s ON s.tenant_id=e.tenant_id AND s.business_effect_id=e.id AND s.domain_action_id=a.id
    CROSS JOIN LATERAL (SELECT e.verification#>'{observed,latestObservation}' AS value) proof
    WHERE e.tenant_id=${tenantId}::uuid AND e.id=${effectId}::uuid AND s.id=${stepId}::uuid
      AND e.status='verified' AND a.status='completed' AND e.verification->>'state'='verified'
      AND proof.value->>'classification'='present' AND proof.value->>'tenantId'=e.tenant_id::text
      AND proof.value->>'businessEffectId'=e.id::text AND ${binding}
      AND (s.status='waiting_observation' OR (s.status='failed' AND s.execution_state='reconciling')
        OR (s.status='completed' AND s.execution_state='verified' AND NOT EXISTS (
          SELECT FROM finnor_os.integration_events ev WHERE ev.tenant_id=e.tenant_id
          AND ev.domain_action_id=a.id AND ev.correlation_id=e.id::text
          AND ev.event_type='effect.present' AND ev.trust_class='trusted_runtime'
          AND ev.occurred_at=(proof.value->>'observedAt')::timestamptz)))
      AND (e.verification#>>'{observed,operationMembers,memberCount}')::int=greatest(1,(
        SELECT count(*) FROM finnor_os.external_operations m WHERE m.tenant_id=e.tenant_id AND m.business_effect_id=e.id))
      AND NOT EXISTS (SELECT FROM finnor_os.reconciliation_cases c
        WHERE c.tenant_id=e.tenant_id AND c.business_effect_id=e.id AND c.status='open')
      AND NOT EXISTS (SELECT FROM finnor_os.external_operations other
        WHERE other.tenant_id=e.tenant_id AND other.business_effect_id=e.id
          AND (other.verification_status IS DISTINCT FROM 'verified' OR (other.execution_state='verified'
            OR (other.execution_state='reconciled' AND other.response->>'reconciliationOutcome'='happened_as_intended')) IS NOT TRUE))
  `)).rows);
  if (!committed) return false;
  const { observation, verification, summary, generation, runId } = committed;
  if (!Number.isFinite(Date.parse(observation.observedAt))) return false;
  if (!summary || !summary.memberCount || summary.memberCount !== summary.verifiedCount) return false;
  const result = { latestObservation: observation, verification, operationMembers: summary };
  const fence: StepObservationFence = { kind: "observation", dispatchGeneration: generation };
  if (committed.status === "failed") {
    if (!await completeReconciledStep(tenantId, stepId, result, fence)) return false;
  } else if (committed.status === "waiting_observation") {
    await completeStep(tenantId, stepId, result, fence);
  }
  await advanceWorkflow(tenantId, runId);
  await publishObservation(observation, refs, committed, summary, new Date(observation.observedAt));
  return true;
}

async function publishObservation(
  observation: ExternalEffectObservation, refs: ExternalObservationReferences,
  loaded: { effectActionId: string | null; actionWorkId: string | null }, summary: MemberSummary, checkedAt: Date,
) {
  if (!loaded.effectActionId) throw Error("Missing action for observation");
  await ingestIntegrationEvent({
    tenantId: observation.tenantId,
    source: String(observation.provider),
    provider: String(observation.provider),
    sourceEventId: refs.providerEventId
      ?? `effect-observation:${observation.businessEffectId}:${refs.externalOperationKey ?? refs.integrationOperationId}:${observation.observedAt}`,
    eventType: `effect.${observation.classification}`,
    occurredAt: checkedAt,
    domainActionId: loaded.effectActionId,
    applicationRef: observation.integrationId,
    correlationId: observation.businessEffectId,
    payload: {
      businessEffectId: observation.businessEffectId,
      logicalOperationKey: refs.externalOperationKey ?? null,
      classification: observation.classification,
      externalObjectType: observation.externalObjectType,
      operationMembers: summary,
    },
    evidenceRefs: observation.externalId ? [{ kind: "provider_object", ref: observation.externalId }] : [],
    trustClass: "trusted_runtime",
  });
  if (loaded.actionWorkId) await reconcileWorkStatus(observation.tenantId, loaded.actionWorkId);
  await resumeObjectiveForAction(observation.tenantId, loaded.effectActionId);
}
