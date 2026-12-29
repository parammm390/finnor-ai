import type { FieldTestReconciliationInput } from '../../packages/epistemic-runtime/src/price-leakage';
import { describe, expect, it } from 'vitest';

import { parseFieldTestMandate, reconcileFieldTestAttribution } from '../../packages/epistemic-runtime/src/field-test-attribution';
import { evaluatePriceLeakage, priceLeakageComparisonClaim, priceLeakageFinanceClaim } from '../../packages/epistemic-runtime/src/price-leakage';

import { ref, date, money, destinationRef, fixture } from '../fixtures/field-attribution';

describe('S7 price-leakage pilot', () => {
  it('preserves the full cohort and separates signed estimate, recognized net and attributed interval', () => {
    const result = reconcileFieldTestAttribution(fixture());
    expect(result.programmeOpportunityLedger.pending).toEqual(money('1000'));
    expect(result.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money('70'));
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({lower: '47', upper: '53'});
    expect(result.priceLeakage?.cases.map(({status}) => status)).toEqual(['RECOGNIZED', 'CONTROL', 'REFUSED']);
    expect(result.executionAuthorityGranted).toBe(false);
  });

  it('nets the signed reversal back to its posting without dropping the incurred costs', () => {
    const input = fixture();
    const posting = input.accountingLines[0]!;
    input.accountingLines.push({
      ...posting, lineId: 'credit', canonicalObjectId: 'credit-A', amount: money('-100'), sourceRef: ref('reversal'),
      accrualAt: date(11), priceLeakageBasis: {kind: 'REVERSAL', destinationRef, reversesLineId: posting.lineId},
    });
    input.executionOutcomes[0]!.status = 'REVERSED';
    const result = reconcileFieldTestAttribution(input);
    expect(result.priceLeakage?.cases[0]?.status).toBe('REVERSED');
    expect(result.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money('-30'));
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({lower: '-53', upper: '-47'});
  });

  it.each(['second', 'short', 'over'] as const)('withholds the book for a %s reversal of the same posting', kind => {
    const input = fixture(), posting = input.accountingLines[0]!;
    for (const id of kind === 'second' ? ['reversal','late-cost'] : ['reversal']) {
      input.accountingLines.push({
        ...posting, lineId:id, canonicalObjectId:'journal-'+id, sourceRef:ref(id),
        amount:money(kind==='short' ? '-99.99' : kind==='over' ? '-100.01' : '-100'), accrualAt:date(11),
        priceLeakageBasis:{kind:'REVERSAL',destinationRef,reversesLineId:posting.lineId},
      });
    }
    input.executionOutcomes[0]!.status = 'REVERSED';
    const result = reconcileFieldTestAttribution(input);
    expect(result.priceLeakage?.financeRecognized).toBe(false);
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
  });

  it('nets signed operating costs on a refused offer without a change', () => {
    const input = fixture();
    input.accountingLines.find((line) => line.lineId === 'effort')!.interventionId = 'refused';
    const result = reconcileFieldTestAttribution(input);
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({lower: '47', upper: '53'});
    expect(result.fieldAttributionLedger.interventions.find((item) => item.interventionId === 'refused')
      ?.attributableNetProfitAfterCosts).toEqual(money('-5'));
  });

  it('does not recognize a posting when the destination readback names another object', () => {
    const input = fixture();
    input.executionOutcomes[0]!.providerKey = 'unrelated-posting';
    const result = reconcileFieldTestAttribution(input);
    expect(result.priceLeakage).toMatchObject({
      financeRecognized: false, reasons: expect.arrayContaining(['PRICE_POSTING_CHAIN_UNPROVEN']),
    });
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
  });

  it.each([
    ['missing validation', (r: FieldTestReconciliationInput) => { r.priceLeakage!.validations = []; }, 'PRICE_POSTING_CHAIN_UNPROVEN'],
    ['authorization revoked', (r: FieldTestReconciliationInput) => { r.authorizations[0]!.revokedAt = date(8); }, 'PRICE_POSTING_CHAIN_UNPROVEN'],
    ['shadow action', (r: FieldTestReconciliationInput) => { r.interventionChanges[0]!.changedAt = date(4); }, 'PRICE_CHANGE_DURING_SHADOW'],
    ['HTTP acknowledgement', (r: FieldTestReconciliationInput) => { r.executionOutcomes[0]!.status = 'HTTP_ACCEPTED_ONLY'; }, 'PRICE_POSTING_CHAIN_UNPROVEN'],
    ['wrong ledger', (r: FieldTestReconciliationInput) => { r.accountingLines[0]!.priceLeakageBasis!.destinationRef = ref('other'); }, 'PRICE_LEDGER_OR_FINANCE_BASIS_UNPROVEN'],
    ['unclosed period', (r: FieldTestReconciliationInput) => { r.accountingLines[0]!.periodCloseAt = date(21); }, 'PRICE_LEDGER_OR_FINANCE_BASIS_UNPROVEN'],
    ['duplicate object', (r: FieldTestReconciliationInput) => { r.accountingLines[1]!.canonicalObjectId = r.accountingLines[0]!.canonicalObjectId; }, 'PRICE_DUPLICATE_POSTING'],
    ['unlinked reversal', (r: FieldTestReconciliationInput) => { r.executionOutcomes[0]!.status = 'REVERSED'; }, 'PRICE_REVERSAL_NOT_RECONCILED'],
    ['unknown delivery cost', (r: FieldTestReconciliationInput) => { r.allIncrementalCostsBookedOnce = false; }, 'PRICE_INCREMENTAL_COSTS_NOT_CLOSED'],
    ['effort disguised as revenue', (r: FieldTestReconciliationInput) => { r.accountingLines[3]!.recognitionClass = 'REALIZED_OPERATING_REVENUE'; }, 'PRICE_COST_CLASSIFICATION_MISMATCH'],
    ['unverified finance', (r: FieldTestReconciliationInput) => { r.evidence.find((e) => e.ref.id === 'finance-close')!.independent = false; }, 'PRICE_FINANCE_CLOSE_UNPROVEN'],
    ['incomplete durable history', (r: FieldTestReconciliationInput) => { r.priceLeakage!.completeHistory = false; }, 'PRICE_HISTORY_INCOMPLETE'],
  ])('withholds financial recognition for %s', (_name, mutate, reason) => {
    const input = fixture();
    mutate(input);
    const result = reconcileFieldTestAttribution(input);
    expect(result.priceLeakage).toMatchObject({financeRecognized: false, reasons: expect.arrayContaining([reason])});
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
  });

  it.each([
    ['observational comparison', (r: FieldTestReconciliationInput) => { r.mandate.counterfactualMethod = 'OBSERVATIONAL_UNIDENTIFIED'; }, 'PRICE_CAUSAL_COMPARISON_UNPROVEN'],
    ['control exposure', (r: FieldTestReconciliationInput) => { r.interventionChanges[0]!.exposureUnitIds.push('invoice-B'); }, 'PRICE_CONTROL_CONTAMINATION'],
    ['open reversal window', (r: FieldTestReconciliationInput) => { r.mandate.priceLeakagePilot!.reversalWindowDays = 30; }, 'PRICE_REVERSAL_WINDOW_OPEN'],
    ['missing offered case', (r: FieldTestReconciliationInput) => { r.executionOutcomes.pop(); }, 'PRICE_ELIGIBLE_COHORT_INCOMPLETE'],
  ])('retains finance-recognized value but withholds attribution for %s', (_name, mutate, reason) => {
    const input = fixture();
    mutate(input);
    const result = reconcileFieldTestAttribution(input);
    expect(result.priceLeakage?.reasons).toContain(reason);
    expect(result.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money('70'));
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
  });

  it('keeps late and open cases visible and excludes unsigned estimates', () => {
    const input = fixture();
    input.executionOutcomes.pop();
    delete input.opportunities[0]!.estimateRef;
    const result = reconcileFieldTestAttribution(input);
    expect(result.priceLeakage?.cases[2]).toMatchObject({
      status: 'OPEN', reasons: ['PRICE_CASE_OBSERVATION_MISSING', 'PRICE_CASE_LATE'],
    });
    expect(result.programmeOpportunityLedger.pending).toEqual(money('0'));
  });

  it('rejects duplicate eligible lines and mixed cluster assignments at preregistration', () => {
    const input = fixture();
    input.mandate.priceLeakagePilot!.eligibleLines[1]!.invoiceLineId = 'invoice-A';
    expect(() => parseFieldTestMandate(input.mandate)).toThrow('DUPLICATE_PRICE_INVOICE_LINE');
    input.mandate.priceLeakagePilot!.eligibleLines[1]!.invoiceLineId = 'invoice-B';
    input.mandate.priceLeakagePilot!.eligibleLines[1]!.clusterId = 'customer-A';
    expect(() => parseFieldTestMandate(input.mandate)).toThrow('PRICE_PILOT_PROTOCOL_INVALID');
  });

  it('binds a finance close to its exact observation and accounting amounts', () => {
    const input = fixture();
    const original = priceLeakageFinanceClaim(input);
    input.accountingLines[0]!.amount = money('1000');
    expect(priceLeakageFinanceClaim(input).observationDigest).not.toEqual(original.observationDigest);
  });
});

describe('S7 first-year accounting through the registered field observation tail', () => {
  function yearEndFixture() {
    const input = fixture();
    const lastPostingAt = '2026-12-31T00:00:00.000Z';
    const laterReadAt = '2027-01-04T00:00:00.000Z';
    const untilExclusiveAt = '2027-01-07T00:00:00.000Z';
    const registrationRef = { ...ref('programme-registration'), owner: 'S7' };
    input.elapsedMonths = 12;
    input.asOf = input.mandate.periodEndAt;
    input.reconciledAt = '2027-01-08T00:00:00.000Z';
    input.interventionChanges[0]!.changedAt = '2026-12-28T00:00:00.000Z';
    input.authorizations[0]!.authorizedAt = '2026-12-29T00:00:00.000Z';
    input.authorizations[0]!.validUntil = input.asOf;
    input.mandate.priceLeakagePilot!.eligibleLines[0]!.deadline = input.asOf;
    input.accountingLines[0]!.accrualAt = lastPostingAt;
    input.accountingLines[0]!.periodCloseAt = laterReadAt;
    input.executionOutcomes[0]!.observedAt = laterReadAt;
    input.priceLeakage!.observation = { registrationRef, untilExclusiveAt };
    input.evidence.push({ ...input.evidence[0]!, ref: registrationRef });
    for (const item of input.evidence) {
      const line = input.accountingLines.find(line => line.sourceRef.id === item.ref.id);
      if (line) item.knowledgeAt = line.periodCloseAt;
      if (item.ref.id === 'dest-read') item.knowledgeAt = laterReadAt;
      if (['finance-close', 'comparison-close'].includes(item.ref.id)) item.knowledgeAt = untilExclusiveAt;
    }
    return input;
  }

  it('reconciles a last-day accrual with a later readback and keeps the fiscal cutoff', () => {
    const input = yearEndFixture();
    expect(priceLeakageFinanceClaim(input).observation).toEqual(input.priceLeakage!.observation);
    expect(priceLeakageComparisonClaim(input).observation).toEqual(input.priceLeakage!.observation);
    const result = reconcileFieldTestAttribution(input);
    expect(result.asOf).toBe(input.mandate.periodEndAt);
    expect(result.priceLeakage?.reasons).toEqual([]);
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({ lower:'47', upper:'53' });
    expect(result.priceLeakage?.cases[0]?.status).toBe('RECOGNIZED');
  });

  it('counts a later-verified reversal and its costs on the original fiscal books', () => {
    const input = yearEndFixture();
    const posting = input.accountingLines[0]!;
    input.accountingLines.push({
      ...posting, lineId:'adjustment', canonicalObjectId:'reversal-of-posting', amount:money('-100'),
      sourceRef:ref('reversal'), priceLeakageBasis:{ kind:'REVERSAL', destinationRef, reversesLineId:posting.lineId },
    });
    input.evidence.find(item => item.ref.id === 'reversal')!.knowledgeAt = posting.periodCloseAt;
    input.executionOutcomes[0]!.status = 'REVERSED';
    const result = reconcileFieldTestAttribution(input);
    expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({ lower:'-53', upper:'-47' });
    expect(result.priceLeakage?.cases[0]?.status).toBe('REVERSED');
  });

  it.each(['early-finance', 'early-readback', 'out-of-year-profit', 'premature-review', 'late-registration'] as const)(
    'withholds attribution for %s', (kind) => {
      const input = yearEndFixture();
      if (kind === 'early-finance') input.evidence.find(item => item.ref.id === 'finance-close')!.knowledgeAt = input.asOf;
      if (kind === 'early-readback') input.evidence.find(item => item.ref.id === 'dest-read')!.knowledgeAt = input.asOf;
      if (kind === 'out-of-year-profit') input.accountingLines[0]!.accrualAt = input.asOf;
      if (kind === 'premature-review') input.evidence.find(item => item.ref.id === 'comparison-close')!.knowledgeAt = input.asOf;
      if (kind === 'late-registration') input.evidence.find(item => item.ref.id === 'programme-registration')!.knowledgeAt = input.mandate.periodStartAt;
      const result = reconcileFieldTestAttribution(input);
      expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
    },
  );
});

it('reconciles two estimates of one enrolled line and withdraws only its challenged comparison', () => {
  const input = fixture();
  const first = input.opportunities[0]!;
  const alias = { ...first, opportunityId: 'second-import', estimateRef: ref('second-import'),
    recognizabilityBasis: 'Same eligible invoice under a different explanation' };
  input.evidence.push({ ...input.evidence.find(e => e.ref.id === 'estimate')!, ref: alias.estimateRef });
  input.opportunities.push(alias);
  for (const order of [[first, alias], [alias, first]]) {
    const result = reconcileFieldTestAttribution({ ...input, opportunities: order });
    expect(result.programmeOpportunityLedger.pending).toEqual(money('1000'));
    expect(result.priceLeakage?.cases[0]?.reasons).toContain('PRICE_DUPLICATE_ESTIMATE');
    expect(result.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money('70'));
  }
  const correction = { ...alias, expectedNetProfitAfterCosts: money('900') };
  const disputed = reconcileFieldTestAttribution({ ...input, opportunities: [first, correction] });
  expect(disputed.programmeOpportunityLedger.pending).toEqual(money('0'));
  expect(disputed.priceLeakage?.cases[0]?.reasons).toContain('PRICE_ESTIMATE_CONFLICT');
  input.opportunities = [first];
  input.restatementNotices.push({ noticeId: 'new-source', kind: 'INVALIDATION', affectedInterventionIds: ['treated'],
    affectedLineIds: [], effectiveAt: date(10), recordedAt: date(18), reason: 'Reviewer withdrew comparison',
    sourceRef: ref('reversal'), resolvedByReconciliationRef: null });
  const withdrawn = reconcileFieldTestAttribution(input);
  expect(withdrawn.programmeOpportunityLedger.pending).toEqual(money('0'));
  expect(withdrawn.priceLeakage?.cases[0]?.reasons).toContain('PRICE_ESTIMATE_WITHDRAWN');
  expect(withdrawn.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money('70'));
  expect(withdrawn.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
  const unrelated = structuredClone(input);
  unrelated.restatementNotices[0]!.affectedInterventionIds = ['refused'];
  expect(reconcileFieldTestAttribution(unrelated).programmeOpportunityLedger.pending).toEqual(money('1000'));
});

it('holds both forecasts and recognition if a direct posting read has no correction register', () => {
  const input = fixture();
  Reflect.deleteProperty(input, 'restatementNotices');
  const result = evaluatePriceLeakage(input, input.accountingLines);
  expect(result).toMatchObject({ signedOpportunities: [], recognizedLines: [], causalEligible: false,
    proof: { financeRecognized: false, reasons: expect.arrayContaining(['PRICE_RESTATEMENT_HISTORY_UNAVAILABLE']) } });
});

it('separates programme estimates from declined, failed or control invoice opportunities', () => {
  for (const id of ['refused', 'holdout', 'failed']) {
    const input = fixture();
    const first = input.opportunities[0]!;
    if (id === 'failed') input.executionOutcomes[2]!.status = 'FAILED';
    first.interventionId = id === 'failed' ? 'refused' : id;
    input.opportunities.push({ ...first, interventionId: null, opportunityId: 'other-programme-estimate',
      expectedNetProfitAfterCosts: money('275'), estimateRef: ref('late-cost') });
    const result = reconcileFieldTestAttribution(input);
    expect(result.programmeOpportunityLedger.pending).toEqual(money('275'));
    expect(result.priceLeakage?.cases.find(c => c.interventionId === first.interventionId)?.reasons)
      .toContain('PRICE_ESTIMATE_WITHDRAWN');
  }
});

describe("preserve the original obligation through correction", () => {
  it("never removes an expense by referring to itself, a loop or an ambiguous successor", () => {
    const input = fixture();
    const original = input.accountingLines[1]!;
    const correction = { ...original, lineId:"amendment",supersedesLineId:original.lineId,amount:money("110") };
    input.accountingLines.push(correction);
    expect(reconcileFieldTestAttribution(input).fieldAttributionLedger.attributableNetProfitAfterCosts)
      .toEqual({lower:"-53",upper:"-47"});
    original.supersedesLineId=correction.lineId;
    expect(()=>reconcileFieldTestAttribution(input)).toThrow(/CYCLIC_LINE_CORRECTION/);
    original.supersedesLineId=null;
    correction.supersedesLineId=correction.lineId;
    expect(()=>reconcileFieldTestAttribution(input)).toThrow(/CYCLIC_LINE_CORRECTION/);
    correction.supersedesLineId=original.lineId;
    input.accountingLines.push({...correction,lineId:"competing"});
    expect(()=>reconcileFieldTestAttribution(input)).toThrow(/CONFLICTING_LINE_CORRECTIONS/);
    input.accountingLines.pop();
    correction.canonicalObjectId="other";
    expect(()=>reconcileFieldTestAttribution(input)).toThrow(/UNRELATED_LINE_CORRECTION/);
  });
  it("keeps costs and withholds positive credit for a sender statement or a borrowed protocol reference", () => {
    const input=fixture();
    delete input.priceLeakage;
    delete input.mandate.priceLeakagePilot;
    for (const entry of input.accountingLines) delete entry.priceLeakageBasis;
    const outcome=input.executionOutcomes[0]!;
    outcome.observedAt=date(9);
    expect(reconcileFieldTestAttribution(input).predicates.changedOptionExecuted).toBe(true);
    for (const mode of ["manual","protocol","duplicate"]) {
      outcome.providerReadbackRef=mode==="manual" ? null : mode==="protocol" ? input.mandate.comparatorProtocolRef : ref("dest-read");
      outcome.manualAttestationRef=mode==="manual" ? ref("dest-read") : null;
      if(mode==="duplicate") input.executionOutcomes[1]!.providerReadbackRef=outcome.providerReadbackRef;
      const result=reconcileFieldTestAttribution(input);
      expect(result.predicates.changedOptionExecuted).toBe(false);
      expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual(money("-30"));
    }
  });
});

it("refuses full recognition when the destination contradicts completion or borrows a signoff", () => {
  const original = fixture();
  original.mandate.targetAdditionalNetProfit = "45";
  expect(reconcileFieldTestAttribution(original).fieldGate.status).toBe("CLOSED");
  for (const ratio of ["0","0.4","-0.3","1.001",null]) {
    const input=structuredClone(original);
    const outcome=input.executionOutcomes[0]!;
    outcome.partialEffectRatio=ratio;
    if(ratio===null) outcome.providerReadbackRef=input.priceLeakage!.close!.financeSignoffRef;
    const result=reconcileFieldTestAttribution(input);
    expect(result.fieldGate.status).toBe("OPEN");
    expect(result.priceLeakage?.financeRecognized).toBe(false);
    expect(result.predicates.changedOptionExecuted).toBe(false);
  }
});

it("charges an abandoned or unassigned cost once even if it has no active comparison",()=>{
  for(const id of ["other","holdout",null]){
    const input=fixture();
    delete input.priceLeakage;
    delete input.mandate.priceLeakagePilot;
    for(const entry of input.accountingLines) delete entry.priceLeakageBasis;
    input.executionOutcomes[0]!.observedAt=date(9);
    input.accountingLines[1]!.interventionId=id;
    const r=reconcileFieldTestAttribution(input);
    expect(r.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({lower:"47",upper:"53"});
    input.executionOutcomes[0]!.observedAt=date(24);
    input.authorizations[0]!.validUntil=date(25);
    expect(reconcileFieldTestAttribution(input).predicates.changedOptionExecuted).toBe(false);
  }
});

describe("separating recognized amounts from the contribution of a changed decision",()=>{
  function scenario(){
    const r=fixture();
    delete r.priceLeakage;
    delete r.mandate.priceLeakagePilot;
    for (const line of r.accountingLines) delete line.priceLeakageBasis;
    r.executionOutcomes[0]!.observedAt=date(9);
    r.mandate.targetAdditionalNetProfit="45";
    return r;
  }

  it("leaves shared margin unallocated even with a document reference",()=>{
    const r=scenario();
    const second={...r.interventionChanges[0]!,interventionId:"holdout"};
    r.interventionChanges.push(second);
    for (const joint of [null,ref("review-notes"),r.executionOutcomes[0]!.providerReadbackRef]){
      r.jointReconciliationRef=joint;
      const result=reconcileFieldTestAttribution(r);
      expect(result.fieldGate.targetMetAtLowerBound).toBe(false);
      expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
      expect(result.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money("70"));
      expect(result.fieldAttributionLedger.interventions[0]!.attributableNetProfitAfterCosts).toBeNull();
    }
  });

  it("retains earlier costs and denies attribution of revenue earned before permission or change",()=>{
    const r=scenario();
    r.accountingLines[1]!.accrualAt=date(4);
    for(const grantDay of [5,7]){
      r.authorizations[0]!.authorizedAt=date(grantDay);
      r.accountingLines[0]!.accrualAt=date(8);
      const control=reconcileFieldTestAttribution(r);
      expect(control.fieldAttributionLedger.attributableNetProfitAfterCosts).toEqual({lower:"47",upper:"53"});
      r.accountingLines[0]!.accrualAt=date(grantDay===5?5:6);
      const result=reconcileFieldTestAttribution(r);
      expect(result.fieldAttributionLedger.recognizedNetProfitAfterCosts).toEqual(money("70"));
      expect(result.fieldAttributionLedger.attributableNetProfitAfterCosts).toBeNull();
      expect(result.fieldGate.targetMetAtLowerBound).toBe(false);
    }
  });
});
