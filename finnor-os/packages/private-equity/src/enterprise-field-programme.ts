/** Opt-in Stage 4 S7 qualification. One prospectively authorised site, USD
 * reporting perimeter and cash/BAU policy at a time. Nothing here dispatches,
 * changes entitlements, posts an entry, or sums field results across owners. */
import { z } from 'zod';
import { readableEmployeeWorkIds, withTenantTransaction } from '../../db';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type { FieldTestReconciliationResult } from '../../shared-types/src/field-test-attribution';
import { economicHash } from '../../epistemic-runtime/src/economic-attribution';
import { parseFieldTestAccountingLine, parseFieldTestExecutionOutcome, parseFieldTestMandate } from '../../epistemic-runtime/src/field-test-attribution';
import { programmeRoles, programmePlan, programmeEndorsements, programmeSources, programmeIntent, closeKey, admissionRoles,
  validProgramme, bankClose, financeClose, comparisonClose, controlTrace, controlPoint, controlTraceAtClosedCut, controlTraceKey, exactUsdMinor, evaluateCash, economicHeadroom, compareRealized, fail,
  programmeAdmissionClaims, programmeFundingClaims, programmeExposureDigest, evaluateOperatingAccount, outsideYearChargeClaim,
  cashBaselineClose, cashBaselineReconciles, cashAttributionClaim, fieldOfferDispositionClaim, conservativeUsdMinorBounds,
  V5_PRIOR_REVENUE_MINOR, V5_NET_PROFIT_TARGET_MINOR, type FinanceClose, type ProgrammeRole } from '../../epistemic-runtime/src/field-programme';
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
type SourceRole = ProgrammeRole | 'CONTROL_SOURCE' | 'DESTINATION_SOURCE';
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

async function visibleFieldWorks(tenantId: string, actor: string, ids: readonly string[], db: Parameters<typeof readableEmployeeWorkIds>[3]) {
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    if ((await readableEmployeeWorkIds(tenantId, batch, actor, db)).length !== batch.length) return false;
  }
  return true;
}

async function visiblePredecessors(ctx: PeMutationContext, ids: readonly string[], from: string, periodStart: string) {
  if (!ids.length) return true;
  const actor = economicActor(ctx), tenant = ctx.auth.tenantId;
  return withTenantTransaction(tenant, {userId: actor, readOnly: true, isolation: 'repeatable read'}, async (db, client) => {
    if (!await visibleFieldWorks(tenant, actor, ids, db)) return false;
    const {rowCount} = await client.query(`SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=ANY($2::uuid[])
      AND created_at >= $3::timestamptz AND created_at < $4::timestamptz`, [tenant, ids, from, periodStart]);
    return rowCount === ids.length;
  });
}

export async function verifyFieldOperatingWork(tenant: string, actor: string,
    account: Pick<NonNullable<FinanceClose['operatingAccount']>, 'cases' | 'coveredWorkIds'>, shadowUntil: string, tailEnd: string) {
  const workIds = [...new Set([...account.coveredWorkIds, ...account.cases.flatMap(c => c.workId ? [c.workId] : [])])];
  const effects = account.cases.flatMap(c => c.effect ? [{ workId: c.workId, ...c.effect }] : []);
  return withTenantTransaction(tenant, {userId: actor, readOnly: true, isolation: 'repeatable read'}, async (db, client) => {
    if (!await visibleFieldWorks(tenant, actor, workIds, db)) return false;
    if (!effects.length) return true;
    const found = await client.query(`
      SELECT claim.id FROM jsonb_to_recordset($2::jsonb)
        AS claim(id uuid, "workId" uuid, "semanticHash" text, "reservationRef" jsonb)
      JOIN finnor_os.business_effects e ON e.tenant_id=$1 AND e.id=claim.id AND e.semantic_hash=claim."semanticHash"
      JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id AND a.work_id=claim."workId"
      JOIN finnor_os.s5_reservation_origins o ON o.tenant_id=e.tenant_id AND o.reservation_id=claim."reservationRef"->>'id'
        AND o.body->'ref'=claim."reservationRef"
      JOIN finnor_os.s5_reservations r ON r.tenant_id=o.tenant_id AND r.reservation_id=o.reservation_id
      WHERE e.status IN ('verified','compensated') AND e.verification IS NOT NULL AND e.observed_at IS NOT NULL
        AND e.authorized_at >= $3::timestamptz AND e.observed_at < $4::timestamptz
        AND e.execution_started_at BETWEEN e.authorized_at AND e.observed_at
        AND (o.body->>'createdAt')::timestamptz <= e.execution_started_at
        AND r.status IN ('SETTLED_RETAINED','RELEASED') AND EXISTS (
          SELECT 1 FROM finnor_os.s5_consumptions u JOIN finnor_os.s5_consumption_states s USING (tenant_id,consumption_id)
          WHERE u.tenant_id=r.tenant_id AND u.reservation_id=r.reservation_id AND s.status='RECONCILED'
            AND s.effect_ref->>'owner'='S6' AND s.effect_ref->>'id'=claim.id::text
            AND s.effect_ref->>'contentDigest'=claim."semanticHash" )`,
      [tenant, JSON.stringify(effects), shadowUntil, tailEnd]);
    return new Set(found.rows.map(row => row.id)).size === effects.length;
  });
}

async function resolveProtocol(ctx:PeMutationContext, record:RecordValue, plan:z.infer<typeof programmePlan>,
    refs:z.infer<typeof programmeEndorsements>){
  const {m,scope}=mandateContext(ctx,record); validProgramme(m,plan);
  const admission = plan.admission;
  const funding = admission?.funding;
  const fundingRefs = funding ? [funding.treasuryApprovalRef, funding.reservationRef] : [];
  const objects = [...programmeRoles.map(role => refs[role]),
    ...(admission ? admissionRoles.map(role => admission.sources[role]) : []), ...fundingRefs];
  if(new Set(objects.map(r=>r.id)).size!==objects.length)fail('FIELD_PROGRAMME_SIGNER_CONFLICT');
  const cut=await resolveEconomicSourceCut(ctx,objects,undefined,scope);
  const intent=programmeIntent(ctx.auth.tenantId,record.ref,plan);
  const review = (owner: SourceRole, ref: EconomicRef, claim: unknown) => {
    const read=source(cut,ref,owner,scope.issuers);
    return read && Date.parse(read.knowledgeAt)>=Date.parse(record.knowledgeAt) && Date.parse(read.knowledgeAt)<Date.parse(m.periodStartAt)
      && same(read.claim,claim) ? read : null;
  };
  const checks=programmeRoles.map(owner=>review(owner, refs[owner], {...intent,role:owner}));
  if(checks.some(v=>!v))fail('FIELD_PROGRAMME_PREINTERVENTION_ENDORSEMENT_UNVERIFIED');
  const field = checks.every(v=>v!.field);
  if (!admission) return {m,scope,field,admitted:false,protectedFunding:false,fundingRefs};
  const destination = scope.issuers.get('DESTINATION_SOURCE');
  if (!destination || [...programmeRoles, 'CONTROL_SOURCE'].some(role => scope.issuers.get(role) === destination)) {
    fail('FIELD_PROGRAMME_DESTINATION_OWNER_REQUIRED');
  }
  const claims = programmeAdmissionClaims(ctx.auth.tenantId, m, record.ref, plan);
  const qualified = admissionRoles.map(role => review(role, admission.sources[role], claims[role]));
  if (qualified.some(v => !v)) fail('FIELD_PROGRAMME_OPERATING_ADMISSION_UNVERIFIED');
  let protectedFunding = false;
  if (funding) {
    const expected = programmeFundingClaims(ctx.auth.tenantId, m, record.ref, plan);
    const approval = source(cut, funding.treasuryApprovalRef, 'TREASURY_SOURCE', scope.issuers);
    const reserve = source(cut, funding.reservationRef, 'TREASURY_SOURCE', scope.issuers);
    const treasuryAdmission = qualified[admissionRoles.indexOf('TREASURY_SOURCE')];
    if (!approval || !reserve || !treasuryAdmission || !same(approval.claim, expected.approval) ||
        !same(reserve.claim, expected.reservation) || Date.parse(approval.knowledgeAt) > Date.parse(reserve.knowledgeAt) ||
        Date.parse(reserve.knowledgeAt) > Date.parse(treasuryAdmission.knowledgeAt)) {
      return fail('FIELD_PROGRAMME_TREASURY_FUNDING_UNVERIFIED');
    }
    protectedFunding = approval.field && reserve.field;
  }
  if (!await visiblePredecessors(ctx, admission.predecessorWorkIds, admission.cashStartsAt, m.periodStartAt)) return unavailable();
  return {m,scope,field,admitted:field && qualified.every(v => v!.field),protectedFunding,fundingRefs};
}
export async function registerFieldProgramme(ctx:PeMutationContext, v:z.infer<typeof fieldProgrammeRegistration>) {
  const mandate=await readStoredEconomicRecord(ctx,v.mandateRecordId);
  const key='field-programme:'+economicHash(mandate.ref),digest=economicHash(v);
  const replay=await readEconomicReplay(ctx,'BENCHMARK_REGISTRATION',key,digest);
  if(replay)return {...replay.record,semanticReplay:replay.semanticReplay};
  const {m,field,admitted,protectedFunding,fundingRefs}=await resolveProtocol(ctx,mandate,v.plan,v.endorsements);
  if (field && !admitted) fail('FIELD_PROGRAMME_PROTECTED_OPERATING_ADMISSION_REQUIRED');
  if (field && !protectedFunding) fail('FIELD_PROGRAMME_PROTECTED_TREASURY_FUNDING_REQUIRED');
  const saved=await persistEconomicRecord(ctx,{kind:'BENCHMARK_REGISTRATION',estimandId:mandate.ref.id,
    idempotencyKey:key,semanticRequestDigest:digest,freezeBefore:m.periodStartAt,
    rightsRef:String(mandate.event.rightsRef),validAt:m.registeredAt,horizon:'H1',
    dependencies:[mandate.ref,...programmeRoles.map(role=>v.endorsements[role]),
      ...(v.plan.admission ? admissionRoles.map(role => v.plan.admission!.sources[role]) : []), ...fundingRefs],
    payload:{schema:'finnor.field-programme-registration.v1',plan:v.plan,endorsements:v.endorsements,
      scope:field?'PROTECTED_FIELD_ENDORSEMENTS':'NON_FIELD_SHADOW',executionAuthorityGranted:false},
    uncertainty:'OPEN_PENDING_REALIZED_FIELD_COMPARISON_AND_CASH'});
  return {...saved.record,semanticReplay:saved.semanticReplay};
}
async function matchedControlReasons(ctx: PeMutationContext, registrationRef: EconomicRef, assessment: RecordValue,
    m: ReturnType<typeof parseFieldTestMandate>, plan: z.infer<typeof programmePlan>,
    scope: ReturnType<typeof mandateContext>['scope'], readComparison: z.infer<typeof comparisonClose>, adjudicatedAt: string) {
  const reasons = new Set<string>();
  // The independent adjudicator's signed summary alone is not a matched
  // operator trial. Resolve the separately signed primary trace of EVERY
  // registered rival, recompute the case/cost point, retain the losses.
  const controls=readComparison.controls;
  if(controls.some(k=>k.traceRef.id!==controlTraceKey(registrationRef,assessment.ref,k.id)))fail('FIELD_PROGRAMME_CONTROL_TRACE_SLOT_CONFLICT');
  const traces=await resolveEconomicSourceCut(ctx,controls.map(k=>k.traceRef),undefined,scope);
  for(const k of controls) {
    const primary=source(traces,k.traceRef,'CONTROL_SOURCE',scope.issuers);
    if(!primary){reasons.add('MATCHED_PRIMARY_CONTROL_TRACE_UNAVAILABLE');continue;}
    const t=controlTrace.parse(primary.claim),point=controlPoint(t,m.priceLeakagePilot!.eligibleLines);
    if(!primary.field)reasons.add('GENERATED_CONTROL_TRACE_IS_NOT_FIELD_EVIDENCE');
    const terminal=controlTraceAtClosedCut(t.untilExclusive,assessment.knowledgeAt,primary.knowledgeAt,adjudicatedAt);
    if(!terminal)reasons.add('PRIMARY_CONTROL_TRACE_OUTSIDE_SIGNED_CUT');
    if(k.traceDigest!==economicHash(t)||t.id!==k.id||t.stackAndTermsDigest!==k.stackAndTermsDigest||
      t.from!==readComparison.from||t.untilExclusive!==readComparison.untilExclusive||t.entityId!==m.reportingEntityId||
      !same(t.eligiblePopulationRef,m.eligiblePopulationRef)||!same(t.registrationRef,registrationRef)||!same(t.assessmentRef,assessment.ref)||
      t.matchedEnvelopeDigest!==plan.matchedEnvelopeDigest||!terminal||point===null||
      (point!==null&&(point<BigInt(k.realizedNetProfit.lowerMinor)||point>BigInt(k.realizedNetProfit.upperMinor))))
      reasons.add('PRIMARY_CONTROL_COHORT_OR_NET_PROFIT_NOT_RECONCILED');
  }
  return reasons;
}

export async function readFieldProgramme(ctx: PeMutationContext, v: z.infer<typeof fieldProgrammeRead>) {
  await assertCurrentOwner(ctx);
  const trial = await readStoredEconomicRecord(ctx, v.registrationId);
  if (trial.kind !== 'BENCHMARK_REGISTRATION' || !trial.estimandId ||
      trial.payload.schema !== 'finnor.field-programme-registration.v1') return unavailable();
  const mand = await readStoredEconomicRecord(ctx, trial.estimandId);
  const plan = programmePlan.parse(trial.payload.plan);
  const {m, scope, field, admitted, protectedFunding} = await resolveProtocol(ctx, mand, plan, programmeEndorsements.parse(trial.payload.endorsements));
  const reasons = new Set<string>();
  const protectedTrial = field && trial.payload.scope === 'PROTECTED_FIELD_ENDORSEMENTS';
  if (!protectedTrial) reasons.add('NO_LIVE_SITE_WITH_PROTECTED_FIELD_AUTHORIZATION');
  if (!admitted) reasons.add('PROTECTED_OPERATING_ADMISSION_MISSING');
  if (!protectedFunding) reasons.add('PROTECTED_TREASURY_FUNDING_UNVERIFIED');
  const headroom = plan.headroom ? economicHeadroom(plan.headroom) : null;
  if (!headroom) reasons.add('COMPLETE_SIGNED_FUNDABLE_HEADROOM_UNESTABLISHED');
  else if (BigInt(headroom.upperMinor) < V5_NET_PROFIT_TARGET_MINOR) reasons.add('REGISTERED_OPPORTUNITIES_CANNOT_REACH_1T_UNDER_SIGNED_BOUNDS');

  const now = Date.now(), yearEnd = Date.parse(m.periodEndAt), tailEnd = Date.parse(plan.tailEndExclusiveAt);
  const cashStartsAt = plan.admission?.cashStartsAt ?? m.periodStartAt;
  if (now < yearEnd) reasons.add('FIRST_FULL_YEAR_NOT_CLOSED');
  if (now < tailEnd) reasons.add('CASH_TAIL_NOT_CLOSED');
  if (exactUsdMinor(m.annualRevenueBaseline) !== V5_PRIOR_REVENUE_MINOR ||
      exactUsdMinor(m.targetAdditionalNetProfit) !== V5_NET_PROFIT_TARGET_MINOR) reasons.add('V5_100B_BASELINE_1T_TARGET_NOT_REGISTERED');

  const assessment = v.assessmentId ? await readStoredEconomicRecord(ctx, v.assessmentId) : null;
  if (assessment && (assessment.kind !== 'ASSESSMENT' || assessment.estimandId !== mand.ref.id ||
      (assessment.payload.reconciliation as FieldTestReconciliationResult | undefined)?.schema !== 'finnor.field-test-reconciliation.v1')) return unavailable();
  const result = assessment?.payload.reconciliation as FieldTestReconciliationResult | undefined;
  const profit = result?.fieldAttributionLedger.attributableNetProfitAfterCosts;
  const recognized = result?.fieldAttributionLedger.recognizedNetProfitAfterCosts;
  const book = profit ? conservativeUsdMinorBounds(profit) : null;
  const substantiveS7Reasons = result?.fieldGate.blockingReasons.filter(reason =>
    !/^ATTRIBUTABLE_LOWER_BOUND_BELOW_(REGISTERED|200M)_TARGET$/.test(reason));
  const firstYearQualified = !!result && same(result.mandateRef, mand.ref) && result.reportingEntityId === m.reportingEntityId &&
    result.currency === 'USD' && Date.parse(result.asOf) === yearEnd && result.programmeOpportunityLedger.elapsedMonths === 12 &&
    result.fieldGate.independentFieldEvidenceEstablished && substantiveS7Reasons?.length === 0 &&
    result.priceLeakage?.completeEligibleCohort && result.priceLeakage.financeRecognized && result.fieldAttributionLedger.claimCurrent &&
    result.fieldAttributionLedger.completeCosts && book !== null;
  if (!firstYearQualified) reasons.add('S7_FULL_YEAR_ATTRIBUTABLE_NET_PROFIT_NOT_QUALIFIED');
  if (m.priceLeakagePilot!.eligibleLines.some(l => l.supplierCredit) && !firstYearQualified) {
    reasons.add('SUPPLIER_GROSS_POSTING_IS_NOT_NET_PROFIT_OR_CASH');
  }
  const through = assessment?.payload.priceLeakageObservationThroughAt;
  const maturityProven = typeof through === 'string' && Date.parse(through) === tailEnd;
  if (!maturityProven) reasons.add('S7_FINANCE_REVERSAL_TAIL_CUT_UNPROVEN');

  let preintervention = false;
  if (now >= Date.parse(m.periodStartAt)) {
    const frozen = await listStoredEconomicHistory(ctx, mand.ref.id, new Date(Date.parse(m.periodStartAt) - 1).toISOString());
    preintervention = frozen.complete && [mand.ref.id, trial.ref.id].every(id => frozen.records.some(r => r.ref.id === id));
    if (!preintervention) reasons.add('PREINTERVENTION_COMMIT_CUT_UNPROVEN');
  }

  let cash: ReturnType<typeof evaluateCash> | null = null, financeCloseBody: FinanceClose | null = null;
  let fieldFinancialEvidence = false;
  let independentCash = false;
  let candidate: bigint | null = null, candidateUpper: bigint | null = null;
  let outsideYearChargeMinor = 0n;
  let comparison: ReturnType<typeof compareRealized> | null = null;
  let compare: {body: z.infer<typeof comparisonClose>; recordedAt: string} | null = null;
  if (!v.sources || !assessment || !result) {
    reasons.add('SIGNED_TREASURY_AND_FINANCE_CLOSE_MISSING');
  } else {
    const outputs = v.sources;
    const names = (['bank', 'finance', 'cashBaseline', 'cashAttribution', 'comparison'] as const)
      .filter(name => outputs[name] !== undefined);
    if (names.some(name => outputs[name]?.id !== closeKey(trial.ref, assessment.ref, name))) fail('FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
    const cut = await resolveEconomicSourceCut(ctx, names.map(name => outputs[name]!), undefined, scope);
    const b = source(cut, outputs.bank, 'TREASURY_SOURCE', scope.issuers);
    const f = source(cut, outputs.finance, 'FINANCIAL_SOURCE', scope.issuers);
    if (!b || !f) return fail('FIELD_PROGRAMME_CLOSE_OWNER_UNVERIFIED');
    const bank = bankClose.parse(b.claim), finance = financeClose.parse(f.claim);
    const sameCut = (x: Pick<FinanceClose, 'registrationRef' | 'assessmentRef' | 'matchedEnvelopeDigest' | 'from' | 'untilExclusive'>) =>
      same(x.registrationRef, trial.ref) && same(x.assessmentRef, assessment.ref) && x.matchedEnvelopeDigest === plan.matchedEnvelopeDigest &&
      Date.parse(x.from) === Date.parse(cashStartsAt) && Date.parse(x.untilExclusive) === tailEnd;
    if (!sameCut(bank) || !sameCut(finance) || !same(finance.bankRef, outputs.bank) ||
        bank.entityId !== m.reportingEntityId || finance.entityId !== m.reportingEntityId) fail('FIELD_PROGRAMME_CLOSE_BINDING_MISMATCH');
    const closedInOrder = Date.parse(b.knowledgeAt) >= Math.max(tailEnd, Date.parse(assessment.knowledgeAt)) &&
      Date.parse(f.knowledgeAt) >= Date.parse(b.knowledgeAt);
    if (!closedInOrder) reasons.add('CLOSE_PREDATES_FINAL_OBSERVATION');
    if (!b.field || !f.field) reasons.add('GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE');
    cash = evaluateCash(plan, finance, bank);
    for (const reason of cash.reasons) reasons.add(reason);
    financeCloseBody = finance;

    if (outputs.cashBaseline && outputs.cashAttribution) {
      const baseline = source(cut, outputs.cashBaseline, 'CONTROL_SOURCE', scope.issuers);
      const valuer = source(cut, outputs.cashAttribution, 'INDEPENDENT_VALUER', scope.issuers);
      if (!baseline || !valuer) return fail('FIELD_CASH_COUNTERFACTUAL_OWNER_UNVERIFIED');
      const body = cashBaselineClose.parse(baseline.claim);
      if (!sameCut(body) || body.entityId !== m.reportingEntityId ||
          !same(body.eligiblePopulationRef, m.eligiblePopulationRef) || body.inferencePolicyDigest !== plan.inferencePolicyDigest ||
          !same(valuer.claim, cashAttributionClaim(body, {financeRef: outputs.finance, baselineRef: outputs.cashBaseline}))) {
        fail('FIELD_CASH_COUNTERFACTUAL_CUT_CONFLICT');
      }
      if (!cashBaselineReconciles(finance, body)) reasons.add('FIELD_CASH_BASELINE_DOES_NOT_MATCH_FINANCE');
      else if (!baseline.field || !valuer.field) reasons.add('FIELD_CASH_COUNTERFACTUAL_NOT_PROTECTED_FIELD_EVIDENCE');
      else if (!controlTraceAtClosedCut(body.untilExclusive, assessment.knowledgeAt, baseline.knowledgeAt, valuer.knowledgeAt) ||
          Date.parse(valuer.knowledgeAt) < Date.parse(f.knowledgeAt)) reasons.add('FIELD_CASH_COUNTERFACTUAL_BEFORE_FINAL_CUT');
      else independentCash = true;
    }

    if (plan.admission && finance.operatingAccount) {
      const account = finance.operatingAccount;
      const fieldIssues = new Set<string>();
      if (bank.exposureDigest !== programmeExposureDigest(finance)) fieldIssues.add('TREASURY_EXPOSURE_CUT_UNPROVEN');
      const history = await listStoredEconomicHistory(ctx, mand.ref.id, assessment.payload.historyKnowledgeAt as string | undefined);
      const candidates = history.records.filter(record => record.payload.entryKind === 'ACCOUNTING_LINE' || record.payload.entryKind === 'INCREMENTAL_COST')
        .map(record => parseFieldTestAccountingLine(record.payload.entry)).filter(line => Date.parse(line.accrualAt) <= yearEnd);
      const replaced = new Set(candidates.map(line => line.supersedesLineId));
      const activeLines = candidates.filter(line => !replaced.has(line.lineId));
      const outcomes = history.records.filter(record => record.payload.entryKind === 'EXECUTION_OUTCOME' && Date.parse(record.validAt) <= yearEnd)
        .map(record => parseFieldTestExecutionOutcome(record.payload.entry));
      const ledger = evaluateOperatingAccount(plan, m, finance, result, outcomes, activeLines);
      for (const reason of ledger.reasons) fieldIssues.add(reason);
      if (!history.complete) fieldIssues.add('FIELD_OPERATING_HISTORY_INCOMPLETE');
      if (result.fieldAttributionLedger.overlappingExposureUnitIds.length) fieldIssues.add('FIELD_OVERLAP_REQUIRES_DISJOINT_SETTLEMENT');
      if (!await verifyFieldOperatingWork(ctx.auth.tenantId, economicActor(ctx), account,
          m.priceLeakagePilot!.shadowUntil, finance.untilExclusive)) fieldIssues.add('FIELD_NATIVE_WORK_OR_RESERVATION_UNVERIFIED');

      const outside = account.costs.filter(charge => Date.parse(charge.accruedAt) < Date.parse(m.periodStartAt) || Date.parse(charge.accruedAt) >= yearEnd);
      const financialRefusal = 'FIELD_DESTINATION_OR_OUTSIDE_YEAR_SOURCE_UNVERIFIED';
      const dispositionRefusal = 'FIELD_OFFER_DISPOSITION_WITNESS_UNVERIFIED';
      const required: { ref: EconomicRef; owner: SourceRole; claim: unknown; at: string; refusal: string }[] = outside.flatMap(charge =>
        charge.sourceRef ? [{ref: charge.sourceRef, owner: 'FINANCIAL_SOURCE', claim: outsideYearChargeClaim(finance, charge),
          at: charge.accruedAt, refusal: financialRefusal}] : []);
      for (const outcome of outcomes) {
        if (!outcome.originalEffect) {
          const witness = outcome.manualAttestationRef;
          if (witness?.owner !== 'INDEPENDENT_VALUER') fieldIssues.add('FIELD_OFFER_DISPOSITION_WITNESS_MISSING');
          else required.push({ref: witness, owner: 'INDEPENDENT_VALUER', at: outcome.observedAt, refusal: dispositionRefusal,
            claim: fieldOfferDispositionClaim(mand.ref, m.eligiblePopulationRef, outcome)});
          continue;
        }
        if (!outcome.providerReadbackRef) continue;
        const {providerReadbackRef, manualAttestationRef: _, ...facts} = outcome;
        required.push({ref: providerReadbackRef, owner: 'DESTINATION_SOURCE', at: outcome.observedAt, refusal: financialRefusal,
          claim: {schema: 'finnor.price-leakage-destination-readback.v1', mandateRef: mand.ref,
            destinationRef: m.priceLeakagePilot!.ledgerDestinationRef, outcome: facts}});
      }
      const owned = await resolveEconomicSourceCut(ctx, required.map(item => item.ref), undefined, scope);
      for (const item of required) {
        const read = source(owned, item.ref, item.owner, scope.issuers);
        if (!read?.field || !same(read.claim, item.claim) || Date.parse(read.knowledgeAt) < Date.parse(item.at) ||
            Date.parse(read.knowledgeAt) > Date.parse(f.knowledgeAt)) fieldIssues.add(item.refusal);
      }
      for (const issue of fieldIssues) reasons.add(issue);
      outsideYearChargeMinor = ledger.outsideYearChargeMinor;
      fieldFinancialEvidence = fieldIssues.size === 0 && b.field && f.field && closedInOrder && cash.reconciled;
    } else {
      reasons.add('SIGNED_OPERATING_ACCOUNT_MISSING');
    }
    if (outputs.comparison) {
      const c = source(cut, outputs.comparison, 'INDEPENDENT_VALUER', scope.issuers);
      if (!c) return fail('FIELD_PROGRAMME_CLOSE_OWNER_UNVERIFIED');
      const body = comparisonClose.parse(c.claim);
      if (!sameCut(body) || !same(body.financeRef, outputs.finance) || !same(body.eligiblePopulationRef, m.eligiblePopulationRef) ||
          body.inferencePolicyDigest !== plan.inferencePolicyDigest) fail('FIELD_PROGRAMME_CLOSE_BINDING_MISMATCH');
      if (!c.field) reasons.add('GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE');
      if (Date.parse(c.knowledgeAt) < Date.parse(f.knowledgeAt)) reasons.add('CLOSE_PREDATES_FINAL_OBSERVATION');
      compare = {body, recordedAt: c.knowledgeAt};
      for (const reason of await matchedControlReasons(ctx, trial.ref, assessment, m, plan, scope, body, c.knowledgeAt)) reasons.add(reason);
    }
  }
  if (!v.sources?.cashBaseline || !v.sources.cashAttribution) reasons.add('SIGNED_FIELD_CASH_COUNTERFACTUAL_MISSING');
  if (!compare) reasons.add('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING');

  // Recheck committed history after remote I/O, including later corrections.
  const history = await listStoredEconomicHistory(ctx, mand.ref.id, undefined,
    typeof assessment?.payload.historyKnowledgeAt === 'string' ? assessment.payload.historyKnowledgeAt : undefined);
  const current = history.complete && !history.hasFieldTestEntriesCommittedAfterCut && (!assessment ||
    (typeof assessment.payload.historyKnowledgeAt === 'string' && history.records.some(r => r.ref.id === assessment.ref.id) &&
      !history.records.some(r => r.kind === 'ASSESSMENT' && r.ref.id !== assessment.ref.id && Date.parse(r.knowledgeAt) >= Date.parse(assessment.knowledgeAt))));
  if (!current) reasons.add('S7_ASSESSMENT_OR_HISTORY_NEEDS_RECONCILIATION');
  const fieldReady = protectedTrial && admitted && protectedFunding && preintervention && current && now >= tailEnd && firstYearQualified && maturityProven &&
    fieldFinancialEvidence && independentCash;
  if (fieldReady && book) {
    candidate = book.lower - outsideYearChargeMinor;
    candidateUpper = book.upper - outsideYearChargeMinor;
  }
  if (candidate === null || candidate < V5_NET_PROFIT_TARGET_MINOR) reasons.add('V5_FULL_YEAR_NET_AFTER_OFFERED_COSTS_BELOW_TARGET_OR_UNVERIFIED');
  if (compare) {
    comparison = compareRealized(plan, compare.body, candidate);
    if (comparison.reason) reasons.add(comparison.reason);
  }
  await assertCurrentOwner(ctx);
  const success = reasons.size === 0;
  return {
    schema: 'finnor.field-programme-gate.v1',
    status: success ? 'PASSED_SINGLE_PERIMETER_SCREEN' : 'OPEN',
    scope: 'ONE_PROSPECTIVELY_REGISTERED_USD_SITE', siteId: plan.siteId, currency: m.currency,
    sourceClass: field ? 'FIELD_ENDORSEMENTS' : 'NON_FIELD_SHADOW', registrationRef: trial.ref, mandateRef: mand.ref,
    eligibleCases: m.priceLeakagePilot!.eligibleLines.length, registeredChallengers: plan.challengers.length,
    headroom: headroom ? {...headroom, sourceClass: field ? 'FIELD_ENDORSEMENTS' : 'GENERATED_OR_NONFIELD'} : null,
    registeredRevenueBaseline: m.annualRevenueBaseline, registeredProfitTarget: m.targetAdditionalNetProfit,
    reasons: [...reasons], attributableProfitLowerMinor: success ? candidate!.toString() : null,
    strongestControlUpperMinor: success ? comparison!.strongestUpperMinor : null, lifecycleCash: success ? cash : null,
    fieldOutcome: fieldReady && candidate !== null && candidateUpper !== null && cash && financeCloseBody && v.sources ? {
      firstYearRecognizedDollars: recognized!,
      firstYearAttributableAfterOfferedCostsMinor: {lower: candidate.toString(), upper: candidateUpper.toString()},
      outsideFirstYearChargesMinor: outsideYearChargeMinor.toString(),
      coverage: {from: cashStartsAt, reportingEnd: m.periodEndAt, tailEndExclusiveAt: plan.tailEndExclusiveAt},
      cash, datedCash: financeCloseBody.events, financeRef: v.sources.finance, treasuryRef: v.sources.bank,
      cashBaselineRef: v.sources.cashBaseline, cashAttributionRef: v.sources.cashAttribution,
    } : null,
    executionAuthorityGranted: false, aggregateCreditGranted: false, releaseAuthorityGranted: false,
  };
}
