import type { EconomicRef } from './economic-attribution';

/** Signed integer USD cents. No implied conversion, rate, or distribution. */
export type FinanceMoney = { currency: 'USD'; scale: 2; minor: string };
export interface FinanceProjectionV1 {
  schema: 'finnor.finance-projection.v1';
  revision: string;
  phase: 'awaiting_basis' | 'monitoring' | 'held';
  currentChild: { workId: string; inputId: string; entityId: string };
  basis: { policy: string; from: string; untilExclusive: string; tailEndExclusive: string | null };
  knowledgeAt: string;
  expiresAt: string;
  mandateRef: EconomicRef;
  assessmentRef: EconomicRef | null;
  programmeRef: EconomicRef | null;
  gate: 'OPEN' | 'PASSED_SINGLE_PERIMETER_SCREEN';
  evidenceClass: string | null;
  funding: 'REQUIRES_FRESH_OWNER_READ';
  journalQualification: 'REPORTED_ONLY';
  operatingDigest: string | null;
  journal: Array<{ ref: EconomicRef; lineId: string; amount: FinanceMoney; reverses: string | null }>;
  earnedService: FinanceMoney | null;
  grossReceipt: FinanceMoney | null;
  appliedCash: FinanceMoney | null;
  netCash: FinanceMoney | null;
  refundTotal: FinanceMoney | null;
  modeledCashChange: FinanceMoney | null;
  cashBridge: {
    receiptRef:string; applicationRef:string; refunds:{ref:string; amount:FinanceMoney}[];
    costs:{ref:string; amount:FinanceMoney}[]; paidTax:{ref:string; amount:FinanceMoney};
    ordinaryApplication:{ref:string; amount:FinanceMoney};
  } | null;
  modeledChange: FinanceMoney | null;
  modeledBasis: 'SERVICE_PRETAX';
  bridge: {
    ordinary: FinanceMoney;
    expenses: {ref:string; amount: FinanceMoney}[];
    expenseTotal: FinanceMoney;
    illustrativeTaxBps:number | null; illustrativeAfterTax: FinanceMoney | null;
    alternative: {
      sourceRef: string; ordinary: FinanceMoney; change: FinanceMoney; difference: FinanceMoney;
      omittedUnits: number; selection: 'SAME_ROSTER' | 'SELECTED_SUBSET';
    } | null;
    activationRef: string; acceptanceRef: string; controllerRef: string; comparatorRef: string;
    enrolledUnits: number; serviceUnitId: string;
  } | null;
  objective: {kind:'ADDITIONAL_NET_PROFIT'; target:FinanceMoney; horizonMonths:12;
    illustrativeGap:FinanceMoney | null; qualifiedGap:FinanceMoney | null};
  dispute: {key:string; lineId:string; basis:string; reason:string; requestedEvidence:string; at:string;
    priorAssessmentId:string | null; responseKey:string | null; status:'HELD'|'REVIEWED'} | null;
  attribution: {status:'UNIDENTIFIED'|'INDEPENDENT_FIELD_LOWER_BOUND';
    lower:FinanceMoney | null; upper:null; nativeLevel:string | null};
  independentlyVerifiedProfit: FinanceMoney | null;
  additionalNet: FinanceMoney | null;
  incrementalCash: FinanceMoney | null;
  ownerDistribution: FinanceMoney | null;
  comparison: 'UNVERIFIED' | 'MODELED' | 'WITHDRAWN';
  supersession: { key: string; predecessor: string; reason: string } | null;
  reasons: string[];
  nextStep: 'REVIEW_NOTICE' | 'VERIFY_SOURCES' | 'INDEPENDENT_ASSESSMENT';
  learningEligibility: 'UNVERIFIED' | 'WITHDRAWN';
  trainingAuthorityGranted: false;
  executionAuthorityGranted: false;
  releaseAuthorityGranted: false;
}
