import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AllocationResource, AllocationResourceInput, CanonicalAllocationProblem, JointAllocationModel, S5ExperienceEvent, EconomicMandate, ExperimentRef } from '@finnor/shared-types';
import { ExperimentRefSchema } from './experiments';
import { parseEconomicMandate, assertContingentPolicy, immutableControl } from './control-contracts';
import { canonicalJson, epistemicHash } from './source-precedence';
import { ExperimentRational, ER_ZERO } from './experiment-numerics';
import { assertOperatingCashCorrespondence } from './operating-profit-allocation';
import { originalPortfolioPopulation } from './project-z/z1-shared-work/portfolio-population';

export class AllocationContractError extends Error {
  constructor(readonly code: 'INVALID_REQUEST' | 'PERMITTED_CONTEXT_UNAVAILABLE' | 'STALE_INPUT' | 'LIMIT_EXCEEDED' | 'IDEMPOTENCY_CONFLICT' | 'BLOCKED_AUTHORITY' | 'INVALID_CANDIDATE', message: string) {
    super(message); this.name = 'AllocationContractError';
  }
}
export const S5_INLINE_POLICIES = 32;
export const S5_MAX_POLICIES = 4096;
export const S5_MAX_POLICY_BYTES = 64 * 1024 * 1024;
export const S5_VERSION = 's5-joint-finite-v1' as const;
export const ALLOCATION_ADMISSION = Object.freeze({executionAuthorityGranted:false as const, appendAuthorityGranted:false as const, protectedReceipt:null, methodAdmitted:false as const});
const text = z.string().min(1).max(256), time = z.string().datetime({offset:true});
const quantity = z.string().max(258).regex(/^-?(?:0|[1-9]\d*)(?:(?:\.\d{1,18})|(?:\/[1-9]\d{0,127}))?$/);
const resourceQuantity=quantity.refine(s=>!s.includes('/'),'Legacy resource v1 requires its registered decimal encoding');
const nonnegative = resourceQuantity.refine(s => !s.startsWith('-'), 'Negative resource quantity');
const horizon = z.object({startAt:time,periodMs:z.number().int().positive().max(31536000000),periods:z.number().int().min(1).max(24)}).strict();
const pin = z.object({tenantId:z.string().uuid(),principalId:z.string().uuid(),root:z.object({entityType:text,entityId:text}).strict(),validAt:time,knowledgeAt:time,dependencyDigest:text,rightsRevision:z.number().int().nonnegative(),interpretationVersion:text}).strict();
const covenant = z.object({id:text,sourceRef:ExperimentRefSchema,rightsRef:text,unit:text,
  terms:z.array(z.object({resourceId:text,coefficient:resourceQuantity,coefficientUnit:text}).strict()).min(1).max(16),periods:z.array(z.number().int().min(0).max(24)).min(1).max(25),
  maximum:nonnegative,safetyMargin:nonnegative,basis:z.literal('CANONICAL_RESOURCE_USAGE')}).strict();
export const AllocationResourceInputSchema = z.object({schema:z.literal('finnor.allocation-resource.v1'),resourceId:z.string().min(1).max(80).regex(/^[A-Za-z0-9:_-]+$/),tenantId:z.string().uuid(),
  ownerRef:ExperimentRefSchema,legalEntityRef:ExperimentRefSchema,scopeRef:ExperimentRefSchema,permittedRoots:z.array(z.object({entityType:text,entityId:text}).strict()).min(1).max(32),rightsRef:text,unit:text,currency:z.string().regex(/^[A-Z]{3}$/).nullable(),kind:z.enum(['STOCK','FLOW','OCCUPANCY','CUMULATIVE_EXPENDITURE','EXPOSURE']),resourceClass:z.enum(['CASH','BORROWING_HEADROOM','COMMITTED_CAPITAL','OPERATIONAL_CAPACITY','HUMAN_ATTENTION','COMPUTE','INQUIRY_EXPOSURE','COUNTERPARTY_EXPOSURE','OTHER_RESTRICTED']),
  horizon,sourceRef:ExperimentRefSchema,asOf:time,knowledgeAt:time,validUntil:time,beliefPins:z.array(pin).max(32),
  availability:z.array(z.object({amount:nonnegative.nullable(),basis:z.enum(['REPORTED_AVAILABLE','UNCERTAIN_PROCEEDS','UNKNOWN'])}).strict()).min(2).max(25),
  existingUse:z.array(nonnegative).min(2).max(25),safetyMargin:nonnegative,covenants:z.array(covenant).max(32),revoked:z.boolean(),qualification:z.literal('AUTHENTICATED_OWNER_ASSERTION_UNADMITTED')}).strict();
export const AllocationDemandBindingSchema = z.object({policyRef:ExperimentRefSchema,dimensionId:text,component:z.enum(['TOTAL','OCCUPANCY']),resourceId:text,conversion:z.literal('IDENTICAL_UNIT_NO_CONVERSION')}).strict();
export const AllocationFundingSchema = z.object({policyRef:ExperimentRefSchema,actionCostResourceId:text.nullable(),terminalLiabilityResourceId:text.nullable(),humanSecondsResourceId:text.nullable(),operatingCash:z.object({schema:z.literal('finnor.s5.operating-cash-binding.v1'),resourceId:text,basis:z.literal('GROSS_OUTFLOWS_NO_FORECAST_PROCEEDS')}).strict().optional()}).strict();
const jointModelSchema = z.object({schema:z.enum(['finnor.joint-allocation-model.v1','finnor.joint-allocation-model.exact.v2']),ref:ExperimentRefSchema,tenantId:z.string().uuid(),principalId:z.string().uuid(),mandateRef:ExperimentRefSchema,rightsRef:text,
  sourceRefs:z.array(ExperimentRefSchema).min(1).max(128),knowledgeAt:time,validUntil:time,qualification:z.literal('SUPPLIED_JOINT_FINITE_SCENARIOS_UNADMITTED'),ambiguity:z.literal('FIXED_COMPLETE_JOINT_PATHS_NO_PROBABILITIES'),
  completeness:z.literal('ALL_MATERIAL_INTERFERENCE_AND_COMPATIBILITY_DECLARED'),assumptions:z.array(z.string().min(1).max(2048)).min(1).max(64),omittedModelGap:z.literal('UNKNOWN'),identificationGap:z.literal('UNKNOWN'),
  scenarios:z.array(z.object({id:text,sharedMechanismRef:ExperimentRefSchema,operatingWorldId:z.string().min(1).max(512).optional(),policyPaths:z.array(z.object({policyRef:ExperimentRefSchema,nodeIds:z.array(text).min(1).max(24)}).strict()).min(1).max(S5_MAX_POLICIES),
    baseValue:quantity,terms:z.array(z.object({policyIds:z.array(text).min(1).max(32),value:quantity,evidenceRef:ExperimentRefSchema}).strict()).max(S5_MAX_POLICIES + 512)}).strict()).min(1).max(32),
  choiceConstraints:z.array(z.object({id:text,policyIds:z.array(text).min(1).max(S5_MAX_POLICIES),minimum:z.number().int().nonnegative().max(32),maximum:z.number().int().nonnegative().max(32),sourceRef:ExperimentRefSchema}).strict()).max(128)}).strict();

export const sameAllocationRef = (a:unknown,b:unknown):boolean => epistemicHash(a) === epistemicHash(b);
function observationKeyMatches(key:string,observations:unknown):boolean {try{return sameAllocationRef(JSON.parse(key),observations);}catch{return false;}}
export function allocationRef(owner:string,prefix:string,body:unknown,version:string=S5_VERSION):ExperimentRef {
  const digest=epistemicHash(body);return {owner,id:`${prefix}:${digest}`,version,contentDigest:digest};
}
// Byte-for-byte canonical JSON without creating a portfolio-sized hash preimage string.
export function allocationProblemRef(body: Omit<CanonicalAllocationProblem, 'ref'>): ExperimentRef {
  if (body.policies.length <= S5_INLINE_POLICIES) return allocationRef('S5','allocation-problem',body);
  const hash=createHash('sha256');hash.update('{');
  let first=true;
  for(const [key,value] of Object.entries(body).filter(([,value])=>value!==undefined).sort(([a],[b])=>a.localeCompare(b))){
    if(!first)hash.update(',');
    first=false;
    hash.update(JSON.stringify(key)+':');
    if(key!=='policies'){hash.update(canonicalJson(value));continue;}
    hash.update('[');
    for(const [index,policy] of body.policies.entries()){
      if(index)hash.update(',');
      hash.update(canonicalJson(policy));
    }
    hash.update(']');
  }
  const contentDigest=hash.update('}').digest('hex');
  return {owner:'S5',id:`allocation-problem:${contentDigest}`,version:S5_VERSION,contentDigest};
}
export function allocationQuantity(s:string):ExperimentRational {
  if(typeof s==='string'&&s.startsWith('r3q:'))return allocationRationalLedgerQuantity(s);
  if(!quantity.safeParse(s).success)throw new AllocationContractError('INVALID_REQUEST','Unsupported exact finite quantity');
  if(s.includes('/')){const [n,d]=s.split('/');const value=new ExperimentRational(BigInt(n!),BigInt(d!));if((value.n<0n?-value.n:value.n)>1000000000000n*value.d)throw new AllocationContractError('LIMIT_EXCEEDED','Quantity magnitude exceeds registered domain');return value;}
  const negative=s.startsWith('-'),[w,f='']=s.replace('-','').split('.');
  const v=new ExperimentRational((negative?-1n:1n)*BigInt(w!+f),10n**BigInt(f.length));
  if((v.n<0n?-v.n:v.n)>1000000000000n*v.d)throw new AllocationContractError('LIMIT_EXCEEDED','Quantity magnitude exceeds registered domain');return v;
}
/** Derived sums/products keep separate limits from external supplied quantities. */
export function allocationDerivedQuantity(s:string):ExperimentRational {
  if(typeof s==='string'&&s.startsWith('r3q:'))return allocationRationalLedgerQuantity(s);
  if(typeof s!=='string'||s.length>96||!/^[-]?(?:0|[1-9]\d*)(?:\.\d{1,48})?$/.test(s))throw new AllocationContractError('INVALID_CANDIDATE','Unsupported derived exact quantity');
  const negative=s.startsWith('-'),[whole,fraction='']=s.replace('-','').split('.');const q=new ExperimentRational((negative?-1n:1n)*BigInt(whole!+fraction),10n**BigInt(fraction.length));
  if((q.n<0n?-q.n:q.n)>10n**30n*q.d)throw new AllocationContractError('LIMIT_EXCEEDED','Derived accounting magnitude exceeds domain');return q;
}
/** Versioned derived-ledger codec. External v1 resource/model schemas retain
 * their finite-decimal domain. No numerical conversion or tolerance is used. */
export function allocationRationalLedgerQuantity(s:string):ExperimentRational {
  const match=typeof s==='string'&&s.length<=264?/^r3q:(-?(?:0|[1-9]\d{0,127}))\/([1-9]\d{0,127})$/.exec(s):null;
  if(!match||match[1]!.length>128)throw new AllocationContractError('INVALID_CANDIDATE','Unsupported rational ledger encoding');
  const q=new ExperimentRational(BigInt(match[1]!),BigInt(match[2]!));
  if(`r3q:${q.n}/${q.d}`!==s)throw new AllocationContractError('INVALID_CANDIDATE','Noncanonical rational ledger encoding');
  if((q.n<0n?-q.n:q.n)>10n**30n*q.d)throw new AllocationContractError('LIMIT_EXCEEDED','Rational ledger magnitude exceeds domain');
  return q;
}
export function allocationDecimal(v:ExperimentRational):string {
  let d=v.d,two=0,five=0;while(d%2n===0n){d/=2n;two++;}while(d%5n===0n){d/=5n;five++;}
  if(d!==1n){
    const encoded=`r3q:${v.n}/${v.d}`;allocationRationalLedgerQuantity(encoded);return encoded;
  }
  const digits=Math.max(two,five);if(digits>48)throw new AllocationContractError('LIMIT_EXCEEDED','Accounting precision exceeds bounded checker');
  const scale=10n**BigInt(digits),n=(v.n<0n?-v.n:v.n)*(scale/v.d),s=n.toString().padStart(digits+1,'0');
  const f=digits?s.slice(-digits).replace(/0+$/,''):'';return `${v.n<0n&&n?'-':''}${digits?s.slice(0,-digits):s}${f?`.${f}`:''}`;
}
/** Conservatively rounded UP for a displayed normalized upper bound. */
export function allocationRatioUpper(n:ExperimentRational,d:ExperimentRational):string {
  if(n.n<0n||d.n<=0n)throw new AllocationContractError('INVALID_CANDIDATE','Invalid gap normalization');
  const scale=1000000000000n,num=n.n*d.d*scale,den=n.d*d.n;
  return allocationDecimal(new ExperimentRational((num+den-1n)/den,scale));
}
export function allocationNumber(v:number):ExperimentRational {
  if(!Number.isFinite(v))throw new AllocationContractError('INVALID_REQUEST','Nonfinite policy quantity');
  let s=String(v);if(/[eE]/.test(s)){
    const [mantissa,exponent]=s.toLowerCase().split('e'),negative=mantissa!.startsWith('-'),parts=mantissa!.replace('-','').split('.'),digits=parts.join(''),point=parts[0]!.length+Number(exponent);
    s=(negative?'-':'')+(point<=0?'0.'+'0'.repeat(-point)+digits:point>=digits.length?digits+'0'.repeat(point-digits.length):digits.slice(0,point)+'.'+digits.slice(point));
  }return allocationQuantity(s);
}
function unique(values:string[],reason:string):void {if(new Set(values).size!==values.length)throw new AllocationContractError('INVALID_REQUEST',reason);}
function parsed<T>(schema:z.ZodTypeAny,value:unknown):T {
  const result=schema.safeParse(value);if(!result.success)throw new AllocationContractError('INVALID_REQUEST','Unsupported or incomplete S5 contract');return result.data as T;
}
export function parseAllocationResource(value:unknown):AllocationResourceInput {
  const r=parsed<AllocationResourceInput>(AllocationResourceInputSchema,value),length=r.horizon.periods+1;
  if(r.ownerRef.owner!=='BUSINESS_OWNER'||r.availability.length!==length||r.existingUse.length!==length||Date.parse(r.asOf)>Date.parse(r.knowledgeAt)||Date.parse(r.validUntil)<=Date.parse(r.knowledgeAt))throw new AllocationContractError('INVALID_REQUEST','Resource owner, clocks or temporal schedules differ');
  if(r.currency!==null&&r.unit!==r.currency)throw new AllocationContractError('INVALID_REQUEST','Currency resource unit requires an explicit identical currency; conversion is unsupported');
  for(const q of [...r.existingUse,r.safetyMargin,...r.availability.flatMap(a=>a.amount===null?[]:[a.amount])])allocationQuantity(q);
  unique(r.covenants.map(c=>c.id),'Duplicate canonical covenant');
  for(const c of r.covenants){unique(c.periods.map(String),'Duplicate covenant period');unique(c.terms.map(t=>t.resourceId),'Duplicate covenant resource');
    if(c.periods.some(t=>t>r.horizon.periods)||c.rightsRef!==r.rightsRef)throw new AllocationContractError('INVALID_REQUEST','Covenant horizon or rights differ');
    for(const q of [c.maximum,c.safetyMargin,...c.terms.map(t=>t.coefficient)])allocationQuantity(q);
  }return immutableControl(r);
}
export function parseJointAllocationModel(value:unknown):JointAllocationModel {
  const m=parsed<JointAllocationModel>(jointModelSchema,value),{ref,...body}=m;
  if(body.schema==='finnor.joint-allocation-model.v1'&&body.scenarios.some(s=>[s.baseValue,...s.terms.map(t=>t.value)].some(v=>v.includes('/'))))throw new AllocationContractError('INVALID_REQUEST','Rational supplied joint values require the versioned exact joint model');
  if(!sameAllocationRef(ref,allocationRef('BUSINESS_OWNER','joint-allocation-model',body,body.schema==='finnor.joint-allocation-model.exact.v2'?'s5-joint-model-exact-v2':'s5-joint-model-v1')))throw new AllocationContractError('INVALID_REQUEST','Joint model exact supplied unadmitted commitment differs');
  unique(m.scenarios.map(s=>s.id),'Duplicate joint scenario');unique(m.choiceConstraints.map(c=>c.id),'Duplicate joint choice constraint');
  for(const s of m.scenarios){unique(s.policyPaths.map(p=>p.policyRef.id),'Duplicate scenario policy');allocationQuantity(s.baseValue);
    unique(s.terms.map(t=>[...t.policyIds].sort().join('|')),'Duplicate joint value monomial');for(const t of s.terms){unique(t.policyIds,'Duplicate joint term policy');allocationQuantity(t.value);}}
  for(const c of m.choiceConstraints){unique(c.policyIds,'Duplicate choice policy');if(c.minimum>c.maximum||c.maximum>c.policyIds.length)throw new AllocationContractError('INVALID_REQUEST','Unsupported choice cardinality');}
  return immutableControl(m);
}
const verifiedProblems = new WeakSet<CanonicalAllocationProblem>();
export function isImmutableAllocationProblem(problem: CanonicalAllocationProblem): boolean {
  return verifiedProblems.has(problem);
}
/** Reuse structural verification only for this deeply immutable preimage in
 * this process. Worker and durable readbacks still verify their own preimages. */
export function immutableAllocationProblem(body: Omit<CanonicalAllocationProblem, 'ref'>): CanonicalAllocationProblem {
  const problem=immutableControl({...body,ref:allocationProblemRef(body)});
  assertAllocationProblem(problem);
  verifiedProblems.add(problem);
  return problem;
}

export function assertAllocationProblem(p:CanonicalAllocationProblem):void {
  if(verifiedProblems.has(p))return;
  const {ref,...body}=p;if(p.schema!=='finnor.allocation-problem.v1'||p.methodVersion!==S5_VERSION||!sameAllocationRef(ref,allocationProblemRef(body)))throw new AllocationContractError('INVALID_REQUEST','Canonical problem commitment differs');
  const m=parseEconomicMandate(p.mandate,{operatingProfit:true}),joint=parseJointAllocationModel(p.jointModel);
  const needsExact=p.policies.some(policy=>policy.exactProfile)||joint.schema==='finnor.joint-allocation-model.exact.v2'||p.outstanding.some(row=>row.envelopes.some(e=>[...e.quantities,...e.minimumQuantities].some(q=>q.includes('/'))));
  if(needsExact&&p.quantityEncoding!=='DECIMAL_OR_RATIONAL_V2'||p.quantityEncoding!==undefined&&p.quantityEncoding!=='DECIMAL_OR_RATIONAL_V2')throw new AllocationContractError('INVALID_REQUEST','Canonical exact quantities require the versioned rational encoding binding');
  if(p.snapshotDigest!==epistemicHash({resources:p.resources,outstanding:p.outstanding})||!Number.isFinite(Date.parse(p.knowledgeAt))||!Number.isFinite(Date.parse(p.validUntil))||Date.parse(p.knowledgeAt)<Date.parse(m.knowledgeAt)||Date.parse(p.validUntil)>Date.parse(m.validUntil))throw new AllocationContractError('INVALID_REQUEST','Original resource snapshot or mandate knowledge cut differs');
  if(p.tenantId!==m.tenantId||p.principalId!==m.principalId||p.episodeId!==m.episodeId||!sameAllocationRef(joint.mandateRef,m.ref)||joint.tenantId!==p.tenantId||joint.principalId!==p.principalId||joint.rightsRef!==m.rightsRef||m.ambiguity.kind!=='ROBUST_FIXED_JOINT_SCENARIOS')throw new AllocationContractError('INVALID_REQUEST','Joint mandate, identity or uncertainty semantics differ');
  if(!p.policies.length||p.policies.length>S5_MAX_POLICIES||!p.resources.length||p.resources.length>16||!originalPortfolioPopulation(p.outstanding).valid)throw new AllocationContractError('LIMIT_EXCEEDED','Canonical clearing cardinality exceeded');
  unique(p.policies.map(x=>x.ref.id),'Duplicate policy');unique(p.resources.map(x=>x.resourceId),'Duplicate resource');
  const policies=new Map(p.policies.map(x=>[x.ref.id,x])),resources=new Map(p.resources.map(x=>[x.resourceId,x]));
  for(const r of p.resources){const {ref:rr,revision,priorRef,...input}=r;parseAllocationResource(input);
    if(rr.owner!=='S5'||rr.version!==S5_VERSION||rr.contentDigest!==epistemicHash({...input,revision,priorRef})||rr.id!==`allocation-resource:${r.resourceId}:${revision}:${rr.contentDigest}`||r.tenantId!==p.tenantId||r.rightsRef!==m.rightsRef||!sameAllocationRef(r.horizon,m.horizon))throw new AllocationContractError('INVALID_REQUEST','Resource revision, rights, owner or horizon differs');
    for(const c of r.covenants)for(const t of c.terms){const named=resources.get(t.resourceId);if(!named||t.coefficientUnit!==`${c.unit}/${named.unit}`)throw new AllocationContractError('INVALID_REQUEST','Covenant references unavailable resource or incompatible coefficient unit');}
  }
  const nodesByPolicy=new Map(p.policies.map(policy=>[policy.ref.id,new Map(policy.nodes.map(node=>[node.id,node]))]));
  for(const policy of p.policies){assertContingentPolicy(policy);
    const nodes=nodesByPolicy.get(policy.ref.id)!;
    const demands=new Map([...policy.demand.branches].reverse().map(branch=>[branch.nodeId,branch]));
    const actions=new Map(policy.problem.actions.map(action=>[action.id,action]));
    if(policy.nodes.length>joint.scenarios.length*m.horizon.periods)throw new AllocationContractError('LIMIT_EXCEEDED','Complete common-path domain cannot cover this policy tree');
    if(policy.tenantId!==p.tenantId||policy.principalId!==p.principalId||!sameAllocationRef(policy.mandateRef,m.ref)||policy.bindings.rightsRef!==m.rightsRef||policy.resultState!=='POLICY_AVAILABLE')throw new AllocationContractError('INVALID_REQUEST','Policy is not a current qualified mutually consistent mandate');
    const {contentDigest,...demand}=policy.demand;if(epistemicHash(demand)!==contentDigest||!sameAllocationRef(demand.existingObligations,policy.problem.obligations)||!sameAllocationRef(demand.dimensions,m.resources.dimensions)||!sameAllocationRef(demand.couplings,m.resources.couplings))throw new AllocationContractError('INVALID_REQUEST','Demand commitment differs from original S4 policy');
    if(policy.problem.continuation)throw new AllocationContractError('INVALID_REQUEST','Continuation resource accounting requires linked qualified S6 reconciliation; initial full policies only');
    if(policy.problem.obligations.some(o=>o.status!=='SETTLED'||o.terminalLiability!==0))throw new AllocationContractError('INVALID_REQUEST','Policy obligations require exact qualified S6 resource and residual-liability accounting');
    unique(policy.nodes.map(n=>n.id),'Duplicate policy node');
    if(policy.nodes.length>50000||policy.demand.branches.length!==policy.nodes.length)throw new AllocationContractError('LIMIT_EXCEEDED','Policy demand topology incomplete or unbounded');
    const parentCounts=new Map<string,number>();
    for(const node of policy.nodes){const action=actions.get(node.actionId),d=demands.get(node.id);
      if(!action||!d||d.actionId!==node.actionId||d.period!==node.period||!sameAllocationRef(d.total,action.resources)||!sameAllocationRef(d.occupancy,action.occupancy)||d.occupationPeriods!==action.occupationPeriods||node.actionHistory.length!==node.period||node.observations.some(o=>o.availablePeriod>node.period))throw new AllocationContractError('INVALID_REQUEST','Original S4 action/demand or lawful observation binding differs');
      if(node.period<action.earliestPeriod||node.period>action.lastPeriod||node.period>=m.horizon.periods)throw new AllocationContractError('INVALID_REQUEST','Policy action outside exact authorized time');
      for(const observation of node.observations){const instrument=policy.problem.observations.find(i=>i.id===observation.instrumentId),inquiry=policy.problem.actions.find(a=>a.protocolRef?.id===observation.instrumentId);
        const delay=instrument?.delayPeriods??inquiry?.informationDelayPeriods;
        if(delay===undefined||observation.availablePeriod<delay||!node.actionHistory[observation.availablePeriod-delay]||instrument&&(!instrument.afterActionIds.includes(node.actionHistory[observation.availablePeriod-delay]!)||!(instrument.exact?.tokens.includes(observation.token)??instrument.bins.some(b=>b.category===observation.token)))||inquiry&&node.actionHistory[observation.availablePeriod-delay]!==inquiry.id)throw new AllocationContractError('INVALID_REQUEST','Policy contingency sees unregistered or premature private information');}
      for(const branch of node.branches){const child=nodes.get(branch.childId);parentCounts.set(branch.childId,(parentCounts.get(branch.childId)??0)+1);
        if(!child||child.period!==node.period+1||!sameAllocationRef(child.actionHistory,[...node.actionHistory,node.actionId])||!observationKeyMatches(branch.observationKey,child.observations)||!child.observations.every(o=>o.availablePeriod<=child.period)||!policy.demand.branches.some(d=>d.nodeId===child.id&&d.parentNodeId===node.id))throw new AllocationContractError('INVALID_REQUEST','Policy branch uses unsupported history or topology');}
      if((node.period===m.horizon.periods-1)!==(node.branches.length===0))throw new AllocationContractError('INVALID_REQUEST','Policy omits a full consequence horizon');
    }
    if(!policy.nodes.some(n=>n.id===policy.rootNodeId&&n.period===0)||policy.nodes.some(n=>n.id===policy.rootNodeId?parentCounts.has(n.id):parentCounts.get(n.id)!==1))throw new AllocationContractError('INVALID_REQUEST','Policy root or unique branch ownership differs');
  }
  const bindingKeys=p.demandBindings.map(b=>`${b.policyRef.id}|${b.dimensionId}|${b.component}`);
  unique(bindingKeys,'Duplicate resource demand binding');
  const boundDemand=new Set(bindingKeys);
  for(const b of p.demandBindings){const policy=policies.get(b.policyRef.id),resource=resources.get(b.resourceId),dimension=m.resources.dimensions.find(d=>d.id===b.dimensionId);
    if(!policy||!sameAllocationRef(b.policyRef,policy.ref)||!resource||!dimension||dimension.unit!==resource.unit||!dimension.resourceClass||dimension.resourceClass!==resource.resourceClass||b.conversion!=='IDENTICAL_UNIT_NO_CONVERSION'||(b.component==='OCCUPANCY')!==['OCCUPANCY','EXPOSURE'].includes(resource.kind))throw new AllocationContractError('INVALID_REQUEST','Demand identity, semantic class, stock/occupancy or exact unit binding differs');
    if(!policy.bindings.beliefPins.length||policy.bindings.beliefPins.some(pin=>!resource.permittedRoots.some(root=>sameAllocationRef(root,pin.root))))throw new AllocationContractError('INVALID_REQUEST','Policy entity is outside the explicit permitted resource scope');}
  unique(p.funding.map(f=>f.policyRef.id),'Duplicate policy funding');
  const funding=new Map(p.funding.map(f=>[f.policyRef.id,f]));
  if(p.funding.length!==p.policies.length)throw new AllocationContractError('INVALID_REQUEST','Every policy requires explicit cost/tail/human funding semantics');
  for(const policy of p.policies){const f=funding.get(policy.ref.id);if(!f||!sameAllocationRef(f.policyRef,policy.ref))throw new AllocationContractError('INVALID_REQUEST','Funding policy differs');
    const fundingPairs:Array<[string|null,string,number[]]>= [[f.actionCostResourceId,m.utility.unit,m.utility.operatingProfit?[]:policy.problem.actions.map(a=>a.cost)],[f.terminalLiabilityResourceId,m.utility.operatingProfit?.currency??m.utility.unit,[m.utility.tail.terminalLiability,...policy.problem.actions.map(a=>a.tailLiability)]],[f.humanSecondsResourceId,'seconds',policy.problem.actions.map(a=>a.humanSeconds)]];
    for(const [id,unit,amounts]of fundingPairs){if(amounts.some(x=>x!==0)&&id===null)throw new AllocationContractError('INVALID_REQUEST','Positive cost, terminal liability or attention has no funding binding');
      if(id!==null){const r=resources.get(id);if(!r||r.unit!==unit||!['STOCK','FLOW','CUMULATIVE_EXPENDITURE'].includes(r.kind)||r.resourceClass!==(unit==='seconds'?'HUMAN_ATTENTION':'CASH')||policy.bindings.beliefPins.some(pin=>!r.permittedRoots.some(root=>sameAllocationRef(root,pin.root))))throw new AllocationContractError('INVALID_REQUEST','Explicit funding resource kind, entity scope or unit differs');}}
    for(const dimension of m.resources.dimensions)for(const component of ['TOTAL','OCCUPANCY'] as const){if(policy.nodes.some(n=>{const a=policy.problem.actions.find(a=>a.id===n.actionId)!;return (component==='TOTAL'?a.resources:a.occupancy)[dimension.id]!==0;})&&!boundDemand.has(`${policy.ref.id}|${dimension.id}|${component}`))throw new AllocationContractError('INVALID_REQUEST','Material S4 demand omitted from canonical clearing');}
  }
  const coveredNodes=new Map(p.policies.map(policy=>[policy.ref.id,new Set<string>()]));
  for(const s of joint.scenarios){if(s.policyPaths.length!==p.policies.length)throw new AllocationContractError('INVALID_REQUEST','Joint path omits a simultaneous policy');
    const sharedObservations=new Map<string,string>();
    for(const path of s.policyPaths){const policy=policies.get(path.policyRef.id);if(!policy||!sameAllocationRef(path.policyRef,policy.ref)||path.nodeIds.length!==m.horizon.periods||path.nodeIds[0]!==policy.rootNodeId)throw new AllocationContractError('INVALID_REQUEST','Scenario does not bind an exact full S4 path');
      const nodes=nodesByPolicy.get(policy.ref.id)!,covered=coveredNodes.get(policy.ref.id)!;
      for(let t=0;t<path.nodeIds.length;t++){const node=nodes.get(path.nodeIds[t]!);if(!node||node.period!==t||t>0&&!nodes.get(path.nodeIds[t-1]!)!.branches.some(b=>b.childId===node.id))throw new AllocationContractError('INVALID_REQUEST','Scenario path is not a lawful observable S4 branch');
        covered.add(node.id);
        for(const observation of node.observations){const instrument=policy.problem.observations.find(i=>i.id===observation.instrumentId),source=instrument?.sourceRef??policy.bindings.protocolRefs.find(i=>i.id===observation.instrumentId)!;
          const key=`${epistemicHash(source)}|${observation.instrumentId}|${observation.availablePeriod}`,prior=sharedObservations.get(key);
          if(prior!==undefined&&prior!==observation.token)throw new AllocationContractError('INVALID_REQUEST','Common scenario contains incompatible shared observations');sharedObservations.set(key,observation.token);}
      }}
    if(s.terms.some(t=>t.policyIds.some(id=>!policies.has(id))))throw new AllocationContractError('INVALID_REQUEST','Joint value term references a foreign policy');
  }
  for(const policy of p.policies)if(coveredNodes.get(policy.ref.id)!.size!==policy.nodes.length)throw new AllocationContractError('INVALID_REQUEST','Supplied joint model omits a reachable S4 contingency');
  if(joint.choiceConstraints.some(c=>c.policyIds.some(id=>!policies.has(id))))throw new AllocationContractError('INVALID_REQUEST','Choice constraint references a foreign policy');
  const sources=new Set(joint.sourceRefs.map(epistemicHash));
  if(p.policies.some(policy=>!sources.has(epistemicHash(policy.bindings.modelRef))))throw new AllocationContractError('INVALID_REQUEST','Joint model omits qualified S3 policy model references');
  assertOperatingCashCorrespondence(p);
  for(const r of p.resources)for(const c of r.covenants)for(const other of p.resources.flatMap(x=>x.covenants).filter(o=>o.id===c.id))if(!sameAllocationRef(c,other))throw new AllocationContractError('INVALID_REQUEST','Conflicting canonical shared covenant definitions');
}
export type S5ExperienceContext=Pick<EconomicMandate,'episodeId'|'tenantId'|'principalId'|'rightsRef'|'ref'|'utilityRef'|'horizon'>;
export function prepareS5Experience(m:S5ExperienceContext,type:S5ExperienceEvent['type'],revisionRef:string,detail:Record<string,unknown>,parents:string[]=[],horizon:'H0'|'H1'='H1'):S5ExperienceEvent {
  const body={schema:'finnor.s5.experience.v1' as const,semanticOwner:'S5' as const,episodeId:m.episodeId,type,tenantId:m.tenantId,principalId:m.principalId,rightsRef:m.rightsRef,revisionRef,contentDigest:epistemicHash(detail),knowledgeAt:new Date().toISOString(),validAt:m.horizon.startAt,preparedParentRefs:parents,causalParents:[] as [],dependencyRefs:[m.ref.id,m.utilityRef.id],horizon,uncertainty:'MODEL_CONDITIONAL_UNADMITTED' as const,detail,protectedReceipt:null,appendAuthorityGranted:false as const};
  return immutableControl({...body,eventId:`s5-event:${epistemicHash(body)}`});
}

/** Shared runtime/OpenAPI operation schemas; semantic owner checks follow parsing. */
const allocationReferenceRequest=z.object({allocationRef:ExperimentRefSchema}).strict();
export const AllocationOperationSchemas={
 resource:z.object({resource:AllocationResourceInputSchema,expectedRef:ExperimentRefSchema.nullable().optional()}).strict(),
 resources:z.object({}).strict(),
 clear:z.object({mandate:z.unknown().describe('Exact EconomicMandate v1; validated by the S4 owner contract'),policyRefs:z.array(ExperimentRefSchema).min(1).max(S5_MAX_POLICIES),resourceRefs:z.array(ExperimentRefSchema).min(1).max(16),jointModel:jointModelSchema,demandBindings:z.array(AllocationDemandBindingSchema).max(32768),funding:z.array(AllocationFundingSchema).min(1).max(S5_MAX_POLICIES),idempotencyKey:text}).strict(),
 read:allocationReferenceRequest,validate:allocationReferenceRequest,reconcile:allocationReferenceRequest,
 settle:allocationReferenceRequest.extend({consumptionRef:ExperimentRefSchema,settlementEventId:z.string().regex(/^s6-event:[a-f0-9]{64}$/)}),
 consume:allocationReferenceRequest.extend({policyRef:ExperimentRefSchema,decision:z.unknown().describe('Exact current ControlDecisionInput; validated by S4'),measurements:z.array(z.object({protocol:z.unknown(),events:z.array(z.unknown()).max(4096)}).strict()).max(8).optional(),idempotencyKey:text}),
 release:allocationReferenceRequest.extend({idempotencyKey:text}),
 assessment:allocationReferenceRequest.extend({reason:z.string().min(1).max(2048),humanSeconds:z.number().finite().nonnegative().max(900),evidenceRefs:z.array(ExperimentRefSchema).max(32)})
};
