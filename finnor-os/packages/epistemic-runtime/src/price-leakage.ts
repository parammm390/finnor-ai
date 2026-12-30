import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type {
  FieldTestAccountingLine,
  FieldTestOpportunityItem,
  FieldTestReconciliationInput,
  PriceLeakageProof,
  PriceLeakagePilot,
  PriceLeakageValidation,
} from '../../shared-types/src/field-test-attribution';
import { economicHash, sumEconomicIntervals } from './economic-attribution';

export type { FieldTestReconciliationInput } from '../../shared-types/src/field-test-attribution';

// Pre-intervention screen only. This cannot add a cohort member, post a line,
// or substitute a hypothetical recovery for evaluatePriceLeakage's close.
export function priceLeakagePotential(
  line: Pick<PriceLeakagePilot['eligibleLines'][number], 'invoiceLineId' | 'arm'>,
  facts: {
    invoiceLineId: string; signed: boolean; superseded: boolean; concessionsComplete: boolean;
    unitPriceMinor: string; eligibleUnits: string; fulfilled: string; invoicedMinor: string;
    concessionsMinor: string; returnsMinor: string; lossesMinor: string; addedCostMinor: string;
  },
) {
  if (line.invoiceLineId !== facts.invoiceLineId || !facts.concessionsComplete) return null;
  if (line.arm !== 'FINNOR' || !facts.signed || facts.superseded || facts.fulfilled !== facts.eligibleUnits)
    return { reason: 'control-or-ineligible-fulfillment', valueMinor: null };
  const value = BigInt(facts.unitPriceMinor) * BigInt(facts.fulfilled) - BigInt(facts.invoicedMinor)
    - BigInt(facts.concessionsMinor) - BigInt(facts.returnsMinor) - BigInt(facts.lossesMinor) - BigInt(facts.addedCostMinor);
  return { reason: value > 0n ? 'unexplained-net-shortfall' : 'no-net-shortfall', valueMinor: String(value) };
}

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
  return {
    schema: 'finnor.price-leakage-finance-close.v1',
    mandateRef: input.mandateRef,
    asOf: input.asOf,
    destinationRef: input.mandate.priceLeakagePilot?.ledgerDestinationRef,
    coverage: ['IMPLEMENTATION', 'LOST_BUSINESS', 'OPERATING_EFFORT', 'REVERSALS'],
    completeIncrementalCosts: input.allIncrementalCostsBookedOnce,
    ...(input.priceLeakage?.observation ? { observation: input.priceLeakage.observation } : {}),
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
    ...(input.priceLeakage?.observation ? { observation: input.priceLeakage.observation } : {}),
  };
}

// Only a distinct readback can prove an entire effect. A terminal label
// cannot erase a partial ratio, even with a matching financial posting.
export function distinctDestinationOutcomes(r: FieldTestReconciliationInput) {
  // There is no eligible receipt without an observed outcome. An incomplete
  // source ledger also prevents ruling out reuse of a posting as a receipt.
  if (!r.executionOutcomes.length || !Array.isArray(r.accountingLines)) return new Set<string>();
  const m = r.mandate, pilot = m.priceLeakagePilot, close = r.priceLeakage?.close;
  // Evidence of the plan, a signed grant or a journal posting cannot
  // double as destination performance. Count both sides of any collision.
  const identity = (ref: EconomicRef) => JSON.stringify([ref.owner, ref.id]);
  const occupied = new Set([
    m.comparatorProtocolRef, m.independentCausalReviewerRef, m.independentFinanceReviewerRef,
    m.reportingEntityRef, m.eligiblePopulationRef, m.rightsGrantRef, r.mandateRef,
    ...[m.correctionOf, r.priorReconciliationRef, r.jointReconciliationRef].filter((x): x is EconomicRef => !!x),
    ...r.counterfactuals.flatMap(c => c.jointReconciliationRef ? [c.jointReconciliationRef] : []),
    ...(r.restatementNotices ?? []).flatMap(n => n.resolvedByReconciliationRef ? [n.sourceRef, n.resolvedByReconciliationRef] : [n.sourceRef]),
    ...r.accountingLines.flatMap(a => a.priceLeakageBasis?.supplierCredit ? [a.priceLeakageBasis.supplierCredit.claimBindingRef] : []),
    ...(pilot ? [pilot.contractFamilyRef, pilot.eligibilityRuleRef, pilot.decisionRuleRef, pilot.ledgerDestinationRef] : []),
    ...(close ? [close.financeSignoffRef, ...(close.comparisonRef ? [close.comparisonRef] : [])] : []),
    ...(r.priceLeakage?.validations ?? []).flatMap(v => [v.contractRef, v.fulfillmentRef, v.invoiceRef, v.reviewerRef]),
    ...(r.priceLeakage?.observation ? [r.priceLeakage.observation.registrationRef] : []),
    ...r.opportunities.flatMap(o => o.estimateRef ? [o.estimateRef] : []),
    ...r.authorizations.flatMap(a => [a.authorityScopeRef, a.signedAuthorizationRef]),
    ...r.interventionChanges.map(c => c.actionBoundsRef),
    ...r.intendedActions.flatMap(a => [a.incumbentPolicyRef, a.comparatorRuleRef, a.witnessedByRef]),
    ...r.accountingLines.flatMap(a => a.controllerSignoffRef ? [a.sourceRef, a.controllerSignoffRef] : [a.sourceRef]),
    ...r.counterfactuals.flatMap(a => a.independentCausalEvidenceRef ? [a.independentCausalEvidenceRef] : []),
    ...r.executionOutcomes.flatMap(e => e.manualAttestationRef ? [e.manualAttestationRef] : []),
  ].map(identity));
  const receipts = new Set<string>();
  for (const outcome of r.executionOutcomes) if (outcome.providerReadbackRef) {
    const key = identity(outcome.providerReadbackRef);
    if (receipts.has(key)) occupied.add(key);
    receipts.add(key);
  }
  return new Set(r.executionOutcomes.filter(e =>
    e.providerReadbackRef && e.providerReadbackRef.id.trim().length > 0 &&
    e.providerReadbackRef.id === e.providerReadbackRef.id.trim() &&
    !occupied.has(identity(e.providerReadbackRef)) &&
    (e.partialEffectRatio === null || /^1(?:\.0+)?$/.test(e.partialEffectRatio)) &&
    time(e.observedAt) <= time(r.reconciledAt)).map(e => e.interventionId));
}

export function evaluatePriceLeakage(input: FieldTestReconciliationInput, candidateLines: FieldTestAccountingLine[],
  protectedSupplierLines: ReadonlySet<string> = new Set()) {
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
  const qualified = distinctDestinationOutcomes(input);
  const comparison = input.mandate.counterfactualMethod === 'DESIGN_BASED_CLUSTER_CONTROL'
    ? 'CLUSTER_CONTROL' : 'OBSERVATIONAL_ONLY';
  const close = input.priceLeakage?.close;
  const observation = input.priceLeakage?.observation;
  const signedAt = (ref: EconomicRef | null | undefined) => {
    const instant = ref && evidence.get(key(ref))?.knowledgeAt;
    return instant ? time(instant) : -Infinity;
  };
  let observedThrough = at;
  if (observation) {
    const until = time(observation.untilExclusiveAt);
    const registration = evidence.get(key(observation.registrationRef));
    const financeAt = signedAt(close?.financeSignoffRef), comparisonAt = signedAt(close?.comparisonRef);
    if (input.elapsedMonths !== 12 || at !== time(input.mandate.periodEndAt) ||
        until < at + pilot.reversalWindowDays * dayMs || until > time(input.reconciledAt) ||
        observation.registrationRef.owner !== 'S7' || !corroborated(observation.registrationRef) ||
        registration?.protectionDomain !== 'REVIEWED_PROTECTED_DOMAIN' ||
        signedAt(observation.registrationRef) >= time(input.mandate.periodStartAt) ||
        !corroborated(close?.financeSignoffRef, true) || financeAt < until) {
      moneyReasons.add('PRICE_FIELD_OBSERVATION_TAIL_UNPROVEN');
    } else {
      observedThrough = until - 1;
    }
    if (comparisonAt < financeAt) reasons.add('PRICE_CAUSAL_CLOSE_PREDATES_FINANCE');
  }
  const inScope = (id: string | null) => id === null || cohort.has(id);
  // Only the S7 owner can supply the current, same-Work Field posting witness.
  // The independent close below still decides recognition and net attribution.
  if (candidateLines.some(line => line.priceLeakageBasis?.supplierCredit &&
      !protectedSupplierLines.has(economicHash(line)))) {
    moneyReasons.add('SUPPLIER_CREDIT_FINANCE_RECOGNITION_NOT_QUALIFIED');
  }
  if (!input.priceLeakage?.completeHistory) moneyReasons.add('PRICE_HISTORY_INCOMPLETE');
  if (!input.allIncrementalCostsBookedOnce) moneyReasons.add('PRICE_INCREMENTAL_COSTS_NOT_CLOSED');
  if (!corroborated(close?.financeSignoffRef, true)) moneyReasons.add('PRICE_FINANCE_CLOSE_UNPROVEN');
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
        time(line.periodCloseAt) > observedThrough || time(line.periodCloseAt) < time(line.accrualAt) ||
        (observation && (time(line.accrualAt) >= at || signedAt(line.sourceRef) < time(line.periodCloseAt)))) {
      moneyReasons.add('PRICE_LEDGER_OR_FINANCE_BASIS_UNPROVEN');
      continue;
    }
    if (objects.has(line.canonicalObjectId)) moneyReasons.add('PRICE_DUPLICATE_POSTING');
    objects.add(line.canonicalObjectId);
    if (basis.kind === 'POSTING') {
      const id = line.interventionId;
      if (!id || Boolean(cohort.get(id)?.supplierCredit) !== Boolean(basis.supplierCredit) || cohort.get(id)?.arm !== 'FINNOR' || postings.has(id) || basis.reversesLineId !== null ||
          line.recognitionClass !== (id && cohort.get(id)?.supplierCredit && basis.supplierCredit
            ? 'REALIZED_EXPENSE_REDUCTION' : 'REALIZED_OPERATING_REVENUE') || line.costCategory !== null ||
          Number(line.amount.lower) < 0) moneyReasons.add('PRICE_DUPLICATE_OR_INVALID_POSTING');
      if (id) postings.set(id, line);
    } else if (basis.kind === 'REVERSAL') {
      const original = basis.reversesLineId && linesById.get(basis.reversesLineId);
      const residual = original && sumEconomicIntervals([original.amount,line.amount]);
      if (!original || original.priceLeakageBasis?.kind !== 'POSTING' ||
          original.interventionId !== line.interventionId || time(line.accrualAt) < time(original.accrualAt) ||
          !line.interventionId || reversed.has(line.interventionId) ||
          !residual || residual.lower !== '0' || residual.upper !== '0' ||
          line.recognitionClass !== original.recognitionClass || line.costCategory !== null ||
          Number(line.amount.upper) > 0) moneyReasons.add('PRICE_REVERSAL_NOT_LINKED_TO_POSTING');
      else reversed.add(line.interventionId);
    } else {
      const category = { IMPLEMENTATION: 'INTEGRATION', LOST_BUSINESS: 'INTERVENTION', OPERATING_EFFORT: 'HUMAN' }[basis.kind];
      if (basis.reversesLineId !== null || line.recognitionClass !== 'INCREMENTAL_COST' ||
          line.costCategory !== category || Number(line.amount.lower) < 0) moneyReasons.add('PRICE_COST_CLASSIFICATION_MISMATCH');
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
    const outcome = candidateOutcome && time(candidateOutcome.observedAt) <= observedThrough ? candidateOutcome : undefined;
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
      if (!isEnrolled || !changed || !validated || !approval || !outcome || !qualified.has(id) ||
          !['VERIFIED_READBACK', 'REVERSED'].includes(outcome.status) ||
          outcome.providerKey !== (enrolled.supplierCredit && posting.priceLeakageBasis?.supplierCredit
            ? posting.priceLeakageBasis.supplierCredit.effectId : posting.canonicalObjectId) ||
          !corroborated(outcome.providerReadbackRef) || !corroborated(approval.signedAuthorizationRef) ||
          approval.authorizedActionDigest !== change!.changedActionDigest ||
          time(approval.authorizedAt) < decisionAt || time(approval.authorizedAt) > time(posting.accrualAt) ||
          time(approval.validUntil) < time(posting.accrualAt) ||
          (approval.revokedAt !== null && time(approval.revokedAt) <= time(posting.accrualAt)) ||
          time(posting.accrualAt) > observedAt || observedAt > observedThrough || decisionAt < shadow ||
          (observation && signedAt(outcome.providerReadbackRef) < observedAt)) {
        caseReasons.add('PRICE_POSTING_CHAIN_UNPROVEN');
        moneyReasons.add('PRICE_POSTING_CHAIN_UNPROVEN');
      }
      if (observedThrough < time(posting.accrualAt) + pilot.reversalWindowDays * dayMs) {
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
  // A partial posting read may omit the notice register. It proves neither
  // an unchallenged forecast nor a finance close.
  const hasNotices = Array.isArray(input.restatementNotices);
  if (!hasNotices) moneyReasons.add('PRICE_RESTATEMENT_HISTORY_UNAVAILABLE');
  const financeRecognized = moneyReasons.size === 0;
  for (const item of cases) {
    if (item.status === 'OPEN' && !item.reasons.includes('PRICE_CASE_OBSERVATION_MISSING')) {
      if (financeRecognized && postings.has(item.interventionId)) item.status = 'RECOGNIZED';
      else if (!postings.has(item.interventionId)) reasons.add('PRICE_CASES_OPEN');
    }
  }
  for (const reason of moneyReasons) reasons.add(reason);
  // The pilot registers one intervention per invoice line. A second estimate
  // id is not a second recovery. Preserve the signed inputs and booked lines.
  const challenged = new Set<string>(reversed);
  for (const notice of hasNotices ? input.restatementNotices : []) {
    if (notice.resolvedByReconciliationRef || time(notice.recordedAt) > time(input.reconciledAt) ||
        time(notice.effectiveAt) > at) continue;
    for (const id of notice.affectedInterventionIds) challenged.add(id);
    for (const lineId of notice.affectedLineIds) {
      const id = linesById.get(lineId)?.interventionId;
      if (id) challenged.add(id);
    }
  }
  const estimates = new Map<string, FieldTestOpportunityItem[]>();
  const signedOpportunities: FieldTestOpportunityItem[] = [];
  for (const item of hasNotices ? input.opportunities : []) {
    const id = item.interventionId;
    if (!inScope(id) || !corroborated(item.estimateRef)) continue;
    // Preserve signed programme-wide estimates and the reporting boundary
    // check. Only estimates tied to an enrolled invoice share its identity.
    if (id === null || item.reportingEntityId !== input.mandate.reportingEntityId ||
        (item.stage !== 'PENDING' && item.stage !== 'HEADED_FOR_REALIZATION')) {
      signedOpportunities.push(item);
      continue;
    }
    if (!estimates.has(id)) estimates.set(id, []);
    estimates.get(id)!.push(item);
  }
  for (const item of cases) {
    const id = item.interventionId;
    const group = estimates.get(id);
    if (!group) continue;
    if (item.arm === 'CONTROL' || challenged.has(id) ||
        ['REVERSED', 'REFUSED', 'FAILED'].includes(item.status)) {
      item.reasons.push('PRICE_ESTIMATE_WITHDRAWN');
      continue;
    }
    if (group.length > 1) {
      const claims = new Set(group.map(({stage, expectedNetProfitAfterCosts, knownCosts, dependencyIds,
        serviceFloorPreserved, unknowns}) => economicHash({stage, expectedNetProfitAfterCosts, knownCosts,
        dependencyIds: [...dependencyIds].sort(), serviceFloorPreserved, unknowns: [...unknowns].sort()})));
      if (claims.size !== 1) {
        item.reasons.push('PRICE_ESTIMATE_CONFLICT');
        continue;
      }
      item.reasons.push('PRICE_DUPLICATE_ESTIMATE');
      group.sort((a,b) => a.opportunityId < b.opportunityId ? -1 : a.opportunityId > b.opportunityId ? 1 : 0);
    }
    signedOpportunities.push(group[0]!);
  }
  return {
    proof: { cases, financeRecognized, completeEligibleCohort, comparison, reasons: [...reasons] } satisfies PriceLeakageProof,
    recognizedLines: financeRecognized ? candidateLines : [],
    signedOpportunities,
    causalEligible: reasons.size === 0,
  };
}
