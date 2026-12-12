// Deterministic, disposable S5 inputs. References do not carry live authority.
import { createHash } from 'node:crypto';
import { allocationDerivedQuantity, allocationRef, parseAllocationResource } from '../../packages/epistemic-runtime/src/allocation-contracts.ts';
export const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export const knowledgeAt = '2026-01-01T00:00:00.000Z';
export const states = ['RESERVED', 'CONSUMPTION_PENDING', 'UNKNOWN_OUTCOME', 'PARTIALLY_RECONCILED', 'SETTLED_RETAINED'];
const owner = id => ({owner:'BUSINESS_OWNER', id, version:'fixture-v1', contentDigest:digest(id)});
const ref = id => ({owner:'S5', id, version:'fixture-v1', contentDigest:digest(id)});
export const thirds = n => n % 3 === 0 ? String(n / 3) : `r3q:${n}/3`;

export function portfolioWire({periods, held, kinds = ['CUMULATIVE_EXPENDITURE'], ordinary = false}) {
  const startAt = knowledgeAt, horizon = {startAt, periodMs:3600000, periods};
  const repeat = f => Array.from({length:periods+1}, (_,t) => f(t));
  const resources = kinds.map((kind,i) => {
    const id = `disposable-reviewed-slot-${i}`, sourceRef = owner(`fixture-source-${i}`);
    // Same disposable slot resource declaration and one-unit path as the V5
    // reviewed-rebate owner; the stress case extends the legal horizon and holds.
    const body = parseAllocationResource({schema:'finnor.allocation-resource.v1',resourceId:id,
      tenantId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',ownerRef:owner('fixture-owner'),
      legalEntityRef:owner('fixture-entity'),scopeRef:owner('fixture-entity'),permittedRoots:[{entityType:'pe_deal',entityId:'fixture-deal'}],
      rightsRef:sourceRef.id,sourceRef,unit:'test-award-slot',currency:null,kind,resourceClass:'OPERATIONAL_CAPACITY',horizon,
      asOf:startAt,knowledgeAt:startAt,validUntil:'2026-01-03T00:00:00.000Z',beliefPins:[],
      availability:repeat(()=>({amount:ordinary?'1':'1000000',basis:'REPORTED_AVAILABLE'})),
      existingUse:repeat(t=>ordinary?'0':String((i+t)%3)),safetyMargin:'0',covenants:[],revoked:false,
      qualification:'AUTHENTICATED_OWNER_ASSERTION_UNADMITTED'});
    return {...structuredClone(body),ref:allocationRef('S5','resource',body),revision:1,priorRef:null};
  });
  const outstanding = Array.from({length:held}, (_,j) => ({reservationRef:ref('held-'+j),
    ...(j % 2 ? {certificateRef:ref('certificate-'+j)} : {demandRef:ref('demand-'+j)}),
    status:states[j%states.length],policyRefs:[],effectRefs:[],envelopes:resources.map((r,i) => ({
      resourceId:r.resourceId,unit:r.unit,kind:r.kind,horizon,
      quantities:repeat(t=>ordinary?String(t===0?1:0):thirds(3 + (j*7+t*5+i)%37)),
      minimumQuantities:repeat(t=>ordinary?String(t===0?1:0):thirds((j+t+i)%3))}))}));
  return {knowledgeAt,horizon,resources,outstanding,paths:[{id:'reviewed-rebate-slot',increment:Object.fromEntries(resources.map(r=>[r.resourceId,repeat(t=>String(t===0?1:0))]))}]};
}
export function hydrate(wire) {
  return {...wire,paths:wire.paths.map(path=>({...path,increment:new Map(Object.entries(path.increment).map(([id,values])=>[id,values.map(allocationDerivedQuantity)]))}))};
}
