import { expect, it, vi } from 'vitest';
import { MandateV1 } from "../../packages/shared-types/src/mandate-v1";
import { settlementDuties } from "../../packages/orchestration/src/mandate-settlement";
import { programmeMeasures, readMissionStatement, statementSlot } from "../../packages/orchestration/src/mandate-measures";
import { economicHash } from '../../packages/epistemic-runtime/src/economic-attribution';
import {
  closeKey, bankClose, financeClose, controlTraceKey, programmeIntent, programmeFundingClaims, treasuryEarmarkKey,  programmeRoles,
  type FinanceClose, type ProgrammePlan,
} from '../../packages/epistemic-runtime/src/field-programme';
import {
  fieldAllocationClose, fieldDestinationClose, fieldCloseKey, fieldEnrollmentClaim, fieldUnitClaim, fieldUnitClaimKey, type AssessedFieldEvidence, type FieldEnrollment,
} from '../../packages/epistemic-runtime/src/field-programme-evidence';
import {
  ceilingDigests, ceilingEvidence, studyBasis, studySlot, realizationCustody, realizedLedger,
  checkEconomicCeiling, completeAssignment, assignmentRoster, reviewExit, compareFinanceService,
} from '../../packages/epistemic-runtime/src/realized-economics';
import type { EconomicRef } from '../../packages/shared-types/src/economic-attribution';
import type { FieldTestMandate } from '../../packages/shared-types/src/field-test-attribution';
import { financeScopeDigest, readFinanceOperatingCut, fieldProgrammeRead, readFieldProgramme, readPurchasingTrace } from '../../packages/private-equity/src/enterprise-field-programme';
import type { PeMutationContext } from '../../packages/private-equity/src/types';

const { findRecord, history, signedSources, supplier } = vi.hoisted(() => ({
  findRecord: vi.fn(), history: vi.fn(), signedSources: vi.fn(), supplier:vi.fn(),
}));
vi.mock('../../packages/private-equity/src/enterprise-supplier-credit-posting',()=>({readProtectedFieldSupplierPosting:supplier}));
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
const terms={unitId:'unit-a',contractId:'supply',category:'cartons',termsRevision:'signed-17',
  switchOn:'2024-01-01',exclusions:'rush orders',projectedUnits:'1000000',priorUnitMinor:'1000',contractedUnitMinor:'400'};
function scenario(buying=false) {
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
  const sources = new Map<string, { ref: EconomicRef; claim: unknown; at: string; operating?:unknown; annualRevenue?:unknown }>();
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
  plan.funding = {
    treasuryApprovalRef:ref('TREASURY_SOURCE','authorization'),
    reservationRef:ref('TREASURY_SOURCE',treasuryEarmarkKey(mandate.reportingEntityId,'account','17')),
    validFromAt:from,validUntilAt:untilExclusive,fundedExposureMinor:'10',
    source:{accountId:'account',revision:'17',asOf:registeredAt,unrestrictedMinor:'150',heldMinor:'36',dueNowMinor:'3'},
  };
  if (buying) {
    cases[0]!.opportunityDigest=economicHash(terms);
    mandate.priceLeakagePilot!.eligibleLines[0]!.supplierCredit={workId:cases[0]!.workId,contractId:'supply',
      servicePeriodStart:'2024-01-01',servicePeriodEndExclusive:'2024-01-02'};
    plan.grossDeploymentLimitMinor='50000000';
  }
  const treasury = programmeFundingClaims(ctx.auth.tenantId,mandate,mandateRef,plan);
  put(plan.funding.treasuryApprovalRef,treasury.approval);
  put(plan.funding.reservationRef,treasury.reservation);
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
    fieldAttributionLedger:{claimCurrent:true,completeCosts:true,attributableNetProfitAfterCosts:{lower:'1000000000000',upper:'1000000000000'}} };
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
      evidence:known.map(row=>({ref:row.ref,tenantId:ctx.auth.tenantId,sourceOrigin:'FIELD',status:'RESOLVED_AUTHENTICATED',signatureVerified:true,independent:true,
        protectedReceiptRef:row.ref,knowledgeAt:row.at,protectionDomain:'REVIEWED_PROTECTED_DOMAIN'})),
      readbacks:new Map(known.map(row=>[row.ref.id,{receipt:{principalId:issuers.get(row.ref.owner)},
        reference:{content:{claim:row.claim,sourceOrigin:'FIELD',operating:row.operating,annualRevenue:row.annualRevenue}}}])),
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
  const controlRows = [{eventId:'collected', at:effectAt, kind:'OPERATING', amountMinor:'0'}];
  const comparisonBasis = { ...binding, entityId:mandate.reportingEntityId, currency:'USD',
    eligiblePopulationRef:mandate.eligiblePopulationRef, inferencePolicyDigest:plan.inferencePolicyDigest };
  const cashBaseline = put(ref('CONTROL_SOURCE',closeKey(registrationRef,assessmentRef,'cashBaseline')), {
    ...comparisonBasis, schema:'finnor.field-programme-cash-baseline.v1', controlCashRecordsDigest:digest('counterfactual'),
    completeMaterialCashCoverage:true, events:controlRows,
  },knowledgeAt);
  const cashAttribution = put(ref('INDEPENDENT_VALUER',closeKey(registrationRef,assessmentRef,'cashAttribution')), {
    ...comparisonBasis, schema:'finnor.field-programme-cash-attribution.v1', financeRef:finance, baselineRef:cashBaseline,
    independentlyAcceptedFixedCounterfactual:true,
  },knowledgeAt);
  const input = { registrationId:registrationRef.id,assessmentId:assessmentRef.id,
    sources:{bank,finance,cashBaseline,cashAttribution,field:{destination,allocation}} };
  return {ctx,input,comparison,reconciliation,currentHistory,controlRows,evidence,sources,plan,treasury,mandate,registrationRef,assessmentRef,
    put,mandateRef,registeredAt,from,untilExclusive,knowledgeAt,effectAt,scopeRef};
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

it('exposes only the independently reserved historical headroom, without new spending authority', async () => {
  const {ctx,input} = scenario();
  expect(await readFieldProgramme(ctx,input)).toMatchObject({
    treasury:{remainingAtReservationMinor:'1',currentAvailability:'REQUIRES_FRESH_OWNER_READ'},
    executionAuthorityGranted:false,
  });
});

it.each(['account','revision','hold','due','dates','amount','issuer','other mandate','tardy'] as const)(
  'rejects unbacked or substituted Treasury evidence for %s', async kind => {
    const {ctx,input,sources,plan,treasury} = scenario();
    const funding = plan.funding!;
    switch(kind) {
      case 'account': funding.source.accountId='other'; break;
      case 'revision': funding.source.revision='18'; break;
      case 'hold': funding.source.heldMinor='38'; break;
      case 'due': funding.source.dueNowMinor='5'; break;
      case 'dates': funding.validUntilAt=instant(tail-1); break;
      case 'amount': funding.fundedExposureMinor='9'; break;
      case 'issuer': funding.reservationRef.owner='FINANCIAL_SOURCE'; break;
      case 'other mandate': treasury.reservation.mandateRef=ref('S7','foreign'); break;
      case 'tardy': sources.get(funding.reservationRef.id)!.at=instant(start); break;
    }
    await expect(readFieldProgramme(ctx,input)).rejects.toThrow(/TREASURY_FUNDING/);
  });

// Fabricated owner records, including the positive branch, for contract tests
// only. The signed S7 runner independently checks the disposable authority.
function matched(change?:(ledger:ReturnType<typeof realizedLedger.parse>)=>void, refund:boolean | "in-period"=false, buying=false) {
  const seed=scenario(buying);
  const {ctx,input,comparison,reconciliation,evidence,sources,plan,mandate,registrationRef,assessmentRef,
    put,mandateRef,registeredAt,from,untilExclusive,knowledgeAt,effectAt,scopeRef}=seed;
  const candidate=buying?'480000000':'10000000000000000', v5='100000000000000';
  const ceiling=ceilingEvidence.parse({
    schema:'finnor.economic-ceiling.v1',basisDigest:digest('placeholder'),coverage:'COMPLETE',
    interactionScopeDigest:digest('interactions'),allLegalCombinationsCovered:true,droppedConstraints:['integrality'],
    resources:[{id:'funds',capacity:'1'}],inventory:[{
      id:'opportunity',channel:'OPERATIONS',from,untilExclusive:mandate.periodEndAt,maxEligibleUnits:'1',
      grossUpperMinor:'20000000000000001',minimumCostsMinor:'0',ownerNumerator:'1',ownerDenominator:'2',
      minimumUse:[{resourceId:'funds',amount:'1'}],
    }],
  });
  Object.assign(plan.headroom!,ceilingDigests(ceiling));
  plan.headroom!.opportunities[0]!.netProfitUpperPerUnitMinor='10000000000000001';
  put(plan.field!.allocationApprovalRef,fieldEnrollmentClaim(ctx.auth.tenantId,mandateRef,plan));
  const basisDigest=studyBasis(ctx.auth.tenantId,mandateRef,plan);
  ceiling.basisDigest=basisDigest;
  const roster=assignmentRoster.parse({schema:'finnor.matched-economic-roster.v1',basisDigest,assignedAt:registeredAt,
    externalPopulationDigest:digest('external'),interferenceBoundaryDigest:digest('clusters'),noCrossClusterSpillovers:true,
    v5StackDigest:digest('live-control'),matches:[{candidateId:'treated',noProductId:'holdout',v5UnitId:'v5',v5ClusterId:'x'}]});
  plan.study={rosterRef:put(ref('CONTROL_SOURCE','roster'),roster),ceilingRef:put(ref('INDEPENDENT_VALUER','ceiling'),ceiling)};
  const claim=(source:EconomicRef)=>sources.get(source.id)!.claim;
  const {finance,bank,field}=input.sources;
  const originalBank=bankClose.parse(claim(bank)), originalFinance=financeClose.parse(claim(finance));
  const destination=fieldDestinationClose.parse(claim(field.destination));
  const allocation=fieldAllocationClose.parse(claim(field.allocation));
  const controllerRef=ref('FINANCIAL_SOURCE',studySlot(registrationRef,assessmentRef,'controller'));
  const treasuryRef=ref('TREASURY_SOURCE',studySlot(registrationRef,assessmentRef,'treasury'));
  const controlRef=ref('CONTROL_SOURCE',studySlot(registrationRef,assessmentRef,'control'));
  const evaluatorRef=ref('INDEPENDENT_VALUER',studySlot(registrationRef,assessmentRef,'evaluator'));
  const book=(arm:string,amount:string)=>{
    const primary=structuredClone(originalBank), ledger=structuredClone(originalFinance);
    if (arm!=='CANDIDATE') {
      primary.fundedAccountsDigest=digest(arm);
      ledger.bankRef=treasuryRef;
    }
    ledger.events[0]!.amountMinor=amount;
    for (const check of primary.checkpoints) check.unrestrictedMinor=String(100n+BigInt(amount));
    primary.checkpoints[0]!.movement!.actualMinor=amount;
    primary.checkpoints[0]!.movement!.bankEntryId=amount==='0'?null:arm+'-bank-id';
    return {primary,ledger};
  };
  const c=book('CANDIDATE',candidate),n=book('NO_PRODUCT','0'),x=book('V5',v5);
  put(finance,c.ledger,knowledgeAt);
  put(bank,c.primary,knowledgeAt);
  const cutDigest=economicHash([ctx.auth.tenantId,mandateRef,registrationRef,assessmentRef,plan,bank,finance]);
  const delivery={effectId:'effect',reservationId:'reserve',attemptId:'attempt',authorityDigest:scopeRef.contentDigest,
    evidenceDigest:digest('source'),historicalVoteDigest:digest('vote'),budgetRemainingMinor:'0',
    deadline:instant(start+day),deliveredAt:effectAt,reservedAt:from,committedAt:effectAt,
    posting:{lineId:'posted',canonicalId:'entry',earnedAt:effectAt,amountMinor:candidate,collectionId:'collected',reversal:null}};
  const common={entityId:mandate.reportingEntityId,currency:'USD',liabilityMinor:'0',costs:[]};
  const ledger=realizedLedger.parse({schema:'finnor.realized-ledger.v1',cutDigest,
    costsAndLossesComplete:true,noOtherBeneficiaryClaim:true,units:[
      {...common,unitId:'unit-a',arm:'CANDIDATE',clusterId:'cluster-a',disposition:'DELIVERED',
        receiptDigest:destination.cases[0]!.outcomeDigest,delivery},
      {...common,unitId:'unit-b',arm:'NO_PRODUCT',clusterId:'cluster-b',disposition:'NONADOPTED',
        receiptDigest:destination.cases[1]!.outcomeDigest,delivery:null},
      {...common,unitId:'v5',arm:'V5',clusterId:'x',disposition:'DELIVERED',receiptDigest:digest('v5-receipt'),
        delivery:{...delivery,effectId:'x-effect',reservationId:'x-reserve',attemptId:'x-attempt',
          posting:{...delivery.posting,amountMinor:v5,lineId:'x-line',canonicalId:'x-entry'}}},
    ]});
  if (refund) {
    const inPeriod = refund === "in-period";
    const correctedAt=instant(end + (inPeriod ? -4 : 1)), refundAt=instant(end + (inPeriod ? -2 : 2));
    seed.controlRows.push({eventId:'refund', at:refundAt, kind:'OPERATING', amountMinor:'0'});
    const target=ledger.units[0]!, original=target.delivery!.posting!;
    original.reversal={lineId:'reverse',canonicalId:'negative',correctedAt,refundId:'refund'};
    target.disposition='REVERSED';
    evidence.outcomes[0]!.status='REVERSED';
    evidence.outcomes[0]!.observedAt=correctedAt;
    const receipt=destination.cases[0]!;
    receipt.disposition='REVERSED';
    receipt.recordedAt=correctedAt;
    receipt.outcomeDigest=target.receiptDigest=economicHash(evidence.outcomes[0]);
    const balance=c.primary.checkpoints.at(-1)!;
    const offset = inPeriod ? -2 : -1;
    c.ledger.events.splice(offset,0,{...c.ledger.events[0]!,id:'refund',at:refundAt,amountMinor:'-'+candidate,
      capitalDeployedMinor:candidate});
    for (const close of c.primary.checkpoints.slice(offset)) close.unrestrictedMinor='100';
    c.primary.checkpoints.splice(offset,0,{...balance,eventId:'refund',at:refundAt,
      movement:{kind:'OPERATING',actualMinor:'-'+candidate,bankEntryId:'refund-proof'}});
  }
  const receiptDigest='sha256:'+digest('signed'), workId=plan.field!.cases[0]!.workId;
  const volumeRef=ref('DESTINATION_SOURCE','purchase-volume:'+economicHash([registrationRef,assessmentRef,'unit-a']));
  const volume={workId,effectId:id(81),entityId:'test-entity',contractId:'supply',unitId:'unit-a',
    termsDigest:economicHash(terms),from:'2024-01-01',untilExclusive:'2024-01-02',receivedUnits:'850000',excludedUnits:'50000'};
  if (buying) {
    put(volumeRef,volume,knowledgeAt);
    const target=ledger.units[0]!, d=target.delivery!;
    evidence.outcomes[0]!.providerKey=destination.cases[0]!.performed!.effectId=
      allocation.reservations[0]!.effectId=d.effectId=id(81);
    destination.cases[0]!.outcomeDigest=target.receiptDigest=economicHash(evidence.outcomes[0]);
    evidence.supplierPostings=[{id:'signed-credit',workId,effectId:d.effectId,receiptDigest}];
    supplier.mockResolvedValue({originalWorkId:workId,mandateRef,interventionId:'treated',effectId:d.effectId,
      reservationId:'reserve',settlementReceiptDigest:receiptDigest,sourceVersionId:'version',decisionDigest:'decision',
      entityId:'test-entity',currency:'USD',journalLineId:'entry',accrualAt:effectAt,periodCloseAt:mandate.periodEndAt,
      financeSourceRef:finance,claimBindingRef:finance,grossCreditMinor:candidate,currentDestination:{
        attemptId:'attempt',historicalVoteId:'vote',packetRevision:'packet',materialEventId:'event',readbackDigest:'proof'}});
    d.evidenceDigest=economicHash(['version','decision',receiptDigest,'event','proof']);
    d.historicalVoteDigest=economicHash(['vote','packet']);
    const charges=[['IMPLEMENTATION','30000000'],['HARM','20000000'],['OPPORTUNITY','10000000']] as const;
    for (const [i,[kind,amountMinor]] of charges.entries()) {
      const incurredAt=instant(start+10+i), paid=kind!=='OPPORTUNITY';
      target.costs.push({kind,canonicalId:kind,amountMinor,incurredAt,paymentId:paid?kind:null,
        displacedUnitId:paid?null:'displaced-order'});
      c.ledger.fieldCosts!.entries.push({canonicalId:kind,caseId:'treated',phase:'OPERATING',incurredAt,
        chargeMinor:amountMinor,recognizedLineId:null,payableAtTailMinor:'0',displacedUnitId:paid?undefined:'displaced-order',
        payments:paid?[{eventId:kind,amountMinor}]:[]});
      if (!paid) continue;
      seed.controlRows.push({eventId:kind, at:incurredAt, kind:'OPERATING', amountMinor:'0'});
      c.ledger.events.splice(i+1,0,{...c.ledger.events[0]!,id:kind,at:incurredAt,amountMinor:'-'+amountMinor,
        capitalDeployedMinor:amountMinor});
      c.primary.checkpoints.splice(i+1,0,{...c.primary.checkpoints[i]!,eventId:kind,at:incurredAt,
        movement:{kind:'OPERATING',actualMinor:'-'+amountMinor,bankEntryId:'bank-'+kind}});
    }
    c.primary.checkpoints[1]!.unrestrictedMinor='450000100';
    for(const b of c.primary.checkpoints.slice(2)) b.unrestrictedMinor='430000100';
  }
  change?.(ledger);
  const ledgerDigest=economicHash(ledger), custody=realizationCustody(ledger.units);
  put(field.destination,{...destination,realizationCustodyDigest:custody},knowledgeAt);
  put(field.allocation,{...allocation,realizationCustodyDigest:custody},knowledgeAt);
  reconciliation.fieldAttributionLedger.attributableNetProfitAfterCosts.lower=String(BigInt(candidate)/100n);
  const dollars=reconciliation.fieldAttributionLedger.attributableNetProfitAfterCosts.lower;
  reconciliation.fieldAttributionLedger.attributableNetProfitAfterCosts.upper=dollars;
  evidence.realizedLines=[{lineId:'posted',canonicalObjectId:'entry',interventionId:'treated',
    reportingEntityId:mandate.reportingEntityId,currency:'USD',accrualAt:effectAt,periodCloseAt:mandate.periodEndAt,
    recognitionClass:'REALIZED_OPERATING_REVENUE',amount:{lower:dollars,upper:dollars},costCategory:null,sourceRef:finance,
    controllerSignoffRef:finance,supersedesLineId:null,
    priceLeakageBasis:{kind:'POSTING',destinationRef:mandate.priceLeakagePilot!.ledgerDestinationRef,reversesLineId:null}}];
  if (buying) {
    const line=evidence.realizedLines[0]!;
    line.recognitionClass='REALIZED_EXPENSE_REDUCTION';
    line.priceLeakageBasis!.supplierCredit={effectId:id(81),receiptDigest,claimBindingRef:finance};
  }
  if (refund) {
    reconciliation.fieldAttributionLedger.attributableNetProfitAfterCosts={ lower:'0', upper:'0' };
    evidence.realizedLines.push({...evidence.realizedLines[0]!,lineId:'reverse',canonicalObjectId:'negative',
      periodCloseAt:instant(end+1),amount:{lower:'-'+dollars,upper:'-'+dollars},
      priceLeakageBasis:{kind:'REVERSAL',destinationRef:mandate.priceLeakagePilot!.ledgerDestinationRef,reversesLineId:'posted'}});
  }
  const finding={schema:'finnor.economic-inference.v1',cutDigest,ledgerDigest,controlRef,treasuryRef,controllerRef,
    inferencePolicyDigest:plan.inferencePolicyDigest,interferenceBoundaryDigest:roster.interferenceBoundaryDigest,
    fullAssignedPopulation:true,unresolvedInterference:false,
    candidateProfitErrorMinor:'0',v5ProfitErrorMinor:'0',candidateCashErrorMinor:'0',v5CashErrorMinor:'0'};
  const economics={
    controller:put(controllerRef,{ledger,financeRef:finance,V5:x.ledger,NO_PRODUCT:n.ledger},knowledgeAt),
    treasury:put(treasuryRef,{schema:'finnor.matched-treasury-close.v1',cutDigest,ledgerDigest,
      reservationRef:plan.funding!.reservationRef,bankRef:bank,coverageThroughTail:true,V5:x.primary,NO_PRODUCT:n.primary},knowledgeAt),
    control:put(controlRef,{schema:'finnor.qualified-v5-economic-control.v1',cutDigest,ledgerDigest,
      stackDigest:roster.v5StackDigest,independentCampaignDigest:digest('campaign'),liveFullV5:true,
      sameTechniquesAvailable:true,inheritedGatesPassed:true,allocationAndDestinationReceiptsDigest:custody},knowledgeAt),
    evaluator:put(evaluatorRef,finding,knowledgeAt),
  };
  const query=()=>fieldProgrammeRead.parse({...input,sources:{...input.sources,economics,comparison}});
  const read=()=>readFieldProgramme(ctx,query());
  return {...seed,read,query,economics,roster,ceiling,finding,ledger,x,n,volumeRef,volume};
}

it('traces a $6m proposal to one credit, book, service loss, displaced order and separate cash',async()=>{
  const f=matched(undefined,false,true);
  const trace=()=>readPurchasingTrace(f.ctx,f.query(),terms,f.volumeRef);
  const gate = await f.read();
  expect(gate.realizedEconomics.status).toBe('BELOW_THRESHOLD');
  const programme = { registration: f.registrationRef, assessment: f.assessmentRef,
    sources: f.query().sources as Parameters<typeof programmeMeasures>[1]["sources"] };
  const period = { startAt: f.mandate.periodStartAt, endAt: f.mandate.periodEndAt };
  // Collected cash is gross receipts net of refunds. The native cash delta
  // below also deducts costs. Neither is additional net profit.
  const measures = programmeMeasures(gate, programme, f.mandateRef, period);
  expect(measures).toEqual({ programme, postings: { lower: '4800000', upper: '4800000' },
    collectedCash: { lower: '4800000', upper: '4800000' }, incrementalCash: { lower: '4300000', upper: '4300000' },
    minimumUnrestrictedCash: '1', programmeProfitLower: '4200000', lifecycleCashLower: '4300000' });
  const mission = { wording: "Verify cash received and protect liquidity.", intent: { target: "3500000" },
    basis: { liquidityFloor: "1" } } as unknown as Parameters<typeof settlementDuties>[0];
  expect(settlementDuties(mission, undefined, measures!)).toEqual([]);
  expect(settlementDuties({ ...mission, basis: { ...mission.basis!, liquidityFloor: "1.01" } }, undefined, measures!))
    .toEqual([expect.stringMatching(/cash floor breach/)]);
  expect(settlementDuties(mission, undefined, { collectedCash: measures!.collectedCash }))
    .toEqual([expect.stringMatching(/cash collections/), expect.stringMatching(/unrestricted cash/)]);
  expect(programmeMeasures(gate, { ...programme, assessment: f.registrationRef }, f.mandateRef, period)).toBeNull();
  expect(programmeMeasures({ ...gate, sourceClass: 'NON_FIELD_SHADOW' }, programme, f.mandateRef, period)).toBeNull();
  const invalid = structuredClone(gate);
  invalid.fieldMeasurement!.lifecycleCash.dated!.find(e=>e.eventId==='collected')!.actualMinor='1';
  expect(programmeMeasures(invalid,programme,f.mandateRef,period)).toBeNull();
  const double = structuredClone(gate);
  double.fieldMeasurement!.lifecycleCash.dated![1]!.eventId=double.fieldMeasurement!.lifecycleCash.dated![0]!.eventId;
  expect(programmeMeasures(double,programme,f.mandateRef,period)).toBeNull();
  const replay = structuredClone(gate);
  replay.realizedEconomics.measurement!.history.push(replay.realizedEconomics.measurement!.history[0]!);
  expect(programmeMeasures(replay, programme, f.mandateRef, period)).toBeNull();
  expect(await trace()).toMatchObject({projectedMinor:'600000000',matchedUnits:'800000',grossMinor:'480000000',
    bookCloseAt:instant(end),additionalAttributionMinor:'0',history:{recognizedMinor:'480000000',netMinor:'420000000',
      cashMinor:'430000000',collectedAt:f.effectAt,liabilityMinor:'0'}});
  expect(await readPurchasingTrace(f.ctx,f.query(),{...terms,termsRevision:'amended'},f.volumeRef)).toBeNull();
  f.sources.delete(f.volumeRef.id);
  expect(await trace()).toBeNull();
  for(const delta of [{effectId:id(82)},{entityId:'fund'},{excludedUnits:'0'},{untilExclusive:'2024-01-03'}]) {
    f.put(f.volumeRef,{...f.volume,...delta},f.knowledgeAt);
    expect(await trace()).toBeNull();
  }
  f.put(f.volumeRef,f.volume,f.registeredAt);
  expect(await trace()).toBeNull();
  f.put(f.volumeRef,f.volume,f.knowledgeAt);
  f.evidence.supplierPostings.push({...f.evidence.supplierPostings[0]!});
  expect(await trace()).toBeNull();
  f.evidence.supplierPostings.pop();
  f.evidence.realizedLines![0]!.canonicalObjectId='second-invoice';
  expect(await trace()).toBeNull();
});

const decision={
  decisionId:'ic',entityId:'test-entity',currency:'USD',embeddedOrigin:'opportunity',
  asOf:instant(end+day),expiresAt:instant(end+4*day),nextCloseAt:instant(end+366*day),
  tailEndExclusiveAt:instant(end+370*day),approvedMarkRef:'approved',lpStatementRef:'published',
  executableBid:true,conflictCleared:true,newCapitalMinor:'1200000000',hurdleBps:'1500',
  sell:{enterpriseMinor:'30000000000',debtMinor:'8000000000',saleCostsMinor:'500000000'},
  hold:{enterpriseMinor:'31500000000',debtMinor:'5400000000',saleCostsMinor:'600000000'},
  interests:[{vehicleId:'fund',kind:'FUND',shareBps:'10000',capitalMinor:'1200000000',feeMinor:'0'}],
  alternative:{assetId:'different-company',capitalMinor:'22700000000',yearEndNetMinor:'26000000000',available:true},
};
const correction={decisionId:'ic',entityId:'test-entity',obligationId:'payables',amountMinor:'600000000',
  knownAt:instant(end+2*day),route:'WORKING_CAPITAL'};
async function purchased() {
  const f=matched(undefined,false,true);
  return (await readPurchasingTrace(f.ctx,f.query(),terms,f.volumeRef))!;
}
it('preserves the single-owner decision cut and challenges capital, bid and the AP correction once',async()=>{
  const trace=await purchased();
  const compare=(plan=decision)=>reviewExit(trace,plan,[],decision.asOf);
  expect(compare()).toMatchObject({choice:'SELL',sellMinor:'21500000000',holdMinor:'25500000000',
    holdPresentMinor:'20973913043',requiredProceedsMinor:'26105000000',requiredEnterpriseMinor:'32105000000',
    collections:null,recognizedProfit:null});
  expect(compare({...decision,hold:{...decision.hold,enterpriseMinor:'32200000000'}})?.choice).toBe('HOLD');
  expect(compare({...decision,alternative:{...decision.alternative,yearEndNetMinor:'27000000000'}})?.choice).toBe('REINVEST');
  expect(compare({...decision,executableBid:false})?.choice).toBe('REOPEN');
  expect(compare({...decision,conflictCleared:false})?.choice).toBe('REOPEN');
  expect(compare({...decision,alternative:{...decision.alternative,assetId:'test-entity'}})).toBeNull();
  expect(reviewExit(trace,decision,[correction],decision.asOf)).toBeNull();
  for(const route of ['WORKING_CAPITAL','NORMALIZED_DEBT']) {
    expect(reviewExit(trace,decision,[{...correction,route}],correction.knownAt)).toMatchObject({
      holdMinor:'24900000000',holdPresentMinor:'20452173913',requiredEnterpriseMinor:'32705000000',
      markReviewRef:'approved',lpReviewRef:'published',additionalOperatingCreditMinor:'0'});
  }
  expect(()=>reviewExit(trace,decision,[correction,correction],correction.knownAt)).toThrow();
});

it('reconciles a later sale to separate owner books, contributions and bank deposits without rescoring the choice',async()=>{
  const trace=await purchased(), throughExclusive=decision.tailEndExclusiveAt;
  const plan={...decision,interests:[{...decision.interests[0],shareBps:'7500',feeMinor:'100000000'},
    {vehicleId:'side',kind:'CO_INVEST',shareBps:'2500',capitalMinor:'0',feeMinor:'0'}]};
  const book={saleId:'close',decisionId:'ic',entityId:'test-entity',currency:'USD',bookedAt:decision.nextCloseAt,
    throughExclusive,actual:{...decision.hold,enterpriseMinor:'33600000000'},adjustmentId:'payables',
    workingCapitalMinor:'600000000',entries:[
      {vehicleId:'side',journalId:'side-book',netMinor:'6750000000',openLiabilityMinor:'0'},
      {vehicleId:'fund',journalId:'fund-book',netMinor:'20150000000',openLiabilityMinor:'0'}]};
  const bank={saleId:'close',currency:'USD',throughExclusive,
    contributions:[{vehicleId:'fund',at:decision.asOf,bankEntryId:'out',amountMinor:'1200000000'}],deposits:[
      {vehicleId:'fund',journalId:'fund-book',bankEntryId:'in',at:instant(end+367*day),amountMinor:'20150000000'},
      {vehicleId:'side',journalId:'side-book',bankEntryId:'other',at:instant(end+369*day),amountMinor:'6750000000'}]};
  const read=()=>reviewExit(trace,plan,[correction],throughExclusive,book,bank);
  expect(reviewExit(trace,plan,[correction],correction.knownAt)?.choice).toBe('REOPEN');
  expect(read()).toMatchObject({choice:'REOPEN',holdMinor:'24900000000',collections:[
    {vehicleId:'fund',netOfNewCapitalMinor:'18950000000'},{vehicleId:'side',netOfNewCapitalMinor:'6750000000'}]});
  for (const mismatch of [
    {...book,entityId:'fund'}, {...book,actual:{...book.actual,debtMinor:'6000000000'}},
    {...book,entries:book.entries.map(e=>({...e,openLiabilityMinor:'1'}))},
    {...book,entries:book.entries.map(e=>({...e,journalId:'entry'}))},
  ]) expect(reviewExit(trace,plan,[correction],throughExclusive,mismatch,bank)?.collections).toBeNull();
  for(const mismatch of [
    {...bank,contributions:[]},{...bank,deposits:bank.deposits.slice(1)},
    {...bank,deposits:bank.deposits.map(d=>({...d,vehicleId:'fund'}))},
    {...bank,deposits:bank.deposits.map(d=>({...d,at:throughExclusive}))},
    {...bank,deposits:bank.deposits.map(d=>({...d,bankEntryId:'in'}))},
  ]) expect(reviewExit(trace,plan,[correction],throughExclusive,book,mismatch)?.collections).toBeNull();
});

it('keeps the fixed finance denominator and the unready tail separate from economics',async()=>{
  const f=matched(), m=(await f.read()).realizedEconomics.measurement!;
  const service=(unit:number,lag:number)=>{
    const row=f.ledger.units[unit]!;
    return {ledgerDigest:f.finding.ledgerDigest,reviewPolicyDigest:digest('obligations'),capacityMinutes:'60',
      untilExclusive:f.untilExclusive,records:[{receiptDigest:row.receiptDigest,verifiedAt:f.effectAt,
        readyAt:instant(Date.parse(f.effectAt)+lag),journalId:row.delivery!.posting!.canonicalId,reviewRef:'review-'+unit}]};
  };
  const c=service(0,10),x=service(2,1000);
  expect(compareFinanceService(m,c,x)).toMatchObject({trial:{eligible:1,reconciled:1,p95Ms:10},
    baseline:{eligible:1,reconciled:1,p95Ms:1000},receipts100x:false,latency100x:true});
  expect(compareFinanceService(m,service(0,11),x)?.latency100x).toBe(false);
  for(const bad of [null,{...x,records:[]},{...x,records:x.records.concat(x.records)},
    {...x,capacityMinutes:'61'},{...x,reviewPolicyDigest:digest('less review')}])
    expect(compareFinanceService(m,c,bad)).toBeNull();
  const late={...c,records:[{...c.records[0],readyAt:null,reviewRef:null,journalId:null}]};
  expect(compareFinanceService(m,late,x)).toMatchObject({trial:{eligible:1,pending:1,p95Ms:null},latency100x:false});
});

it('retains the V5 screen but refuses to score incomplete or unqualified arms',async()=>{
  const base=scenario();
  const result=await readFieldProgramme(base.ctx,base.input);
  expect(result.realizedEconomics).toMatchObject({status:'UNSCORED',measurement:null,ceiling:null});
  const test=matched();
  test.sources.delete(test.economics.control.id);
  expect((await test.read()).realizedEconomics).toMatchObject({status:'UNSCORED',measurement:null});
});
it('checks both exact thresholds against a complete synthetic triplet without granting authority',async()=>{
  const test=matched();
  const decision=await test.read();
  expect(decision.realizedEconomics).toMatchObject({status:'PASSED_ECONOMIC_SCREEN',reasons:[],releaseAuthorityGranted:false,
    measurement:{candidateLowerMinor:'10000000000000000',cashRequiredMinor:'10000000000000000',
      v5UpperMinor:'100000000000000',profitRequiredMinor:'10000000000000000'}});
  test.finding.v5ProfitErrorMinor='1';
  expect((await test.read()).realizedEconomics.status).toBe('UNSCORED');
  test.finding.v5ProfitErrorMinor='0';
  test.finding.candidateCashErrorMinor='1';
  expect((await test.read()).realizedEconomics).toMatchObject({status:'BELOW_THRESHOLD',reasons:['FIXED_TAIL_CASH_THRESHOLD_MISSED']});
  test.finding.candidateCashErrorMinor='0';
  test.finding.candidateProfitErrorMinor='1';
  expect((await test.read()).realizedEconomics).toMatchObject({status:'BELOW_THRESHOLD',reasons:['FIRST_YEAR_PROFIT_THRESHOLD_MISSED']});
});

it.each(['other entity','copy','same amount','unearned','missing cash','tail reversal','unpaid','missing loser','budget','attempt'] as const)(
  'refuses even jointly endorsed receipts with %s',async kind=>{
    const fixture=matched(({units})=>{
      const a=units[0]!,x=units[2]!,d=a.delivery!,line=d.posting!;
      switch (kind) {
        case 'other entity': a.entityId='foreign';break;
        case 'copy': x.delivery!.effectId=d.effectId;break;
        case 'same amount': units.push({...a,unitId:'alias',receiptDigest:digest('new-id')});break;
        case 'unearned': line.earnedAt=instant(start);break;
        case 'missing cash': line.collectionId=null;break;
        case 'tail reversal': line.reversal={correctedAt:instant(end+1),refundId:'absent',lineId:'r',canonicalId:'r'};break;
        case 'unpaid': a.liabilityMinor='1';break;
        case 'missing loser':units.splice(1,1);break;
        case 'budget': d.reservationId='other';break;
        case 'attempt':x.delivery!.attemptId=d.attemptId;break;
      }
    });
    expect((await fixture.read()).realizedEconomics).toMatchObject({status:'UNSCORED',measurement:null});
  });

it('rejects a Treasury approval signed one microsecond after the earmark',async()=>{
  const {plan,ctx,input,sources,registeredAt}=scenario();
  sources.get(plan.funding!.treasuryApprovalRef.id)!.at=registeredAt.replace('.000Z','.000001Z');
  await expect(readFieldProgramme(ctx,input)).rejects.toThrow('FIELD_PROGRAMME_TREASURY_FUNDING_UNVERIFIED');
});

it.each(['forecast','exit','destination','book date','late book','foreign issuer','budget'] as const)(
  'holds the matched read on contradictory %s evidence',async kind=>{
    const fixture=matched(({units})=>{
      if (kind==='budget') units[0]!.delivery!.budgetRemainingMinor='11';
    });
    const line=fixture.evidence.realizedLines![0]!;
    switch (kind) {
      case 'forecast': line.recognitionClass='PROJECTED_MARGIN'; break;
      case 'exit': line.recognitionClass='REALIZED_EXIT_EFFECT'; break;
      case 'destination': line.priceLeakageBasis!.destinationRef=ref('FINANCIAL_SOURCE','different'); break;
      case 'book date': line.periodCloseAt=instant(start); break;
      case 'late book': line.periodCloseAt=instant(tail); break;
      case 'foreign issuer': line.sourceRef=ref('CONTROL_SOURCE','book'); break;
    }
    const result=await fixture.read();
    expect(result.realizedEconomics.measurement).toBeNull();
  });

it('uses independent ownership, capacities and roster, keeping missing interactions or coverage unknown',async()=>{
  const {plan,mandate,roster,ceiling,read}=matched();
  expect(checkEconomicCeiling(mandate,plan,ceiling)?.upperMinor).toBe('10000000000000001');
  expect(checkEconomicCeiling(mandate,plan,{...ceiling,inventory:[]})).toBeNull();
  expect(checkEconomicCeiling(mandate,plan,{...ceiling,allLegalCombinationsCovered:false})).toBeNull();
  ceiling.coverage='UNKNOWN';
  expect((await read()).realizedEconomics).toMatchObject({status:'UNSCORED',measurement:null,ceiling:null});
  roster.matches[0]!.v5ClusterId='cluster-a';
  expect(completeAssignment(mandate,plan,roster)).toBe(false);
  await expect(read()).rejects.toThrow(/MATCHED_ASSIGNMENT_INVALID/);
});

it("distinguishes independently matched zero cash from both a missing bank record and positive collection", async () => {
  const f = matched(undefined, "in-period");
  const gate = await f.read();
  const programme = { registration: f.registrationRef, assessment: f.assessmentRef,
    sources: f.query().sources as Parameters<typeof programmeMeasures>[1]["sources"] };
  const period = { startAt: f.mandate.periodStartAt, endAt: f.mandate.periodEndAt };
  const measures = programmeMeasures(gate, programme, f.mandateRef, period);
  expect(measures, JSON.stringify(gate.realizedEconomics.reasons)).toMatchObject({
    programmeProfitLower: "0", collectedCash: { lower: "0", upper: "0" }, incrementalCash: { lower: "0", upper: "0" },
  });
  const mission = { wording: "Report cash collections.", intent: {} } as Parameters<typeof settlementDuties>[0];
  expect(settlementDuties(mission, undefined, measures!)).not.toContainEqual(expect.stringMatching(/cash collections/));
  expect(settlementDuties(mission)).toContainEqual(expect.stringMatching(/cash collections/));
  expect(settlementDuties({ ...mission, wording: "Collect positive cash." }, undefined, measures!))
    .toContain("positive collections after ledger refunds");
});

it('restates profit on the original books and cash only on the actual refund date',async()=>{
  const fixture=matched(undefined,true);
  const gate = await fixture.read();
  const result = gate.realizedEconomics;
  const programme = { registration: fixture.registrationRef, assessment: fixture.assessmentRef,
    sources: fixture.query().sources as Parameters<typeof programmeMeasures>[1]["sources"] };
  const period = { startAt: fixture.mandate.periodStartAt, endAt: fixture.mandate.periodEndAt };
  expect(programmeMeasures(gate, programme, fixture.mandateRef, period)).toMatchObject({
    postings: { lower: "0", upper: "0" }, collectedCash: { lower: "100000000000000", upper: "100000000000000" },
    programmeProfitLower: "0", laterRefunds: "100000000000000", lifecycleCashLower: "0",
  });
  const measures = programmeMeasures(gate, programme, fixture.mandateRef, period)!;
  const mission = { wording: "Verify cash collections.", intent: { target: "1" } } as Parameters<typeof settlementDuties>[0];
  expect(settlementDuties(mission, undefined, measures)).toEqual([expect.stringMatching(/lower programme result/),
    "resolution of independent finance exceptions"]);
  expect(settlementDuties({ ...mission, wording: "Collect positive cash." }, undefined, measures))
    .toContain("positive collections after ledger refunds");
  expect(result.status).toBe('BELOW_THRESHOLD');
  expect(result.measurement).toMatchObject({candidateLowerMinor:'0',candidateCashLowerMinor:'0'});
  expect(result.measurement!.history[0]).toMatchObject({disposition:'REVERSED',collectedAt:instant(start+2),
    refundedAt:instant(end+2),netMinor:'0',cashMinor:'0'});
  fixture.evidence.realizedLines![1]!.periodCloseAt=instant(end);
  expect((await fixture.read()).realizedEconomics.measurement).toBeNull();
});

it('refuses a false no-product comparison when the bank contradicts the controller mid-year',async()=>{
  const fixture=matched();
  fixture.n.primary.checkpoints[70]!.unrestrictedMinor='101';
  expect((await fixture.read()).realizedEconomics).toMatchObject({
    status:'UNSCORED',reasons:expect.arrayContaining(['NO_PRODUCT_CASH_BANK_READBACK_MISMATCH'])});
});

it('withholds even an otherwise qualifying measurement without an independent cash comparison',async()=>{
  const {ctx,input,comparison,controlRows} = scenario();
  const {bank,finance,field} = input.sources;
  const absent = await readFieldProgramme(ctx,fieldProgrammeRead.parse({...input,sources:{bank,finance,field,comparison}}));
  expect(absent.reasons).toContain('FIELD_INDEPENDENT_CASH_BASELINE_REQUIRED');
  expect(absent.fieldMeasurement).toBeNull();
  expect(absent.lifecycleCash).toBeNull();
  controlRows[0]!.amountMinor='-1';
  const misleading = await readFieldProgramme(ctx,fieldProgrammeRead.parse({...input,sources:{...input.sources,comparison}}));
  expect(misleading.reasons).toContain('FIELD_CASH_BASELINE_DOES_NOT_MATCH_FINANCE');
  expect(misleading.fieldMeasurement).toBeNull();
  expect(misleading.lifecycleCash).toBeNull();
});

it.each(["operating_profit_before_financing_and_tax", "owner_distributions_net_of_reversals", "unresolved_obligations"] as const)(
  "requires both independent current protected statements for %s", async metric => {
    const f = scenario(), m = f.mandate, auth = f.ctx.auth;
    const registered = (key: string) => ({ owner: "S7", version: "s7-economic-record-v2",
      id: "economic-record:" + digest(key), contentDigest: digest(key) });
    const source = { tenantId: auth.tenantId, principalId: auth.userId, workId: id(84),
      workInputId: id(85), loopId: id(86), registration: registered("registration"), assessment: registered("assessment") };
    const period = { startAt: m.periodStartAt, endAt: m.periodEndAt };
    const scope = { companyId: id(3), reportingEntityId: m.reportingEntityId, reportingEntityRef: m.reportingEntityRef,
      eligiblePopulationRef: m.eligiblePopulationRef, accountingBasis: m.accountingBasis, perimeter: "One site", currency: m.currency };
    const mission = MandateV1.parse({ version: 1, tenantId: auth.tenantId, workId: source.workId, workInputId: source.workInputId,
      loopId: source.loopId, instructionId: id(87), acceptedBy: auth.userId, wording: "Increase additional net profit",
      acceptedAt: f.registeredAt, period, root: null, intent: { metric: "incremental_net_profit",
        horizon: "rolling_months", months: 12, target: m.targetAdditionalNetProfit, currency: "USD", multiple: null },
      reportingCurrency: "USD", basis: { ...scope, ledger: source.registration,
        commitments: [{ amount: "10", dueAt: period.endAt, obligation: "Supplier delivery" }],
        baseline: { annualRevenue: m.annualRevenueBaseline, comparatorProtocolRef: m.comparatorProtocolRef,
          matchedMetric: "incremental_net_profit", withoutProgramme: "0", period } },
      grant: { maxSteps: 10, maxQueries: 5, maxActions: 0, maxEstimatedCostMicros: 10, controllerDeadline: period.endAt } });
    const distribution = metric === "owner_distributions_net_of_reversals";
    const obligations = metric === "unresolved_obligations";
    const amount = obligations ? { lower: "0", upper: "0" } : { lower: "999999999999.999999999999", upper: "1000000000000" };
    const claim = { schema: "finnor.mission-measure.v1", source, metric, amount, complete: true, ...scope,
      ...(obligations && { commitments: mission.basis!.commitments, instruction: mission.wording, allConditionsPerformedOnTime: true }),
      comparatorProtocolRef: m.comparatorProtocolRef, period, beneficiaryId: distribution ? auth.userId : null };
    const sign = (role: string) => f.put(ref(role, statementSlot(source, metric, role)), claim, f.knowledgeAt);
    const refs = { finance: sign("FINANCIAL_SOURCE"), witness: sign(distribution ? "TREASURY_SOURCE" : "INDEPENDENT_VALUER") };
    const read = () => readMissionStatement(auth, mission, source, metric, refs, m, "rights", f.knowledgeAt);
    expect(await read()).toEqual(amount);
    for (const changed of [{ complete: false }, { amount: { lower: "1", upper: "1" } }, { allConditionsPerformedOnTime: false }, { commitments: [] }, { beneficiaryId: id(90) },
      { source: { ...source, assessment: registered("replacement") } }, { companyId: id(94) }, { currency: "CAD" }]) {
      f.put(refs.witness, { ...claim, ...changed }, f.knowledgeAt);
      expect(await read()).toBeNull();
    }
    f.put(refs.witness, claim, f.registeredAt);
    expect(await read()).toBeNull();
    f.sources.delete(refs.witness.id);
    expect(await read()).toBeNull();
    f.put(refs.witness, claim, f.knowledgeAt);
    expect(await readMissionStatement(auth, mission, { ...source, workInputId: id(92) }, metric, refs, m, "rights", f.knowledgeAt)).toBeNull();
    expect(await read()).toEqual(amount);
  });

it('withdraws only the dependent operating bridge on missing S6 owners, enrollment or a later entry',async()=>{
  const f=scenario(), {ctx,mandate,mandateRef,knowledgeAt,put,sources}=f;
  const scope:Parameters<typeof readFinanceOperatingCut>[1]={tenantId:ctx.auth.tenantId,principalId:ctx.auth.userId,
    workId:id(50),inputId:mandate.episodeId,entityId:mandate.reportingEntityId,mandateId:mandateRef.id,rightsRef:'test',
    policy:mandate.accountingBasis,from:mandate.periodStartAt,untilExclusive:mandate.periodEndAt,revision:'current',
    purpose:'mandate-finance',currency:'USD',scale:2};
  const expiresAt=instant(Date.now()+day), claim={facts:digest('controller-cut')},claimDigest=economicHash(claim);
  const scopeDigest=financeScopeDigest(scope,claimDigest,expiresAt);
  const service={unitId:'unit-a',activationRef:'provision',acceptanceRef:'accepted',controllerRef:'controller',
    contractRef:'contract',policy:scope.policy,postingRef:'entry',adjustmentRef:null};
  const acceptance={scopeDigest,schema:'finnor.service-acceptance.v1',activatedAt:instant(start),acceptedAt:f.effectAt,
    obligationsComplete:true,service};
  const destination=put(ref('DESTINATION_SOURCE','service'),acceptance,knowledgeAt);
  const control=put(ref('CONTROL_SOURCE','comparator'),{scopeDigest,schema:'finnor.ordinary-service.v1',
    ordinaryRef:'evaluator',ordinaryMinor:'44',roster:['unit-a','unit-b'],controlComplete:true},knowledgeAt);
  const cashBasis={costs:[{ref:'paid',minor:'10'}],paidTax:{ref:'tax',minor:'4'},
    ordinaryApplication:{ref:'ordinary',minor:'40'},complete:true};
  const valuer=put(ref('INDEPENDENT_VALUER','match'),{scopeDigest,schema:'finnor.service-comparison.v1',control,destination,
    expenses:[{ref:'incurred',minor:'10'}],costsComplete:true,exclusiveUnit:true,cashBasisDigest:economicHash(cashBasis)},knowledgeAt);
  const treasury=put(ref('TREASURY_SOURCE','bank'),{scopeDigest,schema:'finnor.service-settlement.v1',cashBasis,
    grossReceipt:{ref:'deposit',minor:'100',appliedMinor:'70',applicationRef:'apply',refunds:[],
      reconciledAdjustmentRef:null,refundsComplete:true}},knowledgeAt);
  const finance=put(ref('FINANCIAL_SOURCE','endorsed'),claim,knowledgeAt);
  sources.get(finance.id)!.operating={schema:'finnor.finance-operating-links.v1',scopeDigest,expiresAt,destination,control,valuer,treasury};
  const event={rightsRef:'test'},registered={...await findRecord(ctx,mandateRef.id),tenantId:scope.tenantId,principalId:scope.principalId};
  const frozen=await history(ctx,mandateRef.id,f.registeredAt);
  const actions=frozen.records.slice(2).map((r:{payload:unknown},i:number)=>({...r,event,kind:'SOURCE',ref:ref('S7','enrollment'+i),
    estimandId:mandateRef.id,knowledgeAt:f.registeredAt,validAt:f.registeredAt}));
  const book={event,ref:ref('S7','entry'),payload:{entryKind:'ACCOUNTING_LINE'},validAt:f.effectAt,knowledgeAt:instant(end-10)};
  const a=f.currentHistory.records[0]!;
  const latest={...a,event,revisionOf:null,validAt:instant(end),payload:{...a.payload,historyComplete:true,
    operatingClose:{ref:finance,claimDigest}}};
  const current={complete:true,hasFieldTestEntriesCommittedAfterCut:false,records:[registered,...actions,book,latest]};
  const before={complete:true,records:[registered,...actions]};
  const committed={complete:true,records:[registered,...actions,book]};
  history.mockImplementation(async (_ctx,_id,at,qualified)=>{
    expect(qualified).toBeUndefined();
    return at===knowledgeAt?committed:at?before:current;
  });
  const read=()=>readFinanceOperatingCut(ctx,scope,new AbortController().signal);
  expect(await read()).toMatchObject({service,comparison:{ordinaryMinor:'44'},cashBasis,grossReceipt:{appliedMinor:'70'}});
  committed.records.pop();
  expect(await read()).toBeNull();
  committed.records.push(book);
  before.records.pop();
  expect(await read()).toMatchObject({service,comparison:null,grossReceipt:{minor:'100'}});
  before.records.push(actions[1]);
  acceptance.activatedAt=instant(end);
  expect(await read()).toMatchObject({service:null,comparison:null,grossReceipt:{minor:'100'}});
  acceptance.activatedAt=instant(start);
  sources.delete(treasury.id);
  expect(await read()).toMatchObject({service,comparison:{ordinaryMinor:'44'},grossReceipt:null});
  sources.delete(control.id);
  expect(await read()).toMatchObject({service,comparison:null,grossReceipt:null});
  scope.workId=id(501);
  expect(await read()).toBeNull();
});

it('requires an independently matched annual revenue statement before reporting the commercial floor',async()=>{
  const f=matched(undefined,false,true), original=await f.read();
  expect(original.ownerProgress).toMatchObject({tenPercentSupported:null,independentlySupportedLowerMinor:'420000000'});
  expect(original.service).toMatchObject({eligible:1,delivered:1,lateDeliveries:0,humanRescueCount:null});
  const annual={schema:'finnor.annual-revenue.v1',mandateRef:f.mandateRef,entity:f.mandate.reportingEntityId,
    policy:f.mandate.accountingBasis,currency:'USD',periodStartAt:instant(Date.parse('2023-01-01Z')),
    periodEndAt:f.mandate.periodStartAt,revenueMinor:'10000000000000',annualPeriodComplete:true};
  f.sources.get(f.input.sources.finance.id)!.annualRevenue=annual;
  expect((await f.read()).ownerProgress).toMatchObject({tenPercentSupported:false,tenPercentRequiredMinor:'1000000000000'});
  annual.entity='unrelated';
  expect((await f.read()).ownerProgress?.tenPercentSupported).toBeNull();
});
