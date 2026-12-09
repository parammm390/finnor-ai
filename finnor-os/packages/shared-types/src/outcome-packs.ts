import type { BusinessEffectOperationClass } from "./business-effects";
import type { CanonicalEntityRef } from "./company-graph";
import type { ObjectiveSuccessCondition } from "./objectives";

export const OUTCOME_PACK_CONTRACT_VERSION = 1 as const;
export const OUTCOME_PACK_AUTONOMY_MODES = ["shadow", "approval", "autopilot"] as const;
export type OutcomePackAutonomyMode = (typeof OUTCOME_PACK_AUTONOMY_MODES)[number];

export const OUTCOME_PACK_IDS = [
  "deal_to_verified_closing_readiness",
  "deal_request_resolution",
  "critical_deal_dependency_resolution",
  "general_operator_objective",
] as const;
export type OutcomePackId = (typeof OUTCOME_PACK_IDS)[number];

export type OutcomeCertificationLevel = "deterministic" | "chaos" | "sandbox" | "live_provider" | "production";
export type OutcomeCertificationStatus = "LOCAL_PASS" | "SANDBOX_PASS" | "LIVE_TEST_PASS" | "BLOCKED_CONFIG" | "NOT_CERTIFIED" | "SUSPENDED";

export interface OutcomePackCapabilityRequirement {
  capability: string;
  required: boolean;
  maxSourceLagMs: number | null;
  acceptedModes: Array<"real" | "sandbox" | "emulator">;
}

export interface OutcomePackSlo {
  metric: string;
  comparison: "eq" | "gte" | "lte";
  threshold: number;
  unit: "count" | "ratio" | "milliseconds" | "seconds";
  critical: boolean;
  rationale: string;
}

export interface OutcomePackDefinition {
  contractVersion: typeof OUTCOME_PACK_CONTRACT_VERSION;
  id: OutcomePackId;
  version: number;
  title: string;
  objectiveClass: string;
  supportedTenantPrerequisites: string[];
  requiredCapabilities: OutcomePackCapabilityRequirement[];
  allowedEffectClasses: BusinessEffectOperationClass[];
  permanentlyApprovalRequiredEffectClasses: BusinessEffectOperationClass[];
  authorityRequirements: string[];
  approvalBoundaries: string[];
  recoveryPaths: string[];
  compensationCapabilities: string[];
  irreversibilityBoundaries: string[];
  evidenceRequirements: string[];
  terminalBlockedConditions: string[];
  verificationRules: string[];
  slos: OutcomePackSlo[];
  dependencyVersions: {
    effectCompiler: number;
    objectiveController: number;
    autonomySemantics: number;
    sourceTruth: number;
    verification: number;
  };
}

export interface OutcomePackStartBinding {
  packId: OutcomePackId;
  packVersion: number;
  mode: OutcomePackAutonomyMode;
  objective: string;
  subjectRefs: CanonicalEntityRef<string>[];
  successCondition: ObjectiveSuccessCondition;
  input: Record<string, unknown>;
  certificationFingerprint: string;
}

export interface OutcomePackGrantScope {
  effectClasses: BusinessEffectOperationClass[];
  resources: Array<{ type: string; ids?: string[] }>;
  principal: string;
  providers: Array<{ provider: string; applicationAccountId?: string }>;
  maxAmountUsd: number | null;
  maxRisk: "low" | "medium" | "high";
  validFrom: string;
  expiresAt: string;
  policyVersion: number | null;
  authorityRevision: number;
  certificationFingerprint: string;
  reviewAfter: string;
}

export interface AutonomyGateResult {
  eligible: boolean;
  outcome: "shadow_only" | "approval_required" | "autopilot_allowed" | "blocked" | "not_pack_work";
  reasonCodes: string[];
  grantId: string | null;
  packId: OutcomePackId | null;
  packVersion: number | null;
  mode: OutcomePackAutonomyMode | null;
  certificationFingerprint: string | null;
  evaluatedAt: string;
}

export interface OutcomeTrustMetrics {
  totalRuns: number;
  verifiedRuns: number;
  verificationCoverage: number;
  verifiedEffectCoverage: number;
  verifiedSuccessRate: number;
  divergentEffects: number;
  divergenceRate: number;
  rejectedActions: number;
  humanRejectionRate: number;
  uncertainOutcomes: number;
  duplicateConsequentialEffects: number;
  policyOrAuthorityViolations: number;
  compensationCount: number;
  manualEscalations: number;
  recoveryRate: number;
}

export interface OutcomeAutonomyReadiness {
  state: "UNCERTIFIED" | "SHADOW_ELIGIBLE" | "APPROVAL_CERTIFIED" | "AUTOPILOT_ELIGIBLE" | "SUSPENDED";
  eligible: boolean;
  gates: Array<{ code: string; passed: boolean; observed: number | string | boolean | null; required: number | string | boolean }>;
  metrics: OutcomeTrustMetrics;
  evaluatedAt: string;
}

export const INSTALLATION_TEMPLATE_CONTRACT_VERSION = 1 as const;
export type InstallationActorRole = "owner" | "participant";

export const INSTALLATION_READINESS_STAGES = [
  "not_configured",
  "preflight_blocked",
  "preview_ready",
  "shadow_verified",
  "awaiting_reviewer_acceptance",
  "ready_first_result_accepted",
] as const;
export type InstallationReadinessStage = (typeof INSTALLATION_READINESS_STAGES)[number];

export interface InstallationTemplateSourceRequirement {
  capability: string;
  label: string;
  required: boolean;
  acceptedModes: Array<"real" | "sandbox">;
  maxSourceLagMs: number | null;
  requiredScopes: string[];
  readPurpose: string;
  writesExternal: boolean;
}

export interface InstallationTemplateHumanPermissions {
  requesterRoles: InstallationActorRole[];
  reviewerRoles: InstallationActorRole[];
  effectApproverRoles: InstallationActorRole[];
  requireIndependentReviewer: boolean;
  visibilityBoundary: string;
}

export interface InstallationTemplateSampleInput {
  kind: "restricted_sample" | "labeled_fixture";
  label: string;
  description: string;
  reads: string[];
  produces: string[];
  visibleTo: string[];
  requiresApprovalFor: string[];
  /** Simulated or fixture previews never count toward installation readiness. */
  countsTowardReadiness: false;
}

export interface InstallationTemplateFailureCheck {
  code: string;
  label: string;
  severity: "blocker" | "warning";
  remediation: string;
}

export interface InstallationTemplateExpectedOutput {
  primaryArtifact: string;
  canonicalQueryIntent: "closing_readiness" | "open_requests" | "critical_dependencies" | null;
  verificationRule: string;
  completionProofRequired: boolean;
}

export interface InstallationTemplateRunBudget {
  maxSteps: number;
  maxActions: number;
  maxQueries: number;
  maxPlannerFailures: number;
  maxConsecutiveNoProgress: number;
  defaultDeadlineMinutes: number;
}

export interface InstallationTemplateReviewerContract {
  roleDescription: string;
  acceptanceCriteria: string[];
  forbidsSimulatedResults: true;
  requiresCurrentRightsCheck: true;
  requireIndependentReviewer: boolean;
}

export interface InstallationTemplateDeadlinePolicy {
  defaultWindowMinutes: number;
  escalationRule: string;
  missedDeadlineCountsAsMiss: true;
}

export interface InstallationTemplateRollbackPolicy {
  pauseBehavior: string;
  revokeBehavior: string;
  inFlightEffectRule: string;
  historicalReceiptsPreserved: true;
}

export interface InstallationTemplateContract {
  contractVersion: typeof INSTALLATION_TEMPLATE_CONTRACT_VERSION;
  templateVersion: number;
  packId: OutcomePackId;
  packVersion: number;
  packFingerprint: string;
  templateFingerprint: string;
  title: string;
  responsibilitySummary: string;
  requiresDealBinding: boolean;
  requiredSources: InstallationTemplateSourceRequirement[];
  humanPermissions: InstallationTemplateHumanPermissions;
  sampleInput: InstallationTemplateSampleInput;
  knownFailureChecks: InstallationTemplateFailureCheck[];
  expectedOutput: InstallationTemplateExpectedOutput;
  runBudget: InstallationTemplateRunBudget;
  reviewerContract: InstallationTemplateReviewerContract;
  deadlinePolicy: InstallationTemplateDeadlinePolicy;
  rollbackPolicy: InstallationTemplateRollbackPolicy;
  /** Template definitions remain strictly separate from live grants and runtime attempts. */
  separatesConfigurationFromGrants: true;
}

export type InstallationPreflightStatus = "ready" | "missing" | "blocked" | "warning";

export interface InstallationSourcePreflightCheck {
  capability: string;
  label: string;
  required: boolean;
  status: InstallationPreflightStatus;
  configured: boolean;
  boundToPack: boolean;
  mode: string | null;
  connectionStatus: string | null;
  freshnessState: string | null;
  sourceLagMs: number | null;
  missingScopes: string[];
  reasonCodes: string[];
  remediation: string | null;
}

export interface InstallationPermissionPreflightCheck {
  actorRole: InstallationActorRole;
  actorEmployeeId: string | null;
  canRequest: boolean;
  canReview: boolean;
  canApproveEffects: boolean;
  requireIndependentReviewer: boolean;
  reasonCodes: string[];
  visibilityBoundary: string;
}

export interface InstallationFailurePreflightCheck {
  code: string;
  label: string;
  severity: "blocker" | "warning";
  passed: boolean;
  detail: string;
  remediation: string | null;
}

export interface InstallationPreviewPlan {
  mode: "restricted_sample" | "labeled_fixture";
  countsTowardReadiness: false;
  label: string;
  description: string;
  dealId: string | null;
  reads: string[];
  produces: string[];
  visibleTo: string[];
  requiresApprovalFor: string[];
  runBudget: InstallationTemplateRunBudget;
  rollbackSummary: string;
  blockedByPreflight: boolean;
  missingItems: string[];
}

export interface InstallationReviewerReceipt {
  receiptId: string;
  packId: OutcomePackId;
  packVersion: number;
  templateVersion: number;
  templateFingerprint: string;
  runId: string;
  workId: string;
  dealId: string | null;
  outcome: "accepted" | "rejected";
  reviewerEmployeeId: string;
  reviewerRole: InstallationActorRole;
  reviewerAuthorityRevision: number | null;
  runMode: OutcomePackAutonomyMode;
  simulated: false;
  evidenceDigest: string;
  note: string;
  kickoffAt: string | null;
  acceptedAt: string;
}

export interface InstallationReadinessMetrics {
  acceptedRealResultsCount: number;
  rejectedReviewCount: number;
  verifiedShadowRunsCount: number;
  verifiedRealRunsCount: number;
  simulatedPreviewsExcludedFromReadiness: true;
  kickoffToFirstAcceptedMinutes: number | null;
}

export interface InstallationPreflightReport {
  packId: OutcomePackId;
  packVersion: number;
  templateVersion: number;
  templateFingerprint: string;
  stage: InstallationReadinessStage;
  readyForActivation: boolean;
  missingItems: string[];
  sourceChecks: InstallationSourcePreflightCheck[];
  permissionCheck: InstallationPermissionPreflightCheck;
  failureChecks: InstallationFailurePreflightCheck[];
  preview: InstallationPreviewPlan;
  latestReviewerReceipt: InstallationReviewerReceipt | null;
  eligibleReviewRunId: string | null;
  metrics: InstallationReadinessMetrics;
  evaluatedAt: string;
}
