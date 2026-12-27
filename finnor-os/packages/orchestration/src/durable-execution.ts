// Persistent-worker execution of one immutable Business Effect. The API-side half of
// this contract lives in runtime-bridge.ts; no consequential plugin call belongs in
// an approval request after authorization commits.

import {
  actionLog,
  businessEffects,
  commands,
  computerRuns,
  communicationDeliveries,
  domainActions,
  domainPolicyRevisions,
  externalOperations,
  integrationOperations,
  jobs,
  lockTenantMaterialCutTx,
  reconcileWorkStatus,
  reconciliationCases,
  resolveTenantVertical,
  transitionWork,
  transactionDb,
  withTenant,
  workObjectiveLoops,
  workObjectiveSteps,
  workPlanRevisions,
  workflowRuns,
  workflowStepClaims,
  workflowSteps,
  works,
  users,
  type Db,
} from "@finnor/db";
import { createHash } from "node:crypto";
import { sha256 } from "../../planning/src/canonical";
import type { ProviderDispatchWindow } from "../../tools/src/idempotent-call";
import { revalidateActionExecution, employeeAuthoritySnapshotTx, evaluateAuthorityTx } from "@finnor/authority";
import {
  ScopedToolRegistry,
  createDefaultRegistry,
  type ToolRegistry,
  type ConsequentialDispatchRequest,
} from "@finnor/tools";
import {
  advanceWorkflow,
  awaitStepObservation,
  completeStep,
  failStep,
  type StepFence,
} from "@finnor/workflow-runtime/steps";
import { openReconciliationCase } from "@finnor/workflow-runtime/reconciliation";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { PoolClient } from "pg";
import { isClosingProviderAction, type BusinessEffectSet, type DomainAction, type DraftAction, type ExecutionResult, type ErrorKind } from "@finnor/shared-types";
import {
  BusinessEffectBoundaryError,
  recordBusinessEffectOutcome,
  verifyBusinessEffectPreconditions,
} from "./compiler";
import { classifyExecutionFailure } from "./runtime-bridge";
import { delegatedEffectViolationTx, delegatedTestDispatch, isDelegatedTestAction } from "./delegated-test-effects";
import { supplierRight } from "../../tools/src/supplier-acceptance";
import { eligibilityTestCapacityForEffect } from "./eligibility-effect";
import { appendEpisode } from "@finnor/memory/episodic";
import { advanceWorkflowForActionRequired } from "./workflow";
import { emitInstructionEvent } from "./instruction-trace";
import { demoteAutonomyForWorkRegression, evaluateEffectAutonomy } from "./autonomy";
import { redactStructured, redactText } from "@finnor/security";
import { resolveCommunicationTargets } from "../../domain-plugins/universal-actions/endpoint-resolver";
import type { PartyRef } from "@finnor/shared-types";
import {withRelationshipDispatch} from '../../authority/src/relationship-policy';
import {validateStandingContactTx} from '../../authority/src/standing-contact';

// A dispatch worker need not initialize every planner and evidence reader
// before it has even claimed the existing authorized step. Load the resume
// path when the effect has a durable observation to report.
async function resumeObjectiveForAction(tenantId: string, actionId: string) {
  return (await import("./objective-loop")).resumeObjectiveForAction(tenantId, actionId);
}

class DurableExecutionBlocked extends Error {
  constructor(readonly reason: string, readonly afterPossibleEffect = false) {
    super(reason);
    this.name = "DurableExecutionBlocked";
  }
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Persist business evidence without leaking contact fields, while retaining opaque
 * canonical/provider identifiers required by later DAG steps and reconciliation.
 * An `...Id` value is an operational key, not the customer data behind that key. */
function redactExecutionOutput<T>(value: T): T {
  const redacted = redactStructured(value);
  const restoreOpaqueIds = (original: unknown, safe: unknown): unknown => {
    if (Array.isArray(original) && Array.isArray(safe)) return original.map((entry, index) => restoreOpaqueIds(entry, safe[index]));
    if (original && safe && typeof original === "object" && typeof safe === "object") {
      return Object.fromEntries(Object.entries(original as Record<string, unknown>).map(([key, entry]) => {
        const safeEntry = (safe as Record<string, unknown>)[key];
        if ((key === "id" || /Id$/.test(key)) && typeof entry === "string") return [key, entry];
        return [key, restoreOpaqueIds(entry, safeEntry)];
      }));
    }
    return safe;
  };
  return restoreOpaqueIds(value, redacted) as T;
}

async function assertMaterialPolicyStillValid(tenantId: string, effect: BusinessEffectSet, transaction?: Db, cutAt?: string): Promise<void> {
  if (!effect.authority.policyId || !effect.authority.policyVersion) return;
  const read = async (db: Db) => {
    const [authorized] = await db.select().from(domainPolicyRevisions).where(and(
      eq(domainPolicyRevisions.tenantId, tenantId),
      eq(domainPolicyRevisions.policyId, effect.authority.policyId!),
      eq(domainPolicyRevisions.version, effect.authority.policyVersion!),
    )).limit(1);
    const [current] = await db.select().from(domainPolicyRevisions).where(and(
      eq(domainPolicyRevisions.tenantId, tenantId),
      eq(domainPolicyRevisions.policyId, effect.authority.policyId!),
      lte(domainPolicyRevisions.effectiveFrom, cutAt ? sql`${cutAt}::timestamptz` : sql`clock_timestamp()`),
    )).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version)).limit(1);
    return { authorized, current };
  };
  const rows = transaction ? await read(transaction) : await withTenant(tenantId, read);
  if (!rows.authorized || !rows.current) throw new DurableExecutionBlocked("The authorized policy revision is no longer available");
  if (rows.authorized.version === rows.current.version) return;
  const material = stable(rows.authorized.policy) !== stable(rows.current.policy)
    || rows.authorized.requiresConfirmation !== rows.current.requiresConfirmation
    || rows.authorized.modelProvider !== rows.current.modelProvider;
  // Confirmation wording and timeout are deliberately not execution eligibility.
  if (material) throw new DurableExecutionBlocked("A material policy revision changed after authorization; renewed approval is required");
}

/** Scope-1 generation fence at the final effect boundary. The Work row is locked
 * before the PlanRevision row, matching plan selection, so cancellation and
 * supersession serialize with the provider commit point instead of racing a
 * stale preflight read. Non-key locks retain that writer fence while permitting
 * child evidence's foreign-key checks on these immutable parent identities.
 * Historical/non-plan actions retain their existing path. */
async function orchestrationGenerationViolationTx(
  db: Db,
  tenantId: string,
  action: typeof domainActions.$inferSelect,
): Promise<string | null> {
  if (action.workId) {
    await db.execute(sql`SELECT id FROM ${works} WHERE ${works.tenantId}=${tenantId} AND ${works.id}=${action.workId} FOR NO KEY UPDATE`);
    const [work] = await db.select({ status: works.status }).from(works).where(and(
      eq(works.tenantId, tenantId),
      eq(works.id, action.workId),
    )).limit(1);
    if (!work) return "The Work disappeared before the effect commit point";
    // Mission v1 can reserve reads and independent checks only. Even a
    // detached DomainAction or stale approval cannot turn those into a write.
    // Readback of an already attempted effect has its own observation path.
    const [mission] = await db.select({ id: workObjectiveLoops.id }).from(workObjectiveLoops).where(and(
      eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.workId, action.workId),
      sql`${workObjectiveLoops.successCondition} ? 'economic'`,
    )).limit(1);
    if (mission) return "No authorized economic mandate effect reservation";
    if (["cancelled", "completed", "failed"].includes(work.status)) return `Work is ${work.status}`;
  }
  if (!action.planRevisionId) return null;
  await db.execute(sql`SELECT id FROM ${workPlanRevisions} WHERE ${workPlanRevisions.tenantId}=${tenantId} AND ${workPlanRevisions.id}=${action.planRevisionId} FOR NO KEY UPDATE`);
  const [plan] = await db.select({
    status: workPlanRevisions.status,
    workId: workPlanRevisions.workId,
  }).from(workPlanRevisions).where(and(
    eq(workPlanRevisions.tenantId, tenantId),
    eq(workPlanRevisions.id, action.planRevisionId),
  )).limit(1);
  if (!plan || plan.workId !== action.workId) return "The action is no longer linked to its exact Work-scoped PlanRevision";
  if (plan.status !== "active") return `PlanRevision is ${plan.status}, not active`;
  if (!action.objectiveStepId) return null;
  const [step] = await db.select({
    objectiveLoopId: workObjectiveSteps.objectiveLoopId,
    workId: workObjectiveSteps.workId,
    planRevisionId: workObjectiveSteps.planRevisionId,
    planNodeId: workObjectiveSteps.planNodeId,
    objectiveRevision: workObjectiveSteps.objectiveRevision,
    executionState: workObjectiveSteps.executionState,
  }).from(workObjectiveSteps).where(and(
    eq(workObjectiveSteps.tenantId, tenantId),
    eq(workObjectiveSteps.id, action.objectiveStepId),
  )).limit(1);
  if (!step || step.workId !== action.workId || step.planRevisionId !== action.planRevisionId || step.planNodeId !== action.planNodeId) {
    return "The action no longer owns its exact ObjectiveStep/PlanNode generation";
  }
  if (["failed", "reconciliation_required", "cancelled", "superseded"].includes(step.executionState ?? "")) {
    return `ObjectiveStep is ${step.executionState}`;
  }
  if (step.objectiveRevision === null) return null;
  const [loop] = await db.select({
    revision: workObjectiveLoops.revision,
    state: workObjectiveLoops.state,
  }).from(workObjectiveLoops).where(and(
    eq(workObjectiveLoops.tenantId, tenantId),
    eq(workObjectiveLoops.id, step.objectiveLoopId),
    eq(workObjectiveLoops.workId, action.workId!),
  )).limit(1);
  if (!loop || loop.revision !== step.objectiveRevision) return "The Objective generation changed before effect commit";
  if (["blocked", "completed", "failed", "cancelled"].includes(loop.state)) return `Objective is ${loop.state}`;
  return null;
}

const EPISTEMIC_REVALIDATED_ACTIONS = new Set([
  "satisfy_closing_condition",
  "verify_closing_item",
  "declare_deal_closed",
]);

async function epistemicExecutionViolationTx(
  db: Db,
  tenantId: string,
  action: typeof domainActions.$inferSelect,
): Promise<string | null> {
  if (!EPISTEMIC_REVALIDATED_ACTIONS.has(action.actionType)) return null;
  const result = await db.execute<{ reasons: string[] }>(sql`
    SELECT finnor_os.epistemic_execution_block_reasons(
      ${tenantId}::uuid,
      ${action.planRevisionId ?? null}::uuid,
      ${action.planNodeId ?? null}::text,
      true
    ) AS reasons
  `);
  const reasons = result.rows[0]?.reasons ?? [];
  return reasons.length ? `Epistemic premises invalidated: ${reasons.join(", ")}` : null;
}

/** Revalidate the immutable authorization boundary immediately before a later child
 * workflow step mutates state. A parent worker may have authorized and dispatched the
 * child minutes earlier, so revocation, material policy drift, and stale canonical
 * preconditions must all be checked again at the child's own effect boundary. */
export async function revalidateAuthorizedEffectEligibility(
  tenantId: string,
  domainActionId: string,
  businessEffectId: string,
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const [effectRow] = await withTenant(tenantId, (db) => db.select().from(businessEffects).where(and(
    eq(businessEffects.tenantId, tenantId),
    eq(businessEffects.id, businessEffectId),
    eq(businessEffects.domainActionId, domainActionId),
  )).limit(1));
  if (!effectRow) return { allowed: false, reason: "The authorized Business Effect is not tenant/action consistent" };
  const effect = effectRow.effect as BusinessEffectSet;
  if (effect.id !== effectRow.id || effect.semanticHash !== effectRow.semanticHash || effect.source.domainActionId !== domainActionId) {
    return { allowed: false, reason: "The persisted Business Effect no longer matches its immutable authorization identity" };
  }
  const authority = await revalidateActionExecution(tenantId, domainActionId);
  if (authority.outcome !== "allowed") return { allowed: false, reason: `Authority invalidated: ${authority.reasonCode}` };
  try {
    const { actionRow, humanApproval, eligibilityViolation, generationViolation, epistemicViolation } = await withTenant(tenantId, async (db) => {
      const [row] = await db.select().from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, domainActionId))).limit(1);
      const [approval] = await db.select({ id: actionLog.id }).from(actionLog).where(and(eq(actionLog.tenantId, tenantId), eq(actionLog.domainActionId, domainActionId), sql`${actionLog.step} IN ('confirmed','standing_contact_authorized')`)).limit(1);
      const eligibilityViolation = row ? await delegatedEffectViolationTx(db, row, effect) : null;
      const violation = !eligibilityViolation && row ? await orchestrationGenerationViolationTx(db, tenantId, row) : null;
      const epistemicViolation = row ? await epistemicExecutionViolationTx(db,tenantId,row) : null;
      return { actionRow: row, humanApproval: approval, eligibilityViolation, generationViolation: violation, epistemicViolation };
    });
    if (!actionRow) throw new DurableExecutionBlocked("The authorized action disappeared before effect execution");
    if (eligibilityViolation) throw new DurableExecutionBlocked(eligibilityViolation);
    if (generationViolation) throw new DurableExecutionBlocked(`Orchestration generation invalidated: ${generationViolation}`);
    if (epistemicViolation) throw new DurableExecutionBlocked(epistemicViolation);
    const autonomy = await evaluateEffectAutonomy({
      action: {
        id: actionRow.id,
        tenantId: actionRow.tenantId,
        actionType: actionRow.actionType,
        payload: actionRow.payload as Record<string, unknown>,
        policyId: actionRow.policyId,
        policyVersion: actionRow.policyVersion,
        status: actionRow.status,
        createdAt: actionRow.createdAt.toISOString(),
        workId: actionRow.workId,
        plannerAttemptId: actionRow.plannerAttemptId,
        initiatedBy: actionRow.initiatedBy,
        authorityDecisionId: actionRow.authorityDecisionId,
        authorityRevision: actionRow.authorityRevision,
        authorityContext: actionRow.authorityContext as Record<string, unknown>,
        objectiveStepId: actionRow.objectiveStepId,
        businessEffectId: actionRow.businessEffectId,
      },
      effect,
      authority,
    });
    if (!humanApproval && autonomy.mode === "autopilot" && autonomy.outcome !== "autopilot_allowed") {
      throw new DurableExecutionBlocked(`Autopilot grant invalidated before effect execution: ${autonomy.reasonCodes.join(", ")}`);
    }
    await assertMaterialPolicyStillValid(tenantId, effect);
    await verifyBusinessEffectPreconditions(tenantId, effect);
    return { allowed: true };
  } catch (error) {
    return { allowed: false, reason: error instanceof Error ? error.message : "Execution eligibility changed after authorization" };
  }
}

/** Persist a pre-claim execution-eligibility refusal without changing upstream
 * PlanGraph causality or fabricating an attempted provider effect. Scope 2 records
 * the runtime fact; Scope 1 remains responsible for any later REPLAN/ESCALATE/CANCEL
 * decision. Returning false means another fenced transition won the race. */
export async function recordAuthorizedEffectIneligibility(params: {
  tenantId: string;
  workflowStepId: string;
  expectedDispatchGeneration: number;
  domainActionId: string;
  businessEffectId: string;
  reason: string;
  evidence: Record<string, unknown>;
}): Promise<boolean> {
  return withTenant(params.tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${workflowSteps}
      WHERE ${workflowSteps.tenantId}=${params.tenantId}
        AND ${workflowSteps.id}=${params.workflowStepId} FOR UPDATE`);
    const [loaded] = await db.select({
      stepStatus: workflowSteps.status,
      executionState: workflowSteps.executionState,
      dispatchGeneration: workflowSteps.dispatchGeneration,
      causalReadyAt: workflowSteps.causalReadyAt,
      executionEligibleAt: workflowSteps.executionEligibleAt,
      domainActionId: workflowSteps.domainActionId,
      businessEffectId: workflowSteps.businessEffectId,
      workflowRunId: workflowSteps.workflowRunId,
      runStatus: workflowRuns.status,
      commandId: workflowRuns.commandId,
      commandStatus: commands.status,
      actionStatus: domainActions.status,
      effectStatus: businessEffects.status,
    }).from(workflowSteps)
      .innerJoin(workflowRuns, and(
        eq(workflowRuns.tenantId, params.tenantId),
        eq(workflowRuns.id, workflowSteps.workflowRunId),
      ))
      .innerJoin(commands, and(
        eq(commands.tenantId, params.tenantId),
        eq(commands.id, workflowRuns.commandId),
      ))
      .innerJoin(domainActions, and(
        eq(domainActions.tenantId, params.tenantId),
        eq(domainActions.id, workflowSteps.domainActionId),
      ))
      .innerJoin(businessEffects, and(
        eq(businessEffects.tenantId, params.tenantId),
        eq(businessEffects.id, workflowSteps.businessEffectId),
      ))
      .where(and(
        eq(workflowSteps.tenantId, params.tenantId),
        eq(workflowSteps.id, params.workflowStepId),
      )).limit(1);
    if (!loaded
        || loaded.domainActionId !== params.domainActionId
        || loaded.businessEffectId !== params.businessEffectId
        || loaded.dispatchGeneration !== params.expectedDispatchGeneration
        || loaded.stepStatus !== "pending"
        || loaded.executionEligibleAt !== null) return false;
    if (!loaded.causalReadyAt) throw new Error("Execution eligibility cannot reject a step that is not causally ready");

    const recordedAt = new Date();
    const [blocked] = await db.update(workflowSteps).set({
      status: "failed",
      executionState: "blocked",
      eligibilityEvidence: {
        ...params.evidence,
        eligible: false,
        authorityIsNotCausality: true,
        effectCommitCrossed: false,
        recordedAt: recordedAt.toISOString(),
      },
      terminalReason: params.reason,
      executionEligibleAt: null,
      claimedAt: null,
      claimToken: null,
      claimOwner: null,
      leaseExpiresAt: null,
      leaseHeartbeatAt: null,
      updatedAt: recordedAt,
    }).where(and(
      eq(workflowSteps.tenantId, params.tenantId),
      eq(workflowSteps.id, params.workflowStepId),
      eq(workflowSteps.status, "pending"),
      eq(workflowSteps.dispatchGeneration, params.expectedDispatchGeneration),
      sql`${workflowSteps.causalReadyAt} IS NOT NULL`,
      sql`${workflowSteps.executionEligibleAt} IS NULL`,
    )).returning({ id: workflowSteps.id });
    if (!blocked) return false;

    await db.update(workflowRuns).set({
      status: "failed",
      version: sql`${workflowRuns.version} + 1`,
      updatedAt: recordedAt,
    }).where(and(
      eq(workflowRuns.tenantId, params.tenantId),
      eq(workflowRuns.id, loaded.workflowRunId),
      eq(workflowRuns.status, "running"),
    ));
    await db.update(commands).set({ status: "failed", updatedAt: recordedAt }).where(and(
      eq(commands.tenantId, params.tenantId),
      eq(commands.id, loaded.commandId),
      eq(commands.status, "running"),
    ));
    await db.update(domainActions).set({
      status: "needs_human_review",
      executionStartedAt: null,
    }).where(and(
      eq(domainActions.tenantId, params.tenantId),
      eq(domainActions.id, params.domainActionId),
      eq(domainActions.status, "executing"),
    ));
    // BusinessEffect remains the immutable authorized intent. Runtime ineligibility
    // is not a Scope-1 CANCEL decision and must not rewrite the effect as cancelled.
    await db.insert(actionLog).values({
      tenantId: params.tenantId,
      domainActionId: params.domainActionId,
      step: "execution_ineligible_before_claim",
      input: {
        workflowStepId: params.workflowStepId,
        dispatchGeneration: params.expectedDispatchGeneration,
        businessEffectId: params.businessEffectId,
      },
      output: {
        reason: params.reason,
        causalReady: true,
        executionEligible: false,
        claimed: false,
        attempted: false,
        effectCommitCrossed: false,
      },
    });
    return true;
  });
}

interface LoadedExecution {
  action: typeof domainActions.$inferSelect;
  effectRow: typeof businessEffects.$inferSelect;
  effect: BusinessEffectSet;
  command: typeof commands.$inferSelect;
  run: typeof workflowRuns.$inferSelect;
  step: typeof workflowSteps.$inferSelect;
  workflowStepClaimId: string | null;
}

async function loadExecution(tenantId: string, stepId: string, observation = false): Promise<LoadedExecution> {
  const [loaded] = await withTenant(tenantId, (db) => db.select({
    action: domainActions,
    effectRow: businessEffects,
    command: commands,
    run: workflowRuns,
    step: workflowSteps,
  }).from(workflowSteps)
    .innerJoin(workflowRuns, and(eq(workflowRuns.tenantId, tenantId), eq(workflowRuns.id, workflowSteps.workflowRunId)))
    .innerJoin(commands, and(eq(commands.tenantId, tenantId), eq(commands.id, workflowRuns.commandId)))
    .innerJoin(domainActions, and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, workflowSteps.domainActionId)))
    .innerJoin(businessEffects, and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, workflowSteps.businessEffectId)))
    .where(and(eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.id, stepId))).limit(1));
  if (!loaded) throw new DurableExecutionBlocked("The claimed step is not linked to a tenant-consistent action/effect command");
  const effect = loaded.effectRow.effect as BusinessEffectSet;
  const payload = loaded.step.payload as Record<string, unknown>;
  if (loaded.step.stepType !== "execute_authorized_effect"
      || loaded.command.authorizedEffectHash !== loaded.effectRow.semanticHash
      || payload.businessEffectHash !== loaded.effectRow.semanticHash
      || effect.semanticHash !== loaded.effectRow.semanticHash
      || effect.id !== loaded.effectRow.id
      || effect.source.domainActionId !== loaded.action.id
      || effect.source.actionType !== loaded.action.actionType) {
    throw new DurableExecutionBlocked("The durable command does not authorize this exact Business Effect");
  }
  const [physicalClaim] = loaded.step.claimToken || observation
    ? await withTenant(tenantId, (db) => db.select({ id: workflowStepClaims.id }).from(workflowStepClaims).where(and(
        eq(workflowStepClaims.tenantId, tenantId),
        eq(workflowStepClaims.workflowStepId, loaded.step.id),
        ...(loaded.step.claimToken ? [eq(workflowStepClaims.claimToken, loaded.step.claimToken)] : []),
        eq(workflowStepClaims.claimFence, loaded.step.claimFence),
        eq(workflowStepClaims.dispatchGeneration, loaded.step.dispatchGeneration),
      )).limit(1))
    : [];
  if (loaded.step.protocolVersion >= 2 && !physicalClaim) {
    throw new DurableExecutionBlocked("The protocol-2 step lacks its durable runtime-claim history row");
  }
  return { ...loaded, effect, workflowStepClaimId: physicalClaim?.id ?? null };
}

type CommitClaim =
  | { kind: "execute" }
  | { kind: "replay"; result: ExecutionResult }
  | { kind: "reconcile"; reason: string };

/** Atomic effect commit point for generic plugin execution. A concurrent cancel must
 * either win before this transaction (and prevent mutation) or observe commit_started
 * and request reconciliation; there is no ambiguous approved-but-untracked window. */
async function beginEffectCommit(loaded: LoadedExecution, fence?: StepFence): Promise<CommitClaim> {
  return withTenant(loaded.action.tenantId, async (db) => {
    const { assertLiveControlBoundaryTx } = await import("./live-control-boundary");
    await assertLiveControlBoundaryTx(db, loaded.action.tenantId, loaded.action.id, loaded.action.initiatedBy);
    await lockTenantMaterialCutTx(db, loaded.action.tenantId);
    const eligibilityViolation = await delegatedEffectViolationTx(db, loaded.action, loaded.effect, loaded.command.requestedBy ?? "");
    if (eligibilityViolation) throw new DurableExecutionBlocked(eligibilityViolation);
    const generationViolation = await orchestrationGenerationViolationTx(db, loaded.action.tenantId, loaded.action);
    if (generationViolation) throw new DurableExecutionBlocked(`Orchestration generation invalidated: ${generationViolation}`);
    const epistemicViolation = await epistemicExecutionViolationTx(db,loaded.action.tenantId,loaded.action);
    if (epistemicViolation) throw new DurableExecutionBlocked(epistemicViolation);
    const [current] = await db.select({
      stepStatus: workflowSteps.status,
      executionState: workflowSteps.executionState,
      runStatus: workflowRuns.status,
      commandStatus: commands.status,
      effectStatus: businessEffects.status,
      actionStatus: domainActions.status,
      claimToken: workflowSteps.claimToken,
      claimFence: workflowSteps.claimFence,
      dispatchGeneration: workflowSteps.dispatchGeneration,
    }).from(workflowSteps)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowSteps.workflowRunId))
      .innerJoin(commands, eq(commands.id, workflowRuns.commandId))
      .innerJoin(domainActions, and(eq(domainActions.tenantId, loaded.action.tenantId), eq(domainActions.id, workflowSteps.domainActionId)))
      .innerJoin(businessEffects, and(eq(businessEffects.tenantId, loaded.action.tenantId), eq(businessEffects.id, workflowSteps.businessEffectId)))
      .where(and(eq(workflowSteps.tenantId, loaded.action.tenantId), eq(workflowSteps.id, loaded.step.id))).limit(1);
    if (!current || current.stepStatus !== "leased" || current.executionState !== "claimed"
        || current.runStatus !== "running" || current.commandStatus !== "running" || current.actionStatus !== "executing") {
      throw new DurableExecutionBlocked("Execution was cancelled, revoked, or no longer owns the durable claim");
    }
    if (loaded.step.protocolVersion >= 2 && (!fence
        || current.claimToken !== fence.claimToken
        || current.claimFence !== fence.claimFence
        || current.dispatchGeneration !== fence.dispatchGeneration)) {
      throw new DurableExecutionBlocked("Worker does not own the current fenced workflow-step claim");
    }

    const operationKey = `business-effect:${loaded.effect.semanticHash}`;
    const [inserted] = await db.insert(integrationOperations).values({
      tenantId: loaded.action.tenantId,
      workflowStepId: loaded.step.id,
      operationKey,
      capability: `action:${loaded.action.actionType}`,
      provider: "finnor_plugin_runtime",
      businessEffectId: loaded.effect.id,
      requestHash: loaded.effect.semanticHash,
      status: "running",
    }).onConflictDoNothing({ target: [integrationOperations.workflowStepId, integrationOperations.operationKey] }).returning();

    if (!inserted) {
      const [existing] = await db.select().from(integrationOperations).where(and(
        eq(integrationOperations.workflowStepId, loaded.step.id),
        eq(integrationOperations.operationKey, operationKey),
      )).limit(1);
      if (!existing || existing.requestHash !== loaded.effect.semanticHash || existing.businessEffectId !== loaded.effect.id) {
        throw new DurableExecutionBlocked("Semantic operation identity conflicts with the authorized effect", true);
      }
      if (existing.status === "succeeded") {
        return { kind: "replay", result: (existing.response ?? { status: "success", output: {} }) as unknown as ExecutionResult };
      }
      if (existing.status === "running" || existing.status === "unknown") {
        await db.update(workflowSteps).set({ executionState: "reconciling", updatedAt: new Date() })
          .where(and(
            eq(workflowSteps.tenantId, loaded.action.tenantId),
            eq(workflowSteps.id, loaded.step.id),
            ...(fence ? [eq(workflowSteps.claimToken, fence.claimToken), eq(workflowSteps.claimFence, fence.claimFence)] : []),
          ));
        await db.update(businessEffects).set({ status: "reconciliation_required" })
          .where(and(eq(businessEffects.tenantId, loaded.action.tenantId), eq(businessEffects.id, loaded.effect.id)));
        await db.update(domainActions).set({ status: "needs_human_review", executionStartedAt: null })
          .where(and(eq(domainActions.tenantId, loaded.action.tenantId), eq(domainActions.id, loaded.action.id)));
        return { kind: "reconcile", reason: "A prior worker crossed the effect commit point without recording a result" };
      }
      const [reclaimed] = await db.update(integrationOperations).set({ status: "running", response: null, updatedAt: new Date() })
        .where(and(
          eq(integrationOperations.tenantId, loaded.action.tenantId),
          eq(integrationOperations.id, existing.id),
          eq(integrationOperations.status, "failed"),
        )).returning({ id: integrationOperations.id });
      if (!reclaimed) {
        // A concurrent retry won the only legal failed -> running transition.
        // This worker must not cross the provider boundary from a stale read.
        await db.update(workflowSteps).set({ executionState: "reconciling", updatedAt: new Date() })
          .where(and(
            eq(workflowSteps.tenantId, loaded.action.tenantId),
            eq(workflowSteps.id, loaded.step.id),
            ...(fence ? [eq(workflowSteps.claimToken, fence.claimToken), eq(workflowSteps.claimFence, fence.claimFence)] : []),
          ));
        await db.update(businessEffects).set({ status: "reconciliation_required" })
          .where(and(eq(businessEffects.tenantId, loaded.action.tenantId), eq(businessEffects.id, loaded.effect.id)));
        await db.update(domainActions).set({ status: "needs_human_review", executionStartedAt: null })
          .where(and(eq(domainActions.tenantId, loaded.action.tenantId), eq(domainActions.id, loaded.action.id)));
        return { kind: "reconcile", reason: "Another worker won the failed operation retry; external outcome is unknown" };
      }
    }

    const [effectClaim] = await db.update(businessEffects).set({ status: "executing", executionStartedAt: new Date() })
      .where(and(
        eq(businessEffects.tenantId, loaded.action.tenantId),
        eq(businessEffects.id, loaded.effect.id),
        sql`${businessEffects.status} IN ('authorized','failed')`,
      )).returning({ id: businessEffects.id });
    if (!effectClaim && current.effectStatus !== "executing") {
      throw new DurableExecutionBlocked(`Business Effect is ${current.effectStatus}, not executable`, current.effectStatus === "reconciliation_required");
    }
    const [stepClaim] = await db.update(workflowSteps).set({ executionState: "commit_started", effectCommitAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(workflowSteps.tenantId, loaded.action.tenantId),
        eq(workflowSteps.id, loaded.step.id),
        eq(workflowSteps.status, "leased"),
        eq(workflowSteps.executionState, "claimed"),
        ...(fence ? [
          eq(workflowSteps.claimToken, fence.claimToken),
          eq(workflowSteps.claimFence, fence.claimFence),
          eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
        ] : []),
      )).returning({ id: workflowSteps.id });
    if (!stepClaim) throw new DurableExecutionBlocked("Worker lost the step claim before the effect commit point");
    if (fence) {
      const attemptedAt = new Date();
      const [attempted] = await db.update(workflowStepClaims).set({
        outcome: "attempted",
        attemptedAt,
        heartbeatAt: attemptedAt,
      }).where(and(
        eq(workflowStepClaims.tenantId, loaded.action.tenantId),
        eq(workflowStepClaims.workflowStepId, loaded.step.id),
        eq(workflowStepClaims.claimToken, fence.claimToken),
        eq(workflowStepClaims.claimFence, fence.claimFence),
        eq(workflowStepClaims.outcome, "claimed"),
        sql`${workflowStepClaims.finishedAt} IS NULL`,
      )).returning({ id: workflowStepClaims.id });
      if (!attempted) throw new DurableExecutionBlocked("Runtime claim could not enter ATTEMPTED under the current fence");
    }
    await db.insert(actionLog).values({
      tenantId: loaded.action.tenantId,
      domainActionId: loaded.action.id,
      step: "effect_commit_started",
      input: { workflowStepId: loaded.step.id, workerClaimed: true },
      output: { businessEffectId: loaded.effect.id, semanticHash: loaded.effect.semanticHash },
    });
    return { kind: "execute" };
  });
}

async function recordSemanticOperation(
  loaded: LoadedExecution,
  status: "succeeded" | "failed" | "unknown",
  result: ExecutionResult,
): Promise<void> {
  await withTenant(loaded.action.tenantId, (db) => db.update(integrationOperations).set({
    status,
    response: { status: result.status, output: result.output, expected: result.expected ?? null, error: result.error ?? null, errorKind: result.errorKind ?? null },
    providerAcknowledgedAt: status === "succeeded" && loaded.effect.operation.external ? new Date() : null,
    verificationStatus: status === "succeeded" && loaded.effect.operation.external ? "awaiting_observation"
      : status === "unknown" ? "unknown" : "not_required",
    updatedAt: new Date(),
  }).where(and(
    eq(integrationOperations.workflowStepId, loaded.step.id),
    eq(integrationOperations.operationKey, `business-effect:${loaded.effect.semanticHash}`),
  )));
}

async function blockBeforeEffect(loaded: LoadedExecution, reason: string, fence?: StepFence): Promise<void> {
  await withTenant(loaded.action.tenantId, async (db) => {
    await db.update(workflowSteps).set({ executionState: "blocked", terminalReason: reason, updatedAt: new Date() })
      .where(and(
        eq(workflowSteps.tenantId, loaded.action.tenantId),
        eq(workflowSteps.id, loaded.step.id),
        eq(workflowSteps.status, "leased"),
        eq(workflowSteps.executionState, "claimed"),
        ...(fence ? [
          eq(workflowSteps.claimToken, fence.claimToken),
          eq(workflowSteps.claimFence, fence.claimFence),
          eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
        ] : []),
      ));
    await db.update(businessEffects).set({ status: "cancelled" })
      .where(and(eq(businessEffects.tenantId, loaded.action.tenantId), eq(businessEffects.id, loaded.effect.id), eq(businessEffects.status, "authorized")));
    await db.update(domainActions).set({ status: "needs_human_review", executionStartedAt: null })
      .where(and(eq(domainActions.tenantId, loaded.action.tenantId), eq(domainActions.id, loaded.action.id), eq(domainActions.status, "executing")));
    await db.insert(actionLog).values({ tenantId: loaded.action.tenantId, domainActionId: loaded.action.id, step: "execution_blocked", input: { workflowStepId: loaded.step.id }, output: { reason, beforeEffect: true } });
  });
  await failStep(loaded.action.tenantId, loaded.step.id, reason, "conflict", fence);
}

async function boundDeferredChildRuntime(loaded:LoadedExecution,result:ExecutionResult):Promise<{kind:'computer'|'workflow';id:string}|null>{
 if(result.status!=='success')return null;
  if(loaded.action.initiatedBy&&loaded.effect.operation.name==='computer_task'&&result.output.pendingComputerRun===true&&typeof result.output.computerRunId==='string'){
  const id=result.output.computerRunId;
  const [child]=await withTenant(loaded.action.tenantId,db=>db.select({id:computerRuns.id}).from(computerRuns).where(and(eq(computerRuns.tenantId,loaded.action.tenantId),eq(computerRuns.id,id),eq(computerRuns.domainActionId,loaded.action.id),eq(computerRuns.businessEffectId,loaded.effect.id),eq(computerRuns.actorId,loaded.action.initiatedBy!))).limit(1));
  return child?{kind:'computer',id:child.id}:null;
 }
 if(loaded.effect.operation.class==='durable_workflow'&&loaded.effect.expected.observation==='workflow_completion'&&typeof result.output.workflowRunId==='string'&&result.output.workflowRunId!==loaded.run.id){
  const [child]=await withTenant(loaded.action.tenantId,db=>db.select({id:workflowRuns.id}).from(workflowRuns).innerJoin(commands,and(eq(commands.tenantId,loaded.action.tenantId),eq(commands.id,workflowRuns.commandId))).where(and(eq(workflowRuns.tenantId,loaded.action.tenantId),eq(workflowRuns.id,result.output.workflowRunId as string),eq(commands.businessEffectId,loaded.effect.id),eq(commands.authorizedEffectHash,loaded.effect.semanticHash))).limit(1));
  return child?{kind:'workflow',id:child.id}:null;
 }
 return null;
}

/** Bind the exact provider envelope. The disposable source-bound adapters
 * independently admit egress within the durable invocation-marker transaction. */
async function verifyConsequentialToolDispatch(loaded: LoadedExecution, fence: StepFence | undefined, request: ConsequentialDispatchRequest): Promise<void> {
  const tenantId = loaded.action.tenantId;
  if (request.runtime.tenantId !== tenantId || request.runtime.domainActionId !== loaded.action.id
      || request.runtime.businessEffectId !== loaded.effect.id || request.runtime.businessEffectHash !== loaded.effect.semanticHash
      || request.runtime.actorId !== loaded.action.initiatedBy) throw new DurableExecutionBlocked("Dispatch identity does not match the exact authorized effect");
  const delegated = delegatedTestDispatch(loaded.effect.operation.name);
  if (delegated) {
    if (!request.runtime.commitConsequentialDispatch || request.toolName !== delegated.tool || request.provider !== delegated.provider
        || request.runtime.providerIntegrationId !== loaded.effect.bindings[0]?.tenantIntegrationId
        || request.runtime.semanticMemberKey !== loaded.effect.id
        || stable(request.input) !== stable(delegated.input(loaded.effect))) {
      throw new DurableExecutionBlocked(`Concrete dispatch differs from the approved ${delegated.label}`);
    }
    return;
  }
  const current = await loadExecution(tenantId, loaded.step.id);
  if (current.step.status !== "leased" || current.step.executionState !== "commit_started"
      || current.run.status !== "running" || current.command.status !== "running" || current.action.status !== "executing"
      || !current.step.leaseExpiresAt || current.step.leaseExpiresAt.getTime() <= Date.now()
      || current.effect.semanticHash !== loaded.effect.semanticHash
      || (current.step.protocolVersion >= 2 && (!fence || current.step.claimToken !== fence.claimToken
        || current.step.claimFence !== fence.claimFence || current.step.dispatchGeneration !== fence.dispatchGeneration))) {
    throw new DurableExecutionBlocked("Dispatch lost its current lease, authority or generation fence");
  }
  const eligibility = await revalidateAuthorizedEffectEligibility(tenantId, loaded.action.id, loaded.effect.id);
  if (!eligibility.allowed) throw new DurableExecutionBlocked(eligibility.reason);
  if (isClosingProviderAction(loaded.effect.operation.name)) {
    const [actor] = await withTenant(tenantId, db => db.select({ role: users.role, status: users.status }).from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.id, loaded.action.initiatedBy!))).limit(1));
    if (!actor || actor.status !== "active" || actor.role !== "owner") {
      throw new DurableExecutionBlocked("Closing requires a current active actor admitted by the canonical PE owner context");
    }
    const { verifyClosingToolDispatch } = await import("../../private-equity/src/closing/action");
    await verifyClosingToolDispatch({ auth: {
      tenantId, userId: loaded.action.initiatedBy!, employeeId: loaded.action.initiatedBy!, role: actor.role,
    } }, loaded.effect, request);
    return;
  }
  if (!["send_message", "notify_group", "place_call"].includes(loaded.effect.operation.name)) {
    throw new DurableExecutionBlocked("This effect has no independently bound tool dispatch adapter");
  }
  const channel = request.toolName === "send_email" ? "email" : request.toolName === "send_sms_to_number" ? "sms" : request.toolName === "vapi_place_call" ? "voice" : null;
  if (!channel) throw new DurableExecutionBlocked("Unsupported consequential tool for this effect");
  const values = loaded.effect.delta.values;
  const approvedChannel = loaded.effect.operation.name === "place_call" ? "voice" : values.channel;
  if (channel !== approvedChannel) throw new DurableExecutionBlocked("Provider channel changes the approved effect and requires renewed authority");
  const recipient = (loaded.effect.operation.name === "notify_group" ? values.teamRef : values.recipient) as PartyRef;
  if (!recipient?.partyId || !recipient.partyType) throw new DurableExecutionBlocked("Approved recipient binding is unavailable");
  const targets = await resolveCommunicationTargets(tenantId, recipient, channel, loaded.action.initiatedBy ?? undefined);
  const member = /^delivery:([a-f0-9-]{36})$/i.exec(request.runtime.semanticMemberKey ?? "");
  const delivery = member ? await withTenant(tenantId, db => db.select().from(communicationDeliveries).where(and(
    eq(communicationDeliveries.tenantId, tenantId), eq(communicationDeliveries.domainActionId, loaded.action.id), eq(communicationDeliveries.id, member[1]!),
  )).limit(1).then(rows => rows[0])) : null;
  const target = targets.find(t => t.recipient.partyType === delivery?.recipientType && t.recipient.partyId === delivery?.recipientId);
  if (!delivery || delivery.channel !== channel || delivery.route !== "api" || !target) {
    throw new DurableExecutionBlocked("Dispatch is not bound to one current canonical delivery member");
  }
  const body = String(loaded.effect.operation.name === "place_call" ? values.script ?? values.objective : values.body);
  const expected: Record<string, unknown> = channel === "email" ? { tenantId, to: target.endpoint, subject: String(values.subject), body }
    : channel === "sms" ? { tenantId, phoneNumber: target.endpoint, message: body }
    : { tenantId, phoneNumber: target.endpoint, instructions: body, purpose: loaded.action.actionType };
  if (stable(request.input) !== stable(expected)) throw new DurableExecutionBlocked("Concrete provider request differs from the independently resolved approved target and content");
  const fixed = loaded.effect.bindings.find(b => b.selection === "fixed");
  if (fixed?.communicationIdentityId && request.runtime.communicationIdentityId !== fixed.communicationIdentityId
      || fixed?.authProfileRef && request.runtime.authProfileRef !== fixed.authProfileRef) {
    throw new DurableExecutionBlocked("Concrete provider identity differs from the approved account binding");
  }
}

/** One local egress admission. Competing source, owner and authority writes are
 * ordered against the marker, while provider I/O runs outside these locks. */
async function commitDelegatedDispatch(
  loaded: LoadedExecution,
  fence: StepFence | undefined,
  testCapacity: ReturnType<typeof eligibilityTestCapacityForEffect>,
  client: PoolClient,
  window?: ProviderDispatchWindow,
): Promise<void> {
  const { tenantId, workId, initiatedBy: actorId } = loaded.action;
  const { effect, command, step } = loaded;
  if (!workId || !actorId || command.requestedBy !== actorId) {
    throw new DurableExecutionBlocked("Delegated effect lost its original approving Work owner");
  }
  const delegated = delegatedTestDispatch(effect.operation.name);
  const { source, operation, targets, bindings, delta, expected } = effect;
  const scope = { operation, targets, bindings, delta };
  const integrationId = bindings[0]?.tenantIntegrationId;
  const documentId = delta.values.documentId;
  // These are the two native, typed-confirmation-only compilers. Never infer
  // an equivalent authority request for a different compiler or target.
  if (!window || !delegated || !integrationId || typeof documentId !== "string"
      || source.workId !== workId || operation.name !== loaded.action.actionType
      || effect.preconditions.length || bindings.length !== 1 || bindings[0]?.provider !== delegated.provider
      || targets.length !== 1 || targets[0]?.id !== documentId || targets[0]?.type !== "document"
      || sha256(scope) !== "sha256:" + effect.scopeHash
      || sha256({ source, ...scope, expected }) !== "sha256:" + effect.semanticHash) {
    throw new DurableExecutionBlocked("Unbound delegated request, source, or destination");
  }
  const { invocationId } = window;
  const requestHash = createHash("sha256").update(JSON.stringify(delegated.input(effect))).digest("hex");
  const operationKey = delegated.tool + ":semantic:" + createHash("sha256").update(effect.id).digest("hex").slice(0, 32);
  const db = transactionDb(client);
  // Approval and reviewed allocation use this same order.
  if (testCapacity) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`s5-portfolio:${tenantId}`]);
  await lockTenantMaterialCutTx(db, tenantId);
  // Serialize the profile read below with account replacement. The normal
  // compiler preflight also runs before entering the invocation transaction.
  const [account] = (await client.query<{ expires: string | null; initialized: boolean; required: boolean }>(`
    SELECT CASE WHEN (freshness_policy->>'maxAgeSeconds')::numeric > 0
      THEN (last_successful_sync_at + (freshness_policy->>'maxAgeSeconds')::numeric * interval '1 second')::text END AS expires,
      (sync_initialized_at IS NOT NULL AND last_successful_sync_at IS NOT NULL) AS initialized,
      coalesce(source_policy->>'requireFreshBeforeEffect'='true' OR freshness_policy->>'requireFreshBeforeEffect'='true'
        OR freshness_policy->>'criticality'='consequential' OR freshness_policy->>'staleBehavior'='refresh_then_block',false) AS required
    FROM finnor_os.tenant_integrations
    WHERE tenant_id=$1 AND id=$2 AND binding=$3 AND mode='emulator' AND health<>'down'
      AND sync_status<>'blocked' AND reconciliation_status<>'blocked' FOR SHARE
  `, [tenantId, integrationId, delegated.provider])).rows;
  if (!account || (account.required && !account.initialized)) throw new DurableExecutionBlocked("Delegated provider is unavailable");
  const sourceValidBefore = account.required ? account.expires : null;
  const violation = await delegatedEffectViolationTx(db, loaded.action, effect, actorId);
  if (violation) throw new DurableExecutionBlocked(violation);
  const generation = await orchestrationGenerationViolationTx(db, tenantId, loaded.action);
  if (generation) throw new DurableExecutionBlocked(`Orchestration generation invalidated: ${generation}`);
  const epistemic = await epistemicExecutionViolationTx(db, tenantId, loaded.action);
  if (epistemic) throw new DurableExecutionBlocked(epistemic);

  const auth = { tenantId, userId: actorId, employeeId: actorId, role: "owner" as const };
  const { validUntil: validBefore } = await employeeAuthoritySnapshotTx(auth, client);
  const decision = await evaluateAuthorityTx(auth, {
    operation: "execution", capability: "action:" + operation.name, risk: "high",
    resources: [{ type: "document", id: documentId }, { type: "work", id: workId }],
    workId, domainActionId: loaded.action.id, businessEffectId: effect.id, businessEffectHash: effect.semanticHash,
  }, client);
  if (decision.outcome === "denied") throw new DurableExecutionBlocked(`Authority invalidated: ${decision.reasonCode}`);
  if (decision.outcome !== "allowed" || (loaded.action.authorityContext as Record<string, unknown>)?.outcome === "approval_required") {
    const approved = await client.query(`SELECT id FROM finnor_os.authority_approval_requests
      WHERE tenant_id=$1 AND domain_action_id=$2 AND business_effect_id=$3 AND business_effect_hash=$4
        AND status='approved' FOR SHARE`, [tenantId, loaded.action.id, effect.id, effect.semanticHash]);
    if (approved.rowCount !== 1) throw new DurableExecutionBlocked("The required exact approval is unavailable");
  }
  let policyCut: string | null = null;
  if (effect.authority.policyId) {
    // The policy route acquires the exclusive form of this lock for revisions.
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,906))", [`${tenantId}:${loaded.action.actionType}`]);
    policyCut = (await client.query<{cut:string}>("SELECT clock_timestamp()::text AS cut")).rows[0]!.cut;
    await assertMaterialPolicyStillValid(tenantId, effect, db, policyCut);
  }
  if (testCapacity) {
    const { bindEligibilityTestCapacity } = await import("../../private-equity/src/allocation-store");
    await bindEligibilityTestCapacity({ auth },
      { ...testCapacity, workId }, client);
  }

  const [current] = (await client.query<{ valid_before: string; attempt_id: string; operation_id: string }>(`
    SELECT pa.id AS attempt_id, o.id AS operation_id, to_char(least(
      (e.effect #>> '{delta,values,supplierRight,acceptBefore}')::timestamptz, s.lease_expires_at, l.deadline_at, c.original_deadline_at, $10::timestamptz,
      $11::timestamptz, $16::timestamptz, (SELECT min(p.effective_from) FROM finnor_os.domain_policy_revisions p
        WHERE p.tenant_id=cmd.tenant_id AND p.policy_id=cmd.policy_id AND p.effective_from>$15::timestamptz))
      AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS valid_before
    FROM finnor_os.workflow_steps s
    JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id
    JOIN finnor_os.commands cmd ON cmd.tenant_id=r.tenant_id AND cmd.id=r.command_id
    JOIN finnor_os.domain_actions a ON a.tenant_id=s.tenant_id AND a.id=s.domain_action_id
    JOIN finnor_os.business_effects e ON e.tenant_id=a.tenant_id AND e.id=a.business_effect_id AND e.id=s.business_effect_id
    JOIN finnor_os.works w ON w.tenant_id=a.tenant_id AND w.id=a.work_id AND w.id=r.work_id
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id AND l.id=$12
    LEFT JOIN finnor_os.standing_settlement_commitments c ON c.tenant_id=e.tenant_id AND c.effect_id=e.id
    JOIN finnor_os.external_operations o ON o.tenant_id=e.tenant_id AND o.business_effect_id=e.id AND o.domain_action_id=a.id
    JOIN finnor_os.provider_operation_attempts pa ON pa.tenant_id=o.tenant_id AND pa.external_operation_id=o.id
    JOIN finnor_os.provider_invocations i ON i.tenant_id=pa.tenant_id AND i.provider_operation_attempt_id=pa.id
    WHERE s.tenant_id=$1 AND s.id=$2 AND cmd.id=$3 AND e.id=$4 AND w.id=$5
      AND i.id=$17 AND o.integration_id=$18 AND o.request_hash=$19 AND o.provider=$20
      AND pa.workflow_step_claim_id IS NOT DISTINCT FROM $21::uuid AND e.effect=$22::jsonb
      AND o.operation_key=$23 AND o.target_key=o.operation_key AND a.id=$24 AND e.domain_action_id=a.id
      AND NOT EXISTS (
        SELECT FROM finnor_os.external_operations prev JOIN finnor_os.provider_operation_attempts attempt
          ON attempt.tenant_id=prev.tenant_id AND attempt.external_operation_id=prev.id
        JOIN finnor_os.provider_invocations sent ON sent.tenant_id=attempt.tenant_id AND sent.provider_operation_attempt_id=attempt.id
        WHERE prev.tenant_id=e.tenant_id AND prev.business_effect_id=e.id AND sent.request_may_have_left_at IS NOT NULL
      )
      AND a.initiated_by=$6 AND cmd.requested_by=$6::text AND coalesce(w.current_owner_id,w.created_by)=$6
      AND s.claim_token IS NOT DISTINCT FROM $7::uuid
      AND (s.protocol_version<2 OR (s.claim_fence=$8 AND s.dispatch_generation=$9))
      AND s.status='leased' AND s.execution_state='commit_started' AND s.lease_expires_at IS NOT NULL
      AND s.cancellation_requested_at IS NULL AND r.status='running'
      AND cmd.status='running' AND cmd.cancellation_requested_at IS NULL AND cmd.authorized_at IS NOT NULL
      AND a.status='executing' AND e.status='executing' AND cmd.business_effect_id=e.id
      AND e.semantic_hash=$13 AND cmd.authorized_effect_hash=e.semantic_hash AND e.effect->>'semanticHash'=e.semantic_hash
      AND e.effect->'source'->>'domainActionId'=a.id::text
      AND w.status NOT IN ('cancelled','completed') AND l.state NOT IN ('cancelled','completed','failed')
      AND (NOT $14::boolean OR (c.work_id=w.id AND c.action_id=a.id AND c.command_id=cmd.id
        AND c.approved_at=cmd.authorized_at AND c.original_owner_id=a.initiated_by AND c.settled_at IS NULL
        AND c.decision_digest=e.effect #>> '{delta,values,decisionDigest}'
        AND c.source_version_id::text=e.effect #>> '{delta,values,versionId}'
        AND c.plan_revision_id::text=e.effect #>> '{delta,values,planRevisionId}'
        AND c.currency=e.effect #>> '{delta,values,currency}' AND c.exposure_minor::text=e.effect #>> '{delta,values,grossMinor}'))
      AND EXISTS (
        SELECT FROM finnor_os.action_log approval WHERE approval.tenant_id=a.tenant_id AND approval.domain_action_id=a.id
          AND approval.step='confirmed' AND approval.input->>'by'=cmd.requested_by
          AND approval.input->>'typedConfirmation'='true' AND approval.output->>'businessEffectId'=e.id::text
          AND approval.output->>'authorizedEffectHash'=e.semantic_hash
      )
    FOR SHARE OF s,r,cmd,a,e,w,l
  `, [tenantId, step.id, command.id, effect.id, workId, actorId, fence?.claimToken ?? null,
    fence?.claimFence ?? null, fence?.dispatchGeneration ?? null, effect.delta.values.latestSafeDate, validBefore,
    effect.delta.values.objectiveLoopId, effect.semanticHash, Boolean(effect.delta.values.rebateScope), policyCut, sourceValidBefore,
    invocationId, integrationId, requestHash, delegated.provider, loaded.workflowStepClaimId, JSON.stringify(effect),
    operationKey, loaded.action.id])).rows;
  if (!current) throw new DurableExecutionBlocked("The original Work, approval or dispatch claim no longer permits egress");
  await db.insert(actionLog).values({
    tenantId, domainActionId: loaded.action.id, step: "provider_dispatch_authorized",
    input: { invocationId, commandId: command.id, workId, businessEffectId: effect.id, authorizedEffectHash: effect.semanticHash,
      operationId: current.operation_id, attemptId: current.attempt_id, integrationId, requestHash,
      // Persist the narrowest authority, policy, source, lease and Work cut in
      // the same transaction as the marker. Later lease changes cannot widen it.
      ...(delta.values.supplierRight !== undefined ? { acceptBefore: current.valid_before } : {}),
      reservationRef: testCapacity?.reservationRef ?? null, workflowStepClaimId: loaded.workflowStepClaimId },
    output: { authorityDecisionId: decision.id, authorityRevision: decision.authorityRevision, actorId },
  });
  if (delta.values.supplierRight !== undefined) {
    const right = supplierRight.parse(delta.values.supplierRight);
    window.requireBefore(right.acceptBefore);
    if (right.portfolio) {
      window.requireBefore(new Date(right.portfolio.answerBy).toISOString());
      window.requireBefore(right.portfolio.originalDeadlineAt);
    }
  }
  window.requireBefore(current.valid_before);
}

async function relationshipBoundDispatch(loaded:LoadedExecution,fence:StepFence|undefined,request:ConsequentialDispatchRequest,dispatch:()=>Promise<Record<string,unknown>>){
  await verifyConsequentialToolDispatch(loaded,fence,request);
  if(!["send_message","notify_group","place_call"].includes(loaded.effect.operation.name))return dispatch();
  const match=/^delivery:([a-f0-9-]{36})$/i.exec(request.runtime.semanticMemberKey??'');
  if(!match)throw new DurableExecutionBlocked('Current canonical contact member is required');
  const delivery=await withTenant(loaded.action.tenantId,async db=>{
    const row=await db.execute<{recipient_type:string;recipient_id:string;company_id:string}>(sql`
      SELECT d.recipient_type,d.recipient_id,CASE WHEN d.recipient_type='external_organization'
        THEN d.recipient_id ELSE c.external_organization_id END company_id
      FROM finnor_os.communication_deliveries d LEFT JOIN finnor_os.external_contacts c
        ON c.tenant_id=d.tenant_id AND c.id=d.recipient_id
      WHERE d.tenant_id=${loaded.action.tenantId}::uuid AND d.id=${match[1]}::uuid AND d.domain_action_id=${loaded.action.id}::uuid`);
    return row.rows[0];
  });
  if(!delivery)throw new DurableExecutionBlocked('Current canonical contact delivery is unavailable');
  if(!['external_contact','external_organization'].includes(delivery.recipient_type))return dispatch();
  if(!loaded.action.initiatedBy)throw new DurableExecutionBlocked('Current canonical contact actor is required');
  if(!delivery.company_id)throw new DurableExecutionBlocked('Contact company identity is unresolved');
  const channel=request.toolName==='send_email'?'email':request.toolName==='send_sms_to_number'?'sms':'voice';
  return withRelationshipDispatch({tenantId:loaded.action.tenantId,actorId:loaded.action.initiatedBy,actionId:loaded.action.id,
    memberKey:request.runtime.semanticMemberKey,companyId:delivery.company_id,personId:delivery.recipient_id,channel,
    endpoint:String(request.input.to??request.input.phoneNumber??''),dispatch,
    validate:async c=>{
      const standing=(await c.query("SELECT 1 FROM finnor_os.s6_contact_intents WHERE tenant_id=$1 AND action_id=$2 AND programme_owner='V1'",[loaded.action.tenantId,loaded.action.id])).rows[0];
      if(standing)await validateStandingContactTx(c,loaded.action.tenantId,loaded.action.id,loaded.effect);
      // Do not open a second relationship-locking connection from inside this
      // transaction. The exact envelope was just verified; check its current
      // durable lease/fence again on the connection spanning provider IO.
      const current=(await c.query(`SELECT s.claim_token,s.claim_fence,s.dispatch_generation,s.lease_expires_at
        FROM finnor_os.workflow_steps s JOIN finnor_os.domain_actions a ON a.tenant_id=s.tenant_id AND a.id=s.domain_action_id
        WHERE s.tenant_id=$1 AND s.id=$2 AND s.status='leased' AND s.execution_state='commit_started'
          AND a.status='executing'`,[loaded.action.tenantId,loaded.step.id])).rows[0];
      if(!current||new Date(current.lease_expires_at).getTime()<=Date.now()||fence&&
        (current.claim_token!==fence.claimToken||Number(current.claim_fence)!==fence.claimFence||Number(current.dispatch_generation)!==fence.dispatchGeneration)){
        throw new DurableExecutionBlocked('Contact lost its current durable dispatch fence');
      }
    }});
}

export interface DurableExecutionDependencies {
  /** Deterministic test/failure-injection seam. Production workers omit this and use
   * the governed default registry; authorization scope is still applied below. */
  tools?: ToolRegistry;
}

const knownUnsentEligibilityMember = sql`
  o.provider='eligibility_distribution_test' AND o.execution_state='known_failed' AND o.history_complete
  AND NOT EXISTS (SELECT 1 FROM ${externalOperations} other
    WHERE other.tenant_id=o.tenant_id AND other.business_effect_id=o.business_effect_id AND other.id<>o.id)
  AND NOT EXISTS (SELECT 1 FROM finnor_os.provider_operation_attempts a
    JOIN finnor_os.provider_invocations v ON v.tenant_id=a.tenant_id AND v.provider_operation_attempt_id=a.id
    WHERE a.tenant_id=o.tenant_id AND a.external_operation_id=o.id AND v.request_may_have_left_at IS NOT NULL)
`;

async function failUnsentEligibilityAction(db: Db, loaded: LoadedExecution, reason: string) {
  const [failed] = await db.update(domainActions).set({ status: "failed", executionStartedAt: null })
    .where(and(eq(domainActions.tenantId, loaded.action.tenantId), eq(domainActions.id, loaded.action.id),
      eq(domainActions.businessEffectId, loaded.effect.id), sql`${domainActions.status} IN ('executing','needs_human_review')`))
    .returning({ id: domainActions.id });
  if (failed) await db.insert(actionLog).values({
    tenantId: loaded.action.tenantId, domainActionId: failed.id, step: "execution_failed_before_dispatch",
    input: { workflowStepId: loaded.step.id }, output: { reason },
  });
}

export async function settleRecoveredEligibilityRefusal(tenantId: string, operationId: string, memberId: string): Promise<boolean> {
  const [recovered] = await withTenant(tenantId, async db => (await db.execute<{
    step_id: string; effect_id: string; request_hash: string; operation_key: string; action_id: string;
  }>(sql`
    SELECT i.workflow_step_id AS step_id, i.business_effect_id AS effect_id, i.request_hash, i.operation_key,
      o.domain_action_id AS action_id
    FROM ${integrationOperations} i JOIN ${externalOperations} o
      ON o.tenant_id=i.tenant_id AND o.business_effect_id=i.business_effect_id
    WHERE i.tenant_id=${tenantId}::uuid AND i.id=${operationId}::uuid AND i.provider='finnor_plugin_runtime'
      AND i.integration_id IS NULL AND i.status IN ('unknown','failed')
      AND o.id=${memberId}::uuid AND ${knownUnsentEligibilityMember}
  `)).rows);
  if (!recovered?.step_id) return false;
  const loaded = await loadExecution(tenantId, recovered.step_id, true);
  if (recovered.effect_id !== loaded.effect.id || recovered.request_hash !== loaded.effect.semanticHash
      || recovered.operation_key !== `business-effect:${loaded.effect.semanticHash}`
      || recovered.action_id !== loaded.action.id || loaded.action.actionType !== "exercise_eligibility_distribution") {
    throw new DurableExecutionBlocked("Recovered refusal is not bound to this exact eligibility effect");
  }
  if (loaded.step.status === "waiting_observation") {
    const reason = "Recovered eligibility invocation failed before provider egress";
    const evidence = { operationId, memberId, basis: "NO_PROVIDER_EGRESS_MARKER" };
    const result: ExecutionResult = { status: "failure", errorKind: "terminal", error: reason, output: evidence };
    await recordSemanticOperation(loaded, "failed", result);
    await recordBusinessEffectOutcome(tenantId, loaded.effect, result);
    await withTenant(tenantId, async db => {
      await db.update(reconciliationCases).set({
        status: "resolved", resolvedAt: new Date(), resolvedBy: "system:eligibility-pre-dispatch-recovery",
        resolutionOutcome: "definitely_did_not_happen", resolutionEvidence: evidence,
        version: sql`${reconciliationCases.version}+1`,
      }).where(and(eq(reconciliationCases.tenantId, tenantId), eq(reconciliationCases.businessEffectId, loaded.effect.id),
        eq(reconciliationCases.relatedStepId, loaded.step.id), eq(reconciliationCases.caseType, "unknown_delivery"),
        eq(reconciliationCases.status, "open")));
      await failUnsentEligibilityAction(db, loaded, reason);
    });
    await failStep(tenantId, loaded.step.id, reason, "terminal",
      { kind: "observation", dispatchGeneration: loaded.step.dispatchGeneration }, "failed_before_effect");
  } else if (loaded.step.status !== "failed" || loaded.step.executionState !== "failed_before_effect") {
    return true;
  }
  await advanceWorkflow(tenantId, loaded.run.id);
  if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
  await resumeObjectiveForAction(tenantId, loaded.action.id);
  return true;
}

/** Observe a recovered native attempt without re-entering a plugin or tool. Current
 * execution authority can expire while responsibility survives: this path only
 * reads the exact effect and records its settlement, never permits new egress. */
export async function observeRecoveredAuthorizedAttempt(tenantId: string, operationId: string): Promise<void> {
  const [operation] = await withTenant(tenantId, db => db.select().from(integrationOperations).where(and(
    eq(integrationOperations.tenantId, tenantId), eq(integrationOperations.id, operationId),
    eq(integrationOperations.provider, "finnor_plugin_runtime"),
    sql`${integrationOperations.status} IN ('succeeded','unknown')`,
  )).limit(1));
  if (!operation?.workflowStepId || !operation.businessEffectId || operation.integrationId) return;
  const loaded = await loadExecution(tenantId, operation.workflowStepId, true);
  if (loaded.step.status !== "waiting_observation") return;
  if (operation.businessEffectId !== loaded.effect.id || operation.requestHash !== loaded.effect.semanticHash
      || operation.operationKey !== `business-effect:${loaded.effect.semanticHash}`) {
    throw new DurableExecutionBlocked("Recovered attempt is not bound to this exact authorized effect");
  }
  const response = operation.response as Record<string, unknown> | null;
  const canonicalRecovery = operation.status === "unknown"
    ? await (await import("../../private-equity/src/program-synthesis/institution-recovery"))
      .observeUnknownInstitutionCreation(tenantId, loaded.action, loaded.effect.delta.values) : null;
  if (operation.status === "unknown" && !canonicalRecovery) return;
  if (!canonicalRecovery && (response?.status !== "success" || !response.output || typeof response.output !== "object" || Array.isArray(response.output))) {
    throw new DurableExecutionBlocked("Recovered successful attempt lacks a bounded execution result");
  }
  // Success describes the independently observed creation postcondition. The
  // missing executor acknowledgement is retained as unknown with null response.
  const result: ExecutionResult = { status: "success", output: canonicalRecovery
    ? { canonicalRecovery, executorAcknowledgement: "UNKNOWN_RETAINED" }
    : response!.output as Record<string, unknown> };
  const delegatedRuntime = await boundDeferredChildRuntime(loaded, result);
  if (delegatedRuntime) {
    // The child can commit before the original worker records its waiting edge.
    // Recover that exact native edge without replaying the executor or its child.
    const evidence = loaded.step.evidence as Record<string, unknown>;
    const existing = evidence.delegatedRuntime as {kind?:unknown;id?:unknown} | undefined;
    if (existing && (existing.kind !== delegatedRuntime.kind || existing.id !== delegatedRuntime.id
        || evidence.businessEffectId !== loaded.effect.id || evidence.authorizedEffectHash !== loaded.effect.semanticHash)) {
      throw new DurableExecutionBlocked("Recovered attempt conflicts with the persisted child binding");
    }
    if (!existing) await withTenant(tenantId, db => db.update(workflowSteps).set({
      evidence: sql`${workflowSteps.evidence} || ${JSON.stringify({
        delegatedRuntime, businessEffectId: loaded.effect.id, authorizedEffectHash: loaded.effect.semanticHash,
        recoveredAttemptId: operationId, qualification: 'CHILD_QUEUED_PARENT_UNSETTLED',
      })}::jsonb`,
      updatedAt: new Date(),
    }).where(and(
      eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.id, loaded.step.id),
      eq(workflowSteps.domainActionId, loaded.action.id), eq(workflowSteps.businessEffectId, loaded.effect.id),
      eq(workflowSteps.status, 'waiting_observation'), eq(workflowSteps.claimFence, loaded.step.claimFence),
      eq(workflowSteps.dispatchGeneration, loaded.step.dispatchGeneration),
      sql`(${workflowSteps.evidence}->'delegatedRuntime' IS NULL OR ${workflowSteps.evidence}->'delegatedRuntime'='null'::jsonb)`,
    )));
    return;
  }
  const verification = await recordBusinessEffectOutcome(tenantId, loaded.effect, result);
  const fence = { kind: "observation" as const, dispatchGeneration: loaded.step.dispatchGeneration };
  await withTenant(tenantId, async db => {
    await db.update(domainActions).set({ status: verification.state === "verified" ? "completed" : "needs_human_review", executionStartedAt: null }).where(and(
      eq(domainActions.tenantId, tenantId), eq(domainActions.id, loaded.action.id),
      sql`${domainActions.status} IN ('executing','needs_human_review')`,
    ));
    await db.update(integrationOperations).set({ verificationStatus: verification.state === "verified" ? "verified" : verification.state === "divergent" ? "divergent" : "unknown", observation: verification, updatedAt: new Date() }).where(and(
      eq(integrationOperations.tenantId, tenantId), eq(integrationOperations.id, operationId),
    ));
    if (canonicalRecovery && verification.state === "verified") {
      await db.update(reconciliationCases).set({ status: "resolved", resolvedAt: new Date(),
        resolvedBy: "system:x1-canonical-creation-observer",
        resolutionOutcome: "happened_as_intended", resolutionProvider: "finnor_canonical_owner",
        resolutionEvidence: { operationId, canonicalRecovery, verification },
        version: sql`${reconciliationCases.version}+1`,
      }).where(and(eq(reconciliationCases.tenantId, tenantId),
        eq(reconciliationCases.relatedStepId, loaded.step.id),
        eq(reconciliationCases.businessEffectId, loaded.effect.id), eq(reconciliationCases.status, "open")));
    }
  });
  if (verification.state === "verified") {
    await completeStep(tenantId, loaded.step.id, { recoveredAttemptId: operationId, businessEffectId: loaded.effect.id, authorizedEffectHash: loaded.effect.semanticHash, verification }, fence);
  } else {
    await openReconciliationCase(tenantId, { caseType: "unknown_delivery", relatedStepId: loaded.step.id, businessEffectId: loaded.effect.id,
      details: { recoveredAttemptId: operationId, verification, reason: "Successful attempt lacked independently verified settlement" } });
    await failStep(tenantId, loaded.step.id, "Recovered attempt did not establish the authorized state; reconcile before retry", "unknown_outcome", fence, "failed_after_possible_effect");
  }
  await advanceWorkflow(tenantId, loaded.run.id);
  if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
  await resumeObjectiveForAction(tenantId, loaded.action.id);
}

/** Called only after workflow-runtime.claimStep has won the local lease. */
export async function executeAuthorizedEffectStep(
  tenantId: string,
  stepId: string,
  dependencies: DurableExecutionDependencies = {},
  fence?: StepFence,
): Promise<void> {
  let loaded: LoadedExecution;
  try {
    loaded = await loadExecution(tenantId, stepId);
  } catch (error) {
    await failStep(tenantId, stepId, error instanceof Error ? error.message : "Invalid durable execution linkage", "conflict", fence);
    return;
  }

  try {
    await withTenant(tenantId,async db=>{await (await import('../../db/governed-egress')).assertNativeEffectAdapterAdmission(db,tenantId,
      {businessEffectId:loaded.effect.id,domainActionId:loaded.action.id},'DELEGATED_CHILD',
      loaded.effect.operation.name==='financing_draw'&&loaded.action.actionType==='financing_draw'?'DISPOSABLE_CLOSING_BROKER':undefined);},loaded.action.initiatedBy??undefined);
    const authority = await revalidateActionExecution(tenantId, loaded.action.id);
    if (authority.outcome !== "allowed") throw new DurableExecutionBlocked(`Authority invalidated before execution: ${authority.reasonCode}`);
    if (loaded.command.authorityRevision && authority.authorityRevision !== loaded.command.authorityRevision) {
      // A revision change is not automatically material; evaluateAuthority above is
      // the precise test. Persist the new decision in the receipt chain but proceed
      // only when it still says allowed.
      await appendEpisode(tenantId, loaded.action.id, "authority_revision_revalidated", { authorizedRevision: loaded.command.authorityRevision }, { currentRevision: authority.authorityRevision, decisionId: authority.id, outcome: authority.outcome });
    }
    if (isDelegatedTestAction(loaded.effect.operation.name)) {
      if ((await resolveTenantVertical(tenantId)).verticalKey !== "private_equity") {
        throw new DurableExecutionBlocked("Delegated source-bound effects require the Private Equity runtime");
      }
      await verifyBusinessEffectPreconditions(tenantId, loaded.effect);
    } else {
      const eligibility = await revalidateAuthorizedEffectEligibility(tenantId, loaded.action.id, loaded.effect.id);
      if (!eligibility.allowed) throw new DurableExecutionBlocked(eligibility.reason);
      await assertMaterialPolicyStillValid(tenantId, loaded.effect);
      await verifyBusinessEffectPreconditions(tenantId, loaded.effect);
    }
  } catch (error) {
    const reason = error instanceof BusinessEffectBoundaryError || error instanceof DurableExecutionBlocked
      ? error.message
      : `Execution eligibility check failed: ${error instanceof Error ? error.message : String(error)}`;
    await blockBeforeEffect(loaded, reason, fence);
    await advanceWorkflow(tenantId, loaded.run.id);
    if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
    await resumeObjectiveForAction(tenantId, loaded.action.id).catch(() => false);
    return;
  }

  let commit: CommitClaim;
  try {
    commit = await beginEffectCommit(loaded, fence);
  } catch (error) {
    const blocked = error instanceof DurableExecutionBlocked ? error : new DurableExecutionBlocked(error instanceof Error ? error.message : String(error));
    if (blocked.afterPossibleEffect) {
      await withTenant(tenantId, async (db) => {
        await db.update(businessEffects).set({ status: "reconciliation_required" }).where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, loaded.effect.id)));
        await db.update(domainActions).set({ status: "needs_human_review", executionStartedAt: null }).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, loaded.action.id)));
      });
      await awaitStepObservation(tenantId, stepId, { reason: blocked.reason, reconciliationRequired: true }, fence);
      await openReconciliationCase(tenantId, { caseType: "unknown_delivery", relatedStepId: stepId, businessEffectId: loaded.effect.id, details: { reason: blocked.reason } });
    } else {
      // If cancellation already won, its transaction has recorded the exact terminal
      // state; do not overwrite that causal fact with a generic failure.
      const [current] = await withTenant(tenantId, (db) => db.select({ state: workflowSteps.executionState }).from(workflowSteps).where(and(eq(workflowSteps.tenantId, tenantId), eq(workflowSteps.id, stepId))).limit(1));
      if (current?.state !== "cancelled_before_effect") {
        await blockBeforeEffect(loaded, blocked.reason, fence);
        await advanceWorkflow(tenantId, loaded.run.id);
      }
    }
    if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
    await resumeObjectiveForAction(tenantId, loaded.action.id).catch(() => false);
    return;
  }
  if (commit.kind === "reconcile") {
    await openReconciliationCase(tenantId, { caseType: "unknown_delivery", relatedStepId: stepId, businessEffectId: loaded.effect.id, details: { reason: commit.reason, semanticHash: loaded.effect.semanticHash } });
    await failStep(tenantId, stepId, commit.reason, "unknown_outcome", fence);
    await advanceWorkflow(tenantId, loaded.run.id);
    if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
    await resumeObjectiveForAction(tenantId, loaded.action.id).catch(() => false);
    return;
  }

  let result: ExecutionResult;
  if (commit.kind === "replay") {
    result = commit.result;
  } else {
    const { createDefaultPluginRegistry } = await import("./plugin-registry");
    const plugin = createDefaultPluginRegistry().resolve(loaded.action.actionType);
    const delegated = delegatedTestDispatch(loaded.action.actionType);
    const isEligibility = Boolean(delegated);
    if (!plugin && !isEligibility) {
      result = { status: "failure", output: {}, error: `No plugin handles ${loaded.action.actionType}`, errorKind: "terminal" };
    } else {
      const binding = loaded.effect.bindings[0];
      const testCapacity = eligibilityTestCapacityForEffect(loaded.effect);
      const values = structuredClone(loaded.effect.delta.values);
      const draft: DraftAction = {
        actionType: loaded.action.actionType,
        summary: loaded.effect.approval.summary,
        // Tenant identity is trusted execution-envelope context, not mutable planner
        // semantics. Existing plugins expect draft() to have stamped it; always
        // overwrite any payload value so a planner can never select another tenant.
        payload: { ...values, tenantId },
        requiresConfirmation: loaded.effect.approval.required,
        correlationId: loaded.command.correlationId ?? undefined,
        approvedBy: loaded.command.requestedBy ?? undefined,
        authorityDecisionId: loaded.command.authorityDecisionId ?? undefined,
        authorityRevision: loaded.command.authorityRevision ?? undefined,
        domainActionId: loaded.action.id,
        businessEffect: loaded.effect,
      };
      const tools = new ScopedToolRegistry(dependencies.tools ?? createDefaultRegistry(), {
        tenantId,
        domainActionId: loaded.action.id,
        actorId: loaded.action.initiatedBy ?? "system:durable-worker",
        purpose: typeof values.purpose === "string" ? values.purpose : loaded.action.actionType,
        ...(binding?.communicationIdentityId ? { communicationIdentityId: binding.communicationIdentityId } : {}),
        ...(binding?.authProfileRef ? { authProfileRef: binding.authProfileRef } : {}),
        ...(isEligibility && binding?.tenantIntegrationId ? { providerIntegrationId: binding.tenantIntegrationId } : {}),
        ...(isClosingProviderAction(loaded.action.actionType) && typeof (values.closingProvider as Record<string, unknown> | undefined)?.integrationId === "string"
          ? { providerIntegrationId: (values.closingProvider as { integrationId: string }).integrationId } : {}),
        businessEffectId: loaded.effect.id,
        businessEffectHash: loaded.effect.semanticHash,
        ...(loaded.workflowStepClaimId ? { workflowStepClaimId: loaded.workflowStepClaimId } : {}),
        beforeConsequentialDispatch: request => verifyConsequentialToolDispatch(loaded, fence, request),
        ...(delegated ? {
          commitConsequentialDispatch: (client: PoolClient, window?: ProviderDispatchWindow) =>
            commitDelegatedDispatch(loaded, fence, testCapacity, client, window),
        } : {}),
        // The financing preflight binds S5 before the invocation marker. Its
        // separate broker owns the final egress fence; a second preflight would
        // try to credit the just-bound UNKNOWN_OUTCOME hold.
        ...(delegated || loaded.effect.operation.name === "financing_draw" ? {} : {
          withConsequentialDispatch: (request, dispatch) => relationshipBoundDispatch(loaded, fence, request, dispatch),
        }),
      });
      try {
        if (isEligibility) {
          const transport = await tools.callIdempotent(delegated!.tool, delegated!.input(loaded.effect), loaded.effect.id);
          result = transport.ok
            ? { status: "success", output: { acknowledged: true }, expected: { independentAwardReadbackRequired: true } }
            : { status: "failure", output: transport.output, error: transport.error, errorKind: transport.errorKind };
        } else {
          result = await plugin!.execute(draft, tools);
        }
      } catch (error) {
        result = {
          status: "failure",
          output: {},
          error: error instanceof Error ? error.message : "Plugin execution failed",
          errorKind: (error as { kind?: ErrorKind })?.kind,
        };
      }
    }
    const classified = result.status === "success" ? null : classifyExecutionFailure(result);
    if (classified) result = { ...result, errorKind: classified.errorKind, error: classified.reason };
    result = {
      ...result,
      output: redactExecutionOutput(result.output),
      ...(result.error ? { error: redactText(result.error).value } : {}),
    };
    await recordSemanticOperation(loaded, result.status === "success" ? "succeeded" : result.errorKind === "unknown_outcome" ? "unknown" : "failed", result);
  }

  await appendEpisode(tenantId, loaded.action.id, "worker_execute", { businessEffectId: loaded.effect.id, workflowStepId: stepId }, { status: result.status, output: result.output, error: result.error ?? null, errorKind: result.errorKind ?? null });

  if (isDelegatedTestAction(loaded.action.actionType) && (result.status === "success" || result.errorKind === "unknown_outcome")) {
    await awaitStepObservation(tenantId, stepId, {
      providerAcknowledged: result.status === "success",
      reconciliationRequired: result.errorKind === "unknown_outcome",
      businessEffectId: loaded.effect.id,
    }, fence, async db => {
      const [operation] = await db.select({ id: integrationOperations.id }).from(integrationOperations).where(and(
        eq(integrationOperations.tenantId, tenantId), eq(integrationOperations.workflowStepId, stepId),
        eq(integrationOperations.businessEffectId, loaded.effect.id),
        eq(integrationOperations.operationKey, `business-effect:${loaded.effect.semanticHash}`),
      )).limit(1);
      if (!operation) throw new Error("Eligibility observation has no durable dispatch attempt");
      if (loaded.effect.delta.values.rebateScope && result.errorKind === "unknown_outcome") {
        // Move the original loss backstop forward once. Never create a second
        // write, skip the normal observer or replace the scheduler's generation.
        await db.execute(sql`
          UPDATE finnor_os.jobs j SET run_at=statement_timestamp()
          FROM finnor_os.standing_settlement_commitments c
          WHERE c.tenant_id=${tenantId}::uuid AND c.effect_id=${loaded.effect.id}::uuid
            AND c.command_id=${loaded.command.id}::uuid AND c.delivery_generation=0
            AND c.settled_at IS NULL AND c.original_deadline_at>statement_timestamp()
            AND j.tenant_id=c.tenant_id AND j.type='recover_standing_settlement'
            AND j.idempotency_key='scan:recover_standing_settlement:'||c.tenant_id::text||':'||c.effect_id::text||':0'
            AND j.status='queued' AND j.run_at>statement_timestamp()
        `);
      }
      await db.insert(jobs).values({
        tenantId, type: "observe_external_effect", lane: "interactive", priority: 100,
        payload: { tenantId, integrationOperationId: operation.id },
        idempotencyKey: `observe-recovered-attempt:${operation.id}:${loaded.step.dispatchGeneration}`,
      }).onConflictDoNothing({ target: jobs.idempotencyKey });
    });
    return;
  }

  const delegatedRuntime=await boundDeferredChildRuntime(loaded,result);
  if(delegatedRuntime){
    await awaitStepObservation(tenantId,stepId,{status:result.status,output:result.output,delegatedRuntime,businessEffectId:loaded.effect.id,authorizedEffectHash:loaded.effect.semanticHash,qualification:'CHILD_QUEUED_PARENT_UNSETTLED'},fence);
    if(loaded.action.workId)await reconcileWorkStatus(tenantId,loaded.action.workId);
    return;
  }

  const verification = await recordBusinessEffectOutcome(tenantId, loaded.effect, result);
  const verificationObserved = verification.observed && typeof verification.observed === "object" && !Array.isArray(verification.observed)
    ? verification.observed as Record<string, unknown> : {};
  const operationMembers = verificationObserved.operationMembers && typeof verificationObserved.operationMembers === "object" && !Array.isArray(verificationObserved.operationMembers)
    ? verificationObserved.operationMembers as Record<string, unknown> : {};
  const hasKnownMemberFailure = Number(operationMembers.knownFailed ?? 0) > 0
    || Number(operationMembers.knownFailedCount ?? 0) > 0;
  const refusedBeforeDispatch = hasKnownMemberFailure && loaded.action.actionType === "exercise_eligibility_distribution"
    && result.status === "failure" && await withTenant(tenantId, async db => (await db.execute(sql`
      SELECT o.id FROM ${externalOperations} o
      WHERE o.tenant_id=${tenantId}::uuid AND o.business_effect_id=${loaded.effect.id}::uuid
        AND ${knownUnsentEligibilityMember}
    `)).rows.length === 1);
  const refusalReason = result.error ?? "Eligibility invocation failed before provider egress";
  const awaitingExternalObservation = loaded.effect.operation.external
    && verification.state === "partially_verified"
    && !hasKnownMemberFailure;
  const settlementMissing = result.status === "success" && verification.state !== "verified" && !awaitingExternalObservation;
  let finalStatus: DomainAction["status"] = refusedBeforeDispatch ? "failed"
    : settlementMissing || verification.state === "divergent" || verification.state === "reconciliation_required" || result.errorKind === "unknown_outcome" || hasKnownMemberFailure
    ? "needs_human_review"
    : awaitingExternalObservation ? "executing"
      : result.status === "success" ? "completed"
      : result.status === "integration_unavailable" ? "blocked_integration_unavailable" : "failed";
  await withTenant(tenantId, async (db) => {
    await db.update(workflowSteps).set({
      executionState: verification.state === "reconciliation_required" ? "reconciling"
        : awaitingExternalObservation ? "awaiting_observation"
          : verification.state === "verified" ? "verified"
          : settlementMissing ? "failed_after_possible_effect"
          : result.errorKind === "unknown_outcome" ? "failed_after_possible_effect" : "failed_before_effect",
    }).where(and(
      eq(workflowSteps.tenantId, tenantId),
      eq(workflowSteps.id, stepId),
      ...(fence ? [
        eq(workflowSteps.claimToken, fence.claimToken),
        eq(workflowSteps.claimFence, fence.claimFence),
        eq(workflowSteps.dispatchGeneration, fence.dispatchGeneration),
      ] : []),
    ));
    if (refusedBeforeDispatch) await failUnsentEligibilityAction(db, loaded, refusalReason);
    else await db.update(domainActions).set({ status: finalStatus, executionStartedAt: null })
      .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, loaded.action.id), eq(domainActions.status, "executing")));
  });
  if (hasKnownMemberFailure || settlementMissing) {
    if (settlementMissing) await openReconciliationCase(tenantId, {
      caseType: "unknown_delivery", relatedStepId: stepId, businessEffectId: loaded.effect.id,
      details: { reason: "Executor success did not satisfy independent settlement", verification, semanticHash: loaded.effect.semanticHash },
    });
    await failStep(
      tenantId,
      stepId,
      refusedBeforeDispatch ? refusalReason : settlementMissing
        ? "The executor reported success, but independent observation did not establish the authorized state; retain responsibility and reconcile before another consequential attempt"
        : "One or more logical provider-operation members are known not to have produced the intended state; Scope-1 recovery must decide the next business action without replaying verified members",
      refusedBeforeDispatch ? "terminal" : settlementMissing ? "unknown_outcome" : "needs_human",
      fence,
      refusedBeforeDispatch ? "failed_before_effect" : "failed_after_possible_effect",
    );
    await advanceWorkflow(tenantId, loaded.run.id);
    if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
    await resumeObjectiveForAction(tenantId, loaded.action.id).catch(() => false);
    return;
  }
  if (result.status === "success") {
    if (awaitingExternalObservation) {
      await awaitStepObservation(tenantId, stepId, {
        providerAcknowledged: true,
        output: result.output,
        verification,
      }, fence);
      if (loaded.action.workId) await reconcileWorkStatus(tenantId, loaded.action.workId);
      return;
    }
    await completeStep(tenantId, stepId, { status: result.status, output: result.output, verification }, fence);
    const workflow = await advanceWorkflowForActionRequired({ tenantId, actionId: loaded.action.id, actionType: loaded.action.actionType, payload: loaded.effect.delta.values });
    if (!workflow.ok) {
      finalStatus = "needs_human_review";
      result = {
        status: "failure",
        output: { ...result.output, effectSucceeded: true, workflowAdvancementRecorded: false },
        error: "The action succeeded, but its required workflow state could not be advanced. Do not repeat the effect; reconcile the workflow state.",
        errorKind: "needs_human",
      };
      await withTenant(tenantId, (db) => db.update(workflowSteps).set({ executionState: "reconciling", updatedAt: new Date() }).where(and(
        eq(workflowSteps.tenantId, tenantId),
        eq(workflowSteps.id, stepId),
        eq(workflowSteps.dispatchGeneration, loaded.step.dispatchGeneration),
        eq(workflowSteps.status, "completed"),
      )));
    } else if (workflow.advanced.length > 0) {
      await appendEpisode(tenantId, loaded.action.id, "workflow", {}, { advanced: workflow.advanced });
    }
  } else {
    const failure = classifyExecutionFailure(result);
    await failStep(tenantId, stepId, failure.reason, failure.errorKind, fence);
  }
  await advanceWorkflow(tenantId, loaded.run.id);
  if (loaded.action.instructionId) {
    await emitInstructionEvent(tenantId, loaded.action.instructionId, finalStatus === "completed" ? "completed" : "failed", { actionId: loaded.action.id, status: finalStatus, durable: true }).catch(() => undefined);
  }
  if (loaded.action.workId) {
    if (finalStatus === "completed") await transitionWork(tenantId, loaded.action.workId, "executing", "action_effect_verified", { actionId: loaded.action.id, businessEffectId: loaded.effect.id, verification: verification.state });
    await reconcileWorkStatus(tenantId, loaded.action.workId);
  }
  if (loaded.action.workId && (finalStatus === "needs_human_review" || finalStatus === "failed" || verification.state === "divergent" || verification.state === "reconciliation_required")) {
    await demoteAutonomyForWorkRegression(tenantId, loaded.action.workId).catch(() => 0);
  }
  await resumeObjectiveForAction(tenantId, loaded.action.id).catch(() => false);
}
