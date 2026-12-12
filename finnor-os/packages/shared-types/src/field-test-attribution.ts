/** S7 12-month founder's field-test attribution ledger contracts.
 * Owns pre-intervention intended action, intervention delta, authorization,
 * verified execution outcome, strict recognition/exclusion accounting,
 * dual-ledger reconciliation, and field-gate evaluation. Never grants execution. */
import type {
  EconomicCostCategory,
  EconomicEvidenceClass,
  EconomicEvidenceResolution,
  EconomicInterval,
  EconomicRef,
} from './economic-attribution';

export const FIELD_TEST_REALIZED_RECOGNITION_CLASSES = [
  'REALIZED_OPERATING_REVENUE',
  'REALIZED_EXPENSE_REDUCTION',
  'REALIZED_DEPRECIATION_REDUCTION',
  'REALIZED_FINANCING_SAVING',
  'REALIZED_TAX_EFFECT',
  'REALIZED_RESTRUCTURING_COST',
  'REALIZED_EXIT_EFFECT',
  'INCREMENTAL_COST',
] as const;

export const FIELD_TEST_EXCLUDED_RECOGNITION_CLASSES = [
  'UNRELATED_ACQUISITION_GAIN',
  'MARKET_GAIN',
  'ASSET_BASIS_ADJUSTMENT',
  'UNREALIZED_MARK',
  'PURCHASE_DISCOUNT',
  'DEBT_DRAW',
  'PROJECTED_MARGIN',
  'INTERNAL_TRANSFER',
] as const;

export const FIELD_TEST_RECOGNITION_CLASSES = [
  ...FIELD_TEST_REALIZED_RECOGNITION_CLASSES,
  ...FIELD_TEST_EXCLUDED_RECOGNITION_CLASSES,
] as const;

export type FieldTestRealizedRecognitionClass =
  typeof FIELD_TEST_REALIZED_RECOGNITION_CLASSES[number];
export type FieldTestExcludedRecognitionClass =
  typeof FIELD_TEST_EXCLUDED_RECOGNITION_CLASSES[number];
export type FieldTestRecognitionClass =
  typeof FIELD_TEST_RECOGNITION_CLASSES[number];

export const FIELD_TEST_EXECUTION_STATUSES = [
  'VERIFIED_READBACK',
  'HTTP_ACCEPTED_ONLY',
  'RECOMMENDATION_ONLY',
  'PARTIAL',
  'FAILED',
  'NONADOPTED',
  'REFUSED',
  'OVERRIDDEN',
  'REVERSED',
] as const;

export type FieldTestExecutionStatus =
  typeof FIELD_TEST_EXECUTION_STATUSES[number];

export type FieldTestCounterfactualMethod =
  | 'DESIGN_BASED_CLUSTER_CONTROL'
  | 'MATCHED_PAIR_CONTROL'
  | 'OBSERVATIONAL_UNIDENTIFIED';

export interface PriceLeakagePilot {
  contractFamilyRef: EconomicRef;
  eligibilityRuleRef: EconomicRef;
  decisionRuleRef: EconomicRef;
  ledgerDestinationRef: EconomicRef;
  sourceIssuers: Array<{owner: string; principalId: string}>;
  shadowUntil: string;
  reversalWindowDays: number;
  eligibleLines: Array<{
    interventionId: string;
    invoiceLineId: string;
    /** Opt-in for the existing USD supplier-credit owner. No recognition authority. */
    supplierCredit?: {workId: string; contractId: string; servicePeriodStart: string; servicePeriodEndExclusive: string};
    clusterId: string;
    arm: 'FINNOR' | 'CONTROL';
    deadline: string;
  }>;
}

export interface PriceLeakageValidation {
  interventionId: string;
  validatedAt: string;
  contractRef: EconomicRef;
  fulfillmentRef: EconomicRef;
  invoiceRef: EconomicRef;
  reviewerRef: EconomicRef;
}

export interface PriceLeakageClose {
  financeSignoffRef: EconomicRef;
  comparisonRef: EconomicRef | null;
  /** Through when the finance owner observed reversals, separately from the first-year accrual cut. */
  observationThroughAt?: string;
}

export interface PriceLeakageAccountingBasis {
  kind: 'POSTING' | 'REVERSAL' | 'IMPLEMENTATION' | 'LOST_BUSINESS' | 'OPERATING_EFFORT' | 'PROGRAMME_COST';
  destinationRef: EconomicRef;
  reversesLineId: string | null;
  /** Distinguishes the effect from the finance journal's own canonicalObjectId. */
  supplierCredit?: {effectId: string; receiptDigest: string; claimBindingRef: EconomicRef};
}

export interface PriceLeakageProof {
  cases: Array<{
    interventionId: string;
    arm: 'FINNOR' | 'CONTROL';
    status: 'OPEN' | 'REFUSED' | 'FAILED' | 'REVERSED' | 'RECOGNIZED' | 'CONTROL';
    reasons: string[];
  }>;
  financeRecognized: boolean;
  completeEligibleCohort: boolean;
  comparison: 'CLUSTER_CONTROL' | 'OBSERVATIONAL_ONLY';
  reasons: string[];
}

export interface FieldTestValueProjection {
  schema: 'finnor.field-test-value-projection.v1';
  assessmentRef: EconomicRef;
  reportingEntityId: string;
  currency: string;
  asOf: string;
  status: 'AS_RECONCILED' | 'RECONCILIATION_REQUIRED';
  estimated: {pending: EconomicInterval; headedForRealization: EconomicInterval};
  recognized: EconomicInterval | null;
  attributed: EconomicInterval | null;
  comparison: PriceLeakageProof['comparison'];
  cases: PriceLeakageProof['cases'];
  gapReasons: string[];
}

export interface FieldTestMandate {
  schema: 'finnor.field-test-mandate.v1';
  version: 's7-field-test-net-profit-v1';
  semanticOwner: 'S7';
  key: string;
  episodeId: string;
  reportingEntityId: string;
  reportingEntityRef: EconomicRef;
  accountingBasis: string;
  currency: string;
  annualRevenueBaseline: string;
  targetAdditionalNetProfit: string;
  periodStartAt: string;
  periodEndAt: string;
  horizonMonths: 12;
  registeredAt: string;
  rightsGrantRef: EconomicRef;
  comparatorProtocolRef: EconomicRef;
  eligiblePopulationRef: EconomicRef;
  counterfactualMethod: FieldTestCounterfactualMethod;
  independentFinanceReviewerRef: EconomicRef;
  independentCausalReviewerRef: EconomicRef;
  excludedGainCategories: Array<'UNRELATED_ACQUISITION_GAIN' | 'MARKET_GAIN'>;
  correctionOf: EconomicRef | null;
  priceLeakagePilot?: PriceLeakagePilot;
}

export interface FieldTestIntendedAction {
  interventionId: string;
  unitId: string;
  reportingEntityId: string;
  intendedActionSummary: string;
  intendedActionDigest: string;
  incumbentPolicyRef: EconomicRef;
  comparatorRuleRef: EconomicRef;
  registeredAt: string;
  witnessedByRef: EconomicRef;
  /** Null only for prospectively enrolled supplier cases without a qualified counterfactual. */
  expectedBaselineNetProfit: EconomicInterval | null;
}

export interface FieldTestInterventionChange {
  interventionId: string;
  changedAt: string;
  actionChanged: boolean;
  changedActionSummary: string;
  changedActionDigest: string;
  deltaFromIntendedSummary: string;
  exposureUnitIds: string[];
  actionBoundsRef: EconomicRef;
}

export interface FieldTestAuthorization {
  interventionId: string;
  authorizerId: string;
  authorizerRole: string;
  authorityScopeRef: EconomicRef;
  authorizedActionDigest: string;
  authorizedAt: string;
  validUntil: string;
  revokedAt: string | null;
  signedAuthorizationRef: EconomicRef;
}

export interface FieldTestExecutionOutcome {
  interventionId: string;
  status: FieldTestExecutionStatus;
  observedAt: string;
  providerKey: string | null;
  providerReadbackRef: EconomicRef | null;
  manualAttestationRef: EconomicRef | null;
  overrideOrFailureNote: string | null;
  partialEffectRatio: string | null;
  /** Explicit null records an offer that never created a Work. */
  originalWorkId?: string | null;
  originalEffect?: {workId: string; effectId: string; semanticHash: string; reservationRef: EconomicRef};
}

export interface FieldTestAccountingLine {
  lineId: string;
  canonicalObjectId: string;
  interventionId: string | null;
  reportingEntityId: string;
  currency: string;
  accrualAt: string;
  periodCloseAt: string;
  recognitionClass: FieldTestRecognitionClass;
  amount: EconomicInterval;
  costCategory: EconomicCostCategory | null;
  sourceRef: EconomicRef;
  controllerSignoffRef: EconomicRef | null;
  supersedesLineId: string | null;
  priceLeakageBasis?: PriceLeakageAccountingBasis;
}

export interface FieldTestCounterfactualEstimate {
  interventionId: string;
  identification: 'DESIGN_BASED_CONDITIONAL' | 'UNIDENTIFIED';
  counterfactualNetProfit: EconomicInterval;
  samplingRadiusUpper: string;
  assumptions: string[];
  limitations: string[];
  jointReconciliationRef: EconomicRef | null;
  independentCausalEvidenceRef: EconomicRef | null;
}

export interface FieldTestOpportunityItem {
  opportunityId: string;
  interventionId: string | null;
  reportingEntityId: string;
  stage:
    | 'PENDING'
    | 'HEADED_FOR_REALIZATION'
    | 'RECOGNIZED'
    | 'INDEPENDENTLY_ATTRIBUTABLE';
  expectedNetProfitAfterCosts: EconomicInterval;
  knownCosts: EconomicInterval;
  dependencyIds: string[];
  serviceFloorPreserved: boolean;
  recognizabilityBasis: string;
  unknowns: string[];
  estimateRef?: EconomicRef;
}

export interface FieldTestRestatementNotice {
  noticeId: string;
  kind: 'RESTATEMENT' | 'RECLASSIFICATION' | 'LATE_COST' | 'INVALIDATION';
  affectedInterventionIds: string[];
  affectedLineIds: string[];
  effectiveAt: string;
  recordedAt: string;
  reason: string;
  sourceRef: EconomicRef;
  resolvedByReconciliationRef: EconomicRef | null;
}

export interface FieldTestReconciliationInput {
  schema: 'finnor.field-test-reconciliation-request.v1';
  tenantId: string;
  principalId: string;
  mandate: FieldTestMandate;
  mandateRef: EconomicRef;
  reconciledAt: string;
  asOf: string;
  elapsedMonths: number;
  intendedActions: FieldTestIntendedAction[];
  interventionChanges: FieldTestInterventionChange[];
  authorizations: FieldTestAuthorization[];
  executionOutcomes: FieldTestExecutionOutcome[];
  accountingLines: FieldTestAccountingLine[];
  counterfactuals: FieldTestCounterfactualEstimate[];
  opportunities: FieldTestOpportunityItem[];
  restatementNotices: FieldTestRestatementNotice[];
  evidence: EconomicEvidenceResolution[];
  jointReconciliationRef: EconomicRef | null;
  priorReconciliationRef: EconomicRef | null;
  allIncrementalCostsBookedOnce: boolean;
  priceLeakage?: {
    validations: PriceLeakageValidation[];
    close: PriceLeakageClose | null;
    completeHistory: boolean;
  };
}

export interface FieldTestExcludedBreakdown {
  total: EconomicInterval;
  unrelatedAcquisitions: EconomicInterval;
  marketGains: EconomicInterval;
  assetBasisAdjustments: EconomicInterval;
  unrealizedMarks: EconomicInterval;
  purchaseDiscounts: EconomicInterval;
  debtDraws: EconomicInterval;
  projectedMargins: EconomicInterval;
  internalTransfers: EconomicInterval;
}

export interface FieldTestInterventionAudit {
  interventionId: string;
  unitId: string;
  intendedActionSummary: string;
  intendedActionRegisteredBeforeChange: boolean;
  actionChanged: boolean;
  changedActionSummary: string | null;
  authorizerId: string | null;
  authorizerRole: string | null;
  authorizationValid: boolean;
  executionStatus: FieldTestExecutionStatus | 'MISSING';
  executionVerified: boolean;
  recognizedGrossBenefit: EconomicInterval;
  incrementalCosts: EconomicInterval;
  recognizedNetProfitAfterCosts: EconomicInterval;
  excludedTotal: EconomicInterval;
  attributableNetProfitAfterCosts: EconomicInterval | null;
  causalIdentification: 'DESIGN_BASED_CONDITIONAL' | 'UNIDENTIFIED';
  preservedInCohort: true;
  reasons: string[];
}

export interface FieldTestReconciliationResult {
  priceLeakage?: PriceLeakageProof;
  schema: 'finnor.field-test-reconciliation.v1';
  version: 's7-field-test-net-profit-v1';
  semanticOwner: 'S7';
  ref: EconomicRef;
  tenantId: string;
  principalId: string;
  mandateRef: EconomicRef;
  reportingEntityId: string;
  currency: string;
  reconciledAt: string;
  asOf: string;
  priorReconciliationRef: EconomicRef | null;
  programmeOpportunityLedger: {
    pending: EconomicInterval;
    headedForRealization: EconomicInterval;
    recognized: EconomicInterval;
    independentlyAttributable: EconomicInterval;
    targetAdditionalNetProfit: string;
    remainingGapToTarget: EconomicInterval;
    elapsedMonths: number;
    remainingMonths: number;
    requiredMonthlyPaceForRemainingGap: EconomicInterval | null;
    unsupportedHeadlineGap: boolean;
  };
  fieldAttributionLedger: {
    cohortCounts: {
      totalRegistered: number;
      changedActions: number;
      adoptedOriginalPlan: number;
      verifiedExecuted: number;
      httpOrRecommendationOnly: number;
      failed: number;
      nonadopted: number;
      overridden: number;
      reversed: number;
      negativeOutcomeCount: number;
    };
    recognizedGrossBenefit: EconomicInterval;
    incrementalCosts: EconomicInterval;
    recognizedNetProfitAfterCosts: EconomicInterval;
    excludedAmounts: FieldTestExcludedBreakdown;
    attributableNetProfitAfterCosts: EconomicInterval | null;
    causalIdentification: 'DESIGN_BASED_CONDITIONAL' | 'UNIDENTIFIED';
    completeCosts: boolean;
    interventions: FieldTestInterventionAudit[];
    overlappingExposureUnitIds: string[];
    activeRestatementNoticeIds: string[];
    claimCurrent: boolean;
  };
  predicates: {
    eligibleOptionChanged: boolean;
    changedOptionExecuted: boolean;
    effectReachedReportingPeriodAndEntity: boolean;
    observedIncrementDependsOnPolicy: boolean;
    claimRemainsCurrent: boolean;
  };
  fieldGate: {
    status: 'OPEN' | 'CLOSED';
    independentFieldEvidenceEstablished: boolean;
    targetMetAtLowerBound: boolean;
    blockingReasons: string[];
  };
  evidenceClass: EconomicEvidenceClass;
  reasons: string[];
  executionAuthorityGranted: false;
  capabilityAdmissionGranted: false;
  protectedReceipt: null;
}
