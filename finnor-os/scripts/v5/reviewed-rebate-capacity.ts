import { gzipSync } from "node:zlib";
import { canonicalJson } from "../../packages/epistemic-runtime/src/source-precedence";
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { browserHttpFixture } from '../v2/browser-http-fixture.mts';
import { attachCanonicalDocument } from '../../packages/private-equity/src/repository';
import { activateInvestmentCase, createInvestmentCase } from '../../packages/private-equity/src/world-repository';
import { reviewedRebateBasisSchema, reviewedRebateIntent, type ReviewedRebateBasis } from '../../packages/private-equity/src/reviewed-rebate-basis';
import { reserveEligibilityTestCapacity } from '../../packages/private-equity/src/allocation-store';
import { UNDERWRITING_ENGINE_VERSION, FINANCIAL_CONVENTION_VERSION } from '@finnor/underwriting';
import { ExperimentRefSchema } from '../../packages/epistemic-runtime/src/experiments';

type Http = Awaited<ReturnType<typeof browserHttpFixture>>;
type Fixture = {
  signed: Http; admin:pg.Client; tenantId:string; actorId:string; reviewerId:string; legalEntityId:string;
  workId:string; objectiveLoopId:string; dealId:string; documentId:string; versionId:string; priorVersionId:string;
  originalDeadlineAt?:string; competitorWorkId?:string; sourceAnchor:string; priorBytes:Uint8Array; currentBytes:Uint8Array;
  beforeReservation?: (basis: ReviewedRebateBasis) => Promise<void>;
};
const hash=(b:Uint8Array|string)=>createHash('sha256').update(b).digest('hex');
/** No surrogate approval rows or invented financial results. Fixture bootstrap
 * supplies a committee mandate only; P3, P4, P5 and the S5 reservation use
 * installed services and independently authenticated application routes. */
export async function prepareReviewedRebateCapacity(f:Fixture) {
  assert.equal(process.env.NODE_ENV,'test');
  const dbUrl=new URL(process.env.DATABASE_URL!);
  assert(['127.0.0.1','localhost','[::1]'].includes(dbUrl.hostname));
  const {tenantId,actorId,reviewerId,workId,objectiveLoopId,dealId,documentId,versionId,legalEntityId}=f;
  const ctx={auth:{tenantId,userId:actorId,employeeId:actorId,role:'owner' as const}};
  const sql=f.admin, now=()=>new Date().toISOString(), key=()=>randomUUID();
  type Identity='actor'|'other';
  const post=async(path:string,body:unknown,who:Identity='actor')=>{
    const r=await f.signed.request(path,body,who); assert(r.status>=200&&r.status<300,path+': '+JSON.stringify(r));return r.body;
  };
  const get=async(path:string)=>{const r=await f.signed.read(path);assert.equal(r.status,200,path+': '+JSON.stringify(r));return r.body;};
  const deadline=(await sql.query('SELECT deadline_at FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2 AND id=$3',
    [tenantId,workId,objectiveLoopId])).rows[0].deadline_at.toISOString();
  if(f.originalDeadlineAt)assert.equal(deadline,f.originalDeadlineAt);
  const root={entityType:'pe_deal',entityId:dealId}, ref=(id:string)=>({owner:'BUSINESS_OWNER',id,version:'fixture-1',contentDigest:hash(id)});
  const startAt=now(),sourceRef=ref('disposable-rebate-slot:'+workId),resourceId='disposable-reviewed-slot:'+workId;
  const declare=(id:string)=>post('allocations/resource',{resource:{schema:'finnor.allocation-resource.v1',
    resourceId:id,tenantId,ownerRef:ref(actorId),legalEntityRef:ref(legalEntityId),scopeRef:ref(legalEntityId),
    permittedRoots:[root],rightsRef:sourceRef.id,sourceRef,unit:'test-award-slot',currency:null,kind:'CUMULATIVE_EXPENDITURE',
    resourceClass:'OPERATIONAL_CAPACITY',horizon:{startAt,periodMs:3600000,periods:1},asOf:startAt,knowledgeAt:startAt,
    validUntil:new Date(Date.parse(deadline)+3600000).toISOString(),beliefPins:[],availability:['1','1'].map(amount=>({amount,basis:'REPORTED_AVAILABLE'})),
    existingUse:['0','0'],safetyMargin:'0',covenants:[],revoked:false,qualification:'AUTHENTICATED_OWNER_ASSERTION_UNADMITTED'}});
  const issued=await declare(resourceId);
  const resourceRef=ExperimentRefSchema.parse(issued.ref);
  // Issue an actual second Work if the interleaving did not already admit one.
  const competitorWorkId=f.competitorWorkId ?? (await post('objectives',{objective:'Review a separate supplier operating slot in the disposable portfolio.',
    channel:'text',idempotencyKey:key(),budgets:{maxSteps:2,maxActions:0,maxQueries:1,deadlineAt:deadline},
    activeContext:{version:1,capturedAt:startAt,source:'text',selectedEntities:[root],excludedEntities:[],
      surface:{id:'world',route:'/centropy',spatialState:'detail'},filters:[]}})).objective.workId;
  assert.notEqual(competitorWorkId,workId);
  const competingWork=async()=> (await sql.query('SELECT id,status,current_owner_id,created_by FROM finnor_os.works WHERE tenant_id=$1 AND id=$2',
    [tenantId,competitorWorkId])).rows[0];
  const beforeWork=await competingWork();assert.equal(beforeWork.current_owner_id??beforeWork.created_by,actorId);
  // A disjoint resource is occupied in advance. Competing requests may not
  // release or mutate that unrelated Work's hold in order to manufacture room.
  const unrelated=ExperimentRefSchema.parse((await declare('other-reviewed-slot:'+competitorWorkId)).ref);
  const {version:priorResourceVersion,...priorIdentity}=unrelated;
  const priorHold=await reserveEligibilityTestCapacity(ctx,{root,workId:competitorWorkId,resourceRefs:[{...priorIdentity,revision:priorResourceVersion}],
    validUntil:deadline,idempotencyKey:'unrelated:'+competitorWorkId});

  const priorVersion=await get('documents/'+documentId+'/artifact/versions/'+f.priorVersionId);
  const currentVersion=await get('documents/'+documentId+'/artifact/versions/'+versionId);
  assert.equal(priorVersion.version.byte_sha256,hash(f.priorBytes));assert.equal(currentVersion.version.byte_sha256,hash(f.currentBytes));
  assert.notEqual(priorVersion.version.byte_sha256,currentVersion.version.byte_sha256);
  const rr=await f.signed.readResponse('documents/'+documentId+'/artifact/ir/'+versionId,{id:f.sourceAnchor});
  assert.equal(rr.status,200);const nodes=(await rr.json()).nodes;assert.equal(nodes.length,1);const cell=nodes[0];
  assert.equal(cell.kind,'cell');assert.equal(cell.id,f.sourceAnchor);assert.match(String(cell.data.value),/^\d+$/);
  const review=await post('documents/'+documentId+'/artifact/reviews',{versionId,state:'approved'},'other');
  assert.equal(review.actor_id,reviewerId);assert.equal(review.version_id,versionId);assert.equal(review.state,'approved');
  const common={workId,objectiveLoopId,dealId,documentId,versionId,sourceByteSha256:hash(f.currentBytes),originalDeadlineAt:deadline,
    reviewId:review.id as string,resourceRef};
  const investmentCaseId=String((await createInvestmentCase(ctx,{dealId,title:'Prospective reviewed supplier rebate fixture'})).row.id);
  await activateInvestmentCase(ctx,{investmentCaseId,expectedVersion:1});
  await attachCanonicalDocument(ctx,{dealId,entity:{entityType:'pe_investment_case',entityId:investmentCaseId},documentId,linkRole:'governing'});
  const modelKey='reviewed_rebate', model=await post('underwriting/models',{investmentCaseId,modelKey,name:'Rebate workbook source check'});
  const input={id:'rebate.cap_minor_units',label:'Count of USD minor units in the reviewed rebate cap',kind:'input',valueType:'decimal',unit:'count',shape:'scalar',dependencies:[],required:true,
    source:{kind:'artifact_anchor',documentId,documentVersionId:versionId,anchorId:cell.id,anchorHash:cell.hash}};
  const definition={schemaVersion:'underwriting-model-ir.v1',modelKey,modelVersion:'1',financialConventionVersion:FINANCIAL_CONVENTION_VERSION,
    minimumEngineVersion:UNDERWRITING_ENGINE_VERSION,periodDefinition:{frequency:'annual',forecastStart:'2025-01-01',count:1},
    circularBlocks:[],nodes:[input,{id:'verified.cap',kind:'output',valueType:'decimal',unit:'count',shape:'scalar',dependencies:[input.id],sourceNodeId:input.id}]};
  const modelVersion=await post('underwriting/models/'+model.id+'/versions',{definition});
  const run=await post('underwriting/runs',{investmentCaseId,modelVersionId:modelVersion.id,worldAt:now(),workId,idempotencyKey:key()});
  assert.equal(run.result.status,'SUCCEEDED');assert.equal(run.result.validity,'VALID');
  assert.equal(String(run.inputSnapshot.values[input.id].value),String(cell.data.value));
  const commercial=process.env.FINNOR_V5_CONDITIONAL_SUPPLIER==="1" ? await (async()=>{
    const {prepareConditionalReview}=await import("./conditional-commercial-review");
    const {rows:[owner]}=await sql.query("SELECT finnor_os.current_work_input_id($1::uuid,$2::uuid) id",[tenantId,workId]);
    assert(owner?.id);
    const result=await prepareConditionalReview({...f,vote:common,inputId:owner.id,runId:run.id,
      inputHash:run.inputSnapshot.semanticHash,resultHash:run.result.resultSemanticHash,cap:String(cell.data.value),
      declare:async resource=>(await post("allocations/resource",{resource})).ref});
    process.env.FINNOR_TEST_PORTFOLIO_KEYS=JSON.stringify(result.keys);
    return result;
  })():undefined;
  // Policy, authorized committee roster and configured risk appetite are inputs
  // of the independent disposable institution, not results inserted by the replay.
  const org=key(),schemaVersion='pe-ic-policy.v1';
  const policy={schemaVersion,quorum:{kind:'MIN_COUNT',minimum:1},threshold:{kind:'SIMPLE_MAJORITY'},abstentionsCountForQuorum:true,
    deferralsCountForQuorum:false,abstentionsCountAsNonApprove:true,deferralsCountAsNonApprove:true,memoChange:'REQUIRE_REVOTE',
    underwritingRunChange:'REQUIRE_NEW_RECOMMENDATION',requiredQuestionWaiverAllowed:false,conditionWaiverAllowed:false,allowedPrimaryRunValidities:['VALID']};
  await sql.query("INSERT INTO finnor_os.org_units(id,tenant_id,unit_key,name,kind,active) VALUES($1,$2,$3,'Fixture independent committee','team',true)",[org,tenantId,'committee-'+org]);
  const existingPolicy=(await sql.query("SELECT id FROM finnor_os.domain_policy_revisions WHERE tenant_id=$1 AND action_type='private_equity:ic_process' AND version=1 AND policy=$2::jsonb AND NOT requires_confirmation",[tenantId,JSON.stringify(policy)])).rows[0];
  const policyRevisionId=existingPolicy?.id ?? key();
  if(!existingPolicy){
    const policyId=key();
    await sql.query("INSERT INTO finnor_os.domain_policies(id,tenant_id,action_type,policy,requires_confirmation,version,effective_from) VALUES($1,$2,'private_equity:ic_process',$3::jsonb,false,1,now())",[policyId,tenantId,JSON.stringify(policy)]);
    await sql.query("INSERT INTO finnor_os.domain_policy_revisions(id,tenant_id,policy_id,action_type,version,policy,requires_confirmation,effective_from) VALUES($1,$2,$3,'private_equity:ic_process',1,$4::jsonb,false,now())",[policyRevisionId,tenantId,policyId,JSON.stringify(policy)]);
  }
  const config=await post('private-equity/ic/committee-configurations',{committeeOrgUnitId:org,policyRevisionId,
    members:[{employeeId:reviewerId,memberRole:'reviewer',votingEligible:true,chair:true,effectiveFrom:startAt}],idempotencyKey:key()});
  const opened=await post('private-equity/ic/cases',{dealId,investmentCaseId,committeeConfigVersionId:config.config.id,primaryUnderwritingRunId:run.id,workId,idempotencyKey:key()});
  const icCaseId=opened.row.id,path='private-equity/ic/cases/'+icCaseId;
  const current=()=>get(path);
  let w=await current();
  const transition=async(op:string)=>{await post(path+'/'+op,{expectedVersion:w.case.version,expectedPacketRevision:w.packetRevision.id});w=await current();};
  await transition('begin-preparation');
  const memo=await post(path+'/memos',{expectedCaseVersion:w.case.version,expectedPacketRevision:w.packetRevision.id,artifactRole:'MEMO',
    documentId,documentVersionId:versionId,underwritingRunId:run.id,evidenceCutoffAt:now(),sourceCompleteness:'COMPLETE',
    semanticChecks:{reviewedRebateSlot:reviewedRebateIntent(common),...(commercial?{reviewedPortfolio:{
      ...commercial.memo,proposal:"gzip:"+gzipSync(canonicalJson(commercial.memo.proposal)).toString("base64url")
    }}:{})},idempotencyKey:key()});
  w=await current();await transition('ready-for-review');
  const rec=await post(path+'/recommendations',{expectedCaseVersion:w.case.version,outcome:'INVEST',rationale:'Authorize one disposable reviewed slot only; no payment authority.',
    memoId:memo.memo.id,underwritingRunId:run.id,sources:[{source:{kind:'ARTIFACT_ANCHOR',documentId,documentVersionId:versionId,anchorId:cell.id,anchorHash:cell.hash},relationship:'SUPPORTS',idempotencyKey:key()}],idempotencyKey:key()});
  w=await current();await transition('ready-for-vote');
  const voteBasis={recommendationId:rec.recommendation.id,memoId:memo.memo.id,underwritingRunId:run.id};
  await post(path+'/voting/open',{...voteBasis,expectedCaseVersion:w.case.version,expectedPacketRevision:w.packetRevision.id,idempotencyKey:key()});
  w=await current();
  await post(path+'/votes',{...voteBasis,expectedVotingBasisVersion:w.case.votingBasisVersion,expectedPacketRevision:w.packetRevision.id,
    choice:'APPROVE',idempotencyKey:key()},'other');
  w=await current();
  const closed=await post(path+'/voting/close',{expectedCaseVersion:w.case.version,expectedVoteSetVersion:w.case.voteSetVersion,expectedPacketRevision:w.packetRevision.id,idempotencyKey:key()});
  w=await current();
  await post(path+'/finalize',{decisionProposalId:closed.proposal.id,expectedCaseVersion:w.case.version,expectedPacketRevision:w.packetRevision.id,
    title:'Reviewed supplier rebate slot',rationale:'Retain one shared disposable capacity unit for the pinned workbook only.',idempotencyKey:key()},'other');
  const proof=await get(path+'/decision-proof');
  assert.equal(proof.decision.decision,'INVEST');assert.equal(proof.decisionProof.decisionId,proof.decision.id);
  const basis=reviewedRebateBasisSchema.parse({...common,icCaseId,decisionId:proof.decision.id,packetRevisionId:proof.decisionProposal.proposedDecision.packetRevisionId});
  const endpoint='allocations/reserve-reviewed-capacity';
  const stale=await f.signed.request(endpoint,{...basis,versionId:f.priorVersionId,sourceByteSha256:hash(f.priorBytes)});
  assert.equal(stale.status,409,JSON.stringify(stale));
  const unrelatedBefore=await sql.query('SELECT reservation_id,status,revision,envelopes FROM finnor_os.s5_reservations WHERE tenant_id=$1 ORDER BY reservation_id',[tenantId]);
  const readPortfolio=()=>post('allocations/reviewed-portfolio',basis);
  // Counterfactual on the very same signed Work, version, IC vote and
  // budget. Each authority must independently be present at reservation.
  const refusals: {role:string;status:number;code:string}[]=[];
  if (commercial) {
    const registered=process.env.FINNOR_TEST_PORTFOLIO_KEYS!;
    try {
      for (const role of ["demand","supplier","treasury"]) {
        const available={...commercial.keys};
        delete available[role];
        process.env.FINNOR_TEST_PORTFOLIO_KEYS=JSON.stringify(available);
        const denied=await f.signed.request(endpoint,basis);
        assert.equal(denied.status,409,JSON.stringify(denied));
        assert.equal(denied.body.code,"STALE_INPUT");
        assert(!("reservationRef" in denied.body));
        refusals.push({role,status:denied.status,code:denied.body.code});
      }
    } finally { process.env.FINNOR_TEST_PORTFOLIO_KEYS=registered; }
    const holds=await sql.query('SELECT reservation_id,status,revision,envelopes FROM finnor_os.s5_reservations WHERE tenant_id=$1 ORDER BY reservation_id',[tenantId]);
    assert.deepEqual(holds.rows,unrelatedBefore.rows);
  }
  const preview=commercial?await readPortfolio():undefined;
  if(commercial){
    assert.equal(preview.status,'UNRESERVED');
    assert.equal(preview.executionAuthorityGranted,false);
    assert.equal(preview.reservationRef,null);
    assert.equal(preview.plan.assessment.selected.id,commercial.memo.selected);
    assert.equal(preview.plan.assessment.selected.worst.balance,'102');
    assert.equal(preview.plan.proof.worst.units,1);
    const afterRead=await sql.query('SELECT reservation_id,status,revision,envelopes FROM finnor_os.s5_reservations WHERE tenant_id=$1 ORDER BY reservation_id',[tenantId]);
    assert.deepEqual(afterRead.rows,unrelatedBefore.rows);
    const other=await f.signed.request('allocations/reviewed-portfolio',basis,'other');
    assert.equal(other.status,404);
    assert(!('plan' in other.body));
  }
  await f.beforeReservation?.(basis);
  const [first,replay]=await Promise.all([post(endpoint,basis),post(endpoint,basis)]);
  assert.deepEqual(first,replay);
  const reservationRef=ExperimentRefSchema.parse(first.reservationRef),certificateRef=ExperimentRefSchema.parse(first.certificateRef);
  const durable=(await sql.query(`SELECT r.status,r.envelopes,p.certificate,p.problem FROM finnor_os.s5_reservations r
    JOIN finnor_os.s5_proposals p ON p.tenant_id=r.tenant_id AND p.content_digest=r.allocation_digest
    WHERE r.tenant_id=$1 AND r.reservation_id=$2`,[tenantId,reservationRef.id])).rows[0];
  assert.equal(durable.status,'RESERVED');assert.deepEqual(durable.problem.limits.reviewedBasis,basis);assert.deepEqual(durable.certificate.ref,certificateRef);
  assert.equal(durable.certificate.check.independent.method,'S5_CANONICAL_RESOURCE_SCHEDULE_V1');
  assert.deepEqual(durable.envelopes[0].quantities,['1','0']);
  const reviewed=commercial?await readPortfolio():undefined;
  if(commercial){
    assert.equal(reviewed.status,'RESERVED');
    assert.equal(reviewed.executionAuthorityGranted,false);
    assert.deepEqual(reviewed.plan,preview.plan);
    assert.deepEqual(reviewed.plan,durable.certificate.check.portfolio.plan);
    assert.deepEqual(reviewed.reservationRef,reservationRef);
    assert.deepEqual(reviewed.certificateRef,certificateRef);
    assert.deepEqual(durable.problem.portfolio.cut,commercial.memo.cut);
    assert.deepEqual(durable.envelopes[1].quantities,['39','0','0','0','0']);
    assert.equal(durable.envelopes.length,2);
    assert.equal(reviewed.funding.amount,'39');
    assert.equal(reviewed.plan.portfolio.answerRef,commercial.memo.cut.basis.answer?.ref);
    assert.equal(reviewed.plan.portfolio.termRef,reviewed.plan.assessment.selected.termRef);
  }
  // Replays disclose the original refs only while *both* exact current grants
  // still apply. Tenant membership, IC access and the hold itself stay intact.
  const denyRole=key();
  await sql.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Selective disposable slot control')",[denyRole,tenantId,'slot-'+denyRole]);
  await sql.query('INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4::jsonb)',
    [tenantId,actorId,denyRole,JSON.stringify({kind:'resources',resourceType:'allocation_resource',resourceIds:[legalEntityId]})]);
  const scopeDenials:string[]=[];
  for(const capability of ['query:allocation_resources','action:allocate_resource']){
    const denyId=key();await sql.query("INSERT INTO finnor_os.role_authority_grants(id,tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,$3,$4,'allocation_resource','deny','high',false)",[denyId,tenantId,denyRole,capability]);
    try {
      const rejected=await f.signed.request(endpoint,basis);
      assert.equal(rejected.status,404,JSON.stringify(rejected));assert.equal(rejected.body.code,'PERMITTED_CONTEXT_UNAVAILABLE');
      assert(!('reservationRef' in rejected.body));scopeDenials.push(capability);
      assert.equal((await current()).case.id,icCaseId);
    } finally {await sql.query('DELETE FROM finnor_os.role_authority_grants WHERE tenant_id=$1 AND id=$2',[tenantId,denyId]);}
  }
  assert.deepEqual(await post(endpoint,basis),first);
  const {version,...identity}=resourceRef;
  await assert.rejects(()=>reserveEligibilityTestCapacity(ctx,{root,workId:competitorWorkId,resourceRefs:[{...identity,revision:version}],validUntil:deadline,idempotencyKey:'competitor:'+workId}),
    (error:unknown)=>(error as {code:string}).code==='ORIGINAL_PORTFOLIO_PRIMARY_CAPACITY_EXHAUSTED');
  const unrelatedAfter=await sql.query('SELECT reservation_id,status,revision,envelopes FROM finnor_os.s5_reservations WHERE tenant_id=$1 AND reservation_id<>$2 ORDER BY reservation_id',[tenantId,reservationRef.id]);
  assert.deepEqual(unrelatedAfter.rows,unrelatedBefore.rows);assert(unrelatedAfter.rows.some(r=>r.reservation_id===priorHold.reservationRef.id && r.status==='RESERVED'));
  assert.deepEqual(await competingWork(),beforeWork);
  return {basis,reservationRef,certificateRef,...(commercial?{portfolio:reviewed.plan.portfolio,
    portfolioProof:{refusals,cut:commercial.memo.cut,signatures:commercial.memo.signatures,keys:commercial.keys,
      certificate:durable.certificate,witness:commercial.witness,proposal:commercial.memo.proposal}}:{}),icProof:{decisionId:proof.decision.id,receiptId:proof.decisionProof.decisionReceiptId,proposalId:closed.proposal.id,
    signedReviewerId:reviewerId,runId:run.id,anchor:cell.id},check:{...durable.certificate.check.independent,
    staleRefused:true,selectiveS5ReplayDenials:scopeDenials,duplicateRequests:2,reservationsCreated:1,competitiveDemandRefused:true,competitorWorkId,unrelatedWorkUnchanged:true,unrelatedReservationsUnchanged:unrelatedAfter.rowCount}};
}
