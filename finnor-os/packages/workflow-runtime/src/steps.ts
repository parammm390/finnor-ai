// Step claim/complete/fail/recover — mirrors domain_actions' proven atomic
// UPDATE...WHERE status=<expected> concurrency boundary (runAction()/decide() in
// packages/orchestration/src/index.ts). Step execution is driven through the existing
// Postgres job queue (apps/worker/src/queue.ts, job type "run_workflow_step") — this
// file's lease_expires_at is an additional, finer-grained atomic claim on top of the
// job-level lease, not a second queue system.

import { withTenant, enqueueJob, workflowSteps, workflowStepClaims, workflowRuns, commands, jobs, integrationOperations, reconciliationCases, domainActions, domainPolicies, domainPolicyRevisions, businessEffects, decisionReceipts, reconcileWorkStatus, resolveTenantVertical, transitionWorkTx, type Db } from "@finnor/db";
import { and, eq, lt, sql, desc, inArray, or } from "drizzle-orm";
import { maybeChaosKill } from "./chaos";
import { openReconciliationCase } from "./reconciliation";
import { openReceiptTx, finalizeReceiptTx, findReceiptByStep, findReceiptByStepTx } from "./receipts";
import { ingestReceipt } from "./memory-ingest";
import { isRetiredWaterAction, isRetiredWaterWorkflow, RetiredVerticalError, type ReceiptEvidence } from "@finnor/shared-types";
import { workflowStepJobKey } from "./job-identity";
import { randomUUID } from "node:crypto";
import { SCOPE2_RUNTIME_PROTOCOL_VERSION, GOVERNED_OBLIGATION_PROTOCOL_VERSION,workflowJobType } from "./commands";
import { findRuntimeOperatorControlTx, recordRuntimeOperatorControlTx, runtimeOperatorControlKey, type RuntimeOperatorControlRequest } from "./operator-controls";

// Overridable (FINNOR_STEP_LEASE_SECONDS) so the chaos-test script can prove real
// lease-expiry recovery in seconds rather than waiting out the production default.
export function workflowStepLeaseSeconds(): number {
  const override = process.env.FINNOR_STEP_LEASE_SECONDS;
  const seconds = override ? Number(override) : 300;
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Workflow step lease lifetime must be positive and finite");
  return seconds;
}

export type WorkflowStepRow = typeof workflowSteps.$inferSelect;

const ACTIONABLE_JOB_STATUSES = ["queued", "running"] as const;

async function assertActiveStepTx(db: Db, tenantId: string, step: Pick<WorkflowStepRow, "stepType" | "workflowRunId">): Promise<void> {
  if (isRetiredWaterAction(step.stepType)) throw new RetiredVerticalError("water");
  const [run] = await db.select({ workflowType: workflowRuns.workflowType }).from(workflowRuns).where(and(
    eq(workflowRuns.tenantId, tenantId),
    eq(workflowRuns.id, step.workflowRunId),
  )).limit(1);
  if (!run) throw new Error("Workflow run not found");
  if (isRetiredWaterWorkflow(run.workflowType)) throw new RetiredVerticalError("water");
}

function priorStepsSettledPredicate() {
  return sql`NOT EXISTS (SELECT 1 FROM finnor_os.workflow_steps predecessor
    WHERE predecessor.tenant_id=${workflowSteps.tenantId}
      AND predecessor.workflow_run_id=${workflowSteps.workflowRunId}
      AND predecessor.sequence<${workflowSteps.sequence} AND predecessor.status<>'completed')`;
}

async function enqueueWorkflowStepJobTx(
  db: Db,
  step: Pick<WorkflowStepRow, "id" | "tenantId" | "dispatchGeneration" | "correlationId" | "protocolVersion" | "payload">,
): Promise<void> {
  const payload = step.correlationId
    ? { tenantId: step.tenantId, workflowStepId: step.id, workflowStepGeneration: step.dispatchGeneration, _correlationId: step.correlationId }
    : { tenantId: step.tenantId, workflowStepId: step.id, workflowStepGeneration: step.dispatchGeneration };
  await db.insert(jobs).values({
    tenantId: step.tenantId,
    type: workflowJobType(step.protocolVersion),
    payload,
    idempotencyKey: workflowStepJobKey(step.tenantId, step.id, step.dispatchGeneration),
    lane: "interactive",
    priority: 100,
    protocolVersion: step.protocolVersion,
    retrySafety: "durably_effect_guarded",
    ...(step.protocolVersion===GOVERNED_OBLIGATION_PROTOCOL_VERSION?{runAt:new Date((step.payload as Record<string,any>).notBefore),maxAttempts:64}:{}),
  }).onConflictDoNothing({ target: jobs.idempotencyKey });
}

export async function enqueueStep(tenantId: string, stepId: string, idempotencyKey: string): Promise<void> {
  void idempotencyKey; // retained for source compatibility; delivery identity is step + generation.
  await resolveTenantVertical(tenantId);
  await withTenant(tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${workflowSteps} WHERE ${workflowSteps.tenantId}=${tenantId} AND ${workflowSteps.id}=${stepId}::uuid FOR UPDATE`);
    const [step] = await db.select().from(workflowSteps).where(and(
      eq(workflowSteps.tenantId, tenantId),
      eq(workflowSteps.id, stepId),
      eq(workflowSteps.status, "pending"),
      priorStepsSettledPredicate(),
    )).limit(1);
    if (!step) return;
    await assertActiveStepTx(db, tenantId, step);
    const [run] = await db.select({ status: workflowRuns.status }).from(workflowRuns).where(and(
      eq(workflowRuns.tenantId, tenantId),
      eq(workflowRuns.id, step.workflowRunId),
    )).limit(1);
    if (run?.status !== "running") return;

    const currentKey = workflowStepJobKey(tenantId, step.id, step.dispatchGeneration);
    const [currentJob] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.idempotencyKey, currentKey)).limit(1);
    if (currentJob && ACTIONABLE_JOB_STATUSES.includes(currentJob.status as typeof ACTIONABLE_JOB_STATUSES[number])) return;

    const dispatchGeneration = currentJob ? step.dispatchGeneration + 1 : step.dispatchGeneration;
    const [dispatchable] = dispatchGeneration === step.dispatchGeneration
      ? [step]
      : await db.update(workflowSteps).set({ dispatchGeneration, updatedAt: new Date() }).where(and(
          eq(workflowSteps.tenantId, tenantId),
          eq(workflowSteps.id, step.id),
          eq(workflowSteps.status, "pending"),
          eq(workflowSteps.dispatchGeneration, step.dispatchGeneration),
        )).returning();
    if (dispatchable) await enqueueWorkflowStepJobTx(db, dispatchable);
  });
}

/** Explicit recovery consumes a new generation even if the old job is still queued
 * or running. The step-row lock, generation update, and replacement job insert share
 * one transaction, so a crash cannot expose a reset step without an executable job. */
export interface StepRedriveControl extends RuntimeOperatorControlRequest {}

export async function redriveStepTx(
  db: Db,
  tenantId: string,
  stepId: string,
  control?: StepRedriveControl,
): Promise<WorkflowStepRow | null> {
  await db.execute(sql`SELECT id FROM ${workflowSteps} WHERE ${workflowSteps.tenantId}=${tenantId} AND ${workflowSteps.id}=${stepId}::uuid FOR UPDATE`);
  const [step] = await db.select().from(workflowSteps).where(and(
    eq(workflowSteps.tenantId, tenantId),
    eq(workflowSteps.id, stepId),
  )).limit(1);
  if (!step) {
    if (control) await recordRuntimeOperatorControlTx(db, tenantId, {
      controlType: "step_redrive",
      targetType: "workflow_step",
      targetId: stepId,
      expectedVersion: control.expectedVersion,
      actorId: control.actorId,
      authorityDecisionId: control.authorityDecisionId,
      reason: control.reason,
      evidence: { reasonCode: "not_found" },
      outcome: "rejected",
      controlKey: control.controlKey,
    });
    return null;
  }
  if (control && step.dispatchGeneration === control.expectedVersion + 1) {
    const appliedEvidence = {
      controlType: "step_redrive",
      targetType: "workflow_step",
      targetId: stepId,
      expectedVersion: control.expectedVersion,
      observedFence: step.claimFence,
      actorId: control.actorId,
      authorityDecisionId: control.authorityDecisionId,
      reason: control.reason,
      evidence: { transition: "redrive", fromGeneration: control.expectedVersion, toGeneration: control.expectedVersion + 1 },
      outcome: "applied" as const,
      controlKey: control.controlKey,
    } as const;
    const existing = await findRuntimeOperatorControlTx(
      db,
      tenantId,
      control.controlKey ?? runtimeOperatorControlKey(appliedEvidence),
    );
    if (existing) {
      const duplicate = await recordRuntimeOperatorControlTx(db, tenantId, appliedEvidence);
      if (duplicate.duplicate) return step;
    }
  }
  if (control && step.dispatchGeneration !== control.expectedVersion) {
    await recordRuntimeOperatorControlTx(db, tenantId, {
      controlType: "step_redrive",
      targetType: "workflow_step",
      targetId: stepId,
      expectedVersion: control.expectedVersion,
      observedFence: step.claimFence,
      actorId: control.actorId,
      authorityDecisionId: control.authorityDecisionId,
      reason: control.reason,
      evidence: { reasonCode: "version_conflict", actualDispatchGeneration: step.dispatchGeneration },
      outcome: "conflict",
      controlKey: control.controlKey,
    });
    return null;
  }
  if (!["pending", "leased", "failed"].includes(step.status)) {
    if (control) await recordRuntimeOperatorControlTx(db, tenantId, {
      controlType: "step_redrive",
      targetType: "workflow_step",
      targetId: stepId,
      expectedVersion: control.expectedVersion,
      observedFence: step.claimFence,
      actorId: control.actorId,
      authorityDecisionId: control.authorityDecisionId,
      reason: control.reason,
      evidence: { reasonCode: "illegal_state", status: step.status, executionState: step.executionState },
      outcome: "rejected",
      controlKey: control.controlKey,
    });
    return null;
  }
  if(step.stepType==='execute_governed_obligation'&&step.effectCommitAt){
    if(control)await recordRuntimeOperatorControlTx(db,tenantId,{controlType:'step_redrive',targetType:'workflow_step',targetId:stepId,expectedVersion:control.expectedVersion,observedFence:step.claimFence,actorId:control.actorId,authorityDecisionId:control.authorityDecisionId,reason:control.reason,evidence:{reasonCode:'governed_possible_dispatch_requires_readback'},outcome:'rejected',controlKey:control.controlKey});
    return null;
  }
  await assertActiveStepTx(db, tenantId, step);
  const [causalReady] = await db.select({ id: workflowSteps.id }).from(workflowSteps).where(and(
    eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.id, step.id), priorStepsSettledPredicate(),
  )).limit(1);
  if (!causalReady) {
    if (control) await recordRuntimeOperatorControlTx(db, tenantId, {
      controlType: "step_redrive", targetType: "workflow_step", targetId: stepId,
      expectedVersion: control.expectedVersion, observedFence: step.claimFence,
      actorId: control.actorId, authorityDecisionId: control.authorityDecisionId,
      reason: control.reason, evidence: { reasonCode: "predecessor_unsettled", sequence: step.sequence },
      outcome: "rejected", controlKey: control.controlKey,
    });
    return null;
  }

  if (control) await recordRuntimeOperatorControlTx(db, tenantId, {
    controlType: "step_redrive",
    targetType: "workflow_step",
    targetId: stepId,
    expectedVersion: control.expectedVersion,
    observedFence: step.claimFence,
    actorId: control.actorId,
    authorityDecisionId: control.authorityDecisionId,
    reason: control.reason,
    evidence: { transition: "redrive", fromGeneration: control.expectedVersion, toGeneration: control.expectedVersion + 1 },
    outcome: "applied",
    controlKey: control.controlKey,
  });

  if (step.claimToken) {
    await db.update(workflowStepClaims).set({
      outcome: "superseded",
      finishedAt: new Date(),
    }).where(and(
      eq(workflowStepClaims.tenantId, tenantId),
      eq(workflowStepClaims.workflowStepId, step.id),
      eq(workflowStepClaims.claimToken, step.claimToken),
      eq(workflowStepClaims.claimFence, step.claimFence),
      sql`${workflowStepClaims.finishedAt} IS NULL`,
    ));
  }

  if (control) await recordRuntimeOperatorControlTx(db, tenantId, {
    controlType: "step_redrive",
    targetType: "workflow_step",
    targetId: stepId,
    expectedVersion: control.expectedVersion,
    observedFence: step.claimFence,
    actorId: control.actorId,
    authorityDecisionId: control.authorityDecisionId,
    reason: control.reason,
    evidence: { transition: "redrive", fromGeneration: control.expectedVersion, toGeneration: control.expectedVersion + 1 },
    outcome: "applied",
    controlKey: control.controlKey,
  });

  if (step.claimToken) {
    await db.update(workflowStepClaims).set({
      outcome: "superseded",
      finishedAt: new Date(),
    }).where(and(
      eq(workflowStepClaims.tenantId, tenantId),
      eq(workflowStepClaims.workflowStepId, step.id),
      eq(workflowStepClaims.claimToken, step.claimToken),
      eq(workflowStepClaims.claimFence, step.claimFence),
      sql`${workflowStepClaims.finishedAt} IS NULL`,
    ));
  }

  const dispatchGeneration = step.dispatchGeneration + 1;
  const [redriven] = await db.update(workflowSteps).set({
    status: "pending",
    // A governed redrive is admitted only after the caller has established that
    // repetition is legal. Reset the runtime-mechanical execution state to the
    // pre-claim boundary; retaining failed_before_effect/claimed here would leave a
    // pending row that falsely described an old attempt as current.
    executionState: "authorized",
    dispatchGeneration,
    leaseExpiresAt: null,
    leaseHeartbeatAt: null,
    claimToken: null,
    claimOwner: null,
    executionEligibleAt: null,
    updatedAt: new Date(),
  }).where(and(
    eq(workflowSteps.tenantId, tenantId),
    eq(workflowSteps.id, stepId),
    eq(workflowSteps.dispatchGeneration, step.dispatchGeneration),
    priorStepsSettledPredicate(),
  )).returning();
  if (!redriven) return null;

  const [run] = await db.select({ status: workflowRuns.status }).from(workflowRuns).where(and(
    eq(workflowRuns.tenantId, tenantId),
    eq(workflowRuns.id, redriven.workflowRunId),
  )).limit(1);
  if (run?.status === "running") await enqueueWorkflowStepJobTx(db, redriven);
  return redriven;
}

export async function redriveNextPendingStepTx(
  db: Db,
  tenantId: string,
  workflowRunId: string,
  control?: Omit<StepRedriveControl, "expectedVersion">,
): Promise<WorkflowStepRow | null> {
  const [run] = await db.select({ workflowType: workflowRuns.workflowType }).from(workflowRuns).where(and(
    eq(workflowRuns.tenantId, tenantId),
    eq(workflowRuns.id, workflowRunId),
  )).limit(1);
  if (!run) throw new Error("Workflow run not found");
  if (isRetiredWaterWorkflow(run.workflowType)) throw new RetiredVerticalError("water");
  const steps = await db.select().from(workflowSteps).where(and(
    eq(workflowSteps.tenantId, tenantId),
    eq(workflowSteps.workflowRunId, workflowRunId),
  )).orderBy(workflowSteps.sequence);
  const next = steps.find((step) => step.status === "pending");
  if (!next) return null;
  if (steps.some(step => step.sequence < next.sequence && step.status !== "completed")) return null;
  const context: Record<string, unknown> = {};
  for (const step of steps) {
    if (step.status === "completed" && step.evidence) {
      const evidence = step.evidence as Record<string, unknown>;
      context[step.stepType] = "output" in evidence ? evidence.output : evidence;
    }
  }
  await db.update(workflowSteps).set({
    payload: { ...(next.payload as Record<string, unknown>), context },
    causalReadyAt: next.causalReadyAt ?? new Date(),
    eligibilityEvidence: next.eligibilityEvidence ?? {
      version: 1,
      causalSource: "prior_runtime_steps_completed",
      authorityIsNotCausality: true,
    },
  }).where(and(
    eq(workflowSteps.tenantId, tenantId),
    eq(workflowSteps.id, next.id),
    eq(workflowSteps.status, "pending"),
  ));
  return redriveStepTx(db, tenantId, next.id, control ? {
    ...control,
    expectedVersion: next.dispatchGeneration,
  } : undefined);
}

/** The receipt claim is part of the same transaction as pending -> leased. A failure
 * rolls the claim back, so no provider effect can begin without durable evidence. */
async function openReceiptForClaimTx(db: Db, tenantId: string, step: WorkflowStepRow): Promise<void> {
  if (await findReceiptByStepTx(db, step.id)) return;
  const [run] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.tenantId, tenantId), eq(workflowRuns.id, step.workflowRunId)));
  const [command] = run ? await db.select().from(commands).where(and(eq(commands.tenantId, tenantId), eq(commands.id, run.commandId))) : [undefined];
  let policyApplied: { id: string; version: number } | null = null;
  if (step.domainActionId) {
    const [action] = await db.select().from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, step.domainActionId))).limit(1);
    if (action?.policyId) {
      const [revision] = action.policyVersion
        ? await db.select({ policyId: domainPolicyRevisions.policyId, version: domainPolicyRevisions.version }).from(domainPolicyRevisions).where(and(
            eq(domainPolicyRevisions.tenantId, tenantId),
            eq(domainPolicyRevisions.policyId, action.policyId),
            eq(domainPolicyRevisions.version, action.policyVersion),
          )).limit(1)
        : [];
      if (revision) policyApplied = { id: revision.policyId, version: revision.version };
      else {
        const [policy] = await db.select().from(domainPolicies).where(and(
          eq(domainPolicies.tenantId, tenantId),
          eq(domainPolicies.id, action.policyId),
          eq(domainPolicies.active, true),
        ));
        if (policy) policyApplied = { id: policy.id, version: policy.version };
      }
    }
  }
  const [effect] = step.businessEffectId
    ? await db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, step.businessEffectId))).limit(1)
    : [undefined];
  await openReceiptTx(db, {
    tenantId,
    workflowRunId: step.workflowRunId,
    workflowStepId: step.id,
    objective: `${run?.workflowType ?? "workflow"}: ${step.stepType}`,
    evidence: [{ source: "workflow_step", ref: step.id, timestamp: new Date().toISOString() }],
    policyApplied,
    riskTier: "medium",
    proposedAction: effect ? effect.effect as Record<string, unknown> : { stepType: step.stepType, payload: step.payload },
    approval: step.protocolVersion===GOVERNED_OBLIGATION_PROTOCOL_VERSION?{required:true}:{ required: true, approvedBy: command?.requestedBy ?? undefined, at: command?.createdAt.toISOString() },
    correlationId: step.correlationId ?? undefined,
    domainActionId: step.domainActionId ?? undefined,
    businessEffectId: effect?.id,
    intendedEffectHash: effect?.semanticHash,
    authorizedEffectHash: effect?.semanticHash,
    expectedResult: effect ? ((effect.effect as { expected?: Record<string, unknown> }).expected ?? undefined) : undefined,
    workId: run?.workId ?? undefined,
  });
}

export interface StepClaimContext {
  workerId: string;
  jobDeliveryAttemptId?: string;
  jobProtocolVersion: number;
  eligibilityEvidence: Record<string, unknown>;
}

export interface StepFence {
  kind: "claim";
  claimToken: string;
  claimFence: number;
  dispatchGeneration: number;
}

export interface StepObservationFence {
  kind: "observation";
  dispatchGeneration: number;
}

export interface StepRecoveryFence {
  kind: "recovery";
  claimFence: number;
  dispatchGeneration: number;
}

export type StepSettlementFence = StepFence | StepObservationFence | StepRecoveryFence;

export function stepFence(step: Pick<WorkflowStepRow, "claimToken" | "claimFence" | "dispatchGeneration">): StepFence {
  if (!step.claimToken) throw new Error("Workflow step has no active runtime claim token");
  return { kind: "claim", claimToken: step.claimToken, claimFence: step.claimFence, dispatchGeneration: step.dispatchGeneration };
}

/** Renew only an unexpired exact step claim and its history row. Returning false
 * ends dispatch ownership; recorded late outcomes still use the settlement fence. */
export async function heartbeatStepClaim(tenantId: string, stepId: string, fence: StepFence): Promise<boolean> {
  const heartbeatAt = new Date();
  return withTenant(tenantId, async (db) => {
    const [owned] = await db.update(workflowSteps).set({
      // Renew the duration that the owner actually obtained. A short standing
      // claim must not become a five-minute claim on its first heartbeat.
      leaseExpiresAt: sql`${heartbeatAt.toISOString()}::timestamptz + least(
        ${workflowStepLeaseSeconds()} * interval '1 second',
        ${workflowSteps.leaseExpiresAt} - ${workflowSteps.leaseHeartbeatAt})`,
      leaseHeartbeatAt: heartbeatAt,
      updatedAt: heartbeatAt,
    }).where(and(
      eq(workflowSteps.tenantId, tenantId),
      eq(workflowSteps.id, stepId),
      eq(workflowSteps.status, "leased"),
      eq(workflowSteps.claimToken, fence.claimToken),
      eq(workflowSteps.claimFence, fence.claimFence),
      eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
      sql`${workflowSteps.leaseExpiresAt} > clock_timestamp()`,
    )).returning({ id: workflowSteps.id });
    if (!owned) return false;
    await db.update(workflowStepClaims).set({ heartbeatAt }).where(and(
      eq(workflowStepClaims.tenantId, tenantId),
      eq(workflowStepClaims.workflowStepId, stepId),
      eq(workflowStepClaims.claimToken, fence.claimToken),
      eq(workflowStepClaims.claimFence, fence.claimFence),
      sql`${workflowStepClaims.finishedAt} IS NULL`,
    ));
    return true;
  });
}

/** Atomic execution claim. Causal readiness already exists before this function;
 * execution eligibility evidence is recorded immediately before pending -> leased.
 * Scope-1 semantic attempt identity is neither created nor incremented here. */
export async function claimStep(
  tenantId: string,
  stepId: string,
  requestedGeneration = 0,
  context?: StepClaimContext,
): Promise<WorkflowStepRow | null> {
  await resolveTenantVertical(tenantId);
  maybeChaosKill("pre_commit");
  const claimed = await withTenant(tenantId, async (db) => {
    const [candidate] = await db.select({
      stepType: workflowSteps.stepType,
      // Only approved, short standing obligations need a recovery opportunity
      // before the original deadline. Keep every other step on its configured lease.
      shortStandingClaim: sql<boolean>`CASE WHEN ${workflowSteps.stepType}='execute_authorized_effect'
        THEN EXISTS (SELECT 1 FROM finnor_os.standing_settlement_commitments c
          WHERE c.tenant_id=${workflowSteps.tenantId} AND c.effect_id=${workflowSteps.businessEffectId}
            AND c.action_id=${workflowSteps.domainActionId} AND c.approved_at IS NOT NULL
            AND c.original_deadline_at-c.approved_at <= interval '1 minute'
            AND c.settled_at IS NULL) ELSE false END`,
      workflowRunId: workflowSteps.workflowRunId,
      protocolVersion: workflowSteps.protocolVersion,
      causalReadyAt: workflowSteps.causalReadyAt,
    }).from(workflowSteps).where(and(
      eq(workflowSteps.id, stepId),
      eq(workflowSteps.tenantId, tenantId),
      priorStepsSettledPredicate(),
    )).limit(1);
    if (candidate) await assertActiveStepTx(db, tenantId, candidate);
    if (!candidate) return null;
    let effectiveContext = context;
    // Existing integration tests historically claimed steps without a physical job.
    // Keep that seam test-only; production protocol-2 claims must cite a real worker
    // and are separately certified with competing processes/DB sessions.
    if (!effectiveContext && process.env.NODE_ENV === "test") {
      effectiveContext = {
        workerId: `test-direct-claim:${process.pid}`,
        jobProtocolVersion: candidate.protocolVersion,
        eligibilityEvidence: { version: 1, source: "test_direct_claim" },
      };
    }
    if (candidate.protocolVersion >= SCOPE2_RUNTIME_PROTOCOL_VERSION) {
      if (!effectiveContext) throw new Error("Protocol-2 workflow step requires a physical job-delivery claim");
      if (effectiveContext.jobProtocolVersion !== candidate.protocolVersion) {
        throw new Error("Job/step protocol mismatch before workflow-step claim");
      }
      if (!candidate.causalReadyAt) throw new Error("Workflow step is not causally ready");
    }
    const token = randomUUID();
    const eligibleAt = new Date();
    const leaseSeconds = Math.min(workflowStepLeaseSeconds(),candidate.shortStandingClaim ? 4 : Infinity);
    const [claimed] = await db
      .update(workflowSteps)
      .set({
        status: "leased",
        executionState: "claimed",
        claimedAt: eligibleAt,
        executionEligibleAt: eligibleAt,
        eligibilityEvidence: effectiveContext?.eligibilityEvidence ?? { version: 1, source: "legacy_protocol_1" },
        claimToken: token,
        claimFence: sql`${workflowSteps.claimFence} + 1`,
        claimOwner: effectiveContext?.workerId ?? "legacy-runtime",
        leaseExpiresAt: new Date(eligibleAt.getTime() + leaseSeconds * 1000),
        leaseHeartbeatAt: eligibleAt,
        attempts: sql`${workflowSteps.attempts} + 1`,
        updatedAt: eligibleAt,
      })
      .where(
        and(
          eq(workflowSteps.id, stepId),
          eq(workflowSteps.tenantId, tenantId),
          eq(workflowSteps.status, "pending"),
          eq(workflowSteps.dispatchGeneration, requestedGeneration),
          priorStepsSettledPredicate(),
          ...(candidate.protocolVersion >= SCOPE2_RUNTIME_PROTOCOL_VERSION
            ? [sql`${workflowSteps.causalReadyAt} IS NOT NULL`]
            : []),
          ...(candidate.protocolVersion===GOVERNED_OBLIGATION_PROTOCOL_VERSION?[sql`(${workflowSteps.payload}->>'notBefore')::timestamptz<=clock_timestamp()`]:[]),
          // §2.7: a paused/cancelled/escalated run must genuinely stop making progress,
          // not just display a different status label — this is the actual enforcement
          // point, checked atomically in the same UPDATE as the claim itself.
          sql`${workflowSteps.workflowRunId} IN (SELECT id FROM ${workflowRuns} WHERE tenant_id=${tenantId} AND status='running')`,
        ),
      )
      .returning();
    if (claimed) {
      await db.insert(workflowStepClaims).values({
        tenantId,
        workflowStepId: claimed.id,
        jobDeliveryAttemptId: effectiveContext?.jobDeliveryAttemptId ?? null,
        claimToken: token,
        claimFence: claimed.claimFence,
        dispatchGeneration: claimed.dispatchGeneration,
        protocolVersion: claimed.protocolVersion,
        workerId: effectiveContext?.workerId ?? "legacy-runtime",
        outcome: "claimed",
      });
      await openReceiptForClaimTx(db, tenantId, claimed);
    }
    return claimed ?? null;
  });
  // The claim, history row and DecisionReceipt are committed, but the worker has not
  // received its function result yet. A redelivered job must observe the durable claim
  // and may never manufacture a second semantic attempt.
  maybeChaosKill("post_commit_pre_ack");
  return claimed;
}

/** §5.3: a plugin execution may report the real sources it relied on under
 *  `output.citations`.
 *  Pulled out here so any completed step's real evidence (not just answer actions)
 *  overwrites the open-time placeholder when present. */
function extractCitations(actualResult: Record<string, unknown>): ReceiptEvidence[] | undefined {
  const output = (actualResult.output ?? actualResult) as Record<string, unknown> | undefined;
  const citations = output?.citations;
  return Array.isArray(citations) && citations.length > 0 ? (citations as ReceiptEvidence[]) : undefined;
}

async function finalizeReceiptForStepTx(db: Db, tenantId: string, stepId: string, result: { actualResult: Record<string, unknown> } | { errorKind: import("@finnor/shared-types").ErrorKind; message: string; recoveryPath: string }): Promise<void> {
  const receipt = await findReceiptByStepTx(db, stepId);
  if (!receipt) throw new Error(`Workflow step ${stepId} has no DecisionReceipt`);
  await finalizeReceiptTx(
    db,
    tenantId,
    receipt.id,
    "actualResult" in result
      ? { actualResult: result.actualResult, evidence: extractCitations(result.actualResult) }
      : { failure: { errorKind: result.errorKind, message: result.message, recoveryPath: result.recoveryPath } },
  );
}

/** §5.2: auto-ingest into semantic memory — every completed step becomes real, cited
 *  memory the moment its receipt is finalized. Uses the already-fetched receipt fields
 *  rather than re-querying (findReceiptByStep just ran inside finalizeReceiptForStep's
 *  caller) — see memory-ingest.ts, shared with scripts/backfill-embeddings.ts so the
 *  live path and the historical backfill can never render a chunk differently. */
async function ingestStepReceipt(tenantId: string, stepId: string, evidence: Record<string, unknown>): Promise<void> {
  const receipt = await findReceiptByStep(tenantId, stepId);
  if (!receipt) return; // no receipt to cite — nothing honest to ingest
  await ingestReceipt(tenantId, { ...receipt, actualResult: evidence, finalizedAt: new Date() });
}

function settlementFencePredicate(fence: StepSettlementFence | undefined) {
  const legacyOrTest = process.env.NODE_ENV === "test"
    ? sql`true`
    : eq(workflowSteps.protocolVersion, 1);
  if (!fence) return legacyOrTest;
  // Expiry ends dispatch renewal, not the ability to record an already-running
  // effect's outcome. Recovery and controls replace/clear this exact identity.
  if (fence.kind === "claim") return and(
    eq(workflowSteps.claimToken, fence.claimToken),
    eq(workflowSteps.claimFence, fence.claimFence),
    eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
  );
  if (fence.kind === "observation") return and(
    eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
    eq(workflowSteps.status, "waiting_observation"),
  );
  return and(
    eq(workflowSteps.claimFence, fence.claimFence),
    eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
    lt(workflowSteps.leaseExpiresAt, new Date()),
  );
}

async function finishActiveStepClaimTx(
  db: Db,
  tenantId: string,
  stepId: string,
  fence: StepSettlementFence | undefined,
  outcome: "completed" | "known_failed" | "awaiting_observation" | "reconciliation_required",
): Promise<void> {
  if (fence?.kind !== "claim") return;
  await db.update(workflowStepClaims).set({
    outcome,
    finishedAt: new Date(),
    heartbeatAt: new Date(),
  }).where(and(
    eq(workflowStepClaims.tenantId, tenantId),
    eq(workflowStepClaims.workflowStepId, stepId),
    eq(workflowStepClaims.claimToken, fence.claimToken),
    eq(workflowStepClaims.claimFence, fence.claimFence),
    sql`${workflowStepClaims.finishedAt} IS NULL`,
  ));
}

export async function completeStep(
  tenantId: string,
  stepId: string,
  evidence: Record<string, unknown>,
  fence?: StepSettlementFence,
): Promise<void> {
  const completed = await withTenant(tenantId, async (db) => {
    const [row] = await db
      .update(workflowSteps)
      .set({
        status: "completed",
        executionState: "verified",
        evidence,
        leaseExpiresAt: null,
        leaseHeartbeatAt: null,
        claimToken: null,
        claimOwner: null,
        updatedAt: new Date(),
      })
      .where(and(
        eq(workflowSteps.tenantId, tenantId),
        eq(workflowSteps.id, stepId),
        inArray(workflowSteps.status, ["leased", "waiting_observation"]),
        settlementFencePredicate(fence),
      ))
      .returning({ id: workflowSteps.id });
    if (!row) return null;
    await finishActiveStepClaimTx(db, tenantId, stepId, fence, "completed");
    await finalizeReceiptForStepTx(db, tenantId, stepId, { actualResult: evidence });
    return row;
  });
  if (!completed) return;
  await ingestStepReceipt(tenantId, stepId, evidence).catch((err) =>
    console.error(`[memory] auto-ingest failed for step ${stepId}`, err),
  );
}

/** A step failed as `reconciling` after an unknown outcome completes once independent
 * observation verifies every operation member. Its run reopens only when no other step
 * in it failed, so advanceWorkflow settles the run from the same verified truth. */
export async function completeReconciledStep(
  tenantId: string,
  stepId: string,
  evidence: Record<string, unknown>,
  fence: StepObservationFence,
): Promise<boolean> {
  const completed = await withTenant(tenantId, async (db) => {
    const [row] = await db
      .update(workflowSteps)
      .set({
        status: "completed",
        executionState: "verified",
        terminalReason: null,
        evidence,
        updatedAt: new Date(),
      })
      .where(and(
        eq(workflowSteps.tenantId, tenantId),
        eq(workflowSteps.id, stepId),
        eq(workflowSteps.status, "failed"),
        eq(workflowSteps.executionState, "reconciling"),
        eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
      ))
      .returning({ id: workflowSteps.id, runId: workflowSteps.workflowRunId });
    if (!row) return null;
    await finalizeReceiptForStepTx(db, tenantId, stepId, { actualResult: evidence });
    await db.update(workflowRuns).set({ status: "running", version: sql`${workflowRuns.version} + 1`, updatedAt: new Date() }).where(and(
      eq(workflowRuns.tenantId, tenantId),
      eq(workflowRuns.id, row.runId),
      eq(workflowRuns.status, "failed"),
      sql`NOT EXISTS (SELECT 1 FROM finnor_os.workflow_steps s WHERE s.tenant_id=${tenantId}::uuid AND s.workflow_run_id=${row.runId}::uuid AND s.status='failed')`,
    ));
    return row;
  });
  if (!completed) return false;
  await ingestStepReceipt(tenantId, stepId, evidence).catch((err) =>
    console.error(`[memory] auto-ingest failed for step ${stepId}`, err),
  );
  return true;
}

/** Provider acknowledgement has crossed the local commit boundary but is not final
 * remote/business truth. Park the durable step without finalizing its receipt or
 * advancing the run; an authenticated provider event or bounded read-back settles it. */
export async function awaitStepObservation(
  tenantId: string,
  stepId: string,
  evidence: Record<string, unknown>,
  fence?: StepFence,
  onParkedTx?: (db: Db) => Promise<void>,
): Promise<void> {
  await withTenant(tenantId, async (db) => {
    const [waiting] = await db.update(workflowSteps).set({
      status: "waiting_observation",
      executionState: "awaiting_observation",
      evidence,
      leaseExpiresAt: null,
      leaseHeartbeatAt: null,
      claimToken: null,
      claimOwner: null,
      updatedAt: new Date(),
    }).where(and(
      eq(workflowSteps.tenantId, tenantId),
      eq(workflowSteps.id, stepId),
      eq(workflowSteps.status, "leased"),
      settlementFencePredicate(fence),
    )).returning({ id: workflowSteps.id });
    if (waiting) {
      await finishActiveStepClaimTx(db, tenantId, stepId, fence, "awaiting_observation");
      await onParkedTx?.(db);
    }
  });
}

export async function failStep(
  tenantId: string,
  stepId: string,
  terminalReason: string,
  // failStep is this step's terminal outcome for the current attempt — nothing resets
  // a 'failed' step back to pending except recoverStaleSteps' own stale-lease branch,
  // so "terminal" (not "retryable") is the right default: it accurately reflects THIS
  // attempt's finality, not whether the workflow as a whole might still recover. Callers
  // with a more specific classification (e.g. the §2.5 runtime bridge distinguishing a
  // plugin's "integration_unavailable" from a plain failure) may pass it explicitly.
  errorKind: import("@finnor/shared-types").ErrorKind = "terminal",
  fence?: StepSettlementFence,
  failureExecutionState?: "failed_before_effect" | "failed_after_possible_effect" | "reconciling" | "blocked",
): Promise<void> {
  const failed = await withTenant(tenantId, async (db) => {
    const [row] = await db
      .update(workflowSteps)
      .set({
        status: "failed",
        terminalReason,
        ...(failureExecutionState ? { executionState: failureExecutionState } : {}),
        leaseExpiresAt: null,
        leaseHeartbeatAt: null,
        claimToken: null,
        claimOwner: null,
        updatedAt: new Date(),
      })
      .where(and(
        eq(workflowSteps.tenantId, tenantId),
        eq(workflowSteps.id, stepId),
        or(
          inArray(workflowSteps.status, ["leased", "waiting_observation"]),
          and(eq(workflowSteps.status, "failed"), eq(workflowSteps.executionState, "blocked")),
        ),
        settlementFencePredicate(fence),
      ))
      .returning({ id: workflowSteps.id });
    if (!row) return null;
    await finishActiveStepClaimTx(
      db,
      tenantId,
      stepId,
      fence,
      errorKind === "unknown_outcome" ? "reconciliation_required" : "known_failed",
    );
    await finalizeReceiptForStepTx(db, tenantId, stepId, { errorKind, message: terminalReason, recoveryPath: "review via GET /api/workflows/runs and retry or escalate the run" });
    if (errorKind === "terminal") {
      const [step] = await db
        .select({ domainActionId: workflowSteps.domainActionId, workId: workflowRuns.workId })
        .from(workflowSteps)
        .innerJoin(workflowRuns, eq(workflowRuns.id, workflowSteps.workflowRunId))
        .where(and(eq(workflowSteps.tenantId, tenantId), eq(workflowRuns.tenantId, tenantId), eq(workflowSteps.id, stepId)));
      if (step?.workId) {
        await transitionWorkTx(db, tenantId, step.workId, "recovery", "workflow_step_failed", {
          workflowStepId: stepId,
          domainActionId: step.domainActionId,
          errorKind,
          message: terminalReason,
        }, { recovery: { status: "queued", workflowStepId: stepId, domainActionId: step.domainActionId } });
      }
      if (step?.domainActionId) {
        await db.insert(jobs).values({
          tenantId,
          type: "repair_plan_after_terminal_failure",
          payload: { tenantId, domainActionId: step.domainActionId, workflowStepId: stepId },
          idempotencyKey: `plan-repair:${step.domainActionId}`,
          lane: "batch",
          priority: 0,
        }).onConflictDoNothing({ target: jobs.idempotencyKey });
      }
    }
    return row;
  });
  if (!failed) return;
}

/** Enqueues the next pending step in sequence, or marks the workflow_run (and its
 *  parent command) completed once every step has finished. Before enqueueing, merges
 *  every already-completed step's evidence into the next step's payload under
 *  `context.<stepType>` — a later step can reference an earlier step's output without
 *  the caller having known it in advance at submitCommand() time. */
export async function advanceWorkflow(tenantId: string, workflowRunId: string): Promise<void> {
  await resolveTenantVertical(tenantId);
  const [activeRun] = await withTenant(tenantId, (db) => db.select({ workflowType: workflowRuns.workflowType }).from(workflowRuns).where(and(
    eq(workflowRuns.tenantId, tenantId),
    eq(workflowRuns.id, workflowRunId),
  )).limit(1));
  if (activeRun && isRetiredWaterWorkflow(activeRun.workflowType)) throw new RetiredVerticalError("water");
  const allSteps = await withTenant(tenantId, (db) =>
    db.select().from(workflowSteps).where(and(eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.workflowRunId, workflowRunId))).orderBy(workflowSteps.sequence),
  );
  const next = allSteps.find((s) => s.status === "pending");
  if (next && allSteps.every(s => s.sequence >= next.sequence || s.status === "completed")) {
    const context: Record<string, unknown> = {};
    for (const s of allSteps) {
      if (s.status === "completed" && s.evidence) {
        const evidence = s.evidence as Record<string, unknown>;
        context[s.stepType] = "output" in evidence ? evidence.output : evidence;
      }
    }
    await withTenant(tenantId, (db) =>
      db.update(workflowSteps).set({
        payload: { ...(next.payload as Record<string, unknown>), context },
        causalReadyAt: next.causalReadyAt ?? new Date(),
        eligibilityEvidence: next.eligibilityEvidence ?? {
          version: 1,
          causalSource: "prior_runtime_steps_completed",
          authorityIsNotCausality: true,
        },
      }).where(and(eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.id, next.id))),
    );
    // Causal readiness is durable while the next physical job is not yet inserted.
    // The owning job's lease recovery reruns advancement and enqueueStep converges on
    // one idempotency key after this real process-death boundary.
    maybeChaosKill("mid_multi_step");
    await enqueueStep(tenantId, next.id, next.idempotencyKey);
    return;
  }

  const steps = allSteps;
  const allCompleted = steps.length > 0 && steps.every((s) => s.status === "completed");
  const anyFailed = steps.some((s) => s.status === "failed");
  const finalStatus = allCompleted ? "completed" : anyFailed ? "failed" : "running";
  if (finalStatus === "running") return; // still has leased/compensating steps in flight

  // §2.7: only transition a run that's actually still 'running' — a paused/cancelled/
  // escalated run must never be silently flipped to completed/failed by a step that
  // was already in flight when the control action landed.
  const [run] = await withTenant(tenantId, (db) =>
    db
      .update(workflowRuns)
      .set({ status: finalStatus, version: sql`${workflowRuns.version} + 1`, updatedAt: new Date() })
      .where(and(eq(workflowRuns.tenantId, tenantId), eq(workflowRuns.id, workflowRunId), eq(workflowRuns.status, "running")))
      .returning(),
  );
  if (run) {
    await withTenant(tenantId, (db) =>
      db.update(commands).set({ status: finalStatus, updatedAt: new Date() }).where(and(eq(commands.tenantId, tenantId), eq(commands.id, run.commandId))),
    );
    const effectIds = [...new Set(steps.map((step) => step.businessEffectId).filter((id): id is string => Boolean(id)))];
    // A single_action run is only the durable dispatch envelope. Its worker records
    // the real plugin observation, or deliberately leaves the effect executing while
    // a child workflow/computer run owns observation. Never turn "queued child" into
    // a fabricated verified business outcome here.
    if (effectIds.length > 0 && run.workflowType !== "single_action") {
      const checkedAt = new Date();
      const uncertain = steps.some((step) => ["reconciling", "failed_after_possible_effect", "cancellation_requested"].includes(step.executionState));
      const verification = {
        state: allCompleted ? "verified" : uncertain ? "reconciliation_required" : "unverified",
        basis: allCompleted
          ? "Every durable workflow step completed with a recorded result."
          : uncertain
            ? "A workflow step may have crossed its effect commit point without a conclusive observation."
            : "At least one durable workflow step failed before a successful observed outcome.",
        checkedAt: checkedAt.toISOString(),
        observed: {
          workflowRunId,
          steps: steps.map((step) => ({ id: step.id, type: step.stepType, status: step.status })),
        },
      } as const;
      await withTenant(tenantId, async (db) => {
        const effects = await db
          .select({ id: businessEffects.id, semanticHash: businessEffects.semanticHash })
          .from(businessEffects)
          .where(and(eq(businessEffects.tenantId, tenantId), inArray(businessEffects.id, effectIds)));
        for (const effect of effects) {
          await db
            .update(businessEffects)
            .set({
              status: allCompleted ? "verified" : uncertain ? "reconciliation_required" : "failed",
              observedResult: verification.observed,
              verification,
              observedAt: checkedAt,
            })
            .where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, effect.id)));
          await db
            .update(decisionReceipts)
            .set({ executedEffectHash: effect.semanticHash, verification })
            .where(and(eq(decisionReceipts.tenantId, tenantId), eq(decisionReceipts.businessEffectId, effect.id)));
        }
      });
      const actionIds = [...new Set(steps.map((step) => step.domainActionId).filter((id): id is string => Boolean(id)))];
      if (actionIds.length > 0) {
        await withTenant(tenantId, (db) => db.update(domainActions).set({
          status: allCompleted ? "completed" : uncertain ? "needs_human_review" : "failed",
          executionStartedAt: null,
        }).where(and(eq(domainActions.tenantId, tenantId), inArray(domainActions.id, actionIds), eq(domainActions.status, "executing"))));
      }
    }
    if (run.workId) await reconcileWorkStatus(tenantId, run.workId);
  }
}

/**
 * Reclaims steps whose lease has expired — called at the top of the run_workflow_step
 * job handler, exactly like recoverExpiredRunningJobs() in apps/worker/src/queue.ts.
 * The matching integration_operations row is the source of truth for what to do:
 *  - no claim row yet:  nothing external happened — safe to reset and re-enqueue.
 *  - status 'succeeded': execution returned, but settlement may be missing. Persist
 *    observation work atomically with releasing the expired claim; never redispatch.
 *  - status 'running':  crashed mid-call, delivery unknown — NEVER blindly retry; open
 *    a reconciliation_case instead (the blueprint's own rule).
 *  - status 'failed':   a failed attempt delivered nothing — safe to reset and retry.
 */
export async function recoverStaleSteps(tenantId: string, stepId?: string): Promise<{ recovered: number; reconciled: number }> {
  await resolveTenantVertical(tenantId);
  const stale = await withTenant(tenantId, (db) =>
    db
      .select()
      .from(workflowSteps)
      .where(and(eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.status, "leased"), lt(workflowSteps.leaseExpiresAt, new Date()),
        stepId ? eq(workflowSteps.id, stepId) : undefined)),
  );

  let recovered = 0;
  let reconciled = 0;

  // A sweep's initial snapshot is not a redrive grant. Serialize with the
  // exact old step before inspecting the absence of a physical invocation.
  const recoverUnsent = (step: WorkflowStepRow) => withTenant(tenantId, async db => {
    const [owned] = await db.select({id:workflowSteps.id}).from(workflowSteps).where(and(
      eq(workflowSteps.tenantId,tenantId),eq(workflowSteps.id,step.id),eq(workflowSteps.status,"leased"),
      eq(workflowSteps.claimFence,step.claimFence),eq(workflowSteps.dispatchGeneration,step.dispatchGeneration),
      sql`${workflowSteps.leaseExpiresAt} < clock_timestamp()`,
    )).for("update");
    if (!owned) return null;
    const [possible] = await db.select({id:integrationOperations.id}).from(integrationOperations)
      .where(and(eq(integrationOperations.tenantId,tenantId),eq(integrationOperations.workflowStepId,step.id),
        inArray(integrationOperations.status,["running","unknown","succeeded"]))).limit(1);
    return possible ? null : redriveStepTx(db,tenantId,step.id);
  });

  for (const step of stale) {
    if(step.stepType==='execute_governed_obligation'&&step.effectCommitAt){
      // The protected ExperienceLedger owns external attempts for this class.
      // Absence of a legacy integration_operations row cannot justify rearming it.
      await withTenant(tenantId,async db=>{
        const [parked]=await db.update(workflowSteps).set({status:'waiting_observation',executionState:'reconciling',leaseExpiresAt:null,leaseHeartbeatAt:null,claimToken:null,claimOwner:null,evidence:{...(step.evidence as Record<string,unknown>),responsibilityRetained:true,settlementEstablished:false,recovery:'EXPIRED_GOVERNED_DISPATCH_READ_ONLY'},updatedAt:new Date()}).where(and(eq(workflowSteps.tenantId,tenantId),eq(workflowSteps.id,step.id),eq(workflowSteps.status,'leased'),eq(workflowSteps.claimFence,step.claimFence),eq(workflowSteps.dispatchGeneration,step.dispatchGeneration),lt(workflowSteps.leaseExpiresAt,new Date()))).returning({id:workflowSteps.id});
        if(parked&&step.claimToken)await db.update(workflowStepClaims).set({outcome:'reconciliation_required',finishedAt:new Date()}).where(and(eq(workflowStepClaims.tenantId,tenantId),eq(workflowStepClaims.workflowStepId,step.id),eq(workflowStepClaims.claimToken,step.claimToken),sql`${workflowStepClaims.finishedAt} IS NULL`));
      });reconciled++;continue;
    }
    const [claimRow] = await withTenant(tenantId, (db) =>
      db
        .select()
        .from(integrationOperations)
        .where(and(eq(integrationOperations.tenantId, tenantId), eq(integrationOperations.workflowStepId, step.id)))
        .orderBy(desc(integrationOperations.createdAt))
        .limit(1),
    );

    if (!claimRow) {
      if (await recoverUnsent(step)) recovered++;
      continue;
    }

    if (claimRow.status === "succeeded") {
      await withTenant(tenantId, async db => {
        const [parked] = await db.update(workflowSteps).set({
          status: "waiting_observation", executionState: "awaiting_observation",
          evidence: { operationKey: claimRow.operationKey, resumedFromRecovery: true, qualification: "ATTEMPT_SUCCEEDED_SETTLEMENT_UNESTABLISHED" },
          leaseExpiresAt: null, leaseHeartbeatAt: null, claimToken: null, claimOwner: null, updatedAt: new Date(),
        }).where(and(
          eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.id, step.id), eq(workflowSteps.status, "leased"),
          eq(workflowSteps.claimFence, step.claimFence), eq(workflowSteps.dispatchGeneration, step.dispatchGeneration),
          lt(workflowSteps.leaseExpiresAt, new Date()),
        )).returning({ id: workflowSteps.id });
        if (!parked) return;
        if (step.claimToken) await db.update(workflowStepClaims).set({ outcome: "awaiting_observation", finishedAt: new Date() }).where(and(
          eq(workflowStepClaims.tenantId, tenantId), eq(workflowStepClaims.workflowStepId, step.id),
          eq(workflowStepClaims.claimToken, step.claimToken), eq(workflowStepClaims.claimFence, step.claimFence),
          sql`${workflowStepClaims.finishedAt} IS NULL`,
        ));
        await db.insert(jobs).values({
          tenantId, type: "observe_external_effect", lane: "interactive", priority: 100,
          payload: { tenantId, integrationOperationId: claimRow.id },
          idempotencyKey: `observe-recovered-attempt:${claimRow.id}:${step.dispatchGeneration}`,
        }).onConflictDoNothing({ target: jobs.idempotencyKey });
      });
      recovered++;
      continue;
    }

    if (claimRow.status === "running" || claimRow.status === "unknown") {
      // Idempotent: recoverStaleSteps() can legitimately be called many times while a
      // step sits stuck (every job-queue poll, every retry loop iteration) — a stale
      // leased step with no lease bump must only ever open ONE open reconciliation_case,
      // never one per call.
      const [existingCase] = await withTenant(tenantId, (db) =>
        db
          .select()
          .from(reconciliationCases)
          .where(and(eq(reconciliationCases.tenantId, tenantId), eq(reconciliationCases.relatedStepId, step.id), eq(reconciliationCases.status, "open"))),
      );
      if (!existingCase) {
        await openReconciliationCase(tenantId, {
          caseType: "unknown_delivery",
          relatedStepId: step.id,
          businessEffectId: step.businessEffectId ?? undefined,
          details: { operationKey: claimRow.operationKey, capability: claimRow.capability },
        });
        reconciled++;
      }
      await withTenant(tenantId, async (db) => {
        // A second recovery or a concurrent observer may have settled the
        // attempt during the scan. Never demote its successor or final receipt.
        const [expired] = await db.select({id:workflowSteps.id}).from(workflowSteps).where(and(
          eq(workflowSteps.tenantId,tenantId),eq(workflowSteps.id,step.id),eq(workflowSteps.status,"leased"),
          eq(workflowSteps.claimFence,step.claimFence),eq(workflowSteps.dispatchGeneration,step.dispatchGeneration),
          sql`${workflowSteps.leaseExpiresAt} < clock_timestamp()`,
        )).for("update");
        if (!expired) return;
        if (claimRow.status === "running") {
          await db.update(integrationOperations).set({ status: "unknown", updatedAt: new Date() })
            .where(and(eq(integrationOperations.id, claimRow.id), eq(integrationOperations.status, "running")));
        }
        await db.update(workflowSteps).set({
          status: "waiting_observation",
          executionState: "reconciling",
          leaseExpiresAt: null,
          leaseHeartbeatAt: null,
          claimToken: null,
          claimOwner: null,
          updatedAt: new Date(),
        }).where(and(
          eq(workflowSteps.tenantId, tenantId),
          eq(workflowSteps.id, step.id),
          eq(workflowSteps.status, "leased"),
          eq(workflowSteps.claimFence, step.claimFence),
          eq(workflowSteps.dispatchGeneration, step.dispatchGeneration),
          lt(workflowSteps.leaseExpiresAt, new Date()),
        ));
        if (step.claimToken) {
          await db.update(workflowStepClaims).set({
            outcome: "reconciliation_required",
            finishedAt: new Date(),
          }).where(and(
            eq(workflowStepClaims.tenantId, tenantId),
            eq(workflowStepClaims.workflowStepId, step.id),
            eq(workflowStepClaims.claimToken, step.claimToken),
            eq(workflowStepClaims.claimFence, step.claimFence),
            sql`${workflowStepClaims.finishedAt} IS NULL`,
          ));
        }
        if (step.businessEffectId) {
          await db.update(businessEffects).set({ status: "reconciliation_required" })
            .where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, step.businessEffectId), eq(businessEffects.status, "executing")));
        }
        if (step.domainActionId) {
          await db.update(domainActions).set({ status: "needs_human_review", executionStartedAt: null })
            .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, step.domainActionId), eq(domainActions.status, "executing")));
        }
        // Observation is safe for an unknown native attempt. The closed X1
        // adapter requires its exact immutable creation duty and owner state;
        // other native operations remain unknown and are never re-executed.
        if (claimRow.provider === "finnor_plugin_runtime" && !claimRow.integrationId) {
          await db.insert(jobs).values({ tenantId, type: "observe_external_effect",
            lane: "interactive", priority: 100,
            payload: { tenantId, integrationOperationId: claimRow.id },
            idempotencyKey: `observe-unknown-native-attempt:${claimRow.id}:${step.dispatchGeneration}`,
          }).onConflictDoNothing({ target: jobs.idempotencyKey });
        }
      });
      continue;
    }

    // A known failed attempt did not deliver an effect and is safe to retry.
    if (await recoverUnsent(step)) recovered++;
  }

  return { recovered, reconciled };
}
