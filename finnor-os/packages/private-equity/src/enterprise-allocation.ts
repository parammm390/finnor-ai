import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { withTenantTransaction } from '@finnor/db';
import type {PoolClient} from 'pg';
import type { AllocationClearingInput, AllocationClearingResult, AllocationCertificate, AllocationConsumption, AllocationResource, AllocationOutstandingCommitment, CanonicalAllocationProblem, ContingentPolicy, DurableObligation, ExperimentRef, ResolvedPolicyAllocation, S5ExperienceEvent } from '@finnor/shared-types';
import { assertAllocationProblem, immutableAllocationProblem, allocationProblemRef, allocationRef, allocationQuantity, allocationNumber, ALLOCATION_ADMISSION, AllocationContractError, parseAllocationResource, parseJointAllocationModel, prepareS5Experience, sameAllocationRef, S5_INLINE_POLICIES, S5_MAX_POLICIES, S5_MAX_POLICY_BYTES, S5_VERSION } from '../../epistemic-runtime/src/allocation-contracts';
import { archiveAllocationRequest } from '../../epistemic-runtime/src/allocation-evidence-archive';
import { verifyCanonicalAllocation } from '../../epistemic-runtime/src/allocation-checker';
import { certifyAllocationOptimizationAsync, verifyAllocationCertificateAsync } from '../../epistemic-runtime/src/allocation-verifier';
import { allocationSourcesCurrent, produceAllocationCandidate } from '../../epistemic-runtime/src/allocation-producer';
import { parseEconomicMandate, immutableControl } from '../../epistemic-runtime/src/control-contracts';
import { epistemicHash } from '../../epistemic-runtime/src/source-precedence';
import { ExperimentRefSchema } from '../../epistemic-runtime/src/experiments';
import { readEnterpriseCurrentContingentPolicies, readEnterpriseContingentPolicySources, chooseNumericEnterpriseControlBranch } from './enterprise-control';
import { assertEnterpriseBeliefViewPinSourceVisibility, validateBeliefViewPin, withEnterpriseBeliefReadCut } from './enterprise-beliefs';
import { readAllocationSnapshot, putAllocationResource, persistAllocationProposal, readStoredFiniteAllocationWithConsumptions, readAllocationReplay, commitAllocationReservation, recordAllocationConsumption, releaseUntouchedAllocation, retainAllocationReconciliation, persistAllocationExperience,applyProtectedAllocationSettlement,retainProtectedAllocationAttempt,allocationAuthorityRequest,authorizeAllocationResourceReads,withS5PortfolioTransaction } from './allocation-store';
import {readOwnerTransportEvent} from '../../governed-execution/src/owner-transport';
import type { PeMutationContext } from './types';
import {recheckAllocationCapability} from '../../capability-evolution/src/consumer';
import type {CapabilityUseLease} from '../../capability-evolution/src/lifecycle';
import type {ExactContingentPolicy} from '@finnor/shared-types/src/robust-programme-search';
import {readEnterpriseExactControlPolicy} from './enterprise-control';
import {R2NativeSession,r2Ref} from './capital-program/r2-native';
import type {AllocationCommitFence} from './allocation-store';
import {sharedWithinResolution} from './resolution-memo';
export {proposeEnterpriseSameDealAlternatives,readEnterpriseAllocationCandidateProblem} from './allocation-proposal';
export interface R3AllocationClearingInput {schema:'finnor.s5.r3-clearing-request.v1';requestId:string;idempotencyKey:string}

const clearingPhase=channel('finnor.s5.clear.phase');
const consumptionProof=new AsyncLocalStorage<{
 ctx:PeMutationContext; issued:Awaited<ReturnType<typeof readNumericEnterpriseAllocation>>;
}>();
const actor=(ctx:PeMutationContext)=>ctx.auth.employeeId??ctx.auth.userId;
const denied=()=>new AllocationContractError('PERMITTED_CONTEXT_UNAVAILABLE','Permitted S5 context is unavailable');
/** Bound independent owner reads without skipping their rights/source checks.
 * Await the whole batch on refusal so no detached read outlives clearing. */
async function readPolicies(ctx:PeMutationContext,refs:ExperimentRef[],read:(ctx:PeMutationContext,ref:ExperimentRef)=>Promise<ContingentPolicy>):Promise<ContingentPolicy[]>{
 const policies:ContingentPolicy[]=[];
 for(let start=0;start<refs.length;start+=4){const batch=await Promise.allSettled(refs.slice(start,start+4).map(ref=>read(ctx,ref)));const failure=batch.find(r=>r.status==='rejected');if(failure?.status==='rejected')throw failure.reason;for(const result of batch)if(result.status==='fulfilled')policies.push(result.value);}
 return policies;
}
async function readCurrentPolicies(ctx:PeMutationContext,refs:ExperimentRef[],client?:PoolClient,beliefOptions?:BeliefPinReadOptions,
 deadlineAt=Infinity){
 if(refs.length<=S5_INLINE_POLICIES)return readEnterpriseCurrentContingentPolicies(ctx,refs,client,beliefOptions);
 if(refs.length>S5_MAX_POLICIES)throw new AllocationContractError('LIMIT_EXCEEDED','S5 policy population bound exceeded');
 return withEnterpriseBeliefReadCut(client,async()=>{
   const policies:ContingentPolicy[]=[];let bytes=2;
   for(let start=0;start<refs.length;start+=128){
     if(performance.now()>=deadlineAt)throw new AllocationContractError('LIMIT_EXCEEDED','S5 source verification exceeded the decision deadline');
     const batch=await readEnterpriseCurrentContingentPolicies(ctx,refs.slice(start,start+128),client,beliefOptions);
     for(const policy of batch){
       bytes+=Buffer.byteLength(JSON.stringify(policy))+1;
       if(bytes>S5_MAX_POLICY_BYTES)
         throw new AllocationContractError('LIMIT_EXCEEDED','S5 original policy evidence exceeds the portfolio bound');
       policies.push(policy);
     }
   }
   return policies;
 });
}
function rebuilt(problem:CanonicalAllocationProblem,resources:AllocationResource[],outstanding:AllocationOutstandingCommitment[],knowledgeAt=problem.knowledgeAt):CanonicalAllocationProblem {
  const {ref,...body}=problem;
  const exactEncoding=body.quantityEncoding==='DECIMAL_OR_RATIONAL_V2'||outstanding.some(row=>row.envelopes.some(e=>[...e.quantities,...e.minimumQuantities].some(q=>q.includes('/'))));
  const updated={...body,resources,outstanding,knowledgeAt,snapshotDigest:epistemicHash({resources,outstanding}),...(exactEncoding?{quantityEncoding:'DECIMAL_OR_RATIONAL_V2' as const}:{})};return {...updated,ref:allocationProblemRef(updated)};
}
type BeliefPinReadOptions=Parameters<typeof validateBeliefViewPin>[3];
async function currentPins(ctx:PeMutationContext,resources:AllocationResource[],client?:PoolClient,
  beliefOptions?:BeliefPinReadOptions):Promise<void>{
  const pins=new Map<string,AllocationResource['beliefPins'][number]>();
  for(const resource of resources){
    if(resource.tenantId!==ctx.auth.tenantId)throw denied();
    for(const pin of resource.beliefPins){
      if(pin.tenantId!==ctx.auth.tenantId)throw new AllocationContractError('STALE_INPUT','Resource source or rights witness is no longer current');
      // Check the consumer's actual permitted S1 read, not the originator's identity.
      const consumerPin={...pin,principalId:actor(ctx)};
      pins.set(epistemicHash(consumerPin),consumerPin);
    }
  }
  for(const pin of pins.values())if((await validateBeliefViewPin(ctx,pin,client,beliefOptions)).status!=='CURRENT')
    throw new AllocationContractError('STALE_INPUT','Resource source or rights witness is no longer current');
}
/** Preserve distinct original cuts even when resources share an S1 root. */
async function authorizedPins(ctx:PeMutationContext,resources:AllocationResource[]):Promise<void>{
  const pins=new Map<string,AllocationResource['beliefPins'][number]>();
  for(const resource of resources){
    if(resource.tenantId!==ctx.auth.tenantId)throw denied();
    for(const pin of resource.beliefPins){if(pin.tenantId!==ctx.auth.tenantId)throw denied();pins.set(epistemicHash(pin),pin);}
  }
  for(const pin of pins.values())await assertEnterpriseBeliefViewPinSourceVisibility(ctx,pin);
}
/** Historical payload visibility still requires the consumer's original source
 * owner reads, not their currentness. It resolves no new instance or admission. */
export async function assertEnterpriseAllocationSourceVisibility(ctx:PeMutationContext,problem:CanonicalAllocationProblem):Promise<void>{
  await sharedWithinResolution(ctx,'allocation-resource-reads',problem.resources,
    ()=>withS5PortfolioTransaction(ctx,c=>authorizeAllocationResourceReads(ctx,c,problem.resources)));
  await readPolicies(ctx,problem.policies.map(policy=>policy.ref),readEnterpriseContingentPolicySources);
  await authorizedPins(ctx,problem.resources);
  await (await import('./confidential-computation/owner-consumer')).assertConfidentialAllocationCurrent(ctx,problem);
}
/** Currentness is independent of authorized historical payload visibility. */
export async function assertEnterpriseAllocationSourcesCurrent(ctx:PeMutationContext,problem:CanonicalAllocationProblem):Promise<void>{
  await readCurrentPolicies(ctx,problem.policies.map(policy=>policy.ref));await currentPins(ctx,problem.resources);
  await (await import('./confidential-computation/owner-consumer')).assertConfidentialAllocationCurrent(ctx,problem);
}
/** Source visibility of immutable requests does not renew their expired mandate. */
export async function assertEnterpriseAllocationInputVisibility(ctx:PeMutationContext,input:AllocationClearingInput,resources:AllocationResource[]):Promise<void>{
  const mandate=parseEconomicMandate(input.mandate,{operatingProfit:true}),jointModel=parseJointAllocationModel(input.jointModel);
  if(ctx.auth.role!=='owner'||mandate.tenantId!==ctx.auth.tenantId||mandate.principalId!==actor(ctx)||mandate.businessOwnerRef.id!==actor(ctx)||
    input.resourceRefs.length!==resources.length||input.resourceRefs.some(ref=>!resources.some(r=>sameAllocationRef(ref,r.ref)))||
    resources.some(r=>!input.resourceRefs.some(ref=>sameAllocationRef(ref,r.ref))))throw denied();
  await sharedWithinResolution(ctx,'allocation-resource-reads',resources,
    ()=>withS5PortfolioTransaction(ctx,c=>authorizeAllocationResourceReads(ctx,c,resources)));
  const policies=await readPolicies(ctx,input.policyRefs,readEnterpriseContingentPolicySources);await authorizedPins(ctx,resources);
  await (await import('./confidential-computation/owner-consumer')).assertConfidentialAllocationCurrent(ctx,{mandate,jointModel,policies});
}
export async function registerEnterpriseAllocationResource(ctx:PeMutationContext,input:{resource:unknown;expectedRef?:ExperimentRef|null}){
  const resource=parseAllocationResource(input.resource);if(resource.tenantId!==ctx.auth.tenantId||resource.ownerRef.id!==actor(ctx)||Date.parse(resource.knowledgeAt)>Date.now())throw denied();await currentPins(ctx,[resource as AllocationResource]);
  return putAllocationResource(ctx,resource,input.expectedRef??null);
}
export const listEnterpriseAllocationResources=(ctx:PeMutationContext)=>readAllocationSnapshot(ctx);
/** Complete current canonical S5 consumption of exact original demand. It uses
 * the existing registry/reservation owners and creates no second ledger/grant. */
export async function checkEnterpriseExactProgrammeResources(ctx:PeMutationContext,policy:ExactContingentPolicy,session:R2NativeSession){
 if(ctx.auth.role!=='owner'||policy.tenantId!==ctx.auth.tenantId||policy.principalId!==actor(ctx))throw denied();
 const issued=await readEnterpriseExactControlPolicy(ctx,policy.ref),snapshot=await readAllocationSnapshot(ctx);
 await currentPins(ctx,snapshot.resources);
 if(snapshot.snapshotDigest!==issued.original.resources.snapshotDigest||!sameAllocationRef(snapshot.resources,issued.original.resources.resources)||
  !sameAllocationRef(snapshot.outstanding,issued.original.resources.outstanding))throw new AllocationContractError('STALE_INPUT','Current complete S5 registry/reservations differ from exact original demand');
 if(await unaccountedNativeEffects(ctx))throw new AllocationContractError('STALE_INPUT','S6 outstanding effects changed before exact S5 consumption');
 const checked=await session.check(issued.original,'s5',{policy:{variant:issued.variant,decisions:issued.decisions,worldCourses:issued.worldCourses}});
 if(!checked.feasible||checked.lower!==issued.value)throw new AllocationContractError('INVALID_CANDIDATE','Canonical exact resources/liabilities reject the proposed policy');
 const body={schema:'finnor.s5.exact-programme-check.v1',policyRef:issued.ref,demandDigest:issued.demandDigest,snapshotDigest:snapshot.snapshotDigest,
  resourceRefs:snapshot.resources.map(r=>r.ref),checkerRef:checked.ref,worldValues:checked.worldValues,feasible:true,current:true,
  reservationCreated:false,executionAuthorityGranted:false,qualification:'EXACT_SUPPLIED_MODEL_CANONICAL_CURRENT_RESOURCES_NO_CLEARANCE',protectedReceipt:null};
 const ref=r2Ref('exact-programme-check',body,'S5');
 await persistAllocationExperience(ctx,[prepareS5Experience(issued.original.mandate,'REQUEST',issued.ref.id,{...body,ref},[issued.ref.id])]);
 if((await readAllocationSnapshot(ctx)).snapshotDigest!==snapshot.snapshotDigest)throw new AllocationContractError('STALE_INPUT','S5 resources moved during exact consumption');
 return {...body,ref,check:checked};
}
export async function readEnterpriseExactProgrammeResourceCheck(ctx:PeMutationContext,policy:ExactContingentPolicy,value:ExperimentRef){
 const issued=await readEnterpriseExactControlPolicy(ctx,policy.ref),snapshot=await readAllocationSnapshot(ctx);await currentPins(ctx,snapshot.resources);
 const records=await withTenantTransaction(ctx.auth.tenantId,{userId:actor(ctx),readOnly:true},async(_db,c)=>(await c.query(
  "SELECT body->'detail' AS detail FROM finnor_os.s5_experience WHERE tenant_id=$1 AND principal_id=$2 AND body->'detail'->'ref'->>'contentDigest'=$3 LIMIT 2",
  [ctx.auth.tenantId,actor(ctx),value.contentDigest])).rows);
 if(records.length!==1)throw denied();const record=records[0]!.detail as Awaited<ReturnType<typeof checkEnterpriseExactProgrammeResources>>;
 const {ref,...body}=record;
 if(!sameAllocationRef(ref,value)||!sameAllocationRef(ref,r2Ref('exact-programme-check',body,'S5'))||!sameAllocationRef(record.policyRef,issued.ref)||
  record.snapshotDigest!==snapshot.snapshotDigest||snapshot.snapshotDigest!==issued.original.resources.snapshotDigest||
  record.demandDigest!==issued.demandDigest||record.feasible!==true||record.reservationCreated!==false||record.executionAuthorityGranted!==false||await unaccountedNativeEffects(ctx))
  throw new AllocationContractError('STALE_INPUT','Exact S5 consumption or complete current resources/liabilities differ');
 return record;
}
async function unaccountedNativeEffects(ctx:PeMutationContext):Promise<number>{
  return withTenantTransaction(ctx.auth.tenantId,{userId:actor(ctx),readOnly:true},async(_db,c)=>{
    const rows=await c.query("SELECT count(*)::int AS n FROM finnor_os.business_effects WHERE tenant_id=$1 AND status NOT IN ('verified','cancelled','compensated')",[ctx.auth.tenantId]);return rows.rows[0].n;
  });
}
async function resolveCanonicalAllocationInputs(ctx:PeMutationContext,input:AllocationClearingInput,
  m:ReturnType<typeof parseEconomicMandate>,joint:ReturnType<typeof parseJointAllocationModel>,deadlineAt?:number):Promise<CanonicalAllocationProblem>{
  const snapshot=await readAllocationSnapshot(ctx);await currentPins(ctx,snapshot.resources);
  if(input.resourceRefs.length!==snapshot.resources.length||input.resourceRefs.some(ref=>!snapshot.resources.some(r=>sameAllocationRef(r.ref,ref))))
    throw new AllocationContractError('STALE_INPUT','CURRENT_COMPLETE_RESOURCE_REGISTRY_REQUIRED');
  const policies=await readCurrentPolicies(ctx,input.policyRefs,undefined,undefined,deadlineAt),knowledgeAt=new Date().toISOString();
  const validUntil=new Date(Math.min(Date.parse(m.validUntil),Date.parse(joint.validUntil),
    ...policies.map(p=>Date.parse(p.validUntil)),...snapshot.resources.map(r=>Date.parse(r.validUntil)))).toISOString();
  const exactEncoding=policies.some(p=>p.exactProfile)||joint.schema==='finnor.joint-allocation-model.exact.v2'||
    snapshot.outstanding.some(row=>row.envelopes.some(e=>[...e.quantities,...e.minimumQuantities].some(q=>q.includes('/'))));
  const body:Omit<CanonicalAllocationProblem,'ref'>={schema:'finnor.allocation-problem.v1',tenantId:ctx.auth.tenantId,
    principalId:actor(ctx),episodeId:m.episodeId,mandate:m,policies,resources:snapshot.resources,jointModel:joint,
    demandBindings:input.demandBindings,funding:input.funding,outstanding:snapshot.outstanding,snapshotDigest:snapshot.snapshotDigest,
    knowledgeAt,validUntil,methodVersion:S5_VERSION,...(exactEncoding?{quantityEncoding:'DECIMAL_OR_RATIONAL_V2' as const}:{})};
  const problem=policies.length>S5_INLINE_POLICIES?immutableAllocationProblem(body):{...body,ref:allocationProblemRef(body)};
  if(policies.length<=S5_INLINE_POLICIES)assertAllocationProblem(problem);
  await (await import('./confidential-computation/owner-consumer')).assertConfidentialAllocationCurrent(ctx,problem);
  return problem;
}
export async function resolveEnterpriseAllocationProblem(ctx:PeMutationContext,input:AllocationClearingInput):Promise<CanonicalAllocationProblem>{
  const m=parseEconomicMandate(input.mandate,{operatingProfit:true}),joint=parseJointAllocationModel(input.jointModel);
  if(ctx.auth.role!=='owner'||m.tenantId!==ctx.auth.tenantId||m.principalId!==actor(ctx)||m.businessOwnerRef.id!==actor(ctx))throw denied();
  if(Date.now()>=Date.parse(m.validUntil)||Date.now()<Date.parse(m.knowledgeAt))
    throw new AllocationContractError('STALE_INPUT','MANDATE_KNOWLEDGE_OR_VALIDITY_CHANGED');
  if(await unaccountedNativeEffects(ctx))throw new AllocationContractError('BLOCKED_AUTHORITY','NATIVE_UNRECONCILED_EFFECTS_REQUIRE_S6_QUALIFIED_RESOURCE_ACCOUNTING');
  return resolveCanonicalAllocationInputs(ctx,input,m,joint);
}
export async function clearEnterprisePortfolio(ctx:PeMutationContext,input:R3AllocationClearingInput):Promise<Awaited<ReturnType<typeof import('./r3/allocation').clearR3Portfolio>>>;
export async function clearEnterprisePortfolio(ctx:PeMutationContext,input:AllocationClearingInput,fence?:AllocationCommitFence):Promise<AllocationClearingResult>;
export async function clearEnterprisePortfolio(ctx:PeMutationContext,input:R3AllocationClearingInput|AllocationClearingInput,fence?:AllocationCommitFence){
 if('schema' in input&&input.schema==='finnor.s5.r3-clearing-request.v1'){
  if(await unaccountedNativeEffects(ctx))throw Error('R3_NATIVE_UNRECONCILED_EFFECTS_REQUIRE_S6_ACCOUNTING');
  const {r3Request}=await import('./r3/store');
  return (await import('./r3/allocation')).clearR3Portfolio(ctx,await r3Request(ctx,input.requestId),input.idempotencyKey);
 }
 return clearNumericEnterprisePortfolio(ctx,input as AllocationClearingInput,fence);
}
async function clearNumericEnterprisePortfolio(ctx:PeMutationContext,input:AllocationClearingInput,fence?:AllocationCommitFence):Promise<AllocationClearingResult>{
  const started=performance.now(),m=parseEconomicMandate(input.mandate,{operatingProfit:true}),joint=parseJointAllocationModel(input.jointModel);
  if(ctx.auth.role!=='owner'||m.tenantId!==ctx.auth.tenantId||m.principalId!==actor(ctx)||m.businessOwnerRef.id!==actor(ctx))throw denied();
  const phase=(name:string)=>{if(clearingPhase.hasSubscribers)clearingPhase.publish({name,elapsedMs:performance.now()-started});};
  const retainedInput=archiveAllocationRequest(input);
  const requestDigest=epistemicHash(input),previous=await readAllocationReplay(ctx,input,requestDigest);
  if(previous?.reservation)return immutableControl({schema:'finnor.s5.clearing-result.v1',status:'FEASIBLE',reasons:['DURABLE_SEMANTIC_REPLAY_CURRENT_CLEARANCE_REQUIRES_VALIDATE'],certificate:previous.certificate,reservation:previous.reservation,experience:[],compute:previous.certificate.compute,executionAuthorityGranted:false,protectedReceipt:null});
  const experience:S5ExperienceEvent[]=[prepareS5Experience(m,'REQUEST',`allocation-request:${requestDigest}`,{input:retainedInput,requestDigest})];await persistAllocationExperience(ctx,experience);
  phase('request_recorded');
  let candidatePersisted=false;
  const decisionUsage=()=>({elapsedMs:performance.now()-started,deadlineMs:m.search.deadlineMs,scope:'WHOLE_S5_OWNER_INCLUDING_RESOLUTION_CONTENTION_COMMIT' as const});
  const failure=async(status:AllocationClearingResult['status'],reasons:string[],compute:AllocationClearingResult['compute']=null,
    candidate?:Pick<AllocationCertificate,'check'|'optimization'>)=>{
    const event=prepareS5Experience(m,'REFUSAL',`allocation-request:${requestDigest}`,{status,reasons,compute,...(candidate?{candidate}:{})});experience.push(event);if(compute&&!candidatePersisted)experience.push(prepareS5Experience(m,'COST',compute.id,{compute}));await persistAllocationExperience(ctx,experience.slice(1));
    return immutableControl({schema:'finnor.s5.clearing-result.v1' as const,status,reasons,certificate:null,reservation:null,experience,compute,decisionUsage:decisionUsage(),executionAuthorityGranted:false as const,protectedReceipt:null});
  };
  if(Date.now()>=Date.parse(m.validUntil)||Date.now()<Date.parse(m.knowledgeAt))return failure('STALE_INPUT',['MANDATE_KNOWLEDGE_OR_VALIDITY_CHANGED']);
  if(await unaccountedNativeEffects(ctx))return failure('UNCERTAINTY_UNRESOLVED',['NATIVE_UNRECONCILED_EFFECTS_REQUIRE_S6_QUALIFIED_RESOURCE_ACCOUNTING']);
  const deadlineAt=started+m.search.deadlineMs;
  let problem:CanonicalAllocationProblem;
  try{problem=await resolveCanonicalAllocationInputs(ctx,input,m,joint,deadlineAt);}
  catch(error){if(error instanceof AllocationContractError){
    if(error.code==='STALE_INPUT'&&error.message==='CURRENT_COMPLETE_RESOURCE_REGISTRY_REQUIRED')return failure('STALE_INPUT',[error.message]);
    if(error.code==='LIMIT_EXCEEDED')return failure(performance.now()>=deadlineAt?'SEARCH_EXHAUSTED':'LIMIT_EXCEEDED',[error.message]);
  }throw error;}
  phase('inputs_verified');
  const snapshot={resources:problem.resources,outstanding:problem.outstanding,snapshotDigest:problem.snapshotDigest},
    policies=problem.policies,now=problem.knowledgeAt,validUntil=problem.validUntil;
  if(snapshot.resources.some(r=>r.revoked||r.availability.some(a=>a.amount===null||a.basis!=='REPORTED_AVAILABLE')))return failure('UNCERTAINTY_UNRESOLVED',['RESOURCE_RIGHTS_OR_AVAILABILITY_UNRESOLVED']);
  // Existing obligations must be feasible in their own right. An empty selected
  // portfolio never conceals a resource/covenant breach requiring owner recovery.
  const empty=verifyCanonicalAllocation(problem,[]);
  if(empty.reasons.some(reason=>/RESOURCE_LIMIT|COVENANT_LIMIT|OUTSTANDING_COMMITMENT|RESOURCE_KNOWLEDGE/.test(reason)))return failure('INFEASIBLE',['EXISTING_OBLIGATIONS_ALREADY_VIOLATE_CANONICAL_LIMITS',...empty.reasons]);
  phase('solve_started');
  let produced:Awaited<ReturnType<typeof produceAllocationCandidate>>;
  try{produced=await produceAllocationCandidate(problem,deadlineAt);}
  catch(error){if(error instanceof AllocationContractError&&error.code==='LIMIT_EXCEEDED')return failure('LIMIT_EXCEEDED',[error.message]);throw error;}
  phase('solve_finished');
  if(produced.selectedPolicyIds===null)return failure(produced.status,produced.reasons,produced.compute);
  let checked;try{checked=await certifyAllocationOptimizationAsync(problem,produced.selectedPolicyIds,{deadlineAt,searchTermination:produced.compute.usage.backend.termination as string??produced.status,solverUpperBoundEstimate:produced.solverUpperBoundEstimate,dualProposal:produced.dualProposal});}
  catch(e){if(e instanceof AllocationContractError&&e.code==='INVALID_CANDIDATE')return failure('INVALID_CANDIDATE',[e.message,'CANONICAL_EXACT_CHECK_REJECTED_NUMERICAL_PRODUCER'],produced.compute);if(e instanceof AllocationContractError&&e.code==='LIMIT_EXCEEDED')return failure('SEARCH_EXHAUSTED',[e.message],produced.compute);throw e;}
  phase('certificate_checked');
  const expanded=policies.length>S5_INLINE_POLICIES;
  if(expanded&&allocationQuantity(checked.optimization.gapUpperBound).compare(
    allocationNumber(m.scoring.maxRegret).mul(allocationNumber(m.scoring.normalization)))>0)
    return failure('SEARCH_EXHAUSTED',['INDEPENDENT_GAP_EXCEEDS_MANDATE'],produced.compute,checked);
  const selected=new Set(checked.check.selectedPolicyIds);
  const certificateBody:Omit<AllocationCertificate,'ref'>={schema:'finnor.allocation-certificate.v1',semanticOwner:'S5',version:S5_VERSION,tenantId:ctx.auth.tenantId,principalId:actor(ctx),episodeId:m.episodeId,mandateRef:m.ref,rightsRef:m.rightsRef,
    policyBindings:policies.filter(policy=>selected.has(policy.ref.id)).map(policy=>({policyRef:policy.ref,demandDigest:policy.demand.contentDigest})),jointModelRef:joint.ref,resourceRefs:snapshot.resources.map(r=>r.ref),obligationsDigest:epistemicHash({outstanding:problem.outstanding,existingUse:problem.resources.map(r=>({resourceRef:r.ref,existingUse:r.existingUse})),policyObligations:problem.policies.map(p=>p.problem.obligations)}),snapshotDigest:problem.snapshotDigest,problemRef:problem.ref,validFrom:now,validUntil,check:checked.check,optimization:checked.optimization,compute:produced.compute,status:'PROPOSED_CHECKED',qualification:'MODEL_RELATIVE_FINITE_JOINT_PATHS_ORDINARY_RESERVATION',admission:ALLOCATION_ADMISSION};
  const certificate:AllocationCertificate={...certificateBody,ref:allocationRef('S5','allocation-certificate',certificateBody)};
  // Complete all scientific/source owner readbacks before the short SQL commit.
  // S6 must recheck these once more at consequential egress; no authority grant.
  phase('source_recheck_started');
  try{await readCurrentPolicies(ctx,policies.map(policy=>policy.ref),undefined,undefined,deadlineAt);await currentPins(ctx,snapshot.resources);}
  catch(error){
    if(error instanceof AllocationContractError&&error.code==='LIMIT_EXCEEDED')
      return failure(performance.now()>=deadlineAt?'SEARCH_EXHAUSTED':'LIMIT_EXCEEDED',[error.message],produced.compute,checked);
    throw error;
  }
  if(!await allocationSourcesCurrent(produced.compute.backend.sourceDigests))return failure('STALE_INPUT',['S5_LOADED_METHOD_CHANGED_BEFORE_COMMIT'],produced.compute);
  const capability=produced.compute.usage.backend.capabilityLease as CapabilityUseLease|undefined;
  if(capability&&capability.mode!=='SHADOW')try{await recheckAllocationCapability(problem,capability);}catch(error){return failure('STALE_INPUT',[error instanceof Error?error.message:'S8_CAPABILITY_RECHECK_FAILED'],produced.compute);}
  phase('source_recheck_finished');
  if(performance.now()>=deadlineAt)return failure('SEARCH_EXHAUSTED',['WHOLE_OWNER_DECISION_BUDGET_EXHAUSTED_BEFORE_COMMIT'],produced.compute);
  try{await persistAllocationProposal(ctx,problem,certificate);candidatePersisted=true;}
  catch(error){if(error instanceof AllocationContractError&&error.code==='LIMIT_EXCEEDED')return failure('LIMIT_EXCEEDED',[error.message],produced.compute,checked);throw error;}
  phase('proposal_recorded');
  // Both checks bind the same immutable problem. Commit compares the exact
  // persisted input ref and the live snapshot under the portfolio mutex.
  const expandedCheck=expanded?verifyCanonicalAllocation(problem,checked.check.selectedPolicyIds):null;
  phase('reservation_started');
  try{const reservation=await commitAllocationReservation(ctx,problem,certificate,input.idempotencyKey,requestDigest,async(resources,outstanding)=>expandedCheck??verifyCanonicalAllocation(rebuilt(problem,resources,outstanding),checked.check.selectedPolicyIds),deadlineAt,fence);

    phase('reservation_committed');
    return immutableControl({schema:'finnor.s5.clearing-result.v1',status:'FEASIBLE',reasons:produced.status==='SEARCH_EXHAUSTED'?['CHECKED_INCUMBENT_WITH_SUPPORTED_REMAINING_GAP']:[],certificate,reservation,experience,compute:produced.compute,decisionUsage:decisionUsage(),executionAuthorityGranted:false,protectedReceipt:null});
  }catch(e){if(e instanceof AllocationContractError&&e.code==='LIMIT_EXCEEDED')return failure('SEARCH_EXHAUSTED',[e.message],produced.compute);if(e instanceof AllocationContractError&&e.code==='STALE_INPUT')return failure('STALE_INPUT',[e.message,'RECLEAR_CURRENT_REVISIONS_WITHIN_OWNER_BUDGET'],produced.compute);throw e;}
}

/** Exact selection is an explicit owner-defined cardinality constraint, not a
 * UI independence assumption or a silent optimizer substitution. */
export function constrainEnterpriseAllocationSelection(ctx:PeMutationContext,input:AllocationClearingInput,selectedPolicyIds:string[]):AllocationClearingInput {
 const m=parseEconomicMandate(input.mandate,{operatingProfit:true}),joint=parseJointAllocationModel(input.jointModel),ids=input.policyRefs.map(ref=>ref.id);
 if(m.tenantId!==ctx.auth.tenantId||m.principalId!==actor(ctx)||m.businessOwnerRef.id!==actor(ctx)
   ||new Set(selectedPolicyIds).size!==selectedPolicyIds.length||selectedPolicyIds.some(id=>!ids.includes(id)))throw denied();
 const selected=new Set(selectedPolicyIds),{ref,...body}=joint;
 const choiceConstraints=[...body.choiceConstraints,...ids.map(id=>({id:`exact-choice:${epistemicHash(id)}`,policyIds:[id],
  minimum:selected.has(id)?1:0,maximum:selected.has(id)?1:0,sourceRef:m.businessOwnerRef}))];
 if(choiceConstraints.length>128)throw new AllocationContractError('LIMIT_EXCEEDED','Exact selection exceeds the canonical choice bound');
 const exact={...body,choiceConstraints};
 return {...input,jointModel:{...exact,ref:allocationRef('BUSINESS_OWNER','joint-allocation-model',exact,exact.schema==='finnor.joint-allocation-model.exact.v2'?'s5-joint-model-exact-v2':'s5-joint-model-v1')}};
}

/** Uses the actual S4/S5 contracts and exact checker, but never clears, persists
 * a certificate, reserves, consumes or dispatches. Cost/grant custody is the
 * requesting native-compute owner. No optimum or business truth is predicted. */
export async function previewEnterprisePortfolio(ctx:PeMutationContext,input:AllocationClearingInput,selectedPolicyIds:string[]){
 const started=performance.now(),exact=constrainEnterpriseAllocationSelection(ctx,input,selectedPolicyIds);
 const m=parseEconomicMandate(exact.mandate,{operatingProfit:true}),joint=parseJointAllocationModel(exact.jointModel);
 if(Date.now()>=Date.parse(m.validUntil)||Date.now()<Date.parse(m.knowledgeAt))throw new AllocationContractError('STALE_INPUT','Original mandate is no longer current');
 if(await unaccountedNativeEffects(ctx))return {status:'PARTIAL' as const,check:null,problemRef:null,
  materialGaps:['NATIVE_UNRECONCILED_EFFECTS_REQUIRE_S6_QUALIFIED_RESOURCE_ACCOUNTING'],elapsedMs:performance.now()-started,reservesCapital:false as const};
 const problem=await resolveCanonicalAllocationInputs(ctx,exact,m,joint),
  snapshot={resources:problem.resources},validUntil=problem.validUntil;
 const check=verifyCanonicalAllocation(problem,selectedPolicyIds);
 await currentPins(ctx,snapshot.resources);await readCurrentPolicies(ctx,exact.policyRefs);
 if(performance.now()-started>=m.search.deadlineMs)throw new AllocationContractError('LIMIT_EXCEEDED','Original owner decision budget exhausted');
 return immutableControl({status:'COMPLETE' as const,check,problemRef:problem.ref,resourceRefs:exact.resourceRefs,
  authorityRequest:allocationAuthorityRequest(snapshot.resources,check),
  sourceRefs:joint.sourceRefs,validUntil,elapsedMs:performance.now()-started,reservesCapital:false as const,
  materialGaps:['SUPPLIED_JOINT_MODEL_UNADMITTED','OMITTED_MODEL_AND_IDENTIFICATION_GAPS_UNKNOWN','COST_USD_UNMETERED'],
  coverage:'EXACT_SELECTED_FINITE_JOINT_RESOURCE_AND_COVENANT_CONSTRAINTS',executionAuthorityGranted:false as const});
}
export async function readEnterpriseAllocation(ctx:PeMutationContext,value:ExperimentRef&{version:'s5-r3-contingent-v1'}):Promise<Awaited<ReturnType<typeof import('./r3/allocation').readR3Allocation>>>;
export async function readEnterpriseAllocation(ctx:PeMutationContext,value:unknown):Promise<Awaited<ReturnType<typeof readNumericEnterpriseAllocation>>>;
export async function readEnterpriseAllocation(ctx:PeMutationContext,value:unknown){
  const ref=ExperimentRefSchema.parse(value);
  if(ref.version==='s5-r3-contingent-v1')return (await import('./r3/allocation')).readR3Allocation(ctx,ref);
  return readNumericEnterpriseAllocation(ctx,ref);
}
async function readNumericEnterpriseAllocation(ctx:PeMutationContext,ref:ExperimentRef,client?:PoolClient){
  const issued=await readStoredFiniteAllocationWithConsumptions(ctx,ref,client);
  await verifyAllocationCertificateAsync(issued.problem,issued.certificate);
  return immutableControl({...issued,executionAuthorityGranted:false,protectedReceipt:null});
}
/** Read S5's original qualified settlement and its independently protected S6
 * counterpart. No current action lease, new settlement or release is granted. */
export async function readEnterpriseAllocationSettlement(ctx:PeMutationContext,input:{allocationRef:ExperimentRef;consumptionRef:ExperimentRef;settlementEventId:string}){
 const issued=await readEnterpriseAllocation(ctx,input.allocationRef),use=issued.consumptions.find(u=>sameAllocationRef(u.ref,input.consumptionRef));
 if(!issued.reservation||!use||use.status!=='RECONCILED'||!use.effectRef)throw denied();
 const rows=await withTenantTransaction(ctx.auth.tenantId,{userId:actor(ctx),readOnly:true},async(_db,c)=>(await c.query("SELECT body FROM finnor_os.s5_history WHERE tenant_id=$1 AND subject_id=$2 AND operation='PROTECTED_S6_SETTLEMENT' ORDER BY revision DESC LIMIT 2",[ctx.auth.tenantId,use.ref.id])).rows);
 if(rows.length!==1)throw denied();
 const proof=rows[0].body,event=await readOwnerTransportEvent({semanticOwner:'S5',tenantId:ctx.auth.tenantId,principalId:actor(ctx)},input.settlementEventId),d=event.event.detail;
 if(!sameAllocationRef(proof.costs,{status:'UNMETERED',externalCost:null,recoveryCost:null,humanCost:null,releaseSufficient:false})||proof.event?.eventId!==input.settlementEventId||!sameAllocationRef(proof.event,event.event)||!sameAllocationRef(proof.receipt,event.receipt)||proof.resourceEnvelopeRetained!==true
  ||event.receipt.protectedExecution!==true||event.receipt.semanticOwner!=='S6'||event.event.type!=='VERIFICATION'||d?.status!=='VERIFIED'
  ||!sameAllocationRef(d.allocationRef,input.allocationRef)||!sameAllocationRef(d.consumptionRef,use.ref)||!sameAllocationRef(d.reservationRef,issued.reservation.ref)
  ||d.effectRef?.id!==use.effectRef.id||d.effectRef?.semanticHash!==use.effectRef.contentDigest||!sameAllocationRef(proof.obligationRef,d.obligationRef))throw denied();
 return immutableControl({allocationRef:input.allocationRef,consumption:use,reservation:issued.reservation,obligationRef:proof.obligationRef,event:event.event,receipt:event.receipt,costs:proof.costs,
  resourceEnvelopeRetained:true,releaseGranted:false,executionAuthorityGranted:false,qualification:'NATIVE_S5_SETTLEMENT_AND_MATCHED_PROTECTED_S6_READBACK_NO_COST_OR_RELEASE_AUTHORITY'});
}
async function validateAllocationState(ctx:PeMutationContext,value:unknown,client?:PoolClient,beliefOptions?:BeliefPinReadOptions){
  const ref=ExperimentRefSchema.parse(value),proof=consumptionProof.getStore(),reasons:string[]=[];
  const issued=client?await readNumericEnterpriseAllocation(ctx,ref,client)
    :proof?.ctx===ctx&&sameAllocationRef(proof.issued.certificate.ref,ref)?proof.issued
    :await readEnterpriseAllocation(ctx,ref);
  try{await (await import('./confidential-computation/owner-consumer')).assertConfidentialAllocationCurrent(ctx,issued.problem,client);}
  catch{reasons.push('Y4_RECIPIENT_SOURCE_CONSENT_OR_RELEASE_NOT_CURRENT_EXPOSURE_RETAINED');}
  if(!issued.reservation||issued.reservation.status==='RELEASED')reasons.push('DURABLE_RESERVATION_REQUIRED');
  if(issued.reservation?.revocationReason)reasons.push(issued.reservation.revocationReason);
  if(Date.now()>=Date.parse(issued.certificate.validUntil))reasons.push('CERTIFICATE_EXPIRED_ACCOUNTABLE_EXPOSURE_RETAINED');
  if(!await allocationSourcesCurrent(issued.certificate.compute.backend.sourceDigests))reasons.push('S5_LOADED_METHOD_CHANGED');
  const capability=issued.certificate.compute.usage.backend.capabilityLease as CapabilityUseLease|undefined;
  if(capability&&capability.mode!=='SHADOW')try{await recheckAllocationCapability(issued.problem,capability);}catch{reasons.push('S8_CAPABILITY_REVOKED_OR_CHANGED_ACCOUNTABLE_EXPOSURE_RETAINED');}
  const current=await readAllocationSnapshot(ctx,client);if(!sameAllocationRef(current.resources,issued.problem.resources))reasons.push('RESOURCE_REVISION_OR_RIGHTS_CHANGED');
  try{await readCurrentPolicies(ctx,issued.problem.policies.map(policy=>policy.ref),client,beliefOptions);}
  catch{reasons.push('POLICY_MODEL_SOURCE_OR_RIGHTS_CHANGED');}
  try{await currentPins(ctx,current.resources,client,beliefOptions);const other=current.outstanding.filter(o=>!sameAllocationRef(o.reservationRef,issued.reservation?.ref)),check=verifyCanonicalAllocation(rebuilt(issued.problem,current.resources,other,new Date().toISOString()),issued.certificate.check.selectedPolicyIds);
    if(!check.feasible||!sameAllocationRef(check.envelopes,issued.certificate.check.envelopes))reasons.push(...check.reasons.length?check.reasons:['CURRENT_RESERVED_ENVELOPE_CHANGED']);}
  catch(e){reasons.push(e instanceof Error?e.message:'CURRENT_RESOURCE_CHECK_UNAVAILABLE');}
  if(reasons.length)await persistAllocationExperience(ctx,[prepareS5Experience(issued.problem.mandate,'INVALIDATION',ref.id,{reasons,reservationRef:issued.reservation?.ref??null,exposureRetained:true},[ref.id])],client);
  const validation=immutableControl({status:reasons.length?'STALE_INPUT' as const:'CURRENT' as const,reasons,allocationRef:ref,reservationRef:issued.reservation?.ref??null,conditionalClearance:!reasons.length,executionAuthorityGranted:false as const,protectedReceipt:null});
  return {issued,validation};
}
/** Return the original numeric S5 owner's single complete validation/readback.
 * This internal reader supplies no admission or execution authority. */
export async function readValidatedNumericEnterpriseAllocation(ctx:PeMutationContext,value:unknown,beliefOptions?:BeliefPinReadOptions){
  const ref=ExperimentRefSchema.parse(value);
  if(ref.owner!=='S5'||ref.version!==S5_VERSION)throw denied();
  return validateAllocationState(ctx,ref,undefined,beliefOptions);
}
export async function validateEnterpriseAllocation(ctx:PeMutationContext,value:unknown,client?:PoolClient){
  const ref=ExperimentRefSchema.parse(value);
  if(ref.version==='s5-r3-contingent-v1'){
    if(client)throw denied();
    return (await import('./r3/allocation')).validateR3Allocation(ctx,ref);
  }
  return (await validateAllocationState(ctx,value,client)).validation;
}
export async function resolveEnterprisePolicyAllocation(ctx:PeMutationContext,value:unknown,policy:ContingentPolicy,knowledgeAt:string):Promise<ResolvedPolicyAllocation|null>{
  if(!value)return null;const ref=ExperimentRefSchema.parse(value);
  if(ref.owner!=='S5'||ref.version!==S5_VERSION||ref.id!==`allocation-certificate:${ref.contentDigest}`)return null;
  let state;try{state=await validateAllocationState(ctx,ref);}catch(error){if(error instanceof AllocationContractError&&['PERMITTED_CONTEXT_UNAVAILABLE','STALE_INPUT'].includes(error.code))return null;throw error;}
  const {issued,validation}=state;
  if(validation.status!=='CURRENT'||Date.parse(knowledgeAt)<Date.parse(issued.certificate.validFrom)||Date.parse(knowledgeAt)>Date.now()+1000||!issued.certificate.policyBindings.some(p=>sameAllocationRef(p.policyRef,policy.ref)&&p.demandDigest===policy.demand.contentDigest)||!sameAllocationRef(issued.certificate.mandateRef,policy.mandateRef)||issued.certificate.rightsRef!==policy.bindings.rightsRef)return null;
  return immutableControl({owner:'S5',ref,policyRef:policy.ref,mandateRef:policy.mandateRef,demandDigest:policy.demand.contentDigest,rightsRef:policy.bindings.rightsRef,validUntil:issued.certificate.validUntil,revoked:false});
}
export interface R3AllocationConsumptionInput {schema:'finnor.s5.r3-consumption-request.v1';requestId:string;idempotencyKey:string}
type NumericAllocationConsumption={allocationRef:ExperimentRef;policyRef:ExperimentRef;decision?:unknown;measurements?:Array<{protocol?:unknown;events:unknown[]}>;idempotencyKey:string;confidentialGuard?:unknown};
export async function consumeEnterpriseAllocation(ctx:PeMutationContext,input:R3AllocationConsumptionInput):Promise<Awaited<ReturnType<typeof import('./r3/allocation').consumeR3Allocation>>>;
export async function consumeEnterpriseAllocation(ctx:PeMutationContext,input:NumericAllocationConsumption):Promise<Awaited<ReturnType<typeof consumeNumericEnterpriseAllocation>>>;
export async function consumeEnterpriseAllocation(ctx:PeMutationContext,input:R3AllocationConsumptionInput|NumericAllocationConsumption){
 if('schema' in input&&input.schema==='finnor.s5.r3-consumption-request.v1'){
  const {r3Request}=await import('./r3/store');
  return (await import('./r3/allocation')).consumeR3Allocation(ctx,await r3Request(ctx,input.requestId),input.idempotencyKey);
 }
 return consumeNumericEnterpriseAllocation(ctx,input as NumericAllocationConsumption);
}
async function consumeNumericEnterpriseAllocation(ctx:PeMutationContext,input:NumericAllocationConsumption){
  const issued=await readEnterpriseAllocation(ctx,input.allocationRef),requestDigest=epistemicHash(input),previous=issued.consumptions.find(c=>c.idempotencyKey===input.idempotencyKey);
  if(previous){if(previous.requestDigest!==requestDigest)throw new AllocationContractError('IDEMPOTENCY_CONFLICT','S5 consumption retry changed semantic payload');return immutableControl({consumption:previous,choice:null,semanticReplay:true,executionAuthorityGranted:false,protectedReceipt:null});}
  if(!issued.reservation)throw new AllocationContractError('STALE_INPUT','Current owner-resolved allocation required before consumption');
  // The same request already verified the immutable original certificate.
  // S4 still resolves and rechecks current sources, authority and resources.
  const {policy,choice}=await consumptionProof.run({ctx,issued},()=>chooseNumericEnterpriseControlBranch(ctx,input,{requireAllocation:true}));
  if(choice.status!=='POLICY_AVAILABLE'||!choice.nodeId)throw new AllocationContractError('INVALID_CANDIDATE',`S4 lawful branch required:${choice.status}:${choice.reasons.join(',')}`);
  const compatible=issued.problem.jointModel.scenarios.filter(s=>s.policyPaths.find(p=>sameAllocationRef(p.policyRef,policy.ref))?.nodeIds.includes(choice.nodeId!)).map(s=>s.id);
  const body:Omit<AllocationConsumption,'ref'>={schema:'finnor.allocation-consumption.v1',reservationRef:issued.reservation.ref,certificateRef:input.allocationRef,policyRef:policy.ref,demandDigest:policy.demand.contentDigest,nodeId:choice.nodeId,decisionRef:choice.ref,idempotencyKey:input.idempotencyKey,requestDigest,createdAt:new Date().toISOString(),status:'INTENDED_PENDING_S6',compatibleScenarioIds:compatible,effectRef:null,envelope:issued.certificate.check.envelopes,executionAuthorityGranted:false,protectedReceipt:null};
  const consumption=await recordAllocationConsumption(ctx,issued.reservation.ref,body,compatible,async(resources,outstanding)=>verifyCanonicalAllocation(rebuilt(issued.problem,resources,outstanding.filter(o=>!sameAllocationRef(o.reservationRef,issued.reservation!.ref)),new Date().toISOString()),issued.certificate.check.selectedPolicyIds));
return immutableControl({consumption,choice,executionAuthorityGranted:false,protectedReceipt:null});
}
export async function releaseEnterpriseAllocation(ctx:PeMutationContext,input:{allocationRef:ExperimentRef;idempotencyKey:string}){
  const issued=await readEnterpriseAllocation(ctx,input.allocationRef),reservation=await releaseUntouchedAllocation(ctx,input.allocationRef,input.idempotencyKey);
return immutableControl({reservation,executionAuthorityGranted:false,protectedReceipt:null});
}
export async function reconcileEnterpriseAllocation(ctx:PeMutationContext,input:{allocationRef:ExperimentRef}){
  const issued=await readEnterpriseAllocation(ctx,input.allocationRef);if(!issued.reservation)throw denied();
  // Native records can expose outstanding attempts/acknowledgements. None is
  // reclassified as a protected allocation-bound actual-consumption receipt.
  const native=await withTenantTransaction(ctx.auth.tenantId,{userId:actor(ctx),readOnly:true},async(_db,c)=>{
    const rows=await c.query("SELECT id,semantic_hash,status,verification,observed_at,authorized_at FROM finnor_os.business_effects WHERE tenant_id=$1 AND status NOT IN ('verified','cancelled','compensated') ORDER BY created_at DESC LIMIT 257",[ctx.auth.tenantId]);if(rows.rows.length>256)throw new AllocationContractError('LIMIT_EXCEEDED','Native reconciliation readback bound exceeded');return rows.rows;});
  const observed=JSON.parse(JSON.stringify(native));
  const reservation=await retainAllocationReconciliation(ctx,input.allocationRef,issued.reservation.revision,{observed,consumptions:issued.consumptions,protectedS6AllocationBinding:'UNAVAILABLE'});
  const result={status:issued.consumptions.length?'UNKNOWN_OUTCOME_RETAINED':'NO_HANDOFF_RECORDED',reservation,observedNativeEffects:observed,qualifiedActualConsumption:null,qualifiedSettlement:null,requiredOwner:'S6',executionAuthorityGranted:false as const,protectedReceipt:null};
return immutableControl(result);
}
export async function recordEnterpriseAllocationAssessment(ctx:PeMutationContext,input:{allocationRef:ExperimentRef;reason:string;humanSeconds:number;evidenceRefs:ExperimentRef[]}){
  const issued=await readEnterpriseAllocation(ctx,input.allocationRef);if(input.humanSeconds>issued.problem.mandate.search.maxHumanSeconds)throw new AllocationContractError('LIMIT_EXCEEDED','Human review demand exceeds authorized envelope');
  const event=prepareS5Experience(issued.problem.mandate,'OVERRIDE',input.allocationRef.id,{...input,applied:false,requiresBusinessOwnerRevisionAndReclearing:true},[input.allocationRef.id]);await persistAllocationExperience(ctx,[event]);return {event,applied:false,executionAuthorityGranted:false,protectedReceipt:null};
}

/** S5 independently resolves native joins and protected intent/observations. An
 * executor callback or receipt-shaped request body cannot reconcile consumption. */
export async function settleEnterpriseAllocation(ctx:PeMutationContext,input:{allocationRef:ExperimentRef;consumptionRef:ExperimentRef;settlementEventId:string}){
 const issued=await readEnterpriseAllocation(ctx,input.allocationRef),use=issued.consumptions.find(u=>sameAllocationRef(u.ref,input.consumptionRef));if(!use?.effectRef||!issued.reservation)throw denied();
 const scope={semanticOwner:'S5',tenantId:ctx.auth.tenantId,principalId:actor(ctx)},settlement=await readOwnerTransportEvent(scope,input.settlementEventId),detail=settlement.event.detail;
 const protectedEvent=(row:typeof settlement,type:string)=>{if(row.receipt.protectedExecution!==true||row.receipt.semanticOwner!=='S6'||row.event.type!==type||row.event.detail?.schema!=='finnor.s6.protected-execution.v1')throw new AllocationContractError('BLOCKED_AUTHORITY','Protected execution evidence required');};
 protectedEvent(settlement,'VERIFICATION');
 const contract = 'SIGNED_ORIGINAL_WRITE_AND_CURRENT_RECORD_V1';
 if (detail.observationContract !== contract) throw denied();
 if(detail.status!=='VERIFIED'||!sameAllocationRef(detail.allocationRef,input.allocationRef)||!sameAllocationRef(detail.consumptionRef,use.ref)||!sameAllocationRef(detail.reservationRef,issued.reservation.ref)||detail.effectRef?.id!==use.effectRef.id||detail.effectRef?.semanticHash!==use.effectRef.contentDigest||!Array.isArray(detail.observationEventIds)||detail.observationEventIds.length<1||detail.observationEventIds.length>64||new Set(detail.observationEventIds).size!==detail.observationEventIds.length)throw denied();
 const {readEnterpriseDurableObligation}=await import('./enterprise-obligations');const obligation=await readEnterpriseDurableObligation(ctx,detail.obligationRef);
 if(!sameAllocationRef(obligation.allocationRef,input.allocationRef)||!sameAllocationRef(obligation.consumptionRef,use.ref)||!sameAllocationRef(obligation.effectRef,detail.effectRef)||detail.memberCount!==obligation.intervention.channels.length||detail.observationEventIds.length!==detail.memberCount)throw denied();
 const intent=await readOwnerTransportEvent(scope,detail.intentEventId);protectedEvent(intent,'INTENT');
 if(!sameAllocationRef(intent.event.detail.obligationRef,obligation.ref)||!sameAllocationRef(intent.event.detail.requestRef,detail.requestRef)||intent.receipt.sequence>=settlement.receipt.sequence)throw denied();
 const request=intent.event.detail.request,ir=request?.ir;
 if(!ir||epistemicHash(ir)!==detail.requestRef.contentDigest||!sameAllocationRef(request.ref,detail.requestRef)||!sameAllocationRef(ir.obligationRef,obligation.ref)||!sameAllocationRef(ir.effectRef,obligation.effectRef)||!Array.isArray(ir.members)||ir.members.length!==detail.memberCount)throw denied();
 const seen=new Set<string>();
 for(const id of detail.observationEventIds){const observed=await readOwnerTransportEvent(scope,id);protectedEvent(observed,'OBSERVATION');const d=observed.event.detail,member=ir.members.find((m:any)=>m.memberId===d.memberId),channel=obligation.intervention.channels.find(c=>member?.semantic?.exposureId===c.exposureId),record=d.observed;
  // The protected broker authenticates the issuer and the original write.
  // Do not upgrade an old observation of an identical visible state.
  const proof = d.originalWrite;
  if (d.observationContract !== contract || !proof?.issuer || !proof.receipt || !record || !member ||
      d.proofDigest !== epistemicHash(proof) || proof.issuer.tenantId !== obligation.tenantId ||
      proof.issuer.principalId !== obligation.principalId || proof.issuer.providerOrigin !== member.request.providerOrigin ||
      proof.issuer.applicationAccountId !== record.applicationAccountId || proof.receipt.actorId !== proof.issuer.actorId ||
      proof.receipt.applicationAccountId !== record.applicationAccountId || proof.receipt.recordKey !== record.recordKey ||
      proof.receipt.operationId !== d.operationId || proof.receipt.beforeVersion !== member.request.expectedVersion ||
      proof.receipt.resultVersion !== record.version || proof.receipt.changesDigest !== epistemicHash(member.request.changes) ||
      !(Date.parse(settlement.receipt.appendAt) < Date.parse(proof.issuer.validUntil))) throw denied();
  if(!channel||!member||seen.has(member.memberId)||member.memberId!==`request-member:${epistemicHash([obligation.ref,channel.exposureId])}`||!sameAllocationRef(d.obligationRef,obligation.ref)||!sameAllocationRef(d.requestRef,detail.requestRef)||d.status!=='MATCHED'||d.operationId!==`effect-member:${epistemicHash([obligation.ref,request.ref,member.memberId])}`||observed.receipt.sequence<=intent.receipt.sequence||observed.receipt.sequence>=settlement.receipt.sequence||!record||record.applicationAccountId!==member.request.applicationAccountId||record.recordKey!==member.request.recordKey||record.lastOperationId!==d.operationId||record.version===member.request.expectedVersion||!sameAllocationRef(record.fields,member.request.changes)||Object.keys(member.request.changes).length!==1||Object.values(member.request.changes)[0]!==channel.doses[0]||!sameAllocationRef(member.semantic.target,channel.target)||member.semantic.operation!==channel.operation||member.semantic.unit!==channel.unit)throw denied();seen.add(member.memberId);
 }
 return applyProtectedAllocationSettlement(ctx,{...input,obligation,event:settlement.event,receipt:settlement.receipt});
}

/** S5 owns whether its retained-liability accounting revision preserves the
 * original envelope. This does not grant spending, release or effect authority. */
export async function assessEnterpriseAllocationContinuation(ctx:PeMutationContext,obligation:DurableObligation,
 issued:Awaited<ReturnType<typeof readNumericEnterpriseAllocation>>){
 if(!sameAllocationRef(issued.certificate.ref,obligation.allocationRef))throw denied();
 const r=issued.reservation,use=issued.consumptions.find(u=>sameAllocationRef(u.ref,obligation.consumptionRef));
 if(!r||r.revocationReason||r.status!=='UNKNOWN_OUTCOME'||r.revision!==obligation.preconditions.reservationRevision+1||!use||!['INTENDED_PENDING_S6','UNKNOWN_OUTCOME'].includes(use.status)||!sameAllocationRef(r.ref,obligation.reservationRef)||!sameAllocationRef(r.envelopes,obligation.resourceEnvelope)||!sameAllocationRef(use.envelope,obligation.resourceEnvelope)||use.effectRef?.id!==obligation.effectRef.id||use.effectRef?.contentDigest!==obligation.effectRef.semanticHash)throw denied();
 // A protected attempt changes the joint reservation once, not only its own
 // consumption. Untouched original siblings need the same S5 transition proof.
 const rows=await withTenantTransaction(ctx.auth.tenantId,{userId:actor(ctx),readOnly:true},async(_db,c)=>(await c.query(`SELECT h.body
  FROM finnor_os.s5_history h JOIN finnor_os.s5_consumptions co
   ON co.tenant_id=h.tenant_id AND co.consumption_id=h.subject_id
  WHERE h.tenant_id=$1 AND co.principal_id=$2 AND co.reservation_id=$3
   AND h.operation='PROTECTED_S6_ATTEMPT'
   AND h.body->'reservationTransition'->'before'->>'revision'=$4
   AND h.body->'reservationTransition'->'after'->>'revision'=$5
  ORDER BY h.subject_id,h.revision LIMIT 2`,
  [ctx.auth.tenantId,actor(ctx),r.ref.id,String(obligation.preconditions.reservationRevision),String(r.revision)])).rows);
 if(rows.length!==1)throw denied();
 const proof=rows[0]!.body,t=proof.reservationTransition;
 const witnessUse=issued.consumptions.find(u=>sameAllocationRef(u.ref,proof.event?.detail?.consumptionRef));
 const {readEnterpriseDurableObligation}=await import('./enterprise-obligations');
 const witness=await readEnterpriseDurableObligation(ctx,proof.obligationRef);
 if(!witnessUse||!witnessUse.effectRef||!issued.certificate.check.selectedPolicyIds.includes(witness.policyRef.id)||!issued.certificate.check.selectedPolicyIds.includes(obligation.policyRef.id)
  ||!issued.problem.policies.some(p=>sameAllocationRef(p.ref,witness.policyRef))||!issued.problem.policies.some(p=>sameAllocationRef(p.ref,obligation.policyRef))
  ||!sameAllocationRef(witness.allocationRef,obligation.allocationRef)||!sameAllocationRef(witness.reservationRef,r.ref)||!sameAllocationRef(witness.consumptionRef,witnessUse.ref)
  ||!sameAllocationRef(witness.mandateRef,obligation.mandateRef)||witness.rightsRef!==obligation.rightsRef||witness.episodeId!==obligation.episodeId
  ||witness.workLineage?.workId!==obligation.workLineage?.workId||witness.workLineage?.workInputId!==obligation.workLineage?.workInputId
  ||witnessUse.effectRef.id!==witness.effectRef.id||witnessUse.effectRef.contentDigest!==witness.effectRef.semanticHash
  ||!sameAllocationRef(witnessUse.envelope,obligation.resourceEnvelope)||!sameAllocationRef(witness.resourceEnvelope,obligation.resourceEnvelope)
  ||t?.schema!=='finnor.s5.retained-attempt-transition.v1'||!sameAllocationRef(t.reservationRef,r.ref)||t.before?.revision!==obligation.preconditions.reservationRevision
  ||!['RESERVED','CONSUMPTION_PENDING'].includes(t.before.status)||t.after?.revision!==r.revision||t.after.status!=='UNKNOWN_OUTCOME'
  ||!sameAllocationRef(t.before.envelopes,t.after.envelopes)||!sameAllocationRef(t.after.envelopes,r.envelopes)||!sameAllocationRef(t.consumptionEnvelope,witnessUse.envelope)
  ||proof.resourceEnvelopeRetained!==true||proof.qualifiedActualConsumption!==null||proof.qualifiedSettlement!==null)throw denied();
 const accepted=await readOwnerTransportEvent({semanticOwner:'S5',tenantId:ctx.auth.tenantId,principalId:actor(ctx)},proof.event.eventId),d=accepted.event.detail;
 if(accepted.receipt.protectedExecution!==true||accepted.receipt.semanticOwner!=='S6'||accepted.event.type!=='ATTEMPT'||!sameAllocationRef(accepted.event,proof.event)||!sameAllocationRef(accepted.receipt,proof.receipt)||d?.schema!=='finnor.s6.protected-execution.v1'||!sameAllocationRef(d.obligationRef,witness.ref)||!sameAllocationRef(d.allocationRef,obligation.allocationRef)||!sameAllocationRef(d.reservationRef,r.ref)||!sameAllocationRef(d.consumptionRef,witnessUse.ref)||!sameAllocationRef(d.effectRef,witness.effectRef)||!sameAllocationRef(d.resourceEnvelope,obligation.resourceEnvelope)||!witness.intervention.channels.some(c=>d.memberId===`request-member:${epistemicHash([witness.ref,c.exposureId])}`))throw denied();
 return {reservationRevision:r.revision,attemptEventId:accepted.event.eventId,resourceEnvelopeRetained:true as const,releaseGranted:false as const};
}

/** Resolve possible delivery back to the actual protected ATTEMPT, retaining S5
 * liabilities through reordered notifications, owner/process death and read faults. */
export async function recordEnterpriseAllocationAttempt(ctx:PeMutationContext,input:{allocationRef:ExperimentRef;consumptionRef:ExperimentRef;executionEventId:string}){
 const issued=await readEnterpriseAllocation(ctx,input.allocationRef),use=issued.consumptions.find(u=>sameAllocationRef(u.ref,input.consumptionRef));if(!issued.reservation||!use?.effectRef)throw denied();
 const scope={semanticOwner:'S5',tenantId:ctx.auth.tenantId,principalId:actor(ctx)};let proof=await readOwnerTransportEvent(scope,input.executionEventId);
 const seen=new Set<string>();
 for(let hop=0;;hop++){
  const d=proof.event.detail;
  if(proof.receipt.protectedExecution!==true||proof.receipt.semanticOwner!=='S6'||d?.schema!=='finnor.s6.protected-execution.v1'||!sameAllocationRef(d.allocationRef,input.allocationRef)||!sameAllocationRef(d.consumptionRef,use.ref)||!sameAllocationRef(d.reservationRef,issued.reservation.ref)||d.effectRef?.id!==use.effectRef.id||d.effectRef?.semanticHash!==use.effectRef.contentDigest||seen.has(proof.event.eventId))throw denied();seen.add(proof.event.eventId);
  if(proof.event.type==='ATTEMPT')break;
  const operator=d.kind==='OPERATOR_TAKEOVER'&&d.status==='READ_ONLY_RESPONSIBILITY_TAKEN_OVER'&&d.automaticMutationRetry===false&&d.newMutationAuthorityGranted===false&&d.attemptFenceOrBudgetReset===false&&d.resourceReleaseGranted===false&&d.funding?.phase==='HUMAN'&&d.funding?.status==='RESERVED';
  const reconciliation=proof.event.type==='RECONCILIATION'&&(['CURRENT_AUTHORITY','OBSERVATION_ATTEMPT','OBSERVATION_BUDGET_EXHAUSTED'].includes(d.kind)||operator);
  if(hop>=255||!reconciliation&&!['ACKNOWLEDGMENT','OBSERVATION','VERIFICATION'].includes(proof.event.type)||!Array.isArray(proof.event.causalParents)||proof.event.causalParents.length!==1)throw new AllocationContractError('BLOCKED_AUTHORITY','No authenticated possible-egress attempt supports the notification');
  const parent=await readOwnerTransportEvent(scope,proof.event.causalParents[0]);if(parent.receipt.sequence>=proof.receipt.sequence)throw denied();proof=parent;
 }
 const {readEnterpriseDurableObligation}=await import('./enterprise-obligations'),obligation=await readEnterpriseDurableObligation(ctx,proof.event.detail.obligationRef);
 if(!sameAllocationRef(obligation.allocationRef,input.allocationRef)||!sameAllocationRef(obligation.consumptionRef,use.ref)||!sameAllocationRef(obligation.effectRef,proof.event.detail.effectRef)||!obligation.intervention.channels.some(c=>proof.event.detail.memberId===`request-member:${epistemicHash([obligation.ref,c.exposureId])}`))throw denied();
 return retainProtectedAllocationAttempt(ctx,{...input,obligation,event:proof.event,receipt:proof.receipt});
}
