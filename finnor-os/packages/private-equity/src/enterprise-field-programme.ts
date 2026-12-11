/** Opt-in Stage 4 S7 qualification. One prospectively authorised site, USD
 * reporting perimeter and cash/BAU policy at a time. Nothing here dispatches,
 * changes entitlements, posts an entry, or sums field results across owners. */
import { z } from 'zod';
import { readableEmployeeWorkIds, withTenantTransaction } from '../../db';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type { FieldTestReconciliationResult } from '../../shared-types/src/field-test-attribution';
import { economicHash } from '../../epistemic-runtime/src/economic-attribution';
import { parseFieldTestIntendedAction, parseFieldTestMandate } from '../../epistemic-runtime/src/field-test-attribution';
import { programmeRoles, programmePlan, programmeEndorsements, programmeSources, programmeIntent, closeKey,
  validProgramme, bankClose, financeClose, comparisonClose, controlTrace, controlPoint, controlTraceAtClosedCut, controlTraceKey, exactUsdMinor, evaluateCash, economicHeadroom, compareRealized, fail,
  type ProgrammeRole } from '../../epistemic-runtime/src/field-programme';
import { fieldAllocationClose, fieldCloseKey, fieldDestinationClose, fieldEnrollmentClaim, fieldUnitClaim,
  checkFieldCosts, checkFieldOutcomes, type AssessedFieldEvidence } from '../../epistemic-runtime/src/field-programme-evidence';
import { LedgerFault } from '../../governed-execution/src/protocol';
import { readProtectedFieldSupplierPosting } from './enterprise-supplier-credit-posting';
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
function source(cut:Cut, ref:EconomicRef, owner:SourceRole, issuers:RoleSources) {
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
  if (plan.field) {
    const owners: SourceRole[] = [...programmeRoles, 'CONTROL_SOURCE', 'ALLOCATION_SOURCE', 'DESTINATION_SOURCE'];
    const principals = owners.map(owner => scope.issuers.get(owner));
    if (principals.some(id => !id) || new Set(principals).size !== owners.length) {
      fail('FIELD_PROGRAMME_DISTINCT_FIELD_OWNERS_REQUIRED');
    }
    objects.push(plan.field.allocationApprovalRef, ...plan.field.cases.map(item => item.unitClaimRef));
  }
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
  return {m,scope,field};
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
  const mandate=await readStoredEconomicRecord(ctx,v.mandateRecordId);
  const key='field-programme:'+economicHash(mandate.ref),digest=economicHash(v);
  await checkFieldWorkAccess(ctx, v.plan);
  const replay=await readEconomicReplay(ctx,'BENCHMARK_REGISTRATION',key,digest);
  if(replay)return {...replay.record,semanticReplay:replay.semanticReplay};
  const {m,field}=await resolveProtocol(ctx,mandate,v.plan,v.endorsements);
  const saved=await persistEconomicRecord(ctx,{kind:'BENCHMARK_REGISTRATION',estimandId:mandate.ref.id,
    idempotencyKey:key,semanticRequestDigest:digest,freezeBefore:m.periodStartAt,
    rightsRef:String(mandate.event.rightsRef),validAt:m.registeredAt,horizon:'H1',
    dependencies:[mandate.ref,...programmeRoles.map(role=>v.endorsements[role]),
      ...(v.plan.field ? [v.plan.field.allocationApprovalRef, ...v.plan.field.cases.map(item => item.unitClaimRef)] : [])],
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
  await checkFieldWorkAccess(ctx, plan);
  const {m,scope,field}=await resolveProtocol(ctx,mand,plan,programmeEndorsements.parse(trial.payload.endorsements));
  const reasons=new Set<string>();
  const comparisonReasons = new Set<string>();
  if(!field||trial.payload.scope!=='PROTECTED_FIELD_ENDORSEMENTS')reasons.add('NO_LIVE_SITE_WITH_PROTECTED_FIELD_AUTHORIZATION');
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
  const lower=result?.fieldAttributionLedger.attributableNetProfitAfterCosts?.lower;
  const candidate=typeof lower==='string'?exactUsdMinor(lower):null;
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
  let adjustedCandidate: bigint | null = candidate;
  let fieldEvidence: { destination: EconomicRef; allocation: EconomicRef; costCoverageDigest: string | null;
    additionalProgrammeCostsMinor: string | null } | null = null;
  if(!v.sources||!assessment) {
    reasons.add('SIGNED_TREASURY_AND_FINANCE_CLOSE_MISSING');
    comparisonReasons.add('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING');
  } else {
    const outputs = v.sources;
    if (outputs.bank.id !== closeKey(trial.ref, assessment.ref, 'bank') ||
        outputs.finance.id !== closeKey(trial.ref, assessment.ref, 'finance')) {
      fail('FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
    }
    const cut = await resolveEconomicSourceCut(ctx, [outputs.bank, outputs.finance], undefined, scope);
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
    if (!bank.field || !finance.field) reasons.add('GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE');
    if (Date.parse(bank.knowledgeAt) < Math.max(Date.parse(plan.tailEndExclusiveAt), Date.parse(assessment.knowledgeAt)) ||
        Date.parse(finance.knowledgeAt) < Date.parse(bank.knowledgeAt)) {
      reasons.add('CLOSE_PREDATES_FINAL_OBSERVATION');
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
        if (!destination.field || !allocation.field) reasons.add('GENERATED_OUTCOME_OR_RESERVATION_IS_NOT_FIELD_EVIDENCE');
        if (Date.parse(destination.knowledgeAt) < Math.max(Date.parse(plan.tailEndExclusiveAt), Date.parse(assessment.knowledgeAt)) ||
            Date.parse(allocation.knowledgeAt) < Math.max(Date.parse(destination.knowledgeAt), Date.parse(finance.knowledgeAt))) {
          reasons.add('FIELD_OUTCOME_CLOSE_PREDATES_FINAL_OBSERVATION');
        }
        for (const issue of checkFieldOutcomes(m, enrolled, assessed, landed, reserved)) reasons.add(issue);
        const postings = new Map((assessed.supplierPostings ?? []).map(posting => [posting.workId, posting]));
        const supplierWorks = new Set(m.priceLeakagePilot!.eligibleLines.flatMap(row => row.supplierCredit ? [row.supplierCredit.workId] : []));
        for (const row of landed.cases) {
          if (!row.performed || !supplierWorks.has(row.workId)) continue;
          const posted = postings.get(row.workId);
          try {
            if (!posted) {
              reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
              continue;
            }
            const current = await readProtectedFieldSupplierPosting(ctx, posted);
            if (current.effectId !== row.performed.effectId || current.reservationId !== row.performed.reservationId ||
                current.settlementReceiptDigest !== posted.receiptDigest) reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
          } catch (error) {
            if (!(error instanceof LedgerFault) || ![404, 409].includes(error.status)) throw error;
            reasons.add('FIELD_CURRENT_SUPPLIER_POSTING_UNPROVEN');
          }
        }
        const costs = checkFieldCosts(enrolled, readFinance.fieldCosts, assessed, readFinance.events,
          m.periodStartAt, m.periodEndAt, plan.tailEndExclusiveAt, exactUsdMinor);
        for (const issue of costs.issues) reasons.add(issue);
        if (costs.extraMinor !== null && candidate !== null) {
          adjustedCandidate = candidate - costs.extraMinor;
          if (adjustedCandidate < 100_000_000_000_000n) reasons.add('FIRST_YEAR_PROFIT_AFTER_ALL_PROGRAMME_COSTS_BELOW_1T');
          if (headroom && adjustedCandidate > BigInt(headroom.upperMinor)) reasons.add('REALIZED_PROFIT_EXCEEDS_CERTIFIED_OPPORTUNITY_BOUND');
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
    } : null;
  return {schema:'finnor.field-programme-gate.v1',status:success?'PASSED_SINGLE_PERIMETER_SCREEN':'OPEN',
    scope:'ONE_PROSPECTIVELY_REGISTERED_USD_SITE',siteId:plan.siteId,currency:m.currency,
    sourceClass:field?'FIELD_ENDORSEMENTS':'NON_FIELD_SHADOW',registrationRef:trial.ref,mandateRef:mand.ref,
    eligibleCases:m.priceLeakagePilot!.eligibleLines.length,registeredChallengers:plan.challengers.length,
    headroom:headroom?{...headroom,sourceClass:field?'FIELD_ENDORSEMENTS':'GENERATED_OR_NONFIELD'}:null,
    registeredRevenueBaseline:m.annualRevenueBaseline,registeredProfitTarget:m.targetAdditionalNetProfit,
    reasons:[...reasons, ...comparisonReasons],attributableProfitLowerMinor:success?adjustedCandidate!.toString():null,
    fieldEvidence:success?fieldEvidence:null, fieldMeasurement:measured,
    strongestControlUpperMinor:success?comparison!.strongestUpperMinor:null,lifecycleCash:success?cash:null,
    executionAuthorityGranted:false,aggregateCreditGranted:false,releaseAuthorityGranted:false};
}
