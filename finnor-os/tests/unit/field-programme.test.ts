import {describe,it,expect} from 'vitest';
import {reviewRepeatEconomics,ownerProgress,cashBaselineClose, cashBaselineReconciles, conservativeUsdMinorBounds, programmeSources,
  evaluateCash,compareRealized,economicHeadroom,exactUsdMinor,type ProgrammePlan,type FinanceClose,type BankClose,
  type ComparisonClose,type HeadroomModel,controlPoint,type ControlTrace,controlTraceAtClosedCut} from '../../packages/epistemic-runtime/src/field-programme';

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
    expect(evaluateCash(plan,f,b)).toEqual({reasons:[],eventCount:8,incrementalMinor:'25',minUnrestrictedMinor:'90',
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
  it('does not reuse a close from a different inference policy or tail even when all rows match',()=>{
    const c=compare();
    for (const patch of [{inferencePolicyDigest:h(60)},{untilExclusive:ts(day)},{matchedEnvelopeDigest:h(91)}]) {
      expect.soft(compareRealized(plan,{...c,...patch},1900n).strongestUpperMinor).toBeNull();
    }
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

describe('Stage 4 funded cash perimeter', () => {
  const fieldPlan: ProgrammePlan = {
    ...plan, field: { cashFrom: binding.from, fundedAccountsDigest: h(90), openingGrossDeployedMinor: '5',
      cases: [], allocationApprovalRef: ref, incumbent: {
        challengerId: 'team', stackAndTermsDigest: h(6), intendedPolicyDigest: h(91),
      } },
  };
  const tape = () => {
    const {f,b} = make([
      e('predecessor-cost',1,'OPERATING','-8',{capitalDeployedMinor:'8'}),
      e('purchase',2,'INVESTING','-50',{capitalDeployedMinor:'50',fundedMinor:'50'}),
      e('debt-draw',3,'DEBT_PRINCIPAL','60'),close1,
      e('realization',day+1,'OPERATING','100'),
      e('repayment',day+2,'DEBT_PRINCIPAL','-60',{capitalDeployedMinor:'60'}),
      e('refund',day+3,'OPERATING','-5',{capitalDeployedMinor:'5'}),close2,
    ], [['92','0'],['42','0'],['102','0'],['102','0'],['202','0'],['142','0'],['137','0'],['137','0']]);
    b.fundedAccountsDigest=fieldPlan.field!.fundedAccountsDigest;
    for(const [i,row] of b.checkpoints.entries()) {
      const v=f.events[i]!;
      row.movement={bankEntryId:v.amountMinor==='0'?null:'bank:'+v.id,kind:v.kind,actualMinor:v.amountMinor};
    }
    return {f,b};
  };
  it('charges set-up, capital, refunds and principal outlays while excluding new debt proceeds', () => {
    const {f,b}=tape(), cash=evaluateCash(fieldPlan,f,b);
    expect(cash).toMatchObject({incrementalMinor:'-23',minUnrestrictedMinor:'42',grossDeployedMinor:'128',
      reasons:['INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE','GROSS_DEPLOYMENT_LIMIT_BREACHED']});
    expect(cash.dated?.map(row=>row.cumulativeIncrementalMinor)).toEqual(['-8','-58','-58','-58','42','-18','-23','-23']);
  });
  it('rejects reversing debt labels, reusing bank entries or hiding prior funding', () => {
    const {f,b}=tape();
    b.checkpoints[0]!.movement!.kind='DEBT_PRINCIPAL';
    b.checkpoints[1]!.movement!.bankEntryId=b.checkpoints[0]!.movement!.bankEntryId;
    f.events[5]!.capitalDeployedMinor='0';
    expect(evaluateCash(fieldPlan,f,b).reasons).toEqual(expect.arrayContaining([
      'FIELD_PRIMARY_BANK_MOVEMENT_UNPROVEN','CASH_CAPITAL_DEPLOYMENT_UNDERCOUNTED',
    ]));
  });
});

describe('Cash comparisons require an independent matched baseline', () => {
  const { f } = make([
    e('op',1,'OPERATING','12',{withoutPolicyNetMinor:'1'}),
    e('asset',2,'INVESTING','-7',{withoutPolicyNetMinor:'-3'}),
    e('financing',3,'DEBT_PRINCIPAL','-2',{withoutPolicyNetMinor:'-2'}),close1,close2,
  ],[]);
  const baseline = cashBaselineClose.parse({
    schema:'finnor.field-programme-cash-baseline.v1',...binding,entityId:f.entityId,currency:'USD',
    eligiblePopulationRef:ref,inferencePolicyDigest:h(4),controlCashRecordsDigest:h(5),completeMaterialCashCoverage:true,
    events:f.events.slice(0,3).map(v=>({eventId:v.id,kind:v.kind,at:v.at,amountMinor:v.withoutPolicyNetMinor})),
  });
  it('reconciles the exact population by identity and rejects substitutions, omissions and duplicated claims',()=>{
    expect(cashBaselineReconciles(f,{...baseline,events:[...baseline.events].reverse()})).toBe(true);
    const [first, second, third] = baseline.events;
    for (const events of [[first!,second!],[first!,second!,second!],
      [first!,second!,{...third!,amountMinor:'-3'}],[{...first!,at:ts(4)},second!,third!],
      [first!,{...second!,eventId:'other'},third!]]) {
      expect(cashBaselineReconciles(f,{...baseline,events})).toBe(false);
    }
    expect(cashBaselineReconciles(f,{...baseline,entityId:'different'})).toBe(false);
    expect(cashBaselineReconciles(f,{...baseline,assessmentRef:{...ref,id:'different'}})).toBe(false);
    expect(programmeSources.safeParse({bank:ref,finance:ref,cashBaseline:ref}).success).toBe(false);
    expect(programmeSources.safeParse({bank:ref,finance:ref,cashAttribution:ref}).success).toBe(false);
  });
  it('rounds uncertainty outwards only after checking the unrounded interval',()=>{
    expect(conservativeUsdMinorBounds({lower:'-0.0001',upper:'0.00001'})).toEqual({lower:-1n,upper:1n});
    expect(conservativeUsdMinorBounds({lower:'90071992547409.939',upper:'90071992547409.939'}))
      .toEqual({lower:9007199254740993n,upper:9007199254740994n});
    expect(conservativeUsdMinorBounds({lower:'1.009',upper:'1.001'})).toBeNull();
    expect(conservativeUsdMinorBounds({lower:'-.2',upper:'0'})).toBeNull();
    expect(exactUsdMinor('0.0001')).toBeNull();
  });
});

it('keeps an owner forecast, supported gap, signed loss and unknown cash separate at any scale',()=>{
  const plan={schema:'finnor.net-profit-plan.v1' as const,closeDigest:h(5),asOf:ts(0),
    estimatedToDateMinor:'2600000000',remainingMinor:'5100000000',afterCostsTaxAndOverlap:true as const};
  expect(ownerProgress(10000000000n,plan,2100000000n,null,null)).toMatchObject({
    forecastMinor:'7700000000',forecastGapMinor:'2300000000',evidenceGapMinor:'7900000000',incrementalCashMinor:null,
    tenPercentSupported:null,forecastCreditGranted:false});
  expect(ownerProgress(9n,null,-7n,0n,51n)).toMatchObject({forecastMinor:null,forecastGapMinor:null,
    evidenceGapMinor:'16',incrementalCashMinor:'0',tenPercentRequiredMinor:'6',tenPercentSupported:false});
  expect(ownerProgress(2n,plan,null,null,0n)).toMatchObject({forecastGapMinor:'0',evidenceGapMinor:null,tenPercentSupported:null});
});

it('requires separately paid renewals and robust dominance before expansion can enter review',()=>{
  const sales=Array.from({length:4},(_,i)=>({unitId:'u'+i,buyerGroup:'g'+(i%2),contract:'c'+(i%2),
    phase:i<2?'ORIGINAL':'RENEWAL',acceptedOrderAt:ts(day*i)}));
  const rows=sales.map(({unitId},i)=>({unitId,disposition:'DELIVERED',cashMinor:'5',netMinor:'4',
    delivery:{deliveredAt:ts(day*i+1),posting:{collectionId:'p'+i,amountMinor:'12',reversal:null}},
    collectedAt:ts(day*i+2),refundedAt:null}));
  const options=['EXPAND','INTERNAL','LICENSE','CLOSE'].map((strategy,i)=>({strategy,lowerMinor:String(30-i*5),upperMinor:String(31-i*5)}));
  const terms={schema:'finnor.repeat-economics.v1',basisDigest:h(9),sales,options,stressedMonthNetMinor:'1',
    noAffiliatesOrSubsidies:true,replacementTeamOperating:true,allCostsAndLossesIncluded:true,sameRightsAndHorizon:true};
  const read=()=>reviewRepeatEconomics(terms,h(9),rows,11n,2n);
  expect(read()).toMatchObject({renewedGroups:2,preferredForReview:'EXPAND',expansionAuthorityGranted:false});
  terms.stressedMonthNetMinor='-1';
  expect(read()?.preferredForReview).toBeNull();
  options[2]!.lowerMinor='40'; options[2]!.upperMinor='50';
  expect(read()?.preferredForReview).toBe('LICENSE');
  options[1]!.upperMinor='40';
  expect(read()?.preferredForReview).toBeNull();
  sales[3]!.acceptedOrderAt=ts(1);
  expect(read()).toBeNull();
  sales[3]!.acceptedOrderAt=ts(day*3);
  rows[3]!.delivery.posting.collectionId='p0';
  expect(read()).toBeNull();
});
