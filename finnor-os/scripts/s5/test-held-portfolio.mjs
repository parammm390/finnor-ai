import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { verifyCanonicalResourceSchedules } from '../../packages/epistemic-runtime/src/allocation-resource-check.ts';
import { portfolioWire, hydrate, thirds, digest } from './held-portfolio-fixture.mjs';

const allKinds=['STOCK','CUMULATIVE_EXPENDITURE','FLOW','OCCUPANCY','EXPOSURE'];
const lowerError='OUTSTANDING_COMMITMENT_LOWER_ENVELOPE_INVALID';
export function controls(verify=verifyCanonicalResourceSchedules){
  const results=[];
  const check=(wire)=>verify(hydrate(wire));
  const test=(name,f)=>{f();results.push(name);};
  const make=(kinds=['CUMULATIVE_EXPENDITURE'])=>portfolioWire({periods:2,held:1,kinds});
  // Independent integer-thirds arithmetic for every returned upper witness and
  // result envelope. Does not call either implementation's rational operations.
  test('independent-all-periods-five-kinds',()=>{
    const wire=portfolioWire({periods:24,held:192,kinds:allKinds}), actual=check(wire);
    assert.deepEqual(actual.reasons,[]);assert.equal(actual.feasible,true);assert.equal(actual.witnesses.length,125);
    for(let i=0;i<5;i++){
      let prefix=0;const resource=wire.resources[i];
      assert.deepEqual(actual.envelopes[i],{resourceId:resource.resourceId,kind:resource.kind,unit:resource.unit,horizon:resource.horizon,
        quantities:['1',...Array(24).fill('0')],minimumQuantities:['1',...Array(24).fill('0')]});
      for(let t=0;t<=24;t++){
        let current=3*((i+t)%3+(t===0?1:0));
        for(let j=0;j<192;j++)current+=3+(j*7+t*5+i)%37;
        prefix+=current;const used=i<2?prefix:current;
        assert.deepEqual(actual.witnesses[i*25+t],{constraintId:'resource:'+resource.resourceId,scenarioId:'reviewed-rebate-slot',period:t,
          used:thirds(used),maximum:'1000000',margin:thirds(3000000-used)});
      }
    }
  });
  test('ordinary-empty-and-one-retained',()=>{
    const open=portfolioWire({periods:1,held:0,ordinary:true}), retired=portfolioWire({periods:1,held:1,ordinary:true});
    assert.equal(check(open).feasible,true);
    for(const status of ['RESERVED','CONSUMPTION_PENDING','UNKNOWN_OUTCOME','PARTIALLY_RECONCILED','SETTLED_RETAINED']){
      retired.outstanding[0].status=status;const r=check(retired);assert.equal(r.feasible,false);
      assert.deepEqual(r.witnesses.map(w=>w.margin),['-1','-1']);assert.equal(r.reasons.length,2);
    }
  });
  test('prefix-not-pointwise-and-no-cross-receipt-netting',()=>{
    for(const kind of allKinds){const w=make([kind]),e=w.outstanding[0].envelopes[0];
      e.quantities=['5','0','0'];e.minimumQuantities=['0','4','0'];
      assert.equal(check(w).feasible,['STOCK','CUMULATIVE_EXPENDITURE'].includes(kind));
      e.quantities=['0','5','0'];e.minimumQuantities=['1','0','0'];
      const other=structuredClone(w.outstanding[0]);other.reservationRef.id+=':other';other.envelopes[0].minimumQuantities=['0','0','0'];other.envelopes[0].quantities=['99','99','99'];w.outstanding.unshift(other);
      assert.deepEqual(check(w).reasons,[lowerError]);
    }
  });
  test('negative-covenant-uses-lower-envelope',()=>{
    const w=make(['CUMULATIVE_EXPENDITURE','OCCUPANCY']), [a,b]=w.resources;
    for(const r of w.resources)r.existingUse=['0','0','0'];
    const [ae,be]=w.outstanding[0].envelopes;ae.quantities=['6','2','0'];ae.minimumQuantities=['1','2','0'];be.quantities=['0','4','4'];be.minimumQuantities=['0','0','0'];
    const covenant={id:'lower-leg',sourceRef:a.sourceRef,rightsRef:a.rightsRef,unit:a.unit,terms:[{resourceId:a.resourceId,coefficient:'-2',coefficientUnit:`${a.unit}/${a.unit}`},{resourceId:b.resourceId,coefficient:'3',coefficientUnit:`${a.unit}/${b.unit}`}],periods:[0,1,2],maximum:'3',safetyMargin:'0',basis:'CANONICAL_RESOURCE_USAGE'};
    a.covenants=[covenant];const out=check(w);assert.deepEqual(out.witnesses.slice(-3).map(x=>x.used),['-1','4','4']);assert.equal(out.feasible,false);assert.equal(out.reasons.length,2);
  });
  test('refuses-metadata-identity-and-visibility-faults',()=>{
    for(const [edit,expected] of [[w=>{w.outstanding[0].envelopes[0].unit='other'},'OUTSTANDING_COMMITMENT_RESOURCE_SEMANTICS_UNRESOLVED'],[w=>{w.outstanding[0].envelopes[0].minimumQuantities.pop()},'OUTSTANDING_COMMITMENT_RESOURCE_SEMANTICS_UNRESOLVED'],[w=>{w.resources[0].revoked=true},'RESOURCE_REVOKED:'],[w=>{w.resources[0].validUntil=w.knowledgeAt},'RESOURCE_KNOWLEDGE_OR_EXPIRY:'],[w=>{w.resources[0].availability[2]={amount:null,basis:'UNKNOWN'}},'RESOURCE_AVAILABILITY_UNRESOLVED:'],[w=>{w.outstanding[0].effectRefs=[w.resources[0].ref]},'RESERVATION_EFFECT_STAGE_INCONSISTENT']]){
      const w=make();edit(w);const out=check(w);assert.equal(out.feasible,false);assert.ok(out.reasons.some(x=>x.startsWith(expected)));
    }
    const duplicate=make();duplicate.outstanding.push(structuredClone(duplicate.outstanding[0]));assert.throws(()=>check(duplicate),e=>e.code==='LIMIT_EXCEEDED');
  });
  test('preserves-error-precedence-and-codec-bounds',()=>{
    for(const [u,l,code,detail] of [[['bad','0','0'],['1'+'0'.repeat(31),'0','0'],'INVALID_CANDIDATE','Unsupported derived exact quantity'],
      [['0','bad','0'],['0','0','1'+'0'.repeat(31)],'LIMIT_EXCEEDED','Derived accounting magnitude exceeds domain'],
      [['0','r3q:2/4','0'],['0','0','0'],'INVALID_CANDIDATE','Noncanonical rational ledger encoding']]){
      const w=make(),e=w.outstanding[0].envelopes[0];e.quantities=u;e.minimumQuantities=l;assert.throws(()=>check(w),e=>e.code===code&&e.message===detail);
    }
  });
  return {groups:results,controlDigest:digest(results)};
}
if(import.meta.url===pathToFileURL(resolve(process.argv[1])).href)console.log(JSON.stringify(controls()));
