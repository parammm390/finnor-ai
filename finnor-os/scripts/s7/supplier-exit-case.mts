/** Independent disposable buyer, valuer, Controller and bank records. Only
 * immutable identifiers cross from the supplier journey into these books. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {economicHash} from '../../packages/epistemic-runtime/src/economic-attribution';
import type {EconomicRef} from '../../packages/shared-types/src/economic-attribution';
import type {createEconomicLedger} from './ledger-fixture.mjs';

export async function exerciseExit(input:{
  variant:string; ledger:Awaited<ReturnType<typeof createEconomicLedger>>; principalId:string;
  posting:EconomicRef; mandate:EconomicRef; workId:string; effectId:string; receiptDigest:string;
  read:(path:string,query:Record<string,string>,identity?:'actor'|'other')=>Promise<Response>;
}) {
  const {variant,workId,effectId,receiptDigest,posting,mandate,ledger,read}=input;
  const path='works/'+workId, query={view:'supplier-economic-history',effectId,receiptDigest};
  const request={...query,review:'exit'};
  const plain=await read(path,query);
  const bytes=await plain.text();
  assert.equal(plain.status,200,bytes);
  const {history}=JSON.parse(bytes);
  assert.equal(bytes,JSON.stringify({history,receiptDigest}));
  const absent=await read('works/'+randomUUID(),request);
  const missing=await absent.text();
  assert.equal(absent.status,404);
  async function denied(response:Response) {
    assert.equal(response.status,404);
    assert.equal(await response.text(),missing);
  }
  const base={mandate,posting,workId,effectId,receiptDigest,entityId:'portfolio-co',currency:'USD'};
  async function publish(owner:string,key:string,claim:unknown) {
    const content={sourceOrigin:'GENERATED_CHALLENGE',independent:true,claim};
    const ref={owner,id:key,version:'supplier-exit-v1',contentDigest:economicHash(content)};
    const accepted=await ledger.publish({...ref,content});
    const check=await ledger.readReference(key);
    assert.deepEqual(check.body.receipt,accepted.body.receipt);
    return ref;
  }
  const asOf=new Date(), next=new Date(asOf), depositId=randomUUID(), refundId=randomUUID();
  next.setUTCFullYear(next.getUTCFullYear()+1);
  const expiry=new Date(+asOf+86400000).toISOString();
  const unitId='fixture-invoice-credit-'+workId,contractId='vendor-service-rebate';
  const terms={unitId,contractId,category:'service',termsRevision:'basis-1',switchOn:'2025-01-01',
    exclusions:'returns',projectedUnits:'100',priorUnitMinor:'100',contractedUnitMinor:'60'};
  const volume=await publish('DESTINATION_SOURCE','volume:'+posting.contentDigest,{
    workId,effectId,entityId:'portfolio-co',contractId,unitId,termsDigest:economicHash(terms),
    from:'2025-01-01',untilExclusive:'2025-04-01',receivedUnits:variant==='wrong-volume'?'91':'90',excludedUnits:'10'});
  const plan=await publish('INDEPENDENT_VALUER','decision:'+posting.contentDigest,{
    decisionId:'exit-1',entityId:'portfolio-co',embeddedOrigin:posting.id,currency:'USD',asOf:asOf.toISOString(),
    nextCloseAt:next.toISOString(),tailEndExclusiveAt:new Date(+next+86400000).toISOString(),expiresAt:expiry,
    executableBid:true,conflictCleared:true,approvedMarkRef:'mark',lpStatementRef:'statement',newCapitalMinor:'0',
    hurdleBps:'1500',sell:{enterpriseMinor:'100000',debtMinor:'0',saleCostsMinor:'0'},
    hold:{enterpriseMinor:'117000',debtMinor:'0',saleCostsMinor:'0'},
    alternative:{assetId:'other',capitalMinor:'100000',yearEndNetMinor:'111000',available:true},
    interests:[{vehicleId:'fund',kind:'FUND',shareBps:'7500',capitalMinor:'0',feeMinor:variant==='higher-fee'?'1800':'300'},
      {vehicleId:'side',kind:'CO_INVEST',shareBps:'2500',capitalMinor:'0',feeMinor:'100'}]});
  async function close(correction:EconomicRef|null) {
    const cut={...base,correction};
    const key=economicHash([posting.contentDigest,correction?.contentDigest??null]);
    const treasury=await publish('TREASURY_SOURCE','cash:'+economicHash(correction?refundId:depositId),{
      ...cut,entityId:variant==='foreign-bank'?'elsewhere':'portfolio-co',
      collection:{id:depositId,at:asOf.toISOString(),amountMinor:'3200'},
      refund:correction?{id:refundId,at:new Date().toISOString(),amountMinor:'3200'}:null});
    await publish('FINANCIAL_SOURCE','finance:'+key,{
      ...cut,terms,volume,plan,treasury,viewer:variant==='denied'?randomUUID():input.principalId,
      validUntil:variant==='stale-close'?asOf.toISOString():expiry,
      vehicles:['fund',variant==='foreign-vehicle'?'unrelated':'side'],journalMinor:correction?'0':'3200',
      bookedCashMinor:correction?'0':'3200',openLiabilityMinor:'0',correctionRoute:'WORKING_CAPITAL'});
  }
  await close(null);
  const isDenied=['denied','wrong-volume','foreign-bank','foreign-vehicle','stale-close'].includes(variant);
  const snapshots:unknown[]=[];
  const snapshot=async()=>{
    const response=await read(path,request);
    if(isDenied){await denied(response);return null;}
    const text=await response.text();
    assert.equal(response.status,200,text);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    const {history,financeReview:r}=JSON.parse(text);
    snapshots.push(JSON.parse(text));
    assert.equal(history.recognizedNetProfit,null);
    assert.equal(history.incrementalCash,null);
    assert.equal(r.executionAuthorityGranted,false);
    assert.equal(r.qualification,'GENERATED_CHALLENGE');
    assert.equal(r.projectedMinor,'4000');
    assert.equal(r.matchedUnits,'80');
    assert.equal(r.recognizedProfitMinor,null);
    assert.equal(r.additionalOperatingCreditMinor,'0');
    assert.equal(r.collections,null);
    assert.equal(r.service,null);
    assert.equal(r.originalChoice,variant==='higher-fee'?'REOPEN':'HOLD');
    return r;
  };
  const before=await snapshot();
  await denied(await read(path,request,'other'));
  await denied(await read(path,{...request,receiptDigest:'sha256:'+'a'.repeat(64)}));
  if(before) {
    assert.equal(before.holdMinor,'117000');
    assert.equal(before.journalMinor,'3200');
    assert.equal(before.bankMinor,'3200');
    assert.equal(before.choice,before.originalChoice);
  }
  return async(correction:EconomicRef)=>{
    await denied(await read(path,request)); // the old close cannot cover a later correction
    await close(correction);
    const after=await snapshot();
    const reopened=await snapshot();
    if(after){
      assert.equal(after.choice,'SELL');
      assert.equal(after.holdMinor,'113800');
      assert.equal(after.journalMinor,'0');
      assert.equal(after.bankMinor,'0');
      assert.equal(after.correctionId,correction.id);
      assert.deepEqual(after.interests.map((i:{holdMinor:string})=>i.holdMinor),
        [variant==='higher-fee'?'83550':'85050','28350']);
      assert.deepEqual(reopened.interests,after.interests);
      assert.equal(reopened.holdMinor,after.holdMinor);
    }
    const dir=process.env.FINNOR_PE_OBJECTIVE_EVIDENCE_DIR!;
    if(before){
      const desk=await read(path,{view:'desk'});
      assert.equal(desk.status,200);
      const witness=(await desk.json()).work.standingSettlement.find((row:{effectId:string})=>row.effectId===effectId).verifiedReceipt;
      await writeFile(join(dir,'exit-display.json'),JSON.stringify({witness,snapshots}),{flag:'wx',mode:0o600});
    }
    await writeFile(join(dir,'signed-exit.json'),
      JSON.stringify({variant,mandate,workId,before,after,reopened,defaultBytesChecked:true,foreignDenied:true,
        changedDigestDenied:true,staleCloseDenied:true}),{flag:'wx'});
  };
}
