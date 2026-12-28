/** Synthetic protected evidence for exercising attribution and controller readback. */
import type { EconomicRef } from '../../packages/shared-types/src/economic-attribution';
import type { FieldTestReconciliationInput } from '../../packages/epistemic-runtime/src/price-leakage';

const ref = (id: string): EconomicRef => ({owner: 'SOURCE', id, version: 'v1', contentDigest: 'a'.repeat(64)});
const date = (day: number) => `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
const money = (value: string) => ({lower: value, upper: value});
const priorDigest = 'a'.repeat(64), revisedDigest = 'b'.repeat(64);
const tenantId = '00000000-0000-4000-8000-000000000001';
const destinationRef = ref('billing-destination');
const financeSignoffRef = ref('finance-close');

function fixture(): FieldTestReconciliationInput {
  const enrolled = [
    {interventionId: 'treated', invoiceLineId: 'invoice-A', clusterId: 'customer-A', arm: 'FINNOR', deadline: date(15)},
    {interventionId: 'holdout', invoiceLineId: 'invoice-B', clusterId: 'customer-B', arm: 'CONTROL', deadline: date(15)},
    {interventionId: 'refused', invoiceLineId: 'invoice-C', clusterId: 'customer-C', arm: 'FINNOR', deadline: date(15)},
  ] as const;
  const refs = ['entity', 'rights', 'protocol', 'population', 'finance', 'causal', 'mandate', 'family', 'eligible',
    'decision', 'contract', 'fulfillment', 'invoice', 'validator', 'scope', 'signed-auth', 'dest-read',
    'billing-destination', 'source-posting', 'source-implementation', 'source-effort', 'source-loss',
    'finance-close', 'comparison-close', 'estimate', 'reversal', 'late-cost'];
  return {
    schema: 'finnor.field-test-reconciliation-request.v1',
    tenantId, principalId: tenantId,
    mandateRef: ref('mandate'), asOf: date(20), reconciledAt: date(25), elapsedMonths: 0,
    mandate: {
      schema: 'finnor.field-test-mandate.v1', version: 's7-field-test-net-profit-v1', semanticOwner: 'S7',
      key: 'pricing', episodeId: 'episode', reportingEntityId: 'company', reportingEntityRef: ref('entity'),
      accountingBasis: 'accrual', currency: 'USD', annualRevenueBaseline: '10000',
      targetAdditionalNetProfit: '1000', periodStartAt: date(2), periodEndAt: '2027-01-02T00:00:00.000Z',
      horizonMonths: 12, registeredAt: date(1), rightsGrantRef: ref('rights'),
      comparatorProtocolRef: ref('protocol'), eligiblePopulationRef: ref('population'),
      counterfactualMethod: 'DESIGN_BASED_CLUSTER_CONTROL', independentFinanceReviewerRef: ref('finance'),
      independentCausalReviewerRef: ref('causal'), excludedGainCategories: ['UNRELATED_ACQUISITION_GAIN', 'MARKET_GAIN'],
      correctionOf: null,
      priceLeakagePilot: {
        contractFamilyRef: ref('family'), eligibilityRuleRef: ref('eligible'), decisionRuleRef: ref('decision'),
        ledgerDestinationRef: destinationRef, sourceIssuers: [{owner: 'SOURCE', principalId: tenantId}],
        shadowUntil: date(5), reversalWindowDays: 5, eligibleLines: [...enrolled],
      },
    },
    intendedActions: enrolled.map(({interventionId, invoiceLineId}) => ({
      interventionId, unitId: invoiceLineId, reportingEntityId: 'company', intendedActionSummary: 'Incumbent',
      intendedActionDigest: priorDigest, incumbentPolicyRef: ref('protocol'), comparatorRuleRef: ref('protocol'),
      registeredAt: date(1), witnessedByRef: ref('protocol'), expectedBaselineNetProfit: money('0'),
    })),
    interventionChanges: [{
      interventionId: 'treated', changedAt: date(6), actionChanged: true, changedActionSummary: 'Correct surcharge',
      changedActionDigest: revisedDigest, deltaFromIntendedSummary: 'Apply contract', exposureUnitIds: ['invoice-A'],
      actionBoundsRef: ref('scope'),
    }],
    authorizations: [{
      interventionId: 'treated', authorizerId: 'approver', authorizerRole: 'commercial', authorityScopeRef: ref('scope'),
      authorizedActionDigest: revisedDigest, authorizedAt: date(7), validUntil: date(10), revokedAt: null,
      signedAuthorizationRef: ref('signed-auth'),
    }],
    executionOutcomes: [
      {interventionId: 'treated', status: 'VERIFIED_READBACK', observedAt: date(11), providerKey: 'posted-item-A',
        providerReadbackRef: ref('dest-read'), manualAttestationRef: null, overrideOrFailureNote: null, partialEffectRatio: null},
      {interventionId: 'holdout', status: 'NONADOPTED', observedAt: date(12), providerKey: null,
        providerReadbackRef: null, manualAttestationRef: null, overrideOrFailureNote: null, partialEffectRatio: null},
      {interventionId: 'refused', status: 'REFUSED', observedAt: date(12), providerKey: null,
        providerReadbackRef: null, manualAttestationRef: null, overrideOrFailureNote: 'Commercial refusal', partialEffectRatio: null},
    ],
    accountingLines: [
      {lineId: 'posting', canonicalObjectId: 'posted-item-A', interventionId: 'treated',
        reportingEntityId: 'company', currency: 'USD', accrualAt: date(8), periodCloseAt: date(12),
        recognitionClass: 'REALIZED_OPERATING_REVENUE', amount: money('100'), costCategory: null, sourceRef: ref('source-posting'),
        controllerSignoffRef: null, supersedesLineId: null,
        priceLeakageBasis: {kind: 'POSTING', destinationRef, reversesLineId: null}},
      ...([
        ['implementation', 'INTEGRATION', 'IMPLEMENTATION', '10'],
        ['loss', 'INTERVENTION', 'LOST_BUSINESS', '15'],
        ['effort', 'HUMAN', 'OPERATING_EFFORT', '5'],
      ] as const).map(([lineId, costCategory, kind, value]) => ({
        lineId, canonicalObjectId: lineId, interventionId: 'treated', reportingEntityId: 'company',
        currency: 'USD', accrualAt: date(8), periodCloseAt: date(12), recognitionClass: 'INCREMENTAL_COST' as const,
        amount: money(value), costCategory, sourceRef: ref('source-' + lineId), controllerSignoffRef: null,
        supersedesLineId: null, priceLeakageBasis: {kind, destinationRef, reversesLineId: null},
      })),
    ],
    counterfactuals: [{
      interventionId: 'treated', identification: 'DESIGN_BASED_CONDITIONAL', counterfactualNetProfit: money('20'),
      samplingRadiusUpper: '3', assumptions: [], limitations: [], jointReconciliationRef: null,
      independentCausalEvidenceRef: ref('comparison-close'),
    }],
    opportunities: [
      {opportunityId: 'estimate', interventionId: 'treated', reportingEntityId: 'company', stage: 'PENDING',
        expectedNetProfitAfterCosts: money('1000'), knownCosts: money('0'), dependencyIds: [],
        serviceFloorPreserved: true, recognizabilityBasis: 'Qualified estimate only', unknowns: [], estimateRef: ref('estimate')},
    ],
    restatementNotices: [], jointReconciliationRef: null, priorReconciliationRef: null,
    allIncrementalCostsBookedOnce: true,
    evidence: refs.map((id) => ({
      ref: ref(id), tenantId, status: 'RESOLVED_AUTHENTICATED', knowledgeAt: date(1), protectedReceiptRef: ref('receipt-' + id),
      signatureVerified: true, independent: true, sourceOrigin: 'FIELD', protectionDomain: 'REVIEWED_PROTECTED_DOMAIN',
    })),
    priceLeakage: {
      validations: [{interventionId: 'treated', validatedAt: date(4), contractRef: ref('contract'),
        fulfillmentRef: ref('fulfillment'), invoiceRef: ref('invoice'), reviewerRef: ref('validator')}],
      close: {financeSignoffRef, comparisonRef: ref('comparison-close')}, completeHistory: true,
    },
  };
}

export { ref, date, money, destinationRef, fixture };
