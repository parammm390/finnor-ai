import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type {
  FieldTestAccountingLine,
  FieldTestOpportunityItem,
  FieldTestReconciliationInput,
  PriceLeakageProof,
  PriceLeakageValidation,
} from '../../shared-types/src/field-test-attribution';
import { economicHash } from './economic-attribution';

const dayMs = 86_400_000;
const time = Date.parse;
const key = (ref: EconomicRef) => economicHash(ref);
const index = <T extends {interventionId: string}>(entries: readonly T[]) =>
  new Map(entries.map((entry) => [entry.interventionId, entry]));

export function priceLeakageValidationClaim(input: Pick<FieldTestReconciliationInput, 'mandateRef'>, validation: PriceLeakageValidation) {
  const { reviewerRef: _, ...facts } = validation;
  return { schema: 'finnor.price-leakage-validation.v1', mandateRef: input.mandateRef, validation: facts };
}

export function priceLeakageFinanceClaim(input: Omit<FieldTestReconciliationInput, 'evidence'>) {
  const through = input.priceLeakage?.close?.observationThroughAt;
  return {
    schema: 'finnor.price-leakage-finance-close.v1',
    mandateRef: input.mandateRef,
    asOf: input.asOf,
    destinationRef: input.mandate.priceLeakagePilot?.ledgerDestinationRef,
    coverage: ['IMPLEMENTATION', 'LOST_BUSINESS', 'OPERATING_EFFORT', 'REVERSALS',
      ...(input.accountingLines.some(line => line.priceLeakageBasis?.kind === 'PROGRAMME_COST') ? ['PROGRAMME_COST'] : [])],
    ...(through ? { observationThroughAt: through } : {}),
    completeIncrementalCosts: input.allIncrementalCostsBookedOnce,
    observationDigest: economicHash({
      validations: input.priceLeakage?.validations ?? [],
      intendedActions: input.intendedActions,
      changes: input.interventionChanges,
      authorizations: input.authorizations,
      outcomes: input.executionOutcomes,
      accountingLines: input.accountingLines.map(({controllerSignoffRef: _, ...line}) => line),
      restatements: input.restatementNotices,
    }),
  };
}

export function priceLeakagePostingClaim(mandateRef: EconomicRef, line: FieldTestAccountingLine) {
  const {sourceRef: _, controllerSignoffRef: __, ...facts} = line;
  return {schema: 'finnor.price-leakage-ledger-line.v1', mandateRef, line: facts};
}

export function priceLeakageEstimateClaim(mandateRef: EconomicRef, opportunity: FieldTestOpportunityItem) {
  const {estimateRef: _, ...facts} = opportunity;
  return {schema: 'finnor.price-leakage-estimate.v1', mandateRef, opportunity: facts};
}

export function priceLeakageComparisonClaim(input: Omit<FieldTestReconciliationInput, 'evidence'>) {
  return {
    schema: 'finnor.price-leakage-comparison.v1',
    mandateRef: input.mandateRef,
    financeCloseRef: input.priceLeakage?.close?.financeSignoffRef,
    comparatorProtocolRef: input.mandate.comparatorProtocolRef,
    counterfactualsDigest: economicHash(input.counterfactuals),
    jointReconciliationRef: input.jointReconciliationRef,
  };
}

export function evaluatePriceLeakage(input: FieldTestReconciliationInput, candidateLines: FieldTestAccountingLine[]) {
  const pilot = input.mandate.priceLeakagePilot;
  if (!pilot) return null;
  const reasons = new Set<string>();
  const moneyReasons = new Set<string>();
  const evidence = new Map(input.evidence.map((e) => [key(e.ref), e]));
  const corroborated = (ref: EconomicRef | null | undefined, independent = false) => {
    const item = ref && evidence.get(key(ref));
    return !!item && item.tenantId === input.tenantId && item.status === 'RESOLVED_AUTHENTICATED'
      && item.signatureVerified && !!item.protectedReceiptRef
      && time(item.knowledgeAt) <= time(input.reconciledAt)
      && (!independent || (item.independent && item.sourceOrigin === 'FIELD'
        && item.protectionDomain === 'REVIEWED_PROTECTED_DOMAIN'));
  };
  const at = time(input.asOf);
  const shadow = time(pilot.shadowUntil);
  const cohort = index(pilot.eligibleLines);
  const controlUnits = new Set(pilot.eligibleLines.filter((line) => line.arm === 'CONTROL').map((line) => line.invoiceLineId));
  const validationList = input.priceLeakage?.validations ?? [];
  const validations = index(validationList);
  const intended = index(input.intendedActions);
  const changes = index(input.interventionChanges);
  const approvals = index(input.authorizations);
  const outcomes = index(input.executionOutcomes);
  const comparison = input.mandate.counterfactualMethod === 'DESIGN_BASED_CLUSTER_CONTROL'
    ? 'CLUSTER_CONTROL' : 'OBSERVATIONAL_ONLY';
  const close = input.priceLeakage?.close;
  const observationThroughAt = close?.observationThroughAt ? time(close.observationThroughAt) : at;
  const inScope = (id: string | null) => id === null || cohort.has(id);
  // A verified supplier credit is not a collected cash flow or recognized net income.
  // Keep this cohort out of the sales-invoice recognition policy until finance qualifies it.
  if (pilot.eligibleLines.some((line) => line.supplierCredit) ||
      candidateLines.some((line) => line.priceLeakageBasis?.supplierCredit)) {
    moneyReasons.add('SUPPLIER_CREDIT_FINANCE_RECOGNITION_NOT_QUALIFIED');
  }
  if (!input.priceLeakage?.completeHistory) moneyReasons.add('PRICE_HISTORY_INCOMPLETE');
  if (!input.allIncrementalCostsBookedOnce) moneyReasons.add('PRICE_INCREMENTAL_COSTS_NOT_CLOSED');
  if (!corroborated(close?.financeSignoffRef, true)) moneyReasons.add('PRICE_FINANCE_CLOSE_UNPROVEN');
  if (close?.observationThroughAt) {
    const finance = evidence.get(key(close.financeSignoffRef));
    if (observationThroughAt < at || !finance || observationThroughAt > time(finance.knowledgeAt))
      moneyReasons.add('PRICE_REVERSAL_OBSERVATION_CUT_UNPROVEN');
  }
  if (validations.size !== validationList.length ||
      [validationList, input.intendedActions, input.interventionChanges, input.authorizations,
        input.executionOutcomes, input.counterfactuals, candidateLines, input.opportunities]
        .some((entries) => entries.some((entry) => !inScope(entry.interventionId)))) {
    moneyReasons.add('PRICE_COHORT_MEMBERSHIP_CONFLICT');
  }
  if (comparison === 'OBSERVATIONAL_ONLY' || !corroborated(close?.comparisonRef, true) ||
      !corroborated(input.mandate.comparatorProtocolRef, true) || !corroborated(input.mandateRef)) {
    reasons.add('PRICE_CAUSAL_COMPARISON_UNPROVEN');
  }

  const postings = new Map<string, FieldTestAccountingLine>();
  const reversed = new Set<string>();
  const objects = new Set<string>();
  const linesById = new Map(candidateLines.map((line) => [line.lineId, line]));
  for (const line of candidateLines) {
    const basis = line.priceLeakageBasis;
    if (!basis || !corroborated(line.sourceRef) || !close ||
        key(basis.destinationRef) !== key(pilot.ledgerDestinationRef) ||
        time(line.periodCloseAt) > at || time(line.periodCloseAt) < time(line.accrualAt)) {
      moneyReasons.add('PRICE_LEDGER_OR_FINANCE_BASIS_UNPROVEN');
      continue;
    }
    if (objects.has(line.canonicalObjectId)) moneyReasons.add('PRICE_DUPLICATE_POSTING');
    objects.add(line.canonicalObjectId);
    if (basis.kind === 'POSTING') {
      const id = line.interventionId;
      if (!id || cohort.get(id)?.arm !== 'FINNOR' || postings.has(id) || basis.reversesLineId !== null ||
          line.recognitionClass !== (id && cohort.get(id)?.supplierCredit && basis.supplierCredit
            ? 'REALIZED_EXPENSE_REDUCTION' : 'REALIZED_OPERATING_REVENUE') || line.costCategory !== null ||
          Number(line.amount.lower) < 0) moneyReasons.add('PRICE_DUPLICATE_OR_INVALID_POSTING');
      if (id) postings.set(id, line);
    } else if (basis.kind === 'REVERSAL') {
      const original = basis.reversesLineId && linesById.get(basis.reversesLineId);
      if (!original || original.priceLeakageBasis?.kind !== 'POSTING' ||
          original.interventionId !== line.interventionId || time(line.accrualAt) < time(original.accrualAt) ||
          line.recognitionClass !== original.recognitionClass || line.costCategory !== null ||
          Number(line.amount.upper) > 0) moneyReasons.add('PRICE_REVERSAL_NOT_LINKED_TO_POSTING');
      else if (line.interventionId) reversed.add(line.interventionId);
    } else {
      const categoryMatches = basis.kind === 'PROGRAMME_COST' ? line.costCategory !== null :
        line.costCategory === { IMPLEMENTATION: 'INTEGRATION', LOST_BUSINESS: 'INTERVENTION', OPERATING_EFFORT: 'HUMAN' }[basis.kind];
      if (basis.reversesLineId !== null || line.recognitionClass !== 'INCREMENTAL_COST' ||
          !categoryMatches || Number(line.amount.lower) < 0) moneyReasons.add('PRICE_COST_CLASSIFICATION_MISMATCH');
    }
  }

  let completeEligibleCohort = !!input.priceLeakage?.completeHistory;
  const cases: PriceLeakageProof['cases'] = [];
  for (const enrolled of pilot.eligibleLines) {
    const {interventionId: id, arm} = enrolled;
    const entry = intended.get(id);
    const validation = validations.get(id);
    const change = changes.get(id);
    const approval = approvals.get(id);
    const candidateOutcome = outcomes.get(id);
    const outcome = candidateOutcome && time(candidateOutcome.observedAt) <= at ? candidateOutcome : undefined;
    const posting = postings.get(id);
    const caseReasons = new Set<string>();
    const decisionAt = change ? time(change.changedAt) : Infinity;
    const isEnrolled = entry?.unitId === enrolled.invoiceLineId &&
      time(entry.registeredAt) <= time(input.mandate.periodStartAt);
    if (!isEnrolled || !outcome) {
      completeEligibleCohort = false;
      caseReasons.add('PRICE_CASE_OBSERVATION_MISSING');
    }
    const refs = validation && [validation.contractRef, validation.fulfillmentRef, validation.invoiceRef];
    const validated = !!validation && !!refs?.every((ref) => corroborated(ref)) &&
      corroborated(validation.reviewerRef, true) && time(validation.validatedAt) < decisionAt &&
      time(validation.validatedAt) <= at;
    const changed = !!change && !!entry && change.actionChanged && change.changedActionDigest !== entry.intendedActionDigest;
    if (changed && (arm === 'CONTROL' || change!.exposureUnitIds.some((unit) => controlUnits.has(unit)))) {
      caseReasons.add('PRICE_CONTROL_CONTAMINATION');
      reasons.add('PRICE_CONTROL_CONTAMINATION');
    }
    if ((changed && decisionAt < shadow) || (approval && time(approval.authorizedAt) < shadow)) {
      caseReasons.add('PRICE_CHANGE_DURING_SHADOW');
      reasons.add('PRICE_CHANGE_DURING_SHADOW');
    }
    if (at > time(enrolled.deadline) && (!outcome || time(outcome.observedAt) > time(enrolled.deadline) ||
        (posting && time(posting.accrualAt) > time(enrolled.deadline)))) caseReasons.add('PRICE_CASE_LATE');
    if ((outcome?.status === 'REVERSED') !== reversed.has(id)) {
      caseReasons.add('PRICE_REVERSAL_NOT_RECONCILED');
      moneyReasons.add('PRICE_REVERSAL_NOT_RECONCILED');
    }
    if (posting) {
      const observedAt = outcome ? time(outcome.observedAt) : Infinity;
      if (!isEnrolled || !changed || !validated || !approval || !outcome ||
          !['VERIFIED_READBACK', 'REVERSED'].includes(outcome.status) ||
          outcome.providerKey !== (enrolled.supplierCredit && posting.priceLeakageBasis?.supplierCredit
            ? posting.priceLeakageBasis.supplierCredit.effectId : posting.canonicalObjectId) ||
          !corroborated(outcome.providerReadbackRef) || !corroborated(approval.signedAuthorizationRef) ||
          approval.authorizedActionDigest !== change!.changedActionDigest ||
          time(approval.authorizedAt) < decisionAt || time(approval.authorizedAt) > time(posting.accrualAt) ||
          time(approval.validUntil) < time(posting.accrualAt) ||
          (approval.revokedAt !== null && time(approval.revokedAt) <= time(posting.accrualAt)) ||
          time(posting.accrualAt) > observedAt || observedAt > at || decisionAt < shadow) {
        caseReasons.add('PRICE_POSTING_CHAIN_UNPROVEN');
        moneyReasons.add('PRICE_POSTING_CHAIN_UNPROVEN');
      }
      if (observationThroughAt < time(posting.accrualAt) + pilot.reversalWindowDays * dayMs) {
        caseReasons.add('PRICE_REVERSAL_WINDOW_OPEN');
        reasons.add('PRICE_REVERSAL_WINDOW_OPEN');
      }
    } else if (arm === 'FINNOR' && outcome?.status === 'VERIFIED_READBACK') {
      caseReasons.add('PRICE_POSTING_MISSING');
      reasons.add('PRICE_POSTING_MISSING');
    }
    if (outcome?.status === 'REFUSED' && !outcome.overrideOrFailureNote) {
      caseReasons.add('PRICE_REFUSAL_REASON_MISSING');
      reasons.add('PRICE_REFUSAL_REASON_MISSING');
    }
    const status = reversed.has(id) || outcome?.status === 'REVERSED' ? 'REVERSED'
      : outcome?.status === 'REFUSED' || (arm === 'FINNOR' && outcome?.status === 'NONADOPTED') ? 'REFUSED'
      : outcome?.status === 'FAILED' || outcome?.status === 'OVERRIDDEN' ? 'FAILED'
      : arm === 'CONTROL' && !changed && isEnrolled && outcome?.status === 'NONADOPTED' ? 'CONTROL'
      : 'OPEN';
    cases.push({ interventionId: id, arm, status, reasons: [...caseReasons] });
  }

  if (!completeEligibleCohort) reasons.add('PRICE_ELIGIBLE_COHORT_INCOMPLETE');
  const financeRecognized = moneyReasons.size === 0;
  for (const item of cases) {
    if (item.status === 'OPEN' && !item.reasons.includes('PRICE_CASE_OBSERVATION_MISSING')) {
      if (financeRecognized && postings.has(item.interventionId)) item.status = 'RECOGNIZED';
      else if (!postings.has(item.interventionId)) reasons.add('PRICE_CASES_OPEN');
    }
  }
  for (const reason of moneyReasons) reasons.add(reason);
  const signedOpportunities = input.opportunities.filter((item) => inScope(item.interventionId) && corroborated(item.estimateRef));
  return {
    proof: { cases, financeRecognized, completeEligibleCohort, comparison, reasons: [...reasons] } satisfies PriceLeakageProof,
    recognizedLines: financeRecognized ? candidateLines : [],
    signedOpportunities,
    causalEligible: reasons.size === 0,
  };
}
