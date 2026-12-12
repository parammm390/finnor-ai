/** Opt-in Stage 4 S7 qualification. One prospectively authorised site, USD
 * reporting perimeter and cash/BAU policy at a time. Nothing here dispatches,
 * changes entitlements, posts an entry, or sums field results across owners. */
import { z } from 'zod';
import { withTenantTransaction } from '../../db';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type { FieldTestReconciliationResult } from '../../shared-types/src/field-test-attribution';
import { economicHash } from '../../epistemic-runtime/src/economic-attribution';
import { parseFieldTestMandate } from '../../epistemic-runtime/src/field-test-attribution';
import { programmeRoles, programmePlan, programmeEndorsements, programmeSources, programmeIntent, closeKey,
  validProgramme, bankClose, financeClose, comparisonClose, controlTrace, controlPoint, controlTraceAtClosedCut, controlTraceKey, exactUsdMinor, evaluateCash, economicHeadroom, compareRealized, fail,
  type ProgrammeRole } from '../../epistemic-runtime/src/field-programme';
import { LedgerFault } from '../../governed-execution/src/protocol';
import { economicActor,listStoredEconomicHistory,persistEconomicRecord,readEconomicReplay,readStoredEconomicRecord } from './economic-store';
import { economicSourceContent,resolveEconomicSourceCut } from './enterprise-economic-attribution';
import type { PeMutationContext } from './types';

export const fieldProgrammeRegistration = z.object({mandateRecordId:z.string().min(1).max(4096),plan:programmePlan,
  endorsements:programmeEndorsements}).strict();
export const fieldProgrammeRead = z.object({registrationId:z.string().min(1).max(4096),
  assessmentId:z.string().min(1).max(4096).optional(),sources:programmeSources.optional()}).strict();
const same = (a:unknown,b:unknown)=>economicHash(a)===economicHash(b);
const unavailable=():never=>{throw new LedgerFault(404,'ECONOMIC_CONTEXT_UNAVAILABLE');};
async function assertCurrentOwner(ctx:PeMutationContext) {
  if(ctx.auth.role!=='owner'||economicActor(ctx)!==ctx.auth.userId)return unavailable();
  await withTenantTransaction(ctx.auth.tenantId,{userId:economicActor(ctx),readOnly:true},async (_db,c)=>{
    const found=await c.query("SELECT 1 FROM finnor_os.users WHERE tenant_id=$1 AND id=$2 AND role='owner' AND status='active'",
      [ctx.auth.tenantId,economicActor(ctx)]);
    if(found.rowCount!==1)return unavailable();
  });
}
type RecordValue=Awaited<ReturnType<typeof readStoredEconomicRecord>>;
type RoleSources = Map<string,string>;
type Cut = Awaited<ReturnType<typeof resolveEconomicSourceCut>>;
function mandateContext(ctx:PeMutationContext, record:RecordValue) {
  if(record.kind!=='PREREGISTRATION'||record.payload.mode!=='PROSPECTIVE'||
      (record.payload.mandate as {schema?:string})?.schema!=='finnor.field-test-mandate.v1')return unavailable();
  const m=parseFieldTestMandate(record.payload.mandate);
  const issuers:RoleSources=new Map(m.priceLeakagePilot?.sourceIssuers.map(v=>[v.owner,v.principalId]));
  const parties=programmeRoles.map(role=>issuers.get(role));
  if(!parties.every(Boolean)||new Set(parties).size!==programmeRoles.length||
      !issuers.get('CONTROL_SOURCE')||parties.includes(issuers.get('CONTROL_SOURCE'))||
      issuers.get('BUSINESS_OWNER')!==economicActor(ctx)||m.independentFinanceReviewerRef.owner!=='FINANCIAL_SOURCE'||
      m.independentCausalReviewerRef.owner!=='INDEPENDENT_VALUER')fail('FIELD_PROGRAMME_DISTINCT_REGISTERED_OWNERS_REQUIRED');
  return {m,scope:{issuers,rightsRef:String(record.event.rightsRef)}};
}
function source(cut:Cut, ref:EconomicRef, owner:ProgrammeRole|'CONTROL_SOURCE', issuers:RoleSources) {
  const evidence=cut.evidence.find(e=>same(e.ref,ref)),read=cut.readbacks.get(ref.id), body=economicSourceContent(read);
  if(ref.owner!==owner||!read||!evidence||evidence.status!=='RESOLVED_AUTHENTICATED'||!evidence.signatureVerified||
      !evidence.protectedReceiptRef||(owner!=='BUSINESS_OWNER'&&!evidence.independent)||read.receipt.principalId!==issuers.get(owner)||
      !body?.claim||!['GENERATED_CHALLENGE','FIELD'].includes(body.sourceOrigin)||
      !['DISPOSABLE_TEST_AUTHORITY','REVIEWED_PROTECTED_DOMAIN'].includes(evidence.protectionDomain??''))return null;
  return {claim:body.claim as unknown,knowledgeAt:evidence.knowledgeAt,
    field:body.sourceOrigin==='FIELD'&&evidence.protectionDomain==='REVIEWED_PROTECTED_DOMAIN'};
}
async function resolveProtocol(ctx:PeMutationContext, record:RecordValue, plan:z.infer<typeof programmePlan>,
    refs:z.infer<typeof programmeEndorsements>){
  const {m,scope}=mandateContext(ctx,record); validProgramme(m,plan);
  const objects=programmeRoles.map(role=>refs[role]);
  if(new Set(objects.map(r=>r.id)).size!==programmeRoles.length)fail('FIELD_PROGRAMME_SIGNER_CONFLICT');
  const cut=await resolveEconomicSourceCut(ctx,objects,undefined,scope);
  const intent=programmeIntent(ctx.auth.tenantId,record.ref,plan);
  const checks=programmeRoles.map(owner=>{
    const read=source(cut,refs[owner],owner,scope.issuers);
    return read && Date.parse(read.knowledgeAt)>=Date.parse(record.knowledgeAt) && Date.parse(read.knowledgeAt)<Date.parse(m.periodStartAt)
      && same(read.claim,{...intent,role:owner}) ? read : null;
  });
  if(checks.some(v=>!v))fail('FIELD_PROGRAMME_PREINTERVENTION_ENDORSEMENT_UNVERIFIED');
  return {m,scope,field:checks.every(v=>v!.field)};
}
export async function registerFieldProgramme(ctx:PeMutationContext, v:z.infer<typeof fieldProgrammeRegistration>) {
  const mandate=await readStoredEconomicRecord(ctx,v.mandateRecordId);
  const key='field-programme:'+economicHash(mandate.ref),digest=economicHash(v);
  const replay=await readEconomicReplay(ctx,'BENCHMARK_REGISTRATION',key,digest);
  if(replay)return {...replay.record,semanticReplay:replay.semanticReplay};
  const {m,field}=await resolveProtocol(ctx,mandate,v.plan,v.endorsements);
  const saved=await persistEconomicRecord(ctx,{kind:'BENCHMARK_REGISTRATION',estimandId:mandate.ref.id,
    idempotencyKey:key,semanticRequestDigest:digest,freezeBefore:m.periodStartAt,
    rightsRef:String(mandate.event.rightsRef),validAt:m.registeredAt,horizon:'H1',
    dependencies:[mandate.ref,...programmeRoles.map(role=>v.endorsements[role])],
    payload:{schema:'finnor.field-programme-registration.v1',plan:v.plan,endorsements:v.endorsements,
      scope:field?'PROTECTED_FIELD_ENDORSEMENTS':'NON_FIELD_SHADOW',executionAuthorityGranted:false},
    uncertainty:'OPEN_PENDING_REALIZED_FIELD_COMPARISON_AND_CASH'});
  return {...saved.record,semanticReplay:saved.semanticReplay};
}
export async function readFieldProgramme(ctx:PeMutationContext,v:z.infer<typeof fieldProgrammeRead>) {
  await assertCurrentOwner(ctx);
  const trial=await readStoredEconomicRecord(ctx,v.registrationId);
  if(trial.kind!=='BENCHMARK_REGISTRATION'||!trial.estimandId||trial.payload.schema!=='finnor.field-programme-registration.v1')return unavailable();
  const mand=await readStoredEconomicRecord(ctx,trial.estimandId), plan=programmePlan.parse(trial.payload.plan);
  const {m,scope,field}=await resolveProtocol(ctx,mand,plan,programmeEndorsements.parse(trial.payload.endorsements));
  const reasons=new Set<string>();
  if(!field||trial.payload.scope!=='PROTECTED_FIELD_ENDORSEMENTS')reasons.add('NO_LIVE_SITE_WITH_PROTECTED_FIELD_AUTHORIZATION');
  const headroom=plan.headroom?economicHeadroom(plan.headroom):null;
  if(!headroom)reasons.add('COMPLETE_SIGNED_FUNDABLE_HEADROOM_UNESTABLISHED');
  else if(BigInt(headroom.upperMinor)<100_000_000_000_000n)reasons.add('REGISTERED_OPPORTUNITIES_CANNOT_REACH_1T_UNDER_SIGNED_BOUNDS');
  const now=Date.now();
  if(now<Date.parse(m.periodEndAt))reasons.add('FIRST_FULL_YEAR_NOT_CLOSED');
  if(now<Date.parse(plan.tailEndExclusiveAt))reasons.add('CASH_TAIL_NOT_CLOSED');
  if(exactUsdMinor(m.annualRevenueBaseline)!==10_000_000_000_000n||
      exactUsdMinor(m.targetAdditionalNetProfit)!==100_000_000_000_000n)reasons.add('V5_100B_BASELINE_1T_TARGET_NOT_REGISTERED');
  const assessment=v.assessmentId?await readStoredEconomicRecord(ctx,v.assessmentId):null;
  if(assessment&&(assessment.kind!=='ASSESSMENT'||assessment.estimandId!==mand.ref.id||
      (assessment.payload.reconciliation as FieldTestReconciliationResult|undefined)?.schema!=='finnor.field-test-reconciliation.v1'))return unavailable();
  const result=assessment?.payload.reconciliation as FieldTestReconciliationResult|undefined;
  const lower=result?.fieldAttributionLedger.attributableNetProfitAfterCosts?.lower;
  const candidate=typeof lower==='string'?exactUsdMinor(lower):null;
  if(m.priceLeakagePilot!.eligibleLines.some(l=>l.supplierCredit)&&(!result?.priceLeakage?.financeRecognized||candidate===null))
    reasons.add('SUPPLIER_GROSS_POSTING_IS_NOT_NET_PROFIT_OR_CASH');
  if(!result||!same(result.mandateRef,mand.ref)||result.reportingEntityId!==m.reportingEntityId||result.currency!=='USD'||
    Date.parse(result.asOf)!==Date.parse(m.periodEndAt)||result.programmeOpportunityLedger.elapsedMonths!==12||
    result.fieldGate.status!=='CLOSED'||!result.fieldGate.independentFieldEvidenceEstablished||
    !result.priceLeakage?.completeEligibleCohort||!result.priceLeakage.financeRecognized||!result.fieldAttributionLedger.claimCurrent||
    !result.fieldAttributionLedger.completeCosts||candidate===null||candidate<100_000_000_000_000n)
    reasons.add('S7_FULL_YEAR_ATTRIBUTABLE_NET_PROFIT_NOT_QUALIFIED');
  let cash:ReturnType<typeof evaluateCash>|null=null,comparison:ReturnType<typeof compareRealized>|null=null;
  if(!v.sources||!assessment) {
    reasons.add('SIGNED_TREASURY_AND_FINANCE_CLOSE_MISSING');reasons.add('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING');
  } else {
    const outputs=v.sources,names=['bank','finance','comparison'] as const;
    if(names.some(name=>outputs[name].id!==closeKey(trial.ref,assessment.ref,name)))fail('FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
    const cut=await resolveEconomicSourceCut(ctx,names.map(n=>outputs[n]),undefined,scope);
    const bank=source(cut,outputs.bank,'TREASURY_SOURCE',scope.issuers),finance=source(cut,outputs.finance,'FINANCIAL_SOURCE',scope.issuers),
      causal=source(cut,outputs.comparison,'INDEPENDENT_VALUER',scope.issuers);
    // Finance signs the exact separately obtained bank series; the causal
    // reviewer signs this exact finance close and the fixed universe of rivals.
    // All must post after final observation and the real S7 assessment.
    if(!bank||!finance||!causal)fail('FIELD_PROGRAMME_CLOSE_OWNER_UNVERIFIED');
    const b=bank!,f=finance!,c=causal!,readBank=bankClose.parse(b.claim),readFinance=financeClose.parse(f.claim),readComparison=comparisonClose.parse(c.claim);
    const bound=[readBank,readFinance,readComparison].every(x=>same(x.registrationRef,trial.ref)&&same(x.assessmentRef,assessment.ref)&&
      x.matchedEnvelopeDigest===plan.matchedEnvelopeDigest&&Date.parse(x.from)===Date.parse(m.periodStartAt)&&Date.parse(x.untilExclusive)===Date.parse(plan.tailEndExclusiveAt));
    if(!bound||!same(readFinance.bankRef,outputs.bank)||!same(readComparison.financeRef,outputs.finance)||
      !same(readComparison.eligiblePopulationRef,m.eligiblePopulationRef)||readComparison.inferencePolicyDigest!==plan.inferencePolicyDigest||
      readFinance.entityId!==m.reportingEntityId||readBank.entityId!==m.reportingEntityId)fail('FIELD_PROGRAMME_CLOSE_BINDING_MISMATCH');
    if(![b,f,c].every(x=>x.field))reasons.add('GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE');
    if(Date.parse(b.knowledgeAt)<Math.max(Date.parse(plan.tailEndExclusiveAt),Date.parse(assessment.knowledgeAt))||
      Date.parse(f.knowledgeAt)<Date.parse(b.knowledgeAt)||Date.parse(c.knowledgeAt)<Date.parse(f.knowledgeAt))
      reasons.add('CLOSE_PREDATES_FINAL_OBSERVATION');
    // The independent adjudicator's signed summary alone is not a matched
    // operator trial. Resolve the separately signed primary trace of EVERY
    // registered rival, recompute the case/cost point, retain the losses.
    const controls=readComparison.controls;
    if(controls.some(k=>k.traceRef.id!==controlTraceKey(trial.ref,assessment.ref,k.id)))fail('FIELD_PROGRAMME_CONTROL_TRACE_SLOT_CONFLICT');
    const traces=await resolveEconomicSourceCut(ctx,controls.map(k=>k.traceRef),undefined,scope);
    for(const k of controls) {
      const primary=source(traces,k.traceRef,'CONTROL_SOURCE',scope.issuers);
      if(!primary){reasons.add('MATCHED_PRIMARY_CONTROL_TRACE_UNAVAILABLE');continue;}
      const t=controlTrace.parse(primary.claim),point=controlPoint(t,m.priceLeakagePilot!.eligibleLines);
      if(!primary.field)reasons.add('GENERATED_CONTROL_TRACE_IS_NOT_FIELD_EVIDENCE');
      const terminal=controlTraceAtClosedCut(t.untilExclusive,assessment.knowledgeAt,primary.knowledgeAt,c.knowledgeAt);
      if(!terminal)reasons.add('PRIMARY_CONTROL_TRACE_OUTSIDE_SIGNED_CUT');
      if(k.traceDigest!==economicHash(t)||t.id!==k.id||t.stackAndTermsDigest!==k.stackAndTermsDigest||
        t.from!==readComparison.from||t.untilExclusive!==readComparison.untilExclusive||t.entityId!==m.reportingEntityId||
        !same(t.eligiblePopulationRef,m.eligiblePopulationRef)||!same(t.registrationRef,trial.ref)||!same(t.assessmentRef,assessment.ref)||
        t.matchedEnvelopeDigest!==plan.matchedEnvelopeDigest||!terminal||point===null||
        (point!==null&&(point<BigInt(k.realizedNetProfit.lowerMinor)||point>BigInt(k.realizedNetProfit.upperMinor))))
        reasons.add('PRIMARY_CONTROL_COHORT_OR_NET_PROFIT_NOT_RECONCILED');
    }
    cash=evaluateCash(plan,readFinance,readBank);for(const code of cash.reasons)reasons.add(code);
    comparison=compareRealized(plan,readComparison,candidate);if(comparison.reason)reasons.add(comparison.reason);
  }
  if(now>=Date.parse(m.periodStartAt)) {
    const frozen=await listStoredEconomicHistory(ctx,mand.ref.id,new Date(Date.parse(m.periodStartAt)-1).toISOString());
    if(!frozen.complete||![mand.ref.id,trial.ref.id].every(id=>frozen.records.some(r=>r.ref.id===id)))reasons.add('PREINTERVENTION_COMMIT_CUT_UNPROVEN');
  }
  // DB-computed commit knowledge, not just body validAt. Recheck owner access
  // after remote I/O and withhold superseded assessments even without a new entry.
  const history=await listStoredEconomicHistory(ctx,mand.ref.id,undefined,typeof assessment?.payload.historyKnowledgeAt==='string'?assessment.payload.historyKnowledgeAt:undefined);
  if(!history.complete || history.hasFieldTestEntriesCommittedAfterCut || (assessment&&(
    typeof assessment.payload.historyKnowledgeAt!=='string'||!history.records.some(r=>r.ref.id===assessment.ref.id)||
    history.records.some(r=>r.kind==='ASSESSMENT' && r.ref.id!==assessment.ref.id && Date.parse(r.knowledgeAt)>=Date.parse(assessment.knowledgeAt)))))
    reasons.add('S7_ASSESSMENT_OR_HISTORY_NEEDS_RECONCILIATION');
  await assertCurrentOwner(ctx);
  const success=reasons.size===0;
  return {schema:'finnor.field-programme-gate.v1',status:success?'PASSED_SINGLE_PERIMETER_SCREEN':'OPEN',
    scope:'ONE_PROSPECTIVELY_REGISTERED_USD_SITE',siteId:plan.siteId,currency:m.currency,
    sourceClass:field?'FIELD_ENDORSEMENTS':'NON_FIELD_SHADOW',registrationRef:trial.ref,mandateRef:mand.ref,
    eligibleCases:m.priceLeakagePilot!.eligibleLines.length,registeredChallengers:plan.challengers.length,
    headroom:headroom?{...headroom,sourceClass:field?'FIELD_ENDORSEMENTS':'GENERATED_OR_NONFIELD'}:null,
    registeredRevenueBaseline:m.annualRevenueBaseline,registeredProfitTarget:m.targetAdditionalNetProfit,
    reasons:[...reasons],attributableProfitLowerMinor:success?candidate!.toString():null,
    strongestControlUpperMinor:success?comparison!.strongestUpperMinor:null,lifecycleCash:success?cash:null,
    executionAuthorityGranted:false,aggregateCreditGranted:false,releaseAuthorityGranted:false};
}
