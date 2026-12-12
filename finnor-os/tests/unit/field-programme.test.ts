import {describe,it,expect} from 'vitest';
import {evaluateCash,compareRealized,economicHeadroom,exactUsdMinor,type ProgrammePlan,type FinanceClose,type BankClose,
  type ComparisonClose,type HeadroomModel,controlPoint,type ControlTrace,controlTraceAtClosedCut,
  evaluateOperatingAccount, fieldJournalKey, cashBaselineReconciles, conservativeUsdMinorBounds,
  V5_NET_PROFIT_TARGET_MINOR, type CashBaselineClose} from '../../packages/epistemic-runtime/src/field-programme';
import type { FieldTestAccountingLine, FieldTestExecutionOutcome, FieldTestMandate, FieldTestReconciliationResult }
  from '../../packages/shared-types/src/field-test-attribution';

const day=86400000, time=Date.parse('2027-01-01T00:00:00.000Z'), ts=(offset:number)=>new Date(time+offset).toISOString();
const h=(n:number)=>n.toString(16).padStart(64,'0'), ref={owner:'owner',id:'unit',version:'1',contentDigest:h(0)};
const plan:ProgrammePlan={schema:'finnor.field-programme-protocol.v1',siteId:'unit',currency:'USD',ownerWaterfallDigest:h(1),matchedEnvelopeDigest:h(2),
  accountingPolicyDigest:h(3),inferencePolicyDigest:h(4),permissionAndRiskScopeDigest:h(5),tailEndExclusiveAt:ts(2*day),
  liquidityFloorMinor:'10',peakFundedLimitMinor:'100',grossDeploymentLimitMinor:'50',stressLossLimitMinor:'20',outstandingLimitMinor:'15',
  challengers:[{id:'team',role:'EQUIPPED_INCUMBENT',stackAndTermsDigest:h(6)},{id:'full-stack',role:'FULL_STACK_CHALLENGER',stackAndTermsDigest:h(7)}]};
const binding={registrationRef:ref,assessmentRef:ref,matchedEnvelopeDigest:plan.matchedEnvelopeDigest,from:ts(0),untilExclusive:ts(2*day)};
const zeroRisk={fundedMinor:'0',stressedLossMinor:'0',outstandingMinor:'0'};
type Event=FinanceClose['events'][number];
const e=(id:string,offset:number,kind:Event['kind'],amountMinor:string,extra:Partial<Event>={}):Event=>
  ({id,at:ts(offset),kind,amountMinor,withoutPolicyNetMinor:'0',capitalDeployedMinor:'0',...zeroRisk,...extra});
function make(events:Event[], verified:[string,string][],opening='100') {
  const balances={unrestrictedMinor:opening,restrictedMinor:'0'}, population={fullPopulationDigest:h(8),entityId:'unit',currency:'USD' as const};
  const f:FinanceClose={schema:'finnor.field-programme-finance-close.v1',...binding,...population,opening:{...balances,...zeroRisk},events,bankRef:ref,
    bookAndCashReconciled:true,costsLossesTaxAndReversalsClosed:true,noOtherClaimOnTheseUnits:true,lossesAndNonadoptionIncluded:true};
  const b:BankClose={schema:'finnor.field-programme-bank-close.v1',...binding,...population,opening:balances,allMaterialEventsAndDailyCloses:true,
    checkpoints:verified.map(([unrestrictedMinor,restrictedMinor],i)=>({at:events[i]!.at,eventId:events[i]!.id,unrestrictedMinor,restrictedMinor}))};
  return {f,b};
}
const close1=e('d1',day-1,'DAILY_CLOSE','0'),close2=e('d2',2*day-1,'DAILY_CLOSE','0');
describe('Stage 4 separate realized/cash denominators',()=>{
  it('counts capital use and BAU once, separates debt/restricted transfers, and reconciles every material time',()=>{
    const {f,b}=make([e('draw',1,'DEBT_PRINCIPAL','50'),e('purchase',2,'INVESTING','-40',{capitalDeployedMinor:'40',fundedMinor:'40'}),
      e('lock',3,'RESTRICT','-20'),close1,e('release',day+1,'RELEASE','20'),e('sale',day+2,'INVESTING','100',{withoutPolicyNetMinor:'35'}),
      e('repay',day+3,'DEBT_PRINCIPAL','-50'),close2],[['150','0'],['110','0'],['90','20'],['90','20'],['110','0'],['210','0'],['160','0'],['160','0']]);
    expect(evaluateCash(plan,f,b)).toEqual({reasons:[],reconciled:true,eventCount:8,incrementalMinor:'25',minUnrestrictedMinor:'90',
      peakFundedMinor:'40',grossDeployedMinor:'40',peakStressLossMinor:'0',peakOutstandingMinor:'0'});
  });
  it('does not report one trillion in and 1.1 trillion out as positive cash',()=>{
    const large='100000000000000', spent='110000000000000', {f,b}=make([e('in',1,'OPERATING',large),e('out',2,'OPERATING','-'+spent),close1,close2],
      [['200000000000000','0'],['90000000000000','0'],['90000000000000','0'],['90000000000000','0']],large);
    expect(evaluateCash(plan,f,b)).toMatchObject({incrementalMinor:'-10000000000000',reasons:['INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE']});
  });
  it('rejects a positive ending after an intraday liquidity, funding, stress, gross deployment and obligation violation',()=>{
    const {f,b}=make([e('advanced',1,'INVESTING','-95',{capitalDeployedMinor:'95',fundedMinor:'101',stressedLossMinor:'21',outstandingMinor:'16'}),
      e('collected',3,'INVESTING','200'),close1,close2],[['5','0'],['205','0'],['205','0'],['205','0']]);
    expect(evaluateCash(plan,f,b)).toMatchObject({incrementalMinor:'105',minUnrestrictedMinor:'5',reasons:expect.arrayContaining([
      'MINIMUM_LIQUIDITY_BREACHED','PEAK_FUNDED_LIMIT_BREACHED','GROSS_DEPLOYMENT_LIMIT_BREACHED','STRESSED_LOSS_LIMIT_BREACHED','OUTSTANDING_LIMIT_BREACHED'])});
  });
  it('a financing-only cash increase is not cash realization',()=>{
    const {f,b}=make([e('new-equity',1,'EQUITY_PRINCIPAL','500'),close1,close2],[['600','0'],['600','0'],['600','0']]);
    expect(evaluateCash(plan,f,b)).toMatchObject({incrementalMinor:'0',reasons:['INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE']});
  });
  it('refuses to turn a risk snapshot into positive incremental cash',()=>{
    const {f,b}=make([e('snapshot',1,'RISK_ONLY','0',{withoutPolicyNetMinor:'-500'}),close1,close2],
      [['100','0'],['100','0'],['100','0']]);
    expect(evaluateCash(plan,f,b)).toMatchObject({incrementalMinor:'0',reasons:expect.arrayContaining([
      'CASH_RISK_EVENT_HAS_MOVEMENT','INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE'])});
  });
  it.each(['OPERATING','INVESTING'] as const)('counts a zero-actual, independently classified %s comparator cash flow',kind=>{
    const {f,b}=make([e('comparator-only',1,kind,'0',{withoutPolicyNetMinor:'-25'}),close1,close2],
      [['100','0'],['100','0'],['100','0']]);
    expect(evaluateCash(plan,f,b)).toMatchObject({incrementalMinor:'25',reasons:[]});
  });
  it.each(['duplicate','bank-gap','missing-day','wrong-bank','different-population','uncleared-tail','capital-omitted','restricted','debt-counted-as-BAU'])(
    'holds incomplete or conflicting custody: %s',why=>{
      const {f,b}=make([e('purchase',1,'INVESTING','-10',{capitalDeployedMinor:'10'}),e('sale',2,'INVESTING','30'),close1,close2],
        [['90','0'],['120','0'],['120','0'],['120','0']]);
      f.events=structuredClone(f.events);
      if(why==='duplicate')f.events[1]!.id='purchase';
      if(why==='bank-gap')b.checkpoints.pop();
      if(why==='missing-day'){f.events.splice(2,1);b.checkpoints.splice(2,1);}
      if(why==='wrong-bank')b.checkpoints[1]!.unrestrictedMinor='119';
      if(why==='different-population')b.fullPopulationDigest=h(9);
      if(why==='uncleared-tail')f.events.at(-1)!.outstandingMinor='1';
      if(why==='capital-omitted')f.events[0]!.capitalDeployedMinor='0';
      if(why==='restricted')f.events[1]!.kind='RESTRICT';
      if(why==='debt-counted-as-BAU'){f.events[1]!.kind='DEBT_PRINCIPAL';f.events[1]!.withoutPolicyNetMinor='-900';}
      expect(evaluateCash(plan,f,b).reasons.length).toBeGreaterThan(0);
    });
  const compare=():ComparisonClose=>({schema:'finnor.field-programme-comparison-close.v1',...binding,financeRef:ref,inferencePolicyDigest:plan.inferencePolicyDigest,
    eligiblePopulationRef:ref,independentlyAcceptedFullPopulation:true,residualConfoundingUnresolved:false,
    controls:plan.challengers.map((c,i)=>({id:c.id,stackAndTermsDigest:c.stackAndTermsDigest,matchedEnvelopeDigest:plan.matchedEnvelopeDigest,
      traceDigest:h(10+i),traceRef:ref,realizedNetProfit:{lowerMinor:'10',upperMinor:i?'19':'11'},allCostsAndFailedCasesIncluded:true}))});
  it('compares candidate lower bound to 100 times the strongest upper bound, never just the named incumbent',()=>{
    expect(compareRealized(plan,compare(),1899n)).toEqual({reason:'CONSERVATIVE_100X_NOT_MET',strongestUpperMinor:'19'});
    expect(compareRealized(plan,compare(),1900n)).toEqual({reason:null,strongestUpperMinor:'19'});
    expect(compareRealized(plan,compare(),null).reason).toBe('CONSERVATIVE_100X_NOT_MET');
  });
  it.each(['missing-best','relabelled-stack','different-envelope','reused-trace','no-positive-control'])('withholds denominator: %s',why=>{
    const c=compare();
    if(why==='missing-best')c.controls.pop();if(why==='relabelled-stack')c.controls[1]!.stackAndTermsDigest=h(20);
    if(why==='different-envelope')c.controls[1]!.matchedEnvelopeDigest=h(20);
    if(why==='reused-trace')c.controls[1]!.traceDigest=c.controls[0]!.traceDigest;
    if(why==='no-positive-control')for(const v of c.controls)v.realizedNetProfit={lowerMinor:'-1',upperMinor:'0'};
    expect(compareRealized(plan,c,10n**18n).strongestUpperMinor).toBeNull();
  });
  it('only accepts a primary signature at or after its full declared tail and the named assessment, before adjudication',()=>{
    const firstYearEnd=ts(day),tailEnd=ts(2*day),lateAssessment=ts(2*day+1),adjudication=ts(2*day+2);
    // A complete first year and even a later correct adjudication cannot cover an unobserved reversal tail.
    for(const premature of [firstYearEnd,ts(2*day-1)])expect(controlTraceAtClosedCut(tailEnd,firstYearEnd,premature,adjudication)).toBe(false);
    expect(controlTraceAtClosedCut(tailEnd,firstYearEnd,tailEnd,adjudication)).toBe(true);
    expect(controlTraceAtClosedCut(tailEnd,lateAssessment,tailEnd,adjudication)).toBe(false);
    expect(controlTraceAtClosedCut(tailEnd,lateAssessment,lateAssessment,lateAssessment)).toBe(true);
    expect(controlTraceAtClosedCut(tailEnd,firstYearEnd,adjudication,tailEnd)).toBe(false);
    expect(controlTraceAtClosedCut(tailEnd,'unavailable',tailEnd,adjudication)).toBe(false);
  });
  it('recomputes the actual equipped-control cohort, including rejected cases, losses, BAU and the shared bill',()=>{
    const cases=[{interventionId:'a',invoiceLineId:'unit-a'},{interventionId:'b',invoiceLineId:'unit-b'}];
    const trace:ControlTrace={schema:'finnor.field-programme-control-trace.v1',...binding,id:'team',stackAndTermsDigest:h(6),
      eligiblePopulationRef:ref,currency:'USD',entityId:'unit',cases:cases.map((v,i)=>({interventionId:v.interventionId,unitId:v.invoiceLineId,
        receiptDigest:h(30+i),disposition:i?'FAILED':'VERIFIED',realizedRecognizedNetBeforeSharedCostsMinor:i?'-4':'140',withoutInterventionNetMinor:i?'0':'90'})),
      sharedCosts:[{canonicalId:'integration',costMinor:'20'},{canonicalId:'human',costMinor:'4'}]};
    expect(controlPoint(trace,cases)).toBe(22n);
    expect(controlPoint({...trace,cases:trace.cases.slice(0,1)},cases)).toBeNull();
    expect(controlPoint({...trace,sharedCosts:[trace.sharedCosts[0]!,trace.sharedCosts[0]!]},cases)).toBeNull();
    trace.cases[1]!.realizedRecognizedNetBeforeSharedCostsMinor='3';expect(controlPoint(trace,cases)).toBeNull();
  });
  it('does not round up income or lose a cent beyond IEEE integer precision',()=>{
    expect(exactUsdMinor('90071992547409.93')).toBe(9007199254740993n);
    expect(exactUsdMinor('-10.2000')).toBe(-1020n);expect(exactUsdMinor('1.001')).toBeNull();
  });

  it('rounds fractional confidence bounds away from the interval before testing the original threshold', () => {
    expect(conservativeUsdMinorBounds({lower:'999999999999.999',upper:'1000000000000.001'})).toEqual({
      lower:V5_NET_PROFIT_TARGET_MINOR-1n, upper:V5_NET_PROFIT_TARGET_MINOR+1n,
    });
    expect(conservativeUsdMinorBounds({lower:'-0.001',upper:'0.001'})).toEqual({lower:-1n,upper:1n});
    expect(conservativeUsdMinorBounds({lower:'1000000000000.009',upper:'1000000000000.019'})?.lower).toBe(V5_NET_PROFIT_TARGET_MINOR);
  });
});

describe('Stage 4 independently observed no-FINNOR cash', () => {
  function fixture() {
    const {f,b} = make([e('debt',1,'DEBT_PRINCIPAL','50'),e('advance',2,'INVESTING','-20',
      {capitalDeployedMinor:'20',withoutPolicyNetMinor:'-20'}),close1,e('collection',day+1,'OPERATING','50',
      {withoutPolicyNetMinor:'25'}),e('comparator-only',day+2,'OPERATING','0',{withoutPolicyNetMinor:'-5'}),close2],
    [['150','0'], ['130','0'], ['130','0'], ['180','0'], ['180','0'], ['180','0']]);
    const baseline: CashBaselineClose = {schema:'finnor.field-programme-cash-baseline.v1', ...binding, entityId:'unit',
      currency:'USD', eligiblePopulationRef:ref, inferencePolicyDigest:plan.inferencePolicyDigest,
      controlCashRecordsDigest:h(44), completeMaterialCashCoverage:true, events:[
        {eventId:'advance',at:ts(2),kind:'INVESTING',amountMinor:'-20'},
        {eventId:'collection',at:ts(day+1),kind:'OPERATING',amountMinor:'25'},
        {eventId:'comparator-only',at:ts(day+2),kind:'OPERATING',amountMinor:'-5'},
      ]};
    return {f,b,baseline};
  }
  it('reconciles independently identified cash including a zero-actual comparator outlay and borrowing', () => {
    const {f,b,baseline} = fixture();
    expect(cashBaselineReconciles(f,baseline)).toBe(true);
    expect(evaluateCash(plan,f,b)).toMatchObject({reasons:[],incrementalMinor:'30',grossDeployedMinor:'20'});
  });
  it('rejects favorable BAU inflation even when every actual bank balance still reconciles', () => {
    const {f,b,baseline} = fixture();
    f.events.find(row => row.id==='comparator-only')!.withoutPolicyNetMinor='-500';
    expect(evaluateCash(plan,f,b)).toMatchObject({reasons:[],incrementalMinor:'525'});
    expect(cashBaselineReconciles(f,baseline)).toBe(false);
  });
  it.each(['date','kind','missing','duplicate','duplicate-in-finance'])('refuses a misaligned cash population for %s', issue => {
    const {f,baseline} = fixture();
    if(issue==='date') baseline.events[1]!.at=ts(day+2);
    if(issue==='kind') baseline.events[1]!.kind='INVESTING';
    if(issue==='missing') baseline.events.pop();
    if(issue==='duplicate') baseline.events[1]={...baseline.events[0]!};
    if(issue==='duplicate-in-finance') f.events[3]={...f.events[1]!};
    expect(cashBaselineReconciles(f,baseline)).toBe(false);
  });
});

describe('Stage 4 original Work and signed operating bill', () => {
  const predecessor = '00000000-0000-4000-8000-000000000001';
  const work = '00000000-0000-4000-8000-000000000002';
  const refused = '00000000-0000-4000-8000-000000000003';
  const verifiedEffect = '00000000-0000-4000-8000-000000000004';
  const reservationRef = {...ref, owner: 'S5', id: 'resource-reservation'};
  const destinationReadbackRef = {...ref, owner: 'DESTINATION_SOURCE', id: 'destination'};
  const ledgerRef = (id: string) => ({...ref, owner: 'FINANCIAL_SOURCE', id: fieldJournalKey(ref, id)});
  function fixture() {
    const enrolled = [{interventionId: 'resolved', arm: 'FINNOR'}, {interventionId: 'refused', arm: 'FINNOR'},
      {interventionId: 'incumbent', arm: 'CONTROL'}];
    const m = {periodStartAt: ts(day), periodEndAt: ts(2 * day), priceLeakagePilot: {ledgerDestinationRef: ref, eligibleLines: enrolled}} as FieldTestMandate;
    const p: ProgrammePlan = {...plan, tailEndExclusiveAt: ts(3 * day), admission: {cashStartsAt: ts(0), predecessorWorkIds: [predecessor],
      incumbent: {id: 'team', operator: 'equipped team', operatingPolicyRef: ref, staffingAndTools: 'metered operator and tool stack', fullyLoadedOperatingBudgetMinor: '100'},
      sources: {BUSINESS_OWNER: ref, FINANCIAL_SOURCE: ref, TREASURY_SOURCE: ref, CONTROL_SOURCE: ref}}};
    const {f} = make([e('setup', 1, 'OPERATING', '-9'), e('service', day + 1, 'OPERATING', '-8'),
      e('refund', 2 * day + 1, 'OPERATING', '-5')], [['91','0'], ['83','0'], ['78','0']]);
    const outcomes = [
      {interventionId: 'resolved', status: 'VERIFIED_READBACK', providerReadbackRef: destinationReadbackRef, originalWorkId: work,
        originalEffect: {workId: work, effectId: verifiedEffect, semanticHash: h(40), reservationRef}},
      {interventionId: 'refused', status: 'REFUSED', originalWorkId: refused},
      {interventionId: 'incumbent', status: 'NONADOPTED', originalWorkId: null},
    ] as FieldTestExecutionOutcome[];
    const result = {fieldAttributionLedger: {interventions: outcomes.map(outcome => ({interventionId: outcome.interventionId,
      executionVerified: !!outcome.originalEffect, executionStatus: outcome.status}))}} as FieldTestReconciliationResult;
    const journalLine = {lineId: 'labor', canonicalObjectId: 'labor', interventionId: 'refused', currency: 'USD',
      reportingEntityId: 'unit', accrualAt: ts(day + 1), periodCloseAt: ts(day + 1), recognitionClass: 'INCREMENTAL_COST',
      sourceRef: ledgerRef('labor'), amount: {lower: '0.08', upper: '0.08'}, costCategory: 'HUMAN',
      controllerSignoffRef: null, supersedesLineId: null} satisfies FieldTestAccountingLine;
    const account: NonNullable<FinanceClose['operatingAccount']> = {
      cases: [{interventionId: 'resolved', workId: work, destinationReadbackRef,
        effect: {id: verifiedEffect, semanticHash: h(40), reservationRef}},
      {interventionId: 'refused', workId: refused, destinationReadbackRef: null, effect: null},
      {interventionId: 'incumbent', workId: null, destinationReadbackRef: null, effect: null}],
      coveredWorkIds: [predecessor, work, refused],
      costs: [{canonicalId: 'setup', workId: predecessor, accruedAt: ts(1), kind: 'OPERATING', amountMinor: '9',
        sourceRef: ledgerRef('setup'), cashPayments: [{eventId: 'setup', amountMinor: '9'}]},
      {canonicalId: 'labor', workId: refused, accruedAt: ts(day + 1), kind: 'OPERATING', amountMinor: '8',
        cashPayments: [{eventId: 'service', amountMinor: '8'}]},
      {canonicalId: 'late-reversal', workId: work, accruedAt: ts(2 * day + 1), kind: 'REVERSAL', amountMinor: '5',
        sourceRef: ledgerRef('late-reversal'), cashPayments: [{eventId: 'refund', amountMinor: '5'}]}],
    };
    return {p, m, f: {...f, from: ts(0), untilExclusive: ts(3 * day), operatingAccount: account}, result, outcomes, account, lines: [journalLine]};
  }
  it('charges 9 predecessor and 5 tail cents, while the 8 refused-Work cents stay in the first-year books', () => {
    const {p,m,f,result,outcomes,lines} = fixture();
    expect(evaluateOperatingAccount(p,m,f,result,outcomes,lines)).toEqual({reasons: [], outsideYearChargeMinor: 14n});
  });
  it.each(['cohort', 'predecessor', 'effect', 'receipt', 'overlap', 'cash', 'book', 'cut'])(
    'withholds an inconsistent operating account for %s', issue => {
      const {p,m,f,result,outcomes,lines,account} = fixture();
      if (issue === 'cohort') account.cases.pop();
      if (issue === 'predecessor') account.coveredWorkIds.shift();
      if (issue === 'effect') account.cases[0]!.effect!.semanticHash = h(41);
      if (issue === 'receipt') account.cases[0]!.destinationReadbackRef = {...destinationReadbackRef, id: 'sibling'};
      if (issue === 'overlap') account.costs.push({...account.costs[0]!});
      if (issue === 'cash') account.costs[1]!.cashPayments[0]!.eventId = 'setup';
      if (issue === 'book') account.costs.splice(1, 1);
      if (issue === 'cut') account.costs.at(-1)!.accruedAt = ts(3 * day);
      expect(evaluateOperatingAccount(p,m,f,result,outcomes,lines).reasons.length).toBeGreaterThan(0);
    });
});

describe('prospective upper bound, never realized wealth',()=>{
  const template:HeadroomModel={schema:'finnor.field-headroom-upper.v1',completeEligibleUniverseDigest:h(22),ownershipAndFeasibleSetDigest:h(23),
    priceDenominator:'2',resources:[{id:'shared capital',capacity:'4',dualPriceNumerator:'20'}],
    opportunities:[9,10].map((p,i)=>({id:'op'+i,maxEligibleUnits:'10',netProfitUpperPerUnitMinor:String(p),minimumUse:[{resourceId:'shared capital',amount:'1'}]}))};
  it('detects that summing overlapping fundable opportunities invents headroom',()=>{
    expect(economicHeadroom(template)).toMatchObject({upperMinor:'40',uncoupledUpperMinor:'190'});
  });
  it('bounds an independently enumerated integer optimum across small signed cases incl negative, nonbinding and fractional dual prices',()=>{
    let checks=0;
    for(let v=-1;v<=6;v++)for(let capacity=0;capacity<=4;capacity++)for(let price=0;price<9;price++) {
      const a=structuredClone(template);
      a.resources[0]!.capacity=''+capacity;a.resources[0]!.dualPriceNumerator=''+price;
      a.opportunities[0]!.netProfitUpperPerUnitMinor=''+v;a.opportunities[0]!.maxEligibleUnits='3';
      a.opportunities[1]!.netProfitUpperPerUnitMinor='5';a.opportunities[1]!.maxEligibleUnits='2';
      a.opportunities[1]!.minimumUse[0]!.amount='2';
      let best=0;
      for(let x=0;x<=3;x++)for(let y=0;y<=2;y++)if(x+2*y<=capacity)best=Math.max(best,v*x+5*y);
      expect(BigInt(economicHeadroom(a).upperMinor)>=BigInt(best)).toBe(true);checks++;
    }
    expect(checks).toBe(360);
  });
  it('rejects recycled opportunity identities, duplicate constraints and undeclared resources',()=>{
    const a=structuredClone(template);a.opportunities[1]!.id=a.opportunities[0]!.id;
    expect(()=>economicHeadroom(a)).toThrow('HEADROOM_RESOURCE_OR_OPPORTUNITY_INVALID');
    const b=structuredClone(template);b.opportunities[0]!.minimumUse.push(b.opportunities[0]!.minimumUse[0]!);
    expect(()=>economicHeadroom(b)).toThrow('HEADROOM_RESOURCE_USAGE_DUPLICATED');
    const c=structuredClone(template);c.opportunities[0]!.minimumUse[0]!.resourceId='absent';
    expect(()=>economicHeadroom(c)).toThrow('HEADROOM_UNDECLARED_RESOURCE');
  });
});
