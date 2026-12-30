import { analysisRequest } from "../../capability-evolution/src/analysis";
import { AnalysisQuerySchema } from "@finnor/shared-types";
import { profitTarget } from "./profit-objective";
import type { PeWorldStateResult } from "../../shared-types/src/operational-queries";
import { addMonths, economicIntent } from "./mandate-intake";
import { mandateHeadTx } from "../../db/mandate-revisions";
import { acceptMandateTx } from "./mandate-progress";
import { reviewAssertion, sensitivityReceipt } from "./mission-organization";
import { advanceMission, fenceMissionNode, failMissionReservation, recordMissionReviewTx, recordMissionChildTx, recordMissionControlTx, recoverMissionSignals } from "./advance-mission";
import { economicSuccessCondition } from "./objective-success";
import { MISSING_MONITOR_SCOPE } from "../../shared-types/src/workspace-questions";
import { decisionExceptions } from "./decision-evidence";
import { economicCommitment, guardEconomicSuccess } from "./economic-mission";
import { recordReviewInterval, requestedDeadline, requestsMonitoring, requestsDocumentWatch } from "./delegated-work";
import { plannerMission, type PlannerMission } from "./mission-memory";
import { assertMemoryProposal, objectiveConversationMemory } from "./planner-memory";
import { buildConversationModelInput } from "./conversation-prompt";
import { bindWorkInputConversation, loadWorkInputConversation } from "./conversation-memory";
import type { EmployeeConversationContext } from "@finnor/shared-types";
// Upgrade 9: the smallest governed objective loop that sits inside Durable Work.
//
// This is deliberately a controller over proven primitives, not another agent
// framework. Every iteration performs one canonical inspection, reserves one bounded
// ready frontier, routes reads through the Operational Query Plane, routes writes
// through the existing typed action/executor boundary, observes the durable result,
// and ends in one explicit state before another job may be scheduled.

import { createHash, randomUUID } from "node:crypto";
import { EconomicReadRequestSchema, economicReadAcceptanceRequests, isClosingProviderAction, isEconomicReadIntent, redactEconomicReadPayload } from "@finnor/shared-types";
import { economicObjectiveRequestsPositiveEffect, originalEconomicObjectiveContext, readObjectiveEconomicQueryReply } from "./objective-economic-reads";
import { z } from "zod";
import { assembleOperatingContext } from "./operating-context";
import { and, asc, desc, eq, exists, inArray, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import { PE_WORLD_ROOT_TYPES, type ClosingWorkContinuation, type DomainAction, type ExecutionResult, type MemorySnapshot, type ObjectiveSuccessCondition, type ObjectiveSuccessCriterionResult, type ObjectiveSuccessVerification, type OperatingInteractionContext, type OperationalQueryRequest, type OutcomePackStartBinding, type PeWorldRootRef, type TenantContext } from "@finnor/shared-types";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import {
  DOCUMENT_SOURCE_REVISION_EVENT,
  MAX_HIGH_EGRESS_ROWS,
  MAX_WORK_AGGREGATE_ROWS,
  ComputeCapacityUnavailableError,
  assertCurrentEmployeeWorkOwnerTx,
  WorkTransitionConflictError,
  activeWorkPlanRevision,
  assertInstitutionPlanContinuationTx,
  beginWorkPlannerAttempt as beginCanonicalWorkPlannerAttempt,
  completeWorkPlanRevision,
  completeWorkPlanRevisionTx,
  finishWorkPlannerAttempt as finishCanonicalWorkPlannerAttempt,
  domainActions,
  decisionReceipts,
  domainPolicyRevisions,
  authorityApprovalRequests,
  authorityApprovalRequestSteps,
  businessEffects,
  businessOperations,
  actionLog,
  canonicalRefsFromContext,
  attachValidatedWorkInputContext,
  currentWorkInputMatch,
  latestWorkInput,
  latestRoutedWorkInput,
  lockTenantMaterialCutTx,
  lockTenantWorkEventFabricTx,
  computerArtifacts,
  computerRuns,
  createWorkEventWaitTx,
  delegations,
  acknowledgementRequests,
  jobs,
  readWorkObjectiveInspection,
  receiveWork,
  tenantSettings,
  transactionClient,
  transitionWorkTx,
  users,
  withTenant,
  withTenantTransaction,
  workObjectiveLoops,
  workObjectivePlannerAttempts,
  workObjectiveSteps,
  workEventWaits,
  workEvents,
  workInputs,
  workPlannerAttempts,
  workPlanRevisions,
  workQueryExecutions,
  workRecoveryDecisions,
  workforceAssignments,
  works,
  pendingConfirmations,
  outcomePackRuns,
  underwritingAcceptanceReceipts,
  tenantOutcomePackSettings,
  type Db,
  resolveTenantVertical,
} from "@finnor/db";
import {
  buildConstraintSet,
  buildGoalSpec,
  buildPlanningWorldSnapshot,
  compileAndSelectPlans,
  DEFAULT_PLAN_BUDGETS,
  planNodeSemanticHash,
  sha256 as planningHash,
  type CandidateCompilationFacts,
  type CandidatePlan,
  type CandidatePlanNode,
  type CompletionProof,
  type ConstraintSet,
  type GoalSpec,
  type PlanGraph,
  type PlanNode,
  type PlanningWorldSnapshot,
} from "@finnor/planning";
import { attachWorkToDealGraph, attachWorkToDealGraphTx } from "@finnor/private-equity/src/repository";
import { assertRecurringUnderwritingEvidenceCurrentTx, verifyRecurringUnderwritingCut } from "@finnor/private-equity/src/underwriting-repository";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { underwritingAttemptTx, underwritingObligationTx, UnderwritingResponsibilityError } from "./underwriting-responsibility";
import { evaluateEligibilityDistributionWake, PORTFOLIO_REBATE_METHOD } from "@finnor/private-equity/src/economic-orchestration/eligibility-distribution";
import { canRegisterDocumentWake } from "@finnor/private-equity/src/economic-orchestration/document-wake";
import { evaluateSourcingWake } from "@finnor/private-equity/src/economic-orchestration/sourcing-indication";
import { evaluateAcquisitionWake } from "@finnor/private-equity/src/economic-orchestration/acquisition-wake";
import { evaluateDiligenceWake } from "@finnor/private-equity/src/economic-orchestration/diligence-wake";
import { resolvePrivateEquityDealReference, resolvePrivateEquityDealReferenceTx } from "@finnor/private-equity/src/operational-queries";
import { CITED_ENTRY_MODEL, citedEntryModelIdentity } from "@finnor/private-equity/src/cited-entry-underwriting";
import { canExerciseAuthority, employeeAuthoritySnapshot, evaluateAuthority } from "@finnor/authority";
import { listAvailableIdentityAccess } from "@finnor/security";
import { LLMProviderContextCapacityError, LLMProviderSelectionError } from "@finnor/tools/llm";
import { LLMContextBudgetError } from "@finnor/tools/model-context";
import { ConversationContextCapacityError } from "./conversation-prompt";
import { resolveProviderForPurpose, type LLMChannel, type LLMProvider } from "./llm";
import { plannerActionTypesForVertical, planningCapabilitiesForVertical, type PluginRegistry } from "./plugin-registry";
import { assessSelectedMission, LLMPlanner, type Planner, type PlanningResult } from "./planner";
import { InvalidPlannerOutputError, parseModelJson, readPlannerJson } from "./model-json";
import { pendingReview } from "./capabilities/planner-basis";
import { PlanCompilationError, deterministicPlanActionId, selectPlanRevision } from "./plan-runtime";
import { ELIGIBILITY_ACTION } from "./eligibility-effect";
import { reserveObjectiveActionTx } from "./objective-action-budget";
import { DELEGATED_TEST_ACTIONS, isDelegatedTestAction } from "./delegated-test-effects";
import { resolvePlanProgress, type PlanReplanCause } from "./plan-progress";
import { irreversibleEffectReplayFence, reserveReadyPlanFrontier, type FrontierReservationResult } from "./orchestration-kernel";
import { decideRecovery, verificationResult as buildVerificationResult, type VerificationResult } from "./orchestration-protocol";
import { planningHealthForAction, requiredPlanningHealthCapability } from "./planning-health";
import { queryAuthorityRequest } from "./authority-runtime";
import { groundEntitiesWithDb } from "./compiler";
import { validateOperationalQueryRequest } from "./fast-read-lane";
import { executeTenantOperationalQuery } from "./operational-query-runtime";
import { ingestIntegrationEvent, markObjectiveWakeConsumed, objectiveWakeContext, recoverDueWorkEventWaits } from "./event-waits";
import { effectiveInteractionTargets, interactionBusinessRoot, resolveOperatingInteractionContext, validateInteractionBusinessScope } from "./interaction-context";
import {
  defaultObjectiveSuccessCondition,
  standaloneCanonicalRead,
  explicitStandaloneReadDeal,
  requiresSelectedStandaloneReadDeal,
  redirectedObjectiveSuccessCondition,
  evaluateObjectiveSuccessCondition,
  evaluateObjectiveQueryCriterion,
  icReviewCompletionEvidence,
  icDeckCompletionEvidence,
  underwritingCompletionEvidence,
  inspectCurrentObjectiveSuccessState,
  ObjectiveCompletionEvidenceSchema,
  parseObjectiveCompletionEvidence,
  portfolioRebateReadback,
  parseObjectiveSuccessCondition,
  privateEquityObjectiveSuccessCondition,
  privateEquityWorldObjectiveSuccessCondition,
  resolveCommercialIntake,
  prohibitedForInstruction,
} from "./objective-success";
import {
  capabilityForPlanNode,
  completionCheckReady,
  MISSING_COMPLETION_CHECK,
  claimWorkforceAssignment,
  completePriorWaitingAssignments,
  enqueueAssignmentRecovery,
  isWorkforceAssignmentCurrent,
  recordLearningObservationForAssignment,
  requestWorkforceAssignment,
} from "./workforce-runtime";

export const OBJECTIVE_ITERATION_OUTCOMES = ["continue", "awaiting_approval", "waiting", "blocked", "completed", "failed", "cancelled"] as const;
export type ObjectiveIterationOutcome = (typeof OBJECTIVE_ITERATION_OUTCOMES)[number];

class EconomicReadCompletionSuperseded extends Error {}

class StandaloneReadScopeError extends Error {
  readonly status = 422;
  constructor(message = "I couldn’t identify the named deal. Check the deal name and try again.") { super(message); }
}

const PE_OBJECTIVE_ENTITY_TYPES = new Set<string>([...PE_WORLD_ROOT_TYPES, "pe_request", "pe_finding", "pe_deal_risk", "pe_closing_condition", "pe_closing_item"]);

function privateEquityRefsFromContext(value: unknown): Array<{ entityType: string; entityId: string }> {
  if (Array.isArray(value)) return value.flatMap(privateEquityRefsFromContext);
  if (!value || typeof value !== "object") return [];
  const row = value as Record<string, unknown>;
  const own = typeof row.entityType === "string" && PE_OBJECTIVE_ENTITY_TYPES.has(row.entityType)
    && typeof row.entityId === "string" && /^[0-9a-f-]{36}$/i.test(row.entityId)
    ? [{ entityType: row.entityType, entityId: row.entityId }]
    : [];
  const nested = Object.values(row).flatMap(privateEquityRefsFromContext);
  return [...new Map([...own, ...nested].map((ref) => [`${ref.entityType}:${ref.entityId}`, ref])).values()];
}

const OptionalDecisionText = z.preprocess((value) => value === null ? undefined : value, z.string().min(1).max(2000).optional());
const OptionalDecisionRecord = z.preprocess((value) => value === null ? undefined : value, z.record(z.string(), z.unknown()).optional());
const CanonicalWaitRefSchema = z.object({ type: z.string().min(1).max(120), id: z.string().uuid() }).strict();
const WaitForSchema = z.object({
  eventType: z.string().min(1).max(200),
  subject: CanonicalWaitRefSchema.optional(),
  resource: CanonicalWaitRefSchema.optional(),
  delegationId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  acknowledgementRequestId: z.string().uuid().optional(),
  computerRunId: z.string().uuid().optional(),
  domainActionId: z.string().uuid().optional(),
  provider: z.string().min(1).max(120).optional(),
  providerConversationId: z.string().min(1).max(500).optional(),
  providerMessageId: z.string().min(1).max(500).optional(),
  applicationRef: z.string().min(1).max(500).optional(),
  correlationId: z.string().min(1).max(500).optional(),
}).strict();
const RecoveryModeSchema = z.enum(["retry", "replan", "recover", "compensate", "escalate"]);

const DecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("query"), request: z.record(z.string(), z.unknown()), reason: z.string().min(1).max(4000), nextStep: OptionalDecisionText, recoveryMode: RecoveryModeSchema.optional() }),
  z.object({ kind: z.literal("action"), actionType: z.string().min(1).max(200), payload: z.record(z.string(), z.unknown()), reason: z.string().min(1).max(4000), nextStep: OptionalDecisionText, recoveryMode: RecoveryModeSchema.optional() }),
  z.object({
    kind: z.literal("wait"),
    waitFor: WaitForSchema.optional(),
    earliestAt: z.string().datetime().optional(),
    deadlineAt: z.string().datetime().optional(),
    // Backward-compatible timer-only shape. It is normalized into a durable wait,
    // not scheduled as a blind Objective iteration.
    resumeAt: z.string().datetime().optional(),
    condition: z.string().min(1).max(2000).optional(),
    reason: z.string().min(1).max(4000),
    recoveryMode: RecoveryModeSchema.optional(),
  }),
  z.object({ kind: z.literal("complete"), outcome: z.record(z.string(), z.unknown()), evidence: ObjectiveCompletionEvidenceSchema.optional(), reason: z.string().min(1).max(4000) }),
  z.object({ kind: z.literal("block"), reason: z.string().min(1).max(4000), recovery: OptionalDecisionText }),
  z.object({ kind: z.literal("fail"), reason: z.string().min(1).max(4000), failure: OptionalDecisionRecord }),
]);

export type ObjectiveDecision = z.infer<typeof DecisionSchema>;

export interface ObjectiveInspection extends Record<string, unknown> {
  inspectedAt: string;
  work: Record<string, unknown> & { businessRoot?: PeWorldRootRef | null };
  objective: Record<string, unknown>;
  companyGraph: Record<string, unknown>;
  businessState: unknown;
  privateEquityIcBasis?: unknown;
  companyContext?: unknown;
  executionAccess: Record<string, unknown>;
  computerRuns: unknown[];
  delegations: unknown[];
  acknowledgementRequests: unknown[];
  eventWake: unknown;
  eventWaits: unknown[];
  integrationEvents: unknown[];
  queryExecutions: unknown[];
  actions: unknown[];
  businessEffects: unknown[];
  operations: unknown[];
  receipts: unknown[];
  priorIterations: unknown[];
}

async function inspectPrivateEquityIcBasis(tenantId: string, dealId: string, workId: string): Promise<Record<string, unknown>> {
  return withTenant(tenantId, async (db) => {
    const investments = sql`
      SELECT id::text,title,state,version FROM finnor_os.pe_investment_cases
      WHERE tenant_id=${tenantId}::uuid AND deal_id=${dealId}::uuid
      ORDER BY updated_at DESC,id LIMIT 8
    `;
    const versions = sql`
      SELECT version.id::text,version.investment_case_id::text,version.version_key,
             version.model_id::text,version.parent_version_id::text,
             CASE WHEN version.model_definition->>'modelKey'=${CITED_ENTRY_MODEL} THEN version.model_definition END cited_definition,
             version.semantic_hash,
             version.model_definition->'nodes' nodes, version.model_definition->'modelKey' model_key,
             jsonb_typeof(version.model_definition)='object' AND version.model_definition ? 'modelKey' has_model_key
      FROM finnor_os.underwriting_model_versions version
      JOIN finnor_os.pe_investment_cases investment
        ON investment.tenant_id=version.tenant_id AND investment.id=version.investment_case_id
      WHERE version.tenant_id=${tenantId}::uuid AND investment.deal_id=${dealId}::uuid
      ORDER BY version.created_at DESC,version.id LIMIT 8
    `;
    const runs = sql`
      SELECT run.id::text,run.investment_case_id::text,run.model_version_id::text,run.work_id::text,
             run.scenario_id::text,run.status,run.validity,run.computed_at,
             run.input_snapshot#>'{values,operating.revenue_explicit}' revenue_input,
             run.input_snapshot#>'{values,operating.revenue_growth}' growth_input,
             run.input_snapshot#>'{values,exit.multiple}' exit_multiple_input,
             version.model_definition->>'modelKey' model_key
      FROM finnor_os.underwriting_runs run
      JOIN finnor_os.pe_investment_cases investment
        ON investment.tenant_id=run.tenant_id AND investment.id=run.investment_case_id
      JOIN finnor_os.underwriting_model_versions version
        ON version.tenant_id=run.tenant_id AND version.id=run.model_version_id
      WHERE run.tenant_id=${tenantId}::uuid AND investment.deal_id=${dealId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM finnor_os.underwriting_scenarios scenario
          WHERE scenario.tenant_id=run.tenant_id AND scenario.id=run.scenario_id
            AND scenario.definition ? 'committeeEbitdaBasis'
        )
      ORDER BY CASE WHEN run.work_id=${workId}::uuid THEN 0 WHEN run.scenario_id IS NULL THEN 1 ELSE 2 END,
        run.computed_at DESC,run.id LIMIT 16
    `;
    const cases = sql`
      SELECT id::text,investment_case_id::text,committee_config_version_id::text,final_decision_id::text,
             state,version,primary_underwriting_run_id::text,current_memo_id::text,current_deck_id::text,current_recommendation_id::text
      FROM finnor_os.pe_ic_cases
      WHERE tenant_id=${tenantId}::uuid AND deal_id=${dealId}::uuid
      ORDER BY updated_at DESC,id LIMIT 8
    `;
    const configs = sql`
      SELECT id::text,config_version,committee_org_unit_id::text
      FROM finnor_os.pe_ic_committee_config_versions
      WHERE tenant_id=${tenantId}::uuid ORDER BY created_at DESC,id LIMIT 8
    `;
    const templates = sql`
      SELECT DISTINCT ON (template_key) template_key,version_id::text,kind,status
      FROM finnor_os.artifact_templates
      WHERE tenant_id=${tenantId}::uuid ORDER BY template_key,created_at DESC LIMIT 20
    `;
    const memoDrafts = sql`
      SELECT link.entity_id::text ic_case_id,document.id::text document_id,
             version.id::text document_version_id,version.created_at,
             document.external_id action_id, assessment.source_completeness
      FROM finnor_os.pe_document_links link
      JOIN finnor_os.documents document ON document.tenant_id=link.tenant_id AND document.id=link.document_id
      JOIN finnor_os.document_versions version ON version.tenant_id=document.tenant_id AND version.document_id=document.id
      LEFT JOIN LATERAL (
        SELECT event.payload->>'financialSourceCompleteness' source_completeness
        FROM finnor_os.business_events event
        WHERE event.tenant_id=document.tenant_id AND event.entity_type='document' AND event.entity_id=document.id
          AND event.event_type='document_version_observed' AND event.source='ic_memo_draft'
          AND event.payload->>'documentVersionId'=version.id::text
          AND event.payload->>'financialSourceCompleteness' IN ('INCOMPLETE','CONFLICTING')
        LIMIT 1
      ) assessment ON true
      WHERE link.tenant_id=${tenantId}::uuid AND link.deal_id=${dealId}::uuid
        AND link.entity_type='pe_ic_case' AND link.archived_at IS NULL
        AND document.source_system='ic_memo_draft' AND document.archived_at IS NULL
        AND version.source_ref=document.external_id
      ORDER BY version.created_at DESC,version.id LIMIT 12
    `;
    const memoSelections = sql`
      SELECT id::text,ic_case_id::text,document_id::text,document_version_id::text,
             source_completeness,underwriting_run_id::text,created_at
      FROM finnor_os.pe_ic_memos WHERE tenant_id=${tenantId}::uuid AND deal_id=${dealId}::uuid
        AND artifact_role='MEMO' ORDER BY created_at DESC,id LIMIT 12
    `;
    // These independent, already ordered owner reads make up one reasoning
    // basis. Read them at one committed cut without pulling full model inputs
    // over the pool or mixing observations from before and after an edit.
    const orderedRows = (query: typeof investments) =>
      sql`array_to_json(ARRAY(SELECT row_to_json(selected) FROM (${query}) AS selected))`;
    const result = await db.execute<Record<
      "investments" | "versions" | "runs" | "cases" | "configs" | "templates" | "memo_drafts" | "memo_selections",
      Record<string, unknown>[]
    >>(sql`
      SELECT ${orderedRows(investments)} investments, ${orderedRows(versions)} versions,
             ${orderedRows(runs)} runs, ${orderedRows(cases)} cases, ${orderedRows(configs)} configs,
             ${orderedRows(templates)} templates, ${orderedRows(memoDrafts)} memo_drafts,
             ${orderedRows(memoSelections)} memo_selections
    `);
    const basis = result.rows[0]!;
    // Preserve the existing driver timestamp representation in the inspection.
    const timestamp = (value: unknown) => typeof value === "string" ? new Date(value) : value;
    return {
      dealId,
      investmentCases: basis.investments,
      modelVersions: basis.versions.map((row) => {
        const nodes = Array.isArray(row.nodes) ? row.nodes : [];
        const cited = row.cited_definition && typeof row.semantic_hash === "string"
          ? citedEntryModelIdentity(row.cited_definition as Parameters<typeof citedEntryModelIdentity>[0], row.semantic_hash) : null;
        return {
          id: row.id, investmentCaseId: row.investment_case_id, versionKey: row.version_key,
          modelId: row.model_id, parentVersionId: row.parent_version_id,
          ...(cited ? { citedEntryRevision: cited.revision, citedEntryCurrentHash: cited.currentHash } : {}),
          modelKey: row.has_model_key === true ? row.model_key : undefined,
          // The objective planner can only construct or validate these scenario
          // inputs. Carrying every model node for every historical version can
          // exceed the durable inspection bound and erase the entire IC basis.
          inputNodes: nodes.filter((node) => isRecord(node) && node.kind === "input"
            && ["operating.revenue_explicit", "operating.revenue_growth", "exit.multiple"].includes(String(node.id)))
            .map((node) => ({ id: node.id, unit: node.unit, shape: node.shape, valueType: node.valueType })),
        };
      }),
      recentRuns: basis.runs.map((row) => {
        const revenue = isRecord(row.revenue_input) ? row.revenue_input : null;
        const growth = isRecord(row.growth_input) ? row.growth_input : null;
        const exitMultiple = isRecord(row.exit_multiple_input) ? row.exit_multiple_input : null;
        return {
          id: row.id, investmentCaseId: row.investment_case_id, modelVersionId: row.model_version_id, modelKey: row.model_key,
          workId: row.work_id, scenarioId: row.scenario_id, status: row.status, validity: row.validity, computedAt: timestamp(row.computed_at),
          revenueInput: revenue ? { nodeId: revenue.nodeId, status: revenue.status, value: revenue.value } : null,
          growthInput: growth ? { nodeId: growth.nodeId, status: growth.status, value: growth.value } : null,
          exitMultipleInput: exitMultiple ? { nodeId: exitMultiple.nodeId, status: exitMultiple.status, value: exitMultiple.value } : null,
        };
      }),
      icCases: basis.cases.map((row) => {
        return {
          id: row.id, investmentCaseId: row.investment_case_id, committeeConfigVersionId: row.committee_config_version_id,
          state: row.state, version: row.version, primaryUnderwritingRunId: row.primary_underwriting_run_id,
          currentMemoId: row.current_memo_id, currentDeckId: row.current_deck_id,
          currentRecommendationId: row.current_recommendation_id,
          finalDecisionId: row.final_decision_id,
        };
      }),
      committeeConfigVersions: basis.configs,
      artifactTemplates: basis.templates,
      generatedMemoDrafts: basis.memo_drafts.map(row => ({ ...row, created_at: timestamp(row.created_at) })),
      memoSelections: basis.memo_selections.map(row => ({ ...row, created_at: timestamp(row.created_at) })),
    };
  });
}

export interface ObjectiveDecisionPlanner {
  decide(input: {
    mission?: PlannerMission;
    conversationContext?: EmployeeConversationContext | null;
    objective: string;
    inspection: ObjectiveInspection;
    allowedActionTypes: string[];
    actionPayloadSpec: string;
    remaining: { steps: number; actions: number; queries: number };
    tenantId: string;
    workId: string;
    channel: LLMChannel;
    signal?: AbortSignal;
    deadlineAt?: number;
  }): Promise<ObjectiveDecision>;
  providerName?: string;
}

export interface ObjectiveActionExecutor {
  draftObjectiveAction(params: {
    tenantId: string;
    actionType: string;
    payload: Record<string, unknown>;
    workId: string;
    instructionId: string | null;
    initiatedBy: string | null;
    authorityContext: Record<string, unknown>;
    objectiveStepId: string;
    actionId: string;
    plannerAttemptId: string;
    planRevisionId: string;
    planNodeId: string;
  }): Promise<{ action: DomainAction; result: ExecutionResult }>;
}

export interface ObjectiveBudgets {
  maxEstimatedCostMicros?: number;
  maxSteps?: number;
  maxActions?: number;
  maxQueries?: number;
  maxPlannerFailures?: number;
  maxConsecutiveNoProgress?: number;
  deadlineAt?: Date;
}

export interface StartObjectiveOptions extends ObjectiveBudgets {
  modelSelection?: import("./llm").LLMModelSelection;
  conversationContext?: EmployeeConversationContext;
  channel?: "voice" | "text" | "console";
  sessionId?: string;
  instructionId?: string;
  workId?: string;
  workInputId?: string;
  idempotencyKey?: string;
  activeContext?: OperatingInteractionContext | Record<string, unknown>;
  successCondition?: ObjectiveSuccessCondition;
  /** Phase 5 binding only. The existing Objective controller remains the runtime. */
  outcomePack?: OutcomePackStartBinding;
  underwritingObligationId?: string;
  /** Internal producer prepares a selected method before native controller delivery. */
  deferInitialIteration?: boolean;
  /** An actual native P1 owner drives institution actions before this controller
   * independently verifies an observation-only selected plan. */
  initialNativeWait?: boolean;
}

export interface StartObjectiveResult {
  /** Internal signal from the committed loop. Never derived from an API flag. */
  acceptedEconomicInput?: true;
  workId: string;
  workInputId: string;
  instructionId: string;
  objectiveLoopId: string;
  state: ObjectiveIterationOutcome;
  readinessGap?: string;
  duplicate: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** The Work context and entity links are separate canonical records. Passing
 * their containing inspection object to canonicalRefsFromContext loses both. */
export function objectivePlanningRefs(inspection: Pick<ObjectiveInspection, "work" | "companyGraph" | "privateEquityIcBasis">): Array<{ entityType: string; entityId: string; sourceRef: string }> {
  const context = isRecord(inspection.work.activeContext) ? inspection.work.activeContext : {};
  const parsed = OperatingInteractionContextSchema.safeParse(context);
  const selected = parsed.success
    ? { entityRefs: [...(parsed.data.businessRoot ? [parsed.data.businessRoot] : []), ...effectiveInteractionTargets(parsed.data)] }
    : { focusedEntity: context.focusedEntity, selectedEntities: context.selectedEntities };
  const contextRefs = [...canonicalRefsFromContext(selected), ...privateEquityRefsFromContext(selected)]
    .map((ref) => ({ ...ref, sourceRef: "work.active_context" }));
  const links = Array.isArray(inspection.companyGraph.entityLinks)
    ? inspection.companyGraph.entityLinks.filter((link) => isRecord(link) && ["about", "target"].includes(String(link.relationship)))
    : [];
  const linkRefs = links.flatMap((link) => [...canonicalRefsFromContext({ entityRefs: [link] }), ...privateEquityRefsFromContext(link)]
    .map((ref) => ({ ...ref, sourceRef: isRecord(link) && typeof link.id === "string" ? `work_entity_links:${link.id}` : "work_entity_links" })));
  const basis = isRecord(inspection.privateEquityIcBasis) ? inspection.privateEquityIcBasis : {};
  const basisRefs: Array<{ entityType: string; entityId: string; sourceRef: string }> = [];
  for (const [field, entityType] of [
    ["investmentCases", "pe_investment_case"], ["recentRuns", "underwriting_run"],
    ["icCases", "pe_ic_case"], ["memoSelections", "pe_ic_memo"],
  ] as const) {
    const rows = Array.isArray(basis[field]) ? basis[field] : [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== "string" || !/^[0-9a-f-]{36}$/i.test(row.id)) continue;
      basisRefs.push({ entityType, entityId: row.id, sourceRef: `private_equity_ic_basis.${field}` });
    }
  }
  const unique = new Map<string, (typeof contextRefs)[number]>();
  const excluded = new Set(parsed.success ? parsed.data.excludedEntities.map(ref => `${ref.entityType}:${ref.entityId}`) : []);
  for (const ref of [...contextRefs, ...linkRefs, ...basisRefs]) {
    const key = `${ref.entityType}:${ref.entityId}`;
    if (excluded.has(key)) continue;
    if (!unique.has(key)) unique.set(key, ref);
  }
  return [...unique.values()];
}

function intakeAuthorityContext(ctx: TenantContext): Record<string, unknown> {
  if (!ctx.employeeId && ctx.userId.startsWith("system:")) return { principal: ctx.userId, kind: "service" };
  return {
    employeeId: ctx.employeeId ?? null,
    revision: ctx.authorityRevision ?? null,
    roles: ctx.authorityRoles ?? [ctx.role],
    principal: ctx.userId,
  };
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).filter((key) => row[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(",")}}`;
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function bounded(value: unknown, maxBytes = 48_000): unknown {
  try {
    const serialized = JSON.stringify(value);
    if (serialized && Buffer.byteLength(serialized, "utf8") <= maxBytes) return value;
    return { bounded: true, bytes: serialized ? Buffer.byteLength(serialized, "utf8") : null, hash: hash(value) };
  } catch {
    return { bounded: true, unserializable: true };
  }
}

function boundedInspection(value: unknown, limit: number) {
  const result = bounded(value, limit);
  if (result === value || !isRecord(result)) return result;
  return { ...result, decisionExceptions: decisionExceptions(value) };
}

function semanticQueryResult(result: unknown): unknown {
  if (!isRecord(result)) return result;
  const value = isRecord(result.data) ? result.data : result;
  // Query receipts contain a fresh asOf timestamp and execution id on every read.
  // Those prove that a read happened, but they are not business progress. Keep them
  // in the persisted observation while comparing only the canonical result payload.
  const { asOf: _asOf, execution: _execution, meta: _meta, page: _page, source: _source, version: _version, ...businessValue } = value;
  return businessValue;
}

function failureShape(error: unknown): Record<string, unknown> {
  // Drizzle wraps the actual database error with SQL and parameter values.
  // Read the bounded cause so a large plan can neither overflow the failure
  // column nor turn a business "deadline" field into a false timeout.
  let cause = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && cause instanceof Error && cause.cause instanceof Error && !seen.has(cause.cause); depth++) {
    seen.add(cause);
    cause = cause.cause;
  }
  const original = cause instanceof Error ? cause.message : String(cause);
  const message = original.slice(0, 2000);
  const name = (cause instanceof Error ? cause.name : "Error").slice(0, 160);
  const code = isRecord(cause) && typeof cause.code === "string" ? cause.code.slice(0, 64) : null;
  return {
    message,
    name,
    ...(code ? { code } : {}),
    ...(message !== original ? { messageTruncated: true, messageBytes: Buffer.byteLength(original, "utf8"), messageHash: hash(original) } : {}),
    timeout: name === "AbortError" || /\b(?:timeout|timed out|deadline|aborted?)\b/i.test(message),
    at: new Date().toISOString(),
  };
}

function channel(value: string): LLMChannel {
  return value === "voice" || value === "text" || value === "console" ? value : "background";
}

/** Providers occasionally wrap JSON mode output in a sentence even when asked for
 * a bare object. Extract one balanced object, then let the strict decision schema
 * remain the authority. A second JSON value is rejected so commentary can never
 * smuggle an additional autonomous step into the iteration. */
export const parseObjectiveModelJson = parseModelJson;

export class LLMObjectiveDecisionPlanner implements ObjectiveDecisionPlanner {
  private provider: LLMProvider | undefined;
  private lastProvider: LLMProvider | undefined;

  constructor(provider?: LLMProvider) {
    this.provider = provider;
  }

  get providerName(): string | undefined {
    return this.lastProvider?.selectedProviderName ?? this.lastProvider?.name ?? this.provider?.name;
  }

  async decide(input: Parameters<ObjectiveDecisionPlanner["decide"]>[0]): Promise<ObjectiveDecision> {
    this.provider ??= resolveProviderForPurpose("planning", input.channel);
    const retrySuffix = "\nReturn only one complete JSON object with quoted property names.";
    const { provider: contextProvider, ...prompt } = await buildConversationModelInput({
      retrySuffix,
      provider: this.provider, conversation: input.conversationContext, mission: input.mission?.value,
      system: [
        "You are CENTROPY's governed objective-step decision maker.",
        "Choose exactly ONE bounded next step from the current canonical business inspection.",
        "Never emit a multi-step plan. Never assume an action worked; durable results will be inspected on the next iteration.",
        "Prefer a deterministic query when a missing canonical fact is needed. Use a typed action only for a real mutation.",
        "Execution priority is canonical query/data, native FINNOR action, provider API/MCP, computer_task browser/CDP, visual fallback, then manual fallback. computer_task is only for an already-authorized business task that has no reliable native/API route. Never choose it for work an existing query or action can do, never put browser primitives or a model-selected URL in its payload, and block for ambiguity before computer execution.",
        "For computer_task, use an exact active application/authProfileRef pair visible in canonicalInspection.executionAccess.identityAccess. Never invent or infer an auth profile. computer_task must be READ_ONLY unless the objective explicitly requests one exact mutation.",
        "A complete decision is only a REQUEST to verify completion. It never completes Work by itself. Cite exact current evidence allowed by canonicalInspection.objective.successCondition; action/workflow/provider success alone is not business-outcome evidence.",
        "Complete only when the persisted business success condition appears true in current canonical state, including when a previously expected action is no longer necessary. Include evidence using exact query/effect/event/delegation/computer ids or a typed canonical query assertion.",
        "Wait only for a future business condition. Use waitFor with exact canonical refs and optionally deadlineAt for 'event X OR deadline Y'. Never correlate by similar names or message text. A timer-only wait may use deadlineAt without waitFor. Block when safe progress requires a human fact/integration. Fail only for a terminal objective failure.",
        `Allowed action types: ${input.allowedActionTypes.join(", ")}`,
        `Typed operational query intents: work_list, attention_queue, agent_activity, workforce_status, company_context, party_lookup, party_context, team_roster, pe_world_state, deal_context, deal_workstreams, open_requests, open_findings, open_deal_risks, critical_dependencies, closing_readiness, company_revenue, stock_quote.`,
        "Financial queries require an explicit metadata-only read acceptance. Propose exact typed requests; private financial outcomes never belong in model context, evidence, reasons or shared state.",
        "Deal-scoped operational queries require the exact dealId from canonical state. Never infer a deal, company, fund, party, request, finding, risk, condition, or workstream from a similar label.",
        "Action payload schemas follow. Field names and required fields are strict:",
        input.actionPayloadSpec,
        `Exact governed computer access visible for this decision: ${JSON.stringify(input.inspection.executionAccess)}`,
        'For governed external diligence evidence, computer_task requires all six typed fields: application (copy the exact configured application), authProfileRef (copy the exact active profile ref), task, target {kind:"diligence_record",identifier:<exact reference>}, mode:"READ_ONLY", and a non-empty successCriteria array. Never invent a URL, account, profile, or reference.',
        'Return one JSON object. query/action/wait may include recoveryMode: retry|replan|recover|compensate|escalate. Shapes: {"kind":"query","request":{"intent":"..."},"reason":"...","nextStep":"..."}; {"kind":"action","actionType":"...","payload":{},"reason":"...","nextStep":"..."}; {"kind":"wait","waitFor":{"eventType":"delegation.acknowledged","delegationId":"exact UUID","subject":{"type":"employee","id":"exact UUID"}},"deadlineAt":"optional ISO","condition":"short label","reason":"..."}; {"kind":"complete","outcome":{},"evidence":[{"kind":"canonical_query","request":{"intent":"..."},"assertion":{"path":["rows"],"operator":"array_contains","expected":{}}}],"reason":"..."}; {"kind":"block","reason":"...","recovery":"..."}; {"kind":"fail","reason":"...","failure":{}}.',
      ].join("\n"),
      required: { objective: input.objective, remainingBudget: input.remaining, canonicalInspection: redactEconomicReadPayload(input.inspection) },
    });
    this.lastProvider = contextProvider;
    const output = await readPlannerJson(async retry => {
      await input.mission?.assertCurrent();
      return contextProvider.complete({
        ...prompt,
        system: retry ? prompt.system + retrySuffix : prompt.system,
        json: true,
        tenantId: input.tenantId,
        traceId: input.workId,
        purpose: "planning",
        channel: input.channel,
        signal: input.signal,
        deadlineAt: input.deadlineAt,
      });
    });
    await input.mission?.assertCurrent();
    const parsed = DecisionSchema.safeParse(output);
    if (!parsed.success) throw new Error(`Objective decision failed schema validation: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    assertMemoryProposal(input.objective, [{ nodes: [parsed.data] }], input.mission, !!input.conversationContext);
    return parsed.data;
  }
}

type SchedulableObjectiveLoop = { id: string; tenantId: string; workId: string; stepCount: number; revision: number };

export function objectiveIterationJobKey(loopId: string, revision: number, stepNumber: number, recoveryAfterJobId?: string): string {
  const canonical = `objective:${loopId}:revision:${revision}:step:${stepNumber}`;
  return recoveryAfterJobId ? `${canonical}:recovery-after:${recoveryAfterJobId}` : canonical;
}

async function scheduleIterationTx(
  db: Db,
  loop: SchedulableObjectiveLoop,
  runAt: Date,
  correlationId?: string,
): Promise<boolean> {
  const { rows: [delivery] } = await db.execute<{ nextStep: number; active: boolean; priorId: string | null }>(sql`
    WITH next_step AS (
      SELECT coalesce((SELECT ${workObjectiveSteps.stepNumber} FROM ${workObjectiveSteps}
        WHERE ${workObjectiveSteps.tenantId} = ${loop.tenantId} AND ${workObjectiveSteps.objectiveLoopId} = ${loop.id}
          AND ${workObjectiveSteps.completedAt} IS NULL
          AND (${workObjectiveSteps.executionRole} IS NULL OR ${workObjectiveSteps.executionRole} = 'controller')
        ORDER BY ${workObjectiveSteps.stepNumber} DESC LIMIT 1), ${loop.stepCount + 1}::integer) AS step_number
    ), matching_delivery AS NOT MATERIALIZED (
      SELECT ${jobs.id}, ${jobs.status}, ${jobs.completedAt}, ${jobs.startedAt}
      FROM ${jobs} WHERE ${jobs.tenantId} = ${loop.tenantId} AND ${jobs.type} = 'run_objective_iteration'
        AND ${jobs.payload}->>'tenantId' = ${loop.tenantId} AND ${jobs.payload}->>'workId' = ${loop.workId}
        AND ${jobs.payload}->>'objectiveLoopId' = ${loop.id}
        AND ${jobs.payload}->>'expectedRevision' = ${String(loop.revision)}
        AND ${jobs.payload}->>'expectedStepNumber' = (SELECT step_number::text FROM next_step)
    ), active_delivery AS MATERIALIZED (
      SELECT EXISTS (SELECT 1 FROM matching_delivery WHERE status IN ('queued','running'))
        OR EXISTS (
          SELECT 1 FROM finnor_os.work_mandate_watches w JOIN finnor_os.work_objective_steps s
            ON s.tenant_id=w.tenant_id AND s.work_id=w.work_id
          WHERE w.tenant_id=${loop.tenantId} AND w.work_id=${loop.workId} AND s.objective_loop_id=${loop.id}
            AND s.objective_revision=${loop.revision} AND s.execution_role='node' AND s.completed_at IS NULL
            AND s.execution_state IN ('scheduled','claimed','running')
        ) AS active
    )
    SELECT step_number AS "nextStep", active,
      CASE WHEN NOT active THEN (SELECT id FROM matching_delivery
        ORDER BY completed_at DESC NULLS LAST, started_at DESC NULLS LAST, id DESC LIMIT 1) END AS "priorId"
    FROM next_step CROSS JOIN active_delivery
  `);
  const { nextStep, active, priorId } = delivery!;
  if (active) return false;
  const payload = {
    tenantId: loop.tenantId,
    workId: loop.workId,
    objectiveLoopId: loop.id,
    expectedRevision: loop.revision,
    expectedStepNumber: nextStep,
    ...(correlationId ? { _correlationId: correlationId } : {}),
  };
  const [inserted] = await db.insert(jobs).values({
    tenantId: loop.tenantId,
    type: "run_objective_iteration",
    payload,
    runAt,
    idempotencyKey: objectiveIterationJobKey(loop.id, loop.revision, nextStep, priorId ?? undefined),
    lane: "interactive",
    priority: 100,
  }).onConflictDoNothing({ target: jobs.idempotencyKey }).returning({ id: jobs.id });
  return Boolean(inserted);
}

async function scheduleIteration(loop: SchedulableObjectiveLoop, runAt: Date, correlationId?: string): Promise<boolean> {
  return withTenant(loop.tenantId, async (db) => {
    const [current] = await db.select({ id: workObjectiveLoops.id, tenantId: workObjectiveLoops.tenantId,
      workId: workObjectiveLoops.workId, stepCount: workObjectiveLoops.stepCount, revision: workObjectiveLoops.revision, state: workObjectiveLoops.state,
    }).from(workObjectiveLoops).where(and(
      eq(workObjectiveLoops.tenantId, loop.tenantId),
      eq(workObjectiveLoops.id, loop.id),
    )).limit(1).for("no key update");
    if (!current || current.revision !== loop.revision || current.stepCount !== loop.stepCount ||
        ["blocked", "completed", "failed", "cancelled"].includes(current.state)) return false;
    return scheduleIterationTx(db, current, runAt, correlationId);
  });
}

export async function ensureObjectiveIterationDelivery(tenantId: string, objectiveLoopId: string, correlationId?: string): Promise<boolean> {
  return withTenant(tenantId, db => ensureObjectiveIterationDeliveryTx(db, tenantId, objectiveLoopId, correlationId));
}

export async function ensureObjectiveIterationDeliveryTx(db: Db, tenantId: string, objectiveLoopId: string, correlationId?: string): Promise<boolean> {
  await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.tenantId}=${tenantId} AND ${workObjectiveLoops.id}=${objectiveLoopId} FOR NO KEY UPDATE`);
  const [loop] = await db.select().from(workObjectiveLoops).where(and(
    eq(workObjectiveLoops.tenantId, tenantId),
    eq(workObjectiveLoops.id, objectiveLoopId),
  )).limit(1);
  if (!loop || loop.state !== "continue") return false;
  return scheduleIterationTx(db, loop, new Date(), correlationId);
}

export async function startWorkObjective(objective: string, ctx: TenantContext, options: StartObjectiveOptions = {}): Promise<StartObjectiveResult> {
  // Explicit continuation is a human Work control unless invoked by a
  // service principal. Reuse the same row-locked canonical owner predicate
  // for all three entry paths: pre-received, ordinary intake and loop claim.
  const humanOwner = options.workId && (ctx.employeeId ?? (!ctx.userId.startsWith("system:") ? ctx.userId : null));
  const preReceived = options.workId && options.workInputId && options.instructionId
    ? await withTenant(ctx.tenantId, async (db) => {
        if (humanOwner) await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, options.workId!, humanOwner);
        const [row] = await db.select({ input: workInputs, work: works }).from(workInputs)
          .innerJoin(works, and(eq(works.tenantId, ctx.tenantId), eq(works.id, workInputs.workId)))
          .where(and(
            eq(workInputs.tenantId, ctx.tenantId),
            eq(workInputs.id, options.workInputId!),
            eq(workInputs.workId, options.workId!),
            eq(workInputs.instructionId, options.instructionId!),
          )).limit(1);
        if (!row || row.input.instructionText !== objective) throw new Error("The pre-received Work input does not match this objective");
        return { workId: row.work.id, workInputId: row.input.id, instructionId: row.input.instructionId, created: false, duplicate: false, status: row.work.status, finalOutcome: row.work.finalOutcome };
      })
    : null;
  const input = preReceived ?? await receiveWork({
      tenantId: ctx.tenantId,
      instruction: objective,
      modelSelection: options.modelSelection,
      channel: options.channel ?? "text",
      sessionId: options.sessionId,
      instructionId: options.instructionId,
      workId: options.workId,
      userId: ctx.employeeId ?? ctx.userId,
      idempotencyKey: options.idempotencyKey,
      requireCurrentEmployeeOwner: Boolean(humanOwner),
      // The caller may still be holding an unverified interaction context.
      // Resolve it after the durable Work/Input claim before persisting it.
      activeContext: undefined,
      authorityContext: intakeAuthorityContext(ctx),
    });
  await bindWorkInputConversation({ ctx, workId: input.workId, workInputId: input.workInputId, conversation: options.conversationContext });
  const acceptedInput = await latestWorkInput(ctx.tenantId, input.workId);
  if (!acceptedInput || acceptedInput.id !== input.workInputId) throw new Error("Objective input is no longer the active Work input");
  const interaction = await resolveOperatingInteractionContext({
    tenantId: ctx.tenantId,
    context: options.activeContext ?? acceptedInput.contextSnapshot,
    channel: options.channel ?? "text",
    workId: input.workId,
  });
  options = { ...options, activeContext: interaction };
  if (interaction && (!acceptedInput.contextSnapshot || OperatingInteractionContextSchema.safeParse(acceptedInput.contextSnapshot).success)) await attachValidatedWorkInputContext({
    tenantId: ctx.tenantId, workId: input.workId, workInputId: input.workInputId, context: interaction,
  });
  const vertical = await resolveTenantVertical(ctx.tenantId);
  const activeRefs = effectiveInteractionTargets(interaction);
  const economicTarget = profitTarget(objective);
  const selectedAnalysis = !options.successCondition && process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED === "1" &&
    vertical.verticalKey === "private_equity" && analysisRequest(objective) && interaction?.selectedEntities.length === 1 &&
    activeRefs.length === 1 && activeRefs[0]?.entityType === "document";
  const economic = economicCommitment(objective, acceptedInput.createdAt);
  const mandateIntent = !options.outcomePack && !options.deferInitialIteration ? economicIntent(objective) : null;
  const financialAcceptance = !mandateIntent && options.successCondition?.criteria.some(criterion =>
    criterion.kind === "canonical_query" && isEconomicReadIntent(criterion.request.intent));
  const businessRoot = financialAcceptance ? null : await validateInteractionBusinessScope(ctx, interaction);
  const activeDeal = financialAcceptance ? undefined : businessRoot ? businessRoot.entityType === "pe_deal" ? businessRoot.entityId : null
    : activeRefs.find((ref) => ref.entityType === "pe_deal")?.entityId;
  const monitoring = !options.successCondition && requestsMonitoring(objective);
  if (monitoring && vertical.verticalKey === "private_equity" && activeDeal) {
    const named = await resolvePrivateEquityDealReference(ctx.tenantId, objective, { userId: ctx.userId, explicitOnly: true });
    if ((named.status === "resolved" && named.dealId !== activeDeal)
      || (named.status === "ambiguous" && named.candidates.length > 0)) {
      throw new StandaloneReadScopeError("The named deal and selected deal disagree. Select the intended deal before starting monitoring.");
    }
  }
  const exactReference = !options.successCondition && vertical.verticalKey === "private_equity" ? explicitStandaloneReadDeal(objective) : null;
  if (!options.successCondition && vertical.verticalKey === "private_equity" && !activeDeal && requiresSelectedStandaloneReadDeal(objective)) {
    throw new StandaloneReadScopeError("Select the deal you want to summarize and try again.");
  }
  const resolution = !mandateIntent && (exactReference || (!selectedAnalysis && !economicTarget && !economic && !financialAcceptance && vertical.verticalKey === "private_equity" && !businessRoot && !activeDeal))
    ? await resolvePrivateEquityDealReference(ctx.tenantId, objective, { workId: input.workId, userId: ctx.userId, ...(exactReference ? { exactReference } : {}) })
    : null;
  if (exactReference && (resolution?.status !== "resolved" || (businessRoot && activeDeal !== resolution.dealId)
    || (activeDeal && activeDeal !== resolution.dealId))) throw new StandaloneReadScopeError();
  const dealId = exactReference && resolution?.status === "resolved" ? resolution.dealId
    : activeDeal ?? (resolution?.status === "resolved" && !(resolution.matchedBy === "only_active_deal" && monitoring) ? resolution.dealId : null);
  if (vertical.verticalKey === "private_equity" && dealId) {
    await attachWorkToDealGraph({ auth: ctx }, {
      dealId,
      workId: input.workId,
      entities: [{ entityType: "pe_deal", entityId: dealId, relationship: "about" }],
    });
  }
  let successCondition: ObjectiveSuccessCondition;
  if (economicTarget) {
    successCondition = defaultObjectiveSuccessCondition(objective);
    if (options.successCondition) {
      const supplied = parseObjectiveSuccessCondition(options.successCondition);
      successCondition = parseObjectiveSuccessCondition({ ...supplied, statement: objective, criteria: [
        ...supplied.criteria, ...successCondition.criteria.filter(c => !supplied.criteria.some(old => old.kind === c.kind)),
      ] });
    }
  } else if (options.successCondition) {
    successCondition = parseObjectiveSuccessCondition(options.successCondition);
  } else if (selectedAnalysis) {
    successCondition = defaultObjectiveSuccessCondition(objective);
  } else {
    const subject = activeRefs.find((ref) => ["pe_request", "pe_finding", "pe_deal_risk", "pe_closing_condition", "pe_closing_item"].includes(ref.entityType));
    successCondition = vertical.verticalKey === "private_equity" && dealId
      ? privateEquityObjectiveSuccessCondition({
          objective,
          dealId,
          ...(subject ? { subject: subject as { entityType: "pe_request" | "pe_finding" | "pe_deal_risk" | "pe_closing_condition" | "pe_closing_item"; entityId: string } } : {}),
        })
      : businessRoot ? privateEquityWorldObjectiveSuccessCondition(objective) : defaultObjectiveSuccessCondition(objective);
  }
  if (!selectedAnalysis && !economicTarget && vertical.verticalKey === "private_equity" && businessRoot?.entityType === "pe_fund" && !options.outcomePack) {
    successCondition = resolveCommercialIntake(objective, successCondition, Boolean(options.successCondition));
  }
  if (mandateIntent) successCondition = economicSuccessCondition(objective, input.workInputId, mandateIntent, options.successCondition);
  else successCondition = guardEconomicSuccess(objective, successCondition);
  const documentWatch = monitoring && requestsDocumentWatch(objective);
  const fiscal = economicTarget?.period.kind === "next_fiscal"
    ? await (await import("./profit-records")).profitRecords(ctx, input.workId, input.workInputId, economicTarget).catch(() => null) : null;
  const acceptedEnd = fiscal ? new Date(fiscal.end) : economic?.period.endExclusive ? new Date(economic.period.endExclusive) : requestedDeadline(objective, acceptedInput.createdAt);
  // A finite controller authorization includes time for settlement. This
  // clock never supplies the (possibly still unknown) financial close.
  const deadlineAt = options.deadlineAt ?? (mandateIntent
    ? addMonths(acceptedInput.createdAt, mandateIntent.months ? mandateIntent.months + 3 : 36)
    : acceptedEnd)
    ?? new Date(acceptedInput.createdAt.getTime() + 7 * 86_400_000);
  // An initial wait costs two controller steps. Each revision consumes a wake,
  // a new plan and another wait. Reserve a weekly revision plus the next wait
  // within the standard 96-step grant and the 100-attempt ceiling.
  const watchWeeks = Math.ceil((deadlineAt.getTime() - acceptedInput.createdAt.getTime()) / (7 * 86_400_000));
  const watchWaits = documentWatch ? Math.min(32, Math.max(12, watchWeeks + 1)) : undefined;
  const interval = monitoring && vertical.verticalKey === "private_equity" ? recordReviewInterval(objective) : undefined;
  const readRounds = interval ? Math.ceil((deadlineAt.getTime() - acceptedInput.createdAt.getTime()) / interval) : 0;
  // Each cycle needs a query and a wait. Leave the node, cost and explicit
  // employee limits authoritative even when the requested cadence is finer.
  const scheduledReads = readRounds > 1 ? Math.min(24, readRounds) : 0;
  const needsScope = monitoring && vertical.verticalKey === "private_equity" && !businessRoot && !dealId;
  const loopClaim = await withTenant(ctx.tenantId, async (db) => {
    await lockTenantMaterialCutTx(db, ctx.tenantId);
    await db.execute(sql`SELECT id FROM ${works} WHERE ${works.id}=${input.workId} AND ${works.tenantId}=${ctx.tenantId} FOR NO KEY UPDATE`);
    // Handoff may have happened after intake. Do not create or resume an
    // Objective on a Work now owned by a different employee.
    if (humanOwner) await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, input.workId, humanOwner);
    const [currentWork] = await db.select().from(works).where(and(eq(works.tenantId, ctx.tenantId), eq(works.id, input.workId))).limit(1);
    const underwriting = options.underwritingObligationId
      ? await underwritingObligationTx(db, ctx.tenantId, options.underwritingObligationId, input.workId)
      : null;
    if (underwriting && (!["eligible", "paused"].includes(underwriting.status)
        || underwriting.definition.ownerId !== (ctx.employeeId ?? ctx.userId))) {
      throw new UnderwritingResponsibilityError(`Underwriting responsibility cannot start: ${underwriting.status}`, 409);
    }
    if (underwriting && (!options.outcomePack || options.outcomePack.mode !== "shadow"
        || options.outcomePack.packId !== "general_operator_objective" || options.maxActions !== 0
        || options.deadlineAt?.getTime() !== underwriting.obligation.deadlineAt.getTime())) {
      throw new Error("Underwriting responsibility requires its original read-only Outcome Pack contract");
    }
    const [latestInput] = await db.select({ id: workInputs.id }).from(workInputs)
      .where(currentWorkInputMatch(ctx.tenantId, input.workId));
    if (!currentWork || latestInput?.id !== input.workInputId) throw new Error("Objective input is no longer the active Work input");
    if (currentWork.status === "cancelled" || currentWork.status === "completed") {
      const [latestEvent] = await db.select({ eventType: workEvents.eventType, payload: workEvents.payload }).from(workEvents)
        .where(and(eq(workEvents.tenantId, ctx.tenantId), eq(workEvents.workId, input.workId)))
        .orderBy(desc(workEvents.seq))
        .limit(1);
      const payload = isRecord(latestEvent?.payload) ? latestEvent.payload : {};
      const explicitlyContinued = (latestEvent?.eventType === "input_received" || latestEvent?.eventType === "recovery_input_received")
        && payload.workInputId === input.workInputId;
      if (!explicitlyContinued) throw new Error(`Terminal Work cannot start an objective from ${currentWork.status} without a newer explicit input`);
    }
    if (currentWork.status === "failed") throw new Error("Failed Work must enter explicit recovery before starting an objective");
    const [existing] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, ctx.tenantId), eq(workObjectiveLoops.workId, input.workId))).limit(1);
    if (existing) {
      if (existing.objective !== objective && !input.duplicate) throw new Error("Work already owns a different objective; use redirect explicitly");
      if (canonicalJson(existing.successCondition) !== canonicalJson(successCondition) && !input.duplicate) throw new Error("Work already owns a different objective success condition; use redirect explicitly");
      if (options.outcomePack) {
        const [existingPack] = await db.select().from(outcomePackRuns).where(and(eq(outcomePackRuns.tenantId, ctx.tenantId), eq(outcomePackRuns.workId, input.workId))).limit(1);
        if (!existingPack || existingPack.underwritingObligationId !== (options.underwritingObligationId ?? null)
          || existingPack.packId !== options.outcomePack.packId || existingPack.packVersion !== options.outcomePack.packVersion
          || existingPack.mode !== options.outcomePack.mode || existingPack.certificationFingerprint !== options.outcomePack.certificationFingerprint) {
          throw new Error("Work is already bound to a different Outcome Pack contract");
        }
      }
      if (existing.state === "continue") {
        // A retry re-enters handleInstructionResult through the ordinary
        // understanding/routing trace before it reaches this idempotent branch.
        // Restore the durable objective invariant instead of leaving Work in
        // understanding after a successful objective has already been claimed.
        if (currentWork.status !== "executing" && !["completed", "cancelled", "failed", "recovery"].includes(currentWork.status)) {
          const [latestEvent] = await db.select({ maxSeq: sql<number>`coalesce(max(${workEvents.seq}), 0)::int` })
            .from(workEvents).where(eq(workEvents.workId, input.workId));
          await db.update(works).set({ status: "executing", executionModel: "objective", updatedAt: new Date() })
            .where(and(eq(works.tenantId, ctx.tenantId), eq(works.id, input.workId)));
          await db.insert(workEvents).values({
            tenantId: ctx.tenantId,
            workId: input.workId,
            seq: (latestEvent?.maxSeq ?? 0) + 1,
            eventType: "objective_replayed",
            fromStatus: currentWork.status,
            toStatus: "executing",
            payload: { objectiveLoopId: existing.id, duplicate: true },
          });
        }
        if (!options.deferInitialIteration && underwriting?.status !== "paused") await scheduleIterationTx(db, existing, new Date(), ctx.correlationId);
      }
      return { loop: existing, created: false } as const;
    }
    if (options.outcomePack) {
      const [setting] = await db.select().from(tenantOutcomePackSettings).where(and(
        eq(tenantOutcomePackSettings.tenantId, ctx.tenantId),
        eq(tenantOutcomePackSettings.packId, options.outcomePack.packId),
      )).limit(1);
      if (setting && !setting.enabled) throw new Error(`Outcome Pack ${options.outcomePack.packId} is disabled: ${setting.reason ?? "operator control"}`);
    }
    // IC preparation spans a grounded read, underwriting, case opening, and
    // human approval waits. Each continuation materializes its own PlanRevision
    // and bounded node attempts, so the generic twelve-step budget expires
    // before the second approval can be exercised.
    const missingVerifier = !options.deferInitialIteration && Boolean(standaloneCanonicalRead(successCondition)) &&
      !await completionCheckReady(ctx.tenantId, db);
    const blocked = needsScope || missingVerifier;
    const isIcPreparation = successCondition.criteria.some((criterion) => criterion.kind === "private_equity_ic_preparation");
    const [created] = await db.insert(workObjectiveLoops).values({
      tenantId: ctx.tenantId,
      workId: input.workId,
      objective,
      successCondition,
      state: blocked ? "blocked" : options.initialNativeWait && options.deferInitialIteration ? "waiting" : "continue",
      createdBy: ctx.employeeId ?? (/^[0-9a-f-]{36}$/i.test(ctx.userId) ? ctx.userId : null),
      initialChannel: options.channel ?? "text",
      maxEstimatedCostMicros: options.maxEstimatedCostMicros,
      maxSteps: options.maxSteps ?? (mandateIntent ? 96 : watchWaits ? 3 * watchWaits : scheduledReads ? Math.max(12, 4 * scheduledReads) : isIcPreparation ? 72 : 12),
      ...(watchWaits ? { maxWaits: watchWaits } : scheduledReads ? { maxWaits: Math.max(12, scheduledReads) } : {}),
      // An IC Objective reserves action attempts for underwriting, case opening,
      // memo/deck preparation, exact-version selection, recommendation, and
      // review. The reservation budget includes safe failed attempts, not just
      // verified business effects.
      maxActions: documentWatch || scheduledReads ? 0 : options.maxActions ?? (mandateIntent ? 0 : isIcPreparation ? 20 : 5),
      maxQueries: options.maxQueries ?? (isIcPreparation ? 16 : Math.max(12, scheduledReads)),
      maxPlannerFailures: options.maxPlannerFailures ?? 3,
      maxConsecutiveNoProgress: options.maxConsecutiveNoProgress ?? 3,
      deadlineAt,
      reason: needsScope ? MISSING_MONITOR_SCOPE : missingVerifier ? MISSING_COMPLETION_CHECK
        : economicTarget && !acceptedEnd ? "Reporting period unresolved. The controller deadline is a review checkpoint only."
        : "Objective accepted. Canonical inspection is next.",
      nextStep: needsScope ? "Use Redirect and enter the exact deal name or ID." : missingVerifier ? "Review verifier setup and continue the same Work." : "Inspect current canonical business state.",
    }).returning();
    if (!created) throw new Error("Unable to persist Work objective loop");
    if (mandateIntent) await acceptMandateTx(db, ctx, created, acceptedInput, businessRoot, mandateIntent);
    if (options.outcomePack) {
      await db.insert(outcomePackRuns).values({
        tenantId: ctx.tenantId,
        workId: input.workId,
        objectiveLoopId: created.id,
        underwritingObligationId: options.underwritingObligationId,
        packId: options.outcomePack.packId,
        packVersion: options.outcomePack.packVersion,
        mode: options.outcomePack.mode,
        certificationFingerprint: options.outcomePack.certificationFingerprint,
        objective: options.outcomePack.objective,
        input: underwriting ? { ...options.outcomePack.input, workInputId: input.workInputId } : options.outcomePack.input,
        subjectRefs: options.outcomePack.subjectRefs,
        successCondition: options.outcomePack.successCondition,
      });
    }
    const [latest] = await db.select({ maxSeq: sql<number>`coalesce(max(${workEvents.seq}), 0)::int` })
      .from(workEvents).where(eq(workEvents.workId, input.workId));
    await db.update(works).set({
      status: blocked ? "blocked" : "executing",
      updatedAt: new Date(),
      activeContext: options.activeContext
        ? { ...(isRecord(currentWork.activeContext) ? currentWork.activeContext : {}), ...(options.activeContext as Record<string, unknown>) }
        : currentWork.activeContext,
      executionModel: "objective",
    }).where(and(eq(works.tenantId, ctx.tenantId), eq(works.id, input.workId)));
    await db.insert(workEvents).values({
      tenantId: ctx.tenantId,
      workId: input.workId,
      seq: (latest?.maxSeq ?? 0) + 1,
      eventType: "objective_accepted",
      fromStatus: currentWork.status,
      toStatus: blocked ? "blocked" : "executing",
      payload: {
        objectiveLoopId: created.id,
        objective,
        ...(needsScope ? { readinessGap: "monitor_scope" } : missingVerifier ? { readinessGap: "check:objective_success" } : {}),
        successCondition: created.successCondition,
        budgets: { maxSteps: created.maxSteps, maxActions: created.maxActions, maxQueries: created.maxQueries },
      },
    });
    if (!blocked && !options.deferInitialIteration && underwriting?.status !== "paused") await scheduleIterationTx(db, created, new Date(), ctx.correlationId);
    return { loop: created, created: true } as const;
  });
  const loop = loopClaim.loop;
  const accepted = isRecord(loop.successCondition) && isRecord(loop.successCondition.economic) &&
    loop.successCondition.economic.kind === "independently_attributable" && loop.successCondition.economic.workInputId === input.workInputId;
  return { ...(accepted && { acceptedEconomicInput: true as const }),
    workId: input.workId, workInputId: input.workInputId, instructionId: input.instructionId, objectiveLoopId: loop.id, state: loop.state, duplicate: input.duplicate,
    ...(loop.state === "blocked" && (loop.reason === MISSING_COMPLETION_CHECK || loop.reason === MISSING_MONITOR_SCOPE) ? {readinessGap:loop.reason} : {}) };
}

/** P1 is a finite query implementation under the existing Objective controller.
 * Native input, principal and lineage are re-read; this never creates action,
 * resource or completion authority. Original loop counters/grants remain intact. */
export async function bindHarnessWorkObjective(params: {
  tenantId:string; principalId:string; workId:string; workInputId:string;
  instruction:string; programId:string; acceptanceDigest:string; deadlineAt:string;
  expectedStatus?:'TESTED'|'OBSERVED';
  institutionCompilerRequestId?:string;
}, nativeDb?:Db): Promise<{id:string;revision:number}> {
  const scoped=<T>(fn:(db:Db)=>Promise<T>)=>nativeDb?fn(nativeDb):withTenant(params.tenantId,fn);
  const condition = parseObjectiveSuccessCondition({version:1,statement:params.instruction,mode:"all",source:"explicit",criteria:[
    {kind:"canonical_query",request:{intent:"harness_program_v1",programId:params.programId,workId:params.workId},assertion:{path:["data","status"],operator:"eq",expected:params.expectedStatus??"TESTED"}},
    {kind:"canonical_query",request:{intent:"harness_program_v1",programId:params.programId,workId:params.workId},assertion:{path:["data","program","acceptanceDigest"],operator:"eq",expected:params.acceptanceDigest}},
  ]});
  const [existing] = await scoped(db=>db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.workId,params.workId))).limit(1));
  if (!existing) {
    const [nativeInput]=await scoped(db=>db.select({instructionId:workInputs.instructionId,instructionText:workInputs.instructionText})
      .from(workInputs).innerJoin(works,and(eq(works.tenantId,workInputs.tenantId),eq(works.id,workInputs.workId)))
      .where(and(eq(workInputs.tenantId,params.tenantId),eq(workInputs.workId,params.workId),
        eq(workInputs.id,params.workInputId),eq(works.createdBy,params.principalId))).limit(1));
    if(!nativeInput||nativeInput.instructionText!==params.instruction)throw Error("HARNESS_EXACT_NATIVE_WORK_INSTRUCTION_REQUIRED");
    const result=await startWorkObjective(params.instruction,{tenantId:params.tenantId,userId:params.principalId,employeeId:params.principalId,role:"owner"},{workId:params.workId,workInputId:params.workInputId,instructionId:nativeInput.instructionId,channel:"console",successCondition:condition,maxSteps:12,maxActions:0,maxQueries:12,deadlineAt:new Date(params.deadlineAt),deferInitialIteration:true,initialNativeWait:params.expectedStatus==='OBSERVED'});
    return {id:result.objectiveLoopId,revision:1};
  }
  return scoped(async db=>{
    await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.tenantId}=${params.tenantId} AND ${workObjectiveLoops.id}=${existing.id} FOR UPDATE`);
    const [loop]=await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,existing.id))).limit(1);
    const [actor]=await db.select({role:users.role,status:users.status}).from(users).where(and(eq(users.tenantId,params.tenantId),eq(users.id,params.principalId))).limit(1);
    const [input]=await db.select().from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
    const [event]=await db.select().from(workEvents).where(and(eq(workEvents.tenantId,params.tenantId),eq(workEvents.workId,params.workId),sql`${workEvents.eventType} IN ('input_received','recovery_input_received')`,sql`${workEvents.payload}->>'workInputId'=${params.workInputId}`)).limit(1);
    if(!loop||loop.createdBy!==params.principalId||actor?.status!=="active"||actor.role!=="owner"||input?.id!==params.workInputId||input.instructionText!==params.instruction)throw Error("HARNESS_OBJECTIVE_EXACT_PRINCIPAL_INPUT_REQUIRED");
    if(canonicalJson(loop.successCondition)===canonicalJson(condition)){
      if(params.expectedStatus!=='OBSERVED'||loop.state==='waiting')return {id:loop.id,revision:loop.revision};
      if(loop.state!=='continue')throw Error('X1_NATIVE_OBJECTIVE_EXISTING_STATE_REQUIRES_DECISION');
      // Existing/queued controllers must also yield ownership. Increment the
      // same loop revision to fence physical attempts; never refill counters.
      await db.update(workObjectiveSteps).set({phase:'finished',executionState:'superseded',
        iterationOutcome:'blocked',failure:{code:'X1_NATIVE_P1_DELIVERY_OWNER'},
        claimOwner:null,claimUntil:null,completedAt:new Date()}).where(and(
        eq(workObjectiveSteps.tenantId,params.tenantId),eq(workObjectiveSteps.objectiveLoopId,loop.id),
        sql`${workObjectiveSteps.completedAt} IS NULL`));
      const [waiting]=await db.update(workObjectiveLoops).set({state:'waiting',revision:loop.revision+1,
        leaseOwner:null,leaseUntil:null,nextRunAt:null,
        reason:'Native P1 owns frozen institution action delivery; await independent canonical observation.',
        updatedAt:new Date()}).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),
          eq(workObjectiveLoops.id,loop.id))).returning();
      return {id:loop.id,revision:waiting!.revision};
    }
    const old=parseObjectiveSuccessCondition(loop.successCondition);
    if(params.expectedStatus==='OBSERVED'&&params.institutionCompilerRequestId
      &&old.criteria.every(c=>c.kind==='canonical_query'&&c.request.intent==='harness_program_v1'
        &&c.request.workId===params.workId)&&loop.state!=='cancelled'){
      const [priorPlan]=await db.select().from(workPlanRevisions).where(and(
        eq(workPlanRevisions.tenantId,params.tenantId),eq(workPlanRevisions.workId,params.workId)))
        .orderBy(desc(workPlanRevisions.revision)).limit(1);
      if(!priorPlan||priorPlan.workInputId!==params.workInputId||priorPlan.objectiveLoopId!==loop.id)
        throw Error('X1_NATIVE_STANDING_OBJECTIVE_LINEAGE_REQUIRED');
      const continuation=await assertInstitutionPlanContinuationTx(db,{tenantId:params.tenantId,
        workId:params.workId,workInputId:params.workInputId,compilerRequestId:params.institutionCompilerRequestId,
        priorPlanRevisionId:priorPlan.id});
      const oldProgramIds=old.criteria.flatMap(c=>c.kind==='canonical_query'&&c.request.intent==='harness_program_v1'
        ?[c.request.programId]:[]);
      if(oldProgramIds.length!==old.criteria.length||oldProgramIds.some(id=>id!==continuation.priorProgramId))
        throw Error('X1_NATIVE_ORIGINAL_SUCCESS_BINDING_CHANGED');
      await db.update(workObjectiveSteps).set({phase:'finished',executionState:'superseded',iterationOutcome:'blocked',
        failure:{code:'X1_CHECKED_STANDING_PROGRAMME_REVISED',...continuation},claimOwner:null,claimUntil:null,
        completedAt:new Date()}).where(and(eq(workObjectiveSteps.tenantId,params.tenantId),
          eq(workObjectiveSteps.objectiveLoopId,loop.id),sql`${workObjectiveSteps.completedAt} IS NULL`));
      const [continued]=await db.update(workObjectiveLoops).set({successCondition:condition,state:'waiting',
        revision:loop.revision+1,successVerification:null,successVerifiedAt:null,completedAt:null,
        leaseOwner:null,leaseUntil:null,nextRunAt:null,reason:'Checked standing programme revision; original Objective envelope retained.',
        updatedAt:new Date()}).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,loop.id))).returning();
      await transitionWorkTx(db,params.tenantId,params.workId,'executing','institution_programme_continued',{
        ...continuation,objectiveLoopId:loop.id,revision:continued!.revision,
        previousSuccessCondition:loop.successCondition,previousSuccessVerification:loop.successVerification,
        priorPlanRevisionId:priorPlan.id,newProgramId:params.programId,
        countersAndDeadlineRetained:true,
      },{expectedWorkInputId:params.workInputId,institutionCompilerRequestId:params.institutionCompilerRequestId,finalOutcome:null});
      return {id:loop.id,revision:continued!.revision};
    }
    if(!old.criteria.every(c=>c.kind==="canonical_query"&&c.request.intent==="harness_program_v1"&&c.request.workId===params.workId)||!event||loop.state==="cancelled")throw Error("HARNESS_OBJECTIVE_NATIVE_CONTINUATION_UNAVAILABLE");
    await db.execute(sql`SELECT id FROM ${workPlanRevisions} WHERE ${workPlanRevisions.tenantId}=${params.tenantId} AND ${workPlanRevisions.workId}=${params.workId} AND ${workPlanRevisions.status}='active' FOR UPDATE`);
    const [latestPlan]=await db.select({workInputId:workPlanRevisions.workInputId}).from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId,params.tenantId),eq(workPlanRevisions.workId,params.workId))).orderBy(desc(workPlanRevisions.revision)).limit(1);
    if(!latestPlan||latestPlan.workInputId===params.workInputId)throw Error("HARNESS_OBJECTIVE_FRESH_NATIVE_INPUT_REQUIRED");
    await db.update(workObjectiveSteps).set({phase:"finished",executionState:"superseded",iterationOutcome:"blocked",failure:{code:"EXPLICIT_NATIVE_INPUT_CONTINUATION"},claimOwner:null,claimUntil:null,completedAt:new Date()}).where(and(eq(workObjectiveSteps.tenantId,params.tenantId),eq(workObjectiveSteps.objectiveLoopId,loop.id),sql`${workObjectiveSteps.completedAt} IS NULL`));
    const [updated]=await db.update(workObjectiveLoops).set({objective:params.instruction,successCondition:condition,state:params.expectedStatus==='OBSERVED'?"waiting":"continue",revision:loop.revision+1,successVerification:null,successVerifiedAt:null,completedAt:null,leaseOwner:null,leaseUntil:null,nextRunAt:null,reason:"Fresh native input selected a new finite programme; original Objective grants retained.",updatedAt:new Date()}).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,loop.id))).returning();
    await transitionWorkTx(db,params.tenantId,params.workId,"executing","harness_objective_continued",{objectiveLoopId:loop.id,revision:updated!.revision,workInputId:params.workInputId},{expectedWorkInputId:params.workInputId});
    return {id:loop.id,revision:updated!.revision};
  });
}

export function closingWorkGoalDigest(loop: Pick<typeof workObjectiveLoops.$inferSelect,
  "objective" | "successCondition" | "deadlineAt" | "maxSteps" | "maxActions" | "maxQueries"
  | "maxPlannerFailures" | "maxConsecutiveNoProgress" | "maxParallelNodes" | "maxNodeAttempts" | "maxWaits" | "maxEstimatedCostMicros">): string {
  return createHash("sha256").update(canonicalJson({
    objective: loop.objective, successCondition: parseObjectiveSuccessCondition(loop.successCondition),
    deadlineAt: loop.deadlineAt.toISOString(),
    grant: { maxSteps: loop.maxSteps, maxActions: loop.maxActions, maxQueries: loop.maxQueries,
      maxPlannerFailures: loop.maxPlannerFailures, maxConsecutiveNoProgress: loop.maxConsecutiveNoProgress,
      maxParallelNodes: loop.maxParallelNodes, maxNodeAttempts: loop.maxNodeAttempts, maxWaits: loop.maxWaits,
      maxEstimatedCostMicros: String(loop.maxEstimatedCostMicros) },
  })).digest("hex");
}

/** Existing owner client only. Admission and recovery cannot mint a replacement
 * input, narrower goal or larger grant for an already active full mandate. */
export async function assertClosingWorkContinuationTx(db: Db, params: {
  tenantId: string; principalId: string; workId: string; transactionId: string; specDigest: string;
  binding: ClosingWorkContinuation;
}) {
  await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE tenant_id=${params.tenantId}::uuid AND work_id=${params.workId}::uuid FOR UPDATE`);
  await db.execute(sql`SELECT id FROM ${works} WHERE tenant_id=${params.tenantId}::uuid AND id=${params.workId}::uuid FOR UPDATE`);
  const [work] = await db.select().from(works).where(and(eq(works.tenantId, params.tenantId), eq(works.id, params.workId))).limit(1);
  const [loop] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId))).limit(1);
  const [input] = await db.select().from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
  const [actor] = await db.select({ status: users.status, role: users.role }).from(users)
    .where(and(eq(users.tenantId, params.tenantId), eq(users.id, params.principalId))).limit(1);
  const anchor = await db.execute(sql`SELECT 1 FROM finnor_os.work_entity_links
    WHERE tenant_id=${params.tenantId}::uuid AND work_id=${params.workId}::uuid
      AND entity_type='pe_deal' AND entity_id=${params.transactionId} LIMIT 1`);
  if (!work || !loop || !input || actor?.status !== "active" || actor.role !== "owner"
      || (work.currentOwnerId ?? work.createdBy) !== params.principalId || loop.createdBy !== params.principalId
      || input.createdBy !== params.principalId || input.id !== params.binding.workInputId
      || loop.id !== params.binding.objectiveLoopId || loop.revision !== params.binding.objectiveRevision
      || input.instructionText !== loop.objective || closingWorkGoalDigest(loop) !== params.binding.objectiveDigest
      || ["completed", "failed", "cancelled"].includes(work.status)
      || ["completed", "blocked", "failed", "cancelled"].includes(loop.state)
      || loop.deadlineAt.getTime() <= Date.now() || !anchor.rows.length) {
    throw Error("CLOSING_ORIGINAL_FULL_WORK_BINDING_CHANGED_OR_UNAVAILABLE");
  }
  const condition = parseObjectiveSuccessCondition(loop.successCondition);
  const relevant = condition.criteria.filter(c => c.kind === "canonical_query"
    && c.request.intent === "closing_readiness" && c.request.dealId === params.transactionId);
  if (condition.mode !== "all" || !relevant.some(c => c.kind === "canonical_query"
      && c.assertion.path.join(".") === "verifiedClosing.status" && c.assertion.operator === "eq" && c.assertion.expected === "CLOSED")
      || relevant.some(c => c.kind === "canonical_query" && c.assertion.path.join(".") === "verifiedClosing.specDigest"
        && (c.assertion.operator !== "eq" || c.assertion.expected !== params.specDigest))) {
    throw Error("CLOSING_ORIGINAL_FULL_GOAL_DOES_NOT_REQUIRE_THIS_CLOSE");
  }
  return { workId: work.id, workInputId: input.id, instructionId: input.instructionId, loop };
}

/** Transactional native delivery after the producer's immutable result commits. */
export async function bindClosingWorkObjective(params: {
  tenantId: string; principalId: string; workId: string; workInputId: string;
  instruction: string; transactionId: string; specDigest: string; deadlineAt: string;
  maxSteps: number; maxActions: number;
  originalGoal?: ClosingWorkContinuation;
}): Promise<{ id: string; revision: number; deadlineAt: string }> {
  const originalGoal = params.originalGoal;
  if (originalGoal) return withTenant(params.tenantId, async db => {
    const { loop } = await assertClosingWorkContinuationTx(db, {
      ...params, binding: originalGoal,
    });
    const deadlineAt = new Date(Math.min(loop.deadlineAt.getTime(), Date.parse(params.deadlineAt))).toISOString();
    if (Date.parse(deadlineAt) <= Date.now()) throw Error("CLOSING_ORIGINAL_EPISODE_DEADLINE_EXPIRED");
    return { id: loop.id, revision: loop.revision, deadlineAt };
  });
  const condition = parseObjectiveSuccessCondition({
    version: 1, statement: params.instruction, mode: "all", source: "explicit", criteria: [
      { kind: "canonical_query", request: { intent: "closing_readiness", dealId: params.transactionId },
        assertion: { path: ["verifiedClosing", "status"], operator: "eq", expected: "CLOSED" } },
      { kind: "canonical_query", request: { intent: "closing_readiness", dealId: params.transactionId },
        assertion: { path: ["verifiedClosing", "specDigest"], operator: "eq", expected: params.specDigest } },
    ],
  });
  const [existing] = await withTenant(params.tenantId, db => db.select().from(workObjectiveLoops)
    .where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId))).limit(1));
  if (!existing) {
    const [originalInput] = await withTenant(params.tenantId, db => db.select().from(workInputs)
      .where(and(eq(workInputs.tenantId, params.tenantId), eq(workInputs.workId, params.workId),
        eq(workInputs.id, params.workInputId))).limit(1));
    if (!originalInput || originalInput.instructionText !== params.instruction
        || originalInput.createdBy !== params.principalId) throw Error("CLOSING_AUTHENTIC_NATIVE_HANDOFF_REQUIRED");
    const started = await startWorkObjective(params.instruction, {
      tenantId: params.tenantId, userId: params.principalId, employeeId: params.principalId, role: "owner",
    }, {
      workId: params.workId, workInputId: params.workInputId, instructionId: originalInput.instructionId,
      channel: "console", successCondition: condition,
      maxSteps: params.maxSteps, maxActions: params.maxActions, maxQueries: params.maxSteps,
      deadlineAt: new Date(params.deadlineAt), deferInitialIteration: true,
    });
    return { id: started.objectiveLoopId, revision: 1, deadlineAt: params.deadlineAt };
  }
  return withTenant(params.tenantId, async db => {
    await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE tenant_id=${params.tenantId}::uuid AND id=${existing.id}::uuid FOR UPDATE`);
    const [loop] = await db.select().from(workObjectiveLoops).where(eq(workObjectiveLoops.id, existing.id)).limit(1);
    const [input] = await db.select().from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
    const [plan] = await db.select({ workInputId: workPlanRevisions.workInputId }).from(workPlanRevisions)
      .where(and(eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.workId, params.workId)))
      .orderBy(desc(workPlanRevisions.revision)).limit(1);
    if (!loop || loop.createdBy !== params.principalId || loop.state === "cancelled"
        || input?.id !== params.workInputId || input.instructionText !== params.instruction) throw Error("CLOSING_AUTHENTIC_NATIVE_HANDOFF_REQUIRED");
    const deadlineAt = new Date(Math.min(loop.deadlineAt.getTime(), Date.parse(params.deadlineAt))).toISOString();
    if (Date.parse(deadlineAt) <= Date.now()) throw Error("CLOSING_ORIGINAL_EPISODE_DEADLINE_EXPIRED");
    if (canonicalJson(loop.successCondition) === canonicalJson(condition) && plan?.workInputId === params.workInputId) {
      if (["blocked", "failed"].includes(loop.state)) throw Error("CLOSING_EXPLICIT_NATIVE_CONTINUATION_REQUIRED");
      return { id: loop.id, revision: loop.revision, deadlineAt };
    }
    await db.update(workObjectiveSteps).set({
      phase: "finished", executionState: "superseded", iterationOutcome: "blocked",
      failure: { code: "AUTHENTIC_CLOSING_HANDOFF_OLD_ATTEMPTS_RETAINED" }, claimOwner: null, claimUntil: null, completedAt: new Date(),
    }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, loop.id), sql`${workObjectiveSteps.completedAt} IS NULL`));
    const [updated] = await db.update(workObjectiveLoops).set({
      objective: params.instruction, successCondition: condition, state: "continue", revision: loop.revision + 1,
      deadlineAt: new Date(deadlineAt), successVerification: null, successVerifiedAt: null, completedAt: null,
      leaseOwner: null, leaseUntil: null, nextRunAt: null, updatedAt: new Date(),
      reason: "Legally accepted closing handoff; all original counters, grants and prior attempts retained.",
    }).where(eq(workObjectiveLoops.id, loop.id)).returning();
    await transitionWorkTx(db, params.tenantId, params.workId, "executing", "closing_objective_continued",
      { objectiveLoopId: loop.id, revision: updated!.revision, workInputId: params.workInputId },
      { expectedWorkInputId: params.workInputId });
    return { id: loop.id, revision: updated!.revision, deadlineAt };
  });
}

/** Every independent check and retained read consumes the original native Work
 * query/step allowance. Stop/expiry never creates a fresh recovery allowance. */
export class ClosingReadBudgetFenceError extends Error {
  constructor(public readonly observation: {
    responsibilityOnly: boolean;
    predicates: { missingLoop: boolean; queriesExhausted: boolean; stepsExhausted: boolean; deadlineExpired: boolean; stateFenced: boolean };
    loop: { id: string; revision: number; state: string; queryCount: number; maxQueries: number; stepCount: number; maxSteps: number; deadlineAt: string } | null;
  }) { super("CLOSING_ORIGINAL_NATIVE_READ_BUDGET_EXHAUSTED_OR_FENCED"); }
}
export async function reserveClosingReadBudget(params: {
  tenantId: string; workId: string; programmeId: string; inputId: string; responsibilityOnly: boolean;
}) {
  return withTenant(params.tenantId, async db => {
    await lockTenantMaterialCutTx(db, params.tenantId);
    await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE tenant_id=${params.tenantId}::uuid AND work_id=${params.workId}::uuid FOR UPDATE`);
    const [loop] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId))).limit(1);
    const predicates = { missingLoop: !loop, queriesExhausted: !!loop && loop.queryCount >= loop.maxQueries,
      stepsExhausted: !!loop && loop.stepCount >= loop.maxSteps,
      deadlineExpired: !!loop && loop.deadlineAt.getTime() <= Date.now(),
      stateFenced: !!loop && ["blocked", "failed", "cancelled"].includes(loop.state) };
    if (!loop || predicates.queriesExhausted || predicates.stepsExhausted
        || !params.responsibilityOnly && (predicates.deadlineExpired || predicates.stateFenced)) {
      throw new ClosingReadBudgetFenceError({ responsibilityOnly: params.responsibilityOnly, predicates,
        loop: loop ? { id: loop.id, revision: loop.revision, state: loop.state,
          queryCount: loop.queryCount, maxQueries: loop.maxQueries, stepCount: loop.stepCount,
          maxSteps: loop.maxSteps, deadlineAt: loop.deadlineAt.toISOString() } : null });
    }
    const [step] = await db.insert(workObjectiveSteps).values({
      tenantId: params.tenantId, workId: params.workId, objectiveLoopId: loop.id,
      stepNumber: loop.stepCount + 1, objectiveRevision: loop.revision,
      idempotencyKey: `v3-read:${params.programmeId}:${loop.queryCount + 1}`,
      phase: "observing", decisionKind: "query", decision: {
        kind: "closing_independent_check", programmeId: params.programmeId,
        workInputId: params.inputId, responsibilityOnly: params.responsibilityOnly,
        newMutationAuthorityGranted: false,
      },
      executionRole: "controller", executionState: "running",
      budgetReservationKind: "query", budgetReservedAt: new Date(),
      decisionReason: "Independent closing observation under the original finite Work budget.",
    }).returning();
    await db.update(workObjectiveLoops).set({ stepCount: loop.stepCount + 1, queryCount: loop.queryCount + 1, updatedAt: new Date() })
      .where(eq(workObjectiveLoops.id, loop.id));
    return step!.id;
  });
}

export async function finishClosingReadBudget(tenantId: string, stepId: string, observation: Record<string, unknown>, failed = false) {
  await withTenant(tenantId, db => db.update(workObjectiveSteps).set({
    phase: "finished", executionState: failed ? "failed" : "completed",
    iterationOutcome: failed ? "blocked" : "continue", observation,
    completedAt: new Date(),
  }).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, stepId), sql`${workObjectiveSteps.completedAt} IS NULL`)));
}

export async function finishClosingChildBudget(tenantId: string, actionId: string, independentlyVerifiedEvidenceVersionId?: string) {
  await withTenant(tenantId, async db => {
    const result = await db.execute(sql`SELECT a.objective_step_id,a.action_type,a.status,e.status effect_status
      FROM finnor_os.domain_actions a LEFT JOIN finnor_os.business_effects e ON e.tenant_id=a.tenant_id AND e.id=a.business_effect_id
      WHERE a.tenant_id=${tenantId}::uuid AND a.id=${actionId}::uuid`);
    const a = result.rows[0] as { objective_step_id: string; action_type: string; status: string; effect_status?: string } | undefined;
    if (!a?.objective_step_id || a.status !== "completed" || a.effect_status !== "verified"
        || isClosingProviderAction(a.action_type) && !independentlyVerifiedEvidenceVersionId) return;
    await db.update(workObjectiveSteps).set({
      phase: "finished", executionState: "completed", iterationOutcome: "continue",
      observation: { actionId, independentlyVerifiedEvidenceVersionId: independentlyVerifiedEvidenceVersionId ?? null,
        originalCountersRetained: true }, completedAt: new Date(),
    }).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, a.objective_step_id),
      eq(workObjectiveSteps.domainActionId, actionId), sql`${workObjectiveSteps.completedAt} IS NULL`));
  });
}

/** Reserve an exact V3 child against the existing original Work controller. A
 * duplicate delivery cannot get a new action/step grant. S5 remains separate. */
export async function reserveClosingChildBudget(params: {
  tenantId: string; workId: string; inputId: string; programmeId: string; nodeKey: string;
  actionType: string; payload: Record<string, unknown>; planRevisionId: string; planNodeId: string;
}) {
  return withTenant(params.tenantId, async db => {
    await lockTenantMaterialCutTx(db, params.tenantId);
    const [loop] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId))).limit(1);
    if (!loop) throw Error("CLOSING_ORIGINAL_WORK_CONTROLLER_REQUIRED");
    const [input] = await db.select({ id: workInputs.id }).from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
    if (input?.id !== params.inputId) throw Error("CLOSING_ORIGINAL_NATIVE_CHILD_BUDGET_EXHAUSTED_OR_CHANGED");
    const reservation = await reserveObjectiveActionTx(db, {
      tenantId: params.tenantId, workId: params.workId, objectiveLoopId: loop.id,
      key: `v3:${params.programmeId}:${params.nodeKey}`,
      decision: { kind: "action", actionType: params.actionType, payload: params.payload, programmeId: params.programmeId, nodeKey: params.nodeKey },
      decisionReason: "Exact child of the original accepted closing programme; no new authority or S5 budget.",
      planRevisionId: params.planRevisionId, planNodeId: params.planNodeId,
    });
    if (!reservation) throw Error("CLOSING_ORIGINAL_NATIVE_CHILD_BUDGET_EXHAUSTED_OR_CHANGED");
    return reservation;
  });
}

export async function schedulePreparedHarnessObjectiveTx(db:Db,params:{tenantId:string;workId:string;planRevisionId:string}):Promise<void>{
  const [plan]=await db.select({objectiveLoopId:workPlanRevisions.objectiveLoopId,status:workPlanRevisions.status,workInputId:workPlanRevisions.workInputId}).from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId,params.tenantId),eq(workPlanRevisions.workId,params.workId),eq(workPlanRevisions.id,params.planRevisionId))).limit(1);
  if(!plan?.objectiveLoopId||plan.status!=="active")throw Error("HARNESS_NATIVE_ACTIVE_OBJECTIVE_PLAN_REQUIRED");
  await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.tenantId}=${params.tenantId} AND ${workObjectiveLoops.id}=${plan.objectiveLoopId} FOR NO KEY UPDATE`);
  let [loop]=await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,plan.objectiveLoopId))).limit(1);
  if(loop?.state==='waiting'){
    const ready=await db.execute(sql`SELECT p.id FROM finnor_os.p1_requests p
      JOIN finnor_os.work_plan_revisions r ON r.tenant_id=p.tenant_id AND r.id=p.plan_revision_id
      WHERE p.tenant_id=${params.tenantId}::uuid AND p.work_id=${params.workId}::uuid
        AND p.plan_revision_id=${params.planRevisionId}::uuid AND p.status='OBSERVED'
        AND p.request->>'kind'='institution_responsibility_v1'
        AND r.objective_loop_id=${loop.id}::uuid AND NOT EXISTS
          (SELECT 1 FROM jsonb_array_elements(r.plan_graph->'nodes') n WHERE n->>'kind'='action')`);
    if(ready.rows.length!==1)throw Error('X1_NATIVE_OBJECTIVE_INDEPENDENT_COMPLETION_REQUIRED');
    await db.execute(sql`SELECT id FROM ${works} WHERE ${works.tenantId}=${params.tenantId} AND ${works.id}=${params.workId} FOR NO KEY UPDATE`);
    const [work]=await db.select({status:works.status}).from(works).where(and(
      eq(works.tenantId,params.tenantId),eq(works.id,params.workId))).limit(1);
    if(!work||!['waiting','executing'].includes(work.status))throw Error('X1_NATIVE_OBJECTIVE_WORK_FENCED');
    await transitionWorkTx(db,params.tenantId,params.workId,'executing','harness_observation_ready',{
      objectiveLoopId:loop.id,planRevisionId:params.planRevisionId,
      reason:'P1 independently observed the original duties; resume native goal verification.',
    },{expectedStatus:work.status,expectedWorkInputId:plan.workInputId});
    [loop]=await db.update(workObjectiveLoops).set({state:'continue',revision:loop.revision+1,
      reason:'P1 canonical duties independently observed; verify the original Work goal.',updatedAt:new Date()})
      .where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,loop.id),eq(workObjectiveLoops.state,'waiting'))).returning();
  }
  if(!loop||loop.state!=="continue")throw Error("HARNESS_NATIVE_OBJECTIVE_FENCED");
  await scheduleIterationTx(db,loop,new Date());
}

/** Resume only an already selected Y4 analytical goal after recipient import
 * and a typed native consumer. Scheduling is not a completion observation. */
export async function schedulePreparedConfidentialObjectiveTx(db:Db,params:{
 tenantId:string;workId:string;planRevisionId:string;computationId:string;definitionDigest:string;
}):Promise<void>{
 const [plan]=await db.select().from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId,params.tenantId),
  eq(workPlanRevisions.workId,params.workId),eq(workPlanRevisions.id,params.planRevisionId))).limit(1);
 if(!plan?.objectiveLoopId||plan.status!=='active')throw Error('Y4_NATIVE_ACTIVE_OBJECTIVE_PLAN_REQUIRED');
 await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.tenantId}=${params.tenantId}
  AND ${workObjectiveLoops.id}=${plan.objectiveLoopId} FOR NO KEY UPDATE`);
 let [loop]=await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),
  eq(workObjectiveLoops.id,plan.objectiveLoopId))).limit(1);
 if(!loop||!['waiting','continue'].includes(loop.state)||loop.deadlineAt.getTime()<=Date.now())
  throw Error('Y4_NATIVE_ORIGINAL_OBJECTIVE_FENCED');
 const condition=parseObjectiveSuccessCondition(loop.successCondition);
 if(condition.mode!=='all'||!condition.criteria.every(c=>c.kind==='canonical_query'
  &&c.request.intent==='confidential_economic_computation_v1'&&c.request.workId===params.workId)
  ||!condition.criteria.some(c=>c.kind==='canonical_query'&&c.assertion.path.join('.')==='data.definitionDigest'
   &&c.assertion.operator==='eq'&&c.assertion.expected===params.definitionDigest))
  throw Error('Y4_NATIVE_ORIGINAL_SUCCESS_CONDITION_CHANGED');
 const ready=await db.execute(sql`SELECT q.id FROM finnor_os.y4_computations q
  WHERE q.tenant_id=${params.tenantId}::uuid AND q.id=${params.computationId}::uuid
   AND q.work_id=${params.workId}::uuid AND q.work_input_id=${plan.workInputId}::uuid
   AND q.principal_id=${loop.createdBy}::uuid AND q.status='COMPUTED'
   AND q.request->'function'->'workRevisionRef'->>'id'=${params.planRevisionId}
   AND EXISTS(SELECT 1 FROM finnor_os.y4_releases r WHERE r.tenant_id=q.tenant_id
    AND r.computation_id=q.id AND r.principal_id=q.principal_id)
   AND EXISTS(SELECT 1 FROM finnor_os.y4_events e WHERE e.tenant_id=q.tenant_id
    AND e.computation_id=q.id AND e.actor_id=q.principal_id AND e.kind='NATIVE_UNDERWRITING_CONSUMED')`);
 if(ready.rows.length!==1)throw Error('Y4_NATIVE_TYPED_RECIPIENT_OBSERVATION_REQUIRED');
 if(loop.state==='waiting'){
  await transitionWorkTx(db,params.tenantId,params.workId,'executing','confidential_observation_ready',
   {computationId:params.computationId,planRevisionId:plan.id,metadataOnly:true},{expectedWorkInputId:plan.workInputId!});
  [loop]=await db.update(workObjectiveLoops).set({state:'continue',revision:loop.revision+1,
   reason:'Recipient-authorized derived computation is ready for the original canonical goal check.',updatedAt:new Date()})
   .where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,loop.id),
    eq(workObjectiveLoops.state,'waiting'))).returning();
 }
 if(!loop)throw Error('Y4_NATIVE_OBJECTIVE_FENCED');
 await scheduleIterationTx(db,loop,new Date());
}

/** Schedule original-goal observation only after durable, doubly guarded native readback. */
export async function schedulePreparedExecutionProofObjectiveTx(db:Db,params:{
 tenantId:string;workId:string;planRevisionId:string;sessionId:string;definitionDigest:string;
 capsuleDigest:string;resultDigest:string;useId:string;
}):Promise<void>{
 const [plan]=await db.select().from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId,params.tenantId),
  eq(workPlanRevisions.workId,params.workId),eq(workPlanRevisions.id,params.planRevisionId))).limit(1);
 if(!plan?.objectiveLoopId||plan.status!=='active'||!plan.workInputId)throw Error('Z4_NATIVE_ACTIVE_OBJECTIVE_PLAN_REQUIRED');
 await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.tenantId}=${params.tenantId}
  AND ${workObjectiveLoops.id}=${plan.objectiveLoopId} FOR NO KEY UPDATE`);
 let [loop]=await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),
  eq(workObjectiveLoops.id,plan.objectiveLoopId))).limit(1);
 const deadline=(plan.constraintSet as {deadlineAt?:unknown})?.deadlineAt;
 if(!loop||loop.workId!==params.workId||!loop.createdBy||!['waiting','continue'].includes(loop.state)||
  loop.deadlineAt.getTime()<=Date.now()||typeof deadline!=='string'||Date.parse(deadline)!==loop.deadlineAt.getTime())
  throw Error('Z4_NATIVE_ORIGINAL_OBJECTIVE_FENCED');
 const condition=parseObjectiveSuccessCondition(loop.successCondition);
 if(condition.mode!=='all'||condition.criteria.length!==3||!condition.criteria.every(c=>c.kind==='canonical_query'
  &&c.request.intent==='execution_proof_capsule_v1'&&c.request.workId===params.workId)||
  !Object.entries({status:'CHECKED',definitionDigest:params.definitionDigest,nativeOwnerConsumed:true}).every(([key,expected])=>
   condition.criteria.some(c=>c.kind==='canonical_query'&&c.assertion.path.join('.')==='data.'+key&&
    c.assertion.operator==='eq'&&c.assertion.expected===expected)))throw Error('Z4_NATIVE_ORIGINAL_SUCCESS_CONDITION_CHANGED');
 const ready=await db.execute(sql`SELECT j.id FROM finnor_os.jobs j
  JOIN finnor_os.work_inputs i ON i.tenant_id=j.tenant_id AND i.work_id=${params.workId}::uuid AND i.id=${plan.workInputId}::uuid
  WHERE j.tenant_id=${params.tenantId}::uuid AND j.id=${params.sessionId}::uuid AND j.type='prove_exact_execution_v1'
   AND j.payload->>'tenantId'=${params.tenantId} AND j.payload->>'principalId'=${loop.createdBy}
   AND j.payload->>'sessionId'=${params.sessionId} AND j.payload->>'workId'=${params.workId}
   AND j.payload->>'workInputId'=${plan.workInputId} AND j.payload->'workRevisionRef'->>'id'=${params.planRevisionId}
   AND j.payload->>'definitionDigest'=${params.definitionDigest}
   AND j.payload->'z4'->>'schema'='finnor.z4.job.v1'
   AND j.payload->'z4'->>'sessionId'=${params.sessionId} AND j.payload->'z4'->>'principalId'=${loop.createdBy}
   AND j.payload->'z4'->>'status'='CHECKED' AND j.payload->'z4'->>'capsuleDigest'=${params.capsuleDigest}
   AND j.payload->'z4'->'delivery'->>'state'='ACKNOWLEDGED'
   AND j.payload->'z4'->'delivery'->>'capsuleDigest'=${params.capsuleDigest}
   AND j.payload->'z4'->'delivery'->>'resultDigest'=${params.resultDigest}
   AND j.payload->'z4'->'delivery'->>'useId'=${params.useId}
   AND j.payload->'z4'->'delivery'->'acks' @> '["BEFORE","AFTER"]'::jsonb
   AND i.created_by=${loop.createdBy}::uuid
   AND i.context_snapshot->>'executionProofAcceptedRequestDigest'=${params.definitionDigest}
   AND NOT EXISTS(SELECT 1 FROM finnor_os.work_inputs n WHERE n.tenant_id=i.tenant_id AND n.work_id=i.work_id
    AND (n.created_at,n.id)>(i.created_at,i.id))`);
 if(ready.rows.length!==1)throw Error('Z4_NATIVE_TYPED_OWNER_OBSERVATION_REQUIRED');
 if(loop.state==='waiting'){
  await transitionWorkTx(db,params.tenantId,params.workId,'executing','execution_proof_observation_ready',
   {sessionId:params.sessionId,planRevisionId:plan.id,metadataOnly:true},{expectedWorkInputId:plan.workInputId});
  [loop]=await db.update(workObjectiveLoops).set({state:'continue',revision:loop.revision+1,
   reason:'Native owner independently consumed the exact history guard; verify the original canonical goal.',updatedAt:new Date()})
   .where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.id,loop.id),
    eq(workObjectiveLoops.state,'waiting'))).returning();
 }
 if(!loop)throw Error('Z4_NATIVE_OBJECTIVE_FENCED');
 await scheduleIterationTx(db,loop,new Date());
}

export async function workExecutionContext(tenantId: string, workId: string): Promise<{ ctx: TenantContext; work: typeof works.$inferSelect } | null> {
  return withTenant(tenantId, async (db) => {
    const [work] = await db.select().from(works).where(and(eq(works.tenantId, tenantId), eq(works.id, workId))).limit(1);
    if (!work) throw new Error("Objective Work not found");
    const responsibleEmployeeId = work.currentOwnerId ?? work.createdBy;
    const [employee] = responsibleEmployeeId ? await db.select({ id: users.id, role: users.role }).from(users).where(and(
      eq(users.tenantId, tenantId), eq(users.id, responsibleEmployeeId), eq(users.status, "active"), eq(users.role, "owner"),
    )).limit(1) : [];
    // A missing, suspended or demoted employee cannot inherit system credentials.
    if (responsibleEmployeeId && !employee) return null;
    return {
      work,
      ctx: employee
        ? { tenantId, userId: employee.id, employeeId: employee.id, role: "owner", correlationId: workId }
        : { tenantId, userId: "system:objective-loop", role: "owner", correlationId: workId },
    };
  });
}

const deadlineReason = "Objective deadline expired before another safe step could begin.";

function objectiveClock() {
  return sql`greatest(clock_timestamp(), ${new Date().toISOString()}::timestamptz)`;
}

async function expireObjectiveTx(db: Db, tenantId: string, loopId: string, workId: string) {
  await lockTenantMaterialCutTx(db, tenantId);
  const now = new Date();
  const [expired] = await db.update(workObjectiveLoops).set({
    state: "failed", reason: deadlineReason, nextRunAt: null, nextStep: null,
    leaseOwner: null, leaseUntil: null, completedAt: now, updatedAt: now,
  }).where(and(
    eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loopId), eq(workObjectiveLoops.workId, workId),
    inArray(workObjectiveLoops.state, ["continue", "waiting", "awaiting_approval"]),
    sql`${workObjectiveLoops.deadlineAt} <= ${objectiveClock()}`,
  )).returning();
  if (!expired) return;
  // Do not leave routing open after the Work has stopped. This shares the
  // material cut with event ingestion. Existing evidence and claims survive.
  await db.update(workEventWaits).set({ status: "cancelled", cancelledAt: now, updatedAt: now }).where(and(
    eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.workId, workId),
    eq(workEventWaits.objectiveLoopId, loopId), eq(workEventWaits.status, "waiting"),
  ));
  await db.update(outcomePackRuns).set({ status: "failed", completedAt: now, updatedAt: now })
    .where(and(eq(outcomePackRuns.tenantId, tenantId), eq(outcomePackRuns.objectiveLoopId, loopId)));
  await db.update(workforceAssignments).set({
    state: "cancelled", completedAt: now, leaseOwner: null, leaseUntil: null,
    failure: { code: "OBJECTIVE_TERMINAL", objectiveState: "failed" }, updatedAt: now,
  }).where(and(eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.workId, workId),
    eq(workforceAssignments.objectiveLoopId, loopId), eq(workforceAssignments.state, "queued")));
  await transitionWorkTx(db, tenantId, workId, "failed", "objective_iteration_finished",
    { objectiveLoopId: loopId, outcome: "failed", reason: deadlineReason },
    { failure: { kind: "objective", objectiveLoopId: loopId, reason: deadlineReason, detail: { deadlineAt: expired.deadlineAt.toISOString() } } });
  return expired;
}

async function claimStep(tenantId: string, loopId: string, leaseOwner: string, expectedRevision?: number, expectedStepNumber?: number, controllerOnly = false, workforceRecoveryAssignmentId?: string, expectedWorkId?: string) {
  return withTenant(tenantId, async (db) => {
    await lockTenantMaterialCutTx(db, tenantId);
    await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.id}=${loopId} AND ${workObjectiveLoops.tenantId}=${tenantId} FOR NO KEY UPDATE`);
    const [loop] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loopId))).limit(1);
    if (!loop || expectedWorkId && expectedWorkId !== loop.workId) throw new Error("Objective loop not found");
    const mission = isRecord(loop.successCondition) && Boolean(loop.successCondition.economic);
    if (["blocked", "completed", "failed", "cancelled"].includes(loop.state)) return { loop, step: null, terminal: true } as const;
    // Recheck after lock contention, including nested financial node claims.
    if (new Date() >= loop.deadlineAt) {
      const expired = await expireObjectiveTx(db, tenantId, loop.id, loop.workId);
      return { loop: expired ?? loop, step: null, terminal: true } as const;
    }
    if (mission && loop.state === "waiting" && loop.nextRunAt && loop.nextRunAt > new Date())
      return { loop, step: null, terminal: true } as const;
    // A duplicate completed-node wake cannot create a controller that steals
    // the persisted lease from another inline financial node still in flight.
    if (economicReadAcceptanceRequests(loop.successCondition) && loop.leaseUntil && loop.leaseUntil > new Date()
        && loop.leaseOwner !== leaseOwner) return { loop, step: null, terminal: true } as const;
    // Periodic recovery and already queued deliveries cannot race P1's frozen
    // obligation IDs. The observation-only handoff above is the native wake.
    if(loop.state==='waiting'){
      const condition=parseObjectiveSuccessCondition(loop.successCondition);
      if(condition.criteria.some(c=>c.kind==='canonical_query'&&c.request.intent==='harness_program_v1'
        &&c.assertion.path.join('.')==='data.status'&&c.assertion.expected==='OBSERVED'))
        return {loop,step:null,terminal:true} as const;
    }
    if (expectedRevision !== undefined && expectedRevision !== loop.revision) return { loop, step: null, terminal: true } as const;
    const underwriting = await underwritingAttemptTx(db, tenantId, loop.id, loop.workId);
    if (underwriting && underwriting.status !== "eligible") {
      if (underwriting.status === "paused") return { loop, step: null, terminal: true } as const;
      const reason = `Underwriting responsibility is ${underwriting.status}; no work was dispatched.`;
      const [blocked] = await db.update(workObjectiveLoops).set({ state: "blocked", reason, updatedAt: new Date() })
        .where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loop.id))).returning();
      await db.update(outcomePackRuns).set({ status: "blocked", blockedReason: reason, updatedAt: new Date() })
        .where(and(eq(outcomePackRuns.tenantId, tenantId), eq(outcomePackRuns.id, underwriting.pack.id)));
      await transitionWorkTx(db, tenantId, loop.workId, "blocked", "objective_iteration_finished",
        { objectiveLoopId: loop.id, outcome: "blocked", reason });
      return { loop: blocked!, step: null, terminal: true } as const;
    }
    const [unfinished] = await db.select().from(workObjectiveSteps).where(and(
      eq(workObjectiveSteps.tenantId, tenantId),
      eq(workObjectiveSteps.objectiveLoopId, loop.id),
      sql`${workObjectiveSteps.completedAt} IS NULL`,
      expectedStepNumber !== undefined
        ? eq(workObjectiveSteps.stepNumber, expectedStepNumber)
        : sql`(${workObjectiveSteps.executionRole} IS NULL OR ${workObjectiveSteps.executionRole}='controller')`,
      // An event wake's expected number may have become a reserved node since
      // enqueue. Only its exact assignment delivery may claim that node.
      controllerOnly && !workforceRecoveryAssignmentId ? sql`(${workObjectiveSteps.executionRole} IS NULL OR ${workObjectiveSteps.executionRole}='controller')` : undefined,
    )).orderBy(desc(workObjectiveSteps.stepNumber)).limit(1);
    if (expectedStepNumber !== undefined && ((unfinished && unfinished.stepNumber !== expectedStepNumber) || (!unfinished && loop.stepCount >= expectedStepNumber))) {
      return { loop, step: null, terminal: true } as const;
    }
    const leaseUntil = new Date(Date.now() + 30_000);
    if (unfinished) {
      if (unfinished.executionRole === "node") {
        if (controllerOnly) {
          // Only an explicit recovery delivery may prepare a successor for a
          // terminal physical owner. Ordinary event wakes cannot steal nodes.
          const [recoveryOwner] = workforceRecoveryAssignmentId ? await db.select({ id: workforceAssignments.id }).from(workforceAssignments).where(and(
            eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.id, workforceRecoveryAssignmentId),
            eq(workforceAssignments.objectiveLoopId, loop.id), eq(workforceAssignments.objectiveStepId, unfinished.id),
            eq(workforceAssignments.workId, loop.workId), inArray(workforceAssignments.state, ["failed", "reassigned"]),
          )).limit(1) : [];
          if (!recoveryOwner) return { loop, step: null, terminal: true } as const;
        }
        if (unfinished.objectiveRevision !== loop.revision || !unfinished.planRevisionId || !unfinished.planNodeId) return { loop, step: null, terminal: true } as const;
        const [activePlan] = await db.select().from(workPlanRevisions).where(and(
          eq(workPlanRevisions.tenantId, tenantId), eq(workPlanRevisions.id, unfinished.planRevisionId),
        )).limit(1);
        const proof = isRecord(activePlan?.completionProof) ? activePlan.completionProof : null;
        const completedReadCheck = activePlan?.status === "completed" && economicReadAcceptanceRequests(loop.successCondition)
          && proof?.verified === true && proof.successConditionHash === planningHash(loop.successCondition)
          && graphFromPersistence(activePlan.planGraph).nodes.some(node => node.id === unfinished.planNodeId && node.kind === "check")
          && !(await db.select({ id: workPlanRevisions.id }).from(workPlanRevisions).where(and(
            eq(workPlanRevisions.tenantId, tenantId), eq(workPlanRevisions.workId, loop.workId), eq(workPlanRevisions.status, "active"))).limit(1)).length;
        if (!activePlan || activePlan.status !== "active" && !completedReadCheck
            || ["cancelled", "superseded", "completed", "failed", "reconciliation_required"].includes(unfinished.executionState ?? "")) return { loop, step: null, terminal: true } as const;
        if (unfinished.claimUntil && unfinished.claimUntil > new Date() && unfinished.claimOwner !== leaseOwner) return { loop, step: null, terminal: true } as const;
        const [claimedStep] = await db.update(workObjectiveSteps).set({
          executionState: "claimed", claimOwner: leaseOwner, claimUntil: leaseUntil,
          claimedAt: sql`coalesce(${workObjectiveSteps.claimedAt}, now())`,
        }).where(and(
          eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, unfinished.id),
          eq(workObjectiveSteps.objectiveRevision, loop.revision), sql`${workObjectiveSteps.completedAt} IS NULL`,
          sql`(${workObjectiveSteps.claimUntil} IS NULL OR ${workObjectiveSteps.claimUntil} <= now() OR ${workObjectiveSteps.claimOwner}=${leaseOwner})`,
        )).returning();
        if (!claimedStep) return { loop, step: null, terminal: true } as const;
        if (economicReadAcceptanceRequests(loop.successCondition)) {
          const [leased] = await db.update(workObjectiveLoops).set({ leaseOwner, leaseUntil, updatedAt: new Date() })
            .where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loop.id),
              eq(workObjectiveLoops.revision, loop.revision))).returning();
          if (!leased) throw new Error("The native private read loop lost its current lease.");
          return { loop: leased, step: claimedStep, terminal: false } as const;
        }
        return { loop: { ...loop, leaseOwner, leaseUntil }, step: claimedStep, terminal: false } as const;
      }
      if (loop.leaseUntil && loop.leaseUntil > new Date() && loop.leaseOwner !== leaseOwner) return { loop, step: null, terminal: true } as const;
      const [leased] = await db.update(workObjectiveLoops).set({ leaseOwner, leaseUntil, updatedAt: new Date() }).where(eq(workObjectiveLoops.id, loop.id)).returning();
      return { loop: leased!, step: unfinished, terminal: false } as const;
    }
    if (mission && (await transactionClient(db).query(`SELECT 1 FROM finnor_os.work_objective_steps
      WHERE tenant_id=$1 AND objective_loop_id=$2 AND objective_revision=$3 AND execution_role='node'
        AND completed_at IS NULL AND execution_state IN ('scheduled','claimed','running') LIMIT 1`,
        [tenantId,loopId,loop.revision])).rowCount) return { loop, step: null, terminal: true } as const;
    const stepNumber = loop.stepCount + 1;
    if (expectedStepNumber !== undefined && stepNumber !== expectedStepNumber) return { loop, step: null, terminal: true } as const;
    if (mission && stepNumber > loop.maxSteps) {
      const [held] = await db.update(workObjectiveLoops).set({ state: "blocked", nextRunAt: null,
        reason: "Controller step budget exhausted. The original mandate remains open.", updatedAt: new Date() })
        .where(and(eq(workObjectiveLoops.tenantId,tenantId),eq(workObjectiveLoops.id,loop.id))).returning();
      await transitionWorkTx(db, tenantId, loop.workId, "blocked", "objective_iteration_finished",
        { objectiveLoopId: loop.id, outcome: "blocked", reason: held!.reason });
      return { loop: held!, step: null, terminal: true } as const;
    }
    // Reserve one bounded share of the controller allowance at first claim.
    // This is a ceiling held against future turns, never a booked expense.
    // The unfinished-step takeover above reuses the same reservation.
    const allocation = mission ? Math.floor((loop.maxEstimatedCostMicros - loop.reservedEstimatedCostMicros)
      / Math.max(1, loop.maxSteps - loop.stepCount)) : 0;
    const [step] = await db.insert(workObjectiveSteps).values({
      tenantId,
      objectiveLoopId: loop.id,
      workId: loop.workId,
      stepNumber,
      ...(mission ? { budgetReservationKind: "check" as const, budgetReservedAt: new Date(),
        estimatedCostReservationMicros: allocation } : {}),
      idempotencyKey: `revision:${loop.revision}:step:${stepNumber}`,
      phase: "inspecting",
      objectiveRevision: loop.revision,
      attemptNumber: 1,
      executionRole: "controller",
      executionState: "running",
    }).returning();
    if (!step) throw new Error("Unable to persist objective iteration");
    const [updated] = await db.update(workObjectiveLoops).set({ stepCount: stepNumber, state: "continue", nextRunAt: null, leaseOwner, leaseUntil, updatedAt: new Date(),
      ...(mission ? { reservedEstimatedCostMicros: loop.reservedEstimatedCostMicros + allocation } : {}) }).where(eq(workObjectiveLoops.id, loop.id)).returning();
    return { loop: updated!, step, terminal: false } as const;
  });
}

async function releaseLease(tenantId: string, loopId: string, leaseOwner: string): Promise<void> {
  await withTenant(tenantId, async (db) => {
    await db.update(workObjectiveLoops).set({ leaseOwner: null, leaseUntil: null, updatedAt: new Date() }).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loopId), eq(workObjectiveLoops.leaseOwner, leaseOwner)));
    await db.update(workObjectiveSteps).set({ executionState: "scheduled", claimOwner: null, claimUntil: null }).where(and(
      eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.objectiveLoopId, loopId), eq(workObjectiveSteps.claimOwner, leaseOwner),
      inArray(workObjectiveSteps.executionState, ["claimed", "running"]), sql`${workObjectiveSteps.completedAt} IS NULL`,
    ));
  });
}

async function currentIterationState(tenantId: string, loopId: string, stepId: string, revision: number, leaseOwner: string): Promise<{ current: boolean; state: ObjectiveIterationOutcome }> {
  return withTenant(tenantId, db => currentIterationStateTx(db, tenantId, loopId, stepId, revision, leaseOwner));
}

async function currentIterationStateTx(db: Db, tenantId: string, loopId: string, stepId: string, revision: number, leaseOwner: string) {
  const [loop] = await db.select({ state: workObjectiveLoops.state, revision: workObjectiveLoops.revision, leaseOwner: workObjectiveLoops.leaseOwner }).from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loopId))).limit(1);
  const [step] = await db.select({ completedAt: workObjectiveSteps.completedAt, executionRole: workObjectiveSteps.executionRole, objectiveRevision: workObjectiveSteps.objectiveRevision, claimOwner: workObjectiveSteps.claimOwner, claimUntil: workObjectiveSteps.claimUntil, planRevisionId: workObjectiveSteps.planRevisionId }).from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, stepId))).limit(1);
  if (!loop) throw new Error("Objective loop disappeared while checking its iteration lease");
  const planCurrent = !step?.planRevisionId || Boolean((await db.select({ id: workPlanRevisions.id }).from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId, tenantId), eq(workPlanRevisions.id, step.planRevisionId), eq(workPlanRevisions.status, "active"))).limit(1))[0]);
  const ownershipCurrent = step?.executionRole === "node"
    ? step.objectiveRevision === revision && step.claimOwner === leaseOwner && Boolean(step.claimUntil && step.claimUntil > new Date())
    : loop.leaseOwner === leaseOwner;
  return { current: Boolean(step) && loop.revision === revision && ownershipCurrent && planCurrent && !step?.completedAt && !["blocked", "completed", "failed", "cancelled"].includes(loop.state), state: loop.state };
}

// Serialize a response (including a provider error) against redirect, retry,
// interrupt and cancellation. The generation check and its writes must share
// the material cut. An earlier attempt can finish its own audit record only.
async function lockIterationTx(db: Db, loop: typeof workObjectiveLoops.$inferSelect, stepId: string, owner: string) {
  await lockTenantMaterialCutTx(db, loop.tenantId);
  await db.execute(sql`SELECT id FROM ${workObjectiveLoops}
    WHERE ${workObjectiveLoops.tenantId}=${loop.tenantId} AND ${workObjectiveLoops.id}=${loop.id} FOR NO KEY UPDATE`);
  return currentIterationStateTx(db, loop.tenantId, loop.id, stepId, loop.revision, owner);
}

async function recordIterationFailure(loop: typeof workObjectiveLoops.$inferSelect, stepId: string, owner: string,
  failure: Record<string, unknown>, attempt?: number) {
  const { tenantId, workId } = loop;
  return withTenant(tenantId, async db => {
    const check = await lockIterationTx(db, loop, stepId, owner);
    if (!check.current) return { kind: "superseded", state: check.state } as const;
    const inspection = attempt === undefined;
    const [updated] = await db.update(workObjectiveLoops).set({
      plannerFailureCount: sql`${workObjectiveLoops.plannerFailureCount} + 1`,
      reason: (inspection ? "Canonical inspection failed: " : "") + String(failure.message),
      updatedAt: new Date(),
    }).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loop.id))).returning();
    if (!updated) throw new Error("Objective disappeared during recovery");
    await db.update(workObjectiveSteps).set({ phase: inspection ? "inspecting" : "deciding", failure })
      .where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, stepId)));
    if (updated.plannerFailureCount >= loop.maxPlannerFailures) return { kind: "exhausted" } as const;
    await transitionWorkTx(db, tenantId, workId, "recovery",
      inspection ? "objective_inspection_failed" : "objective_planner_attempt_failed",
      { objectiveLoopId: loop.id, objectiveStepId: stepId, ...(inspection ? {} : { attempt }), failure });
    return { kind: "retry" } as const;
  });
}

async function inspectCanonicalState(tenantId: string, workId: string, loop: typeof workObjectiveLoops.$inferSelect, step: typeof workObjectiveSteps.$inferSelect, ctx: TenantContext): Promise<{ inspection: ObjectiveInspection; inspectionHash: string }> {
  if (economicReadAcceptanceRequests(loop.successCondition)) {
    const original = await originalEconomicObjectiveContext(tenantId, workId, loop.id);
    if (ctx.userId !== original.ctx.userId) throw new Error("Original financial read principal is unavailable.");
    const rows = await withTenant(tenantId, async db => {
      const queries = await db.select({ id: workQueryExecutions.id, intent: workQueryExecutions.intent, status: workQueryExecutions.status })
        .from(workQueryExecutions).where(and(eq(workQueryExecutions.tenantId, tenantId), eq(workQueryExecutions.workId, workId)))
        .orderBy(asc(workQueryExecutions.startedAt), asc(workQueryExecutions.id)).limit(MAX_HIGH_EGRESS_ROWS + 1);
      const prior = await db.select({ stepNumber: workObjectiveSteps.stepNumber, queryExecutionId: workObjectiveSteps.queryExecutionId,
        outcome: workObjectiveSteps.iterationOutcome, executionState: workObjectiveSteps.executionState })
        .from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.objectiveLoopId, loop.id)))
        .orderBy(desc(workObjectiveSteps.stepNumber)).limit(8);
      if (queries.length > MAX_HIGH_EGRESS_ROWS) throw new Error("Financial Objective query history exceeded its finite inspection bound.");
      return { queries, prior };
    });
    const inspection: ObjectiveInspection = {
      inspectedAt: new Date().toISOString(),
      work: { id: workId, status: original.work.status, businessRoot: null, activeContext: null, workInputId: original.input.id },
      objective: { id: loop.id, revision: loop.revision, state: loop.state, successCondition: loop.successCondition,
        stepCount: loop.stepCount, actionCount: loop.actionCount, queryCount: loop.queryCount,
        maxSteps: loop.maxSteps, maxActions: loop.maxActions, maxQueries: loop.maxQueries, deadlineAt: loop.deadlineAt.toISOString() },
      companyGraph: { entities: [], relations: [] },
      businessState: { kind: "private_economic_query_references", queryExecutionIds: rows.queries.map(row => row.id) },
      executionAccess: {}, computerRuns: [], delegations: [], acknowledgementRequests: [],
      eventWake: null, eventWaits: [], integrationEvents: [], queryExecutions: rows.queries,
      actions: [], businessEffects: [], operations: [], receipts: [], priorIterations: rows.prior,
      inspectionAuthority: { businessState: null, companyContext: null },
    };
    return { inspection, inspectionHash: hash(inspection) };
  }
  const aggregate = await readWorkObjectiveInspection(tenantId, workId, step.id);
  if (!aggregate) throw new Error("Objective Work aggregate not found");
  const work = aggregate.work;
  const vertical = await resolveTenantVertical(tenantId);
  const input = await latestWorkInput(tenantId, workId);
  const context = OperatingInteractionContextSchema.safeParse(input?.contextSnapshot ?? work.activeContext);
  let businessRoot = context.success ? await validateInteractionBusinessScope(ctx, context.data) : null;
  let businessRequest: OperationalQueryRequest;
  const success = parseObjectiveSuccessCondition(loop.successCondition);
  if (success.economic) {
    const head = await withTenant(tenantId, db => mandateHeadTx(transactionClient(db),tenantId,workId));
    const scope = head?.current.mandate.root;
    if (!scope || head?.current.ownerId !== ctx.userId || head.current.generation !== loop.revision ||
        (businessRoot && planningHash(businessRoot) !== planningHash(scope)))
      throw new StandaloneReadScopeError("The original mandate scope must be confirmed before another read.");
    businessRoot = scope;
  }
  const harnessOnly = success.criteria.every(c=>c.kind==="canonical_query"
    &&(c.request.intent==="harness_program_v1"||c.request.intent==="confidential_economic_computation_v1"||c.request.intent==="execution_proof_capsule_v1")&&c.request.workId===workId);
  const harnessRequest = harnessOnly && success.criteria[0]?.kind==="canonical_query" ? success.criteria[0].request : null;
  const standaloneRead = standaloneCanonicalRead(success);
  if (standaloneRead) {
    businessRequest = standaloneRead.request;
    const exactReference = explicitStandaloneReadDeal(loop.objective);
    if (exactReference) {
      const resolution = await resolvePrivateEquityDealReference(tenantId, loop.objective, { userId: ctx.userId, exactReference });
      if (resolution.status !== "resolved" || !("dealId" in businessRequest) || resolution.dealId !== businessRequest.dealId) {
        throw new StandaloneReadScopeError();
      }
    }
  } else if (process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED === "1" && analysisRequest(loop.objective) &&
      context.success && context.data.selectedEntities.length === 1 && effectiveInteractionTargets(context.data)[0]?.entityType === "document") {
    // The analysis uses the selected record, never an inferred deal. The
    // reader separately checks the exact content head and both query grants.
    businessRequest = { intent: "work_list", recordId: workId };
  } else if (profitTarget(loop.objective) && !businessRoot) {
    businessRequest = { intent: "work_list", recordId: workId };
  } else if (harnessRequest) {
    // Analytical programme objectives have a registered current owner reader;
    // a deal-free company objective is never treated as IC readiness.
    businessRequest=harnessRequest;
  } else if (vertical.verticalKey === "private_equity") {
    if (businessRoot && (success.economic || businessRoot.entityType !== "pe_deal")) {
      businessRequest = { intent: "pe_world_state", root: businessRoot };
    } else {
      const resolution = businessRoot?.entityType === "pe_deal" ? { status: "resolved" as const, dealId: businessRoot.entityId, matchedBy: "work" as const }
        : await resolvePrivateEquityDealReference(tenantId, loop.objective, { workId, userId: ctx.userId });
      if (resolution.status !== "resolved" || (resolution.matchedBy === "only_active_deal" && requestsMonitoring(loop.objective))) {
        throw new StandaloneReadScopeError("Select the deal or fund to monitor and continue this Work. Monitoring has not started.");
      }
      businessRoot = { entityType: "pe_deal", entityId: resolution.dealId };
      businessRequest = { intent: "closing_readiness", dealId: resolution.dealId };
    }
  } else {
    businessRequest = { intent: "work_list", recordId: workId };
  }
  const businessAuthority = await evaluateAuthority(ctx, queryAuthorityRequest(businessRequest, workId));
  if (businessAuthority.outcome !== "allowed") throw new Error(`Authority denied canonical objective inspection: ${businessAuthority.reasonCode}`);
  const harnessInput = harnessRequest ? await withTenant(tenantId,async db=>{
    const [input]=await db.select({id:workInputs.id}).from(workInputs).where(currentWorkInputMatch(tenantId, workId));
    if(!input)throw Error("HARNESS_NATIVE_INSPECTION_INPUT_REQUIRED");return input.id;
  }):undefined;
  const businessState = await executeTenantOperationalQuery(tenantId, businessRequest, {
    workId,
    userId: ctx.userId,
    employeeId: ctx.employeeId,
    ...(success.economic ? { workInputId: success.economic.workInputId } : harnessRequest ? {workInputId:harnessInput}:{}),
    executionKey: `objective:${loop.id}:revision:${loop.revision}:step:${step.stepNumber}:inspect:business-state`,
  });
  const privateEquityIcBasis = businessRequest.intent === "closing_readiness"
    ? await inspectPrivateEquityIcBasis(tenantId, businessRequest.dealId, workId) : undefined;
  const actorId = ctx.employeeId ?? (/^[0-9a-f-]{36}$/i.test(ctx.userId) ? ctx.userId : null);
  const [identityAccess, computerConfig, computerRunRows, delegationRows, acknowledgementRows, eventWake] = await Promise.all([
    actorId ? listAvailableIdentityAccess(tenantId, actorId) : Promise.resolve({ communicationIdentities: [], applicationAccounts: [], authProfiles: [] }),
    withTenant(tenantId, async (db) => {
      const [row] = await db.select({ computerConfig: tenantSettings.computerConfig }).from(tenantSettings).where(eq(tenantSettings.tenantId, tenantId)).limit(1);
      const config = isRecord(row?.computerConfig) ? row.computerConfig : {};
      return { enabled: config.enabled === true, provider: typeof config.provider === "string" ? config.provider : null };
    }),
    withTenant(tenantId, (db) => db.select({
      id: computerRuns.id,
      domainActionId: computerRuns.domainActionId,
      status: computerRuns.status,
      mode: computerRuns.mode,
      application: computerRuns.application,
      authProfileRef: computerRuns.authProfileRef,
      task: computerRuns.task,
      target: computerRuns.target,
      result: computerRuns.result,
      failureCode: computerRuns.failureCode,
      blockReason: computerRuns.blockReason,
      createdAt: computerRuns.createdAt,
      finishedAt: computerRuns.finishedAt,
      sessionReleasedAt: computerRuns.sessionReleasedAt,
    }).from(computerRuns).where(and(eq(computerRuns.tenantId, tenantId), eq(computerRuns.workId, workId))).orderBy(asc(computerRuns.createdAt))),
    withTenant(tenantId, (db) => db.select({
      id: delegations.id,
      domainActionId: delegations.domainActionId,
      taskId: delegations.taskId,
      targetType: delegations.targetType,
      targetId: delegations.targetId,
      status: delegations.status,
      acknowledgementDeadline: delegations.acknowledgementDeadline,
      completionDeadline: delegations.completionDeadline,
      acknowledgedAt: delegations.acknowledgedAt,
      acceptedAt: delegations.acceptedAt,
      completedAt: delegations.completedAt,
      updatedAt: delegations.updatedAt,
    }).from(delegations).where(and(eq(delegations.tenantId, tenantId), eq(delegations.workId, workId))).orderBy(asc(delegations.createdAt))),
    withTenant(tenantId, (db) => db.select({
      id: acknowledgementRequests.id,
      domainActionId: acknowledgementRequests.domainActionId,
      delegationId: acknowledgementRequests.delegationId,
      taskId: acknowledgementRequests.taskId,
      recipientType: acknowledgementRequests.recipientType,
      recipientId: acknowledgementRequests.recipientId,
      status: acknowledgementRequests.status,
      deadline: acknowledgementRequests.deadline,
      acknowledgedAt: acknowledgementRequests.acknowledgedAt,
      declinedAt: acknowledgementRequests.declinedAt,
      updatedAt: acknowledgementRequests.updatedAt,
    }).from(acknowledgementRequests).where(and(eq(acknowledgementRequests.tenantId, tenantId), eq(acknowledgementRequests.workId, workId))).orderBy(asc(acknowledgementRequests.createdAt))),
    objectiveWakeContext(tenantId, loop.id),
  ]);
  const runIds = computerRunRows.map((run) => run.id);
  const computerEvidence = runIds.length === 0 ? [] : await withTenant(tenantId, (db) => db.select({
    id: computerArtifacts.id,
    runId: computerArtifacts.runId,
    kind: computerArtifacts.kind,
    mimeType: computerArtifacts.mimeType,
    sizeBytes: computerArtifacts.sizeBytes,
    sha256: computerArtifacts.sha256,
    metadata: computerArtifacts.metadata,
    createdAt: computerArtifacts.createdAt,
  }).from(computerArtifacts).where(and(eq(computerArtifacts.tenantId, tenantId), inArray(computerArtifacts.runId, runIds))).orderBy(asc(computerArtifacts.createdAt)));
  const computerRunInspection = computerRunRows.map((run) => ({
    ...run,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    sessionReleasedAt: run.sessionReleasedAt?.toISOString() ?? null,
    evidence: computerEvidence.filter((artifact) => artifact.runId === run.id).map((artifact) => ({
      ...artifact,
      createdAt: artifact.createdAt.toISOString(),
    })),
  }));
  const actions = aggregate.actions.map((action) => ({
    id: action.id, actionType: action.actionType, status: action.status, summary: action.summary, payload: bounded(action.payload, 8_000), objectiveStepId: action.objectiveStepId, businessEffectId: action.businessEffectId,
  }));
  const actionIds = aggregate.actionIds;
  const effectRows = actionIds.length === 0 ? [] : await withTenant(tenantId, (db) => db.select({
    id: businessEffects.id,
    domainActionId: businessEffects.domainActionId,
    status: businessEffects.status,
    effect: businessEffects.effect,
    verification: businessEffects.verification,
    observedResult: businessEffects.observedResult,
    observedAt: businessEffects.observedAt,
  }).from(businessEffects).where(and(eq(businessEffects.tenantId, tenantId), inArray(businessEffects.domainActionId, actionIds))).orderBy(asc(businessEffects.createdAt)));
  const operations = aggregate.operations.map((operation) => ({
    id: operation.id, domainActionId: operation.domainActionId, operationType: operation.operationType, status: operation.status,
    targetCount: operation.targetCount, pendingCount: operation.pendingCount, runningCount: operation.runningCount,
    succeededCount: operation.succeededCount, failedCount: operation.failedCount, retryCount: operation.retryCount,
    finalOutcome: bounded(operation.finalOutcome, 8_000), failure: bounded(operation.failure, 8_000),
  }));
  const receipts = aggregate.receipts.map((receipt) => ({
    id: receipt.id, domainActionId: receipt.domainActionId, operationId: receipt.operationId, objective: receipt.objective,
    actualResult: bounded(receipt.actualResult, 8_000), failure: bounded(receipt.failure, 8_000), finalizedAt: receipt.finalizedAt ? new Date(receipt.finalizedAt) : null,
  }));
  const inspection: ObjectiveInspection = {
    inspectedAt: new Date().toISOString(),
    work: { id: workId, status: work.status, activeContext: context.success ? context.data : work.activeContext, businessRoot,
      ...((analysisRequest(loop.objective) || profitTarget(loop.objective)) && input ? { workInputId:input.id } : {}) },
    objective: {
      id: loop.id, text: loop.objective, state: loop.state, revision: loop.revision,
      successCondition: loop.successCondition,
      successVerification: loop.successVerification,
      budget: {
        stepCount: loop.stepCount, maxSteps: loop.maxSteps, actionCount: loop.actionCount, maxActions: loop.maxActions,
        queryCount: loop.queryCount, maxQueries: loop.maxQueries, plannerFailureCount: loop.plannerFailureCount,
        maxPlannerFailures: loop.maxPlannerFailures, consecutiveNoProgress: loop.consecutiveNoProgress,
        maxConsecutiveNoProgress: loop.maxConsecutiveNoProgress, deadlineAt: loop.deadlineAt.toISOString(),
      },
    },
    companyGraph: { entityLinks: aggregate.entityLinks.map(link => ({ ...link, createdAt: new Date(link.createdAt) })) },
    executionAccess: { identityAccess, computerTask: computerConfig },
    computerRuns: computerRunInspection,
    delegations: delegationRows.map((row) => ({
      ...row,
      acknowledgementDeadline: row.acknowledgementDeadline?.toISOString() ?? null,
      completionDeadline: row.completionDeadline?.toISOString() ?? null,
      acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
      acceptedAt: row.acceptedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    })),
    acknowledgementRequests: acknowledgementRows.map((row) => ({
      ...row,
      deadline: row.deadline?.toISOString() ?? null,
      acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
      declinedAt: row.declinedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    })),
    eventWake: bounded(eventWake, 24_000),
    eventWaits: aggregate.eventWaits.map((wait) => ({
      id: wait.id, objectiveStepId: wait.objectiveStepId, status: wait.status, expectedEventType: wait.expectedEventType,
      matchedEventId: wait.matchedEventId, conditionSummary: wait.conditionSummary,
      deadlineAt: wait.deadlineAt ? new Date(wait.deadlineAt).toISOString() : null,
    })),
    integrationEvents: aggregate.integrationEvents.map((event) => ({
      id: event.id, eventType: event.eventType, status: event.status, source: event.source,
      workId: event.workId, occurredAt: new Date(event.occurredAt).toISOString(),
      trustClass: event.trustClass,
    })),
    queryExecutions: aggregate.queryExecutions.map((query) => ({
      id: query.id, intent: query.intent, status: query.status, workInputId: query.workInputId,
    })),
    businessState: boundedInspection(businessState, 40_000),
    ...(privateEquityIcBasis ? { privateEquityIcBasis: boundedInspection(privateEquityIcBasis, 16_000) } : {}),
    actions,
    // The immutable EffectSet and full verifier receipt stay in their own
    // canonical tables. Carry the fields needed to reason about this Work's
    // progress and resource identity; copying every before/delta/observed blob
    // into every later Objective inspection grows past its durable JSON limit.
    businessEffects: effectRows.map((effect) => {
      const effectSet = isRecord(effect.effect) ? effect.effect : {};
      const verification = isRecord(effect.verification) ? effect.verification : {};
      return {
        id: effect.id,
        domainActionId: effect.domainActionId,
        status: effect.status,
        effect: {
          id: effectSet.id,
          source: effectSet.source,
          targets: effectSet.targets,
          expected: effectSet.expected,
          operation: effectSet.operation,
          semanticHash: effectSet.semanticHash,
          delta: bounded(effectSet.delta, 1_000),
          before: bounded(effectSet.before, 1_000),
        },
        verification: { state: verification.state, basis: verification.basis, checkedAt: verification.checkedAt },
        observedAt: effect.observedAt?.toISOString() ?? null,
        observedResult: bounded(effect.observedResult, 4_000),
      };
    }),
    operations,
    receipts,
    priorIterations: aggregate.priorIterations.map((item) => ({
      ...item, observation: bounded(redactEconomicReadPayload(item.observation), 8_000),
    })),
    inspectionAuthority: { businessState: businessAuthority.id, companyContext: null },
  };
  return { inspection, inspectionHash: hash(inspection) };
}

function unresolvedEffect(inspection: Pick<ObjectiveInspection, "actions" | "operations" | "computerRuns">): {
  outcome: "awaiting_approval" | "waiting";
  reason: string;
  waitFor: z.infer<typeof WaitForSchema>;
} | null {
  const actions = inspection.actions as Array<{ id: string; status: string }>;
  const operations = inspection.operations as Array<{ status: string }>;
  const browserRuns = inspection.computerRuns as Array<{ id: string; status: string }>;
  const pending = actions.find((action) => action.status === "pending"
    || action.status === "needs_human_review"
    || action.status === "blocked_integration_unavailable");
  if (pending) {
    return {
      outcome: "awaiting_approval",
      reason: pending.status === "blocked_integration_unavailable"
        ? "A known pre-effect provider failure is durably paused for an explicit retry or escalation decision."
        : "A consequential action is durably paused at the approval boundary.",
      waitFor: { eventType: "action.state_changed", domainActionId: pending.id },
    };
  }
  const browserRun = browserRuns.find((run) => !["succeeded", "blocked", "failed", "timed_out", "cancelled"].includes(run.status));
  if (browserRun) {
    return { outcome: "waiting", reason: "A governed computer run is still producing its verifiable result.", waitFor: { eventType: "computer.run.terminal", computerRunId: browserRun.id } };
  }
  const running = actions.find((action) => action.status === "approved" || action.status === "executing");
  if (running || operations.some((operation) => ["queued", "running", "awaiting_approval"].includes(operation.status))) {
    if (!running) return null;
    return { outcome: "waiting", reason: "A prior typed action or durable operation is still producing its real result.", waitFor: { eventType: "action.state_changed", domainActionId: running.id } };
  }
  return null;
}

async function beginPlannerAttempt(tenantId: string, loopId: string, stepId: string, inspectionHash: string) {
  return withTenant(tenantId, async (db) => {
    const [latest] = await db.select({ count: sql<number>`count(*)::int` }).from(workObjectivePlannerAttempts).where(and(eq(workObjectivePlannerAttempts.tenantId, tenantId), eq(workObjectivePlannerAttempts.objectiveStepId, stepId)));
    const [attempt] = await db.insert(workObjectivePlannerAttempts).values({
      tenantId, objectiveLoopId: loopId, objectiveStepId: stepId, attempt: (latest?.count ?? 0) + 1, status: "planning", inspectionHash,
    }).returning();
    if (!attempt) throw new Error("Unable to persist objective planner attempt");
    await db.update(workObjectiveSteps).set({ phase: "deciding", inspectionHash, failure: null }).where(eq(workObjectiveSteps.id, stepId));
    return attempt;
  });
}

async function finishPlannerAttempt(tenantId: string, attemptId: string, status: "succeeded" | "failed" | "timed_out", provider: string | undefined, decision?: ObjectiveDecision, failure?: Record<string, unknown>): Promise<void> {
  await withTenant(tenantId, (db) => db.update(workObjectivePlannerAttempts).set({
    status, provider: provider ?? null, decision: decision ?? null, failure: failure ?? null, completedAt: new Date(),
  }).where(and(eq(workObjectivePlannerAttempts.tenantId, tenantId), eq(workObjectivePlannerAttempts.id, attemptId))));
}

function recoveryKind(decision: ObjectiveDecision | undefined): "retry" | "replan" | "recover" | "compensate" | "escalate" | "block" | null {
  if (!decision) return null;
  if (decision.kind === "block") return "block";
  if (decision.kind === "query" || decision.kind === "action" || decision.kind === "wait") return decision.recoveryMode ?? null;
  return null;
}

async function deriveVerificationResultTx(db: Db, params: {
  tenantId: string;
  step: typeof workObjectiveSteps.$inferSelect;
  queryExecutionId?: string | null;
  domainActionId?: string | null;
  successVerification?: ObjectiveSuccessVerification;
  criterionVerification?: ObjectiveSuccessCriterionResult;
  failure?: unknown;
}): Promise<{ result: VerificationResult | null; authorityDecisionId: string | null }> {
  const planRevisionId = params.step.planRevisionId;
  const planNodeId = params.step.planNodeId;
  const attemptNumber = params.step.attemptNumber ?? 1;
  if (!planRevisionId || !planNodeId) return { result: null, authorityDecisionId: null };
  const establishedAt = new Date().toISOString();
  if (params.successVerification) {
    const state = params.successVerification.state === "verified" ? "verified" : "inconclusive";
    return {
      result: buildVerificationResult({
        state,
        planRevisionId,
        planNodeId,
        attemptNumber,
        subject: { kind: "objective", id: params.step.objectiveLoopId },
        observationRefs: [],
        verifier: { kind: "objective_condition", rule: "accepted_objective_success_condition_v1" },
        establishedAt,
        evidence: params.successVerification,
      }),
      authorityDecisionId: null,
    };
  }
  if (params.criterionVerification) {
    const criterion = params.criterionVerification;
    return {
      result: buildVerificationResult({
        state: criterion.satisfied ? "verified" : "inconclusive",
        planRevisionId, planNodeId, attemptNumber,
        subject: { kind: "objective", id: params.step.objectiveLoopId },
        observationRefs: criterion.evidenceRefs ?? [],
        verifier: { kind: "objective_condition", rule: "accepted_objective_query_criterion_v1" },
        establishedAt, evidence: criterion,
      }),
      authorityDecisionId: null,
    };
  }
  const queryExecutionId = params.queryExecutionId ?? params.step.queryExecutionId;
  if (queryExecutionId) {
    return {
      result: buildVerificationResult({
        state: params.failure ? "inconclusive" : "verified",
        planRevisionId,
        planNodeId,
        attemptNumber,
        subject: { kind: "query", id: queryExecutionId },
        observationRefs: [{ type: "work_query_execution", id: queryExecutionId }],
        verifier: { kind: "deterministic_rule", rule: "operational_query_terminal_receipt_v1" },
        establishedAt,
        evidence: { failure: params.failure ?? null },
      }),
      authorityDecisionId: null,
    };
  }
  const domainActionId = params.domainActionId ?? params.step.domainActionId;
  if (!domainActionId) return { result: null, authorityDecisionId: null };
  const [[action], [effect], receiptRows, [plan]] = await Promise.all([
    db.select({ authorityDecisionId: domainActions.authorityDecisionId, status: domainActions.status }).from(domainActions).where(and(
      eq(domainActions.tenantId, params.tenantId), eq(domainActions.id, domainActionId),
    )).limit(1),
    db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, params.tenantId), eq(businessEffects.domainActionId, domainActionId))).limit(1),
    db.select({ id: decisionReceipts.id, finalizedAt: decisionReceipts.finalizedAt }).from(decisionReceipts).where(and(
      eq(decisionReceipts.tenantId, params.tenantId), eq(decisionReceipts.domainActionId, domainActionId),
    )),
    db.select({ planGraph: workPlanRevisions.planGraph }).from(workPlanRevisions).where(and(
      eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.id, planRevisionId),
    )).limit(1),
  ]);
  const planNode = plan ? graphFromPersistence(plan.planGraph).nodes.find((node) => node.id === planNodeId) : null;
  const receiptVerified = planNode?.observation.source === "decision_receipt" && receiptRows.some((receipt) => receipt.finalizedAt);
  const state: VerificationResult["state"] = receiptVerified || effect?.status === "verified" ? "verified"
    : effect?.status === "divergent" ? "divergent"
      : "inconclusive";
  return {
    result: buildVerificationResult({
      state,
      planRevisionId,
      planNodeId,
      attemptNumber,
      subject: { kind: "action", id: domainActionId, ...(effect ? { businessEffectId: effect.id } : {}) },
      observationRefs: [
        ...(effect ? [{ type: "business_effect", id: effect.id }] : []),
        ...receiptRows.map((receipt) => ({ type: "decision_receipt", id: receipt.id })),
      ],
      verifier: receiptVerified
        ? { kind: "deterministic_rule", rule: "finalized_decision_receipt_v1" }
        : { kind: effect ? "provider_readback" : "deterministic_rule", rule: "business_effect_verification_v1" },
      establishedAt,
      evidence: { actionStatus: action?.status ?? null, effectStatus: effect?.status ?? null, effectVerification: effect?.verification ?? null },
    }),
    authorityDecisionId: action?.authorityDecisionId ?? null,
  };
}

type FinishStandingDelivery = (client: ReturnType<typeof transactionClient>, assignmentId: string) => Promise<() => void>;

export async function publishStandingResult(
  tenantId: string, loopId: string, stepId: string, proof: CompletionProof,
  authorize: (db: Db) => Promise<boolean>, finishStandingDelivery: FinishStandingDelivery,
) {
  const context = await withTenant(tenantId, async db => {
    const [row] = await db.select({ loop: workObjectiveLoops, step: workObjectiveSteps }).from(workObjectiveLoops)
      .innerJoin(workObjectiveSteps, eq(workObjectiveSteps.objectiveLoopId, workObjectiveLoops.id))
      .where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loopId),
        eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, stepId))).limit(1);
    return row;
  });
  if (!context?.step.claimOwner) return;
  const { loop, step } = context;
  const parsed = DecisionSchema.safeParse(step.decision);
  if (!parsed.success || parsed.data.kind !== "complete") return;
  const decision = parsed.data;
  const successVerification = proof.verification as unknown as ObjectiveSuccessVerification;
  await finishIteration({
    tenantId, loop: { ...loop, leaseOwner: step.claimOwner }, step, outcome: "completed",
    reason: decision.reason, decision, observation: { ...decision.outcome, successVerification, completionProof: proof },
    successVerification, spokenSummary: verifiedCanonicalReadSummary(loop.successCondition, successVerification),
    portfolioCompletionProof: proof, authorize, finishStandingDelivery,
    progressMade: true, queryIncrement: successVerification.queryExecutionIds.length,
  });
}

async function finishIteration(params: {
  tenantId: string;
  loop: typeof workObjectiveLoops.$inferSelect;
  step: typeof workObjectiveSteps.$inferSelect;
  outcome: ObjectiveIterationOutcome;
  reason: string;
  nextStep?: string | null;
  observation?: unknown;
  progressMade: boolean;
  decision?: ObjectiveDecision;
  authorityDecisionId?: string | null;
  queryExecutionId?: string | null;
  domainActionId?: string | null;
  planRevisionId?: string | null;
  planNodeId?: string | null;
  scheduledFor?: Date | null;
  failure?: unknown;
  actionIncrement?: number;
  queryIncrement?: number;
  successVerification?: ObjectiveSuccessVerification;
  spokenSummary?: string;
  criterionVerification?: ObjectiveSuccessCriterionResult;
  portfolioCompletionProof?: CompletionProof;
  authorize?: (db: Db) => Promise<boolean>;
  finishStandingDelivery?: FinishStandingDelivery;
  missionReviewCriterion?: string;
  missionRead?: PeWorldStateResult;
  economicReadBoundary?: boolean;
  underwritingVerification?: NonNullable<Awaited<ReturnType<typeof verifyRecurringUnderwritingCut>>>;
  // A native private read can finish only as the checked discriminated
  // variant: the original accepted input, its original CompletionProof and
  // the verified result arrive together, or the completion is rejected.
  economicReadCompletion?: {
    kind: "NATIVE_READ_COMPLETED_VERIFIED";
    workInputId: string;
    proof: CompletionProof;
    verification: ObjectiveSuccessVerification;
  };
  durableWait?: {
    waitFor: z.infer<typeof WaitForSchema>;
    conditionSummary: string;
    observedActionStatus?: string;
    earliestAt?: Date;
    deadlineAt?: Date | null;
  };
}): Promise<{
  outcome: ObjectiveIterationOutcome;
  loop: typeof workObjectiveLoops.$inferSelect;
  wakeClaimedDuringWaitCreation?: boolean;
}> {
  const result = await withTenant(params.tenantId, async (db) => {
    if (params.durableWait) await lockTenantWorkEventFabricTx(db, params.tenantId);
    else await lockTenantMaterialCutTx(db, params.tenantId);
    // Loop identity is immutable. Serialize state/fencing changes while allowing
    // concurrent PlanRevision/assignment foreign-key KEY SHARE checks.
    await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.id}=${params.loop.id} FOR NO KEY UPDATE`);
    const [current] = await db.select().from(workObjectiveLoops).where(eq(workObjectiveLoops.id, params.loop.id)).limit(1);
    if (!current) throw new Error("Objective loop disappeared while finishing an iteration");
    // Plan replacement locks Work before its steps. Take that lock before any
    // step/assignment writes so finalization cannot invert their lock order.
    await db.execute(sql`SELECT id FROM ${works} WHERE ${works.tenantId}=${params.tenantId} AND ${works.id}=${params.loop.workId} FOR NO KEY UPDATE`);
    const [currentStep] = await db.select().from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.id, params.step.id))).limit(1);
    const nodeAttempt = currentStep?.executionRole === "node";
    const [boundPlan] = currentStep?.planRevisionId ? await db.select({
      id: workPlanRevisions.id,
      status: workPlanRevisions.status,
      completionProof: workPlanRevisions.completionProof,
      workId: workPlanRevisions.workId,
      workInputId: workPlanRevisions.workInputId,
      objectiveLoopId: workPlanRevisions.objectiveLoopId,
      goalSpec: workPlanRevisions.goalSpec,
    }).from(workPlanRevisions).where(and(
      eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.id, currentStep.planRevisionId),
    )).limit(1) : [];
    // The completion path atomically seals the PlanRevision before it finalizes
    // the ObjectiveStep/loop. Treat that exact verified terminal transition as
    // current; every other non-active revision remains fenced.
    const boundCompletion = isRecord(boundPlan?.completionProof) ? boundPlan.completionProof : null;
    const planCurrent = !currentStep?.planRevisionId || boundPlan?.status === "active"
      || ((params.outcome === "completed" || params.economicReadBoundary && ["blocked", "failed"].includes(params.outcome))
        && boundPlan?.status === "completed" && boundCompletion?.verified === true);
    const ownsAttempt = nodeAttempt
      ? currentStep?.objectiveRevision === current.revision && currentStep?.claimOwner === params.loop.leaseOwner
        && Boolean(currentStep.claimUntil && currentStep.claimUntil > new Date())
      : current.leaseOwner === params.loop.leaseOwner;
    if (current.revision !== params.loop.revision || !ownsAttempt || !planCurrent || currentStep?.completedAt
        || params.economicReadBoundary && current.state !== "continue"
        || isRecord(current.successCondition) && current.successCondition.economic &&
          (current.state !== "continue" || (!nodeAttempt && (!current.leaseUntil || current.leaseUntil <= new Date())))) {
      return { outcome: current.state, loop: current, superseded: true as const };
    }
    if (params.underwritingVerification && params.outcome === "completed") {
      const attempt = await underwritingAttemptTx(db, params.tenantId, current.id, current.workId);
      if (!attempt || attempt.receipt || current.state !== "continue") {
        return { outcome: current.state, loop: current, superseded: true as const };
      }
      if (attempt.status === "paused") return { outcome: current.state, loop: current, superseded: true as const };
      const ownerId = attempt.definition.ownerId;
      const client = transactionClient(db);
      if (attempt.status === "eligible") await client.query("SELECT set_config('app.user_id', $1, true)", [ownerId]);
      const evidenceCurrent = attempt.status === "eligible" && await assertRecurringUnderwritingEvidenceCurrentTx({
        auth: { tenantId: params.tenantId, userId: ownerId, employeeId: ownerId, role: "owner", correlationId: current.workId },
      }, { baselineRunId: attempt.definition.baselineRunId, sourceRunId: attempt.obligation.sourceRunId }, client).then(() => true, error => {
        if (error instanceof PeDomainError) return false;
        throw error;
      });
      if (attempt.status !== "eligible") {
        params = { ...params, outcome: "blocked", successVerification: undefined, observation: undefined,
          reason: `Underwriting result withheld: ${attempt.status}.`, progressMade: false };
      } else if (!evidenceCurrent) {
        params = { ...params, outcome: "blocked", successVerification: undefined, observation: undefined,
          reason: "Underwriting result withheld: bound evidence is no longer current or accessible.", progressMade: false };
      } else {
        await db.insert(underwritingAcceptanceReceipts).values({
          tenantId: params.tenantId, obligationId: attempt.obligation.id, packRunId: attempt.pack.id,
          objectiveStepId: params.step.id, verification: params.underwritingVerification,
        });
      }
    }
    if (params.portfolioCompletionProof) {
      if (params.authorize && !await params.authorize(db))
        return { outcome: current.state, loop: current, superseded: true as const };
      const proof = params.portfolioCompletionProof;
      if (params.outcome !== "completed" || params.successVerification?.state !== "verified"
          || boundPlan?.id !== proof.planRevisionId || boundPlan.status !== "active"
          || boundPlan.workId !== current.workId || boundPlan.objectiveLoopId !== current.id
          || proof.successConditionHash !== planningHash(current.successCondition)) {
        return { outcome: current.state, loop: current, superseded: true as const };
      }
      if (!await completeWorkPlanRevisionTx(db, { tenantId: params.tenantId, planRevisionId: boundPlan.id,
        completionProof: proof as unknown as Record<string, unknown> })) {
        return { outcome: current.state, loop: current, superseded: true as const };
      }
    }
    if (params.economicReadBoundary && params.outcome === "completed") {
      const completion = params.economicReadCompletion;
      if (completion?.kind !== "NATIVE_READ_COMPLETED_VERIFIED"
          || completion.proof.verified !== true
          || completion.verification.state !== "verified"
          || params.successVerification?.state !== "verified") {
        throw new Error("Native private read completion requires its original accepted proof.");
      }
      const [input] = await db.select().from(workInputs).where(currentWorkInputMatch(params.tenantId, current.workId));
      const [principal] = input?.createdBy ? await db.select({ id: users.id }).from(users).where(and(
        eq(users.tenantId, params.tenantId), eq(users.id, input.createdBy), eq(users.status, "active"))).limit(1) : [];
      const [live] = await db.select({ id: workObjectiveLoops.id }).from(workObjectiveLoops).where(and(
        eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, current.id),
        eq(workObjectiveLoops.leaseOwner, params.loop.leaseOwner!),
        sql`${workObjectiveLoops.leaseUntil} > clock_timestamp()`,
        sql`${workObjectiveLoops.deadlineAt} > clock_timestamp()`)).limit(1);
      const goal = isRecord(boundPlan?.goalSpec) ? boundPlan.goalSpec : null;
      if (!live || !input || input.id !== completion.workInputId || !principal || principal.id !== current.createdBy
          || input.instructionText !== current.objective || boundPlan?.workId !== current.workId
          || boundPlan.workInputId !== input.id || boundPlan.objectiveLoopId !== current.id
          || boundPlan.id !== completion.proof.planRevisionId
          || planningHash(goal?.successCondition) !== planningHash(current.successCondition)
          || completion.proof.successConditionHash !== planningHash(current.successCondition)) {
        return { outcome: current.state, loop: current, superseded: true as const };
      }
      // Work is locked above, so intake cannot change its latest input between
      // this fence, canonical plan sealing, final step and Work publication.
      // Recovery re-completion is idempotent: when the bound PlanRevision was
      // already sealed with exactly this proof before the prior worker
      // stopped, the fence has already fired and must not be re-run.
      const alreadySealed = boundPlan.status === "completed" && boundCompletion
        && planningHash(boundCompletion) === planningHash(completion.proof);
      if (!alreadySealed && !await completeWorkPlanRevisionTx(db, { tenantId: params.tenantId, planRevisionId: boundPlan.id,
        completionProof: completion.proof as unknown as Record<string, unknown> })) {
        return { outcome: current.state, loop: current, superseded: true as const };
      }
    }
    const mission = isRecord(current.successCondition) && Boolean(current.successCondition.economic);
    if (mission && params.outcome === "completed") throw new Error("Only a current independent assessment can close a mandate");
    const investigation = mission && params.decision?.kind === "query";
    let stepOutcome = params.outcome;
    let reason = params.reason;
    let nextStep = params.nextStep ?? null;
    let observation = params.observation;
    let reinspectAction = false;
    let earliestAt = params.durableWait?.earliestAt;
    const { domainActionId: waitingActionId } = params.durableWait?.waitFor ?? {};
    const observedActionStatus = params.durableWait?.observedActionStatus;
    if (waitingActionId && observedActionStatus !== undefined) {
      earliestAt ??= new Date();
      const [action] = await db.select({ status: domainActions.status }).from(domainActions).where(and(
        eq(domainActions.tenantId, params.tenantId), eq(domainActions.workId, current.workId),
        eq(domainActions.id, waitingActionId),
      )).limit(1);
      if (action?.status !== observedActionStatus) {
        reinspectAction = true;
        stepOutcome = "continue";
        reason = "The correlated action changed before the wait was registered.";
        nextStep = "Reinspect the exact action and independently verified business evidence.";
        observation = { actionWaitInvalidated: { domainActionId: waitingActionId, observedStatus: observedActionStatus, currentStatus: action?.status ?? null } };
      }
    }
    const nextNoProgress = nodeAttempt ? current.consecutiveNoProgress : stepOutcome === "continue"
      ? (params.progressMade || reinspectAction ? 0 : current.consecutiveNoProgress + 1)
      : current.consecutiveNoProgress;
    if (!nodeAttempt && stepOutcome === "continue" && current.stepCount >= current.maxSteps) {
      stepOutcome = "blocked";
      reason = `Objective stopped at the configured ${current.maxSteps}-step limit.`;
    } else if (!nodeAttempt && stepOutcome === "continue" && nextNoProgress >= current.maxConsecutiveNoProgress) {
      stepOutcome = "blocked";
      reason = `Objective stopped after ${nextNoProgress} consecutive iterations without observed progress.`;
    }
    // A node-level failure/wait is durable evidence for the next controller
    // recovery/frontier decision. It must not overwrite the whole Objective while
    // independent branches are still running.
    let outcome: ObjectiveIterationOutcome = nodeAttempt && !params.economicReadBoundary && ["blocked", "failed", "waiting", "awaiting_approval"].includes(stepOutcome)
      ? "continue"
      : stepOutcome;
    // The ObjectiveLoop lease owner is also the P7 assignment fencing token.
    // Finalize ownership in this same transaction as the P6 step so a crash can
    // expose neither a completed step with a running owner nor the inverse.
    const [activeAssignment] = await db.select().from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId),
      eq(workforceAssignments.objectiveStepId, params.step.id),
      eq(workforceAssignments.state, "running"),
      eq(workforceAssignments.leaseOwner, params.loop.leaseOwner!),
    )).limit(1);
    if (activeAssignment) {
      const assignmentWaiting = stepOutcome === "waiting" || stepOutcome === "awaiting_approval";
      const assignmentCancelled = stepOutcome === "cancelled";
      const assignmentFailed = stepOutcome === "failed" || stepOutcome === "blocked" || Boolean(params.failure);
      await db.update(workforceAssignments).set({
        state: assignmentWaiting ? "waiting" : assignmentCancelled ? "cancelled" : assignmentFailed ? "failed" : "completed",
        leaseOwner: null,
        leaseUntil: null,
        domainActionId: params.domainActionId ?? null,
        completedAt: assignmentWaiting ? null : new Date(),
        failure: assignmentFailed ? bounded({ code: stepOutcome === "blocked" ? "OBJECTIVE_BLOCKED" : "OBJECTIVE_STEP_FAILED", reason, detail: params.failure ?? null }, 16_000) as object : null,
        updatedAt: new Date(),
      }).where(and(
        eq(workforceAssignments.id, activeAssignment.id),
        eq(workforceAssignments.state, "running"),
        eq(workforceAssignments.leaseOwner, params.loop.leaseOwner!),
      ));
    }
    if ((!nodeAttempt || params.economicReadBoundary) && params.step.planRevisionId && (outcome === "blocked" || outcome === "failed" || outcome === "cancelled")) {
      await db.update(workPlanRevisions).set({ status: outcome === "failed" ? "failed" : "blocked" }).where(and(
        eq(workPlanRevisions.tenantId, params.tenantId),
        eq(workPlanRevisions.id, params.step.planRevisionId),
        eq(workPlanRevisions.status, "active"),
      ));
    }
    const verification = await deriveVerificationResultTx(db, {
      tenantId: params.tenantId,
      step: currentStep!,
      queryExecutionId: params.queryExecutionId,
      domainActionId: params.domainActionId,
      successVerification: params.successVerification,
      criterionVerification: params.criterionVerification,
      failure: params.failure,
    });
    const executionState = stepOutcome === "cancelled" ? "cancelled"
      : stepOutcome === "blocked" || stepOutcome === "failed" ? "failed"
        : stepOutcome === "waiting" || stepOutcome === "awaiting_approval" ? "waiting"
          : verification.result?.state === "inconclusive" && params.domainActionId ? "reconciliation_required"
            : "completed";
    await db.update(workObjectiveSteps).set({
      phase: "finished",
      decisionKind: params.decision?.kind ?? (stepOutcome === "waiting" ? "wait" : stepOutcome === "completed" ? "complete" : stepOutcome === "blocked" ? "block" : stepOutcome === "failed" ? "fail" : null),
      decision: params.decision ?? null,
      decisionReason: reason,
      authorityDecisionId: params.authorityDecisionId ?? verification.authorityDecisionId,
      queryExecutionId: params.queryExecutionId ?? null,
      domainActionId: params.domainActionId ?? null,
      planRevisionId: params.planRevisionId ?? params.step.planRevisionId ?? null,
      planNodeId: params.planNodeId ?? params.step.planNodeId ?? null,
      observation: bounded(redactEconomicReadPayload(observation)),
      progressMade: params.progressMade || reinspectAction,
      iterationOutcome: stepOutcome,
      scheduledFor: params.scheduledFor ?? null,
      failure: params.failure ? bounded(params.failure, 16_000) : null,
      recoveryKind: recoveryKind(params.decision),
      successVerification: params.successVerification ?? null,
      verificationResult: verification.result,
      executionState,
      claimOwner: null,
      claimUntil: null,
      completedAt: new Date(),
    }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.id, params.step.id)));
    if (mission && params.missionReviewCriterion) {
      if (!activeAssignment || activeAssignment.capability !== "check:objective_success") throw new Error("A current verifier is required");
      await recordMissionReviewTx(db, current, currentStep!, params.missionReviewCriterion);
      outcome = "continue";
    }
    if (investigation) {
      await recordMissionChildTx(db, current, currentStep!, params.queryExecutionId ?? null, params.missionRead);
      outcome = "continue";
    }
    const [updated] = await db.update(workObjectiveLoops).set({
      state: outcome,
      actionCount: current.actionCount + (currentStep?.budgetReservedAt ? 0 : (params.actionIncrement ?? 0)),
      queryCount: current.queryCount + (currentStep?.budgetReservedAt && !(mission && !nodeAttempt) ? 0 : (params.queryIncrement ?? 0)),
      consecutiveNoProgress: nextNoProgress,
      nextRunAt: params.scheduledFor ?? null,
      reason,
      nextStep,
      lastObservation: bounded(redactEconomicReadPayload(observation)),
      successVerification: params.successVerification ?? current.successVerification,
      successVerifiedAt: outcome === "completed" ? new Date() : current.successVerifiedAt,
      completedAt: outcome === "completed" || outcome === "failed" || outcome === "cancelled" ? new Date() : null,
      cancelledAt: outcome === "cancelled" ? new Date() : current.cancelledAt,
      leaseOwner: nodeAttempt ? current.leaseOwner : null,
      leaseUntil: nodeAttempt ? current.leaseUntil : null,
      updatedAt: new Date(),
    }).where(eq(workObjectiveLoops.id, current.id)).returning();
    if (["completed", "blocked", "failed", "cancelled"].includes(outcome)) {
      if (params.economicReadBoundary) await db.update(workObjectiveSteps).set({
        phase: "finished", executionState: "cancelled", iterationOutcome: "cancelled",
        decisionReason: "The accepted private read boundary is terminal.", completedAt: new Date(),
      }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, current.id),
        eq(workObjectiveSteps.executionState, "scheduled"), sql`${workObjectiveSteps.completedAt} IS NULL`));
      // A PlanGraph may reserve several check nodes before the first one
      // completes the Objective. Its unused queued assignments must release
      // capacity atomically with the terminal loop transition. Keep claimed
      // and running assignments intact for their own effect reconciliation.
      await db.update(workforceAssignments).set({
        state: "cancelled", completedAt: new Date(), leaseOwner: null, leaseUntil: null,
        failure: { code: "OBJECTIVE_TERMINAL", objectiveState: outcome }, updatedAt: new Date(),
      }).where(and(eq(workforceAssignments.tenantId, params.tenantId),
        eq(workforceAssignments.objectiveLoopId, current.id), eq(workforceAssignments.state, "queued")));
    }
    let finalLoop = updated!;
    let wakeClaimedDuringWaitCreation = false;
    if ((stepOutcome === "waiting" || stepOutcome === "awaiting_approval") && params.durableWait) {
      const created = await createWorkEventWaitTx(db, {
        tenantId: params.tenantId,
        workId: current.workId,
        objectiveLoopId: current.id,
        objectiveStepId: params.step.id,
        planRevisionId: params.planRevisionId ?? params.step.planRevisionId ?? null,
        planNodeId: params.planNodeId ?? params.step.planNodeId ?? null,
        objectiveRevision: params.step.objectiveRevision ?? current.revision,
        waitFor: params.durableWait.waitFor,
        conditionSummary: params.durableWait.conditionSummary,
        earliestAt,
        deadlineAt: params.durableWait.deadlineAt,
      });
      wakeClaimedDuringWaitCreation = Boolean(created.wakeClaimId);
      const [reloaded] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, current.id))).limit(1);
      if (!reloaded) throw new Error("Objective Loop disappeared after its durable wait was created");
      finalLoop = reloaded;
      outcome = reloaded.state;
    }
    const packStatus = outcome === "completed" ? "completed"
      : outcome === "failed" ? "failed"
        : outcome === "cancelled" ? "cancelled"
          : outcome === "blocked" ? "blocked"
            : null;
    if (packStatus) {
      await db.update(outcomePackRuns).set({
        status: packStatus,
        blockedReason: outcome === "blocked" ? reason : null,
        finalVerification: params.successVerification ?? null,
        completedAt: outcome === "completed" || outcome === "failed" || outcome === "cancelled" ? new Date() : null,
        updatedAt: new Date(),
      }).where(and(eq(outcomePackRuns.tenantId, params.tenantId), eq(outcomePackRuns.objectiveLoopId, current.id)));
    }
    if (!wakeClaimedDuringWaitCreation) {
      const workStatus = outcome === "continue" ? "executing" : outcome;
      await transitionWorkTx(db, params.tenantId, params.loop.workId, workStatus, "objective_iteration_finished", {
        objectiveLoopId: params.loop.id,
        objectiveStepId: params.step.id,
        stepNumber: params.step.stepNumber,
        outcome,
        reason: finalLoop.reason,
      }, outcome === "completed"
        ? { ...(params.economicReadCompletion ? { expectedWorkInputId: params.economicReadCompletion.workInputId } : {}),
          finalOutcome: { kind: "objective", objectiveLoopId: params.loop.id, successVerification: params.successVerification,
            ...(params.spokenSummary ? { spokenSummary: params.spokenSummary } : {}),
            observation: bounded(redactEconomicReadPayload(params.observation)), reason: finalLoop.reason } }
        : outcome === "failed" ? { failure: { kind: "objective", objectiveLoopId: params.loop.id, reason: finalLoop.reason, detail: bounded(params.failure) } }
          : outcome === "cancelled" ? { finalOutcome: { kind: "objective", objectiveLoopId: params.loop.id, state: "cancelled", reason: finalLoop.reason } } : {});
    }
    if (params.economicReadCompletion && outcome === "completed") {
      const [live] = await db.select({ id: workObjectiveLoops.id }).from(workObjectiveLoops).where(and(
        eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, current.id),
        eq(workObjectiveLoops.revision, params.loop.revision), eq(workObjectiveLoops.leaseOwner, params.loop.leaseOwner!),
        sql`${workObjectiveLoops.leaseUntil} > clock_timestamp()`, sql`${workObjectiveLoops.deadlineAt} > clock_timestamp()`)).limit(1);
      // Plan locking, step writes and Work publication can themselves await.
      // Roll back every tentative terminal row if their final fence was lost.
      if (!live) throw new EconomicReadCompletionSuperseded();
    }
    if ((mission || reinspectAction) && outcome === "continue") await scheduleIterationTx(db, finalLoop, new Date(), current.workId);
    // The Work, its operational delta and the queue receipt must become visible together.
    let deliveryCommitted: (() => void) | undefined;
    if (params.finishStandingDelivery && params.portfolioCompletionProof && outcome === "completed") {
      const client = transactionClient(db);
      const { rows: [standing] } = await client.query<{ assignment_id: string | null }>(`
        SELECT a.id AS assignment_id FROM finnor_os.standing_settlement_commitments c
        LEFT JOIN finnor_os.workforce_assignments a ON a.tenant_id=c.tenant_id AND a.work_id=c.work_id
          AND a.plan_revision_id=c.plan_revision_id AND a.id=$4 AND a.state='completed'
        WHERE c.tenant_id=$1 AND c.work_id=$2 AND c.plan_revision_id=$3 LIMIT 1`,
        [params.tenantId, current.workId, params.portfolioCompletionProof.planRevisionId, activeAssignment?.id ?? null]);
      if (standing) {
        if (!standing.assignment_id) throw new Error("Standing completion lost its assignment");
        deliveryCommitted = await params.finishStandingDelivery(client, standing.assignment_id);
      }
    }
    return { outcome, loop: finalLoop, superseded: false as const, wakeClaimedDuringWaitCreation, reinspectAction,
      finalizedAssignmentId: activeAssignment?.id ?? null, deliveryCommitted };
  });
  if (result.superseded) return result;
  result.deliveryCommitted?.();
  if (result.wakeClaimedDuringWaitCreation) return result;
  if (result.outcome === "continue" && !result.reinspectAction && !(isRecord(params.loop.successCondition) && params.loop.successCondition.economic) && !economicReadAcceptanceRequests(params.loop.successCondition)) await scheduleIteration(result.loop, new Date(), params.loop.workId);
  if (result.finalizedAssignmentId) await recordLearningObservationForAssignment(params.tenantId, result.finalizedAssignmentId);
  return result;
}

async function latestActionObservation(tenantId: string, workId: string, actionId: string): Promise<Record<string, unknown>> {
  return withTenantTransaction(tenantId, { isolation: "repeatable read", readOnly: true }, async db => {
    const [work] = await db.select({ id: works.id }).from(works)
      .where(and(eq(works.tenantId, tenantId), eq(works.id, workId))).limit(1);
    if (!work) return { actionId, missing: true };
    // Apply the action filter to the same ordered Work prefix used by the
    // aggregate. Matching a newer row must not widen the observation cut.
    const actionPrefix = db.select().from(domainActions)
      .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.workId, workId)))
      .orderBy(asc(domainActions.createdAt), asc(domainActions.id)).limit(MAX_WORK_AGGREGATE_ROWS).as("action_prefix");
    const operationPrefix = db.select().from(businessOperations)
      .where(and(eq(businessOperations.tenantId, tenantId), eq(businessOperations.workId, workId)))
      .orderBy(asc(businessOperations.createdAt), asc(businessOperations.id)).limit(MAX_WORK_AGGREGATE_ROWS).as("operation_prefix");
    const receiptPrefix = db.select().from(decisionReceipts)
      .where(and(eq(decisionReceipts.tenantId, tenantId), eq(decisionReceipts.workId, workId)))
      .orderBy(asc(decisionReceipts.createdAt), asc(decisionReceipts.id)).limit(MAX_WORK_AGGREGATE_ROWS).as("receipt_prefix");
    const [action] = await db.select().from(actionPrefix).where(eq(actionPrefix.id, actionId));
    const operations = await db.select().from(operationPrefix).where(eq(operationPrefix.domainActionId, actionId))
      .orderBy(asc(operationPrefix.createdAt), asc(operationPrefix.id));
    const receipts = await db.select().from(receiptPrefix).where(eq(receiptPrefix.domainActionId, actionId))
      .orderBy(asc(receiptPrefix.createdAt), asc(receiptPrefix.id));
    return { action: bounded(action, 12_000), operations: bounded(operations, 16_000), receipts: bounded(receipts, 20_000) };
  });
}

function operationStillRunning(observation: Record<string, unknown>): boolean {
  const operations = Array.isArray(observation.operations) ? observation.operations as Array<Record<string, unknown>> : [];
  return operations.some((operation) => ["awaiting_approval", "queued", "running"].includes(String(operation.status)));
}

function objectiveStateProjection(inspection: ObjectiveInspection): Record<string, unknown> {
  return {
    work: inspection.work,
    objective: inspection.objective,
    companyGraph: inspection.companyGraph,
    businessState: inspection.businessState,
    executionAccess: inspection.executionAccess,
    computerRuns: inspection.computerRuns,
    delegations: inspection.delegations,
    acknowledgementRequests: inspection.acknowledgementRequests,
    eventWake: inspection.eventWake,
    eventWaits: inspection.eventWaits,
    integrationEvents: inspection.integrationEvents,
    actions: inspection.actions,
    businessEffects: inspection.businessEffects,
    operations: inspection.operations,
    receipts: inspection.receipts,
  };
}

function graphFromPersistence(value: unknown): PlanGraph {
  if (!isRecord(value) || value.version !== 1 || typeof value.semanticHash !== "string" || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    throw new Error("Active PlanRevision contains an invalid immutable PlanGraph");
  }
  return value as unknown as PlanGraph;
}

function compatibilityCandidate(decision: ObjectiveDecision, goal: GoalSpec): CandidatePlan {
  let material: CandidatePlanNode | null = null;
  if (decision.kind === "query") {
    material = { key: "material", kind: "query", request: decision.request, supports: goal.criteria.map((criterion) => criterion.id) };
  } else if (decision.kind === "action") {
    material = { key: "material", kind: "action", actionType: decision.actionType, payload: decision.payload, supports: goal.criteria.map((criterion) => criterion.id) };
  } else if (decision.kind === "wait") {
    material = {
      key: "material",
      kind: "wait",
      waitFor: decision.waitFor ?? { eventType: "deadline.reached" },
      ...(decision.deadlineAt || decision.resumeAt ? { deadlineAt: decision.deadlineAt ?? decision.resumeAt } : {}),
      supports: goal.criteria.map((criterion) => criterion.id),
    };
  }
  return {
    version: 1,
    candidateKey: "scripted-objective-compatibility",
    nodes: [
      ...(material ? [material] : []),
      ...goal.criteria.map((criterion, index): CandidatePlanNode => ({
        key: `check_${index + 1}`,
        kind: "check",
        criterionId: criterion.id,
        ...(material ? { dependsOn: [material.key] } : {}),
        observation: decision.kind === "complete" || decision.kind === "block" || decision.kind === "fail"
          ? { compatibilityControl: decision.kind, criterion: criterion.criterion }
          : criterion.criterion,
      })),
    ],
    rationale: decision.reason,
  };
}

function planDecision(node: PlanNode): ObjectiveDecision {
  if (node.kind === "query") {
    return {
      kind: "query",
      request: node.request,
      reason: "Execute the selected immutable PlanGraph query node and observe its canonical result.",
      nextStep: "Advance a causally ready dependent node when the persisted query observation matches; otherwise create a child PlanRevision.",
      recoveryMode: node.recovery.mode,
    };
  }
  if (node.kind === "action") {
    return {
      kind: "action",
      actionType: node.actionType,
      payload: node.groundedPayload,
      reason: "Execute the selected immutable PlanGraph action node through the existing governed DomainAction boundary.",
      nextStep: "Observe the durable BusinessEffect or DecisionReceipt, then advance the graph or create a child PlanRevision on mismatch.",
      recoveryMode: node.recovery.mode,
    };
  }
  if (node.kind === "wait") {
    return {
      kind: "wait",
      waitFor: node.waitFor as z.infer<typeof WaitForSchema>,
      ...(node.earliestAt ? { earliestAt: node.earliestAt } : {}),
      ...(node.deadlineAt ? { deadlineAt: node.deadlineAt } : {}),
      condition: node.waitFor.eventType === "deadline.reached" && node.deadlineAt
        ? "Check the records again at " + node.deadlineAt
        : "Wait for the exact selected PlanGraph event correlation.",
      reason: "Enter the selected immutable PlanGraph wait node through the durable event-wait boundary.",
      recoveryMode: node.recovery.mode,
    };
  }
  return {
    kind: "complete",
    outcome: { planNodeId: node.id, criterionId: node.criterionId },
    reason: "Verify the accepted GoalSpec against current canonical business state.",
  };
}

function readyRootNode(graph: PlanGraph): PlanNode {
  const priority: Record<PlanNode["kind"], number> = { query: 0, wait: 1, action: 2, check: 3 };
  const ready = graph.nodes.filter((node) => node.dependsOn.length === 0)
    .sort((left, right) => priority[left.kind] - priority[right.kind] || left.semanticHash.localeCompare(right.semanticHash));
  if (!ready[0]) throw new Error("Selected PlanGraph has no causally ready root node");
  return ready[0];
}

async function standardClosingReadinessEvidence(
  tenantId: string,
  workId: string,
  loopId: string,
  condition: ObjectiveSuccessCondition,
) {
  const criterion = condition.criteria.find(item => item.kind === "canonical_query"
    && item.request.intent === "closing_readiness");
  if (criterion?.kind !== "canonical_query" || !("dealId" in criterion.request)
    || typeof criterion.request.dealId !== "string") return null;
  const [run] = await withTenant(tenantId, db => db.select({
    mode: outcomePackRuns.mode,
    version: outcomePackRuns.packVersion,
    condition: outcomePackRuns.successCondition,
  }).from(outcomePackRuns).where(and(
    eq(outcomePackRuns.tenantId, tenantId),
    eq(outcomePackRuns.workId, workId),
    eq(outcomePackRuns.objectiveLoopId, loopId),
    eq(outcomePackRuns.packId, "deal_to_verified_closing_readiness"),
  )).limit(1));
  if (!run || planningHash(run.condition) !== planningHash(condition)) return null;
  const { bindOutcomePack } = await import("./outcome-packs");
  const stock = bindOutcomePack("deal_to_verified_closing_readiness", {
    dealId: criterion.request.dealId,
    mode: run.mode,
  });
  // Derive evidence only for the unchanged built-in goal. A free-text goal
  // or a request-list snapshot needs its own evidence of fulfillment.
  return run.version === stock.packVersion && planningHash(stock.successCondition) === planningHash(condition)
    ? { kind: "canonical_query" as const, request: { ...criterion.request }, assertion: criterion.assertion }
    : null;
}

function completionEvidenceRefs(verification: ObjectiveSuccessVerification): Array<{ type: string; id: string }> {
  const refs = verification.results.flatMap((result) => result.evidenceRefs ?? []);
  refs.push(...verification.queryExecutionIds.map((id) => ({ type: "work_query_execution", id })));
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.type}:${ref.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((left, right) => `${left.type}:${left.id}`.localeCompare(`${right.type}:${right.id}`));
}

function verifiedAnalysisSummary(verification: ObjectiveSuccessVerification) {
  const observed = verification.results.find(result => result.kind === "decision_evidence" && result.satisfied)?.observed;
  if (!Array.isArray(observed)) return undefined;
  return observed.find(row => typeof row?.analysisSummary === "string")?.analysisSummary;
}

function verifiedCanonicalReadSummary(condition: unknown, verification: ObjectiveSuccessVerification): string | undefined {
  if (!standaloneCanonicalRead(condition)) return undefined;
  const observation = verification.results.find(result => result.kind === "canonical_query" && result.satisfied)?.observed;
  return isRecord(observation) && typeof observation.spokenSummary === "string" ? observation.spokenSummary : undefined;
}

class SelectedDocumentUnavailable extends Error {}

async function objectivePlanningInputs(params: {
  tenantId: string;
  workId: string;
  plannerAttemptId: string;
  loop: typeof workObjectiveLoops.$inferSelect;
  inspection: ObjectiveInspection;
  ctx: TenantContext;
  plugins: PluginRegistry;
}): Promise<{ workInputId: string; selectedDocument: string | null; verticalKey: string; goal: GoalSpec; constraints: ConstraintSet; snapshot: PlanningWorldSnapshot; verifiedIrreversibleEffectHashes: string[] }> {
  const { planningCapabilitiesForVertical } = await import("./plugin-registry");
  const vertical = await resolveTenantVertical(params.tenantId);
  const manifest = planningCapabilitiesForVertical(params.plugins, vertical.verticalKey);
  const actionTypes = manifest.filter((item) => item.kind === "action" && item.available).map((item) => item.capability);
  const [input, policyRowsPlus, revisionsPlus, effectRowsPlus] = await Promise.all([
    withTenant(params.tenantId, async (db) => {
      const [row] = await db.select().from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
      return row ?? null;
    }),
    actionTypes.length === 0 ? Promise.resolve([]) : withTenant(params.tenantId, (db) => db.select().from(domainPolicyRevisions).where(and(
      eq(domainPolicyRevisions.tenantId, params.tenantId),
      inArray(domainPolicyRevisions.actionType, actionTypes),
      lte(domainPolicyRevisions.effectiveFrom, new Date()),
    )).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version)).limit(MAX_HIGH_EGRESS_ROWS + 1)),
    withTenant(params.tenantId, (db) => db.select({ id: workPlanRevisions.id, planGraph: workPlanRevisions.planGraph })
      .from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.workId, params.workId)))
      .orderBy(desc(workPlanRevisions.selectedAt), desc(workPlanRevisions.id)).limit(MAX_HIGH_EGRESS_ROWS + 1)),
    withTenant(params.tenantId, (db) => {
      return db.select({
        id: businessEffects.id,
        status: businessEffects.status,
        planRevisionId: domainActions.planRevisionId,
        planNodeId: domainActions.planNodeId,
      }).from(domainActions).innerJoin(businessEffects, and(
        eq(businessEffects.tenantId, params.tenantId),
        eq(businessEffects.domainActionId, domainActions.id),
      )).where(and(eq(domainActions.tenantId, params.tenantId), eq(domainActions.workId, params.workId)))
        .orderBy(asc(businessEffects.createdAt), asc(businessEffects.id)).limit(MAX_HIGH_EGRESS_ROWS + 1);
    }),
  ]);
  if (policyRowsPlus.length > MAX_HIGH_EGRESS_ROWS || revisionsPlus.length > MAX_HIGH_EGRESS_ROWS || effectRowsPlus.length > MAX_HIGH_EGRESS_ROWS) {
    throw new Error(`Objective planning evidence exceeded ${MAX_HIGH_EGRESS_ROWS} rows; planning is stopped until the Work history is narrowed`);
  }
  const policyRows = policyRowsPlus;
  const revisions = revisionsPlus;
  const effectRows = effectRowsPlus;
  if (!input) throw new Error("Objective planning requires a durable WorkInput");
  const effectivePolicies = policyRows.filter((row, index, all) => all.findIndex((candidate) => candidate.actionType === row.actionType) === index);
  const graphByRevision = new Map(revisions.map((row) => [row.id, graphFromPersistence(row.planGraph)]));
  const currentEffects = effectRows.flatMap((effect) => {
    const graph = effect.planRevisionId ? graphByRevision.get(effect.planRevisionId) : undefined;
    const node = graph?.nodes.find((candidate) => candidate.id === effect.planNodeId && candidate.kind === "action");
    return node ? [{
      semanticHash: node.semanticHash,
      status: effect.status,
      irreversible: node.kind === "action" && node.irreversible,
      evidenceRef: `business_effect:${effect.id}`,
    }] : [];
  });
  const verifiedIrreversibleEffectHashes = currentEffects
    .filter((effect) => effect.status === "verified" && effect.irreversible)
    .map((effect) => effect.semanticHash);
  const stateProjection = objectiveStateProjection(params.inspection);
  const stateHash = planningHash(stateProjection);
  const refs = objectivePlanningRefs(params.inspection);
  const targets = refs.map((ref) => ({
    kind: "entity" as const,
    type: ref.entityType,
    id: ref.entityId,
    sourceRef: ref.sourceRef,
  }));
  const condition = parseObjectiveSuccessCondition(params.loop.successCondition);
  const authority = await employeeAuthoritySnapshot(params.ctx).catch(() => ({
    employeeId: params.ctx.employeeId ?? null,
    revision: params.ctx.authorityRevision ?? null,
    roles: params.ctx.authorityRoles ?? [params.ctx.role],
  }));
  const goal = buildGoalSpec({
    objective: params.loop.objective,
    workId: params.workId,
    workInputId: input.id,
    targets,
    deadline: params.loop.deadlineAt,
    successCondition: condition as unknown as Record<string, unknown> & { criteria?: unknown[]; source?: unknown },
  });
  const constraints = buildConstraintSet({
    tenantId: params.tenantId,
    verticalKey: vertical.verticalKey,
    allowedCapabilities: manifest.filter((item) => item.modelProposable && item.available).map((item) => item.capability),
    humanOnlyCapabilities: manifest.filter((item) => !item.modelProposable).map((item) => item.capability),
    prohibitedCapabilities: prohibitedForInstruction(params.loop.objective, manifest),
    authorityRevision: authority.revision,
    budgets: {
      ...DEFAULT_PLAN_BUDGETS,
      maxActions: Math.max(0, params.loop.maxActions - params.loop.actionCount),
      maxQueries: Math.max(0, params.loop.maxQueries - params.loop.queryCount),
    },
    constraints: [],
    deadlineAt: params.loop.deadlineAt.toISOString(),
    softPreferences: [],
  });
  const snapshot = buildPlanningWorldSnapshot({
    workId: params.workId,
    workInputId: input.id,
    plannerAttemptId: params.plannerAttemptId,
    tenantId: params.tenantId,
    verticalKey: vertical.verticalKey,
    capturedAt: params.inspection.inspectedAt,
    decisionContextHash: stateHash,
    canonicalStateHash: stateHash,
    work: { id: params.workId, status: String(params.inspection.work.status ?? ""), inputId: input.id },
    businessRoot: params.inspection.work.businessRoot ?? null,
    interactionContextRef: { hash: planningHash(input.contextSnapshot ?? null), sourceRef: "work_input.context_snapshot" },
    canonicalEntities: targets.map((target) => ({ ...target, versionHash: null })),
    canonicalVersions: [
      { sourceRef: "objective.canonical_state", versionHash: planningHash(params.inspection.businessState) },
      { sourceRef: "objective.execution_state", versionHash: planningHash({ actions: params.inspection.actions, effects: params.inspection.businessEffects, operations: params.inspection.operations }) },
    ],
    activeObjective: { id: params.loop.id, revision: params.loop.revision, successConditionHash: planningHash(condition) },
    completedEffects: currentEffects.filter((effect) => effect.status === "verified").map((effect) => ({ semanticHash: effect.semanticHash, irreversible: effect.irreversible, evidenceRef: effect.evidenceRef })),
    outstandingEffects: currentEffects.filter((effect) => effect.status !== "verified").map((effect) => ({ semanticHash: effect.semanticHash, status: effect.status, evidenceRef: effect.evidenceRef })),
    policyRefs: effectivePolicies.map((row) => ({
      actionType: row.actionType,
      policyId: row.policyId,
      version: row.version,
      semanticHash: planningHash({ actionType: row.actionType, policyId: row.policyId, version: row.version, policy: row.policy, requiresConfirmation: row.requiresConfirmation }),
    })),
    evidenceRefs: effectRows.map((effect) => ({ type: "business_effect", id: effect.id })),
    epistemicWarnings: [],
    sourceRefs: [{ kind: "operational_query", ref: "objective.canonical_state", asOf: params.inspection.inspectedAt, hash: planningHash(params.inspection.businessState) }],
    authority,
    capabilities: manifest.map((item) => ({
      capability: item.capability,
      kind: item.kind,
      modelProposable: item.modelProposable,
      available: item.available,
      health: item.health,
      risk: item.risk,
      irreversible: item.irreversible,
      requiredReferences: item.requiredReferences,
      effectClass: item.effectClass,
      observationStrategy: item.observationStrategy,
      reversibility: item.reversibility,
      supportedRecoveryModes: item.supportedRecoveryModes,
      externalSideEffect: item.externalSideEffect,
      authorityRequirement: item.authorityRequirement,
    })),
    currentEffects: currentEffects.map(({ semanticHash, status, irreversible }) => ({ semanticHash, status, irreversible })),
    sourceHealth: { status: "complete", missing: [] },
  });
  // Only an explicit selection on the signed Work input can replace target discovery.
  // Never infer the document from an incidental focus, filenames or the first search result.
  const captured = OperatingInteractionContextSchema.safeParse(input.contextSnapshot);
  const documents = vertical.verticalKey === "private_equity" && captured.success &&
      !captured.data.timeContext?.start && !captured.data.timeContext?.end &&
      (captured.data.businessRoot?.entityType === "pe_fund" || captured.data.businessRoot?.entityType === "pe_deal") &&
      captured.data.selectedEntities.length > 0 &&
      condition.source === "objective_first_policy" &&
      ((captured.data.businessRoot.entityType === "pe_fund" &&
        (condition.documentDecisionKind === "sourcing" || condition.documentDecisionKind === "portfolio_rebate")) ||
        (!condition.documentDecisionKind && requestsDocumentWatch(params.loop.objective) && !params.inspection.eventWake)) &&
      condition.criteria.some(c => c.kind === "matched_wait" && c.eventType === DOCUMENT_SOURCE_REVISION_EVENT)
    ? effectiveInteractionTargets(captured.data).filter(ref => ref.entityType === "document") : [];
  const selectedDocument = documents.length === 1 ? documents[0]!.entityId : null;
  return { workInputId: input.id, selectedDocument, verticalKey: vertical.verticalKey, goal, constraints, snapshot, verifiedIrreversibleEffectHashes };
}

async function consequentialDispatchViolation(params: {
  tenantId: string;
  workId: string;
  loopRevision: number;
  planRevisionId: string;
  node: Extract<PlanNode, { kind: "action" }>;
  ctx: TenantContext;
  plugins: PluginRegistry;
}): Promise<string | null> {
  const currentPlan = await activeWorkPlanRevision(params.tenantId, params.workId);
  if (!currentPlan || currentPlan.id !== params.planRevisionId) return "The PlanRevision is no longer active";
  if (params.node.irreversible) {
    const replayFence = await irreversibleEffectReplayFence({
      tenantId: params.tenantId,
      workId: params.workId,
      currentPlanRevisionId: params.planRevisionId,
      nodeSemanticHash: params.node.semanticHash,
    });
    if (replayFence?.state === "verified") {
      return `A semantically identical irreversible BusinessEffect is already VERIFIED (${replayFence.businessEffectId})`;
    }
    if (replayFence?.state === "unknown_outcome") {
      return `A semantically identical irreversible BusinessEffect has an unknown external outcome (${replayFence.businessEffectId}); reconciliation is required`;
    }
  }
  const snapshot = isRecord(currentPlan.planningSnapshot) ? currentPlan.planningSnapshot as unknown as PlanningWorldSnapshot : null;
  if (!snapshot || snapshot.workId !== params.workId) return "The active PlanRevision snapshot is malformed or Work-scoped incorrectly";
  const current = await withTenant(params.tenantId, async (db) => {
    const [work] = await db.select({ status: works.status }).from(works).where(and(eq(works.tenantId, params.tenantId), eq(works.id, params.workId))).limit(1);
    const [input] = await db.select({ id: workInputs.id }).from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
    const [loop] = await db.select({ revision: workObjectiveLoops.revision, state: workObjectiveLoops.state }).from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId))).limit(1);
    const [policy] = await db.select().from(domainPolicyRevisions).where(and(
      eq(domainPolicyRevisions.tenantId, params.tenantId),
      eq(domainPolicyRevisions.actionType, params.node.actionType),
      lte(domainPolicyRevisions.effectiveFrom, new Date()),
    )).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version)).limit(1);
    const grounding = await groundEntitiesWithDb(db, params.tenantId, params.node.groundedPayload);
    return { work, input, loop, policy, grounding };
  });
  if (!current.work || ["cancelled", "completed", "failed"].includes(current.work.status)) return `Work is ${current.work?.status ?? "missing"}`;
  if (current.input?.id !== snapshot.workInputId) return "The active WorkInput changed after plan selection";
  if (current.loop?.revision !== params.loopRevision || current.loop.state !== "continue") return "The Objective was interrupted, redirected, or moved out of runnable state";
  if (current.grounding.some((field) => field.status !== "verified")) return "An entity reference or expected version is no longer grounded";
  const vertical = await resolveTenantVertical(params.tenantId);
  const { planningCapabilitiesForVertical } = await import("./plugin-registry");
  const capability = planningCapabilitiesForVertical(params.plugins, vertical.verticalKey).find((item) => item.kind === "action" && item.capability === params.node.actionType);
  if (!capability?.available || !capability.modelProposable || capability.health === "unavailable") return "The selected capability is no longer available to the planner";
  if (requiredPlanningHealthCapability(params.node.actionType, params.node.groundedPayload)) {
    const providerHealth = await planningHealthForAction({
      tenantId: params.tenantId,
      actorId: params.ctx.employeeId ?? params.ctx.userId,
      actionType: params.node.actionType,
      payload: params.node.groundedPayload,
    });
    if (!providerHealth || providerHealth.health === "unavailable") {
      return providerHealth?.reason
        ? `The selected provider capability is unavailable: ${providerHealth.reason}`
        : "The selected provider capability health could not be verified";
    }
  }
  const plugin = params.plugins.resolve(params.node.actionType);
  const schemaResult = plugin?.payloadSchemas?.[params.node.actionType]?.safeParse(params.node.groundedPayload);
  if (!plugin || (schemaResult && !schemaResult.success)) return "The selected action payload no longer satisfies its registered schema";
  const snapshotPolicy = snapshot.policyRefs.find((ref) => ref.actionType === params.node.actionType);
  const currentPolicyHash = current.policy ? planningHash({
    actionType: current.policy.actionType,
    policyId: current.policy.policyId,
    version: current.policy.version,
    policy: current.policy.policy,
    requiresConfirmation: current.policy.requiresConfirmation,
  }) : null;
  if ((snapshotPolicy && snapshotPolicy.semanticHash !== currentPolicyHash) || (!snapshotPolicy && current.policy)) return "The effective action policy changed after plan selection";
  const authority = await employeeAuthoritySnapshot(params.ctx).catch(() => null);
  if (snapshot.authority.revision !== null && authority?.revision !== snapshot.authority.revision) return "The responsible employee's authority revision changed after plan selection";
  const refs = canonicalRefsFromContext(params.node.groundedPayload).map((ref) => ({ type: ref.entityType, id: ref.entityId }));
  if (params.node.authority === "approval_required") return null;
  const mayAct = await canExerciseAuthority(params.ctx, {
    operation: "action",
    capability: `action:${params.node.actionType}`,
    resources: refs.length > 0 ? refs : [{ type: "work", id: params.workId }],
    risk: params.node.risk,
    policyRequiresApproval: false,
    workId: params.workId,
  }).catch(() => false);
  return mayAct ? null : "Current authority cannot exercise the selected action capability";
}

export class ObjectiveLoopRuntime {
  constructor(
    private plugins: PluginRegistry,
    private actionExecutor: ObjectiveActionExecutor,
    private compatibilityPlanner?: ObjectiveDecisionPlanner,
    private canonicalPlanner: Planner = new LLMPlanner(plugins),
  ) {}

  /** Inline interpretation of a read-only admitted P6 frontier. Logical step and
   * query budgets remain canonical; no P7 owner, child job or effect is created. */
  private async runEconomicReadPlan(params: {
    tenantId: string; workId: string; objectiveLoopId: string; signal?: AbortSignal; workforceAssignmentId?: string;
  }, initialLoop: typeof workObjectiveLoops.$inferSelect, controller: typeof workObjectiveSteps.$inferSelect,
  plan: typeof workPlanRevisions.$inferSelect, leaseOwner: string): Promise<ObjectiveIterationOutcome> {
    const condition = parseObjectiveSuccessCondition(initialLoop.successCondition);
    const accepted = economicReadAcceptanceRequests(condition), graph = graphFromPersistence(plan.planGraph);
    const goal = isRecord(plan.goalSpec) ? plan.goalSpec : {};
    const matchesAccepted = (request: unknown) => accepted?.some(item => planningHash(item) === planningHash(request)) === true;
    // A terminal read boundary may be reached after its last query step already
    // finished. Close the parent through its existing Work transition owner,
    // without rewriting a completed query step or inventing an execution child.
    const block = async (reason: string): Promise<ObjectiveIterationOutcome> => withTenant(params.tenantId, async db => {
      await lockTenantMaterialCutTx(db, params.tenantId);
      await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE tenant_id=${params.tenantId} AND id=${initialLoop.id} FOR NO KEY UPDATE`);
      await db.execute(sql`SELECT id FROM ${works} WHERE tenant_id=${params.tenantId} AND id=${params.workId} FOR NO KEY UPDATE`);
      const [current] = await db.select().from(workObjectiveLoops).where(and(
        eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, initialLoop.id))).limit(1);
      if (!current || current.revision !== initialLoop.revision || current.leaseOwner !== leaseOwner
          || ["completed", "cancelled", "failed", "blocked"].includes(current.state)) return current?.state ?? "blocked";
      const [selected] = await db.select({ id: workPlanRevisions.id }).from(workPlanRevisions).where(and(
        eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.workId, params.workId),
        eq(workPlanRevisions.status, "active"))).limit(1);
      if (selected?.id !== plan.id) return current.state;
      await db.update(workObjectiveLoops).set({ state: "blocked", reason, nextStep: "Repair the original native read boundary or explicitly redirect it.",
        nextRunAt: null, leaseOwner: null, leaseUntil: null, updatedAt: new Date() }).where(eq(workObjectiveLoops.id, current.id));
      await db.update(workPlanRevisions).set({ status: "blocked" }).where(and(
        eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.id, plan.id), eq(workPlanRevisions.status, "active")));
      await db.update(workObjectiveSteps).set({ phase: "finished", executionState: "cancelled", iterationOutcome: "cancelled",
        decisionReason: "The original private financial read boundary is blocked.", claimOwner: null, claimUntil: null,
        completedAt: new Date() }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId),
        eq(workObjectiveSteps.objectiveLoopId, current.id), sql`${workObjectiveSteps.completedAt} IS NULL`,
        sql`(${workObjectiveSteps.claimOwner}=${leaseOwner} OR ${workObjectiveSteps.executionState}='scheduled')`));
      await db.update(outcomePackRuns).set({ status: "blocked", blockedReason: reason, updatedAt: new Date() })
        .where(and(eq(outcomePackRuns.tenantId, params.tenantId), eq(outcomePackRuns.objectiveLoopId, current.id)));
      await transitionWorkTx(db, params.tenantId, params.workId, "blocked", "objective_economic_read_blocked",
        { objectiveLoopId: current.id, planRevisionId: plan.id, code: "OBJECTIVE_ECONOMIC_READ_BOUNDARY_UNAVAILABLE", reason });
      return "blocked";
    });
    let firstController = controller.executionRole !== "node" && !controller.planNodeId ? controller.id : undefined;
    const maxRounds = Math.min(256, initialLoop.maxNodeAttempts + initialLoop.maxQueries + 1);
    try {
      const acquired = await withTenant(params.tenantId, db => db.update(workObjectiveLoops).set({
        leaseOwner, leaseUntil: new Date(Date.now() + 30_000), updatedAt: new Date(),
      }).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, initialLoop.id),
        eq(workObjectiveLoops.revision, initialLoop.revision), eq(workObjectiveLoops.state, "continue"),
        sql`(${workObjectiveLoops.leaseOwner}=${leaseOwner} OR ${workObjectiveLoops.leaseUntil} IS NULL OR ${workObjectiveLoops.leaseUntil}<=now())`))
        .returning({ id: workObjectiveLoops.id }));
      if (!acquired.length) return initialLoop.state;
      if (!accepted || economicObjectiveRequestsPositiveEffect(initialLoop.objective, accepted)
          || params.workforceAssignmentId || plan.objectiveLoopId !== initialLoop.id
          || planningHash(goal.successCondition) !== planningHash(condition)
          || graph.nodes.some(node => node.kind === "query" ? !matchesAccepted(node.request) : node.kind !== "check")
          || controller.executionRole !== "node" && controller.planNodeId) {
        return await block("Financial Objective reads require an unchanged explicit metadata-only acceptance and native inline provenance; general or legacy assigned paths are blocked.");
      }
      const original = await originalEconomicObjectiveContext(params.tenantId, params.workId, initialLoop.id);
      if (plan.workInputId !== original.input.id || goal.workInputId !== original.input.id || goal.workId !== params.workId)
        return await block("The selected financial plan is not bound to its original accepted human input.");
      const priorAssignments = await withTenant(params.tenantId, db => db.select({ id: workforceAssignments.id }).from(workforceAssignments)
        .where(and(eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.objectiveLoopId, initialLoop.id),
          sql`${workforceAssignments.state} NOT IN ('completed','failed','cancelled','reassigned')`)).limit(1));
      if (priorAssignments.length) return await block("A legacy physical assignment cannot be substituted for native private read custody.");
      for (let round = 0; round < maxRounds; round++) {
        if (params.signal?.aborted) throw new Error("Financial Objective read was aborted.");
        const [loop] = await withTenant(params.tenantId, db => db.select().from(workObjectiveLoops).where(and(
          eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, initialLoop.id))).limit(1));
        const active = await activeWorkPlanRevision(params.tenantId, params.workId);
        if (!loop || loop.revision !== initialLoop.revision || active?.id !== plan.id) return loop?.state ?? "blocked";
        if (["blocked", "completed", "failed", "cancelled"].includes(loop.state)) return loop.state;
        if (loop.deadlineAt <= new Date()) return await block("The original Objective read deadline expired.");
        const renewed = await withTenant(params.tenantId, db => db.update(workObjectiveLoops).set({
          leaseUntil: new Date(Date.now() + 30_000), updatedAt: new Date(),
        }).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, loop.id),
          eq(workObjectiveLoops.revision, loop.revision), eq(workObjectiveLoops.leaseOwner, leaseOwner)))
          .returning({ id: workObjectiveLoops.id }));
        if (!renewed.length) return loop.state;
        let pending = await withTenant(params.tenantId, db => db.select().from(workObjectiveSteps).where(and(
          eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, loop.id),
          eq(workObjectiveSteps.planRevisionId, plan.id), eq(workObjectiveSteps.objectiveRevision, loop.revision),
          eq(workObjectiveSteps.executionRole, "node"), sql`${workObjectiveSteps.completedAt} IS NULL`))
          .orderBy(asc(workObjectiveSteps.stepNumber)).limit(257));
        if (pending.length > 256) return await block("The native read frontier exceeds its finite step bound.");
        if (!pending.length) {
          const slots = loop.maxSteps - loop.stepCount + (firstController ? 1 : 0);
          if (slots <= 0) return await block("The original Objective step budget is exhausted.");
          const reservation = await reserveReadyPlanFrontier({
            tenantId: params.tenantId, workId: params.workId, objectiveLoopId: loop.id,
            expectedObjectiveRevision: loop.revision, planRevisionId: plan.id,
            controllerStepId: firstController, maxReady: Math.min(loop.maxParallelNodes, slots),
          });
          firstController = undefined;
          if (reservation.state !== "reserved") return await block(
            "The canonical financial read frontier is not dispatchable within its original plan, budget, deadline and recovery fences.");
          pending = reservation.reservations.map(item => item.step);
        }
        for (const reserved of pending) {
          const claimed = await claimStep(params.tenantId, loop.id, leaseOwner, loop.revision, reserved.stepNumber);
          if (claimed.terminal || !claimed.step) return claimed.loop.state;
          const node = graph.nodes.find(item => item.id === claimed.step!.planNodeId);
          if (!node) return await block("The financial read step is outside its immutable PlanGraph.");
          const currency = await currentIterationState(params.tenantId, loop.id, claimed.step.id, loop.revision, leaseOwner);
          if (!currency.current) return currency.state;
          if (node.kind === "query") {
            const request = EconomicReadRequestSchema.parse(node.request);
            await executeTenantOperationalQuery(params.tenantId, request, {
              workId: params.workId, workInputId: original.input.id,
              userId: original.ctx.userId, employeeId: original.ctx.employeeId,
              objectiveClaim: { stepId: claimed.step.id, leaseOwner },
            });
            const reply = await readObjectiveEconomicQueryReply(original.ctx, {
              workId: params.workId, workInputId: original.input.id, objectiveStepId: claimed.step.id,
            });
            await finishIteration({
              tenantId: params.tenantId, loop: claimed.loop, step: claimed.step, outcome: "continue",
              reason: "The selected query has an original-principal private canonical reply.",
              decision: planDecision(node), queryExecutionId: reply.query.result.execution.id,
              observation: { kind: "private_economic_query", intent: request.intent,
                queryExecutionId: reply.query.result.execution.id, status: "succeeded" },
              progressMade: true, economicReadBoundary: true,
            });
            continue;
          }
          if (node.kind !== "check") return await block("Financial facts cannot be consumed by an ordinary action or model context.");
          const completedQueries = await withTenant(params.tenantId, db => db.select({ nodeId: workObjectiveSteps.planNodeId })
            .from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, params.tenantId),
              eq(workObjectiveSteps.objectiveLoopId, loop.id), eq(workObjectiveSteps.planRevisionId, plan.id),
              eq(workObjectiveSteps.objectiveRevision, loop.revision), eq(workObjectiveSteps.executionState, "completed"),
              sql`${workObjectiveSteps.completedAt} IS NOT NULL`, sql`${workObjectiveSteps.queryExecutionId} IS NOT NULL`)).limit(257));
          const completedQueryIds = new Set(completedQueries.map(item => item.nodeId));
          if (graph.nodes.some(item => item.kind === "query" && !completedQueryIds.has(item.id))) {
            // A check may be a causal predecessor of another accepted query.
            // Verify its exact criterion, not a premature whole-goal proof.
            const criterionIndex = Array.isArray(goal.criteria)
              ? goal.criteria.findIndex(item => isRecord(item) && item.id === node.criterionId) : -1;
            const criterion = condition.criteria[criterionIndex];
            if (criterion?.kind !== "canonical_query") return await block("The native check has no original accepted query criterion.");
            const local = await evaluateObjectiveQueryCriterion({ tenantId: params.tenantId, workId: params.workId,
              loopId: loop.id, request: criterion.request, assertion: criterion.assertion, criterionIndex,
              executionKey: `objective:${loop.id}:step:${claimed.step.stepNumber}:success:criterion:${criterionIndex}` });
            if (!local.satisfied || !local.queryExecutionId) return await block("The check's original native query criterion is not currently verified.");
            await finishIteration({
              tenantId: params.tenantId, loop: claimed.loop, step: claimed.step, outcome: "continue",
              reason: "The original query criterion is verified; other accepted query branches remain.",
              decision: planDecision(node),
              criterionVerification: { index: criterionIndex, kind: "canonical_query", satisfied: local.satisfied,
                basis: local.basis, evidenceRefs: local.evidenceRefs, observed: local.observed },
              observation: { kind: "private_economic_criterion", criterionId: node.criterionId, criterionIndex,
                queryExecutionId: local.queryExecutionId, satisfied: true },
              progressMade: true, economicReadBoundary: true,
            });
            continue;
          }
          const inspection = await inspectCurrentObjectiveSuccessState(params.tenantId, params.workId, loop.id);
          const verification = await evaluateObjectiveSuccessCondition({ tenantId: params.tenantId, workId: params.workId,
            loopId: loop.id, objectiveRevision: loop.revision, stepNumber: claimed.step.stepNumber, condition, inspection, evidence: [] });
          if (verification.state !== "verified") return await block(
            "The original accepted read condition is not currently verified; it was not replaced with a weaker condition.");
          const current = await currentIterationState(params.tenantId, loop.id, claimed.step.id, loop.revision, leaseOwner);
          if (!current.current) return current.state;
          const proof: CompletionProof = { version: 1, finalPlanRevisionId: plan.id, planRevisionId: plan.id,
            planSemanticHash: plan.semanticHash, goalSemanticHash: graph.goalHash,
            successConditionHash: planningHash(condition), verified: true, verifiedAt: verification.checkedAt,
            verification: verification as unknown as Record<string, unknown>, evidenceRefs: completionEvidenceRefs(verification) };
          return (await finishIteration({
            tenantId: params.tenantId, loop: claimed.loop, step: claimed.step, outcome: "completed",
            reason: "The unchanged accepted private-query condition is currently verified.",
            decision: planDecision(node), successVerification: verification,
            observation: { privateQueryExecutionIds: verification.queryExecutionIds, completionProof: proof },
            progressMade: true, economicReadBoundary: true,
            economicReadCompletion: { kind: "NATIVE_READ_COMPLETED_VERIFIED", workInputId: original.input.id, proof, verification },
          })).outcome;
        }
      }
      return await block("The finite native financial read iteration bound was exhausted.");
    } catch (failure) {
      if (failure instanceof EconomicReadCompletionSuperseded) return "continue";
      // A real private INSERT or post-commit finalization fault leaves the exact
      // unfinished node recoverable. Never persist financial SQL parameters.
      throw new Error("The native private economic read could not finish; resume its original current step explicitly.");
    } finally { await releaseLease(params.tenantId, initialLoop.id, leaseOwner); }
  }

  async runIteration(params: {
    tenantId: string;
    workId: string;
    objectiveLoopId: string;
    expectedRevision?: number;
    expectedStepNumber?: number;
    workforceAssignmentId?: string;
    workforceRecoveryAssignmentId?: string;
    /** Existing Objective jobs defer; direct/manual invocations may execute the
     * same governed assignment inline without bypassing assignment/lease checks. */
    deferToWorkforceJob?: boolean;
    workforceLeaseOwner?: string;
    finishStandingDelivery?: FinishStandingDelivery;
    prepareStandingDelivery?: (stepId: string, revision: number, effectId: string, proof: CompletionProof) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<ObjectiveIterationOutcome> {
    const expired = await withTenant(params.tenantId, async db => {
      const [due] = await db.select({ id: workObjectiveLoops.id }).from(workObjectiveLoops).where(and(
        eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId),
        eq(workObjectiveLoops.id, params.objectiveLoopId), sql`${workObjectiveLoops.deadlineAt} <= ${objectiveClock()}`,
      )).limit(1);
      if (due) return expireObjectiveTx(db, params.tenantId, params.objectiveLoopId, params.workId);
    });
    if (expired) return expired.state;
    const leaseOwner = params.workforceLeaseOwner ?? randomUUID();
    const economicPlan = await activeWorkPlanRevision(params.tenantId, params.workId);
    const financialPlan = economicPlan && graphFromPersistence(economicPlan.planGraph).nodes.some(node =>
      node.kind === "query" && isEconomicReadIntent(node.request.intent));
    let expectedStepNumber = params.expectedStepNumber;
    let controllerOnly = params.deferToWorkforceJob === true && !params.workforceAssignmentId;
    if (!economicPlan) {
      // Exact post-CompletionProof/pre-loop-commit recovery; never reopen a
      // historical plan or replace its accepted condition with a new query.
      const recovery = await withTenant(params.tenantId, db => db.select({ step: workObjectiveSteps, plan: workPlanRevisions,
        condition: workObjectiveLoops.successCondition }).from(workObjectiveSteps)
        .innerJoin(workPlanRevisions, and(eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.id, workObjectiveSteps.planRevisionId)))
        .innerJoin(workObjectiveLoops, and(eq(workObjectiveLoops.tenantId, params.tenantId),
          eq(workObjectiveLoops.id, workObjectiveSteps.objectiveLoopId), eq(workObjectiveLoops.revision, workObjectiveSteps.objectiveRevision)))
        .where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.workId, params.workId),
          eq(workObjectiveSteps.objectiveLoopId, params.objectiveLoopId), eq(workObjectiveSteps.executionRole, "node"),
          eq(workPlanRevisions.status, "completed"), sql`${workObjectiveSteps.completedAt} IS NULL`,
          sql`EXISTS(SELECT 1 FROM jsonb_array_elements(${workPlanRevisions.planGraph}->'nodes') n
            WHERE n->>'id'=${workObjectiveSteps.planNodeId} AND n->>'kind'='check')`))
        .orderBy(asc(workObjectiveSteps.stepNumber)).limit(1));
      const candidate = recovery[0];
      if (candidate && economicReadAcceptanceRequests(candidate.condition)
          && isRecord(candidate.plan.completionProof) && candidate.plan.completionProof.verified === true) {
        const [expected] = expectedStepNumber === undefined ? [] : await withTenant(params.tenantId, db => db.select().from(workObjectiveSteps)
          .where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, params.objectiveLoopId),
            eq(workObjectiveSteps.stepNumber, expectedStepNumber!))).limit(1));
        if (expectedStepNumber === undefined || expected?.planRevisionId === candidate.plan.id && (expected.completedAt || expected.id === candidate.step.id)) {
          expectedStepNumber = candidate.step.stepNumber; controllerOnly = false;
        }
      }
    }
    if (financialPlan && expectedStepNumber !== undefined) {
      const [expected] = await withTenant(params.tenantId, db => db.select().from(workObjectiveSteps).where(and(
        eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, params.objectiveLoopId),
        eq(workObjectiveSteps.stepNumber, expectedStepNumber!))).limit(1));
      if (expected?.planRevisionId === economicPlan!.id && expected.executionRole === "node" && expected.objectiveRevision !== null) {
        if (expected.completedAt) {
          const objectiveRevision = expected.objectiveRevision;
          const [pending] = await withTenant(params.tenantId, db => db.select().from(workObjectiveSteps).where(and(
            eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, params.objectiveLoopId),
            eq(workObjectiveSteps.planRevisionId, economicPlan!.id), eq(workObjectiveSteps.objectiveRevision, objectiveRevision),
            eq(workObjectiveSteps.executionRole, "node"), sql`${workObjectiveSteps.completedAt} IS NULL`))
            .orderBy(asc(workObjectiveSteps.stepNumber)).limit(1));
          expectedStepNumber = pending?.stepNumber;
          if (pending) controllerOnly = false;
        } else controllerOnly = false;
      }
    }
    const claimed = await claimStep(params.tenantId, params.objectiveLoopId, leaseOwner, params.expectedRevision, expectedStepNumber,
      controllerOnly, params.workforceRecoveryAssignmentId, params.workId);
    if (claimed.terminal || !claimed.step) return claimed.loop.state;
    const loop = claimed.loop;
    const step = claimed.step;
    if (loop.workId !== params.workId) throw new Error("Objective job Work does not match its loop");
    const underwriting = await withTenant(params.tenantId, db => underwritingAttemptTx(db, params.tenantId, loop.id, loop.workId));
    if (underwriting) {
      try {
        if (underwriting.receipt || underwriting.status === "paused") return loop.state;
        const evidence = underwriting.status === "eligible" ? await verifyRecurringUnderwritingCut({
          auth: { tenantId: params.tenantId, userId: underwriting.definition.ownerId, employeeId: underwriting.definition.ownerId,
            role: "owner", correlationId: params.workId },
        }, {
          baselineRunId: underwriting.definition.baselineRunId,
          sourceRunId: underwriting.obligation.sourceRunId,
          investmentCaseId: underwriting.definition.investmentCaseId,
          modelId: underwriting.definition.modelId,
          sourceModelVersionId: underwriting.obligation.sourceModelVersionId,
          sourceInputHash: underwriting.obligation.sourceInputHash,
        }).catch(error => {
          if (error instanceof PeDomainError) return null;
          throw error;
        }) : null;
        const reason = evidence ? "The exact baseline and source cut passed underwriting replay."
          : underwriting.status === "eligible" ? "The bound underwriting cut did not pass independent replay." : `Underwriting responsibility is ${underwriting.status}.`;
        return (await finishIteration({ tenantId: params.tenantId, loop, step, progressMade: Boolean(evidence),
          outcome: evidence ? "completed" : "blocked", reason, observation: evidence ?? undefined,
          ...(evidence ? { underwritingVerification: evidence, queryIncrement: 1,
            successVerification: { version: 1, state: "verified", conditionHash: planningHash(loop.successCondition), checkedAt: new Date().toISOString(),
              evidence: [], queryExecutionIds: [], results: [{ index: 0, kind: "manual_verification", satisfied: true, basis: reason,
                evidenceRefs: [{ type: "underwriting_run", id: evidence.baselineRunId }, { type: "underwriting_run", id: evidence.sourceRunId }] }] },
          } : {}),
        })).outcome;
      } finally {
        await releaseLease(params.tenantId, loop.id, leaseOwner);
      }
    }
    if (step.executionRole !== "node" && step.stepNumber > loop.maxSteps) {
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Objective stopped at the configured ${loop.maxSteps}-step limit.`, progressMade: false,
        economicReadBoundary: Boolean(economicReadAcceptanceRequests(loop.successCondition)) })).outcome;
    }
    if (new Date() >= loop.deadlineAt) {
      const deadlinePlan = await activeWorkPlanRevision(params.tenantId, params.workId);
      if (deadlinePlan) {
        // Persist deterministic recovery semantics before the controller records
        // the terminal loop transition. The scheduler will classify this as a
        // deadline recovery and cannot reserve new work past the deadline.
        await reserveReadyPlanFrontier({
          tenantId: params.tenantId,
          workId: params.workId,
          objectiveLoopId: loop.id,
          expectedObjectiveRevision: loop.revision,
          planRevisionId: deadlinePlan.id,
          ...(step.executionRole === "node" ? {} : { controllerStepId: step.id }),
          maxReady: loop.maxParallelNodes,
        });
      }
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "failed", reason: deadlineReason, progressMade: false,
        economicReadBoundary: Boolean(economicReadAcceptanceRequests(loop.successCondition)), failure: { deadlineAt: loop.deadlineAt.toISOString() } })).outcome;
    }
    const hasFinancialCondition = parseObjectiveSuccessCondition(loop.successCondition).criteria.some(criterion =>
      criterion.kind === "canonical_query" && isEconomicReadIntent(criterion.request.intent));
    if (hasFinancialCondition && (!economicReadAcceptanceRequests(loop.successCondition)
        || economicObjectiveRequestsPositiveEffect(loop.objective, economicReadAcceptanceRequests(loop.successCondition)))) return (await finishIteration({
      tenantId: params.tenantId, loop, step, outcome: "blocked",
      reason: "This financial Objective has no safely authorizable metadata-only native acceptance; its original condition is unchanged.",
      observation: { code: "OBJECTIVE_ECONOMIC_READ_PROVENANCE_REQUIRED" }, progressMade: false,
      economicReadBoundary: true,
    })).outcome;
    if (economicPlan && (financialPlan || economicReadAcceptanceRequests(loop.successCondition)))
      return this.runEconomicReadPlan(params, loop, step, economicPlan, leaseOwner);
    const execution = economicReadAcceptanceRequests(loop.successCondition)
      ? await originalEconomicObjectiveContext(params.tenantId, params.workId, loop.id)
      : await workExecutionContext(params.tenantId, params.workId);
    if (!execution) return (await finishIteration({
      tenantId: params.tenantId, loop, step, outcome: "blocked", progressMade: false,
      reason: "The current Work owner no longer has access. An authorized owner must take over before Work can continue.",
      observation: { code: "objective_owner_unavailable" },
    })).outcome;
    const { ctx, work } = execution;
    const mandateCondition = parseObjectiveSuccessCondition(loop.successCondition).economic;
    const isMission = Boolean(mandateCondition);
    if (isMission && step.executionRole === "node") {
      const fence = await fenceMissionNode(ctx, loop, step, scheduleIterationTx, params.workforceAssignmentId);
      if (fence === "restaff") {
        await releaseLease(params.tenantId, loop.id, leaseOwner);
        await recoverMissionNode(loop);
      }
      if (fence) return "continue";
    }
    const mandateDispatch = isMission && step.executionRole !== "node"
      ? await advanceMission(ctx, loop, step, scheduleIterationTx, params.signal) : null;
    if (mandateDispatch && mandateDispatch.outcome !== "dispatch") return mandateDispatch.outcome;
    let inspection: ObjectiveInspection;
    let inspectionHash: string;
    try {
      const inspected = await inspectCanonicalState(params.tenantId, params.workId, loop, step, ctx);
      inspection = inspected.inspection;
      inspectionHash = inspected.inspectionHash;
    } catch (error) {
      const failure = failureShape(error);
      if (error instanceof StandaloneReadScopeError || /^Authority denied/i.test(String(failure.message))) {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: String(failure.message), progressMade: false, failure })).outcome;
      }
      const recovery = await recordIterationFailure(loop, step.id, leaseOwner, failure);
      if (recovery.kind === "superseded") return recovery.state;
      if (recovery.kind === "exhausted") {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "failed", reason: "Canonical inspection exhausted its configured recovery attempts.", progressMade: false, failure })).outcome;
      }
      await releaseLease(params.tenantId, loop.id, leaseOwner);
      throw error;
    }
    const active = await activeWorkPlanRevision(params.tenantId, params.workId);
    if (!active && step.planRevisionId) {
      const [completedPlan] = await withTenant(params.tenantId, (db) => db.select().from(workPlanRevisions).where(and(
        eq(workPlanRevisions.tenantId, params.tenantId),
        eq(workPlanRevisions.id, step.planRevisionId!),
        eq(workPlanRevisions.workId, params.workId),
        eq(workPlanRevisions.status, "completed"),
      )).limit(1));
      const proof = isRecord(completedPlan?.completionProof) ? completedPlan.completionProof : null;
      const verification = proof && isRecord(proof.verification) ? proof.verification as unknown as ObjectiveSuccessVerification : null;
      if (proof?.verified === true && verification?.state === "verified") {
        if (economicReadAcceptanceRequests(loop.successCondition)) {
          const current = await evaluateObjectiveSuccessCondition({ tenantId: params.tenantId, workId: params.workId,
            loopId: loop.id, objectiveRevision: loop.revision, stepNumber: step.stepNumber, condition: parseObjectiveSuccessCondition(loop.successCondition),
            inspection: await inspectCurrentObjectiveSuccessState(params.tenantId, params.workId, loop.id), evidence: [] });
          if (current.state !== "verified" || proof.successConditionHash !== planningHash(loop.successCondition)
              || completedPlan?.workInputId !== inspection.work.workInputId
              || planningHash(current.queryExecutionIds) !== planningHash(verification.queryExecutionIds))
            return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked",
              reason: "The original private read CompletionProof cannot finish without current original-principal/source rights.",
              progressMade: false, economicReadBoundary: true })).outcome;
        }
        return (await finishIteration({
          tenantId: params.tenantId,
          loop,
          step,
          outcome: "completed",
          reason: "Recovered a verified CompletionProof persisted before the prior Objective worker stopped.",
          decision: DecisionSchema.safeParse(step.decision).success ? step.decision as ObjectiveDecision : undefined,
          observation: { recoveredCompletionProof: proof },
          successVerification: verification,
          spokenSummary: verifiedCanonicalReadSummary(loop.successCondition, verification),
          progressMade: true,
          economicReadBoundary: Boolean(economicReadAcceptanceRequests(loop.successCondition)),
          ...(economicReadAcceptanceRequests(loop.successCondition)
            ? { economicReadCompletion: { kind: "NATIVE_READ_COMPLETED_VERIFIED" as const,
                workInputId: String(completedPlan?.workInputId ?? inspection.work.workInputId),
                proof: proof as unknown as CompletionProof, verification } }
            : {}),
        })).outcome;
      }
    }
    // A generation-pinned specialist cannot become a controller for a new
    // Plan after inspection races replacement. Never rebind its logical step.
    if (step.executionRole === "node") {
      const inspectedCurrency = await currentIterationState(params.tenantId, loop.id, step.id, loop.revision, leaseOwner);
      if (active?.id !== step.planRevisionId || !inspectedCurrency.current) return inspectedCurrency.state;
    }

    // PostgreSQL jsonb::text adds whitespace to the wire JSON measured by
    // bounded(). Leave headroom below the table's 128 KiB inspection check.
    await withTenant(params.tenantId, (db) => db.update(workObjectiveSteps).set({ inspection: bounded(inspection, 104_000) as object, inspectionHash, phase: "deciding" }).where(eq(workObjectiveSteps.id, step.id)));
    await markObjectiveWakeConsumed(params.tenantId, loop.id, loop.revision);

    const isPortfolioRebate = parseObjectiveSuccessCondition(loop.successCondition).documentDecisionKind === "portfolio_rebate";
    const pauseUnresolved = async (planId?: string) => {
      if (params.workforceAssignmentId) return null;
      const rebateInspection = isPortfolioRebate
        ? await inspectCurrentObjectiveSuccessState(params.tenantId, params.workId, loop.id) : null;
      const unresolved = unresolvedEffect(rebateInspection ?? inspection);
      if (!unresolved) return null;
      // The signed economic controller can compile only scoped observation
      // or non-sealing checks. A pending transaction keeps its owner, wait,
      // approval and replay fence. Never displace a live effect plan.
      if (mandateDispatch?.outcome === "dispatch" && (!active ||
          graphFromPersistence(active.planGraph).nodes.every(n => n.kind === "check" ||
            n.kind === "query" && n.request.intent === "pe_world_state"))) return null;
      const rebateReadback = rebateInspection
        ? portfolioRebateReadback(rebateInspection.businessEffects,
          { tenantId: params.tenantId, planRevisionId: planId, loopId: loop.id, workId: params.workId })
        : undefined;
      return (await finishIteration({
        tenantId: params.tenantId, loop, step, outcome: unresolved.outcome, reason: unresolved.reason,
        nextStep: unresolved.outcome === "awaiting_approval" ? "Resume this same objective after authorization." : "Observe the durable result when its exact event arrives.",
        observation: { canonicalInspectionHash: inspectionHash, ...(rebateReadback ? { rebateReadback } : {}) }, progressMade: false,
        durableWait: { waitFor: unresolved.waitFor, conditionSummary: unresolved.reason,
          observedActionStatus: rebateInspection?.actions.find(action => action.id === unresolved.waitFor.domainActionId)?.status },
      })).outcome;
    };
    const paused = await pauseUnresolved(active?.id);
    if (paused) return paused;

    let planRevisionId: string;
    let planSemanticHash: string;
    let planGoalHash: string;
    let planNode: PlanNode;
    let plannerAttemptId: string;
    let decision: ObjectiveDecision;
    const [latestHistoricalPlan] = !active ? await withTenant(params.tenantId, (db) => db.select().from(workPlanRevisions).where(and(
      eq(workPlanRevisions.tenantId, params.tenantId),
      eq(workPlanRevisions.workId, params.workId),
    )).orderBy(desc(workPlanRevisions.revision)).limit(1)) : [];
    if (!active && latestHistoricalPlan?.status === "completed") {
      throw new Error("A completed PlanRevision exists without a recoverable Objective CompletionProof binding");
    }
    const lineageParent = active ?? latestHistoricalPlan ?? null;
    let activeGraph: PlanGraph | null = null;
    let activeNode: PlanNode | null = null;
    let replanCause: PlanReplanCause = "observation";
    let prefetchedReservation: FrontierReservationResult | null = null;
    // Direct callers also need a real reserved node. A controller is not a
    // physical generation, even when a compatibility planner was supplied.
    const canonicalController = !params.workforceAssignmentId && step.executionRole !== "node"
      && (isMission || params.deferToWorkforceJob && !this.compatibilityPlanner);
    if (active) {
      activeGraph = graphFromPersistence(active.planGraph);
      if (step.planRevisionId === active.id && step.planNodeId) {
        // Exact crash resume: the unfinished Objective step retains ownership of
        // the same immutable node and deterministic action/query idempotency key.
        activeNode = activeGraph.nodes.find((node) => node.id === step.planNodeId)
          ?? (() => { throw new Error("Objective step references a node outside its active PlanRevision"); })();
      } else if (canonicalController) {
        // For the production path, the durable frontier reservation is the sole
        // scheduling authority. It sees in-flight claims as well as completed
        // observations, so independent branches are neither serialized nor
        // accidentally duplicated by a controller-only compatibility projection.
        const reservation = await reserveReadyPlanFrontier({
          tenantId: params.tenantId,
          workId: params.workId,
          objectiveLoopId: loop.id,
          expectedObjectiveRevision: loop.revision,
          planRevisionId: active.id,
          controllerStepId: step.id,
          maxReady: isMission ? mandateDispatch?.reviewGroups?.length || 1 : loop.maxParallelNodes,
        });
        if (reservation.state === "reserved") {
          prefetchedReservation = reservation;
          activeNode = reservation.reservations[0]!.unit.node;
        } else if (reservation.state === "waiting") {
          return (await finishIteration({
            tenantId: params.tenantId,
            loop,
            step,
            outcome: "waiting",
            reason: "At least one exact logical PlanNode attempt or durable correlation is still in progress.",
            nextStep: "Resume from its generation-pinned completion or wake event.",
            observation: { canonicalInspectionHash: inspectionHash, frontier: reservation.frontier },
            progressMade: false,
          })).outcome;
        } else if (reservation.state === "exhausted") {
          return (await finishIteration({
            tenantId: params.tenantId,
            loop,
            step,
            outcome: "blocked",
            reason: reservation.frontier.reason,
            nextStep: "Produce a verified CompletionProof or explicitly repair the plan lineage.",
            observation: { canonicalInspectionHash: inspectionHash, frontier: reservation.frontier },
            progressMade: false,
          })).outcome;
        } else if (reservation.recoveryDecision.decision === "replan") {
          replanCause = ["observation", "failure", "stale", "timeout"].includes(reservation.frontier.cause)
            ? reservation.frontier.cause as PlanReplanCause
            : "observation";
        } else {
          const recoveryOutcome: ObjectiveIterationOutcome = reservation.recoveryDecision.decision === "cancel" ? "cancelled"
            : reservation.recoveryDecision.decision === "terminal_failure" ? "failed"
              : reservation.recoveryDecision.decision === "reconcile" || reservation.recoveryDecision.decision === "wait" ? "waiting"
                : "blocked";
          return (await finishIteration({
            tenantId: params.tenantId,
            loop,
            step,
            outcome: recoveryOutcome,
            reason: reservation.recoveryDecision.reason,
            nextStep: reservation.recoveryDecision.decision === "reconcile"
              ? "Reconcile external reality from canonical provider or BusinessEffect evidence before any retry."
              : "Resolve the durable RecoveryDecision before continuation.",
            observation: { canonicalInspectionHash: inspectionHash, recoveryDecisionId: reservation.recoveryDecision.id, recovery: reservation.recoveryDecision.context },
            progressMade: false,
            failure: recoveryOutcome === "failed" ? reservation.recoveryDecision.context : undefined,
          })).outcome;
        }
      } else if (!this.compatibilityPlanner) {
        // The compatibility planner is a deterministic fixture/legacy adapter that
        // proposes exactly one material decision per call. It still compiles through
        // P6, but deliberately starts a child revision after that material boundary.
        // Canonical CandidatePlan planners use the complete graph frontier below.
        const completedSteps = await withTenant(params.tenantId, (db) => db.select({
          id: workObjectiveSteps.id,
          stepNumber: workObjectiveSteps.stepNumber,
          planNodeId: workObjectiveSteps.planNodeId,
          queryExecutionId: workObjectiveSteps.queryExecutionId,
          domainActionId: workObjectiveSteps.domainActionId,
          iterationOutcome: workObjectiveSteps.iterationOutcome,
          failure: workObjectiveSteps.failure,
          successVerification: workObjectiveSteps.successVerification,
          completedAt: workObjectiveSteps.completedAt,
        }).from(workObjectiveSteps).where(and(
          eq(workObjectiveSteps.tenantId, params.tenantId),
          eq(workObjectiveSteps.objectiveLoopId, loop.id),
          eq(workObjectiveSteps.planRevisionId, active.id),
          sql`${workObjectiveSteps.completedAt} IS NOT NULL`,
        )).orderBy(asc(workObjectiveSteps.stepNumber)));
        const progress = resolvePlanProgress(activeGraph, completedSteps, inspection);
        if (progress.state === "waiting") {
          return (await finishIteration({
            tenantId: params.tenantId,
            loop,
            step,
            outcome: "waiting",
            reason: progress.reason,
            nextStep: "Resume only after the existing exact durable correlation changes state.",
            observation: { canonicalInspectionHash: inspectionHash, waitingPlanRevisionId: active.id, waitingPlanNodeId: progress.node.id },
            progressMade: false,
          })).outcome;
        }
        if (progress.state === "ready") activeNode = progress.node;
        else replanCause = progress.cause;
      }
    }

    if (active && activeGraph && activeNode) {
      planNode = activeNode;
      planRevisionId = active.id;
      planSemanticHash = active.semanticHash;
      planGoalHash = activeGraph.goalHash;
      if (!active.plannerAttemptId) throw new Error("Active Objective PlanRevision has no canonical planner attempt");
      plannerAttemptId = active.plannerAttemptId;
      const persistedDecision = DecisionSchema.safeParse(step.decision);
      decision = planNode.kind === "check" && persistedDecision.success && ["complete", "block", "fail"].includes(persistedDecision.data.kind)
        ? persistedDecision.data
        : planDecision(planNode);
    } else {
      const attempt = await beginPlannerAttempt(params.tenantId, loop.id, step.id, inspectionHash);
      let canonicalAttempt: Awaited<ReturnType<typeof beginCanonicalWorkPlannerAttempt>> | undefined;
      try {
        const latestInput = await latestRoutedWorkInput(params.tenantId, params.workId);
        if (!latestInput) throw new Error("Objective planning requires a durable WorkInput");
        canonicalAttempt = await beginCanonicalWorkPlannerAttempt({
          tenantId: params.tenantId,
          workId: params.workId,
          workInputId: latestInput.id,
          attemptKey: `objective:${loop.id}:revision:${loop.revision}:step:${step.stepNumber}:attempt:${attempt.attempt}`,
          decisionContext: objectiveStateProjection(inspection),
        });
        const inputs = await objectivePlanningInputs({
          tenantId: params.tenantId,
          workId: params.workId,
          plannerAttemptId: canonicalAttempt.id,
          loop,
          inspection,
          ctx,
          plugins: this.plugins,
        });
        if (inputs.workInputId !== latestInput.id) throw new Error("Objective input changed during planning");
        const documentWakeBinding = inputs.verticalKey === "private_equity" && lineageParent?.objectiveLoopId === loop.id
          && lineageParent.workInputId === inputs.workInputId
          ? {
              workId: params.workId, workInputId: inputs.workInputId, objectiveLoopId: loop.id, objectiveRevision: loop.revision,
              incumbentPlanRevisionId: lineageParent.id, incumbentPlanRevision: lineageParent.revision,
            }
          : null;
        const incumbentGoal = documentWakeBinding ? lineageParent?.goalSpec : null;
        const incumbentCondition = isRecord(incumbentGoal) ? incumbentGoal.successCondition : null;
        const documentDecisionKind = isRecord(incumbentCondition) ? incumbentCondition.documentDecisionKind : undefined;
        const sourcingDecision = documentWakeBinding && documentDecisionKind === "sourcing"
          ? await evaluateSourcingWake(ctx, documentWakeBinding) : null;
        const eligibilityDecision = documentWakeBinding && (documentDecisionKind === "eligibility" || documentDecisionKind === "portfolio_rebate")
          ? await evaluateEligibilityDistributionWake(ctx, documentWakeBinding, documentDecisionKind) : null;
        const acquisitionDecision = documentWakeBinding && documentDecisionKind === undefined
          ? await evaluateAcquisitionWake(ctx, documentWakeBinding) : null;
        const diligenceDecision = documentWakeBinding && documentDecisionKind === undefined && !acquisitionDecision
          ? await evaluateDiligenceWake(ctx, documentWakeBinding, inspection.work.businessRoot) : null;
        const sourceDecision = sourcingDecision
          ? { sourceRef: "objective.sourcing_indication", versionHash: sourcingDecision.digest }
          : eligibilityDecision
          ? {
              sourceRef: eligibilityDecision.method === PORTFOLIO_REBATE_METHOD
                ? "objective.portfolio_service_rebate" : "objective.eligibility_distribution",
              versionHash: eligibilityDecision.digest,
            }
          : acquisitionDecision ? { sourceRef: "objective.acquisition_funding", versionHash: acquisitionDecision.digest }
          : diligenceDecision ? { sourceRef: "objective.diligence_earnings", versionHash: diligenceDecision.digest } : null;
        if (sourceDecision) {
          inputs.snapshot = buildPlanningWorldSnapshot({
            ...inputs.snapshot,
            canonicalVersions: [...inputs.snapshot.canonicalVersions, sourceDecision],
          });
        }
        // A typed supplier plan is derived solely from current, authorized source
        // facts and the original Work criteria. A handoff neither needs nor
        // transfers the creator's private thread. Consult it only in a branch
        // that explicitly consumes conversational context; that loader retains
        // its normal owner checks and failures.
        const metadataOnly = economicReadAcceptanceRequests(loop.successCondition);
        const scope = { ctx, workId: params.workId, workInputId: inputs.workInputId };
        const privateConversation = () => loadWorkInputConversation({ ...scope, handoff: true });
        let planning: PlanningResult;
        let compatibilityDecision: ObjectiveDecision | undefined;
        let mission: PlannerMission;
        const monitoringSelectedSource = inputs.selectedDocument && loop.maxActions === 0 && requestsDocumentWatch(loop.objective);
        if (mandateDispatch?.outcome === "dispatch") {
          if (planningHash(inputs.snapshot.businessRoot) !== planningHash(mandateDispatch.request.root))
            throw new SelectedDocumentUnavailable("The accepted investigation subject is no longer available.");
          inputs.snapshot = buildPlanningWorldSnapshot({ ...inputs.snapshot, canonicalVersions: [
            ...inputs.snapshot.canonicalVersions, { sourceRef: "objective.mandate", versionHash: "sha256:" + mandateDispatch.evidenceDigest },
          ] });
          const review = mandateDispatch.review;
          const subject = mandateDispatch.activity ?? "eligible_population";
          const inspectKey = "inspect_" + subject;
          const reviewKeys = ["recover", "learn", "invent"];
          const probes = (mandateDispatch.reviewGroups ?? []).map(i => ({
            kind: "check" as const, key: "exposure_" + i,
            criterionId: inputs.goal.criteria.find(c => c.criterion.kind === "manual_verification")!.id,
            observation: reviewAssertion(mandateDispatch.evidenceDigest, i),
          }));
          planning = await new LLMPlanner(this.plugins).compileCandidatePlans({
            candidates: probes.length ? [{ version: 1, candidateKey: "test_independent_exposures",
              nodes: [...probes, ...inputs.goal.criteria.map((c,i) => ({
                key: "guard_" + i, kind: "check" as const, criterionId: c.id, dependsOn: probes.map(p => p.key),
              }))] }] : review ? [{ version: 1, candidateKey: review + "_failed_investigation",
              nodes: inputs.goal.criteria.map((c, i) => {
                const key = reviewKeys[i] ?? "requirement_" + i;
                return { key, kind: "check" as const, criterionId: c.id, dependsOn: key === review ? [] : [review] };
              }) }] : [{ version: 1, candidateKey: "investigate_" + subject, nodes: [
              { key: inspectKey, kind: "query", request: mandateDispatch.request, supports: inputs.goal.criteria.map(c => c.id) },
              ...inputs.goal.criteria.map((c, i) => ({ key: "verify_" + i, kind: "check" as const,
                criterionId: c.id, dependsOn: [inspectKey] })),
            ] }], tenantContext: ctx, verticalKey: inputs.verticalKey, goal: inputs.goal,
            constraints: inputs.constraints, snapshot: inputs.snapshot, useDatabase: true,
          });
        } else if (!monitoringSelectedSource && eligibilityDecision?.method === PORTFOLIO_REBATE_METHOD && eligibilityDecision.recommendation === "switch_to_revised") {
          planning = await new LLMPlanner(this.plugins).compileCandidatePlans({
            candidates: [{ version: 1, candidateKey: "verify_portfolio_rebate_credit",
              nodes: inputs.goal.criteria.map((criterion, index) => ({
                key: `check_${index}`, kind: "check", criterionId: criterion.id,
              })) }],
            tenantContext: ctx,
            verticalKey: inputs.verticalKey,
            goal: inputs.goal,
            constraints: inputs.constraints,
            snapshot: inputs.snapshot,
            useDatabase: true,
          });
        } else if (inputs.selectedDocument) {
          if (!(await canRegisterDocumentWake(ctx, params.workId, inputs.selectedDocument))) {
            throw new SelectedDocumentUnavailable("The selected document is unavailable for revision monitoring. Select an accessible current document.");
          }
          planning = await new LLMPlanner(this.plugins).compileCandidatePlans({
            candidates: [{ version: 1, candidateKey: "monitor_selected_document", nodes: [
              { key: "await_document_revision", kind: "wait", supports: inputs.goal.criteria.map(c => c.id),
                waitFor: { eventType: DOCUMENT_SOURCE_REVISION_EVENT, applicationRef: "current:default",
                  resource: { type: "document", id: inputs.selectedDocument } } },
              ...inputs.goal.criteria.map((criterion, index) => ({
                key: "check_" + index, kind: "check" as const, criterionId: criterion.id, dependsOn: ["await_document_revision"],
              })),
            ] }],
            tenantContext: ctx, verticalKey: inputs.verticalKey, goal: inputs.goal,
            constraints: inputs.constraints, snapshot: inputs.snapshot, useDatabase: true,
          });
        } else if (this.compatibilityPlanner) {
          const { plannerActionTypesForVertical } = await import("./plugin-registry");
          const allowedActionTypes = plannerActionTypesForVertical(this.plugins, inputs.verticalKey);
          mission = metadataOnly ? undefined : await plannerMission(scope, loop.objective);
          const conversationContext = metadataOnly ? null : await privateConversation();
          const proposed = await this.compatibilityPlanner.decide({
            mission,
            conversationContext,
            objective: loop.objective,
            inspection,
            allowedActionTypes,
            actionPayloadSpec: this.plugins.payloadSpecJson(allowedActionTypes),
            remaining: { steps: Math.max(0, loop.maxSteps - loop.stepCount), actions: Math.max(0, loop.maxActions - loop.actionCount), queries: Math.max(0, loop.maxQueries - loop.queryCount) },
            tenantId: params.tenantId,
            workId: params.workId,
            channel: channel(loop.initialChannel),
            signal: params.signal,
            deadlineAt: Math.min(loop.deadlineAt.getTime(), Date.now() + 15_000),
          });
          const parsed = DecisionSchema.safeParse(proposed);
          if (!parsed.success) throw new Error(`Scripted Objective proposal failed schema validation: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
          compatibilityDecision = parsed.data;
          assertMemoryProposal(loop.objective, [{ nodes: [compatibilityDecision] }], mission, !!conversationContext);
          if (compatibilityDecision.kind === "complete") parseObjectiveCompletionEvidence(compatibilityDecision.evidence);
          planning = await new LLMPlanner(this.plugins).compileCandidatePlans({
            candidates: [compatibilityCandidate(compatibilityDecision, inputs.goal)],
            tenantContext: ctx,
            verticalKey: inputs.verticalKey,
            goal: inputs.goal,
            constraints: inputs.constraints,
            snapshot: inputs.snapshot,
            useDatabase: true,
          });
          planning = await assessSelectedMission(planning, mission);
        } else {
          // A retry with the same GoalSpec must learn from the compiler's
          // persisted rejection. The next proposal still passes every hard
          // schema, grounding, authority, and completion check independently.
          const [previousRejected] = await withTenant(params.tenantId, (db) => db.select({
            candidatePlans: workPlannerAttempts.candidatePlans,
            compilationResult: workPlannerAttempts.compilationResult,
          }).from(workPlannerAttempts).where(and(
            eq(workPlannerAttempts.tenantId, params.tenantId),
            eq(workPlannerAttempts.workId, params.workId),
            lt(workPlannerAttempts.attempt, canonicalAttempt!.attempt),
            inArray(workPlannerAttempts.status, ["failed", "timed_out"]),
            sql`${workPlannerAttempts.goalSpec}->>'objective' = ${inputs.goal.objective}`,
            sql`${workPlannerAttempts.goalSpec}->>'workInputId' = ${inputs.goal.workInputId}`,
            sql`${workPlannerAttempts.goalSpec}->'successCondition' = ${JSON.stringify(inputs.goal.successCondition)}::jsonb`,
            isNotNull(workPlannerAttempts.candidatePlans),
          )).orderBy(desc(workPlannerAttempts.attempt)).limit(1));
          const previousCompilation = previousRejected?.compilationResult as { candidates?: Array<{ candidateKey?: string; violations?: unknown[] }> } | null | undefined;
          const conversation = metadataOnly ? null : await privateConversation();
          const operating = metadataOnly ? null : await assembleOperatingContext(ctx, {
            conversationContext: conversation ?? undefined,
            instruction: loop.objective,
            workId: params.workId,
            ...(isRecord(inspection.work.activeContext) ? { activeContext: inspection.work.activeContext } : {}),
            // The durable conversation has an immutable sequence cut. Never read a
            // newer transport session or a tenant-wide index into an older input.
            includeMemory: false,
            includeSemanticMemory: false,
            includeCanonicalBusinessState: false,
          });
          mission = metadataOnly ? undefined : await plannerMission(scope, loop.objective);
          const memory = objectiveConversationMemory(conversation);
          planning = await this.canonicalPlanner.plan(loop.objective, ctx, memory, {
            backgroundObjective: params.deferToWorkforceJob === true && !params.workforceAssignmentId,
            mission,
            modelSelection: latestInput.modelSelection ?? undefined,
            workId: params.workId,
            workInputId: inputs.workInputId,
            plannerAttemptId: canonicalAttempt.id,
            decisionContextHash: canonicalAttempt.decisionContextHash ?? inputs.snapshot.decisionContextHash,
            channel: channel(loop.initialChannel),
            signal: params.signal,
            deadlineAt: Math.min(loop.deadlineAt.getTime(), Date.now() + 30_000),
            planDeadlineAt: loop.deadlineAt.toISOString(),
            ...(loop.maxActions === 0 && inputs.verticalKey === "private_equity" && loop.queryCount + 1 < loop.maxQueries
              ? { reviewAnchor: loop.createdAt.toISOString() } : {}),
            goalSpec: inputs.goal,
            constraints: inputs.constraints,
            planningSnapshot: inputs.snapshot,
            planningContext: inspection,
            operatingContext: operating?.context,
            proposalFeedback: previousRejected && !mission ? {
              candidates: previousRejected.candidatePlans,
              violations: previousCompilation?.candidates?.map((candidate) => ({ candidateKey: candidate.candidateKey, violations: candidate.violations })) ?? [],
            } : undefined,
            parentRevisionId: lineageParent?.id,
            priorVerifiedEffectHashes: inputs.verifiedIrreversibleEffectHashes,
          });
        }
        const selected = await selectPlanRevision({
          planning,
          validateSelectionTx: async db => {
            const check = await lockIterationTx(db, loop, step.id, leaseOwner);
            if (!check.current) throw new Error("mission_unavailable");
            await mission?.assertCurrent(db);
          },
          tenantContext: ctx,
          workId: params.workId,
          workInputId: inputs.workInputId,
          plannerAttemptId: canonicalAttempt.id,
          objectiveLoopId: loop.id,
          parentRevisionId: lineageParent?.id ?? null,
          reason: active ? replanCause : lineageParent ? "redirect" : "initial",
          sourcingDecision,
          eligibilityDecision,
          acquisitionDecision,
          diligenceDecision,
        });
        planRevisionId = selected.planRevisionId;
        planSemanticHash = selected.planSemanticHash;
        planGoalHash = selected.graph.goalHash;
        plannerAttemptId = canonicalAttempt.id;
        planNode = readyRootNode(selected.graph);
        decision = planNode.kind === "check" && compatibilityDecision && ["complete", "block", "fail"].includes(compatibilityDecision.kind)
          ? compatibilityDecision
          : planDecision(planNode);
        if (!canonicalController && !economicReadAcceptanceRequests(loop.successCondition) && (!params.deferToWorkforceJob || params.workforceAssignmentId || this.compatibilityPlanner)) {
          await withTenant(params.tenantId, (db) => db.update(workObjectiveSteps).set({
            planRevisionId,
            planNodeId: planNode.id,
            decisionKind: decision.kind,
            decision,
            decisionReason: decision.reason,
          }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.id, step.id))));
        }
        await finishCanonicalWorkPlannerAttempt({
          tenantId: params.tenantId,
          attemptId: canonicalAttempt.id,
          status: "succeeded",
          plannerResult: {
            planRevisionId,
            planSemanticHash: selected.planSemanticHash,
            selectedCandidateKey: planning.compilation.selected?.candidateKey ?? null,
            planNodeId: planNode.id,
          },
        });
        await finishPlannerAttempt(params.tenantId, attempt.id, "succeeded", this.compatibilityPlanner?.providerName ?? "canonical_candidate_planner", decision);
      } catch (error) {
        const failure = failureShape(error);
        if (canonicalAttempt) await finishCanonicalWorkPlannerAttempt({ tenantId: params.tenantId, attemptId: canonicalAttempt.id, status: failure.timeout ? "timed_out" : "failed", failure });
        await finishPlannerAttempt(params.tenantId, attempt.id, failure.timeout ? "timed_out" : "failed", this.compatibilityPlanner?.providerName ?? "canonical_candidate_planner", undefined, failure);
        if (error instanceof PlanCompilationError && error.discoveryRunId && analysisRequest(loop.objective)) {
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked",
            reason: pendingReview(error.discoveryRunId),
            progressMade: false, failure })).outcome;
        }
        if (error instanceof Error && ["mission_unavailable", "conversation_work_unavailable", "mission_requires_independent_intent"].includes(error.message)) {
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked",
            reason: "The current evidence or authority cannot support this decision. Review the original Work before resuming.", progressMade: false, failure })).outcome;
        }
        if (error instanceof SelectedDocumentUnavailable) {
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked",
            reason: error.message, progressMade: false, failure })).outcome;
        }
        if (error instanceof LLMProviderContextCapacityError || error instanceof ConversationContextCapacityError || error instanceof LLMContextBudgetError) {
          const reason = "Planning stopped because no available model can use the required context. Try a shorter request in a new Investigation, or ask your workspace admin to check the model configuration.";
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason, progressMade: false, failure })).outcome;
        }
        if (error instanceof LLMProviderSelectionError) {
          const reason = "Planning stopped because no configured model is available for this route. Ask your workspace admin to check the planning model configuration.";
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason, progressMade: false, failure })).outcome;
        }
        if (error instanceof InvalidPlannerOutputError) {
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked",
            reason: "Planning stopped because the model could not return a valid plan. Try again or choose another model.", progressMade: false, failure })).outcome;
        }
        const recovery = await recordIterationFailure(loop, step.id, leaseOwner, failure, attempt.attempt);
        if (recovery.kind === "superseded") return recovery.state;
        if (recovery.kind === "exhausted") {
          return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "failed", reason: "Objective candidate planning exhausted its configured recovery attempts.", progressMade: false, failure })).outcome;
        }
        await releaseLease(params.tenantId, loop.id, leaseOwner);
        throw error;
      }
    }

    if (isPortfolioRebate && active?.id !== planRevisionId) {
      const pausedAfterStaging = await pauseUnresolved(planRevisionId);
      if (pausedAfterStaging) return pausedAfterStaging;
    }
    const selectedEconomicPlan = await activeWorkPlanRevision(params.tenantId, params.workId);
    if (selectedEconomicPlan?.id === planRevisionId && (economicReadAcceptanceRequests(loop.successCondition)
      || graphFromPersistence(selectedEconomicPlan.planGraph).nodes.some(node => node.kind === "query" && isEconomicReadIntent(node.request.intent)))) {
      return this.runEconomicReadPlan(params, loop, step, selectedEconomicPlan, leaseOwner);
    }
    if (canonicalController) {
      const reservation = prefetchedReservation ?? await reserveReadyPlanFrontier({
        tenantId: params.tenantId,
        workId: params.workId,
        objectiveLoopId: loop.id,
        expectedObjectiveRevision: loop.revision,
        planRevisionId,
        controllerStepId: step.id,
        maxReady: isMission ? mandateDispatch?.reviewGroups?.length || 1 : loop.maxParallelNodes,
      });
      if (reservation.state === "reserved") {
        const [reservedLoop] = await withTenant(params.tenantId, (db) => db.select().from(workObjectiveLoops).where(and(
          eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, loop.id),
        )).limit(1));
        if (!reservedLoop || reservedLoop.revision !== loop.revision) return reservedLoop?.state ?? loop.state;
        let assigned = 0;
        let humanRequired = 0;
        let failed = 0;
        const assignmentFailures: string[] = [];
        for (const item of reservation.reservations) {
          const requested = await requestWorkforceAssignment({
            tenantId: params.tenantId,
            workId: params.workId,
            planRevisionId,
            node: item.unit.node,
            objectiveLoop: reservedLoop,
            objectiveStepId: item.step.id,
            plugins: this.plugins,
          });
          if (requested.status === "assigned") {
            if (isMission && !params.deferToWorkforceJob && reservation.reservations.length === 1) {
              // Preserve the synchronous API by claiming exactly the same
              // persisted assignment as its retry delivery would claim.
              return this.runIteration({ ...params, expectedRevision: reservedLoop.revision,
                expectedStepNumber: item.step.stepNumber, workforceAssignmentId: requested.assignment.id,
                workforceLeaseOwner: leaseOwner });
            }
            assigned += 1;
            continue;
          }
          if (isMission) {
            await failMissionReservation(reservedLoop, item.step.id, requested.reason, scheduleIterationTx);
            if (reservation.reservations.length > 1) continue;
            return "continue";
          }
          if (requested.status === "human_required") humanRequired += 1;
          else {
            failed += 1;
            assignmentFailures.push(requested.reason);
          }
          await withTenant(params.tenantId, (db) => db.update(workObjectiveSteps).set({
            phase: requested.status === "human_required" ? "observing" : "finished",
            executionState: requested.status === "human_required" ? "waiting" : "failed",
            iterationOutcome: requested.status === "human_required" ? "waiting" : "blocked",
            observation: { workforceStatus: requested.status, capability: capabilityForPlanNode(item.unit.node), ineligibility: requested.ineligibility },
            failure: requested.status === "human_required" ? null : { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE", reason: requested.reason },
            decisionReason: requested.reason,
            completedAt: requested.status === "human_required" ? null : new Date(),
          }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.id, item.step.id), sql`${workObjectiveSteps.completedAt} IS NULL`)));
        }
        if (assigned === 0 && humanRequired > 0 && failed === 0) {
          await withTenant(params.tenantId, (db) => db.update(workObjectiveLoops).set({
            state: "waiting",
            reason: "Every ready PlanNode requires an authenticated human boundary.",
            nextStep: "A human must act through the canonical Authority boundary before continuation.",
            nextRunAt: null,
            updatedAt: new Date(),
          }).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, loop.id), eq(workObjectiveLoops.revision, loop.revision))));
          return "waiting";
        }
        if (failed > 0 && assigned === 0) {
          // The canonical state cannot change merely by planning the same
          // unassignable node again. Stop after one recorded failure instead of
          // burning every action reservation and planner attempt in a loop.
          const reason = [...new Set(assignmentFailures)].join("; ") || "No eligible worker is available for the ready PlanNode.";
          const blocked = await withTenant(params.tenantId, async (db) => {
            const [updated] = await db.update(workObjectiveLoops).set({
              state: "blocked", reason, nextStep: "Configure an eligible AgentProfileRevision, then explicitly continue this Objective.",
              nextRunAt: null, leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
            }).where(and(
              eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, loop.id),
              eq(workObjectiveLoops.revision, loop.revision), eq(workObjectiveLoops.state, "continue"),
            )).returning();
            if (updated) await transitionWorkTx(db, params.tenantId, params.workId, "blocked", "objective_workforce_assignment_unavailable", {
              objectiveLoopId: loop.id, planRevisionId, failedPlanNodes: failed, reason,
            });
            return Boolean(updated);
          });
          return blocked ? "blocked" : "continue";
        }
        return "continue";
      }
      // A concurrent worker/wake/control transition may consume the frontier after
      // inspection. Retire this controller without advancing canonical Work; node
      // completion or an exact wake owns the next delivery.
      await withTenant(params.tenantId, async (db) => {
        await lockTenantMaterialCutTx(db, params.tenantId);
        await db.update(workObjectiveSteps).set({
          phase: "finished",
          executionState: "completed",
          iterationOutcome: reservation.state === "waiting" ? "waiting" : "continue",
          decisionReason: "reason" in reservation.frontier ? reservation.frontier.reason : "The frontier changed before controller retirement.",
          observation: { frontierState: reservation.frontier.state },
          completedAt: new Date(),
        }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.id, step.id), sql`${workObjectiveSteps.completedAt} IS NULL`));
        await db.update(workObjectiveLoops).set({ leaseOwner: null, leaseUntil: null, updatedAt: new Date() }).where(and(
          eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, loop.id), eq(workObjectiveLoops.leaseOwner, leaseOwner),
        ));
      });
      return reservation.state === "waiting" ? "waiting" : reservation.state === "recovery" ? "continue" : loop.state;
    }

    await withTenant(params.tenantId, (db) => db.update(workObjectiveSteps).set({
      planRevisionId,
      planNodeId: planNode.id,
      decisionKind: decision.kind,
      decision,
      decisionReason: decision.reason,
    }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.id, step.id))));
    step.planRevisionId = planRevisionId;
    step.planNodeId = planNode.id;

    const currency = await currentIterationState(params.tenantId, loop.id, step.id, loop.revision, leaseOwner);
    if (!currency.current) {
      await releaseLease(params.tenantId, loop.id, leaseOwner);
      return currency.state;
    }

    const currentPlan = await activeWorkPlanRevision(params.tenantId, params.workId);
    if (currentPlan?.id !== planRevisionId || currentPlan.semanticHash !== planSemanticHash) {
      return (await finishIteration({
        tenantId: params.tenantId,
        loop,
        step,
        outcome: "continue",
        reason: "The selected PlanRevision was superseded before its material node could run; no operation was dispatched.",
        decision,
        observation: { selectedPlanRevisionId: planRevisionId, activePlanRevisionId: currentPlan?.id ?? null },
        progressMade: false,
      })).outcome;
    }

    // P7 interposes only after P6 has selected and revalidated the exact ready
    // node. The assignment cannot select, repair, or broaden the plan.
    await completePriorWaitingAssignments(params.tenantId, loop.id, step.id);
    let assignmentId = params.workforceAssignmentId;
    if (!assignmentId) {
      const requested = await requestWorkforceAssignment({
        tenantId: params.tenantId,
        workId: params.workId,
        planRevisionId,
        node: planNode,
        objectiveLoop: loop,
        objectiveStepId: step.id,
        plugins: this.plugins,
      });
      if (requested.status !== "assigned") {
        return (await finishIteration({
          tenantId: params.tenantId,
          loop,
          step,
          outcome: requested.status === "human_required" ? "waiting" : "blocked",
          reason: requested.reason,
          nextStep: requested.status === "human_required"
            ? "An authenticated human must act through the existing human-only boundary."
            : "Configure or restore an eligible governed AI worker, then explicitly continue this Work.",
          decision,
          observation: { workforceStatus: requested.status, capability: capabilityForPlanNode(planNode), ineligibility: requested.ineligibility },
          progressMade: false,
        })).outcome;
      }
      assignmentId = requested.assignment.id;
      if (params.deferToWorkforceJob) {
        await releaseLease(params.tenantId, loop.id, leaseOwner);
        return "continue";
      }
    }
    const workforceClaim = await claimWorkforceAssignment({ tenantId: params.tenantId, assignmentId, leaseOwner });
    if (workforceClaim.status !== "claimed") {
      await releaseLease(params.tenantId, loop.id, leaseOwner);
      if (workforceClaim.status === "capacity") throw new ComputeCapacityUnavailableError("workforce_profile_slots", 100);
      // A profile can be withdrawn between reservation and claim. Reuse
      // the paid read/check attempt under fresh eligibility. Recovery
      // rechecks the active plan and refuses action nodes and stale work.
      if (isMission && workforceClaim.status === "invalid" && (planNode.kind === "query" || planNode.kind === "check")) {
        await recoverMissionNode(loop);
      } else if (workforceClaim.status === "expired" || workforceClaim.status === "reassigned") {
        await enqueueAssignmentRecovery(params.tenantId, assignmentId);
      }
      return loop.state;
    }
    if (workforceClaim.assignment.workId !== params.workId
      || workforceClaim.assignment.objectiveLoopId !== loop.id
      || workforceClaim.assignment.objectiveStepId !== step.id
      || workforceClaim.assignment.planRevisionId !== planRevisionId
      || workforceClaim.assignment.planNodeId !== planNode.id) {
      await releaseLease(params.tenantId, loop.id, leaseOwner);
      throw new Error("WorkforceAssignment does not bind the exact current P6 ObjectiveStep/PlanNode");
    }
    const workforceCurrency = () => isWorkforceAssignmentCurrent({
      tenantId: params.tenantId,
      assignmentId,
      leaseOwner,
      planRevisionId,
      planNodeId: planNode.id,
      agentRevisionId: workforceClaim.assignment.agentRevisionId,
    });
    const assignmentCurrent = await workforceCurrency();
    if (!assignmentCurrent) {
      await releaseLease(params.tenantId, loop.id, leaseOwner);
      return loop.state;
    }

    await withTenant(params.tenantId, (db) => db.update(workObjectiveSteps).set({ phase: decision.kind === "query" || decision.kind === "action" ? "acting" : "observing", decisionKind: decision.kind, decision, decisionReason: decision.reason, planRevisionId, planNodeId: planNode.id }).where(eq(workObjectiveSteps.id, step.id)));

    if (isMission && planNode.kind === "check" && decision.kind === "complete") {
      params.signal?.throwIfAborted();
      // Compute outside the join lock. The join independently reproduces
      // every result using the bound revision and checks the physical lease.
      const assertion = planNode.assertion;
      const sensitivity = assertion.review === "portfolio_sensitivity" && typeof assertion.index === "number"
        ? await withTenant(ctx.tenantId, async db => {
          const head = await mandateHeadTx(transactionClient(db), ctx.tenantId, loop.workId);
          if (!head || head.dirty || head.current.ownerId !== ctx.userId ||
              head.current.evidenceDigest !== assertion.evidence || head.current.generation !== loop.revision) return;
          return sensitivityReceipt(head.current, Number(assertion.index));
        }, ctx.userId) : undefined;
      params.signal?.throwIfAborted();
      return (await finishIteration({
        tenantId: params.tenantId, loop, step, outcome: "continue", decision,
        missionReviewCriterion: planNode.criterionId, progressMade: true,
        reason: sensitivity ? "Compare the funded fallback after withdrawing one evidence group."
          : "Review the failed investigation without marking any economic criterion satisfied.",
        observation: { criterionId: planNode.criterionId, planNodeId: planNode.id, assignmentId, sensitivity },
      })).outcome;
    }
    if (decision.kind === "complete") {
      if (planNode.kind !== "check") {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: "Completion may only be attempted by a selected PlanGraph check node.", decision, progressMade: false })).outcome;
      }
      const condition = parseObjectiveSuccessCondition(loop.successCondition);
      const evidence = parseObjectiveCompletionEvidence(decision.evidence);
      const completionInspection = await inspectCurrentObjectiveSuccessState(params.tenantId, params.workId, loop.id);
      const acceptsEffect = condition.criteria.some((criterion) => criterion.kind === "decision_evidence" && criterion.accepted.includes("business_effect"));
      const derivedEffect = evidence.length === 0 && acceptsEffect
        ? condition.criteria.some((criterion) => criterion.kind === "private_equity_ic_deck_draft")
          ? icDeckCompletionEvidence(completionInspection)
          : condition.criteria.some((criterion) => criterion.kind === "private_equity_underwriting_scenario")
          ? underwritingCompletionEvidence(completionInspection)
          : condition.criteria.some((criterion) => criterion.kind === "private_equity_ic_preparation")
            ? icReviewCompletionEvidence(completionInspection)
            : null
        : null;
      // A selected calculation can be certified only by re-reading the exact
      // query under current rights. Never use this as a financial outcome.
      const calculation = activeGraph?.nodes.find(n => n.kind === "query" && n.request.intent === "reviewed_analysis_v1");
      const reviewed = calculation?.kind === "query" && analysisRequest(loop.objective) &&
        active?.id === planRevisionId && evidence.length === 0 ? AnalysisQuerySchema.parse(calculation.request) : null;
      const analysisEvidence = reviewed ? { kind: "canonical_query" as const, request: reviewed,
        assertion: { path: ["data", "answerDigest"], operator: "eq" as const, expected: reviewed.answerDigest } } : null;
      const derivedEvidence = analysisEvidence ?? derivedEffect ?? (evidence.length === 0 && !standaloneCanonicalRead(condition)
        ? await standardClosingReadinessEvidence(params.tenantId, params.workId, loop.id, condition)
        : null);
      if (derivedEvidence) evidence.push(derivedEvidence);
      const completionDecision = derivedEvidence
        ? { ...decision, evidence: [...(decision.evidence ?? []), derivedEvidence] }
        : decision;
      if (derivedEvidence) {
        await withTenant(params.tenantId, (db) => db.update(workObjectiveSteps).set({ decision: completionDecision }).where(eq(workObjectiveSteps.id, step.id)));
      }
      const requestedVerificationQueries = condition.criteria.filter((criterion) => criterion.kind === "canonical_query").length
        + evidence.filter((item) => item.kind === "canonical_query").length;
      if (loop.queryCount + requestedVerificationQueries > loop.maxQueries) {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Objective completion verification would exceed the configured ${loop.maxQueries}-query budget.`, decision: completionDecision, observation: { requestedVerificationQueries, remainingQueries: Math.max(0, loop.maxQueries - loop.queryCount) }, progressMade: false })).outcome;
      }
      const successVerification = await evaluateObjectiveSuccessCondition({
        tenantId: params.tenantId,
        workId: params.workId,
        loopId: loop.id,
        objectiveRevision: loop.revision,
        stepNumber: step.stepNumber,
        planRevisionId,
        condition,
        inspection: completionInspection,
        evidence,
      });
      if (successVerification.state === "verified") {
        const currentPlan = await activeWorkPlanRevision(params.tenantId, params.workId);
        if (currentPlan?.id !== planRevisionId || currentPlan.semanticHash !== planSemanticHash) {
          return (await finishIteration({
            tenantId: params.tenantId,
            loop,
            step,
            outcome: "continue",
            reason: "Completion verification raced a newer PlanRevision; current truth must be verified against the new active graph.",
            decision: completionDecision,
            observation: { stalePlanRevisionId: planRevisionId, activePlanRevisionId: currentPlan?.id ?? null, successVerification },
            successVerification,
            progressMade: false,
            queryIncrement: successVerification.queryExecutionIds.length,
          })).outcome;
        }
        const completionProof: CompletionProof = {
          version: 1,
          finalPlanRevisionId: planRevisionId,
          planRevisionId,
          planSemanticHash,
          goalSemanticHash: planGoalHash,
          successConditionHash: planningHash(condition),
          verified: true,
          verifiedAt: successVerification.checkedAt,
          verification: successVerification as unknown as Record<string, unknown>,
          evidenceRefs: completionEvidenceRefs(successVerification),
        };
        if (isPortfolioRebate && params.finishStandingDelivery && params.prepareStandingDelivery) {
          const verified = successVerification.results.find(result => isRecord(result.observed)
            && result.observed.code === "portfolio_rebate_readback_verified")?.observed;
          const effect = completionInspection.businessEffects.find(row => isRecord(verified) && row.id === verified.effectId);
          if (effect?.effect.delta.values.supplierRight)
            await params.prepareStandingDelivery(step.id, loop.revision, effect.id, completionProof);
        }
        if (!isPortfolioRebate) {
          const planCompleted = await completeWorkPlanRevision({ tenantId: params.tenantId, planRevisionId, completionProof: completionProof as unknown as Record<string, unknown> });
          if (!planCompleted) throw new Error("CompletionProof could not complete the active PlanRevision");
        }
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "completed", reason: decision.reason,
          decision: completionDecision, observation: { ...decision.outcome, successVerification, completionProof }, successVerification,
          spokenSummary: reviewed ? verifiedAnalysisSummary(successVerification) : verifiedCanonicalReadSummary(condition, successVerification),
          ...(isPortfolioRebate ? { portfolioCompletionProof: completionProof, finishStandingDelivery: params.finishStandingDelivery } : {}),
          progressMade: true, queryIncrement: successVerification.queryExecutionIds.length })).outcome;
      }
      const failedKinds = successVerification.results.filter((result) => !result.satisfied).map((result) => result.kind);
      if (failedKinds.includes("verified_public_search")) {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked",
          reason: "The search did not return a verifiable answer for this question.",
          nextStep: "Review the retrieved sources or narrow the question before searching again.",
          decision: completionDecision, observation: { successVerification }, successVerification,
          progressMade: false, queryIncrement: successVerification.queryExecutionIds.length })).outcome;
      }
      return (await finishIteration({
        tenantId: params.tenantId,
        loop,
        step,
        outcome: successVerification.state === "blocked" ? "blocked" : "continue",
        reason: `Completion was rejected because the persisted business success condition is not verified: ${failedKinds.join(", ") || "unknown condition"}.`,
        nextStep: successVerification.state === "blocked" ? "Obtain the required manual verification or redirect the objective with an authorized success condition." : "Re-inspect current business state and choose one bounded step toward the unsatisfied success condition.",
        decision: completionDecision,
        observation: { proposedOutcome: decision.outcome, successVerification },
        successVerification,
        progressMade: false,
        queryIncrement: successVerification.queryExecutionIds.length,
      })).outcome;
    }
    if (decision.kind === "block") {
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: decision.reason, nextStep: decision.recovery, decision, observation: { recovery: decision.recovery ?? null }, progressMade: false })).outcome;
    }
    if (decision.kind === "fail") {
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "failed", reason: decision.reason, decision, observation: decision.failure, failure: decision.failure, progressMade: false })).outcome;
    }
    if (decision.kind === "wait") {
      if (planNode.kind !== "wait") {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: "The wait decision does not match the selected PlanGraph node.", decision, progressMade: false })).outcome;
      }
      const deadlineValue = decision.deadlineAt ?? decision.resumeAt;
      const requested = deadlineValue ? new Date(deadlineValue) : null;
      if (requested && (Number.isNaN(requested.getTime()) || requested <= new Date() || requested > loop.deadlineAt)) {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: "The proposed wait deadline was outside the objective's safe deadline.", decision, observation: { requestedDeadlineAt: deadlineValue, objectiveDeadlineAt: loop.deadlineAt.toISOString() }, progressMade: false })).outcome;
      }
      const waitFor = decision.waitFor ?? { eventType: "deadline.reached" };
      const earliest=decision.earliestAt?new Date(decision.earliestAt):undefined;
      if(earliest&&(!Number.isFinite(earliest.getTime())||earliest>loop.deadlineAt||(requested&&earliest>requested)))return (await finishIteration({tenantId:params.tenantId,loop,step,outcome:"blocked",reason:"Wait earliest event time was outside its accepted deadline.",decision,progressMade:false})).outcome;
      return (await finishIteration({
        tenantId: params.tenantId,
        loop,
        step,
        outcome: "waiting",
        reason: decision.reason,
        nextStep: decision.condition ?? waitFor.eventType,
        decision,
        observation: { waitingFor: waitFor, deadlineAt: requested?.toISOString() ?? null, inboundContentTreatment: "untrusted_evidence" },
        progressMade: false,
        scheduledFor: requested,
        durableWait: { waitFor, conditionSummary: decision.condition ?? `Wait for ${waitFor.eventType}`, earliestAt:earliest, deadlineAt: requested },
      })).outcome;
    }

    if (decision.kind === "query") {
      if (planNode.kind !== "query" || planningHash(planNode.request) !== planningHash(decision.request)) {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: "The query does not exactly match the selected immutable PlanGraph node.", decision, progressMade: false })).outcome;
      }
      if (loop.queryCount >= loop.maxQueries && step.budgetReservationKind !== "query") {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Objective exhausted its ${loop.maxQueries}-query budget.`, decision, progressMade: false })).outcome;
      }
      const validated = validateOperationalQueryRequest(decision.request);
      if (validated.success && isEconomicReadIntent(validated.request.intent)) return (await finishIteration({
        tenantId: params.tenantId, loop, step, outcome: "blocked",
        reason: "Financial Objective queries require the native private inline custody boundary.",
        progressMade: false, economicReadBoundary: true,
      })).outcome;
      if (!validated.success) {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Model selected an invalid typed query: ${validated.error}`, decision, progressMade: false })).outcome;
      }
      const authority = await evaluateAuthority(ctx, queryAuthorityRequest(validated.request, params.workId));
      if (authority.outcome !== "allowed") {
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Authority denied the selected query: ${authority.reasonCode}`, decision, authorityDecisionId: authority.id, observation: { authority }, progressMade: false })).outcome;
      }
      try {
        if (isMission) params.signal?.throwIfAborted();
        if (!await workforceCurrency()) {
          await releaseLease(params.tenantId, loop.id, leaseOwner);
          return loop.state;
        }
        const result = await executeTenantOperationalQuery(params.tenantId, validated.request, {
          workId: params.workId,
          userId: ctx.userId,
          employeeId: ctx.employeeId,
          ...(validated.request.intent === "reviewed_analysis_v1" ? {workInputId:typeof inspection.work.workInputId === "string" ? inspection.work.workInputId : undefined} :
            mandateCondition ? { workInputId: mandateCondition.workInputId } :
            ["harness_program_v1","confidential_economic_computation_v1","execution_proof_capsule_v1","organization_transformation_v1"].includes(validated.request.intent) ? {workInputId:active?.workInputId??undefined} : {}),
          executionKey: `objective:${loop.id}:revision:${loop.revision}:step:${step.stepNumber}:decision-query`,
        });
        const executionId = result.execution?.id ?? null;
        const prior = isRecord(loop.lastObservation) ? loop.lastObservation : {};
        const semanticHash = hash(semanticQueryResult(result));
        const observation = { query: validated.request, result: bounded(result, 40_000), semanticHash };
        return (await finishIteration({
          tenantId: params.tenantId, loop, step, outcome: "continue", reason: decision.reason, nextStep: decision.nextStep,
          decision, authorityDecisionId: authority.id, queryExecutionId: executionId, observation,
          missionRead: isMission && result.intent === "pe_world_state" ? result : undefined,
          progressMade: prior.semanticHash !== semanticHash, queryIncrement: 1,
        })).outcome;
      } catch (error) {
        const failure = failureShape(error);
        return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "continue", reason: `Typed query failed; the next iteration must choose a recovery step: ${String(failure.message)}`, nextStep: "Recover from the failed read or block truthfully.", decision, authorityDecisionId: authority.id, observation: { failure }, failure, progressMade: false, queryIncrement: 1 })).outcome;
      }
    }

    if (loop.actionCount >= loop.maxActions && step.budgetReservationKind !== "action") {
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Objective exhausted its ${loop.maxActions}-action budget.`, decision, progressMade: false })).outcome;
    }
    if (planNode.kind !== "action" || planNode.actionType !== decision.actionType || planningHash(planNode.groundedPayload) !== planningHash(decision.payload)) {
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: "The executable action does not exactly match the selected immutable PlanGraph node.", decision, progressMade: false })).outcome;
    }
    const dispatchViolation = await consequentialDispatchViolation({
      tenantId: params.tenantId,
      workId: params.workId,
      loopRevision: loop.revision,
      planRevisionId,
      node: planNode,
      ctx,
      plugins: this.plugins,
    });
    if (dispatchViolation) {
      return (await finishIteration({
        tenantId: params.tenantId,
        loop,
        step,
        outcome: "continue",
        reason: `Consequential dispatch was refused after current-state revalidation: ${dispatchViolation}.`,
        nextStep: "Build an immutable child PlanRevision from the new canonical state.",
        decision,
        observation: { stalePlanRevisionId: planRevisionId, dispatchViolation },
        progressMade: false,
      })).outcome;
    }
    if (!this.plugins.resolve(decision.actionType)) {
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "blocked", reason: `Model selected unregistered action type ${decision.actionType}.`, decision, progressMade: false })).outcome;
    }
    const effectHash = hash({ actionType: decision.actionType, payload: decision.payload });
    const priorSteps = await withTenant(params.tenantId, (db) => db.select().from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, loop.id))).orderBy(asc(workObjectiveSteps.stepNumber)));
    const duplicate = priorSteps.find((item) => item.id !== step.id && item.domainActionId && isRecord(item.decision) && item.decision.kind === "action" && hash({ actionType: item.decision.actionType, payload: item.decision.payload }) === effectHash);
    if (duplicate?.domainActionId) {
      const observation = await latestActionObservation(params.tenantId, params.workId, duplicate.domainActionId);
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "continue", reason: "The same typed action was already attempted; its durable result was observed instead of repeating the side effect.", nextStep: decision.nextStep, decision, observation: { deduplicated: true, priorObjectiveStepId: duplicate.id, priorDomainActionId: duplicate.domainActionId, ...observation }, progressMade: false })).outcome;
    }

    const actionId = deterministicPlanActionId(planRevisionId, planNode.id);
    try {
      if (!await workforceCurrency()) {
        await releaseLease(params.tenantId, loop.id, leaseOwner);
        return loop.state;
      }
      const { action, result } = await this.actionExecutor.draftObjectiveAction({
        tenantId: params.tenantId,
        actionType: decision.actionType,
        payload: decision.payload,
        workId: params.workId,
        instructionId: null,
        initiatedBy: work.currentOwnerId ?? work.createdBy,
        authorityContext: isRecord(work.authorityContext) ? work.authorityContext : {},
        objectiveStepId: step.id,
        actionId,
        plannerAttemptId,
        planRevisionId,
        planNodeId: planNode.id,
      });
      const observation = await latestActionObservation(params.tenantId, params.workId, action.id);
      const awaitingApproval = Boolean(result.output?.gated || result.output?.pendingConfirmation) || (isRecord(observation.action) && ["pending", "needs_human_review"].includes(String(observation.action.status)));
      const waiting = !awaitingApproval && (operationStillRunning(observation) || (isRecord(observation.action) && ["approved", "executing"].includes(String(observation.action.status))));
      const outcome: ObjectiveIterationOutcome = awaitingApproval ? "awaiting_approval" : waiting ? "waiting" : "continue";
      const [computerRun] = waiting ? await withTenant(params.tenantId, (db) => db.select({ id: computerRuns.id }).from(computerRuns).where(and(
        eq(computerRuns.tenantId, params.tenantId),
        eq(computerRuns.domainActionId, action.id),
      )).limit(1)) : [];
      const durableWait = awaitingApproval
        ? { waitFor: { eventType: "action.state_changed", domainActionId: action.id }, conditionSummary: "Wait for the governed approval/action state to change." }
        : waiting
          ? computerRun
            ? { waitFor: { eventType: "computer.run.terminal", computerRunId: computerRun.id }, conditionSummary: "Wait for this exact governed computer run to reach a terminal outcome." }
            : { waitFor: { eventType: "action.state_changed", domainActionId: action.id }, conditionSummary: "Wait for this exact typed action to produce a durable state change." }
          : undefined;
      return (await finishIteration({
        tenantId: params.tenantId, loop, step, outcome,
        reason: awaitingApproval ? "The selected consequential action is durably paused for approval." : waiting ? "The typed action is still producing its durable result." : result.status === "success" ? decision.reason : `The action failed; the next iteration will inspect the receipt and choose recovery: ${result.error ?? "unknown failure"}`,
        nextStep: awaitingApproval ? "Resume this objective after authorization." : waiting ? "Observe the actual operation result." : decision.nextStep,
        decision, domainActionId: action.id, observation: { executionResult: bounded(result, 12_000), durable: observation },
        progressMade: result.status === "success" && !awaitingApproval,
        actionIncrement: 1,
        durableWait,
      })).outcome;
    } catch (error) {
      const failure = failureShape(error);
      return (await finishIteration({ tenantId: params.tenantId, loop, step, outcome: "continue", reason: `The action/provider failed before a successful result; recovery will be decided from canonical state: ${String(failure.message)}`, nextStep: "Inspect the failed action/receipt and select one safe recovery step.", decision, observation: { failure }, failure, progressMade: false, actionIncrement: 1 })).outcome;
    }
  }
}

export async function controlWorkObjective(params: {
  tenantId: string;
  workId: string;
  command: "continue" | "interrupt" | "redirect" | "cancel";
  redirectInputId?: string;
  expectedRevision?: number;
  actorId: string;
  objective?: string;
  successCondition?: ObjectiveSuccessCondition;
  correlationId?: string;
  requireCurrentEmployeeOwner?: boolean;
  recoveryClaim?: { workInputId: string; attemptKey: string };
}): Promise<typeof workObjectiveLoops.$inferSelect> {
  let cancellationAlreadyRecorded = false;
  const loop = await withTenant(params.tenantId, async (db) => {
    await lockTenantMaterialCutTx(db, params.tenantId);
    // Within the material cut, order is ObjectiveLoop -> PlanRevision -> logical /
    // physical attempts. Scheduler reservation and iteration finalization already
    // use this order; worker claims take compatible shared generation locks.
    await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.workId}=${params.workId} AND ${workObjectiveLoops.tenantId}=${params.tenantId} FOR NO KEY UPDATE`);
    const [current] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId))).limit(1);
    if (!current) throw new Error("Work has no objective loop");
    const mission = isRecord(current.successCondition) && Boolean(current.successCondition.economic);
    if (mission && params.command === "continue" && !params.recoveryClaim && params.expectedRevision === undefined)
      throw new WorkTransitionConflictError("Review the current mandate revision before resuming.");
    if (params.command !== "cancel" && await underwritingAttemptTx(db, params.tenantId, current.id, current.workId)) {
      throw new UnderwritingResponsibilityError("Control this Work through its underwriting responsibility", 409);
    }
    // The authenticated HTTP control must still belong to the current employee
    // at the actual Objective transaction, after any concurrent handoff.
    // Service-originated controls continue through their existing authority path.
    if (mission || params.requireCurrentEmployeeOwner) {
      await assertCurrentEmployeeWorkOwnerTx(db, params.tenantId, params.workId, params.actorId);
    }
    if (params.command === "redirect" && params.redirectInputId) {
      const [replay] = await db.select({ id: workEvents.id }).from(workEvents).where(and(
        eq(workEvents.tenantId, params.tenantId), eq(workEvents.workId, params.workId),
        eq(workEvents.eventType, "objective_redirect"), sql`${workEvents.payload}->>'workInputId' = ${params.redirectInputId}`,
      )).limit(1);
      if (replay) return current;
      const [latest] = await db.select({ id: workInputs.id }).from(workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
      if (latest?.id !== params.redirectInputId) throw new Error("Another instruction superseded this redirect");
    }
    if (params.expectedRevision !== undefined && current.revision !== params.expectedRevision) {
      throw new WorkTransitionConflictError("The objective changed. Review its current state.");
    }
    if (mission && params.command === "continue" && !params.recoveryClaim && current.state !== "blocked")
      throw new WorkTransitionConflictError("Only a paused mandate can be resumed.");
    if (mission && current.revision > 1 && !params.recoveryClaim && params.expectedRevision === undefined)
      throw new WorkTransitionConflictError("Review the current mandate revision before changing this Work.");
    const finishControl = async (updated: typeof workObjectiveLoops.$inferSelect) => {
      const workStatus = updated.state === "continue" ? "executing" : updated.state;
      // Commit the Objective and its parent Work together. A failed Work must be
      // explicitly claimed for recovery before it can resume; if that fence
      // rejects the transition, the Objective revision must roll back too.
      await transitionWorkTx(db, params.tenantId, params.workId, workStatus, `objective_${params.command}`, {
        objectiveLoopId: updated.id,
        actorId: params.actorId,
        revision: updated.revision,
        objective: params.command === "redirect" ? updated.objective : undefined,
        ...(params.redirectInputId ? { workInputId: params.redirectInputId } : {}),
      }, {
        expectedStatus: params.recoveryClaim ? "recovery" : undefined,
        expectedWorkInputId: params.recoveryClaim?.workInputId,
        expectedRecoveryAttemptKey: params.recoveryClaim?.attemptKey,
        ...(updated.state === "cancelled"
          ? { finalOutcome: { kind: "objective", objectiveLoopId: updated.id, state: "cancelled", actorId: params.actorId } }
          : {}),
      });
      // A queued controller retry has no claim to release. End it with its
      // scheduling generation before it can consume a later worker's slot.
      // The attempt ledger stays intact. In-flight claims and assignment
      // recovery have their own fences and must finish through those paths.
      await db.update(jobs).set({
        status: "failed", completedAt: sql`clock_timestamp()`,
        lastError: sql`coalesce(${jobs.lastError}, 'Objective iteration superseded by owner control')`,
      }).where(and(
        eq(jobs.tenantId, params.tenantId), eq(jobs.type, "run_objective_iteration"), eq(jobs.status, "queued"),
        eq(jobs.protocolVersion, 1),
        sql`${jobs.payload}->>'tenantId' = ${params.tenantId}`,
        sql`${jobs.payload}->>'workId' = ${current.workId}`,
        sql`${jobs.payload}->>'objectiveLoopId' = ${current.id}`,
        sql`${jobs.payload}->>'expectedRevision' = ${String(current.revision)}`,
        sql`jsonb_typeof(${jobs.payload}->'expectedRevision') = 'number'`,
        sql`jsonb_typeof(${jobs.payload}->'expectedStepNumber') = 'number'`,
        sql`NOT (${jobs.payload} ? 'workforceRecoveryAssignmentId')`,
      ));
      await db.update(outcomePackRuns).set({
        status: params.command === "cancel" ? "cancelled"
          : params.command === "interrupt" ? "paused"
            : params.command === "redirect" ? "blocked"
              : "active",
        blockedReason: params.command === "redirect" ? "Objective redirect invalidated the certified pack scope; review or start a new pack run." : null,
        completedAt: params.command === "cancel" ? new Date() : null,
        updatedAt: new Date(),
      }).where(and(eq(outcomePackRuns.tenantId, params.tenantId), eq(outcomePackRuns.workId, params.workId)));
      if (mission) await recordMissionControlTx(db, updated, params.actorId, params.command, params.redirectInputId);
      if (updated.state === "continue") await scheduleIterationTx(db, updated, new Date(), params.correlationId);
      return updated;
    };
    if (current.state === "cancelled" && params.command === "cancel") {
      cancellationAlreadyRecorded = true;
      return current;
    }
    if (current.state === "completed" || current.state === "cancelled") {
      throw new Error(`${current.state === "completed" ? "Completed" : "Cancelled"} objective cannot be ${params.command === "cancel" ? "cancelled" : "continued or redirected"}`);
    }
    if (params.command === "continue" && current.reason === MISSING_MONITOR_SCOPE) return current;
    let clarifiedDeal: string | undefined;
    if (current.reason === MISSING_MONITOR_SCOPE && params.command === "redirect" && !params.successCondition) {
      const client = transactionClient(db);
      const reference = params.objective?.trim() ?? "";
      const resolution = await resolvePrivateEquityDealReferenceTx(client, params.tenantId, reference, { exactReference: reference });
      if (resolution.status !== "resolved" || resolution.candidates[0].lifecycleState !== "active") return current;
      clarifiedDeal = resolution.dealId;
      const [owner] = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, params.tenantId),
        eq(users.id, params.actorId), eq(users.status, "active"), eq(users.role, "owner"))).limit(1);
      if (!owner) throw new Error("An active Work owner is required to resolve monitoring scope");
      await attachWorkToDealGraphTx(db, client, { auth: { tenantId: params.tenantId, userId: owner.id, employeeId: owner.id, role: "owner" } }, {
        workId: params.workId, dealId: clarifiedDeal, entities: [{ entityType: "pe_deal", entityId: clarifiedDeal }],
      });
    }
    if (params.command === "continue" && current.reason === MISSING_COMPLETION_CHECK &&
        current.state === "blocked" && !await completionCheckReady(params.tenantId, db)) return current;
    // Serialize control with scheduler/claim/effect generation checks. If effect
    // commit won first, the subsequent effect read observes that fact; if control
    // wins, no stale command may cross the provider boundary.
    await db.execute(sql`SELECT id FROM ${workPlanRevisions} WHERE ${workPlanRevisions.tenantId}=${params.tenantId} AND ${workPlanRevisions.workId}=${params.workId} AND ${workPlanRevisions.status}='active' FOR NO KEY UPDATE`);
    const [activePlan] = await db.select().from(workPlanRevisions).where(and(
      eq(workPlanRevisions.tenantId, params.tenantId),
      eq(workPlanRevisions.workId, params.workId),
      eq(workPlanRevisions.status, "active"),
    )).limit(1);
    const controlledNodeSteps = activePlan ? await db.select().from(workObjectiveSteps).where(and(
      eq(workObjectiveSteps.tenantId, params.tenantId),
      eq(workObjectiveSteps.objectiveLoopId, current.id),
      eq(workObjectiveSteps.planRevisionId, activePlan.id),
      eq(workObjectiveSteps.executionRole, "node"),
      sql`(${workObjectiveSteps.completedAt} IS NULL OR (${workObjectiveSteps.domainActionId} IS NOT NULL AND ${workObjectiveSteps.executionState} IN ('scheduled','claimed','running','waiting','reconciliation_required')))`,
    )) : [];
    const actionIds = controlledNodeSteps.flatMap((candidate) => candidate.domainActionId ? [candidate.domainActionId] : []);
    const actionRows = actionIds.length > 0
      ? await db.select().from(domainActions).where(and(eq(domainActions.tenantId, params.tenantId), inArray(domainActions.id, actionIds)))
      : [];
    const effectRows = actionIds.length > 0
      ? await db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, params.tenantId), inArray(businessEffects.domainActionId, actionIds)))
      : [];
    const actionById = new Map(actionRows.map((candidate) => [candidate.id, candidate]));
    const effectByActionId = new Map(effectRows.flatMap((candidate) => candidate.domainActionId ? [[candidate.domainActionId, candidate] as const] : []));
    const ambiguousStepIds: string[] = [];
    const safeCompletedActionStepIds: string[] = [];
    if (activePlan) {
      const graph = graphFromPersistence(activePlan.planGraph);
      for (const attempt of controlledNodeSteps) {
        const node = graph.nodes.find((candidate) => candidate.id === attempt.planNodeId);
        if (!node || !attempt.planNodeId || !attempt.attemptNumber) continue;
        const action = attempt.domainActionId ? actionById.get(attempt.domainActionId) : undefined;
        const effect = attempt.domainActionId ? effectByActionId.get(attempt.domainActionId) : undefined;
        const effectUncertain = Boolean(effect && ["executing", "executed", "partially_verified", "unverified", "reconciliation_required"].includes(effect.status));
        const unknownExternalOutcome = node.kind === "action" && (
          effectUncertain || (Boolean(action?.executionStartedAt) && !effect)
          || attempt.executionState === "reconciliation_required"
        );
        const verification = isRecord(attempt.verificationResult) ? attempt.verificationResult : null;
        const verificationState = verification && ["verified", "divergent", "inconclusive"].includes(String(verification.state))
          ? verification.state as VerificationResult["state"]
          : null;
        const semantic = decideRecovery({
          workId: params.workId,
          objectiveRevision: current.revision,
          planRevisionId: activePlan.id,
          node,
          objectiveStepId: attempt.id,
          recoveryParentStepId: attempt.recoveryParentStepId ?? attempt.id,
          attemptNumber: attempt.attemptNumber,
          cause: params.command === "cancel" || params.command === "interrupt" ? "cancellation" : "stale",
          reason: `Logical attempt stopped by ${params.command} from ${params.actorId}.`,
          verificationState,
          authorityState: params.command === "redirect" || params.command === "continue" ? "stale" : "unknown",
          cancelled: params.command === "cancel" || params.command === "interrupt",
          unknownExternalOutcome,
          verifiedIrreversibleEffect: node.kind === "action" && node.irreversible && effect?.status === "verified",
        });
        if (semantic.kind === "reconcile") ambiguousStepIds.push(attempt.id);
        else if (attempt.completedAt && attempt.domainActionId) safeCompletedActionStepIds.push(attempt.id);
        await db.insert(workRecoveryDecisions).values({
          tenantId: params.tenantId,
          workId: params.workId,
          objectiveLoopId: current.id,
          objectiveRevision: current.revision,
          planRevisionId: activePlan.id,
          planNodeId: node.id,
          objectiveStepId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          recoveryParentStepId: semantic.recoveryParentStepId,
          authorityDecisionId: attempt.authorityDecisionId ?? action?.authorityDecisionId ?? null,
          domainActionId: attempt.domainActionId,
          businessEffectId: effect?.id ?? null,
          verificationResult: verification,
          decision: semantic.kind,
          cause: semantic.cause,
          reason: semantic.reason,
          context: semantic,
          decisionKey: semantic.decisionKey,
        }).onConflictDoNothing({ target: [workRecoveryDecisions.tenantId, workRecoveryDecisions.decisionKey] });
      }
    }
    await db.update(workPlanRevisions).set({
      status: params.command === "interrupt" || params.command === "cancel" ? "blocked" : "superseded",
    }).where(and(
      eq(workPlanRevisions.tenantId, params.tenantId),
      eq(workPlanRevisions.workId, params.workId),
      eq(workPlanRevisions.status, "active"),
    ));
    await db.update(workEventWaits).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() }).where(and(
      eq(workEventWaits.tenantId, params.tenantId),
      eq(workEventWaits.objectiveLoopId, current.id),
      eq(workEventWaits.status, "waiting"),
    ));
    if (params.command === "interrupt" || params.command === "redirect" || params.command === "cancel") {
      const stepIds = (await db.select({ id: workObjectiveSteps.id }).from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, current.id)))).map((step) => step.id);
      {
        const cancelled = await db.update(domainActions).set({ status: "rejected", executionStartedAt: null }).where(and(
          eq(domainActions.tenantId, params.tenantId),
          or(inArray(domainActions.objectiveStepId, stepIds), and(
            eq(domainActions.workId, params.workId),
            inArray(domainActions.actionType, [...DELEGATED_TEST_ACTIONS]),
            sql`${domainActions.payload}->>'objectiveLoopId' = ${current.id}`,
            exists(db.select({ id: businessEffects.id }).from(businessEffects).where(and(
              eq(businessEffects.tenantId, domainActions.tenantId),
              eq(businessEffects.id, domainActions.businessEffectId),
              inArray(businessEffects.status, ["compiled", "authorized"]),
            ))),
          )),
          inArray(domainActions.status, ["draft", "pending", "approved", "needs_human_review"]),
        )).returning({ id: domainActions.id, actionType: domainActions.actionType });
        if (cancelled.length > 0) {
          const cancelledActionIds = cancelled.map((action) => action.id);
          const eligibilityActionIds = cancelled.filter(action => isDelegatedTestAction(action.actionType)).map(action => action.id);
          if (eligibilityActionIds.length > 0) await db.update(businessEffects).set({ status: "cancelled" }).where(and(
            eq(businessEffects.tenantId, params.tenantId),
            inArray(businessEffects.domainActionId, eligibilityActionIds),
            inArray(businessEffects.status, ["compiled", "authorized"]),
          ));
          const approvalRows = await db.update(authorityApprovalRequests).set({ status: "rejected", resolvedAt: new Date() }).where(and(
            eq(authorityApprovalRequests.tenantId, params.tenantId),
            inArray(authorityApprovalRequests.domainActionId, cancelledActionIds),
            eq(authorityApprovalRequests.status, "pending"),
          )).returning({ id: authorityApprovalRequests.id });
          if (approvalRows.length > 0) {
            await db.update(authorityApprovalRequestSteps).set({ status: "skipped", decidedAt: new Date() }).where(and(
              eq(authorityApprovalRequestSteps.tenantId, params.tenantId),
              inArray(authorityApprovalRequestSteps.approvalRequestId, approvalRows.map((row) => row.id)),
              eq(authorityApprovalRequestSteps.status, "pending"),
            ));
          }
          await db.update(pendingConfirmations).set({ status: "rejected", resolvedAt: new Date() }).where(and(
            eq(pendingConfirmations.tenantId, params.tenantId),
            inArray(pendingConfirmations.domainActionId, cancelledActionIds),
            eq(pendingConfirmations.status, "awaiting"),
          ));
          await db.insert(actionLog).values(cancelled.map((action) => ({
            tenantId: params.tenantId,
            domainActionId: action.id,
            step: "rejected",
            input: { by: params.actorId, command: params.command },
            output: { reason: "Objective was interrupted, redirected, or cancelled before execution." },
          })));
        }
      }
    }
    if (ambiguousStepIds.length > 0) {
      await db.update(workObjectiveSteps).set({
        phase: "finished",
        executionState: "reconciliation_required",
        iterationOutcome: "waiting",
        decisionReason: `External outcome requires reconciliation after ${params.command} from ${params.actorId}.`,
        progressMade: false,
        claimOwner: null,
        claimUntil: null,
        completedAt: new Date(),
      }).where(and(
        eq(workObjectiveSteps.tenantId, params.tenantId),
        inArray(workObjectiveSteps.id, ambiguousStepIds),
      ));
    }
    if (safeCompletedActionStepIds.length > 0) {
      await db.update(workObjectiveSteps).set({
        phase: "finished",
        executionState: params.command === "cancel" || params.command === "interrupt" ? "cancelled" : "superseded",
        iterationOutcome: params.command === "cancel" ? "cancelled" : "blocked",
        decisionReason: `Pre-invocation action attempt stopped by ${params.command} from ${params.actorId}.`,
        progressMade: false,
        claimOwner: null,
        claimUntil: null,
      }).where(and(
        eq(workObjectiveSteps.tenantId, params.tenantId),
        inArray(workObjectiveSteps.id, safeCompletedActionStepIds),
      ));
    }
    await db.update(workObjectiveSteps).set({
      phase: "finished",
      executionState: params.command === "cancel" || params.command === "interrupt" ? "cancelled" : "superseded",
      iterationOutcome: params.command === "cancel" ? "cancelled" : "blocked",
      decisionReason: `Iteration superseded by ${params.command} from ${params.actorId}.`,
      progressMade: false,
      claimOwner: null,
      claimUntil: null,
      completedAt: new Date(),
    }).where(and(eq(workObjectiveSteps.tenantId, params.tenantId), eq(workObjectiveSteps.objectiveLoopId, current.id), sql`${workObjectiveSteps.completedAt} IS NULL`));
    if (params.command === "interrupt") {
      const [updated] = await db.update(workObjectiveLoops).set({ revision: mission ? current.revision + 1 : current.revision, state: "blocked", reason: `Interrupted by ${params.actorId}.`, nextStep: "Explicitly continue or redirect this objective.", nextRunAt: null, leaseOwner: null, leaseUntil: null, updatedAt: new Date() }).where(eq(workObjectiveLoops.id, current.id)).returning();
      return finishControl(updated!);
    }
    if (params.command === "cancel") {
      const [updated] = await db.update(workObjectiveLoops).set({
        revision: current.revision + 1, state: "cancelled", reason: `Responsibility explicitly cancelled by ${params.actorId}.`, nextStep: null,
        nextRunAt: null, leaseOwner: null, leaseUntil: null, completedAt: new Date(), cancelledAt: new Date(), updatedAt: new Date(),
      }).where(eq(workObjectiveLoops.id, current.id)).returning();
      return finishControl(updated!);
    }
    if (params.command === "redirect" && !params.objective?.trim()) throw new Error("Redirect requires a non-empty objective");
    const redirected = clarifiedDeal ? current.objective + "\nDeal: " + params.objective!.trim() : params.objective?.trim();
    const [latestInput] = params.command === "redirect" ? await db.select({ contextSnapshot: workInputs.contextSnapshot }).from(workInputs)
      .where(currentWorkInputMatch(params.tenantId, params.workId)) : [];
    const context = OperatingInteractionContextSchema.safeParse(latestInput?.contextSnapshot);
    const root = context.success ? interactionBusinessRoot(context.data) : null;
    const remainPaused = mission && params.command === "redirect" && current.state === "blocked";
    const [updated] = await db.update(workObjectiveLoops).set({
      ...(params.command === "redirect" && !mission ? {
        objective: redirected!,
        successCondition: guardEconomicSuccess(redirected!, root?.entityType === "pe_fund"
          ? resolveCommercialIntake(redirected!, params.successCondition
            ? parseObjectiveSuccessCondition(params.successCondition)
            : privateEquityWorldObjectiveSuccessCondition(redirected!), Boolean(params.successCondition))
          : params.successCondition ? parseObjectiveSuccessCondition(params.successCondition)
          : root && root.entityType !== "pe_deal" ? privateEquityWorldObjectiveSuccessCondition(redirected!)
          : redirectedObjectiveSuccessCondition(parseObjectiveSuccessCondition(current.successCondition), redirected!),
          parseObjectiveSuccessCondition(current.successCondition)),
        successVerification: null,
        successVerifiedAt: null,
      } : {}),
      // A control transition starts a new scheduling generation even when the text
      // is unchanged. This makes any pre-interrupt job provably stale and gives the
      // resumed first step a fresh durable idempotency key.
      revision: current.revision + 1,
      // Planner failures and no-progress streaks are scoped to this scheduling
      // generation. An explicit recovery gets a fresh retry allowance while the
      // immutable attempts and cumulative action/step budgets remain intact.
      plannerFailureCount: mission ? current.plannerFailureCount : 0,
      consecutiveNoProgress: mission ? current.consecutiveNoProgress : 0,
      state: remainPaused ? "blocked" : "continue", reason: remainPaused ? "Instructions updated. Owner pause remains in force." : params.command === "redirect" ? `Objective redirected by ${params.actorId}.` : `Objective continued by ${params.actorId}.`,
      nextStep: remainPaused ? "Await explicit continuation." : "Inspect current canonical business state.",
      nextRunAt: remainPaused ? null : new Date(), completedAt: null, leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
    }).where(eq(workObjectiveLoops.id, current.id)).returning();
    return finishControl(updated!);
  });
  if (cancellationAlreadyRecorded) return loop;

  return loop;
}

/** Recover the exact reserved logical node, including a crash after the
 * reservation committed and before an assignment or its delivery existed. */
async function recoverMissionNode(loop: typeof workObjectiveLoops.$inferSelect) {
  const tenantId = loop.tenantId;
  const pending = await withTenant(tenantId, db => db.select({ step: workObjectiveSteps, graph: workPlanRevisions.planGraph })
    .from(workObjectiveSteps).innerJoin(workPlanRevisions, and(
      eq(workPlanRevisions.tenantId, tenantId), eq(workPlanRevisions.id, workObjectiveSteps.planRevisionId),
      eq(workPlanRevisions.workId, loop.workId), eq(workPlanRevisions.objectiveLoopId, loop.id), eq(workPlanRevisions.status, "active"),
    )).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.workId, loop.workId),
      eq(workObjectiveSteps.objectiveLoopId, loop.id), eq(workObjectiveSteps.objectiveRevision, loop.revision),
      eq(workObjectiveSteps.executionRole, "node"), sql`${workObjectiveSteps.completedAt} IS NULL`)));
  if (!pending.length) return false;
  for (const { step, graph } of pending) {
    const node = graphFromPersistence(graph).nodes.find(n => n.id === step.planNodeId);
    if (!step.planRevisionId || !node || (node.kind !== "query" && node.kind !== "check") ||
        (node.kind === "query" && node.request.intent !== "pe_world_state") ||
        (step.claimUntil && step.claimUntil > new Date())) continue;
    const { createDefaultPluginRegistry } = await import("./plugin-registry");
    const result = await requestWorkforceAssignment({ tenantId, objectiveLoop: loop, objectiveStepId: step.id,
      node, workId: loop.workId, planRevisionId: step.planRevisionId, plugins: createDefaultPluginRegistry() });
    if (result.status !== "assigned") {
      await failMissionReservation(loop, step.id, result.reason, scheduleIterationTx);
      continue;
    }
    if (result.created || result.assignment.state !== "queued") continue;
    await withTenant(tenantId, async db => {
      const client = transactionClient(db);
      const id = result.assignment.id;
      const active = await client.query(`SELECT 1 FROM finnor_os.work_objective_loops l
        JOIN finnor_os.workforce_assignments a ON a.tenant_id=l.tenant_id AND a.work_id=l.work_id AND a.objective_loop_id=l.id
        WHERE l.tenant_id=$1 AND l.id=$2 AND l.revision=$3 AND l.state='continue' AND l.deadline_at>clock_timestamp()
          AND a.objective_revision=l.revision AND a.objective_step_id=$4 AND a.id=$5 AND a.state='queued'
        FOR NO KEY UPDATE OF l,a`, [tenantId, loop.id, loop.revision, step.id, id]);
      if (!active.rowCount) return;
      const prior = await client.query(`SELECT id,status FROM finnor_os.jobs WHERE tenant_id=$1 AND type='run_workforce_assignment'
        AND payload->>'workforceAssignmentId'=$2 AND payload->>'workId'=$3 AND payload->>'tenantId'=$1::uuid::text
        AND payload->>'objectiveLoopId'=$4 AND payload->>'expectedRevision'=$5 AND payload->>'expectedStepNumber'=$6
        ORDER BY (status IN ('queued','running')) DESC, completed_at DESC NULLS LAST, id DESC LIMIT 1`,
      [tenantId, id, loop.workId, loop.id, String(loop.revision), String(step.stepNumber)]);
      if (["queued", "running"].includes(prior.rows[0]?.status)) return;
      await db.insert(jobs).values({ tenantId, type: "run_workforce_assignment", lane: "interactive", priority: 20,
        payload: { tenantId, workId: loop.workId, objectiveLoopId: loop.id, expectedRevision: loop.revision,
          expectedStepNumber: step.stepNumber, workforceAssignmentId: id },
        idempotencyKey: `workforce:${id}:recovery-after:${prior.rows[0]?.id ?? "missing"}`,
      }).onConflictDoNothing();
    });
  }
  return true;
}

/** Periodic restart/operation recovery. It only enqueues due work; the iteration job
 * performs the tenant-scoped inspection and all authority checks. */
export async function recoverRunnableObjectives(tenantId: string): Promise<number> {
  // Close elapsed loops before a due event wait can wake them.
  // Read bounded pages. A single broken Work must not roll back or starve
  // unrelated deliveries. Report it after independent transactions finish.
  const failures: unknown[] = [];
  const pageSize = 64;
  let after: string | undefined;
  for (;;) {
    const cursor: string | undefined = after;
    const due: Array<{ id: string; workId: string }> = await withTenant(tenantId, db => db.select({
      id: workObjectiveLoops.id, workId: workObjectiveLoops.workId,
    }).from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, tenantId),
      inArray(workObjectiveLoops.state, ["continue", "waiting", "awaiting_approval"]),
      sql`${workObjectiveLoops.deadlineAt} <= ${objectiveClock()}`,
      cursor ? sql`${workObjectiveLoops.id} > ${cursor}::uuid` : undefined,
    )).orderBy(asc(workObjectiveLoops.id)).limit(pageSize));
    for (const loop of due) {
      try {
        await withTenant(tenantId, db => expireObjectiveTx(db, tenantId, loop.id, loop.workId));
      } catch (error) {
        failures.push(new Error("Deadline recovery failed for " + loop.id, { cause: error }));
      }
    }
    if (due.length < pageSize) break;
    after = due[due.length - 1]!.id;
  }
  let enqueued = await recoverDueWorkEventWaits(tenantId);
  enqueued += await recoverMissionSignals(tenantId, scheduleIterationTx);
  const loops = await withTenant(tenantId, db => db.select({
    id: workObjectiveLoops.id, tenantId: workObjectiveLoops.tenantId, workId: workObjectiveLoops.workId,
    stepCount: workObjectiveLoops.stepCount, revision: workObjectiveLoops.revision,
    state: workObjectiveLoops.state, nextRunAt: workObjectiveLoops.nextRunAt,
    economic: sql<boolean>`${workObjectiveLoops.successCondition} ? 'economic'`,
  }).from(workObjectiveLoops).where(and(
    eq(workObjectiveLoops.tenantId, tenantId),
    sql`${workObjectiveLoops.state} IN ('continue','waiting','awaiting_approval')`,
    sql`${workObjectiveLoops.deadlineAt} > ${objectiveClock()}`,
    // Avoid a transaction per sleeping or already delivered objective. This
    // prefilter is advisory. scheduleIterationTx rechecks under the loop lock.
    sql`(${workObjectiveLoops.state} <> 'waiting' OR ${workObjectiveLoops.nextRunAt} IS NULL
      OR ${workObjectiveLoops.nextRunAt} <= ${objectiveClock()} OR ${workObjectiveLoops.successCondition} ? 'economic')`,
    sql`NOT EXISTS (
      SELECT FROM ${jobs} j
      WHERE j.tenant_id=${tenantId} AND j.type='run_objective_iteration' AND j.status IN ('queued','running')
        AND j.payload->>'tenantId'=${tenantId} AND j.payload->>'workId'=${workObjectiveLoops.workId}::text
        AND j.payload->>'objectiveLoopId'=${workObjectiveLoops.id}::text
        AND j.payload->>'expectedRevision'=${workObjectiveLoops.revision}::text
        AND j.payload->>'expectedStepNumber'=coalesce((
          SELECT max(s.step_number) FROM finnor_os.work_objective_steps s
           WHERE s.tenant_id=${tenantId} AND s.objective_loop_id=${workObjectiveLoops.id}
             AND s.completed_at IS NULL AND (s.execution_role IS NULL OR s.execution_role='controller')
        ), ${workObjectiveLoops.stepCount}+1)::text
    )`,
    // Open node waits leave independent ready branches runnable. Loop waits
    // and approval holds keep waiting for the exact event or approval owner.
    sql`(${workObjectiveLoops.state} = 'continue' OR NOT EXISTS (
      SELECT 1 FROM ${workEventWaits} WHERE ${workEventWaits.tenantId} = ${tenantId}
        AND ${workEventWaits.objectiveLoopId} = ${workObjectiveLoops.id} AND ${workEventWaits.status} = 'waiting'
    ))`,
    sql`(${workObjectiveLoops.state} <> 'awaiting_approval' OR NOT EXISTS (
      SELECT 1 FROM ${domainActions}
        WHERE ${domainActions.tenantId} = ${tenantId} AND ${domainActions.workId} = ${workObjectiveLoops.workId}
          AND ${domainActions.status} IN ('pending','needs_human_review','blocked_integration_unavailable')
    ))`,
  )).orderBy(asc(workObjectiveLoops.deadlineAt), asc(workObjectiveLoops.id)));
  for (const loop of loops) {
    if (loop.economic && loop.state === "continue") {
      const [current] = await withTenant(tenantId, db => db.select().from(workObjectiveLoops).where(and(
        eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, loop.id),
        eq(workObjectiveLoops.revision, loop.revision), eq(workObjectiveLoops.state, "continue"))));
      if (!current || await recoverMissionNode(current)) continue;
    }
    if (loop.economic && loop.state === "waiting" && loop.nextRunAt && loop.nextRunAt > new Date()) {
      if (await scheduleIteration(loop, loop.nextRunAt, loop.workId)) enqueued++;
      continue;
    }
    if (loop.state !== "waiting" || !loop.nextRunAt || loop.nextRunAt <= new Date()) {
      if (await scheduleIteration(loop, new Date(), loop.workId)) enqueued++;
    }
  }
  if (failures.length) throw new AggregateError(failures, failures.length + " objective deadlines require recovery");
  return enqueued;
}

/** Approval/action boundaries call this after the real action status changes. The
 * original awaiting-approval iteration remains immutable evidence; a new iteration
 * re-inspects the action, receipt, operation, and Company Graph before deciding. */
export async function resumeObjectiveForAction(tenantId: string, actionId: string): Promise<boolean> {
  const closing = await withTenant(tenantId, async db => {
    const schema = await db.execute(sql`SELECT to_regclass('finnor_os.pe_closing_programmes') ready`);
    if (!schema.rows[0]?.ready) return undefined;
    const result = await db.execute(sql`SELECT q.id,q.generation,q.status FROM finnor_os.pe_closing_programmes q
      JOIN finnor_os.domain_actions a ON a.tenant_id=q.tenant_id AND a.work_id=q.work_id
      WHERE q.tenant_id=${tenantId}::uuid AND a.id=${actionId}::uuid
        AND (a.authority_context->>'closingSpecDigest'=q.spec_digest OR EXISTS(
          SELECT 1 FROM finnor_os.pe_closing_node_links l WHERE l.tenant_id=q.tenant_id AND l.programme_id=q.id AND l.domain_action_id=a.id))
      ORDER BY q.created_at DESC LIMIT 1`);
    return result.rows[0] as { id: string; generation: number; status: string } | undefined;
  });
  if (closing) {
    await finishClosingChildBudget(tenantId, actionId);
    await withTenant(tenantId, db => db.insert(jobs).values({
      tenantId, type: "advance_closing_programme_v1", protocolVersion: 1, retrySafety: "durably_effect_guarded",
      payload: { tenantId, programmeId: closing.id, generation: closing.generation }, lane: "interactive",
      idempotencyKey: `v3:${closing.id}:${closing.generation}:action:${actionId}:${Math.floor(Date.now()/1000)}`,
    }).onConflictDoNothing({ target: jobs.idempotencyKey }));
    // A published close still needs the original native Objective to consume
    // its exact current certificate. Let the ordinary action event wake that
    // controller after its logical publication attempt is durably finished.
    if (closing.status !== "CLOSED") return true;
  }
  const actionEvent = await withTenant(tenantId, async (db) => {
    const [action] = await db.select({
      id: domainActions.id,
      workId: domainActions.workId,
      status: domainActions.status,
      actionType: domainActions.actionType,
      objectiveStepId: domainActions.objectiveStepId,
    }).from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId))).limit(1);
    if (!action) return null;
    const [latest] = await db.select({ id: actionLog.id, timestamp: actionLog.timestamp, step: actionLog.step }).from(actionLog)
      .where(and(eq(actionLog.tenantId, tenantId), eq(actionLog.domainActionId, actionId))).orderBy(desc(actionLog.timestamp)).limit(1);
    const standing = action.actionType === ELIGIBILITY_ACTION && action.status === "completed"
      ? (await db.execute<{ effect_id: string; settled_at: string }>(sql`
          SELECT effect_id,settled_at FROM finnor_os.standing_settlement_commitments
          WHERE tenant_id=${tenantId}::uuid AND action_id=${actionId}::uuid AND settled_at IS NOT NULL
        `)).rows[0]
      : undefined;
    return { action, latest, standing };
  });
  if (!actionEvent) return false;
  const normalized = await ingestIntegrationEvent({
    tenantId,
    source: "objective_action_runtime",
    sourceEventId: actionEvent.standing
      ? `action:${actionId}:settled:${actionEvent.standing.effect_id}`
      : `action:${actionId}:${actionEvent.latest?.id ?? actionEvent.action.status}`,
    eventType: "action.state_changed",
    occurredAt: actionEvent.standing ? new Date(actionEvent.standing.settled_at) : actionEvent.latest?.timestamp ?? new Date(),
    workId: actionEvent.action.workId,
    domainActionId: actionId,
    resource: { type: "domain_action", id: actionId },
    payload: { status: actionEvent.action.status, actionType: actionEvent.action.actionType, transition: actionEvent.latest?.step ?? null },
    evidenceRefs: actionEvent.latest ? [{ type: "action_log", id: actionEvent.latest.id }] : [],
    trustClass: "trusted_runtime",
  });
  if (normalized.matchedWaitIds.length > 0) return true;
  if (actionEvent.standing && !actionEvent.action.objectiveStepId) {
    // A material-triggered rebate reserves the action from the Objective side.
    // Recovery can settle it after its initial wait has already been consumed by
    // an uncertain read. Wake the exact current plan from the durable receipt.
    const resumed = await withTenant(tenantId, async db => {
      await lockTenantMaterialCutTx(db, tenantId);
      const result = await db.execute<{
        id: string; work_id: string; work_input_id: string; step_count: number; revision: number;
      }>(sql`
        SELECT o.id,o.work_id,p.work_input_id,o.step_count,o.revision
        FROM finnor_os.standing_settlement_commitments c
        JOIN finnor_os.work_plan_revisions p ON p.tenant_id=c.tenant_id AND p.id=c.plan_revision_id AND p.work_id=c.work_id
        JOIN finnor_os.work_objective_loops o ON o.tenant_id=p.tenant_id AND o.id=p.objective_loop_id AND o.work_id=p.work_id
        JOIN finnor_os.work_objective_steps s ON s.tenant_id=o.tenant_id AND s.objective_loop_id=o.id
          AND s.work_id=o.work_id AND s.domain_action_id=c.action_id AND s.objective_revision=o.revision
        JOIN finnor_os.works w ON w.tenant_id=o.tenant_id AND w.id=o.work_id
        WHERE w.status IN ('waiting','awaiting_approval','executing') AND c.tenant_id=${tenantId}::uuid AND c.action_id=${actionId}::uuid AND c.settled_at IS NOT NULL
          AND p.status='active' AND s.budget_reservation_kind='action'
          AND o.state IN ('awaiting_approval','waiting') AND o.deadline_at>clock_timestamp()
          AND NOT EXISTS (
            SELECT FROM finnor_os.work_event_waits wait
            WHERE wait.tenant_id=o.tenant_id AND wait.objective_loop_id=o.id AND wait.status='waiting'
              AND wait.domain_action_id IS DISTINCT FROM c.action_id
          )
        FOR NO KEY UPDATE OF o
      `);
      const current = result.rows[0];
      if (!current) return false;
      const now = new Date();
      await transitionWorkTx(db, tenantId, current.work_id, "executing", "standing_settlement_observed", {
        objectiveLoopId: current.id, actionId, businessEffectId: actionEvent.standing!.effect_id,
      }, { expectedWorkInputId: current.work_input_id });
      await db.update(workObjectiveLoops).set({
        state: "continue", nextRunAt: now, updatedAt: now,
        reason: "The original rebate has independently verified settlement.",
        nextStep: "Evaluate the current Objective against the exact provider receipt.",
      }).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, current.id)));
      return scheduleIterationTx(db, {
        tenantId, id: current.id, workId: current.work_id, stepCount: current.step_count, revision: current.revision,
      }, now);
    });
    if (resumed) return true;
  }
  const loop = await withTenant(tenantId, async (db) => {
    const [action] = await db.select({ objectiveStepId: domainActions.objectiveStepId }).from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId))).limit(1);
    if (!action?.objectiveStepId) return null;
    const [step] = await db.select({ objectiveLoopId: workObjectiveSteps.objectiveLoopId }).from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, action.objectiveStepId))).limit(1);
    if (!step) return null;
    const [current] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, step.objectiveLoopId))).limit(1);
    if (!current || ["blocked", "completed", "failed", "cancelled"].includes(current.state)) return null;
    const [updated] = await db.update(workObjectiveLoops).set({ state: "continue", nextRunAt: new Date(), reason: "The approved/action result changed; canonical observation is due.", nextStep: "Observe the real action, receipt, operation, and business state.", updatedAt: new Date() }).where(eq(workObjectiveLoops.id, current.id)).returning();
    return updated ?? null;
  });
  if (!loop) return false;
  await scheduleIteration(loop, new Date(), loop.workId);
  return true;
}
