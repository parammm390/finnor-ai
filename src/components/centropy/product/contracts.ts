import { z } from "zod"
import type { CompanyBrainProjection, InspectionTarget, PeWorldRootRef, SemanticActivityProjection } from "../pe/contracts"
import type { ProductTruthState, SourceHealthSnapshot } from "./source-health"

export interface ProductResource<T> {
  data: T | null
  status: "idle" | "loading" | "ready" | "error"
  error: string | null
  errorValue?: unknown
  truthState: ProductTruthState
  lastConfirmedAt: string | null
  reload: () => void
}

export interface AttentionRootRef {
  entityType: string
  entityId: string
  relationship: "about" | "target" | "result"
  source: string
}

export interface AttentionItem {
  id: string
  workId: string
  planRevisionId?: string
  planNodeId?: string
  rootRefs: AttentionRootRef[]
  kind: string
  reason: string
  assignedOrEligibleActor: { employeeId: string; basis: string; capability: string | null }
  deadline: string | null
  slackMs: number | null
  blocks: Array<{ kind: string; id: string }>
  unblocks: Array<{ kind: string; id: string }>
  authorityBoundary: null | { operation: string; capability: string; resource: { type: string; id: string }; authorityRevision: number | null; selectionGrantsAuthority: false }
  recoveryBoundary: null | { source: string; mode: string; reasonCode: string }
  impact: { blocksWorkCompletion: boolean; downstreamPlanNodes: number; completionCriteria: number; sourceBackedMateriality: { classification: string; sourceRef: string } | null }
  evidenceRefs: Array<{ type: string; id: string; hash?: string }>
  nextHumanBoundary: { kind: string; description: string; capability: string | null; executable: false }
  rankVector: { tuple: [number, number, number, number, number, number, number, number, string] }
  rankReason: { primary: string; factors: string[] }
  createdAt: string
}

export interface AttentionQueueResult {
  kind: "operational_query_result"
  status: "ok" | "partial" | "unavailable"
  intent: "attention_queue"
  items: AttentionItem[]
  viewer: { employeeId: string | null; authorityRevision: number | null }
  sourceStatus: {
    status: "complete" | "partial" | "unavailable"
    sources: Array<{ source: string; status: "available" | "unavailable" | "not_applicable"; tables: string[]; errorCode?: string }>
    unavailableSources: string[]
  }
  asOf: string
}

export type UnderwritingScalar = string | boolean
export type UnderwritingValue = UnderwritingScalar | Record<string, UnderwritingScalar>

export interface UnderwritingProvenance {
  kind: string
  id: string
  versionId?: string
  anchorId?: string
  semanticHash?: string
  effectiveAt?: string
  observedAt?: string
  retrievedAt?: string
}

export interface UnderwritingInput {
  nodeId: string
  valueType: string
  unit: string
  currency?: string
  shape: "scalar" | "series"
  value: UnderwritingValue | null
  truthClass: string
  status: string
  provenance: UnderwritingProvenance[]
  reason?: string
}

export interface UnderwritingNodeResult {
  nodeId: string
  value: UnderwritingValue
  valueType: string
  unit: string
  currency?: string
  shape: "scalar" | "series"
  truthClass: string
  directDependencies: string[]
  calculation: string
}

export interface UnderwritingBranchParentRef {
  parentRunId: string
  parentInputHash: string
  parentResultHash: string
  modelVersionId: string
  modelSemanticHash: string
  engineVersion: string
  worldAt: string
  sourceCutDigest: string
  rebased: false
  promoted: false
}

export interface UnderwritingBranchExecutionProof {
  mode: "EXACT_INCREMENTAL" | "FULL_FALLBACK"
  fallbackReason?: string
  affectedNodeIds: string[]
  recomputedNodeCount: number
  reusedNodeCount: number
  totalNodeCount: number
  parentRunId?: string
  parentResultHash?: string
  oracleVerified?: boolean
}

export type UnderwritingInputChangeKind =
  | "ASSUMPTION_OVERRIDE"
  | "SOURCE_DATA_UPDATE"
  | "TRUTH_STATUS_CHANGE"
  | "MIXED"

export interface UnderwritingInputChangeClassification {
  worldAtChanged: boolean
  sourceCutChanged: boolean
  assumptionChangedIds: string[]
  sourceDataChangedIds: string[]
  truthStatusChangedIds: string[]
  mixedChangedIds: string[]
  byNodeId: Record<string, {
    nodeId: string
    kind: UnderwritingInputChangeKind
    valueChanged: boolean
    provenanceChanged: boolean
    truthClassChanged: boolean
    statusChanged: boolean
  }>
}

export interface UnderwritingFormulaDiff {
  leftModelHash: string
  rightModelHash: string
  addedNodes: string[]
  removedNodes: string[]
  changedFormulas: string[]
  changedDependencies: string[]
  changedUnitsOrTypes: string[]
  changedChecks: string[]
  changedPolicies: string[]
}

export interface UnderwritingStandaloneInputEffect {
  nodeId: string
  overrideValue: UnderwritingValue
  standaloneValue: UnderwritingValue | null
  standaloneDelta: UnderwritingValue | null
}

export interface UnderwritingInteractionOutputDecomposition {
  outputNodeId: string
  shape: "scalar" | "series"
  unit: string
  currency?: string
  changedInputIds: string[]
  classification: "SINGLE_INPUT_EFFECT" | "EXACTLY_ADDITIVE" | "NON_ADDITIVE_INTERACTION" | "INDETERMINATE_STANDALONE_FAILURE"
  baseValue: UnderwritingValue
  jointValue: UnderwritingValue
  jointDelta: UnderwritingValue
  sumOfStandaloneDeltas: UnderwritingValue | null
  interactionResidual: UnderwritingValue | null
  standaloneEffects: UnderwritingStandaloneInputEffect[]
}

export interface UnderwritingScenarioInteractionAnalysis {
  schemaVersion: "underwriting-interaction-analysis.v1"
  multiInput: boolean
  overrideNodeIds: string[]
  hasNonAdditiveInteraction: boolean
  outputs: Record<string, UnderwritingInteractionOutputDecomposition>
}

export interface UnderwritingRun {
  id: string
  modelVersionId: string
  scenarioId: string | null
  /** A persisted sensitivity cell is a comparison result, never a new base run. */
  sensitivityCell?: boolean
  workId: string | null
  worldAt: string
  computedAt: string
  engineVersion: string
  modelSemanticHash: string
  inputHash: string
  resultHash: string
  status: "SUCCEEDED" | "FAILED"
  validity: "VALID" | "INVALID" | "INCOMPLETE" | "NON_CONVERGENT"
  failureCode: string | null
  inputSnapshot: {
    schemaVersion: string
    investmentCaseId: string
    worldAt: string
    semanticHash: string
    parentBasis?: UnderwritingBranchParentRef
    values: Record<string, UnderwritingInput>
  }
  result: {
    status: "SUCCEEDED" | "FAILED"
    validity: "VALID" | "INVALID" | "INCOMPLETE" | "NON_CONVERGENT"
    engineVersion: string
    modelSemanticHash: string
    inputSemanticHash: string
    scenarioSemanticHash?: string
    resultSemanticHash: string
    values: Record<string, UnderwritingNodeResult>
    outputs: Record<string, UnderwritingNodeResult>
    checks: Array<{ nodeId: string; passed: boolean; severity: "error" | "warning"; code: string; message: string; difference?: string; tolerance?: string }>
    solverDiagnostics: Array<Record<string, unknown>>
    failure?: { code: string; message: string; details: Record<string, unknown> }
  }
}

export interface UnderwritingRunDiff {
  leftRunId: string
  rightRunId: string
  modelVersionChanged: boolean
  modelSemanticHashChanged: boolean
  engineVersionChanged: boolean
  scenarioIdentityChanged: boolean
  worldAtChanged?: boolean
  sourceCutChanged?: boolean
  isolatedAssumptionComparison?: boolean
  artifactBindingChanged: boolean
  parentReference?: {
    explicitParentRunId: string | null
    matchesLeftParent: boolean
    parentBasis: UnderwritingBranchParentRef | null
  }
  formulaDiff?: UnderwritingFormulaDiff | null
  changedInputs: Record<string, { left: UnderwritingInput | null; right: UnderwritingInput | null }>
  inputChangesByKind?: UnderwritingInputChangeClassification
  causalAttribution: "DEPENDENCY_GRAPH" | "MODEL_CHANGED"
  causalChangedInputsByOutput: Record<string, string[]>
  interactionAnalysis?: UnderwritingScenarioInteractionAnalysis | null
  changedOutputs: Record<string, { left: UnderwritingValue | null; right: UnderwritingValue | null }>
  changedChecks: string[]
  sponsorCashFlowsChanged: boolean
  solverBehaviorChanged: boolean
  scenarioChanged: boolean
}

export interface UnderwritingWorkspace {
  investmentCase: { id: string; dealId: string; title: string; summary: string | null; state: string; version: number; createdAt: string; updatedAt: string }
  models: Array<{ id: string; investmentCaseId: string; modelKey: string; name: string; createdAt: string }>
  modelVersions: Array<{ id: string; modelId: string; versionKey: string; semanticHash: string; schemaVersion: string; financialConventionVersion: string; minimumEngineVersion: string; parentVersionId: string | null; createdAt: string }>
  modelInputBindings: Array<{ modelVersionId: string; inputNodeId: string; sourceKind: string; assumptionId: string | null; evidenceVersionId: string | null; documentId: string | null; documentVersionId: string | null; anchorId: string | null; anchorHash: string | null; valuePath: string | null; valueSelector: string | null; staleAfterDays: number | null }>
  scenarios: Array<{ id: string; modelVersionId: string; parentScenarioId: string | null; name: string; semanticHash: string; definition: { overrides: Array<{ nodeId: string; value: UnderwritingValue; reason?: string }> }; createdAt: string }>
  runs: UnderwritingRun[]
  invalidatedRuns?: Array<{ id: string; modelVersionId: string; computedAt?: string; sensitivityCell?: boolean; status: "INVALIDATED"; validity: "INVALID"; result: null; inputSnapshot: null; reason: "EVIDENCE_DERIVATION_NOT_CURRENT" }>
  sensitivities: Array<{ id: string; modelVersionId: string; baseRunId: string; name: string; definitionHash: string; status: string; cellCount: number; createdAt: string }>
  artifactBindings: Array<{ id: string; modelVersionId: string; documentId: string; documentVersionId: string; direction: "input" | "output"; bindingMode: string; modelNodeId: string; anchorId: string; anchorHash: string; valueSelector: string | null; comparisonPolicy: Record<string, unknown> | null; bindingVersion: number; supersedesBindingId: string | null }>
  artifactProjections: Array<Record<string, unknown>>
  complete: true
}

export interface UnderwritingLineage {
  nodeId: string
  calculation: string
  value: UnderwritingValue
  truthClass: string
  directDependencies: string[]
  sourceProvenance: UnderwritingProvenance[]
  dependencies: UnderwritingLineage[]
}

export type IcRecord = Record<string, unknown> & { id?: string }
export interface IcWorkspace {
  debtCapacityHandoff?: import("../../../../finnor-os/packages/private-equity/src/ic-types").IcDebtCapacityHandoff
  canvasEvidence?: import("../../../../finnor-os/packages/shared-types/src/canvas-cut").CanvasIcEvidence | null
  packetRevision: { id: string; openedRevisionId: string | null; sectionHashes: Record<string, string>; changedSections: string[]; blockedReasons: string[] } | null
  viewer: { employeeId: string | null }
  case: IcRecord & { id: string; dealId: string; investmentCaseId: string; state: string; version: number; voteSetVersion: number; votingBasisVersion: number | null; currentRecommendationId: string | null; currentMemoId: string | null; primaryUnderwritingRunId: string | null }
  investmentCase: IcRecord & { id: string; title?: string; summary?: string | null; state?: string; version?: number }
  committee: { config: IcRecord; members: IcRecord[] }
  memo: IcRecord | null
  deck: IcRecord | null
  artifacts: { memo: IcRecord | null; deck: IcRecord | null; workbook?: IcRecord }
  underwriting: null | { run: IcRecord & { id?: string; status?: string; validity?: string; resultHash?: string; modelVersionId?: string; scenarioId?: string | null; worldAt?: string }; checks: IcRecord[]; eligibleUnderPinnedPolicy: boolean; eligibilityBlockers: string[] }
  questions: Array<IcRecord & { id: string; state?: string; version?: number; question?: string; answer?: string | null; substantiationStatus?: string; requiredBeforeVote?: boolean; requiredBeforeDecision?: boolean; sources: IcRecord[] }>
  recommendations: IcRecord[]
  currentRecommendation: (IcRecord & { id?: string; revision?: number; outcome?: string; rationale?: string; memoId?: string; underwritingRunId?: string }) | null
  votes: Array<IcRecord & { id: string; employeeId?: string; recommendationId?: string; choice?: string; rationale?: string | null; recordedAt?: string }>
  dissents: Array<IcRecord & { id: string; employeeId?: string; rationale?: string; sources: IcRecord[] }>
  conditions: Array<IcRecord & { id: string; title?: string; description?: string; conditionType?: string; state?: string; version?: number; ownerEmployeeId?: string; required?: boolean; evidenceRequired?: boolean; sources: IcRecord[] }>
  decisionProposal: IcRecord | null
  decision: (IcRecord & { title?: string; decision?: string; rationale?: string; state?: string; decidedAt?: string; supersedesDecisionId?: string | null }) | null
  decisionProof: IcRecord | null
  readiness: { votingEligible: boolean; decisionEligible: boolean; blockers: string[]; aggregation: null | { counts: { eligible: number; participating: number; approve: number; reject: number; abstain: number; defer: number; thresholdDenominator: number }; quorum: { status: string; required: number; actual: number }; threshold: { status: string; requiredApprovals: number | null; actualApprovals: number; rule: { kind: string } }; process: { status: string; blockers: string[] }; proposedOutcome: string | null } }
  controls: Record<string, boolean>
  controlBlockers: Record<string, string[]>
  asOf: string
}

const settlementTime = z.string().datetime()
const settlementAmount = z.string().regex(/^\d+$/)

// Historical proof from the signed Work response. Unknown/legacy shapes must not
// remove the rest of the brief or be upgraded into verified receipts by the UI.
export const supplierReceiptView = z.object({
  schema: z.literal("finnor.supplier-credit-readback.v1"),
  workId: z.string().uuid(), effectId: z.string().uuid(), effectHash: z.string().regex(/^[a-f0-9]{64}$/),
  originalDeadlineAt: settlementTime, settledAt: settlementTime,
  documentId: z.string().uuid(), sourceVersionId: z.string().uuid(), sourceByteSha256: z.string().regex(/^[a-f0-9]{64}$/),
  operationId: z.string().uuid(), receiptDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  postedCreditMinor: settlementAmount, currency: z.string().regex(/^[A-Z]{3}$/), classification: z.literal("present"),
})
export const standingSettlementView = z.object({
  effectId: z.string().uuid(),
  effectHash: z.string(),
  materialEventId: z.string().uuid().nullable(),
  materialEventAt: settlementTime.nullable(),
  originalOwnerId: z.string().uuid(),
  currentOwnerId: z.string().uuid(),
  originalDeadlineAt: settlementTime,
  approvedAt: settlementTime.nullable(),
  settledAt: settlementTime.nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exposureMinor: settlementAmount,
  verifiedReceipt: z.unknown().optional(),
  outstandingMinor: settlementAmount,
  outstandingAtDeadlineMinor: settlementAmount.nullable(),
  disposition: z.string(),
  stepFailure: z.string().nullable(),
  attempts: z.array(z.object({
    operationId: z.string().uuid(),
    attemptId: z.string().uuid(),
    invocationId: z.string().uuid().nullable(),
    ordinal: z.number().int(),
    outcome: z.string().nullable(),
    preparedAt: settlementTime.nullable(),
    requestMayHaveLeftAt: settlementTime.nullable(),
  })),
  readbacks: z.array(z.object({
    operationId: z.string().uuid(),
    checkedAt: settlementTime,
    classification: z.string(),
    evidence: z.object({
      observed: z.object({ postedCreditMinor: z.string().optional() }).nullish(),
      mismatches: z.array(z.object({ path: z.string() })).optional(),
    }),
  })),
})

export type StandingSettlementView = z.infer<typeof standingSettlementView>

export interface WorkAggregateView {
  computeAdvice?: {
    revision: number
    decision: "investigate" | "request_permission" | "retain"
    selected: string | null
    permissionFor: string | null
    validUntil: number
    executionAuthorityGranted: false
    reservation: null
  }
  mandateProgress?: import('../../../../finnor-os/packages/shared-types/src/mission-ports').MandateRevision
  standingSettlement?: StandingSettlementView[]
  entityLinks?: Array<{ tenantId: string; workId: string; entityType: string; entityId: string; relationship: "about" | "target" | "result" }>

  documentReview?: unknown
  read?: { limit: number; complete: boolean; truncatedTables: string[] }
  work: { id: string; status: string; initialInstruction: string; executionModel: string | null; currentOwnerId: string | null; assignedTo: string | null; createdAt: string; updatedAt: string; failure: unknown; recovery: unknown; finalOutcome: unknown }
  inputs?: Array<{ id: string; contextSnapshot: unknown }>
  plannerAttempts?: Array<{ id: string; attempt: number; status: string; failure: unknown; compilationResult: unknown }>
  objectiveLoop?: { id: string; workId: string; state: string; objective: string; reason: string | null; revision: number; nextStep: string | null } | null
  outcomePack?: {
    id: string; workId: string; objectiveLoopId: string; packId: string; packVersion: number;
    mode: "shadow" | "approval" | "autopilot"; status: string; objective: string;
    subjectRefs: unknown; blockedReason: string | null; finalVerification: unknown;
    updatedAt: string; completedAt: string | null;
    latestAutonomyDecision: { outcome: string; eligible: boolean; reasonCodes: string[]; evaluatedAt: string } | null;
  } | null
  planRevisions: Array<{ id: string; revision: number; parentRevisionId: string | null; reason: string; status: string; goalSpec: unknown; constraintSet: unknown; planningSnapshot: unknown; validation: unknown; planGraph: unknown; score: unknown; graphHash: string; semanticHash: string; completionProof: unknown; selectedAt: string; completedAt: string | null }>
  actions: Array<{ id: string; actionType: string; status: string; summary?: string | null; planRevisionId: string | null; planNodeId: string | null; payload?: unknown; groundedPayload: unknown; predictedReceipt: unknown; createdAt: string }>
  businessEffects: Array<{ id: string; domainActionId: string | null; status: string; effect: unknown; observedResult: unknown; verification: unknown; semanticHash: string }>
  objectiveSteps: Array<{
    workId?: string; objectiveLoopId?: string; objectiveRevision?: number | null; executionState?: string | null;
    decision?: unknown; queryExecutionId?: string | null; domainActionId?: string | null;
    id: string; stepNumber: number; phase: string; decisionKind: string | null; planRevisionId: string | null; planNodeId: string | null; observation: unknown; recoveryKind: string | null; failure: unknown; iterationOutcome: string | null; completedAt: string | null }>
  queryExecutions: Array<{ id: string; status: string; intent: string; resultSummary: unknown }>
  eventWaits: Array<{ id: string; workId?: string; objectiveLoopId?: string; objectiveRevision?: number | null; planRevisionId?: string | null; status: string; expectedEventType: string; deadlineAt: string | null; matchedEventId: string | null }>
  receipts: Array<{ id: string; domainActionId: string | null; actualResult: unknown; failure: unknown; finalizedAt: string | null }>
}

export interface FirmDealProjection {
  root: PeWorldRootRef
  projection: CompanyBrainProjection
  activity: SemanticActivityProjection | null
}

export interface FirmDealProjectionSet {
  items: FirmDealProjection[]
  requested: number
  failedRoots: PeWorldRootRef[]
  failedActivityRoots: PeWorldRootRef[]
}

export interface PeProductData {
  sources: SourceHealthSnapshot[]
  roots: ProductResource<import("../pe/contracts").CompanyBrainSearchResult[]>
  brain: ProductResource<CompanyBrainProjection>
  activity: ProductResource<import("../pe/contracts").SemanticActivityProjection>
  workforce: ProductResource<import("../pe/contracts").WorkforceStatusProjection>
  attention: ProductResource<AttentionQueueResult>
  refreshAll: () => void
}

export interface CommandOpenOptions {
  prompt?: string
  startAtReview?: boolean
  target?: InspectionTarget
  read?: { intent: "closing_readiness" | "open_deal_risks" | "open_findings" | "open_requests" | "deal_workstreams" | "critical_dependencies"; dealId: string; idempotencyKey: string }
}
