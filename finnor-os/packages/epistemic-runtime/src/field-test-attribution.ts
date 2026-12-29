/** Pure S7 12-month founder's field-test attribution engine.
 * Exact BigInt-rational arithmetic; enforces pre-intervention registration,
 * action-change verification, authorization, verified readback, strict
 * recognition/exclusion accounting, restatement reopening, dual-ledger
 * reconciliation, and fail-closed field-gate evaluation. */
import { z } from 'zod';
import {
  ECONOMIC_COST_CATEGORIES,
  type EconomicEvidenceResolution,
  type EconomicInterval,
  type EconomicRef,
} from '../../shared-types/src/economic-attribution';
import {
  FIELD_TEST_EXECUTION_STATUSES,
  FIELD_TEST_RECOGNITION_CLASSES,
  type FieldTestAccountingLine,
  type FieldTestAuthorization,
  type FieldTestCounterfactualEstimate,
  type FieldTestExcludedBreakdown,
  type FieldTestExecutionOutcome,
  type FieldTestIntendedAction,
  type FieldTestInterventionAudit,
  type FieldTestInterventionChange,
  type FieldTestMandate,
  type FieldTestOpportunityItem,
  type FieldTestReconciliationInput,
  type FieldTestReconciliationResult,
  type FieldTestRestatementNotice,
  type PriceLeakageClose,
  type PriceLeakageValidation,
} from '../../shared-types/src/field-test-attribution';
import {
  EconomicContractError,
  economicHash,
  immutableEconomic,
} from './economic-attribution';
import { distinctDestinationOutcomes, evaluatePriceLeakage } from './price-leakage';

const refuse = (code: string): never => {
  throw new EconomicContractError(code);
};

const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
};

class Q {
  readonly n: bigint;
  readonly d: bigint;
  constructor(n: bigint, d = 1n) {
    if (d === 0n) refuse('ZERO_DENOMINATOR');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n, d);
    this.n = n / g;
    this.d = d / g;
  }
  static dec(v: string): Q {
    if (typeof v !== 'string' || v.length > 36 || !/^-?\d+(?:\.\d{1,12})?$/.test(v)) {
      refuse('INVALID_DECIMAL');
    }
    const neg = v.startsWith('-');
    const [a, b = ''] = (neg ? v.slice(1) : v).split('.');
    return new Q(BigInt(a! + b) * (neg ? -1n : 1n), 10n ** BigInt(b.length));
  }
  add(b: Q) {
    return new Q(this.n * b.d + b.n * this.d, this.d * b.d);
  }
  sub(b: Q) {
    return new Q(this.n * b.d - b.n * this.d, this.d * b.d);
  }
  div(b: Q) {
    return new Q(this.n * b.d, this.d * b.n);
  }
  cmp(b: Q) {
    const x = this.n * b.d - b.n * this.d;
    return x < 0n ? -1 : x > 0n ? 1 : 0;
  }
  out(up: boolean): string {
    const scale = 1000000000000n;
    const n = this.n * scale;
    let v = n / this.d;
    if (n % this.d !== 0n && (up ? n > 0n : n < 0n)) {
      v += up ? 1n : -1n;
    }
    const sign = v < 0n ? '-' : '';
    const s = (v < 0n ? -v : v).toString().padStart(13, '0');
    const frac = s.slice(-12).replace(/0+$/, '');
    return sign + s.slice(0, -12) + (frac ? '.' + frac : '');
  }
}

const ZERO = new Q(0n);
type I = { l: Q; u: Q };
const zeroI = (): I => ({ l: ZERO, u: ZERO });
const toI = (v: EconomicInterval): I => ({ l: Q.dec(v.lower), u: Q.dec(v.upper) });
const fromI = (v: I): EconomicInterval => ({ lower: v.l.out(false), upper: v.u.out(true) });
const addI = (a: I, b: I): I => ({ l: a.l.add(b.l), u: a.u.add(b.u) });
const subI = (a: I, b: I): I => ({ l: a.l.sub(b.u), u: a.u.sub(b.l) });
const divPosI = (a: I, d: Q): I => ({ l: a.l.div(d), u: a.u.div(d) });
const maxQ = (a: Q, b: Q): Q => (a.cmp(b) >= 0 ? a : b);
const minQ = (a: Q, b: Q): Q => (a.cmp(b) <= 0 ? a : b);

const T = z.string().min(1).max(4096);
const D = z
  .string()
  .regex(/^-?\d+(?:\.\d{1,12})?$/)
  .max(36)
  .refine(
    (s) => Q.dec(s).cmp(new Q(1000000000000000n)) <= 0 && Q.dec(s).cmp(new Q(-1000000000000000n)) >= 0,
  );
const DT = z.string().datetime({ offset: true });
const DIGEST = z.string().regex(/^[a-f0-9]{64}$/);
const R = z
  .object({
    owner: T.max(128),
    id: T,
    version: T.max(256),
    contentDigest: DIGEST,
  })
  .strict();
const IS = z
  .object({ lower: D, upper: D })
  .strict()
  .refine((v) => Q.dec(v.lower).cmp(Q.dec(v.upper)) <= 0, 'Reversed interval');
const costCategorySchema = z.enum(ECONOMIC_COST_CATEGORIES);
const recognitionClassSchema = z.enum(FIELD_TEST_RECOGNITION_CLASSES);
const executionStatusSchema = z.enum(FIELD_TEST_EXECUTION_STATUSES);

const mandateSchema = z
  .object({
    schema: z.literal('finnor.field-test-mandate.v1'),
    version: z.literal('s7-field-test-net-profit-v1'),
    semanticOwner: z.literal('S7'),
    key: T.max(256),
    episodeId: T,
    reportingEntityId: T.max(256),
    reportingEntityRef: R,
    accountingBasis: T.max(256),
    currency: z.string().regex(/^[A-Z]{3}$/),
    annualRevenueBaseline: D,
    targetAdditionalNetProfit: D,
    periodStartAt: DT,
    periodEndAt: DT,
    horizonMonths: z.literal(12),
    registeredAt: DT,
    rightsGrantRef: R,
    comparatorProtocolRef: R,
    eligiblePopulationRef: R,
    counterfactualMethod: z.enum([
      'DESIGN_BASED_CLUSTER_CONTROL',
      'MATCHED_PAIR_CONTROL',
      'OBSERVATIONAL_UNIDENTIFIED',
    ]),
    independentFinanceReviewerRef: R,
    independentCausalReviewerRef: R,
    excludedGainCategories: z
      .array(z.enum(['UNRELATED_ACQUISITION_GAIN', 'MARKET_GAIN']))
      .min(2)
      .max(2),
    correctionOf: R.nullable(),
    priceLeakagePilot: z.object({
      contractFamilyRef: R,
      eligibilityRuleRef: R,
      decisionRuleRef: R,
      ledgerDestinationRef: R,
      sourceIssuers: z.array(z.object({owner: T.max(128), principalId: z.string().uuid()}).strict()).min(1).max(32),
      shadowUntil: DT,
      reversalWindowDays: z.number().int().min(1).max(365),
      eligibleLines: z.array(z.object({
        interventionId: T.max(256),
        invoiceLineId: T.max(256),
        supplierCredit: z.object({
          workId: z.string().uuid(), contractId: T.max(256),
          servicePeriodStart: z.string().date(), servicePeriodEndExclusive: z.string().date(),
        }).strict().optional(),
        clusterId: T.max(256),
        arm: z.enum(['FINNOR', 'CONTROL']),
        deadline: DT,
      }).strict()).min(1).max(4096),
    }).strict().optional(),
  })
  .strict();

const intendedActionSchema = z
  .object({
    interventionId: T.max(256),
    unitId: T.max(256),
    reportingEntityId: T.max(256),
    intendedActionSummary: T,
    intendedActionDigest: DIGEST,
    incumbentPolicyRef: R,
    comparatorRuleRef: R,
    registeredAt: DT,
    witnessedByRef: R,
    expectedBaselineNetProfit: IS.nullable(),
  })
  .strict();

const interventionChangeSchema = z
  .object({
    interventionId: T.max(256),
    changedAt: DT,
    actionChanged: z.boolean(),
    changedActionSummary: T,
    changedActionDigest: DIGEST,
    deltaFromIntendedSummary: T,
    exposureUnitIds: z.array(T.max(256)).min(1).max(256),
    actionBoundsRef: R,
  })
  .strict();

const authorizationSchema = z
  .object({
    interventionId: T.max(256),
    authorizerId: T.max(256),
    authorizerRole: T.max(128),
    authorityScopeRef: R,
    authorizedActionDigest: DIGEST,
    authorizedAt: DT,
    validUntil: DT,
    revokedAt: DT.nullable(),
    signedAuthorizationRef: R,
  })
  .strict();

const executionOutcomeSchema = z
  .object({
    interventionId: T.max(256),
    status: executionStatusSchema,
    observedAt: DT,
    providerKey: T.max(256).nullable(),
    providerReadbackRef: R.nullable(),
    manualAttestationRef: R.nullable(),
    overrideOrFailureNote: T.nullable(),
    partialEffectRatio: D.nullable(),
  })
  .strict();

const accountingLineSchema = z
  .object({
    lineId: T.max(256),
    canonicalObjectId: T.max(256),
    interventionId: T.max(256).nullable(),
    reportingEntityId: T.max(256),
    currency: z.string().regex(/^[A-Z]{3}$/),
    accrualAt: DT,
    periodCloseAt: DT,
    recognitionClass: recognitionClassSchema,
    amount: IS,
    costCategory: costCategorySchema.nullable(),
    sourceRef: R,
    controllerSignoffRef: R.nullable(),
    supersedesLineId: T.max(256).nullable(),
    priceLeakageBasis: z.object({
      kind: z.enum(['POSTING', 'REVERSAL', 'IMPLEMENTATION', 'LOST_BUSINESS', 'OPERATING_EFFORT']),
      destinationRef: R,
      reversesLineId: T.max(256).nullable(),
      supplierCredit: z.object({ effectId: z.string().uuid(), receiptDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/), claimBindingRef: R }).strict().optional(),
    }).strict().optional(),
  })
  .strict();

const counterfactualSchema = z
  .object({
    interventionId: T.max(256),
    identification: z.enum(['DESIGN_BASED_CONDITIONAL', 'UNIDENTIFIED']),
    counterfactualNetProfit: IS,
    samplingRadiusUpper: D,
    assumptions: z.array(T).max(64),
    limitations: z.array(T).max(64),
    jointReconciliationRef: R.nullable(),
    independentCausalEvidenceRef: R.nullable(),
  })
  .strict();

const opportunitySchema = z
  .object({
    opportunityId: T.max(256),
    interventionId: T.max(256).nullable(),
    reportingEntityId: T.max(256),
    stage: z.enum([
      'PENDING',
      'HEADED_FOR_REALIZATION',
      'RECOGNIZED',
      'INDEPENDENTLY_ATTRIBUTABLE',
    ]),
    expectedNetProfitAfterCosts: IS,
    knownCosts: IS,
    dependencyIds: z.array(T.max(256)).max(64),
    serviceFloorPreserved: z.boolean(),
    recognizabilityBasis: T,
    unknowns: z.array(T).max(64),
    estimateRef: R.optional(),
  })
  .strict();

const restatementNoticeSchema = z
  .object({
    noticeId: T.max(256),
    kind: z.enum(['RESTATEMENT', 'RECLASSIFICATION', 'LATE_COST', 'INVALIDATION']),
    affectedInterventionIds: z.array(T.max(256)).max(256),
    affectedLineIds: z.array(T.max(256)).max(256),
    effectiveAt: DT,
    recordedAt: DT,
    reason: T,
    sourceRef: R,
    resolvedByReconciliationRef: R.nullable(),
  })
  .strict();

const resolutionSchema = z
  .object({
    ref: R,
    status: z.enum(['RESOLVED_AUTHENTICATED', 'UNVERIFIED', 'UNAVAILABLE']),
    tenantId: z.string().uuid(),
    knowledgeAt: DT,
    protectedReceiptRef: R.nullable(),
    signatureVerified: z.boolean(),
    independent: z.boolean(),
    sourceOrigin: z
      .enum(['FIELD', 'GENERATED_CHALLENGE', 'RETROSPECTIVE', 'MODELED', 'UNKNOWN'])
      .optional(),
    protectionDomain: z
      .enum(['REVIEWED_PROTECTED_DOMAIN', 'DISPOSABLE_TEST_AUTHORITY'])
      .optional(),
  })
  .strict();

const priceValidationSchema = z.object({
  interventionId: T.max(256), validatedAt: DT, contractRef: R, fulfillmentRef: R, invoiceRef: R, reviewerRef: R,
}).strict();
const priceCloseSchema = z.object({ financeSignoffRef: R, comparisonRef: R.nullable() }).strict();
export const parsePriceLeakageValidation = (v: unknown): PriceLeakageValidation =>
  immutableEconomic(priceValidationSchema.parse(v));
export const parsePriceLeakageClose = (v: unknown): PriceLeakageClose =>
  immutableEconomic(priceCloseSchema.parse(v));

const reconciliationRequestSchema = z
  .object({
    schema: z.literal('finnor.field-test-reconciliation-request.v1'),
    tenantId: z.string().uuid(),
    principalId: z.string().uuid(),
    mandate: z.unknown(),
    mandateRef: R,
    reconciledAt: DT,
    asOf: DT,
    elapsedMonths: z.number().int().min(0).max(12),
    intendedActions: z.array(intendedActionSchema).max(4096),
    interventionChanges: z.array(interventionChangeSchema).max(4096),
    authorizations: z.array(authorizationSchema).max(4096),
    executionOutcomes: z.array(executionOutcomeSchema).max(4096),
    accountingLines: z.array(accountingLineSchema).max(16384),
    counterfactuals: z.array(counterfactualSchema).max(4096),
    opportunities: z.array(opportunitySchema).max(4096),
    restatementNotices: z.array(restatementNoticeSchema).max(1024),
    evidence: z.array(resolutionSchema).max(65536),
    jointReconciliationRef: R.nullable(),
    priorReconciliationRef: R.nullable(),
    allIncrementalCostsBookedOnce: z.boolean(),
    priceLeakage: z.object({
      validations: z.array(priceValidationSchema).max(4096),
      close: priceCloseSchema.nullable(),
      completeHistory: z.boolean(),
      observation: z.object({ registrationRef: R, untilExclusiveAt: DT }).strict().optional(),
    }).strict().optional(),
  })
  .strict();

const sameRef = (a: EconomicRef, b: EconomicRef) =>
  a.owner === b.owner &&
  a.id === b.id &&
  a.version === b.version &&
  a.contentDigest === b.contentDigest;

function ensureUnique(values: string[], label: string) {
  if (new Set(values).size !== values.length) refuse(`DUPLICATE_${label}`);
}

export function parseFieldTestMandate(value: unknown): FieldTestMandate {
  const m = mandateSchema.parse(value) as FieldTestMandate;
  if (
    Q.dec(m.annualRevenueBaseline).cmp(ZERO) <= 0 ||
    Q.dec(m.targetAdditionalNetProfit).cmp(ZERO) <= 0
  ) {
    refuse('FIELD_TEST_BASELINE_OR_TARGET_INVALID');
  }
  if (
    Date.parse(m.periodEndAt) <= Date.parse(m.periodStartAt) ||
    Date.parse(m.registeredAt) >= Date.parse(m.periodEndAt)
  ) {
    refuse('FIELD_TEST_CALENDAR_INVALID');
  }
  if (
    !m.excludedGainCategories.includes('UNRELATED_ACQUISITION_GAIN') ||
    !m.excludedGainCategories.includes('MARKET_GAIN')
  ) {
    refuse('REQUIRED_EXCLUDED_GAIN_CATEGORIES_MISSING');
  }
  const pilot = m.priceLeakagePilot;
  if (pilot) {
    ensureUnique(pilot.eligibleLines.map((v) => v.interventionId), 'PRICE_CASE');
    ensureUnique(pilot.eligibleLines.map((v) => v.invoiceLineId), 'PRICE_INVOICE_LINE');
    ensureUnique(pilot.sourceIssuers.map((v) => v.owner), 'PRICE_SOURCE_OWNER');
    const arms = new Map<string, string>();
    if (Date.parse(m.registeredAt) >= Date.parse(m.periodStartAt) ||
        Date.parse(pilot.shadowUntil) < Date.parse(m.periodStartAt) ||
        Date.parse(pilot.shadowUntil) >= Date.parse(m.periodEndAt) ||
        m.counterfactualMethod === 'MATCHED_PAIR_CONTROL') refuse('PRICE_PILOT_PROTOCOL_INVALID');
    for (const line of pilot.eligibleLines) {
      if (Date.parse(line.deadline) <= Date.parse(pilot.shadowUntil) ||
          Date.parse(line.deadline) > Date.parse(m.periodEndAt) ||
          (arms.has(line.clusterId) && arms.get(line.clusterId) !== line.arm)) refuse('PRICE_PILOT_PROTOCOL_INVALID');
      if (line.supplierCredit && (m.currency !== 'USD' ||
          line.supplierCredit.servicePeriodStart >= line.supplierCredit.servicePeriodEndExclusive ||
          !pilot.sourceIssuers.some((issuer) => issuer.owner === 'FINANCIAL_SOURCE') ||
          pilot.ledgerDestinationRef.owner !== 'FINANCIAL_SOURCE')) refuse('SUPPLIER_FINANCE_ENROLMENT_INVALID');
      arms.set(line.clusterId, line.arm);
    }
    if (m.counterfactualMethod === 'DESIGN_BASED_CLUSTER_CONTROL' &&
        new Set(arms.values()).size !== 2) refuse('PRICE_CLUSTER_CONTROL_MISSING');
  }
  return immutableEconomic(m);
}

export const parseFieldTestIntendedAction = (v: unknown): FieldTestIntendedAction =>
  immutableEconomic(intendedActionSchema.parse(v) as FieldTestIntendedAction);

export const parseFieldTestInterventionChange = (v: unknown): FieldTestInterventionChange =>
  immutableEconomic(interventionChangeSchema.parse(v) as FieldTestInterventionChange);

export const parseFieldTestAuthorization = (v: unknown): FieldTestAuthorization =>
  immutableEconomic(authorizationSchema.parse(v) as FieldTestAuthorization);

export const parseFieldTestExecutionOutcome = (v: unknown): FieldTestExecutionOutcome =>
  immutableEconomic(executionOutcomeSchema.parse(v) as FieldTestExecutionOutcome);

export const parseFieldTestAccountingLine = (v: unknown): FieldTestAccountingLine =>
  immutableEconomic(accountingLineSchema.parse(v) as FieldTestAccountingLine);

export const parseFieldTestCounterfactualEstimate = (v: unknown): FieldTestCounterfactualEstimate =>
  immutableEconomic(counterfactualSchema.parse(v) as FieldTestCounterfactualEstimate);

export const parseFieldTestOpportunityItem = (v: unknown): FieldTestOpportunityItem =>
  immutableEconomic(opportunitySchema.parse(v) as FieldTestOpportunityItem);

export const parseFieldTestRestatementNotice = (v: unknown): FieldTestRestatementNotice =>
  immutableEconomic(restatementNoticeSchema.parse(v) as FieldTestRestatementNotice);

export function parseFieldTestReconciliationInput(value: unknown): FieldTestReconciliationInput {
  const r = reconciliationRequestSchema.parse(value);
  const mandate = parseFieldTestMandate(r.mandate);
  const enrolled = new Set(mandate.priceLeakagePilot?.eligibleLines.filter((v) => v.supplierCredit).map((v) => v.interventionId));
  if (r.intendedActions.some((v) => v.expectedBaselineNetProfit === null &&
      (!enrolled.has(v.interventionId) || mandate.counterfactualMethod !== 'OBSERVATIONAL_UNIDENTIFIED')))
    refuse('FIELD_TEST_BASELINE_REQUIRED');
  if (r.accountingLines.some((v) => v.priceLeakageBasis?.supplierCredit &&
      (!v.interventionId || !enrolled.has(v.interventionId)))) refuse('SUPPLIER_FINANCE_ENROLMENT_REQUIRED');
  return immutableEconomic({ ...r, mandate } as FieldTestReconciliationInput);
}

function isProtectedCommitment(
  ref: EconomicRef,
  evidence: readonly EconomicEvidenceResolution[],
  tenantId: string,
  reconciledAt: string,
): boolean {
  return evidence.some(
    (v) =>
      sameRef(v.ref, ref) &&
      v.tenantId === tenantId &&
      v.status === 'RESOLVED_AUTHENTICATED' &&
      v.signatureVerified &&
      v.protectedReceiptRef !== null &&
      v.protectionDomain === 'REVIEWED_PROTECTED_DOMAIN' &&
      Date.parse(v.knowledgeAt) <= Date.parse(reconciledAt),
  );
}

function isIndependentFieldEvidence(
  ref: EconomicRef,
  evidence: readonly EconomicEvidenceResolution[],
  tenantId: string,
  reconciledAt: string,
): boolean {
  return evidence.some(
    (v) =>
      sameRef(v.ref, ref) &&
      v.tenantId === tenantId &&
      v.status === 'RESOLVED_AUTHENTICATED' &&
      v.signatureVerified &&
      v.protectedReceiptRef !== null &&
      v.independent &&
      v.sourceOrigin === 'FIELD' &&
      v.protectionDomain === 'REVIEWED_PROTECTED_DOMAIN' &&
      Date.parse(v.knowledgeAt) <= Date.parse(reconciledAt),
  );
}

// Replacing an amount is a linear revision of the same economic object.
// A different currency or reporting entity may itself be the error being
// corrected. A different object or intervention must keep its own history.
// Walk from the leaves, iteratively, so even a maximum-length chain fits.
export function fieldCorrectionProblem(lines: readonly FieldTestAccountingLine[], asOfMs: number) {
  const byId = new Map(lines.map(line => [line.lineId, line]));
  if (byId.size !== lines.length) return 'DUPLICATE_ACCOUNTING_LINE';
  const replaced = new Set<string>();
  for (const line of lines) {
    const parent = line.supersedesLineId;
    if (parent === null || Date.parse(line.accrualAt) > asOfMs) continue;
    if (!byId.has(parent)) return 'SUPERSEDED_LINE_NOT_FOUND';
    if (replaced.has(parent)) return 'CONFLICTING_LINE_CORRECTIONS';
    replaced.add(parent);
  }
  let visited = 0;
  for (const head of lines) {
    if (replaced.has(head.lineId)) continue;
    let item = head;
    visited++;
    while (item.supersedesLineId !== null && Date.parse(item.accrualAt) <= asOfMs) {
      const prior = byId.get(item.supersedesLineId)!;
      if (prior.canonicalObjectId !== item.canonicalObjectId || prior.interventionId !== item.interventionId ||
          Date.parse(prior.accrualAt) > asOfMs) return 'UNRELATED_LINE_CORRECTION';
      item = prior;
      visited++;
    }
  }
  return visited === lines.length ? null : 'CYCLIC_LINE_CORRECTION';
}

export function reconcileFieldTestAttribution(value: unknown,
  protectedSupplierLines?: ReadonlySet<string>): FieldTestReconciliationResult {
  const r = parseFieldTestReconciliationInput(value);
  const m = r.mandate;
  const reasons: string[] = [];

  ensureUnique(r.intendedActions.map((a) => a.interventionId), 'INTENDED_ACTION');
  ensureUnique(r.interventionChanges.map((c) => c.interventionId), 'INTERVENTION_CHANGE');
  ensureUnique(r.authorizations.map((a) => a.interventionId), 'AUTHORIZATION');
  ensureUnique(r.executionOutcomes.map((e) => e.interventionId), 'EXECUTION_OUTCOME');
  ensureUnique(r.accountingLines.map((l) => l.lineId), 'ACCOUNTING_LINE');
  ensureUnique(r.counterfactuals.map((c) => c.interventionId), 'COUNTERFACTUAL');
  ensureUnique(r.opportunities.map((o) => o.opportunityId), 'OPPORTUNITY');
  ensureUnique(r.restatementNotices.map((n) => n.noticeId), 'RESTATEMENT_NOTICE');

  const periodStartMs = Date.parse(m.periodStartAt);
  const periodEndMs = Date.parse(m.periodEndAt);
  const asOfMs = Date.parse(r.asOf);

  // Resolve superseded lines (for superseding lines accrued on or before `asOf`) before
  // reporting-boundary validation, so a correction line superseding a wrong-currency or
  // wrong-entity line unblocks reconciliation.
  const problem = fieldCorrectionProblem(r.accountingLines, asOfMs);
  if (problem) refuse(problem);
  const qualified = distinctDestinationOutcomes(r);
  const supersededLineIds = new Set<string>();
  for (const line of r.accountingLines) {
    if (line.supersedesLineId !== null && Date.parse(line.accrualAt) <= asOfMs) {
      supersededLineIds.add(line.supersedesLineId);
    }
  }

  const nonSupersededLines = r.accountingLines.filter((l) => !supersededLineIds.has(l.lineId));
  for (const line of nonSupersededLines) {
    if (
      line.reportingEntityId !== m.reportingEntityId ||
      line.currency !== m.currency ||
      Date.parse(line.accrualAt) < periodStartMs ||
      Date.parse(line.accrualAt) > periodEndMs
    ) {
      refuse('REPORTING_BOUNDARY_MISMATCH');
    }
  }

  // Only non-superseded accruals on or before `asOf` enter the historical reconciliation cut.
  const candidateLines = nonSupersededLines.filter((l) => Date.parse(l.accrualAt) <= asOfMs);
  const price = evaluatePriceLeakage(r, candidateLines, protectedSupplierLines);
  const activeLines = price?.recognizedLines ?? candidateLines;
  const claimedObjects = new Set<string>();

  for (const line of activeLines) {
    if (claimedObjects.has(line.canonicalObjectId)) {
      refuse('DUPLICATE_ECONOMIC_OBJECT_CLAIM');
    }
    claimedObjects.add(line.canonicalObjectId);

    if (line.recognitionClass === 'INCREMENTAL_COST') {
      if (!line.costCategory) refuse('COST_CATEGORY_REQUIRED');
      if (Q.dec(line.amount.lower).cmp(ZERO) < 0) refuse('NEGATIVE_COST_AMOUNT');
    }
    if (line.recognitionClass === 'REALIZED_RESTRUCTURING_COST') {
      if (Q.dec(line.amount.lower).cmp(ZERO) < 0) refuse('NEGATIVE_COST_AMOUNT');
    }
  }

  // Track excluded amounts and recognized totals.
  const excl = {
    unrelatedAcquisitions: zeroI(),
    marketGains: zeroI(),
    assetBasisAdjustments: zeroI(),
    unrealizedMarks: zeroI(),
    purchaseDiscounts: zeroI(),
    debtDraws: zeroI(),
    projectedMargins: zeroI(),
    internalTransfers: zeroI(),
  };

  const isExcludedClass = (c: FieldTestAccountingLine['recognitionClass']) =>
    c === 'UNRELATED_ACQUISITION_GAIN' ||
    c === 'MARKET_GAIN' ||
    c === 'ASSET_BASIS_ADJUSTMENT' ||
    c === 'UNREALIZED_MARK' ||
    c === 'PURCHASE_DISCOUNT' ||
    c === 'DEBT_DRAW' ||
    c === 'PROJECTED_MARGIN' ||
    c === 'INTERNAL_TRANSFER';

  const isCostClass = (c: FieldTestAccountingLine['recognitionClass']) =>
    c === 'INCREMENTAL_COST' || c === 'REALIZED_RESTRUCTURING_COST';

  function accumulateExcluded(target: typeof excl, line: FieldTestAccountingLine) {
    const amt = toI(line.amount);
    switch (line.recognitionClass) {
      case 'UNRELATED_ACQUISITION_GAIN':
        target.unrelatedAcquisitions = addI(target.unrelatedAcquisitions, amt);
        break;
      case 'MARKET_GAIN':
        target.marketGains = addI(target.marketGains, amt);
        break;
      case 'ASSET_BASIS_ADJUSTMENT':
        target.assetBasisAdjustments = addI(target.assetBasisAdjustments, amt);
        break;
      case 'UNREALIZED_MARK':
        target.unrealizedMarks = addI(target.unrealizedMarks, amt);
        break;
      case 'PURCHASE_DISCOUNT':
        target.purchaseDiscounts = addI(target.purchaseDiscounts, amt);
        break;
      case 'DEBT_DRAW':
        target.debtDraws = addI(target.debtDraws, amt);
        break;
      case 'PROJECTED_MARGIN':
        target.projectedMargins = addI(target.projectedMargins, amt);
        break;
      case 'INTERNAL_TRANSFER':
        target.internalTransfers = addI(target.internalTransfers, amt);
        break;
      default:
        break;
    }
  }

  let totalGrossBenefit = zeroI();
  let totalCosts = zeroI();

  for (const line of activeLines) {
    if (isExcludedClass(line.recognitionClass)) {
      accumulateExcluded(excl, line);
    } else if (isCostClass(line.recognitionClass)) {
      totalCosts = addI(totalCosts, toI(line.amount));
    } else {
      totalGrossBenefit = addI(totalGrossBenefit, toI(line.amount));
    }
  }

  const totalExcluded = [
    excl.unrelatedAcquisitions,
    excl.marketGains,
    excl.assetBasisAdjustments,
    excl.unrealizedMarks,
    excl.purchaseDiscounts,
    excl.debtDraws,
    excl.projectedMargins,
    excl.internalTransfers,
  ].reduce((a, b) => addI(a, b), zeroI());

  const excludedAmounts: FieldTestExcludedBreakdown = {
    total: fromI(totalExcluded),
    unrelatedAcquisitions: fromI(excl.unrelatedAcquisitions),
    marketGains: fromI(excl.marketGains),
    assetBasisAdjustments: fromI(excl.assetBasisAdjustments),
    unrealizedMarks: fromI(excl.unrealizedMarks),
    purchaseDiscounts: fromI(excl.purchaseDiscounts),
    debtDraws: fromI(excl.debtDraws),
    projectedMargins: fromI(excl.projectedMargins),
    internalTransfers: fromI(excl.internalTransfers),
  };

  const totalRecognizedNet = subI(totalGrossBenefit, totalCosts);

  // Detect overlapping exposure units across changed interventions.
  const unitUsage = new Map<string, string[]>();
  for (const chg of r.interventionChanges) {
    if (!chg.actionChanged) continue;
    for (const unit of chg.exposureUnitIds) {
      const list = unitUsage.get(unit) ?? [];
      list.push(chg.interventionId);
      unitUsage.set(unit, list);
    }
  }
  const overlappingExposureUnitIds = [...unitUsage.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([unit]) => unit)
    .sort();

  // This contract only carries a pointer to a joint analysis. It has no
  // allocation of the shared margin to verify. Even a genuine document
  // cannot make the sum of two individual estimates a joint estimate.
  const unresolvedOverlap = overlappingExposureUnitIds.length > 0;
  const shared = new Set(overlappingExposureUnitIds.flatMap(unit => unitUsage.get(unit)!));
  if (unresolvedOverlap) {
    reasons.push('OVERLAPPING_INTERVENTION_EXPOSURE_REQUIRES_JOINT_RECONCILIATION');
  }

  // Evaluate each registered intervention (preserving every single one in the cohort).
  const cohortCounts = {
    totalRegistered: r.intendedActions.length,
    changedActions: 0,
    adoptedOriginalPlan: 0,
    verifiedExecuted: 0,
    httpOrRecommendationOnly: 0,
    failed: 0,
    nonadopted: 0,
    overridden: 0,
    reversed: 0,
    negativeOutcomeCount: 0,
  };

  let aggregateAttributable: I | null = zeroI();
  let aggregateCausalIdentified =
    r.intendedActions.length > 0 &&
    m.counterfactualMethod !== 'OBSERVATIONAL_UNIDENTIFIED' &&
    !unresolvedOverlap;

  const audits: FieldTestInterventionAudit[] = [];

  for (const intended of r.intendedActions) {
    if (intended.reportingEntityId !== m.reportingEntityId) {
      refuse('REPORTING_BOUNDARY_MISMATCH');
    }
    const chg = r.interventionChanges.find((c) => c.interventionId === intended.interventionId);
    const auth = r.authorizations.find((a) => a.interventionId === intended.interventionId);
    const exec = r.executionOutcomes.find((e) => e.interventionId === intended.interventionId);
    const cf = r.counterfactuals.find((c) => c.interventionId === intended.interventionId);
    const lines = activeLines.filter((l) => l.interventionId === intended.interventionId);

    const itemReasons: string[] = [];
    const intendedBeforeChange =
      !!chg && Date.parse(intended.registeredAt) < Date.parse(chg.changedAt);
    if (!intendedBeforeChange) {
      itemReasons.push('INTENDED_ACTION_NOT_REGISTERED_BEFORE_INTERVENTION');
    }

    const actionChanged =
      !!chg && chg.actionChanged && chg.changedActionDigest !== intended.intendedActionDigest;
    if (actionChanged) {
      cohortCounts.changedActions++;
    } else {
      cohortCounts.adoptedOriginalPlan++;
      itemReasons.push('NO_ACTION_CHANGE_ADOPTED_ORIGINAL_PLAN');
    }

    const posting = price && lines.find((line) => line.priceLeakageBasis?.kind === 'POSTING');
    const actionAt = posting?.accrualAt ?? exec?.observedAt ?? chg?.changedAt ?? '';
    const authValid =
      !!chg &&
      !!auth &&
      auth.authorizedActionDigest === chg.changedActionDigest &&
      Date.parse(chg.changedAt) <= Date.parse(actionAt) &&
      Date.parse(auth.authorizedAt) <= Date.parse(actionAt) &&
      Date.parse(auth.validUntil) >= Date.parse(actionAt) &&
      (auth.revokedAt === null || Date.parse(auth.revokedAt) > Date.parse(actionAt));
    if (!authValid) {
      itemReasons.push('AUTHORIZATION_MISSING_MISMATCHED_EXPIRED_OR_REVOKED');
    }

    const execStatus = exec?.status ?? 'MISSING';
    const execVerified =
      (exec?.status === 'VERIFIED_READBACK' || (!!posting && exec?.status === 'REVERSED')) &&
      qualified.has(exec.interventionId) &&
      Date.parse(exec.observedAt) >= periodStartMs && (price !== null || Date.parse(exec.observedAt) <= asOfMs);

    if (execVerified) cohortCounts.verifiedExecuted++;
    if (execStatus === 'HTTP_ACCEPTED_ONLY' || execStatus === 'RECOMMENDATION_ONLY') {
      cohortCounts.httpOrRecommendationOnly++;
      itemReasons.push('EXECUTION_NOT_INDEPENDENTLY_VERIFIED');
    }
    if (execStatus === 'FAILED') cohortCounts.failed++;
    if (execStatus === 'NONADOPTED') cohortCounts.nonadopted++;
    if (execStatus === 'OVERRIDDEN') cohortCounts.overridden++;
    if (execStatus === 'REVERSED') cohortCounts.reversed++;

    let gross = zeroI();
    let costs = zeroI();
    let excluded = zeroI();
    for (const l of lines) {
      if (isExcludedClass(l.recognitionClass)) {
        excluded = addI(excluded, toI(l.amount));
      } else if (isCostClass(l.recognitionClass)) {
        costs = addI(costs, toI(l.amount));
      } else {
        gross = addI(gross, toI(l.amount));
      }
    }
    const netRecognized = subI(gross, costs);
    if (netRecognized.l.cmp(ZERO) < 0) {
      cohortCounts.negativeOutcomeCount++;
    }

    let attributable: I | null = null;
    let itemCausal: 'DESIGN_BASED_CONDITIONAL' | 'UNIDENTIFIED' = 'UNIDENTIFIED';

    if (!actionChanged) {
      attributable = subI(zeroI(), costs);
      itemCausal = 'DESIGN_BASED_CONDITIONAL';
    } else if (!intendedBeforeChange) {
      // Post-hoc registration invalidates causal attribution.
      attributable = null;
      itemCausal = 'UNIDENTIFIED';
      aggregateCausalIdentified = false;
    } else if (!authValid || !execVerified) {
      // Unverified / HTTP-only / failed / overridden / nonadopted:
      // Never credit positive benefit; preserve full downside of realized losses and all incurred costs (<= 0).
      const negCosts = subI(zeroI(), costs);
      const negativeOrZero: I = {
        l: minQ(netRecognized.l, negCosts.l),
        u: minQ(ZERO, minQ(netRecognized.u, negCosts.u)),
      };
      attributable = negativeOrZero;
      itemCausal = 'DESIGN_BASED_CONDITIONAL';
    } else if (
      !cf ||
      cf.identification !== 'DESIGN_BASED_CONDITIONAL' ||
      m.counterfactualMethod === 'OBSERVATIONAL_UNIDENTIFIED'
    ) {
      itemReasons.push('COUNTERFACTUAL_UNIDENTIFIED');
      attributable = null;
      itemCausal = 'UNIDENTIFIED';
      aggregateCausalIdentified = false;
    } else {
      const radius = Q.dec(cf.samplingRadiusUpper);
      if (radius.cmp(ZERO) < 0) refuse('NEGATIVE_SAMPLING_RADIUS');
      const diff = subI(netRecognized, toI(cf.counterfactualNetProfit));
      attributable = { l: diff.l.sub(radius), u: diff.u.add(radius) };
      itemCausal = 'DESIGN_BASED_CONDITIONAL';
    }

    // Independent readback may lag performance. A benefit already earned
    // before the policy changed or before authorization cannot come from it.
    // Keep all accruals in the books, including earlier implementation costs.
    if (actionChanged && auth && chg && lines.some(line =>
        !isExcludedClass(line.recognitionClass) && !isCostClass(line.recognitionClass) &&
        Q.dec(line.amount.upper).cmp(ZERO) > 0 &&
        Date.parse(line.accrualAt) < Math.max(Date.parse(auth.authorizedAt), Date.parse(chg.changedAt)))) {
      itemReasons.push('BENEFIT_PRECEDES_AUTHORIZED_CHANGE');
      attributable = null;
      itemCausal = 'UNIDENTIFIED';
      aggregateCausalIdentified = false;
    }
    if (shared.has(intended.interventionId)) {
      itemReasons.push('OVERLAPPING_INTERVENTION_EXPOSURE_REQUIRES_JOINT_RECONCILIATION');
      attributable = null;
      itemCausal = 'UNIDENTIFIED';
    }
    if (attributable === null || unresolvedOverlap) {
      aggregateAttributable = null;
    } else if (aggregateAttributable !== null) {
      aggregateAttributable = addI(aggregateAttributable, attributable);
    }

    audits.push({
      interventionId: intended.interventionId,
      unitId: intended.unitId,
      intendedActionSummary: intended.intendedActionSummary,
      intendedActionRegisteredBeforeChange: intendedBeforeChange,
      actionChanged,
      changedActionSummary: chg?.changedActionSummary ?? null,
      authorizerId: auth?.authorizerId ?? null,
      authorizerRole: auth?.authorizerRole ?? null,
      authorizationValid: authValid,
      executionStatus: execStatus,
      executionVerified: execVerified,
      recognizedGrossBenefit: fromI(gross),
      incrementalCosts: fromI(costs),
      recognizedNetProfitAfterCosts: fromI(netRecognized),
      excludedTotal: fromI(excluded),
      attributableNetProfitAfterCosts: attributable ? fromI(attributable) : null,
      causalIdentification: itemCausal,
      preservedInCohort: true,
      reasons: [...new Set(itemReasons)],
    });
  }

  // Charge every cost exactly once. An unassigned expense or one whose
  // intervention never made the roster must not disappear between views.
  const enrolled = new Set(r.intendedActions.map(action => action.interventionId));
  const entityLevelCosts = activeLines
    .filter((l) => (l.interventionId === null || !enrolled.has(l.interventionId)) && isCostClass(l.recognitionClass))
    .reduce((a, l) => addI(a, toI(l.amount)), zeroI());
  if (aggregateAttributable !== null && (entityLevelCosts.l.cmp(ZERO) > 0 || entityLevelCosts.u.cmp(ZERO) > 0)) {
    aggregateAttributable = subI(aggregateAttributable, entityLevelCosts);
  }

  const completeCosts = r.allIncrementalCostsBookedOnce && (price?.proof.financeRecognized ?? true);
  if (!completeCosts) {
    reasons.push('INCREMENTAL_COSTS_INCOMPLETE_OR_NOT_BOOKED_ONCE');
    aggregateAttributable = null;
    aggregateCausalIdentified = false;
  }

  const activeRestatementNoticeIds = r.restatementNotices
    .filter((n) => n.resolvedByReconciliationRef === null)
    .map((n) => n.noticeId);
  const claimCurrent = activeRestatementNoticeIds.length === 0;
  if (!claimCurrent) {
    reasons.push('UNRESOLVED_POST_CLOSE_RESTATEMENT_OR_LATE_COST');
  }
  if (!claimCurrent || (price && !price.causalEligible)) {
    aggregateAttributable = null;
    aggregateCausalIdentified = false;
    for (const audit of audits) {
      audit.attributableNetProfitAfterCosts = null;
      audit.causalIdentification = 'UNIDENTIFIED';
    }
  }

  // Five §19 predicates
  const verifiedChangedInterventions = audits.filter(
    (a) => a.intendedActionRegisteredBeforeChange && a.actionChanged && a.authorizationValid && a.executionVerified,
  );
  const predicates = {
    eligibleOptionChanged:
      audits.some((a) => a.intendedActionRegisteredBeforeChange && a.actionChanged),
    changedOptionExecuted: verifiedChangedInterventions.length > 0,
    effectReachedReportingPeriodAndEntity:
      completeCosts && activeLines.some((l) => !isExcludedClass(l.recognitionClass)),
    observedIncrementDependsOnPolicy:
      aggregateCausalIdentified && aggregateAttributable !== null,
    claimRemainsCurrent: claimCurrent,
  };

  // Check protected S7 mandate commitment + independent FIELD evidence across all external refs.
  const requiredFieldRefs: EconomicRef[] = [
    m.reportingEntityRef,
    m.rightsGrantRef,
    m.comparatorProtocolRef,
    m.eligiblePopulationRef,
    m.independentFinanceReviewerRef,
    m.independentCausalReviewerRef,
    ...r.intendedActions.flatMap((a) => [a.incumbentPolicyRef, a.comparatorRuleRef, a.witnessedByRef]),
    ...r.interventionChanges.map((c) => c.actionBoundsRef),
    ...r.authorizations.flatMap((a) => [a.authorityScopeRef, a.signedAuthorizationRef]),
    ...r.executionOutcomes.flatMap((e) => [
      ...(e.providerReadbackRef ? [e.providerReadbackRef] : []),
      ...(e.manualAttestationRef ? [e.manualAttestationRef] : []),
    ]),
    ...activeLines
      .filter((l) => !isExcludedClass(l.recognitionClass))
      .flatMap((l) => [l.sourceRef, ...(l.controllerSignoffRef ? [l.controllerSignoffRef] : [])]),
    ...r.counterfactuals.flatMap((c) =>
      c.independentCausalEvidenceRef ? [c.independentCausalEvidenceRef] : [],
    ),
    ...(r.jointReconciliationRef ? [r.jointReconciliationRef] : []),
    ...(r.priceLeakage?.close ? [
      r.priceLeakage.close.financeSignoffRef,
      ...(r.priceLeakage.close.comparisonRef ? [r.priceLeakage.close.comparisonRef] : []),
    ] : []),
  ];

  const mandateProtected = isProtectedCommitment(
    r.mandateRef,
    r.evidence,
    r.tenantId,
    r.reconciledAt,
  );
  const independentFieldEvidenceEstablished =
    mandateProtected &&
    requiredFieldRefs.length > 0 &&
    verifiedChangedInterventions.length > 0 &&
    requiredFieldRefs.every((ref) =>
      isIndependentFieldEvidence(ref, r.evidence, r.tenantId, r.reconciledAt),
    );

  const targetQ = Q.dec(m.targetAdditionalNetProfit);
  const targetMetAtLowerBound =
    aggregateAttributable !== null && aggregateAttributable.l.cmp(targetQ) >= 0;

  const blockingReasons: string[] = [];
  if (price) blockingReasons.push(...price.proof.reasons);
  if (!predicates.eligibleOptionChanged) blockingReasons.push('NO_ELIGIBLE_OPTION_CHANGED_BEFORE_INTERVENTION');
  if (!predicates.changedOptionExecuted) blockingReasons.push('NO_VERIFIED_EXECUTED_INTERVENTION');
  if (!predicates.effectReachedReportingPeriodAndEntity) blockingReasons.push('REALIZED_ACCOUNTING_OR_COSTS_INCOMPLETE');
  if (!predicates.observedIncrementDependsOnPolicy) blockingReasons.push('CAUSAL_ATTRIBUTION_UNIDENTIFIED');
  if (!predicates.claimRemainsCurrent) blockingReasons.push('UNRESOLVED_RESTATEMENT_OR_RECLASSIFICATION');
  if (!independentFieldEvidenceEstablished) blockingReasons.push('INDEPENDENT_FIELD_EVIDENCE_NOT_ESTABLISHED');
  if (!targetMetAtLowerBound) blockingReasons.push(m.currency === 'USD' && targetQ.cmp(Q.dec('200000000')) === 0
    ? 'ATTRIBUTABLE_LOWER_BOUND_BELOW_200M_TARGET' : 'ATTRIBUTABLE_LOWER_BOUND_BELOW_REGISTERED_TARGET');

  const fieldGateStatus = blockingReasons.length === 0 ? 'CLOSED' : 'OPEN';

  // Programme Opportunity & Delivery Ledger
  let oppPending = zeroI();
  let oppHeaded = zeroI();
  for (const opp of price?.signedOpportunities ?? r.opportunities) {
    if (opp.reportingEntityId !== m.reportingEntityId) {
      refuse('REPORTING_BOUNDARY_MISMATCH');
    }
    if (opp.stage === 'PENDING') {
      oppPending = addI(oppPending, toI(opp.expectedNetProfitAfterCosts));
    } else if (opp.stage === 'HEADED_FOR_REALIZATION') {
      oppHeaded = addI(oppHeaded, toI(opp.expectedNetProfitAfterCosts));
    }
  }

  const attrForGap = aggregateAttributable ?? zeroI();
  const remainingGap: I = {
    l: maxQ(ZERO, targetQ.sub(attrForGap.u)),
    u: maxQ(ZERO, targetQ.sub(attrForGap.l)),
  };
  const remainingMonths = Math.max(0, 12 - r.elapsedMonths);
  const requiredMonthlyPace =
    remainingMonths > 0
      ? fromI(divPosI(remainingGap, new Q(BigInt(remainingMonths))))
      : null;

  const body: Omit<FieldTestReconciliationResult, 'ref'> = {
    ...(price ? {priceLeakage: price.proof} : {}),
    schema: 'finnor.field-test-reconciliation.v1',
    version: 's7-field-test-net-profit-v1',
    semanticOwner: 'S7',
    tenantId: r.tenantId,
    principalId: r.principalId,
    mandateRef: r.mandateRef,
    reportingEntityId: m.reportingEntityId,
    currency: m.currency,
    reconciledAt: r.reconciledAt,
    asOf: r.asOf,
    priorReconciliationRef: r.priorReconciliationRef,
    programmeOpportunityLedger: {
      pending: fromI(oppPending),
      headedForRealization: fromI(oppHeaded),
      recognized: fromI(totalRecognizedNet),
      independentlyAttributable: fromI(attrForGap),
      targetAdditionalNetProfit: m.targetAdditionalNetProfit,
      remainingGapToTarget: fromI(remainingGap),
      elapsedMonths: r.elapsedMonths,
      remainingMonths,
      requiredMonthlyPaceForRemainingGap: requiredMonthlyPace,
      unsupportedHeadlineGap: remainingGap.u.cmp(ZERO) > 0,
    },
    fieldAttributionLedger: {
      cohortCounts,
      recognizedGrossBenefit: fromI(totalGrossBenefit),
      incrementalCosts: fromI(totalCosts),
      recognizedNetProfitAfterCosts: fromI(totalRecognizedNet),
      excludedAmounts,
      attributableNetProfitAfterCosts: aggregateAttributable ? fromI(aggregateAttributable) : null,
      causalIdentification: aggregateCausalIdentified ? 'DESIGN_BASED_CONDITIONAL' : 'UNIDENTIFIED',
      completeCosts,
      interventions: audits,
      overlappingExposureUnitIds,
      activeRestatementNoticeIds,
      claimCurrent,
    },
    predicates,
    fieldGate: {
      status: fieldGateStatus,
      independentFieldEvidenceEstablished,
      targetMetAtLowerBound,
      blockingReasons,
    },
    evidenceClass:
      fieldGateStatus === 'CLOSED'
        ? 'EMPIRICALLY_VERIFIED'
        : aggregateCausalIdentified
          ? 'PROBABILISTICALLY_SUPPORTED'
          : 'PARTIAL',
    reasons: [...new Set([...reasons, ...blockingReasons])],
    executionAuthorityGranted: false,
    capabilityAdmissionGranted: false,
    protectedReceipt: null,
  };

  const digest = economicHash(body);
  return immutableEconomic({
    ...body,
    ref: {
      owner: 'S7',
      id: 'field-test-reconciliation:' + digest,
      version: m.version,
      contentDigest: digest,
    },
  });
}
