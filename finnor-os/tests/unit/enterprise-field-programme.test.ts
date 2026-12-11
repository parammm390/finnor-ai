import { expect, it, vi } from 'vitest';
import { economicHash } from '../../packages/epistemic-runtime/src/economic-attribution';
import {
  closeKey, controlTraceKey, programmeIntent, programmeRoles,
  type FinanceClose, type ProgrammePlan,
} from '../../packages/epistemic-runtime/src/field-programme';
import {
  fieldCloseKey, fieldEnrollmentClaim, fieldUnitClaim, fieldUnitClaimKey, type AssessedFieldEvidence, type FieldEnrollment,
} from '../../packages/epistemic-runtime/src/field-programme-evidence';
import type { EconomicRef } from '../../packages/shared-types/src/economic-attribution';
import type { FieldTestMandate } from '../../packages/shared-types/src/field-test-attribution';
import { fieldProgrammeRead, readFieldProgramme } from '../../packages/private-equity/src/enterprise-field-programme';
import type { PeMutationContext } from '../../packages/private-equity/src/types';

const { findRecord, history, signedSources } = vi.hoisted(() => ({
  findRecord: vi.fn(), history: vi.fn(), signedSources: vi.fn(),
}));
vi.mock('../../packages/db', () => ({
  withTenantTransaction: async (_tenant: string, _options: unknown, query: Function) =>
    query({}, { query: async () => ({ rowCount: 1 }) }),
  readableEmployeeWorkIds: async (_tenant: string, ids: string[]) => ids,
}));
vi.mock('../../packages/private-equity/src/economic-store', () => ({
  economicActor: (ctx: PeMutationContext) => ctx.auth.userId,
  readStoredEconomicRecord: findRecord,
  listStoredEconomicHistory: history,
}));
vi.mock('../../packages/private-equity/src/enterprise-economic-attribution', () => ({
  resolveEconomicSourceCut: signedSources,
  economicSourceContent: (readback: { reference: { content: unknown } }) => readback?.reference.content,
}));

const day = 86_400_000;
const instant = (value: number) => new Date(value).toISOString();
const start = Date.parse('2024-01-01Z'), end = Date.parse('2025-01-01Z'), tail = end + day;
const id = (number: number) => '00000000-0000-4000-8000-' + String(number).padStart(12, '0');
const digest = (label: string) => economicHash({ fixture: label });
const ref = (owner: string, recordId: string): EconomicRef => ({ owner, id: recordId, version: 'fixture', contentDigest: digest(recordId) });

/** Exercise application routing after an authenticated owner read. Both money and transport here are test data. */
function scenario() {
  vi.clearAllMocks();
  const roles = [...programmeRoles, 'CONTROL_SOURCE', 'ALLOCATION_SOURCE', 'DESTINATION_SOURCE'];
  const issuers = new Map(roles.map((owner, i) => [owner, id(i + 10)]));
  const ctx = { auth: { tenantId: id(1), userId: issuers.get('BUSINESS_OWNER')!, role: 'owner' } } as PeMutationContext;
  const from = instant(start), untilExclusive = instant(tail), registeredAt = instant(start-day);
  const mandateRef = ref('S7', 'mandate'), registrationRef = ref('S7', 'registration'), assessmentRef = ref('S7', 'assessment');
  const financeRoleRef = ref('FINANCIAL_SOURCE', 'finance-authority'), evaluatorRef = ref('INDEPENDENT_VALUER', 'evaluator');
  const scopeRef = ref('ALLOCATION_SOURCE', 'permission'), destinationReadback = ref('DESTINATION_SOURCE', 'effect');
  const eligibleLines = [
    { interventionId:'treated', invoiceLineId:'unit-a', clusterId:'cluster-a', arm:'FINNOR' as const, deadline:instant(start+day) },
    { interventionId:'holdout', invoiceLineId:'unit-b', clusterId:'cluster-b', arm:'CONTROL' as const, deadline:instant(start+day) },
  ];
  const mandate: FieldTestMandate = {
    schema:'finnor.field-test-mandate.v1', version:'s7-field-test-net-profit-v1', semanticOwner:'S7',
    key:'site-example', episodeId:'site-episode', reportingEntityId:'test-entity', reportingEntityRef:financeRoleRef,
    accountingBasis:'Test basis', currency:'USD', annualRevenueBaseline:'100000000000', targetAdditionalNetProfit:'1000000000000',
    registeredAt, periodStartAt:from, periodEndAt:instant(end), horizonMonths:12,
    rightsGrantRef:scopeRef, comparatorProtocolRef:evaluatorRef, eligiblePopulationRef:evaluatorRef,
    counterfactualMethod:'DESIGN_BASED_CLUSTER_CONTROL', independentFinanceReviewerRef:financeRoleRef,
    independentCausalReviewerRef:evaluatorRef, excludedGainCategories:['MARKET_GAIN','UNRELATED_ACQUISITION_GAIN'], correctionOf:null,
    priceLeakagePilot:{ contractFamilyRef:financeRoleRef, eligibilityRuleRef:evaluatorRef, decisionRuleRef:evaluatorRef,
      ledgerDestinationRef:financeRoleRef, sourceIssuers:[...issuers].map(([owner,principalId])=>({owner,principalId})),
      shadowUntil:from, reversalWindowDays:1, eligibleLines },
  };
  const sources = new Map<string, { ref: EconomicRef; claim: unknown; at: string }>();
  const put = (source: EconomicRef, claim: unknown, at=registeredAt) => {
    sources.set(source.id, {ref:source,claim,at});
    return source;
  };
  const cases: FieldEnrollment['cases'] = eligibleLines.map((row,i) => ({
    interventionId:row.interventionId, workId:id(i+50), canonicalUnitId:row.invoiceLineId, opportunityId:'opportunity',
    opportunityDigest:digest('opportunity'), permittedScopeDigest:scopeRef.contentDigest, intendedActionDigest:digest('operate'),
    resourceIds:['funds'], unitClaimRef:ref('FINANCIAL_SOURCE',fieldUnitClaimKey(mandate.reportingEntityId,row.invoiceLineId)),
  }));
  const plan: ProgrammePlan = {
    schema:'finnor.field-programme-protocol.v1', siteId:'site-example', currency:'USD',
    ownerWaterfallDigest:digest('waterfall'), matchedEnvelopeDigest:digest('envelope'), accountingPolicyDigest:digest('policy'),
    inferencePolicyDigest:digest('inference'), permissionAndRiskScopeDigest:digest('permission'), tailEndExclusiveAt:untilExclusive,
    liquidityFloorMinor:'100', peakFundedLimitMinor:'10', grossDeploymentLimitMinor:'10', stressLossLimitMinor:'10', outstandingLimitMinor:'10',
    challengers:[{id:'incumbent',role:'EQUIPPED_INCUMBENT',stackAndTermsDigest:digest('incumbent')}],
    headroom:{ schema:'finnor.field-headroom-upper.v1', completeEligibleUniverseDigest:digest('universe'),
      ownershipAndFeasibleSetDigest:digest('constraints'), priceDenominator:'1',
      resources:[{id:'funds',capacity:'1',dualPriceNumerator:'0'}],
      opportunities:[{id:'opportunity',maxEligibleUnits:'1',netProfitUpperPerUnitMinor:'200000000000000',
        minimumUse:[{resourceId:'funds',amount:'1'}]}] },
    field:{ cashFrom:from, fundedAccountsDigest:digest('accounts'), openingGrossDeployedMinor:'0',
      allocationApprovalRef:ref('ALLOCATION_SOURCE','approved-funds'),
      incumbent:{challengerId:'incumbent',stackAndTermsDigest:digest('incumbent'),intendedPolicyDigest:evaluatorRef.contentDigest}, cases },
  };
  const endorsements = Object.fromEntries(programmeRoles.map(role =>
    [role,put(ref(role,'endorsement-'+role),{ ...programmeIntent(ctx.auth.tenantId,mandateRef,plan), role })]));
  put(plan.field!.allocationApprovalRef,fieldEnrollmentClaim(ctx.auth.tenantId,mandateRef,plan));
  for (const row of cases) put(row.unitClaimRef,fieldUnitClaim(ctx.auth.tenantId,mandateRef,mandate.reportingEntityId,row));
  const knowledgeAt = instant(tail);
  const outcomeAt = instant(start+3), effectAt = instant(start+2);
  const evidence: AssessedFieldEvidence = {
    observation:{registrationRef,untilExclusiveAt:untilExclusive},
    intendedActions:cases.map(row=>({interventionId:row.interventionId,intendedActionDigest:row.intendedActionDigest})),
    outcomes:[
      {interventionId:'treated',status:'VERIFIED_READBACK',observedAt:outcomeAt,providerKey:'effect',
        providerReadbackRef:destinationReadback,manualAttestationRef:null,overrideOrFailureNote:null,partialEffectRatio:null},
      {interventionId:'holdout',status:'NONADOPTED',observedAt:outcomeAt,providerKey:null,
        providerReadbackRef:null,manualAttestationRef:null,overrideOrFailureNote:null,partialEffectRatio:null},
    ],
    authorizations:[{interventionId:'treated',authorizerId:'operator',authorizerRole:'operating_owner',authorityScopeRef:scopeRef,
      authorizedActionDigest:digest('effect'),authorizedAt:instant(start+1),validUntil:instant(start+day),
      revokedAt:null,signedAuthorizationRef:scopeRef}], costLines:[], supplierPostings:[],
  };
  const reconciliation = { schema:'finnor.field-test-reconciliation.v1', mandateRef, reportingEntityId:mandate.reportingEntityId,
    currency:'USD', asOf:instant(end), programmeOpportunityLedger:{elapsedMonths:12},
    fieldGate:{blockingReasons:[] as string[], independentFieldEvidenceEstablished:true},
    priceLeakage:{completeEligibleCohort:true,financeRecognized:true},
    fieldAttributionLedger:{claimCurrent:true,completeCosts:true,attributableNetProfitAfterCosts:{lower:'1000000000000'}} };
  const registration = {ref:registrationRef,estimandId:mandateRef.id,kind:'BENCHMARK_REGISTRATION',
    payload:{schema:'finnor.field-programme-registration.v1',plan,endorsements,scope:'PROTECTED_FIELD_ENDORSEMENTS'}};
  const assessment = {ref:assessmentRef,kind:'ASSESSMENT',estimandId:mandateRef.id,knowledgeAt,
    payload:{reconciliation,assessmentEvidence:evidence,historyKnowledgeAt:knowledgeAt}};
  const preregistration = {ref:mandateRef,kind:'PREREGISTRATION',knowledgeAt:registeredAt,event:{rightsRef:'test'},
    payload:{mandate,mode:'PROSPECTIVE'}};
  const frozen = {complete:true,records:[preregistration,registration,...cases.map(row=>({payload:{entryKind:'INTENDED_ACTION',
    entry:{interventionId:row.interventionId,unitId:row.canonicalUnitId,reportingEntityId:mandate.reportingEntityId,
      intendedActionSummary:'Preserve intended action',intendedActionDigest:row.intendedActionDigest,incumbentPolicyRef:evaluatorRef,
      comparatorRuleRef:evaluatorRef,registeredAt,witnessedByRef:evaluatorRef,expectedBaselineNetProfit:{lower:'0',upper:'0'}}}}))]};
  findRecord.mockImplementation(async (_ctx, recordId) =>
    [preregistration,registration,assessment].find(record=>record.ref.id===recordId));
  const currentHistory = {complete:true,hasFieldTestEntriesCommittedAfterCut:false,records:[assessment]};
  history.mockImplementation(async (_ctx, _mandate, historicalCut) => historicalCut ? frozen : currentHistory);
  signedSources.mockImplementation(async (_ctx, requested: EconomicRef[]) => {
    const known = requested.map(item=>sources.get(item.id)).filter(row=>row!==undefined);
    return {
      evidence:known.map(row=>({ref:row.ref,status:'RESOLVED_AUTHENTICATED',signatureVerified:true,independent:true,
        protectedReceiptRef:row.ref,knowledgeAt:row.at,protectionDomain:'REVIEWED_PROTECTED_DOMAIN'})),
      readbacks:new Map(known.map(row=>[row.ref.id,{receipt:{principalId:issuers.get(row.ref.owner)},
        reference:{content:{claim:row.claim,sourceOrigin:'FIELD'}}}])),
    };
  });

  const binding = {registrationRef,assessmentRef,matchedEnvelopeDigest:plan.matchedEnvelopeDigest,from,untilExclusive};
  const risks = {fundedMinor:'0',stressedLossMinor:'0',outstandingMinor:'0'};
  const event = (eventId: string, at: string, amountMinor: string, kind: FinanceClose['events'][number]['kind']) =>
    ({id:eventId,at,amountMinor,kind,withoutPolicyNetMinor:'0',capitalDeployedMinor:'0',...risks});
  const events = [event('collected',effectAt,'50','OPERATING'),...Array.from({length:(tail-start)/day},
    (_,i)=>event('close-'+i,instant(start+(i+1)*day-1),'0','DAILY_CLOSE'))];
  const balances = { unrestrictedMinor:'100', restrictedMinor:'0' };
  const book = { ...binding, entityId:mandate.reportingEntityId,currency:'USD',fullPopulationDigest:digest('cash') };
  const bank = put(ref('TREASURY_SOURCE',closeKey(registrationRef,assessmentRef,'bank')),{
    ...book,schema:'finnor.field-programme-bank-close.v1',opening:balances,allMaterialEventsAndDailyCloses:true,
    fundedAccountsDigest:plan.field!.fundedAccountsDigest,checkpoints:events.map(row=>({
      ...balances,unrestrictedMinor:'150',eventId:row.id,at:row.at,
      movement:{bankEntryId:row.kind==='OPERATING'?'actual-ledger-id':null,kind:row.kind,actualMinor:row.amountMinor},
    })),
  },knowledgeAt);
  const finance = put(ref('FINANCIAL_SOURCE',closeKey(registrationRef,assessmentRef,'finance')),{
    ...book,schema:'finnor.field-programme-finance-close.v1',bankRef:bank,opening:{...balances,...risks},events,
    bookAndCashReconciled:true,costsLossesTaxAndReversalsClosed:true,noOtherClaimOnTheseUnits:true,
    lossesAndNonadoptionIncluded:true,fieldCosts:{coverageDigest:digest('costs'),entries:[]},
  },knowledgeAt);
  const destination = put(ref('DESTINATION_SOURCE',fieldCloseKey(registrationRef,assessmentRef,'destination')),{
    schema:'finnor.field-programme-destination-close.v1',registrationRef,assessmentRef,untilExclusive,
    cases:cases.map((row,i)=>({interventionId:row.interventionId,workId:row.workId,outcomeDigest:economicHash(evidence.outcomes[i]),
      disposition:evidence.outcomes[i]!.status,recordedAt:outcomeAt,
      performed:i?null:{effectId:'effect',readbackRef:destinationReadback,reservationId:'reserve'}})),
  },knowledgeAt);
  const allocation = put(ref('ALLOCATION_SOURCE',fieldCloseKey(registrationRef,assessmentRef,'allocation')),{
    schema:'finnor.field-programme-allocation-close.v1',registrationRef,assessmentRef,untilExclusive,financeRef:finance,
    destinationRef:destination,fundedAccountsDigest:plan.field!.fundedAccountsDigest,permissionAndRiskScopeDigest:plan.permissionAndRiskScopeDigest,
    serviceFloorPreserved:true,unauthorizedMovement:false,materialExceptionsClosed:true,
    reservations:[{interventionId:'treated',workId:cases[0]!.workId,effectId:'effect',reservationId:'reserve',resourceIds:['funds'],
      reservedAt:from,consumedAt:effectAt,permittedScopeDigest:scopeRef.contentDigest}],
  },knowledgeAt);
  const trace = {...book, schema:'finnor.field-programme-control-trace.v1', id:'incumbent', stackAndTermsDigest:digest('incumbent'),
    eligiblePopulationRef:mandate.eligiblePopulationRef, cases:eligibleLines.map(row=>({interventionId:row.interventionId,
      unitId:row.invoiceLineId,receiptDigest:digest(row.invoiceLineId),disposition:'VERIFIED',
      realizedRecognizedNetBeforeSharedCostsMinor:'5',withoutInterventionNetMinor:'0'})), sharedCosts:[]};
  const { fullPopulationDigest: _irrelevant, ...primaryTrace } = trace;
  const traceRef = put(ref('CONTROL_SOURCE',controlTraceKey(registrationRef,assessmentRef,'incumbent')),primaryTrace,knowledgeAt);
  const comparison = put(ref('INDEPENDENT_VALUER',closeKey(registrationRef,assessmentRef,'comparison')),{
    ...binding,schema:'finnor.field-programme-comparison-close.v1',financeRef:finance,eligiblePopulationRef:mandate.eligiblePopulationRef,
    inferencePolicyDigest:plan.inferencePolicyDigest,independentlyAcceptedFullPopulation:true,residualConfoundingUnresolved:false,
    controls:[{id:'incumbent',stackAndTermsDigest:digest('incumbent'),matchedEnvelopeDigest:plan.matchedEnvelopeDigest,
      realizedNetProfit:{lowerMinor:'10',upperMinor:'10'},traceDigest:economicHash(primaryTrace),traceRef,allCostsAndFailedCasesIncluded:true}],
  },knowledgeAt);
  const input = { registrationId:registrationRef.id,assessmentId:assessmentRef.id,sources:{bank,finance,field:{destination,allocation}} };
  return {ctx,input,comparison,reconciliation,currentHistory,evidence};
}

it('returns independently reconciled field money while the separate comparator gate is open', async () => {
  const { ctx, input } = scenario();
  const result = await readFieldProgramme(ctx,fieldProgrammeRead.parse(input));
  expect(result.status).toBe('OPEN');
  expect(result.reasons).toEqual(['POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING']);
  expect(result.strongestControlUpperMinor).toBeNull();
  expect(result.fieldMeasurement).toMatchObject({
    label:'INDEPENDENT_FIELD_MEASUREMENT',attributableProfitLowerMinor:'100000000000000',
    financeRef:input.sources.finance,lifecycleCash:{incrementalMinor:'50'},
  });
});

it('accepts the synthetic shape through the full gate only after the matching independent comparator arrives', async () => {
  const {ctx,input,comparison} = scenario();
  const result = await readFieldProgramme(ctx,fieldProgrammeRead.parse({...input,sources:{...input.sources,comparison}}));
  expect(result).toMatchObject({ status:'PASSED_SINGLE_PERIMETER_SCREEN',reasons:[],
    attributableProfitLowerMinor:'100000000000000',strongestControlUpperMinor:'10',executionAuthorityGranted:false });
});

it.each(['causality','correction','observation-tail'])('withholds field measurements when %s fails', async kind => {
  const {ctx,input,reconciliation,currentHistory,evidence} = scenario();
  if (kind==='causality') reconciliation.fieldGate.blockingReasons.push('CAUSAL_ATTRIBUTION_UNIDENTIFIED');
  if (kind==='correction') currentHistory.hasFieldTestEntriesCommittedAfterCut=true;
  if (kind==='observation-tail') delete evidence.observation;
  const result = await readFieldProgramme(ctx,fieldProgrammeRead.parse(input));
  expect(result.status).toBe('OPEN');
  expect(result.fieldMeasurement).toBeNull();
});
