import type { AllocationOutstandingCommitment, AllocationResource } from './allocation';

// Only the reviewed, jointly disclosable subset enters this internal interface.
// Periods are zero based, with an exclusive finish. Amounts use the enclosing
// currency and scale. No exchange, fractional rounding or recognition here.
export interface SelectionBasis {
  schema: 'finnor.selection-basis.v1';
  tenantId: string;
  principalId: string;
  workId: string;
  inputId: string;
  loopId: string;
  revision: number;
  purpose: 'PORTFOLIO_PLANNING';
  mandateDigest: string;
  cutDigest: string;
  setDigest: string;
  snapshotDigest: string;
  knowledgeAt: string;
  expiresAt: string;
  rightsRef: string;
  coverage: 'COMPLETE' | 'SUBSET';
  resourceId: string;
  horizon: AllocationResource['horizon'];
  ordinaryPeriods: number;
  extension: SelectionGrant | null;
  entities: { entityId: string; grant: SelectionGrant }[];
  currency: 'USD';
  scale: 2;
  /** Gross funds. Blocked cash, protected reserves and floor are disjoint deductions.
   * Legacy rows give funds already net of blocked cash. */
  fundsMinor: string;
  blockedMinor?: string;
  /** Comparable incremental operating contribution for exactly this horizon. */
  targetMinor?: string;
  search?: 'RANKED' | 'ENUMERATE';
  reservesMinor: string;
  floorMinor: string;
  worlds: string[];
  charges: { id: string; members: string[]; costMinor: string }[];
  jobs: SelectionJob[];
  budget: { maxSubsets: number; milliseconds: number };
}

export interface SelectionGrant {
  ref: string;
  status: 'ACCEPTED' | 'OFFERED' | 'REVOKED';
  observedAt: string;
  validUntil: string;
}

export interface SelectionJob {
  origin: string;
  revision: number;
  entityId: string;
  ownerId: string;
  observedAt: string;
  expiresAt: string;
  review: 'ELIGIBLE' | 'EVIDENCE_ONLY' | 'NOT_AUTHORIZED';
  duration: number;
  earliest: number;
  /** Dated owner availability, in the same periods as the crew register. */
  ownerCalendar?: boolean[];
  /** Planning evidence. S1 must separately confirm each signer on the exact request. */
  requiredSigners?: { principalId: string; grant: SelectionGrant }[];
  verifyPeriods: number;
  due: number;
  amendment: (SelectionGrant & { due: number }) | null;
  mandatory: boolean;
  fixedStart: number | null;
  /** Present only if this exact fixed interval is already held by S5. */
  reservationId: string | null;
  requires: string[];
  overlap: string[];
  /** Ordered by the common worlds array. Null means value unknown. */
  valueMinor: string[] | null;
  /** Immediate costs and exposed principal are disjoint. Both consume headroom. */
  /** Joint-world increments in worlds order. Legacy rows declare fixed costs only. */
  additionalCostMinor?: string[];
  variableMinor: string;
  capitalMinor: string;
}

export interface SelectionSnapshot {
  resources: AllocationResource[];
  outstanding: AllocationOutstandingCommitment[];
  snapshotDigest: string;
}

export interface SelectionSlot {
  origin: string;
  start: number;
  endExclusive: number;
  deadline: number;
}

export interface SelectionPlan {
  slots: SelectionSlot[];
  worstMinor: string;
  byWorldMinor: string[];
  additionalCostMinor: string[];
  remainingLiquidityMinor: string;
  worstWorlds: string[];
  commonMinor: string;
  variableMinor: string;
  capitalMinor: string;
}

export interface SelectionV1 {
  schema: 'finnor.selection.v1';
  basisDigest: string;
  setDigest: string;
  cutDigest: string;
  snapshotDigest: string;
  expiresAt: string;
  currency: 'USD';
  scale: 2;
  coverage: SelectionBasis['coverage'];
  worlds: string[];
  budget: SelectionBasis['budget'];
  evaluatedSubsets: number;
  termination: 'EXHAUSTED' | 'SUBSET_LIMIT' | 'TIME_LIMIT';
  status: 'EXACT' | 'INFEASIBLE' | 'INCOMPLETE' | 'UNKNOWN';
  choice: 'NO_ACTION' | 'OBLIGATIONS_ONLY' | 'ADD_OPTIONAL' | null;
  incumbent: SelectionPlan | null;
  /** Best distinct portfolio in the verified prefix. */
  runnerUp: SelectionPlan | null;
  upperMinor: string | null;
  gapMinor: string | null;
  proof: 'EXACT_ENUMERATION' | 'CAPACITY_RELAXATION' | 'OBLIGATION_CONFLICT' | 'NONE';
  search: 'RANKED' | 'ENUMERATE';
  bindingPeriods: number[];
  periods: ('PAST' | 'PERMISSION_REQUIRED' | 'UNAVAILABLE' | 'PRIOR_HOLD' | 'OCCUPIED' | 'FREE')[];
  bindingDeadlines: string[];
  /** A nonnegative shortfall relative to the covered upper limit only. */
  uncoveredTargetMinor: string | null;
  blockedOwners: string[];
  excluded: { origin: string; reason: string }[];
  /** Offered terms for review only. No right or projected gain is implied. */
  pendingGrantRefs: string[];
  nextEvidence: 'VERIFY_COVERAGE' | 'REVIEW_WINDOWS_AND_CAPACITY' | 'FINISH_SEARCH' | 'RECHECK_INPUTS';
  qualification: 'CONDITIONAL_FINITE_MODEL_ONLY';
  reservesCapital: false;
  executionAuthorityGranted: false;
  planDigest: string;
}
