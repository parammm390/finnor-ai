import {describe,it,expect} from 'vitest';
import {replayTreasuryOffers} from '../../packages/epistemic-runtime/src/treasury-reconciliation';

const basis = {
  tenantId:'tenant',workId:'work',principalId:'buyer',entityId:'entity',rights:'rights',
  originalDeadline:19,evidence:'source-17',revision:'17',currency:'USD',dates:[10,20,30,40,50],
  opening:'180',prior:'36',floor:'100',amendment:'0',collection:'62',lossLimit:'60',
  offers:[['both','both','60','0','NONE'],['one','one','44','0','NONE'],['fixed','one','39','6','FIXED'],
    ['contingent','one','39','6','ONLY_AGAINST_IRREVOCABLE_COLLECTION']].map(([id,routes,upfront,deferred,obligation])=>
    ({id,routes,upfront,deferred,obligation,termRef:'receipt-'+id,enforceable:true,availableAt:10,bindingUntil:51})),
  answer:{ref:'classification',recipient:'buyer',availableAt:10,expiresAt:19,allowed:true,route:'B',fee:'0'},
};
describe('Independent supplier finance reconstruction',()=>{
  it.each([['17',0,[84,100,99,105]],['18',3,[81,97,96,102]]] as const)(
    'replays every prefix, first breach and liability at revision %s',(revision,delta,minima)=>{
      const cut=replayTreasuryOffers({...basis,revision,amendment:String(delta),evidence:'source-'+revision},11);
      if (cut.status!=='REPLAYED') throw new Error(cut.status);
      expect(cut.executionAuthorityGranted).toBe(false);
      expect(cut.recognizedProfit).toBeNull();
      expect(cut.alternatives.map(x=>Number(x.worst))).toEqual(minima);
      for (const [i,a] of cut.alternatives.entries()) {
        expect(a.scenarios.map(s=>s.event)).toEqual(['early','late','absent']);
        for (const scenario of a.scenarios) {
          let held=36,balance=180-delta;
          for (const point of scenario.dates) {
            if (point.date===10) balance-=[60,44,39,39][i]!;
            if (point.date===30 && i===2) balance-=6;
            if ((point.date===20 && scenario.event==='early') || (point.date===40 && scenario.event==='late')) {
              balance+=62;
              if (i===3) balance-=6;
            }
            expect(Number(point.balance)).toBe(balance-held);
            expect(Number(point.headroom)).toBe(balance-held-100);
            expect(Number(point.unconditionalDue)).toBe(i===2 && point.date<30?6:0);
            const collected=scenario.event==='early'?20:scenario.event==='late'?40:Infinity;
            expect(Number(point.contingentOutstanding)).toBe(i===3 && point.date<collected?6:0);
          }
          expect(Number(scenario.loss)).toBe(180-delta-balance);
        }
      }
      expect(cut.alternatives[2]!.scenarios[1]!.firstBreach).toBe(30);
      expect(cut.alternatives[3]!.scenarios[2]!.dates.at(-1)!.contingentOutstanding).toBe('6');
    });
  it('does not trade away permission, loss limits or an enforceable term for liquidity',()=>{
    for (const change of [{answer:null},{answer:{...basis.answer,availableAt:11}},
      {answer:{...basis.answer,allowed:false}},{answer:{...basis.answer,recipient:'another'}},
      {answer:{...basis.answer,expiresAt:11}},{lossLimit:'38'},
      {offers:basis.offers.map(o=>({...o,enforceable:false}))}]) {
      const cut=replayTreasuryOffers({...basis,...change},11);
      if (cut.status!=='REPLAYED') throw new Error(cut.status);
      expect(cut.alternatives[3]!.exclusions.length).toBeGreaterThan(0);
    }
    expect(replayTreasuryOffers(basis,19).status).toBe('UNRESOLVED');
    expect(replayTreasuryOffers({...basis,dates:[10,10,30,40,50]},11).status).toBe('UNSUPPORTED');
  });
});
