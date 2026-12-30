/** Opt-in Stage 4 S7 qualification. One prospectively authorised site, USD
 * reporting perimeter and cash/BAU policy at a time. Nothing here dispatches,
 * changes entitlements, posts an entry, or sums field results across owners. */
import { z } from 'zod';
import { canReadEmployeeWork, readableEmployeeWorkIds, withTenantTransaction } from '../../db';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type { FieldTestReconciliationResult } from '../../shared-types/src/field-test-attribution';
import { economicHash } from '../../epistemic-runtime/src/economic-attribution';
import { parseFieldTestAccountingLine, parseFieldTestIntendedAction, parseFieldTestMandate } from '../../epistemic-runtime/src/field-test-attribution';
import { priceLeakagePostingClaim } from '../../epistemic-runtime/src/price-leakage';
import { readStandingSettlement } from '../../db/standing-settlement';
import { discoverEconomicOwnerReference } from '../../governed-execution/src/owner-transport';
import { programmeRoles, programmePlan, programmeEndorsements, programmeSources, programmeIntent, programmeFundingClaims, closeKey,
  conservativeUsdMinorBounds, cashBaselineClose, cashAttributionClaim, cashBaselineReconciles,
  validProgramme, ownerProgress, reviewRepeatEconomics, bankClose, financeClose, armTreasuryClose, sourceRef, comparisonClose, controlTrace, controlPoint, controlTraceAtClosedCut, controlTraceKey, exactUsdMinor, evaluateCash, economicHeadroom, compareRealized, fail,
  type ProgrammeRole } from '../../epistemic-runtime/src/field-programme';
import { fieldAllocationClose, fieldCloseKey, fieldDestinationClose, fieldEnrollmentClaim, fieldUnitClaim, fieldMoney, fieldId,
  checkFieldCosts, checkFieldOutcomes, type AssessedFieldEvidence } from '../../epistemic-runtime/src/field-programme-evidence';
import {
  assignmentRoster, ceilingEvidence, completeAssignment, checkEconomicCeiling, studyBasis, studySlot, economicsSources,
  qualifiedControl, independentFinding, realizedLedger, realizationCustody, reconcileRealizations, reviewExit, exitPlan,
} from '../../epistemic-runtime/src/realized-economics';
import { LedgerFault } from '../../governed-execution/src/protocol';
import { bindSupplierCreditPosting, readProtectedFieldSupplierPosting, readSupplierEconomicHistoryForReceipt,
  supplierJournalKey } from './enterprise-supplier-credit-posting';
import { economicActor,financeReviewTx,listStoredEconomicHistory,persistEconomicRecord,readEconomicReplay,readStoredEconomicRecord } from './economic-store';
import { economicSourceContent,resolveEconomicSourceCut } from './enterprise-economic-attribution';
import type { PeMutationContext } from './types';

export const fieldProgrammeRegistration = z.object({mandateRecordId:z.string().min(1).max(4096),plan:programmePlan,
  endorsements:programmeEndorsements}).strict();
export const fieldProgrammeRead = z.object({registrationId:z.string().min(1).max(4096),
  assessmentId:z.string().min(1).max(4096).optional(),sources:programmeSources.optional()}).strict();
const same = (a:unknown,b:unknown)=>economicHash(a)===economicHash(b);
// S6 receipts and PostgreSQL commits can share a millisecond but not a cut.
function signedMicros(at:string) {
  const digits = /\.(\d+)(?:Z|[+-]\d\d:\d\d)$/.exec(at)?.[1] ?? '';
  if (digits.length>6 || !Number.isFinite(Date.parse(at))) return fail('FIELD_PROGRAMME_SOURCE_TIME_INVALID');
  return BigInt(Date.parse(at))*1000n + BigInt(digits.padEnd(6,'0').slice(3));
}
const unavailable=():never=>{throw new LedgerFault(404,'ECONOMIC_CONTEXT_UNAVAILABLE');};
export async function assertCurrentOwner(ctx:PeMutationContext) {
  if(ctx.auth.role!=='owner'||economicActor(ctx)!==ctx.auth.userId)return unavailable();
  await withTenantTransaction(ctx.auth.tenantId,{userId:economicActor(ctx),readOnly:true},async (_db,c)=>{
    const found=await c.query("SELECT 1 FROM finnor_os.users WHERE tenant_id=$1 AND id=$2 AND role='owner' AND status='active'",
      [ctx.auth.tenantId,economicActor(ctx)]);
    if(found.rowCount!==1)return unavailable();
  });
}
type RecordValue=Awaited<ReturnType<typeof readStoredEconomicRecord>>;
type RoleSources = Map<string,string>;
type SourceRole = ProgrammeRole | 'CONTROL_SOURCE' | 'ALLOCATION_SOURCE' | 'DESTINATION_SOURCE';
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
// Resolve each immutable S6 slot once, including the long eligible roster.
const sourceIndex = new WeakMap<Cut,Map<string,Cut['evidence'][number]>>();
function source(cut:Cut, ref:EconomicRef, owner:SourceRole, issuers:RoleSources) {
  let index = sourceIndex.get(cut);
  if (!index) {
    index = new Map(cut.evidence.map(row=>[row.ref.id,row]));
    if (index.size !== cut.evidence.length) return fail('FIELD_PROGRAMME_SIGNER_CONFLICT');
    sourceIndex.set(cut,index);
  }
  const evidence=index.get(ref.id),read=cut.readbacks.get(ref.id), body=economicSourceContent(read);
  if(ref.owner!==owner||!read||!evidence||!same(ref,evidence.ref)||!Number.isFinite(Date.parse(evidence.knowledgeAt))||
      Date.parse(evidence.knowledgeAt)>Date.now()||evidence.status!=='RESOLVED_AUTHENTICATED'||!evidence.signatureVerified||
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
  if (plan.field) {
    const owners: SourceRole[] = [...programmeRoles, 'CONTROL_SOURCE', 'ALLOCATION_SOURCE', 'DESTINATION_SOURCE'];
    const principals = owners.map(owner => scope.issuers.get(owner));
    if (principals.some(id => !id) || new Set(principals).size !== owners.length) {
      fail('FIELD_PROGRAMME_DISTINCT_FIELD_OWNERS_REQUIRED');
    }
    objects.push(plan.field.allocationApprovalRef, ...plan.field.cases.map(item => item.unitClaimRef));
  }
  const funding = plan.funding;
  const fundingRefs = funding ? [funding.treasuryApprovalRef, funding.reservationRef] : [];
  const studyRefs = plan.study ? [plan.study.rosterRef,plan.study.ceilingRef] : [];
  objects.push(...fundingRefs,...studyRefs);
  if(new Set(objects.map(r=>r.id)).size!==objects.length)fail('FIELD_PROGRAMME_SIGNER_CONFLICT');
  const cut=await resolveEconomicSourceCut(ctx,objects,undefined,scope);
  const intent=programmeIntent(ctx.auth.tenantId,record.ref,plan);
  const checks=programmeRoles.map(owner=>{
    const read=source(cut,refs[owner],owner,scope.issuers);
    return read && Date.parse(read.knowledgeAt)>=Date.parse(record.knowledgeAt) && Date.parse(read.knowledgeAt)<Date.parse(m.periodStartAt)
      && same(read.claim,{...intent,role:owner}) ? read : null;
  });
  if(checks.some(v=>!v))fail('FIELD_PROGRAMME_PREINTERVENTION_ENDORSEMENT_UNVERIFIED');
  let field = checks.every(v => v!.field);
  if (plan.field) {
    const ref = plan.field.allocationApprovalRef;
    const approval = source(cut, ref, 'ALLOCATION_SOURCE', scope.issuers);
    if (!approval || Date.parse(approval.knowledgeAt) < Date.parse(record.knowledgeAt) ||
        Date.parse(approval.knowledgeAt) >= Date.parse(m.periodStartAt) ||
        !same(approval.claim, fieldEnrollmentClaim(ctx.auth.tenantId, record.ref, plan))) {
      return fail('FIELD_PROGRAMME_PREINTERVENTION_FUNDS_UNVERIFIED');
    }
    for (const item of plan.field.cases) {
      const claim = source(cut, item.unitClaimRef, 'FINANCIAL_SOURCE', scope.issuers);
      if (!claim || Date.parse(claim.knowledgeAt) < Date.parse(record.knowledgeAt) ||
          Date.parse(claim.knowledgeAt) >= Date.parse(m.periodStartAt) ||
          !same(claim.claim, fieldUnitClaim(ctx.auth.tenantId, record.ref, m.reportingEntityId, item))) {
        return fail('FIELD_PROGRAMME_ECONOMIC_UNIT_EXCLUSION_UNVERIFIED');
      }
      field &&= claim.field;
    }
    field &&= approval.field;
  }
  let protectedFunding = false;
  if (funding) {
    const expected = programmeFundingClaims(ctx.auth.tenantId, m, record.ref, plan);
    const approval = source(cut, funding.treasuryApprovalRef, 'TREASURY_SOURCE', scope.issuers);
    const reserve = source(cut, funding.reservationRef, 'TREASURY_SOURCE', scope.issuers);
    const endorsed = checks[programmeRoles.indexOf('TREASURY_SOURCE')]!;
    if (!approval || !reserve || !same(approval.claim, expected.approval) || !same(reserve.claim, expected.reservation) ||
        signedMicros(approval.knowledgeAt) < signedMicros(record.knowledgeAt) ||
        signedMicros(approval.knowledgeAt) < signedMicros(funding.source.asOf) ||
        signedMicros(approval.knowledgeAt) > signedMicros(reserve.knowledgeAt) ||
        signedMicros(reserve.knowledgeAt) > signedMicros(endorsed.knowledgeAt)) {
      return fail('FIELD_PROGRAMME_TREASURY_FUNDING_UNVERIFIED');
    }
    protectedFunding = approval.field && reserve.field;
  }
  let study = null;
  if (plan.study) {
    const rosterRead = source(cut,plan.study.rosterRef,'CONTROL_SOURCE',scope.issuers);
    const ceilingRead = source(cut,plan.study.ceilingRef,'INDEPENDENT_VALUER',scope.issuers);
    if (!rosterRead || !ceilingRead || [rosterRead,ceilingRead].some(read =>
        Date.parse(read.knowledgeAt)<Date.parse(record.knowledgeAt) ||
        checks.some(check => Date.parse(read.knowledgeAt)>Date.parse(check!.knowledgeAt)))) {
      return fail('FIELD_PROGRAMME_INDEPENDENT_ORIGINALS_REQUIRED');
    }
    const basis = studyBasis(ctx.auth.tenantId,record.ref,plan);
    const roster = assignmentRoster.parse(rosterRead.claim), ceiling = ceilingEvidence.parse(ceilingRead.claim);
    if (roster.basisDigest!==basis || ceiling.basisDigest!==basis ||
        Date.parse(roster.assignedAt)>Date.parse(rosterRead.knowledgeAt) || !completeAssignment(m,plan,roster)) {
      return fail('FIELD_PROGRAMME_MATCHED_ASSIGNMENT_INVALID');
    }
    const bound = checkEconomicCeiling(m,plan,ceiling);
    if (bound && bound.upperMinor!==economicHeadroom(plan.headroom!).upperMinor)
      return fail('FIELD_PROGRAMME_INDEPENDENT_CEILING_MISMATCH');
    study = { roster, bound, protected:rosterRead.field && ceilingRead.field };
  }
  return {m,scope,field,protectedFunding,fundingRefs,study,studyRefs};
}
async function checkFieldWorkAccess(ctx: PeMutationContext, plan: z.infer<typeof programmePlan>) {
  const ids = plan.field?.cases.map(row => row.workId) ?? [];
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100);
    const visible = await readableEmployeeWorkIds(ctx.auth.tenantId, batch, economicActor(ctx));
    if (batch.length !== visible.length) return unavailable();
  }
}
export async function registerFieldProgramme(ctx:PeMutationContext, v:z.infer<typeof fieldProgrammeRegistration>) {
  await assertCurrentOwner(ctx);
  const mandate=await readStoredEconomicRecord(ctx,v.mandateRecordId);
  const key='field-programme:'+economicHash(mandate.ref),digest=economicHash(v);
  await checkFieldWorkAccess(ctx, v.plan);
  const replay=await readEconomicReplay(ctx,'BENCHMARK_REGISTRATION',key,digest);
  if(replay)return {...replay.record,semanticReplay:replay.semanticReplay};
  const {m,field,protectedFunding,fundingRefs,studyRefs}=await resolveProtocol(ctx,mandate,v.plan,v.endorsements);
  if (field && !protectedFunding) fail('FIELD_PROGRAMME_PROTECTED_TREASURY_FUNDING_REQUIRED');
  await checkFieldWorkAccess(ctx, v.plan);
  await assertCurrentOwner(ctx);
  const saved=await persistEconomicRecord(ctx,{kind:'BENCHMARK_REGISTRATION',estimandId:mandate.ref.id,
    idempotencyKey:key,semanticRequestDigest:digest,freezeBefore:m.periodStartAt,
    rightsRef:String(mandate.event.rightsRef),validAt:m.registeredAt,horizon:'H1',
    dependencies:[mandate.ref,...fundingRefs,...studyRefs,...programmeRoles.map(role=>v.endorsements[role]),
      ...(v.plan.field ? [v.plan.field.allocationApprovalRef, ...v.plan.field.cases.map(item => item.unitClaimRef)] : [])],
    payload:{schema:'finnor.field-programme-registration.v1',plan:v.plan,endorsements:v.endorsements,
      scope:field?'PROTECTED_FIELD_ENDORSEMENTS':'NON_FIELD_SHADOW',executionAuthorityGranted:false},
    uncertainty:'OPEN_PENDING_REALIZED_FIELD_COMPARISON_AND_CASH'});
  return {...saved.record,semanticReplay:saved.semanticReplay};
}
export async function readFieldProgramme(ctx:PeMutationContext,v:z.infer<typeof fieldProgrammeRead>) {
  return (await resolveFieldProgramme(ctx,v)).gate;
}
async function resolveFieldProgramme(ctx:PeMutationContext,v:z.infer<typeof fieldProgrammeRead>,
    volume?:{unitId:string;ref:EconomicRef}) {
  await assertCurrentOwner(ctx);
  const trial=await readStoredEconomicRecord(ctx,v.registrationId);
  if(trial.kind!=='BENCHMARK_REGISTRATION'||!trial.estimandId||trial.payload.schema!=='finnor.field-programme-registration.v1')return unavailable();
  const mand=await readStoredEconomicRecord(ctx,trial.estimandId), plan=programmePlan.parse(trial.payload.plan);
  await checkFieldWorkAccess(ctx, plan);
  const {m,scope,field,protectedFunding,study}=await resolveProtocol(ctx,mand,plan,programmeEndorsements.parse(trial.payload.endorsements));
  let physical:ReturnType<typeof source>=null;
  const reasons=new Set<string>();
  const comparisonReasons = new Set<string>();
  const economicReasons = new Set<string>();
  let realized:ReturnType<typeof reconcileRealizations>|null=null;
  const certified = field && protectedFunding && study?.protected &&
    trial.payload.scope==='PROTECTED_FIELD_ENDORSEMENTS' ? study.bound : null;
  if (!study?.protected) economicReasons.add('EXTERNAL_PREASSIGNMENT_UNVERIFIED');
  if (!certified) economicReasons.add('INDEPENDENT_MARKET_COVERAGE_UNKNOWN');
  if (!v.sources?.economics) economicReasons.add('QUALIFIED_V5_AND_COMPLETE_ARM_CLOSE_MISSING');
  if(!field||trial.payload.scope!=='PROTECTED_FIELD_ENDORSEMENTS')reasons.add('NO_LIVE_SITE_WITH_PROTECTED_FIELD_AUTHORIZATION');
  if (!protectedFunding) reasons.add('FIELD_PROGRAMME_PROTECTED_TREASURY_FUNDING_REQUIRED');
  if(!plan.field)reasons.add('SIGNED_FIELD_OPPORTUNITY_AND_FUNDED_PERIMETER_MISSING');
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
  const interval = result?.fieldAttributionLedger.attributableNetProfitAfterCosts;
  const candidate = interval ? conservativeUsdMinorBounds(interval)?.lower ?? null : null;
  const targetNotMet = new Set(['ATTRIBUTABLE_LOWER_BOUND_BELOW_REGISTERED_TARGET',
    'ATTRIBUTABLE_LOWER_BOUND_BELOW_200M_TARGET']);
  if(m.priceLeakagePilot!.eligibleLines.some(l=>l.supplierCredit)&&(!result?.priceLeakage?.financeRecognized||candidate===null))
    reasons.add('SUPPLIER_GROSS_POSTING_IS_NOT_NET_PROFIT_OR_CASH');
  if(!result||!same(result.mandateRef,mand.ref)||result.reportingEntityId!==m.reportingEntityId||result.currency!=='USD'||
    Date.parse(result.asOf)!==Date.parse(m.periodEndAt)||result.programmeOpportunityLedger.elapsedMonths!==12||
    result.fieldGate.blockingReasons.some(reason => !targetNotMet.has(reason)) || !result.fieldGate.independentFieldEvidenceEstablished||
    !result.priceLeakage?.completeEligibleCohort||!result.priceLeakage.financeRecognized||!result.fieldAttributionLedger.claimCurrent||
    !result.fieldAttributionLedger.completeCosts||candidate===null)
    reasons.add('S7_FULL_YEAR_ATTRIBUTABLE_NET_PROFIT_NOT_QUALIFIED');
  if(candidate !== null && candidate < 100_000_000_000_000n) reasons.add('FIRST_YEAR_PROFIT_AFTER_ALL_PROGRAMME_COSTS_BELOW_1T');
  let cash:ReturnType<typeof evaluateCash>|null=null,comparison:ReturnType<typeof compareRealized>|null=null;
  const supplierProofs = new Map<string,Awaited<ReturnType<typeof readProtectedFieldSupplierPosting>>>();
  let repeat: {claim:unknown; binding:string}|null=null;
  let confirmedRevenue: bigint | null = null;
  let adjustedCandidate: bigint | null = candidate;
  let fieldEvidence: { destination: EconomicRef; allocation: EconomicRef; costCoverageDigest: string | null;
    additionalProgrammeCostsMinor: string | null } | null = null;
  if(!v.sources||!assessment) {
    reasons.add('SIGNED_TREASURY_AND_FINANCE_CLOSE_MISSING');
    comparisonReasons.add('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING');
  } else {
    const outputs = v.sources;
    if (volume && field && volume.ref.owner==='DESTINATION_SOURCE' &&
        volume.ref.id===purchaseVolumeKey(trial.ref,assessment.ref,volume.unitId) &&
        plan.field?.cases.some(c=>c.canonicalUnitId===volume.unitId)) {
      const volumeCut=await resolveEconomicSourceCut(ctx,[volume.ref],undefined,scope);
      physical=source(volumeCut,volume.ref,'DESTINATION_SOURCE',scope.issuers);
      if (physical && (!physical.field || signedMicros(physical.knowledgeAt)<signedMicros(plan.tailEndExclusiveAt) ||
          signedMicros(physical.knowledgeAt)<signedMicros(assessment.knowledgeAt))) physical=null;
    }
    if (outputs.bank.id !== closeKey(trial.ref, assessment.ref, 'bank') ||
        outputs.finance.id !== closeKey(trial.ref, assessment.ref, 'finance')) {
      fail('FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
    }
    const cashRefs = outputs.cashBaseline && outputs.cashAttribution
      ? { baseline: outputs.cashBaseline, attribution: outputs.cashAttribution } : null;
    if (cashRefs && (cashRefs.baseline.id !== closeKey(trial.ref, assessment.ref, 'cashBaseline') ||
        cashRefs.attribution.id !== closeKey(trial.ref, assessment.ref, 'cashAttribution'))) {
      fail('FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
    }
    const cut = await resolveEconomicSourceCut(ctx, [outputs.bank, outputs.finance,
      ...(cashRefs ? [cashRefs.baseline, cashRefs.attribution] : [])], undefined, scope);
    const bank = source(cut, outputs.bank, 'TREASURY_SOURCE', scope.issuers);
    const finance = source(cut, outputs.finance, 'FINANCIAL_SOURCE', scope.issuers);
    if (!bank || !finance) return fail('FIELD_PROGRAMME_CLOSE_OWNER_UNVERIFIED');
    const readBank = bankClose.parse(bank.claim), readFinance = financeClose.parse(finance.claim);
    const bound = [readBank, readFinance].every(row => same(row.registrationRef, trial.ref) &&
      same(row.assessmentRef, assessment.ref) && row.matchedEnvelopeDigest === plan.matchedEnvelopeDigest &&
      row.untilExclusive === plan.tailEndExclusiveAt);
    if (!bound || !same(readFinance.bankRef, outputs.bank) ||
        Date.parse(readBank.from) !== Date.parse(plan.field?.cashFrom ?? m.periodStartAt) ||
        readFinance.from !== readBank.from || readFinance.entityId !== m.reportingEntityId ||
        readBank.entityId !== m.reportingEntityId) {
      fail('FIELD_PROGRAMME_CLOSE_BINDING_MISMATCH');
    }
    const baseline = z.object({schema:z.literal('finnor.annual-revenue.v1'), mandateRef:sourceRef,
      entity:fieldId, policy:fieldId, currency:z.literal('USD'), periodStartAt:z.string().datetime(),
      periodEndAt:z.string().datetime(), revenueMinor:fieldMoney, annualPeriodComplete:z.literal(true),
    }).strict().safeParse(economicSourceContent(cut.readbacks.get(outputs.finance.id))?.annualRevenue);
    if (finance.field && baseline.success && same(baseline.data.mandateRef,mand.ref) &&
        baseline.data.entity===m.reportingEntityId && baseline.data.policy===m.accountingBasis &&
        baseline.data.periodEndAt===m.periodStartAt && signedMicros(baseline.data.periodStartAt)<signedMicros(m.periodStartAt) &&
        BigInt(baseline.data.revenueMinor)===exactUsdMinor(m.annualRevenueBaseline)) {
      const anniversary=new Date(baseline.data.periodStartAt);
      anniversary.setUTCFullYear(anniversary.getUTCFullYear()+1);
      if (anniversary.toISOString()===m.periodStartAt) confirmedRevenue=BigInt(baseline.data.revenueMinor);
    }
    if (!bank.field || !finance.field) reasons.add('GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE');
    if (Date.parse(bank.knowledgeAt) < Math.max(Date.parse(plan.tailEndExclusiveAt), Date.parse(assessment.knowledgeAt)) ||
        Date.parse(finance.knowledgeAt) < Date.parse(bank.knowledgeAt)) {
      reasons.add('CLOSE_PREDATES_FINAL_OBSERVATION');
    }
    // Bank movements prove actual cash only. Even an explicit zero in the
    // without-policy series needs an independent, matched record.
    if (!cashRefs) {
      reasons.add('FIELD_INDEPENDENT_CASH_BASELINE_REQUIRED');
    } else {
      const baseline = source(cut, cashRefs.baseline, 'CONTROL_SOURCE', scope.issuers);
      const valuer = source(cut, cashRefs.attribution, 'INDEPENDENT_VALUER', scope.issuers);
      if (!baseline || !valuer) return fail('FIELD_CASH_COUNTERFACTUAL_OWNER_UNVERIFIED');
      const body = cashBaselineClose.parse(baseline.claim);
      if (!same(body.eligiblePopulationRef, m.eligiblePopulationRef) ||
          body.inferencePolicyDigest !== plan.inferencePolicyDigest ||
          !same(valuer.claim, cashAttributionClaim(body, { financeRef: outputs.finance, baselineRef: cashRefs.baseline }))) {
        fail('FIELD_CASH_COUNTERFACTUAL_CUT_CONFLICT');
      }
      if (!cashBaselineReconciles(readFinance, body)) reasons.add('FIELD_CASH_BASELINE_DOES_NOT_MATCH_FINANCE');
      if (!baseline.field || !valuer.field) reasons.add('FIELD_CASH_COUNTERFACTUAL_NOT_PROTECTED_FIELD_EVIDENCE');
      const observed = signedMicros(baseline.knowledgeAt), verified = signedMicros(valuer.knowledgeAt);
      if (observed < signedMicros(plan.tailEndExclusiveAt) || observed < signedMicros(assessment.knowledgeAt) ||
          verified < observed || verified < signedMicros(finance.knowledgeAt)) {
        reasons.add('FIELD_CASH_COUNTERFACTUAL_BEFORE_FINAL_CUT');
      }
    }
    cash=evaluateCash(plan,readFinance,readBank);for(const code of cash.reasons)reasons.add(code);
    if (plan.field) {
      const additional = outputs.field, enrolled = plan.field;
      const assessed = assessment.payload.assessmentEvidence as AssessedFieldEvidence | undefined;
      adjustedCandidate = null;
      if (field && (!assessed?.observation || !same(assessed.observation.registrationRef, trial.ref) ||
          assessed.observation.untilExclusiveAt !== plan.tailEndExclusiveAt)) {
        reasons.add('SIGNED_FIELD_OBSERVATION_TAIL_NOT_RECONCILED');
      }
      if (!additional || !assessed) reasons.add('SIGNED_FIELD_OUTCOMES_AND_COST_CUT_REQUIRED');
      else {
        const roles = ['destination', 'allocation'] as const;
        if (roles.some(role => additional[role].id !== fieldCloseKey(trial.ref, assessment.ref, role))) {
          fail('FIELD_PROGRAMME_OWNER_CLOSE_SLOT_CONFLICT');
        }
        const ownerCut = await resolveEconomicSourceCut(ctx, roles.map(role => additional[role]), undefined, scope);
        const destination = source(ownerCut, additional.destination, 'DESTINATION_SOURCE', scope.issuers);
        const allocation = source(ownerCut, additional.allocation, 'ALLOCATION_SOURCE', scope.issuers);
        if (!destination || !allocation) return fail('FIELD_PROGRAMME_OUTCOME_OWNER_UNVERIFIED');
        const landed = fieldDestinationClose.parse(destination.claim), reserved = fieldAllocationClose.parse(allocation.claim);
        if (![landed, reserved].every(row => same(row.registrationRef, trial.ref) && same(row.assessmentRef, assessment.ref) &&
              row.untilExclusive === plan.tailEndExclusiveAt) ||
            !same(reserved.financeRef, outputs.finance) || !same(reserved.destinationRef, additional.destination) ||
            reserved.fundedAccountsDigest !== enrolled.fundedAccountsDigest ||
            reserved.permissionAndRiskScopeDigest !== plan.permissionAndRiskScopeDigest) {
          fail('FIELD_PROGRAMME_EFFECT_AND_RESERVATION_CUT_MISMATCH');
        }
        const commercial:unknown=economicSourceContent(cut.readbacks.get(outputs.finance.id))?.commercial;
        if (commercial && cashRefs && finance.field && destination.field && bank.field) {
          const digest=economicHash(commercial);
          const witness=economicSourceContent(ownerCut.readbacks.get(additional.destination.id));
          const independent=economicSourceContent(cut.readbacks.get(cashRefs.attribution.id));
          if (digest===witness?.commercialDigest && digest===independent?.commercialDigest)
            repeat={claim:commercial,binding:economicHash([mand.ref,trial.ref,assessment.ref,outputs.bank,
              plan.matchedEnvelopeDigest,plan.tailEndExclusiveAt])};
        }
        if (!destination.field || !allocation.field) reasons.add('GENERATED_OUTCOME_OR_RESERVATION_IS_NOT_FIELD_EVIDENCE');
        if (Date.parse(destination.knowledgeAt) < Math.max(Date.parse(plan.tailEndExclusiveAt), Date.parse(assessment.knowledgeAt)) ||
            Date.parse(allocation.knowledgeAt) < Math.max(Date.parse(destination.knowledgeAt), Date.parse(finance.knowledgeAt))) {
          reasons.add('FIELD_OUTCOME_CLOSE_PREDATES_FINAL_OBSERVATION');
        }
        for (const issue of checkFieldOutcomes(m, enrolled, assessed, landed, reserved)) reasons.add(issue);
        if (plan.funding && reserved.reservations.some(r =>
            r.reservedAt < plan.funding!.validFromAt || r.consumedAt >= plan.funding!.validUntilAt))
          reasons.add('FIELD_RESERVATION_OUTSIDE_TREASURY_BACKING');
        const postings = new Map((assessed.supplierPostings ?? []).map(posting => [posting.workId, posting]));
        if (postings.size !== (assessed.supplierPostings?.length ?? 0)) reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
        const unitByWork = new Map(enrolled.cases.map(entry=>[entry.workId,entry.canonicalUnitId]));
        const supplierWorks = new Set(m.priceLeakagePilot!.eligibleLines.flatMap(row => row.supplierCredit ? [row.supplierCredit.workId] : []));
        for (const row of landed.cases) {
          if (!row.performed || !supplierWorks.has(row.workId)) continue;
          const posted = postings.get(row.workId);
          postings.delete(row.workId);
          try {
            if (!posted) {
              reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
              continue;
            }
            const current = await readProtectedFieldSupplierPosting(ctx, posted);
            const book = assessed.realizedLines?.find(line => line.interventionId===row.interventionId &&
              line.priceLeakageBasis?.kind==='POSTING');
            const credit = book?.priceLeakageBasis?.supplierCredit;
            if (!credit || credit.receiptDigest!==current.settlementReceiptDigest || credit.effectId!==current.effectId ||
                book?.canonicalObjectId!==current.journalLineId || book?.accrualAt!==current.accrualAt ||
                book?.periodCloseAt!==current.periodCloseAt || !same(book?.sourceRef,current.financeSourceRef) ||
                !same(credit.claimBindingRef,current.claimBindingRef) ||
                current.entityId!==m.reportingEntityId || current.currency!==m.currency)
              reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
            const originalUnit=unitByWork.get(row.workId);
            if (originalUnit) supplierProofs.set(originalUnit,current);
            const financeUnit=posted.workId===row.workId && current.originalWorkId===posted.workId &&
              current.interventionId===row.interventionId && same(current.mandateRef,mand.ref);
            if (!financeUnit || current.effectId !== row.performed.effectId || current.reservationId !== row.performed.reservationId ||
                current.settlementReceiptDigest !== posted.receiptDigest) reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
          } catch (error) {
            if (!(error instanceof LedgerFault) || ![404, 409].includes(error.status)) throw error;
            reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
          }
        }
        if (postings.size) reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
        const costs = checkFieldCosts(enrolled, readFinance.fieldCosts, assessed, readFinance.events,
          m.periodStartAt, m.periodEndAt, plan.tailEndExclusiveAt, exactUsdMinor);
        for (const issue of costs.issues) reasons.add(issue);
        if (readFinance.fieldCosts?.entries.some(cost=>cost.payableAtTailMinor!=='0'))
          reasons.add('FIELD_COST_LIABILITY_STILL_OPEN');
        if (costs.extraMinor !== null && candidate !== null) {
          adjustedCandidate = candidate - costs.extraMinor;
          if (adjustedCandidate < 100_000_000_000_000n) reasons.add('FIRST_YEAR_PROFIT_AFTER_ALL_PROGRAMME_COSTS_BELOW_1T');
          if (headroom && adjustedCandidate > BigInt(headroom.upperMinor)) reasons.add('REALIZED_PROFIT_EXCEEDS_CERTIFIED_OPPORTUNITY_BOUND');
        }
        if (outputs.economics && study && certified) {
          const independent = await resolveRealization(ctx,scope,trial,assessment,outputs.economics,
            outputs.bank,outputs.finance,finance.knowledgeAt,allocation.knowledgeAt,plan,study.roster,mand.ref);
          if (!independent) economicReasons.add('QUALIFIED_V5_AND_COMPLETE_ARM_CLOSE_MISSING');
          else {
            for (const reason of independent.reasons) economicReasons.add(reason);
            for (const unit of independent.ledger.units) {
              const proof=supplierProofs.get(unit.unitId);
              if (!proof) continue;
              const current=proof.currentDestination;
              if (unit.delivery?.attemptId!==current.attemptId || !current.historicalVoteId || !current.packetRevision ||
                  unit.delivery.historicalVoteDigest!==economicHash([current.historicalVoteId,current.packetRevision]) ||
                  unit.delivery.evidenceDigest!==economicHash([proof.sourceVersionId,proof.decisionDigest,
                    proof.settlementReceiptDigest,current.materialEventId,current.readbackDigest]) ||
                  unit.delivery.posting?.amountMinor!==proof.grossCreditMinor)
                economicReasons.add('SUPPLIER_REALIZATION_CUSTODY_MISMATCH');
            }
            const digest = realizationCustody(independent.ledger.units);
            if (digest!==reserved.realizationCustodyDigest || digest!==landed.realizationCustodyDigest)
              economicReasons.add('DESTINATION_OR_RESERVATION_CUSTODY_MISMATCH');
            realized = reconcileRealizations({plan,mandate:m,roster:study.roster,
              ledger:independent.ledger,destination:landed,allocation:reserved,evidence:assessed,
              accounts:{...independent.accounts,CANDIDATE:{bank:readBank,finance:readFinance}},
              finding:independent.finding,approvedCeilingMinor:certified.upperMinor},exactUsdMinor);
            const measured=realized.measurement;
            if (measured && (adjustedCandidate===null || BigInt(measured.candidateLowerMinor)>adjustedCandidate ||
                BigInt(measured.candidateCashLowerMinor)+BigInt(measured.uncertainty.candidateCashErrorMinor)!==
                  BigInt(cash.incrementalMinor))) economicReasons.add('S7_REALIZATION_RECONCILIATION_REQUIRED');
          }
        }
        fieldEvidence = { destination: additional.destination, allocation: additional.allocation,
          costCoverageDigest: readFinance.fieldCosts?.coverageDigest ?? null,
          additionalProgrammeCostsMinor: costs.extraMinor?.toString() ?? null };
      }
    }
    if (!outputs.comparison) comparisonReasons.add('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING');
    else {
      if (outputs.comparison.id !== closeKey(trial.ref, assessment.ref, 'comparison')) {
        fail('FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
      }
      const comparisonCut = await resolveEconomicSourceCut(ctx, [outputs.comparison], undefined, scope);
      const causal = source(comparisonCut, outputs.comparison, 'INDEPENDENT_VALUER', scope.issuers);
      if (!causal) comparisonReasons.add('FIELD_PROGRAMME_COMPARISON_OWNER_UNVERIFIED');
      else {
        const adjudication = comparisonClose.parse(causal.claim);
        if (!same(adjudication.registrationRef, trial.ref) || !same(adjudication.assessmentRef, assessment.ref) ||
            !same(adjudication.financeRef, outputs.finance) || !same(adjudication.eligiblePopulationRef, m.eligiblePopulationRef) ||
            adjudication.matchedEnvelopeDigest !== plan.matchedEnvelopeDigest ||
            adjudication.inferencePolicyDigest !== plan.inferencePolicyDigest ||
            Date.parse(adjudication.from) !== Date.parse(m.periodStartAt) ||
            adjudication.untilExclusive !== plan.tailEndExclusiveAt) {
          fail('FIELD_PROGRAMME_COMPARISON_BINDING_MISMATCH');
        }
        if (!causal.field) comparisonReasons.add('GENERATED_COMPARISON_IS_NOT_FIELD_EVIDENCE');
        if (Date.parse(causal.knowledgeAt) < Date.parse(finance.knowledgeAt)) {
          comparisonReasons.add('COMPARISON_CLOSE_PREDATES_FINANCE');
        }
        const controls = adjudication.controls;
        if (controls.some(row => row.traceRef.id !== controlTraceKey(trial.ref, assessment.ref, row.id))) {
          fail('FIELD_PROGRAMME_CONTROL_TRACE_SLOT_CONFLICT');
        }
        const traces = await resolveEconomicSourceCut(ctx, controls.map(row => row.traceRef), undefined, scope);
        for (const row of controls) {
          const primary = source(traces, row.traceRef, 'CONTROL_SOURCE', scope.issuers);
          if (!primary) {
            comparisonReasons.add('MATCHED_PRIMARY_CONTROL_TRACE_UNAVAILABLE');
            continue;
          }
          const trace = controlTrace.parse(primary.claim);
          const point = controlPoint(trace, m.priceLeakagePilot!.eligibleLines);
          const terminal = controlTraceAtClosedCut(trace.untilExclusive, assessment.knowledgeAt,
            primary.knowledgeAt, causal.knowledgeAt);
          if (!primary.field) comparisonReasons.add('GENERATED_CONTROL_TRACE_IS_NOT_FIELD_EVIDENCE');
          if (!terminal) comparisonReasons.add('PRIMARY_CONTROL_TRACE_OUTSIDE_SIGNED_CUT');
          if (row.traceDigest !== economicHash(trace) || trace.id !== row.id ||
              trace.stackAndTermsDigest !== row.stackAndTermsDigest || trace.from !== adjudication.from ||
              trace.untilExclusive !== adjudication.untilExclusive || trace.entityId !== m.reportingEntityId ||
              !same(trace.eligiblePopulationRef, m.eligiblePopulationRef) || !same(trace.registrationRef, trial.ref) ||
              !same(trace.assessmentRef, assessment.ref) || trace.matchedEnvelopeDigest !== plan.matchedEnvelopeDigest ||
              !terminal || point === null || point < BigInt(row.realizedNetProfit.lowerMinor) ||
              point > BigInt(row.realizedNetProfit.upperMinor)) {
            comparisonReasons.add('PRIMARY_CONTROL_COHORT_OR_NET_PROFIT_NOT_RECONCILED');
          }
        }
        comparison = compareRealized(plan, adjudication, adjustedCandidate);
        if (comparison.reason) comparisonReasons.add(comparison.reason);
      }
    }
  }
  if(now>=Date.parse(m.periodStartAt)) {
    const frozen=await listStoredEconomicHistory(ctx,mand.ref.id,new Date(Date.parse(m.periodStartAt)-1).toISOString());
    if(!frozen.complete||![mand.ref.id,trial.ref.id].every(id=>frozen.records.some(r=>r.ref.id===id)))reasons.add('PREINTERVENTION_COMMIT_CUT_UNPROVEN');
    if (plan.field) {
      const intents = frozen.records.filter(record => record.payload.entryKind === 'INTENDED_ACTION')
        .map(record => parseFieldTestIntendedAction(record.payload.entry));
      const byCase = new Map(intents.map(intent => [intent.interventionId, intent]));
      if (intents.length !== plan.field.cases.length || plan.field.cases.some(row =>
          byCase.get(row.interventionId)?.intendedActionDigest !== row.intendedActionDigest ||
          byCase.get(row.interventionId)?.unitId !== row.canonicalUnitId ||
          byCase.get(row.interventionId)?.incumbentPolicyRef.contentDigest !== plan.field!.incumbent.intendedPolicyDigest)) {
        reasons.add('PREINTERVENTION_INCUMBENT_INTENT_CUT_UNPROVEN');
      }
    }
  }
  // DB-computed commit knowledge, not just body validAt. Recheck owner access
  // after remote I/O and withhold superseded assessments even without a new entry.
  const history=await listStoredEconomicHistory(ctx,mand.ref.id,undefined,typeof assessment?.payload.historyKnowledgeAt==='string'?assessment.payload.historyKnowledgeAt:undefined);
  if(!history.complete || history.hasFieldTestEntriesCommittedAfterCut || (assessment&&(
    typeof assessment.payload.historyKnowledgeAt!=='string'||!history.records.some(r=>r.ref.id===assessment.ref.id)||
    history.records.some(r=>r.kind==='ASSESSMENT' && r.ref.id!==assessment.ref.id && Date.parse(r.knowledgeAt)>=Date.parse(assessment.knowledgeAt)))))
    reasons.add('S7_ASSESSMENT_OR_HISTORY_NEEDS_RECONCILIATION');
  await checkFieldWorkAccess(ctx, plan);
  await assertCurrentOwner(ctx);
  const [objection] = await financeHolds(ctx,m.episodeId,mand.ref.id);
  if (objection && (!objection.response || objection.successor !== assessment?.ref.id))
    reasons.add('FINANCE_COMPARISON_CHALLENGED');
  const success = reasons.size === 0 && comparisonReasons.size === 0 && adjustedCandidate !== null &&
    comparison?.strongestUpperMinor != null;
  const measuredAdverseReasons = new Set([
    'REGISTERED_OPPORTUNITIES_CANNOT_REACH_1T_UNDER_SIGNED_BOUNDS', 'V5_100B_BASELINE_1T_TARGET_NOT_REGISTERED',
    'FIRST_YEAR_PROFIT_AFTER_ALL_PROGRAMME_COSTS_BELOW_1T',
    'INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE', 'MINIMUM_LIQUIDITY_BREACHED', 'PEAK_FUNDED_LIMIT_BREACHED',
    'GROSS_DEPLOYMENT_LIMIT_BREACHED', 'STRESSED_LOSS_LIMIT_BREACHED', 'OUTSTANDING_LIMIT_BREACHED',
  ]);
  const measured = adjustedCandidate !== null && cash && fieldEvidence &&
    [...reasons].every(reason => measuredAdverseReasons.has(reason)) ? {
      label:'INDEPENDENT_FIELD_MEASUREMENT', attributableProfitLowerMinor:adjustedCandidate.toString(),
      s7FirstYearAttributableLowerMinor:candidate!.toString(), lifecycleCash:cash, fieldEvidence,
      assessmentRef:assessment!.ref, bankRef:v.sources!.bank, financeRef:v.sources!.finance,
      cashBaselineRef:v.sources!.cashBaseline, cashAttributionRef:v.sources!.cashAttribution,
    } : null;
  if (!realized) economicReasons.add('RECONCILED_THREE_ARM_TAIL_MISSING');
  for (const issue of realized?.reasons ?? []) economicReasons.add(issue);
  const comparisonComplete=[...comparisonReasons].every(reason=>reason==='CONSERVATIVE_100X_NOT_MET');
  const accepted = realized && !economicReasons.size && measured && comparisonComplete &&
    !reasons.has('V5_100B_BASELINE_1T_TARGET_NOT_REGISTERED') ? realized.measurement : null;
  const realizedEconomics = {
    status:!accepted ? 'UNSCORED' : success && !realized!.adverse.length ? 'PASSED_ECONOMIC_SCREEN' : 'BELOW_THRESHOLD',
    reasons:[...new Set([...reasons,...comparisonReasons,...economicReasons,...(accepted ? realized!.adverse : [])])],
    ceiling:certified, measurement:accepted, releaseAuthorityGranted:false,
    qualification:'ECONOMICS_ONLY_REQUIRES_INDEPENDENT_CAPACITY_AND_LATENCY_CAMPAIGN',
  };
  const target=exactUsdMinor(m.targetAdditionalNetProfit);
  const lower=measured && adjustedCandidate!==null && accepted && BigInt(accepted.candidateLowerMinor)<adjustedCandidate
    ? BigInt(accepted.candidateLowerMinor) : measured ? adjustedCandidate : null;
  const rows=accepted?.history.filter(row=>row.arm==='CANDIDATE');
  const deliveries=rows?.flatMap(row=>row.delivery ? [row.delivery] : []);
  const durations=deliveries?.map(row=>Date.parse(row.deliveredAt)-Date.parse(row.reservedAt)).sort((a,b)=>a-b);
  const service=rows && deliveries && durations ? {
    eligible:rows.length, delivered:deliveries.length, nonadopted:rows.filter(r=>r.disposition==='NONADOPTED').length,
    failed:rows.filter(r=>r.disposition==='FAILED').length, denied:rows.filter(r=>r.disposition==='DENIED').length,
    reversals:rows.filter(r=>r.disposition==='REVERSED').length,
    lateDeliveries:deliveries.filter(r=>Date.parse(r.deliveredAt)>Date.parse(r.deadline)).length,
    reservationToDeliveryP95Ms:durations.length ? durations[Math.ceil(.95*durations.length)-1] : null,
    bookedHarmMinor:String(rows.reduce((sum,row)=>row.costs.reduce((n,c)=>c.kind==='HARM'?n+BigInt(c.amountMinor):n,sum),0n)),
    humanRescueCount:null, fullyLoadedSpendMinor:null,
  } : null;
  const gate = {schema:'finnor.field-programme-gate.v1',realizedEconomics,status:success?'PASSED_SINGLE_PERIMETER_SCREEN':'OPEN',
    scope:'ONE_PROSPECTIVELY_REGISTERED_USD_SITE',siteId:plan.siteId,currency:m.currency,
    sourceClass:field?'FIELD_ENDORSEMENTS':'NON_FIELD_SHADOW',registrationRef:trial.ref,mandateRef:mand.ref,
    treasury: plan.funding && protectedFunding ? {
      status:'HISTORICAL_RESERVATION', approvalRef:plan.funding.treasuryApprovalRef, reservationRef:plan.funding.reservationRef,
      fundedExposureMinor:plan.funding.fundedExposureMinor,validUntilAt:plan.funding.validUntilAt,
      remainingAtReservationMinor:String(BigInt(plan.funding.source.unrestrictedMinor) - BigInt(plan.funding.source.heldMinor) -
        BigInt(plan.funding.source.dueNowMinor) - BigInt(plan.liquidityFloorMinor) - BigInt(plan.funding.fundedExposureMinor)),
      currentAvailability:'REQUIRES_FRESH_OWNER_READ',
    } : null,
    eligibleCases:m.priceLeakagePilot!.eligibleLines.length,registeredChallengers:plan.challengers.length,
    headroom:headroom?{...headroom,sourceClass:field?'FIELD_ENDORSEMENTS':'GENERATED_OR_NONFIELD'}:null,
    registeredRevenueBaseline:m.annualRevenueBaseline,registeredProfitTarget:m.targetAdditionalNetProfit,
    reasons:[...reasons, ...comparisonReasons],attributableProfitLowerMinor:success?adjustedCandidate!.toString():null,
    fieldEvidence:success?fieldEvidence:null, fieldMeasurement:measured,
    ownerProgress:target===null || m.currency!=='USD' ? null : ownerProgress(target,null,lower,
      measured ? BigInt(measured.lifecycleCash.incrementalMinor) : null,measured ? confirmedRevenue : null),
    service, generalization:'UNPROVED_SINGLE_SITE',
    commercialReview:repeat && rows && accepted && lower!==null ?
      reviewRepeatEconomics(repeat.claim,repeat.binding,rows,lower,BigInt(accepted.candidateCashLowerMinor)):null,
    strongestControlUpperMinor:success?comparison!.strongestUpperMinor:null,lifecycleCash:success?cash:null,
    executionAuthorityGranted:false,aggregateCreditGranted:false,releaseAuthorityGranted:false};
  return {gate,plan,mandate:m,physical,evidence:assessment?.payload.assessmentEvidence as AssessedFieldEvidence|undefined};
}

// Private drill-down only. A unit price, a credit and a lower invoice are
// evidence about one origin, not additional entries in the attribution book.
const purchase = z.object({
  unitId:fieldId, contractId:fieldId, category:fieldId, termsRevision:fieldId,
  switchOn:z.string().date(), exclusions:fieldId, projectedUnits:fieldMoney,
  priorUnitMinor:fieldMoney, contractedUnitMinor:fieldMoney,
}).strict();

// A supplier close is not a programme measurement. Only the original posting
// and its single, fully witnessed unwind can enter this sensitivity.
const closeBinding={
  mandate:sourceRef,posting:sourceRef,correction:sourceRef.nullable(),workId:fieldId,effectId:fieldId,
  receiptDigest:fieldId,entityId:fieldId,currency:z.literal('USD'),
};
const financeStatement=z.object({
  ...closeBinding,viewer:z.string().uuid(),validUntil:z.string().datetime(),vehicles:z.array(fieldId).min(1).max(128),
  plan:sourceRef,volume:sourceRef,treasury:sourceRef,terms:purchase,journalMinor:fieldMoney,
  bookedCashMinor:fieldMoney,openLiabilityMinor:z.literal('0'),correctionRoute:z.enum(['WORKING_CAPITAL','NORMALIZED_DEBT']),
}).strict();
const movement=z.object({id:fieldId,at:z.string().datetime(),amountMinor:fieldMoney}).strict();
const bankStatement=z.object({...closeBinding,collection:movement,refund:movement.nullable()}).strict();
type SupplierHistory=Awaited<ReturnType<typeof readSupplierEconomicHistoryForReceipt>>;

export async function readSupplierFinanceReview(ctx:PeMutationContext,h:SupplierHistory) {
  try {
    return await resolveSupplierReview(ctx,h);
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof LedgerFault) return unavailable();
    throw error;
  }
}

async function resolveSupplierReview(ctx:PeMutationContext,h:SupplierHistory) {
  await assertCurrentOwner(ctx);
  const viewer=economicActor(ctx), tenantId=ctx.auth.tenantId;
  const {originalWorkId:workId,effectId,receiptDigest,mandateRef:mandate,postingRecordRef:posting}=h;
  const correction=h.corrections[0]??null;
  if(h.corrections.length>1 || (correction ? h.reason!=='SUPPLIER_POSTING_RECONCILIATION_REQUIRED' :
      !h.gross?.settledOnTime || h.gross.fundingStatus!=='SETTLED_RETAINED'))return unavailable();
  const cut=await listStoredEconomicHistory(ctx,mandate.id);
  const find=(ref:EconomicRef)=>cut.records.find(row=>same(row.ref,ref))??unavailable();
  const registration=find(mandate), original=find(posting);
  if(!cut.complete || registration.kind!=='PREREGISTRATION'||registration.payload.mode!=='PROSPECTIVE'||
      original.estimandId!==mandate.id||original.payload.entryKind!=='ACCOUNTING_LINE')return unavailable();
  const m=parseFieldTestMandate(registration.payload.mandate),pilot=m.priceLeakagePilot;
  if(!pilot||m.currency!=='USD'||!registration.event.rightsRef||m.independentFinanceReviewerRef.owner!=='FINANCIAL_SOURCE')
    return unavailable();
  const issuers=new Map(pilot.sourceIssuers.map(v=>[v.owner,v.principalId]));
  const roles=['FINANCIAL_SOURCE','TREASURY_SOURCE','INDEPENDENT_VALUER','DESTINATION_SOURCE'];
  const parties=roles.map(role=>issuers.get(role));
  if(!parties.every(Boolean)||issuers.size!==pilot.sourceIssuers.length||
      new Set([...parties,viewer]).size!==roles.length+1)return unavailable();
  const scope={issuers,rightsRef:String(registration.event.rightsRef)};
  const identity={semanticOwner:'S7',tenantId,principalId:viewer};
  const locate=(ref:EconomicRef|null)=>discoverEconomicOwnerReference(identity,posting.contentDigest,
    ref?.contentDigest??null,issuers.get('FINANCIAL_SOURCE')!,scope.rightsRef);
  const current=await locate(correction);
  if(!current)return unavailable();
  const baseline=correction?await locate(null):current;
  if(!baseline)return unavailable();
  const statements=await resolveEconomicSourceCut(ctx,correction?[baseline,current]:[current],undefined,scope);
  const statement=(ref:EconomicRef,adjustment:EconomicRef|null)=>{
    const data=source(statements,ref,'FINANCIAL_SOURCE',issuers)??unavailable();
    const book=financeStatement.parse(data.claim);
    const binding={mandate,posting,workId,effectId,receiptDigest,correction:adjustment,entityId:m.reportingEntityId,currency:m.currency};
    if(!same(book,{...book,...binding})||book.viewer!==viewer||
        signedMicros(data.knowledgeAt)<signedMicros(find(adjustment??posting).knowledgeAt))return unavailable();
    return {book,binding,...data};
  };
  const first=statement(baseline,null),latest=statement(current,correction);
  const {book}=latest, terms=book.terms;
  if(!same(first.book.plan,book.plan)||!same(first.book.volume,book.volume)||!same(first.book.terms,terms)||
      first.book.correctionRoute!==book.correctionRoute||first.field!==latest.field||
      (correction && signedMicros(first.knowledgeAt)>=signedMicros(find(correction).knowledgeAt)))return unavailable();
  const line=parseFieldTestAccountingLine(original.payload.entry);
  const settlement=async()=>{
    const commitments:Record<string,unknown>[]=await readStandingSettlement(tenantId,workId,viewer);
    const rows=commitments.filter(row=>row.effectId===effectId);
    if(rows.length!==1||rows[0]!.currentOwnerId!==viewer||rows[0]!.disputedMinor!=='0')return unavailable();
    const match=bindSupplierCreditPosting(m,line,rows[0]!.verifiedReceipt,{tenantId,workId,effectId});
    if(!match.receipt.allocation||signedMicros(match.receipt.settledAt)>signedMicros(h.originalDeadlineAt))return unavailable();
    return match;
  };
  const {receipt,cohort}=await settlement(),contract=cohort.supplierCredit!;
  const amount=BigInt(receipt.postedCreditMinor);
  const reversal=correction?parseFieldTestAccountingLine(find(correction).payload.entry):null;
  if(reversal && (find(correction!).payload.entryKind!=='ACCOUNTING_LINE'||
      reversal.priceLeakageBasis?.kind!=='REVERSAL'||reversal.priceLeakageBasis.reversesLineId!==line.lineId||
      !same(reversal.priceLeakageBasis.destinationRef,pilot.ledgerDestinationRef)||
      reversal.reportingEntityId!==line.reportingEntityId||reversal.currency!==line.currency||
      reversal.interventionId!==line.interventionId||reversal.recognitionClass!==line.recognitionClass||
      reversal.canonicalObjectId===line.canonicalObjectId||reversal.lineId===line.lineId||
      reversal.supersedesLineId||reversal.costCategory||reversal.priceLeakageBasis.supplierCredit||
      signedMicros(reversal.accrualAt)<signedMicros(first.knowledgeAt)||
      signedMicros(reversal.periodCloseAt)<signedMicros(reversal.accrualAt)||
      exactUsdMinor(reversal.amount.lower)!==-amount||exactUsdMinor(reversal.amount.upper)!==-amount))return unavailable();
  for(const row of cut.records){
    if(row.ref.id===posting.id||row.ref.id===correction?.id||
        !['ACCOUNTING_LINE','INCREMENTAL_COST'].includes(String(row.payload.entryKind)))continue;
    const other=parseFieldTestAccountingLine(row.payload.entry);
    if(other.priceLeakageBasis?.supplierCredit?.effectId===effectId||[line,reversal].some(item=>item&&
        (other.lineId===item.lineId||other.canonicalObjectId===item.canonicalObjectId||
         other.priceLeakageBasis?.reversesLineId===item.lineId||other.supersedesLineId===item.lineId||
         (other.interventionId===item.interventionId&&other.priceLeakageBasis?.kind==='POSTING'))))return unavailable();
  }
  const refs=[book.volume,book.plan,first.book.treasury,line.sourceRef,...(reversal?[book.treasury,reversal.sourceRef]:[])];
  const evidence=await resolveEconomicSourceCut(ctx,refs,undefined,scope);
  const witness=(ref:EconomicRef,role:SourceRole,through=first.knowledgeAt)=>{
    const read=source(evidence,ref,role,issuers)??unavailable();
    if(read.field!==latest.field||signedMicros(read.knowledgeAt)>signedMicros(through))return unavailable();
    return read;
  };
  for(const item of [line,reversal]){
    if(!item)continue;
    const read=witness(item.sourceRef,'FINANCIAL_SOURCE',item===line?first.knowledgeAt:latest.knowledgeAt);
    if(item.sourceRef.id!==supplierJournalKey(pilot.ledgerDestinationRef,item.canonicalObjectId)||
        signedMicros(read.knowledgeAt)<signedMicros(item.periodCloseAt)||
        !same(read.claim,priceLeakagePostingClaim(mandate,item)))return unavailable();
  }
  const q=quantity.parse(witness(book.volume,'DESTINATION_SOURCE').claim);
  const units=BigInt(q.receivedUnits)-BigInt(q.excludedUnits);
  const delta=BigInt(terms.priorUnitMinor)-BigInt(terms.contractedUnitMinor);
  if(book.volume.id!=='volume:'+posting.contentDigest||book.plan.id!=='decision:'+posting.contentDigest||
      terms.unitId!==h.unitId||terms.unitId!==q.unitId||terms.contractId!==contract.contractId||
      q.contractId!==terms.contractId||terms.switchOn>contract.servicePeriodStart||q.termsDigest!==economicHash(terms)||
      q.entityId!==m.reportingEntityId||q.workId!==workId||q.effectId!==effectId||q.from!==contract.servicePeriodStart||
      q.untilExclusive!==contract.servicePeriodEndExclusive||units<=0n||delta<=0n||units*delta!==amount)return unavailable();
  const valuation=witness(book.plan,'INDEPENDENT_VALUER');
  const plan=exitPlan.parse(valuation.claim);
  if(signedMicros(plan.asOf)>signedMicros(valuation.knowledgeAt)||signedMicros(plan.asOf)<signedMicros(original.knowledgeAt))
    return unavailable();
  const cash=(close:typeof latest)=>{
    const read=witness(close.book.treasury,'TREASURY_SOURCE',close.knowledgeAt);
    const bank=bankStatement.parse(read.claim);
    const {collection,refund}=bank;
    const expected=close.binding.correction?'0':String(amount);
    // One immutable Treasury slot per bank entry, not per claimant. A refund
    // occupies a new slot and must carry the same original collection.
    if(close.book.treasury.id!=='cash:'+economicHash((refund??collection).id)||
        !same(bank,{...bank,...close.binding})||!same(close.book.vehicles,plan.interests.map(i=>i.vehicleId))||
        close.book.journalMinor!==expected||close.book.bookedCashMinor!==expected||
        collection.amountMinor!==String(amount)||signedMicros(collection.at)<signedMicros(receipt.settledAt)||
        signedMicros(collection.at)>signedMicros(read.knowledgeAt)||!!refund!==!!close.binding.correction||
        (refund&&(!reversal||refund.id===collection.id||refund.amountMinor!==collection.amountMinor||
          signedMicros(refund.at)<signedMicros(reversal.periodCloseAt)||signedMicros(refund.at)<signedMicros(collection.at)||
          signedMicros(refund.at)>signedMicros(read.knowledgeAt))))return unavailable();
    return bank;
  };
  const bank=cash(latest);
  if(correction&&!same(bank.collection,cash(first).collection))return unavailable();
  const origin={entityId:m.reportingEntityId,opportunityId:posting.id,tailEndExclusiveAt:line.periodCloseAt,
    history:{delivery:{posting:{canonicalId:line.canonicalObjectId,reversal:null}}}};
  const prior=reviewExit(origin,plan,[],plan.asOf);
  const adjustments=correction&&reversal?[{decisionId:plan.decisionId,entityId:m.reportingEntityId,
    obligationId:correction.id,knownAt:reversal.periodCloseAt,amountMinor:String(amount),route:book.correctionRoute}]:[];
  const refreshed=await readSupplierEconomicHistoryForReceipt(ctx,{workId,effectId,receiptDigest});
  if(!same(refreshed.postingRecordRef,posting)||!same(refreshed.corrections,h.corrections)||
      refreshed.status!==h.status||refreshed.reason!==h.reason)return unavailable();
  await settlement();
  const finalCut=await listStoredEconomicHistory(ctx,mandate.id);
  if(!finalCut.complete||!same(finalCut.records.map(r=>r.ref),cut.records.map(r=>r.ref))||
      !same(await locate(correction),current))return unavailable();
  await assertCurrentOwner(ctx);
  const asOf=new Date().toISOString();
  const revised=reviewExit(origin,plan,adjustments,asOf);
  if(!prior||!revised||signedMicros(book.validUntil)<=signedMicros(asOf))return unavailable();
  return {asOf,postingId:posting.id,correctionId:correction?.id??null,entityId:m.reportingEntityId,
    qualification:latest.field?'PROTECTED_READBACK_ONLY':'GENERATED_CHALLENGE',
    matchedUnits:String(units),projectedMinor:String(delta*BigInt(terms.projectedUnits)),journalMinor:book.journalMinor,
    bankMinor:String(BigInt(bank.collection.amountMinor)-BigInt(bank.refund?.amountMinor??'0')),
    originalChoice:prior.choice,choice:revised.choice,originalHoldMinor:prior.holdMinor,holdMinor:revised.holdMinor,
    holdPresentMinor:revised.holdPresentMinor,sellMinor:revised.sellMinor,requiredProceedsMinor:revised.requiredProceedsMinor,
    interests:revised.interests,collections:revised.collections,service:null,recognizedProfitMinor:null,
    additionalOperatingCreditMinor:revised.additionalOperatingCreditMinor,executionAuthorityGranted:false};
}

const purchaseVolumeKey=(registration:EconomicRef,assessment:EconomicRef,unitId:string)=>
  'purchase-volume:'+economicHash([registration,assessment,unitId]);
const quantity=z.object({
  workId:fieldId,effectId:fieldId,entityId:fieldId,contractId:fieldId,unitId:fieldId,termsDigest:fieldId,
  from:z.string().date(),untilExclusive:z.string().date(),receivedUnits:fieldMoney,excludedUnits:fieldMoney,
}).strict();
export async function readPurchasingTrace(ctx:PeMutationContext,v:z.infer<typeof fieldProgrammeRead>,
    terms:unknown,volumeRef:EconomicRef) {
  const basis=purchase.parse(terms);
  const {gate,plan,mandate,physical,evidence}=await resolveFieldProgramme(ctx,v,{unitId:basis.unitId,ref:volumeRef});
  const parsed=quantity.safeParse(physical?.claim);
  if (!parsed.success) return null;
  const q=parsed.data, matched=BigInt(q.receivedUnits)-BigInt(q.excludedUnits);
  const row=gate.realizedEconomics.measurement?.history.find(h=>h.arm==='CANDIDATE' && h.unitId===basis.unitId);
  const origin=plan.field?.cases.find(c=>c.canonicalUnitId===basis.unitId);
  const contract=mandate.priceLeakagePilot?.eligibleLines.find(c=>c.invoiceLineId===basis.unitId)?.supplierCredit;
  const post=row?.delivery?.posting;
  const book=evidence?.realizedLines?.find(line=>line.lineId===post?.lineId);
  const delta=BigInt(basis.priorUnitMinor)-BigInt(basis.contractedUnitMinor);
  if (!row || !post || !origin || !contract || !book || !gate.fieldMeasurement ||
      origin.opportunityDigest!==economicHash(basis) || contract.contractId!==basis.contractId ||
      basis.switchOn>contract.servicePeriodStart || row.workId!==contract.workId ||
      q.entityId!==mandate.reportingEntityId || q.workId!==row.workId || q.effectId!==row.delivery?.effectId ||
      q.contractId!==contract.contractId || q.unitId!==row.unitId || q.termsDigest!==origin.opportunityDigest ||
      q.from!==contract.servicePeriodStart || q.untilExclusive!==contract.servicePeriodEndExclusive ||
      matched<=0n || delta<=0n || matched*delta!==BigInt(post.amountMinor)) return null;
  return {entityId:mandate.reportingEntityId,currency:mandate.currency,opportunityId:origin.opportunityId,
    terms:basis,projectedMinor:String(delta*BigInt(basis.projectedUnits)),
    volumeRef,receivedUnits:q.receivedUnits,excludedUnits:q.excludedUnits,matchedUnits:String(matched),grossMinor:post.amountMinor,
    bookCloseAt:book.periodCloseAt,financeRef:gate.fieldMeasurement.financeRef,bankRef:gate.fieldMeasurement.bankRef,
    tailEndExclusiveAt:plan.tailEndExclusiveAt,history:row,additionalAttributionMinor:'0',executionAuthorityGranted:false};
}

const matchedBooks = z.object({
  ledger:realizedLedger, financeRef:sourceRef,
  NO_PRODUCT:financeClose, V5:financeClose,
}).strict();

async function resolveRealization(ctx:PeMutationContext,scope:ReturnType<typeof mandateContext>['scope'],
    trial:RecordValue, assessment:RecordValue, refs:z.infer<typeof economicsSources>, bankRef:EconomicRef,
    financeRef:EconomicRef, financeAt:string, allocationAt:string, plan:z.infer<typeof programmePlan>,
    roster:z.infer<typeof assignmentRoster>, mandateRef:EconomicRef) {
  const roles={controller:'FINANCIAL_SOURCE',treasury:'TREASURY_SOURCE',control:'CONTROL_SOURCE',
    evaluator:'INDEPENDENT_VALUER'} as const;
  const keys=Object.keys(roles) as (keyof typeof roles)[];
  if (keys.some(key=>refs[key].id!==studySlot(trial.ref,assessment.ref,key))) return null;
  const cut=await resolveEconomicSourceCut(ctx,keys.map(key=>refs[key]),undefined,scope);
  const read=(key:keyof typeof roles)=>source(cut,refs[key],roles[key],scope.issuers);
  const controller=read('controller'), treasury=read('treasury'), control=read('control'), evaluator=read('evaluator');
  if (!controller?.field || !treasury?.field || !control?.field || !evaluator?.field ||
      Date.parse(treasury.knowledgeAt)<Math.max(Date.parse(plan.tailEndExclusiveAt),Date.parse(financeAt)) ||
      Date.parse(controller.knowledgeAt)<Date.parse(treasury.knowledgeAt) ||
      Date.parse(control.knowledgeAt)<Math.max(Date.parse(controller.knowledgeAt),Date.parse(allocationAt)) ||
      Date.parse(evaluator.knowledgeAt)<Date.parse(control.knowledgeAt)) return null;
  const bookRead=matchedBooks.safeParse(controller.claim), bankRead=armTreasuryClose.safeParse(treasury.claim);
  const controlRead=qualifiedControl.safeParse(control.claim), conclusion=independentFinding.safeParse(evaluator.claim);
  if (!bookRead.success || !bankRead.success || !controlRead.success || !conclusion.success) return null;
  const books=bookRead.data, ledger=books.ledger, banks=bankRead.data;
  const qualification=controlRead.data, finding=conclusion.data;
  const digest=economicHash(ledger), custody=realizationCustody(ledger.units);
  const expected=economicHash([ctx.auth.tenantId,mandateRef,trial.ref,assessment.ref,plan,bankRef,financeRef]);
  if ([ledger,banks,qualification,finding].some(v=>v.cutDigest!==expected) ||
      [banks,qualification,finding].some(v=>v.ledgerDigest!==digest) ||
      !same(books.financeRef,financeRef) || !same(banks.bankRef,bankRef) ||
      !same(banks.reservationRef,plan.funding!.reservationRef) ||
      qualification.stackDigest!==roster.v5StackDigest || qualification.allocationAndDestinationReceiptsDigest!==custody ||
      !same(finding.controlRef,refs.control) || !same(finding.treasuryRef,refs.treasury) ||
      !same(finding.controllerRef,refs.controller) || finding.inferencePolicyDigest!==plan.inferencePolicyDigest ||
      finding.interferenceBoundaryDigest!==roster.interferenceBoundaryDigest) return null;
  const reasons:string[]=[];
  const reconcile=(arm:'V5'|'NO_PRODUCT')=>{
    const bank=banks[arm], finance=books[arm];
    if (!bank.fundedAccountsDigest || !same(finance.bankRef,refs.treasury) ||
        [bank,finance].some(v=>!same(v.registrationRef,trial.ref)||!same(v.assessmentRef,assessment.ref))) {
      reasons.push('MATCHED_BANK_AND_CONTROLLER_BINDING_MISMATCH');
    }
    const risk=evaluateCash({...plan,field:{...plan.field!,fundedAccountsDigest:bank.fundedAccountsDigest ?? ''}},finance,bank);
    for (const issue of risk.reasons) {
      // A no-product baseline may be zero or loss-making.
      if (arm!=='NO_PRODUCT' || issue!=='INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE') reasons.push(arm+'_'+issue);
    }
    return {bank,finance};
  };
  const accounts={V5:reconcile('V5'),NO_PRODUCT:reconcile('NO_PRODUCT')};
  return {accounts,ledger,finding,reasons};
}

const fieldOperatingId = z.string().uuid();
const operatingDigest = z.string().regex(/^[a-f0-9]{64}$/);
const operatingRoster = z.object({
  cases: z.array(z.object({
    interventionId: fieldOperatingId, workId: fieldOperatingId, destinationReadbackRef: z.null(),
    effect: z.object({
      id: fieldOperatingId, semanticHash: operatingDigest,
      reservationRef: z.object({
        owner: z.literal('S5'), id: z.string().min(1).max(512),
        version: z.string().min(1).max(128), contentDigest: operatingDigest,
      }).strict(),
    }).strict(),
  }).strict()).nonempty().max(256),
  coveredWorkIds: z.array(fieldOperatingId).nonempty().max(256),
}).strict();

/** Check retained supplier Work at a single authorized cut. A positive read
 * neither enrolls the employee in a study nor attributes economic results. */
export async function verifyFieldOperatingWork(tenantId: string, principalId: string,
  report: unknown, shadowStart: string, cutoff: string): Promise<boolean> {
  const roster = operatingRoster.safeParse(report);
  const instant = z.string().datetime({offset: true});
  if (!roster.success || !fieldOperatingId.safeParse(tenantId).success ||
      !fieldOperatingId.safeParse(principalId).success ||
      !instant.safeParse(shadowStart).success || !instant.safeParse(cutoff).success) return false;
  const { cases, coveredWorkIds } = roster.data;
  const remaining = new Set(coveredWorkIds);
  if (remaining.size !== coveredWorkIds.length || remaining.size !== cases.length ||
      cases.some(c => c.interventionId !== c.workId || !remaining.delete(c.workId))) return false;

  return withTenantTransaction(tenantId, {userId: principalId, readOnly: true, isolation: 'repeatable read'},
    async (db, client) => {
      for (const {workId, effect} of cases) {
        if (!await canReadEmployeeWork(tenantId, workId, principalId, db)) return false;
        // One consumption, one outbound attempt and an unambiguous present
        // observation. Reject a contradictory history even if later restored.
        const result = await client.query(`
          SELECT 1
          FROM finnor_os.standing_settlement_commitments c
          JOIN finnor_os.works w ON (w.tenant_id,w.id)=(c.tenant_id,c.work_id)
          JOIN finnor_os.users employee ON (employee.tenant_id,employee.id)=(c.tenant_id,c.original_owner_id)
          JOIN finnor_os.business_effects e ON (e.tenant_id,e.id)=(c.tenant_id,c.effect_id)
          JOIN finnor_os.s5_consumptions u ON u.tenant_id=c.tenant_id AND u.node_id=c.work_id::text
          JOIN finnor_os.s5_consumption_states s ON (s.tenant_id,s.consumption_id)=(u.tenant_id,u.consumption_id)
          JOIN finnor_os.s5_reservations r ON (r.tenant_id,r.reservation_id)=(u.tenant_id,u.reservation_id)
          JOIN finnor_os.s5_reservation_origins o ON (o.tenant_id,o.reservation_id)=(r.tenant_id,r.reservation_id)
          JOIN finnor_os.external_operations op ON (op.tenant_id,op.business_effect_id)=(c.tenant_id,c.effect_id)
          JOIN finnor_os.provider_operation_attempts a ON (a.tenant_id,a.external_operation_id)=(op.tenant_id,op.id)
          JOIN finnor_os.provider_invocations i ON (i.tenant_id,i.provider_operation_attempt_id)=(a.tenant_id,a.id)
          CROSS JOIN LATERAL (
            SELECT b.checked_at,b.classification,b.evidence
            FROM finnor_os.standing_settlement_readbacks b
            WHERE (b.tenant_id,b.effect_id,b.operation_id)=(c.tenant_id,c.effect_id,op.id)
            ORDER BY b.checked_at DESC FETCH FIRST 1 ROW WITH TIES
          ) head
          WHERE c.tenant_id=$1 AND c.original_owner_id=$2 AND c.work_id=$3 AND c.effect_id=$4
            AND coalesce(w.current_owner_id,w.created_by)=$2 AND employee.status='active'
            AND w.status<>'cancelled' AND e.status='verified' AND e.semantic_hash=$5
            AND e.domain_action_id=c.action_id AND u.principal_id=$2
            AND r.status='SETTLED_RETAINED' AND r.revocation_reason IS NULL
            AND o.body->'ref'=$6::jsonb AND u.body->'reservationRef'=o.body->'ref'
            AND s.status='RECONCILED' AND s.effect_ref->>'id'=c.effect_id::text
            AND s.effect_ref->>'contentDigest'=e.semantic_hash
            AND c.approved_at>=$7::timestamptz AND c.original_deadline_at=$8::timestamptz
            AND i.request_may_have_left_at BETWEEN c.approved_at AND c.settled_at
            AND c.settled_at<=c.original_deadline_at
            AND head.checked_at BETWEEN i.request_may_have_left_at AND c.original_deadline_at
            AND head.classification='present' AND head.evidence->'mismatches'='[]'::jsonb
            AND head.evidence#>>'{observed,effectId}'=c.effect_id::text
            AND head.evidence#>>'{observed,effectHash}'=e.semantic_hash
            AND head.evidence#>>'{observed,decisionDigest}'=c.decision_digest
            AND head.evidence#>>'{observed,currency}'=c.currency
            AND head.evidence#>>'{observed,postedCreditMinor}'=c.exposure_minor::text
            AND NOT EXISTS (
              SELECT 1 FROM finnor_os.standing_settlement_readbacks b
              WHERE (b.tenant_id,b.effect_id)=(c.tenant_id,c.effect_id)
                AND (b.operation_id<>op.id OR b.classification='divergent' OR
                 (b.classification='present' AND b.evidence->'observed' IS DISTINCT FROM head.evidence->'observed'))
            )`, [tenantId,principalId,workId,effect.id,effect.semanticHash,
          JSON.stringify(effect.reservationRef),shadowStart,cutoff]);
        if (result.rowCount !== 1) return false;
      }
      return true;
    });
}

/** W2 retains a reviewer's objection in the same transaction as the return.
 * Read only the matching mandate's opaque hold. No authority to write S7, and
 * no dependency on a successful protected delivery to withhold the claim. */
export async function financeHolds(ctx: PeMutationContext, inputId: string, mandateId: string) {
  if (!z.uuid().safeParse(inputId).success) return [];
  return withTenantTransaction(ctx.auth.tenantId, {userId:economicActor(ctx),readOnly:true}, async (_, c) => {
    const hold = await financeReviewTx(c,ctx.auth.tenantId,economicActor(ctx),inputId,mandateId);
    return hold ? [hold] : [];
  });
}

/** Required subset of the operating owner's cut. The pinned tree has no
 * readOperatingCut. Never accept replacement evidence from an HTTP caller. */
export interface FinanceOperatingScope {
  tenantId: string; principalId: string; workId: string; inputId: string; entityId: string;
  mandateId: string; rightsRef: string; policy: string; from: string; untilExclusive: string;
  revision: string; purpose: 'mandate-finance'; currency: 'USD'; scale: 2;
}
export interface FinanceOperatingCut {
  scope: FinanceOperatingScope;
  knowledgeAt: string;
  expiresAt: string;
  cutDigest: string;
  // An application is a separate bank observation. A credit is never itself a refund.
  grossReceipt: { ref: string; minor: string; appliedMinor: string | null;
    applicationRef?: string; reconciledAdjustmentRef?: string | null;
    refunds?: { ref: string; minor: string }[]; refundsComplete?: boolean;
  } | null;
  programmeSources?: z.infer<typeof programmeSources>;
  cashBasis?: {
    costs: {ref:string; minor:string}[]; paidTax: {ref:string; minor:string};
    ordinaryApplication: {ref:string; minor:string}; complete: boolean;
  };
  service: {
    unitId: string; activationRef: string; acceptanceRef: string; controllerRef: string;
    contractRef: string; policy: string; postingRef: string; adjustmentRef: string | null;
  } | null;
  comparison: {
    ordinaryRef: string; ordinaryMinor: string; reviewerId: string;
    roster: string[]; expenses: { ref: string; minor: string }[];
    alternative?: {ref:string; ordinaryMinor:string; roster:string[]};
    illustrativeTaxBps?: number;
    costsComplete: boolean; controlComplete: boolean; exclusiveUnit: boolean;
  } | null;
}

// A finance close can carry pointers to separately signed operating evidence.
// These private payloads are read from S6. No HTTP request supplies a cut,
// role, amount, title to the claim, or an assertion of signer independence.
const moneyEntry = z.object({ref:fieldId, minor:fieldMoney}).strict();
const operatingLink = z.object({
  schema:z.literal('finnor.finance-operating-links.v1'), scopeDigest:z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt:z.string().datetime(), destination:sourceRef.nullable(), control:sourceRef.nullable(),
  valuer:sourceRef.nullable(), treasury:sourceRef.nullable(),
}).strict();
const observation = {scopeDigest:z.string().regex(/^[a-f0-9]{64}$/)};
const serviceResult = z.object({...observation, schema:z.literal('finnor.service-acceptance.v1'),
  activatedAt:z.string().datetime(),acceptedAt:z.string().datetime(),obligationsComplete:z.literal(true),
  service:z.object({unitId:fieldId,activationRef:fieldId,acceptanceRef:fieldId,controllerRef:fieldId,
    contractRef:fieldId,policy:fieldId,postingRef:fieldId,adjustmentRef:fieldId.nullable()}).strict(),
}).strict();
const ordinaryResult = z.object({...observation,schema:z.literal('finnor.ordinary-service.v1'),
  ordinaryRef:fieldId,ordinaryMinor:fieldMoney,roster:z.array(fieldId).min(1).max(4096),
  controlComplete:z.literal(true),
}).strict();
const reviewResult = z.object({...observation,schema:z.literal('finnor.service-comparison.v1'),
  control:sourceRef,destination:sourceRef,expenses:z.array(moneyEntry).min(1).max(256),
  costsComplete:z.literal(true),exclusiveUnit:z.literal(true),
  illustrativeTaxBps:z.number().int().min(0).max(10000).optional(),
  cashBasisDigest:z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict();
const settlementResult = z.object({...observation,schema:z.literal('finnor.service-settlement.v1'),
  grossReceipt:z.object({ref:fieldId,minor:fieldMoney,appliedMinor:fieldMoney.nullable(),applicationRef:fieldId.optional(),
    reconciledAdjustmentRef:fieldId.nullable(),refunds:z.array(moneyEntry).max(256),refundsComplete:z.boolean()}).strict(),
  cashBasis:z.object({costs:z.array(moneyEntry).min(1).max(256),paidTax:moneyEntry,
    ordinaryApplication:moneyEntry,complete:z.literal(true)}).strict().optional(),
}).strict();

export function financeScopeDigest(scope:FinanceOperatingScope, closeDigest:string, expiresAt:string) {
  // The local delivery revision includes the resulting S7 assessment itself.
  // It is fenced separately at delivery and must not form a hash cycle.
  const {revision:_,...binding}=scope;
  return economicHash({binding,closeDigest,expiresAt});
}

// A timestamp inside an assessment is not enrollment. Prove physical
// visibility on the database clock, including controls, refusals and misses.
export async function frozenFieldRoster(ctx:PeMutationContext, registration:EconomicRef,
    m:ReturnType<typeof parseFieldTestMandate>, rights:unknown) {
  const start=Date.parse(m.periodStartAt);
  if (start>Date.now() || !rights) return null;
  const frozen=await listStoredEconomicHistory(ctx,registration.id,new Date(start-1).toISOString());
  if (!frozen.complete || !frozen.records.some(r=>r.kind==='PREREGISTRATION' && same(r.ref,registration) &&
      r.event.rightsRef===rights && r.payload.mode==='PROSPECTIVE' && Date.parse(m.registeredAt)<=Date.parse(r.knowledgeAt))) return null;
  const members=new Map<string,string>();
  const units=new Set<string>();
  for (const r of frozen.records) {
    if (r.payload.entryKind!=='INTENDED_ACTION') continue;
    const a=parseFieldTestIntendedAction(r.payload.entry);
    if (r.kind!=='SOURCE' || r.revisionOf || r.event.rightsRef!==rights || r.estimandId!==registration.id ||
        Date.parse(a.registeredAt)>Date.parse(r.knowledgeAt) || Date.parse(r.validAt)>=start ||
        a.reportingEntityId!==m.reportingEntityId || members.has(a.interventionId) || units.has(a.unitId) ||
        !a.expectedBaselineNetProfit) return null;
    members.set(a.interventionId,a.unitId);
    units.add(a.unitId);
  }
  const cohort=m.priceLeakagePilot?.eligibleLines;
  if (!cohort || members.size!==cohort.length ||
      cohort.some(row=>members.get(row.interventionId)!==row.invoiceLineId)) return null;
  return members;
}

export async function readFinanceOperatingCut(ctx: PeMutationContext, scope: FinanceOperatingScope,
  signal: AbortSignal): Promise<FinanceOperatingCut | null> {
  signal.throwIfAborted();
  if (scope.tenantId!==ctx.auth.tenantId || scope.principalId!==economicActor(ctx) ||
      scope.principalId!==ctx.auth.userId || ctx.auth.role!=='owner' || scope.currency!=='USD' ||
      scope.scale!==2 || scope.purpose!=='mandate-finance') return null;
  const history=await listStoredEconomicHistory(ctx,scope.mandateId);
  const registered=history.records.find(r=>r.kind==='PREREGISTRATION' && r.ref.id===scope.mandateId);
  const assessments=history.records.filter(r=>r.kind==='ASSESSMENT');
  const latest=assessments.at(-1);
  if (!history.complete || !registered || registered.payload.mode!=='PROSPECTIVE' ||
      registered.principalId!==scope.principalId || registered.tenantId!==scope.tenantId ||
      registered.event.rightsRef!==scope.rightsRef || !latest || latest.payload.historyComplete!==true ||
      latest.estimandId!==registered.ref.id || latest.event.rightsRef!==scope.rightsRef ||
      latest.revisionOf!==(assessments.at(-2)?.ref.id??null) || !latest.payload.operatingClose) return null;
  const at=latest.payload.historyKnowledgeAt;
  if (typeof at!=='string' || !(Date.parse(at)<=Date.parse(latest.knowledgeAt)) ||
      history.records.some(r=>r.kind==='INVALIDATION' || r.event.rightsRef!==scope.rightsRef ||
        (r.payload.entryKind && Date.parse(r.knowledgeAt)>=Date.parse(at)))) return null;
  const close=z.object({ref:sourceRef,claimDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(latest.payload.operatingClose);
  const m=parseFieldTestMandate(registered.payload.mandate), pilot=m.priceLeakagePilot;
  if (!pilot || m.episodeId!==scope.inputId || m.reportingEntityId!==scope.entityId || m.currency!==scope.currency ||
      m.accountingBasis!==scope.policy || m.periodStartAt!==scope.from || m.periodEndAt!==scope.untilExclusive ||
      pilot.eligibleLines.some(line=>line.supplierCredit) || close.ref.owner!=='FINANCIAL_SOURCE') return null;
  const issuers=new Map(pilot.sourceIssuers.map(row=>[row.owner,row.principalId]));
  const sourceScope={issuers,rightsRef:scope.rightsRef};
  const roster=await frozenFieldRoster(ctx,registered.ref,m,registered.event.rightsRef);
  if (issuers.get('BUSINESS_OWNER')!==scope.principalId || !issuers.has('FINANCIAL_SOURCE') ||
      new Set(issuers.values()).size!==issuers.size) return null;
  signal.throwIfAborted();
  const signed=await resolveEconomicSourceCut(ctx,[close.ref],undefined,sourceScope);
  const finance=source(signed,close.ref,'FINANCIAL_SOURCE',issuers);
  const links=operatingLink.safeParse(economicSourceContent(signed.readbacks.get(close.ref.id))?.operating);
  if (!finance?.field || !links.success || signed.evidence[0]?.tenantId!==scope.tenantId ||
      economicHash(finance.claim)!==close.claimDigest || signedMicros(finance.knowledgeAt)<signedMicros(latest.validAt) ||
      signedMicros(finance.knowledgeAt)>signedMicros(latest.knowledgeAt)) return null;
  const {destination,control,valuer,treasury,scopeDigest,expiresAt}=links.data;
  if (Date.parse(expiresAt)<=Date.now() || scopeDigest!==financeScopeDigest(scope,close.claimDigest,expiresAt)) return null;
  if ((destination && destination.owner!=='DESTINATION_SOURCE') || (control && control.owner!=='CONTROL_SOURCE') ||
      (valuer && valuer.owner!=='INDEPENDENT_VALUER') || (treasury && treasury.owner!=='TREASURY_SOURCE')) return null;
  const refs=[destination,control,valuer,treasury].filter((r):r is EconomicRef=>!!r);
  if (!refs.length || new Set([close.ref.id,...refs.map(r=>r.id)]).size!==refs.length+1 ||
      refs.some(r=>!issuers.has(r.owner))) return null;
  signal.throwIfAborted();
  const cut=await resolveEconomicSourceCut(ctx,refs,undefined,sourceScope);
  signal.throwIfAborted();
  function claim(ref:EconomicRef|null,role:SourceRole) {
    if (!ref || ref.owner!==role || !cut.evidence.some(d=>d.ref.id===ref.id && d.tenantId===scope.tenantId)) return null;
    const proof=source(cut,ref,role,issuers);
    return proof?.field && signedMicros(proof.knowledgeAt)>=signedMicros(latest!.validAt) &&
      signedMicros(proof.knowledgeAt)<=signedMicros(finance!.knowledgeAt) ? proof.claim : null;
  }
  const accepted=serviceResult.safeParse(claim(destination,'DESTINATION_SOURCE'));
  const observed=ordinaryResult.safeParse(claim(control,'CONTROL_SOURCE'));
  const review=reviewResult.safeParse(claim(valuer,'INDEPENDENT_VALUER'));
  const receipts=settlementResult.safeParse(claim(treasury,'TREASURY_SOURCE'));
  const service=accepted.success && accepted.data.scopeDigest===scopeDigest &&
    signedMicros(accepted.data.activatedAt)>=signedMicros(scope.from) &&
    signedMicros(accepted.data.activatedAt)<=signedMicros(accepted.data.acceptedAt) &&
    signedMicros(accepted.data.acceptedAt)<signedMicros(scope.untilExclusive) &&
    signedMicros(accepted.data.acceptedAt)<=signedMicros(latest.validAt) &&
    history.records.some(r=>r.payload.entryKind==='ACCOUNTING_LINE' && r.ref.id===accepted.data.service.postingRef &&
      signedMicros(accepted.data.acceptedAt)<=signedMicros(r.validAt)) ? accepted.data.service : null;
  const bank=receipts.success && receipts.data.scopeDigest===scopeDigest ? receipts.data : null;
  let comparison:FinanceOperatingCut['comparison']=null;
  if (service && roster && observed.success && review.success && review.data.scopeDigest===scopeDigest &&
      observed.data.scopeDigest===scopeDigest && same(review.data.control,control) && same(review.data.destination,destination)) {
    const {ordinaryMinor,ordinaryRef,roster:observedRoster,controlComplete}=observed.data;
    const {expenses,exclusiveUnit,costsComplete,illustrativeTaxBps}=review.data;
    comparison={ordinaryMinor,ordinaryRef,roster:observedRoster,controlComplete,expenses,exclusiveUnit,costsComplete,
      reviewerId:issuers.get('INDEPENDENT_VALUER')!,...(illustrativeTaxBps!==undefined && {illustrativeTaxBps})};
  }
  const cashBasis=bank?.cashBasis && comparison && review.success &&
    economicHash(bank.cashBasis)===review.data.cashBasisDigest ? bank.cashBasis : null;
  // The live qualification overload checks Work objections through this
  // same reader. Compare raw commit-visible cuts here to avoid re-entry.
  const original=await listStoredEconomicHistory(ctx,scope.mandateId,at);
  const current=await listStoredEconomicHistory(ctx,scope.mandateId);
  signal.throwIfAborted();
  const entries=(h:typeof history)=>h.records.filter(r=>r.payload.entryKind).map(r=>r.ref);
  if (!original.complete || !current.complete || !same(entries(original),entries(current)) ||
      !same(current.records.map(r=>r.ref),history.records.map(r=>r.ref)) || Date.parse(expiresAt)<=Date.now()) return null;
  const facts={scope,knowledgeAt:finance.knowledgeAt,expiresAt,service,comparison,grossReceipt:bank?.grossReceipt??null,
    ...(cashBasis && {cashBasis})};
  return {...facts,cutDigest:economicHash([latest.ref,close,links.data,facts])};
}
