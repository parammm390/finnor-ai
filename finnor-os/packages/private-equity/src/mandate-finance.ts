import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withTenantTransaction } from '@finnor/db';
import type { FinanceMoney, FinanceProjectionV1 } from '../../shared-types/src/finance-projection-v1';
import type { FieldTestMandate, FieldTestReconciliationResult } from '../../shared-types/src/field-test-attribution';
import { economicHash } from '../../epistemic-runtime/src/economic-attribution';
import { parseFieldTestAccountingLine, parseFieldTestMandate } from '../../epistemic-runtime/src/field-test-attribution';
import { exactUsdMinor, programmePlan } from '../../epistemic-runtime/src/field-programme';
import { economicActor, financeReviewTx, listStoredEconomicHistory, type StoredEconomicRecord } from './economic-store';
import { readEnterpriseFieldTestValue } from './enterprise-field-test-ledger';
import { assertCurrentOwner, readFieldProgramme, readFinanceOperatingCut,
  type FinanceOperatingCut, type FinanceOperatingScope } from './enterprise-field-programme';
import type { PeMutationContext } from './types';

const usd = (minor: bigint): FinanceMoney => ({ currency: 'USD', scale: 2, minor: String(minor) });
const cents = (text: string) => typeof text === 'string' && /^(?:0|-?[1-9]\d{0,25})$/.test(text) ? BigInt(text) : null;
const distinct = (keys: string[]) => keys.every(k => typeof k === 'string' && k.length > 0 && k.trim() === k) && new Set(keys).size === keys.length;

/** Opt-in binding until Work progress exists. An S7 episode must name the
 * exact current input. Neither Work text nor a query string supplies records.
 * This locator grants no monetary claim. Always decode the actual S7 history. */
async function locate(c: PoolClient, tenant: string, owner: string, work: string) {
  const {rows} = await c.query<{input: string; subject: string; rights: string; version: string; last: string | null;
    members: string[]; latest: string | null; control: string | null; duplicate: boolean; reviewers_active: boolean; entity: string; reviewer: string; finance: string; business: string}>(`
    SELECT i.id AS input, r.record_id AS subject, r.event->>'rightsRef' AS rights, w.xmin::text AS version,
      (SELECT id FROM finnor_os.work_events WHERE tenant_id=w.tenant_id AND work_id=w.id ORDER BY seq DESC LIMIT 1) AS last,
      r.body #>> '{payload,mandate,reportingEntityId}' AS entity,
      roles.reviewer,roles.finance,roles.business,roles.control,
      (SELECT a.record_id FROM finnor_os.s7_economic_records a
       WHERE a.tenant_id=r.tenant_id AND a.principal_id=r.principal_id AND a.estimand_id=r.record_id
         AND a.kind='ASSESSMENT' ORDER BY a.knowledge_at DESC,a.record_id DESC LIMIT 1) AS latest,
      (SELECT count(*)=2 FROM finnor_os.users a WHERE a.tenant_id=w.tenant_id AND a.status='active'
        AND a.id::text IN (roles.reviewer,roles.finance)) AS reviewers_active,
      EXISTS(SELECT 1 FROM finnor_os.s7_economic_records a
        JOIN finnor_os.s7_economic_records b ON a.tenant_id=b.tenant_id AND a.principal_id=b.principal_id
          AND a.estimand_id<>b.estimand_id AND b.body #>> '{payload,entryKind}' IN ('ACCOUNTING_LINE','INCREMENTAL_COST')
          AND b.body #>> '{payload,entry,canonicalObjectId}'=a.body #>> '{payload,entry,canonicalObjectId}'
        WHERE a.tenant_id=r.tenant_id AND a.principal_id=r.principal_id AND a.estimand_id=r.record_id
          AND a.body #>> '{payload,entryKind}' IN ('ACCOUNTING_LINE','INCREMENTAL_COST')) AS duplicate,
      ARRAY(SELECT a.record_id FROM finnor_os.s7_economic_records a
          WHERE a.tenant_id=r.tenant_id AND a.principal_id=r.principal_id AND a.estimand_id=r.record_id
          ORDER BY a.knowledge_at,a.record_id LIMIT 4097) AS members
    FROM finnor_os.works w
    JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=w.current_owner_id
    JOIN finnor_os.work_inputs i ON i.tenant_id=w.tenant_id AND i.work_id=w.id
      AND i.id=finnor_os.current_work_input_id(w.tenant_id,w.id)
    JOIN finnor_os.s7_economic_records r ON r.tenant_id=w.tenant_id AND r.principal_id=u.id
      AND r.kind='PREREGISTRATION' AND r.body #>> '{payload,mandate,episodeId}'=i.id::text
      AND r.body #>> '{payload,mandate,schema}'='finnor.field-test-mandate.v1'
    CROSS JOIN LATERAL (
      SELECT max(v->>'principalId') FILTER (WHERE v->>'owner'='INDEPENDENT_VALUER') reviewer,
             max(v->>'principalId') FILTER (WHERE v->>'owner'='FINANCIAL_SOURCE') finance,
             max(v->>'principalId') FILTER (WHERE v->>'owner'='BUSINESS_OWNER') business,
             max(v->>'principalId') FILTER (WHERE v->>'owner'='CONTROL_SOURCE') control
      FROM jsonb_array_elements(r.body #> '{payload,mandate,priceLeakagePilot,sourceIssuers}') v
    ) roles
    WHERE w.tenant_id=$1 AND w.id=$2 AND u.id=$3 AND i.created_by=u.id AND w.created_by=u.id
      AND u.status='active' AND u.role='owner' AND u.id=nullif(current_setting('app.user_id',true),'')::uuid
    LIMIT 2`, [tenant,work,owner]);
  const row = rows[0];
  if (rows.length !== 1 || !row || row.members.length >= 4096) return null;
  const hold = await financeReviewTx(c,tenant,owner,row.input,row.subject);
  return { ...row, hold, revision: economicHash([tenant,owner,work,row,hold]) };
}

/** W2 already owns the transaction and participant checks. Only return the
 * revision and the assigned citation, never money or other assignments. */
export async function financeReviewScopeTx(c: PoolClient, programme: {
  tenant_id: string; principal_id: string; work_id: string; work_input_id: string;
}, signer: string, company: string, lineId: string, lock: boolean, reassess = false) {
  const { tenant_id: tenant, principal_id: owner, work_id: work } = programme;
  if (owner === signer) return null;
  if (lock) {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ['s7-economic:'+tenant+':'+owner]);
    await c.query("SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 FOR SHARE", [tenant,work]);
  }
  const row = await locate(c,tenant,owner,work);
  if (!row || !row.reviewers_active || row.input !== programme.work_input_id || row.entity !== company || (reassess ? row.control : row.reviewer) !== signer ||
      row.business !== owner || !row.finance || row.finance === signer || row.finance === owner) return null;
  if (reassess && (!row.hold || row.hold.response || !row.latest || row.hold.successor !== row.latest ||
      row.hold.line !== lineId || row.hold.signer === signer || row.reviewer === signer || row.duplicate ||
      row.hold.basis !== 'ORDINARY_COMPARISON')) return null;
  const lines = await c.query(`SELECT a.record_id FROM finnor_os.s7_economic_records a
    JOIN finnor_os.s7_economic_records r ON r.tenant_id=a.tenant_id AND r.principal_id=a.principal_id AND r.record_id=a.estimand_id
    WHERE a.tenant_id=$1 AND a.principal_id=$2 AND a.estimand_id=$3 AND a.kind='MEASUREMENT'
      AND a.body #>> '{payload,entryKind}' IN ('ACCOUNTING_LINE','INCREMENTAL_COST')
      AND a.body #>> '{payload,entry,lineId}'=$4 AND a.body #>> '{payload,entry,reportingEntityId}'=$5
      AND a.body #>> '{payload,entry,priceLeakageBasis,kind}'='POSTING'
      AND a.body #>> '{payload,entry,sourceRef,owner}'='FINANCIAL_SOURCE'
      AND a.body #>> '{payload,entry,recognitionClass}'='REALIZED_OPERATING_REVENUE'
      AND a.body #> '{payload,entry,priceLeakageBasis,destinationRef}'=r.body #> '{payload,mandate,priceLeakagePilot,ledgerDestinationRef}'
      AND r.body #>> '{payload,mandate,independentFinanceReviewerRef,owner}'='FINANCIAL_SOURCE'
      AND a.body #>> '{payload,entry,currency}'='USD' AND a.knowledge_at<=clock_timestamp()
      AND r.body #>> '{payload,mode}'='PROSPECTIVE' AND r.body #>> '{payload,mandate,currency}'='USD'
      AND r.body #>> '{payload,mandate,independentCausalReviewerRef,owner}'='INDEPENDENT_VALUER'
      AND a.event->>'rightsRef'=r.event->>'rightsRef'
    LIMIT 2`,[tenant,owner,row.subject,lineId,company]);
  if (lines.rowCount !== 1 || !row.members.includes(lines.rows[0].record_id)) return null;
  return { workRevision: row.revision, mandateId: row.subject, lineId, lineRef: String(lines.rows[0].record_id),
    assessmentId: row.latest, ...(reassess ? { challengeKey: row.hold!.key } : {}) };
}

function journalAt(m: FieldTestMandate, records: StoredEconomicRecord[]) {
  const journal: FinanceProjectionV1['journal'] = [];
  const keys = new Set<string>();
  const sources = new Set<string>();
  let valid = true, controller: string | null = null;
  let postedAt: number | null = null;
  let intervention: string | null = null;
  for (const record of records) {
    if (record.payload.entryKind !== 'ACCOUNTING_LINE') continue;
    const line = parseFieldTestAccountingLine(record.payload.entry);
    const minor = exactUsdMinor(line.amount.lower);
    const detail = line.priceLeakageBasis;
    if (record.kind !== 'MEASUREMENT' || record.revisionOf || line.sourceRef.owner !== 'FINANCIAL_SOURCE' ||
        line.controllerSignoffRef?.owner !== 'FINANCIAL_SOURCE' || line.sourceRef.id === line.controllerSignoffRef.id ||
        sources.has(line.controllerSignoffRef.id) ||
        sources.has(line.sourceRef.id) || (intervention !== null && line.interventionId !== intervention) ||
        !detail || !['POSTING','REVERSAL'].includes(detail.kind) || detail.supplierCredit ||
        line.reportingEntityId !== m.reportingEntityId || line.currency !== m.currency ||
        line.recognitionClass !== 'REALIZED_OPERATING_REVENUE' || line.supersedesLineId !== null ||
        !m.priceLeakagePilot?.eligibleLines.some(item => item.interventionId === line.interventionId && item.arm === 'FINNOR') ||
        economicHash(detail.destinationRef) !== economicHash(m.priceLeakagePilot.ledgerDestinationRef) ||
        Date.parse(line.accrualAt) < Date.parse(m.periodStartAt) || Date.parse(line.accrualAt) >= Date.parse(m.periodEndAt) ||
        Date.parse(line.periodCloseAt) < Date.parse(line.accrualAt) || Date.parse(line.periodCloseAt) > Date.parse(record.knowledgeAt) ||
        (detail.kind === 'REVERSAL' && (postedAt === null || Date.parse(line.periodCloseAt) < postedAt)) ||
        Date.parse(record.validAt) !== Date.parse(line.accrualAt) ||
        minor === null || minor !== exactUsdMinor(line.amount.upper) ||
        (detail.kind === 'POSTING' ? minor < 0n || detail.reversesLineId !== null : minor >= 0n || !detail.reversesLineId) ||
        keys.has(line.canonicalObjectId) || journal.some(item => item.lineId === line.lineId)) {
      valid = false;
      continue;
    }
    sources.add(line.sourceRef.id);
    sources.add(line.controllerSignoffRef.id);
    intervention = line.interventionId;
    if (detail.kind === 'POSTING') {
      controller = line.controllerSignoffRef?.id ?? null;
      postedAt = Date.parse(line.periodCloseAt);
    }
    keys.add(line.canonicalObjectId);
    journal.push({ ref: record.ref, lineId: line.lineId, amount: usd(minor), reverses: detail.reversesLineId });
  }
  const postings = journal.filter(line => !line.reverses), credits = journal.filter(line => line.reverses);
  const posting = postings.length === 1 ? postings[0] : undefined;
  const credit = credits[0];
  if (postings.length > 1 || credits.length > 1 || (credit && (!posting || credit.reverses !== posting.lineId ||
      BigInt(credit.amount.minor) + BigInt(posting.amount.minor) < 0n))) valid = false;
  return { journal, valid, posting, credit, controller };
}

function model(m: FieldTestMandate, data: FinanceOperatingCut | null, lines: ReturnType<typeof journalAt>, owner: string) {
  const { posting, credit, valid } = lines;
  const pilot = m.priceLeakagePilot, service = data?.service, basis = data?.comparison;
  const unit = pilot?.eligibleLines.filter(item => item.arm === 'FINNOR');
  if (!posting || !valid || !service || !pilot || unit?.length !== 1 || unit[0]!.invoiceLineId !== service.unitId ||
      service.policy !== m.accountingBasis || service.contractRef !== pilot.contractFamilyRef.id ||
      service.postingRef !== posting.ref.id || service.controllerRef !== lines.controller ||
      service.adjustmentRef !== (credit?.ref.id ?? null) ||
      !distinct([service.activationRef,service.acceptanceRef,service.controllerRef,service.contractRef,
        posting.ref.id,...(credit ? [credit.ref.id] : []),
        ...(data.grossReceipt ? [data.grossReceipt.ref] : [])]))
    return { earned: null, change: null };
  const earned = usd(BigInt(posting.amount.minor) + BigInt(credit?.amount.minor ?? '0'));
  const ordinary = basis && cents(basis.ordinaryMinor);
  const roster = pilot.eligibleLines.map(l => l.invoiceLineId).sort();
  if (!basis || ordinary == null || ordinary < 0n || basis.controlComplete !== true ||
      basis.costsComplete !== true || basis.exclusiveUnit !== true ||
      m.counterfactualMethod !== 'DESIGN_BASED_CLUSTER_CONTROL' || !basis.expenses.length ||
      !distinct([basis.ordinaryRef,service.activationRef,service.acceptanceRef,service.controllerRef,posting.ref.id,
        ...(credit ? [credit.ref.id] : []), ...(data.grossReceipt ? [data.grossReceipt.ref] : []),
        ...basis.expenses.map(e => e.ref)]) ||
      basis.ordinaryRef !== m.comparatorProtocolRef.id || basis.reviewerId === owner ||
      !pilot.sourceIssuers.some(s => s.owner === 'INDEPENDENT_VALUER' && s.principalId === basis.reviewerId) ||
      economicHash([...basis.roster].sort()) !== economicHash(roster))
    return { earned, change: null };
  const expenses: {ref:string; amount:FinanceMoney}[] = [];
  let total = 0n;
  for (const cost of basis.expenses) {
    const amount = cents(cost.minor);
    if (amount === null || amount < 0n) return { earned, change: null };
    total += amount;
    expenses.push({ref:cost.ref, amount:usd(amount)});
  }
  // Both comparisons use the same service, period, unwind, and cost cut.
  // A selected subset is a sensitivity check only. Never optimize the baseline.
  const beforeOrdinary = BigInt(earned.minor) - total;
  const result = beforeOrdinary - ordinary;
  const alt = basis.alternative;
  let alternative: NonNullable<FinanceProjectionV1['bridge']>['alternative'] = null;
  const population = new Set(roster);
  const other = alt && cents(alt.ordinaryMinor);
  if (alt && other != null && other >= 0n && alt.roster.length &&
      distinct(alt.roster) && alt.roster.every(unit => population.has(unit)) &&
      distinct([alt.ref,basis.ordinaryRef,posting.ref.id,...expenses.map(row=>row.ref)])) {
    const omittedUnits = roster.length - alt.roster.length;
    alternative = {sourceRef:alt.ref, ordinary:usd(other),change:usd(beforeOrdinary-other),
      difference:usd(ordinary-other), omittedUnits,selection:omittedUnits ? 'SELECTED_SUBSET':'SAME_ROSTER'};
  }
  // No implied loss carryforward, tax shield or rounding of fractional cents.
  const bps = basis.illustrativeTaxBps;
  const scaled = result >= 0n && bps !== undefined && Number.isInteger(bps) && bps >= 0 && bps <= 10000
    ? result * BigInt(10000 - bps) : null;
  return { earned, change: usd(result), bridge: {
    ordinary:usd(ordinary), expenses, expenseTotal:usd(total), alternative,
    illustrativeTaxBps:scaled === null ? null : bps!,
    illustrativeAfterTax:scaled !== null && scaled % 10000n === 0n ? usd(scaled / 10000n) : null,
    activationRef:service.activationRef, acceptanceRef:service.acceptanceRef, controllerRef:service.controllerRef,
    comparatorRef:basis.ordinaryRef, enrolledUnits:roster.length, serviceUnitId:service.unitId,
  }};
}

function cashAt(data: FinanceOperatingCut | null, lines: ReturnType<typeof journalAt>) {
  const bank = data?.grossReceipt;
  const empty = {net:null,applied:null,refunded:null,change:null,bridge:null};
  if (!bank) return {gross:null,...empty};
  const gross = cents(bank.minor);
  if (!bank.ref.trim() || gross === null || gross < 0n) return null;
  const pending = {gross:usd(gross),...empty};
  if (!lines.valid || !bank.refundsComplete || !bank.refunds || bank.reconciledAdjustmentRef !== (lines.credit?.ref.id ?? null))
    return pending;
  const refs = [bank.ref,...bank.refunds.map(row=>row.ref)];
  if (!distinct(refs)) return pending;
  let refunded = 0n;
  for (const entry of bank.refunds) {
    const value = cents(entry.minor);
    if (value === null || value < 0n) return pending;
    refunded += value;
  }
  if (refunded > gross) return pending;
  const observed = {...pending,net:usd(gross-refunded),refunded:usd(refunded)};
  const applied = bank.appliedMinor === null ? null : cents(bank.appliedMinor);
  // A genuine deposit can be unapplied or belong to another invoice. Keep
  // the bank observation and independently cap application by the open item.
  const balance = lines.posting && BigInt(lines.posting.amount.minor) + BigInt(lines.credit?.amount.minor ?? "0");
  if (balance === undefined || !bank.applicationRef || applied === null || applied < 0n ||
      applied > gross-refunded || applied > balance ||
      !distinct([...refs,bank.applicationRef,...lines.journal.map(row=>row.ref.id),
        ...(data.service ? [data.service.activationRef,data.service.acceptanceRef,data.service.controllerRef] : [])])) return observed;
  const appliedCut = {...observed,applied:usd(applied)};
  const basis = data?.cashBasis;
  if (!basis?.complete || !basis.costs.length) return appliedCut;
  const costs = [...basis.costs,basis.paidTax,basis.ordinaryApplication];
  if (!distinct([...refs,bank.applicationRef,...costs.map(row=>row.ref),
      ...(data.comparison ? [data.comparison.ordinaryRef,...data.comparison.expenses.map(row=>row.ref)] : []),
      ...(data.service ? [data.service.activationRef,data.service.acceptanceRef,data.service.controllerRef] : []),
      ...lines.journal.map(row=>row.ref.id)])) return appliedCut;
  let change = applied;
  for (const row of costs) {
    const amount = cents(row.minor);
    if (amount === null || amount < 0n) return appliedCut;
    change -= amount;
  }
  const item = (row:{ref:string;minor:string}) => ({ref:row.ref,amount:usd(BigInt(row.minor))});
  return {...appliedCut,change:usd(change),bridge:{
    receiptRef:bank.ref,applicationRef:bank.applicationRef,refunds:bank.refunds.map(item),
    costs:basis.costs.map(item),paidTax:item(basis.paidTax),ordinaryApplication:item(basis.ordinaryApplication),
  }};
}

type Origin = NonNullable<Awaited<ReturnType<typeof locate>>>;

function operatingScope(ctx: PeMutationContext, workId: string, origin: Origin, registered: StoredEconomicRecord,
    m: FieldTestMandate): FinanceOperatingScope {
  return { tenantId:ctx.auth.tenantId, principalId:economicActor(ctx), workId, inputId:origin.input,
    entityId:m.reportingEntityId, policy:m.accountingBasis, from:m.periodStartAt, untilExclusive:m.periodEndAt,
    revision:origin.revision, mandateId:origin.subject, rightsRef:String(registered.event.rightsRef),
    purpose:'mandate-finance', currency:'USD', scale:2 };
}

function currentCut(data: FinanceOperatingCut, scope: FinanceOperatingScope, records: StoredEconomicRecord[]) {
  return economicHash(data.scope) === economicHash(scope) && /^[a-f0-9]{64}$/.test(data.cutDigest) &&
    Date.parse(data.knowledgeAt) <= Date.now() && Date.parse(data.expiresAt) > Date.now() &&
    records.every(r => r.payload.entryKind !== 'ACCOUNTING_LINE' || Date.parse(r.knowledgeAt) <= Date.parse(data.knowledgeAt));
}

function matchesResponse(hold: Origin['hold'], id: string | undefined, data: FinanceOperatingCut | null) {
  return !!(hold?.response && hold.successor === id && data?.comparison && data.service &&
    hold.comparison === economicHash({assessmentId:id, challengeKey:hold.key,
      comparison:data.comparison,service:data.service}));
}

/** The original assessment stays withdrawn. A new reconciliation and a W2
 * signature bind only the reviewed comparison. Re-read it for native field
 * and learning callers even when no HTTP projection has been requested. */
export async function isWorkAssessmentCurrent(ctx: PeMutationContext, registered: StoredEconomicRecord,
    records: StoredEconomicRecord[], fieldCut: string, inputId: string) {
  const tenant = ctx.auth.tenantId, owner = economicActor(ctx);
  const m = parseFieldTestMandate(registered.payload.mandate);
  // Native supplier pilots have their own protected work binding.
  if (!m.priceLeakagePilot || m.priceLeakagePilot.eligibleLines.some(l => l.supplierCredit)) return true;
  if (!z.uuid().safeParse(inputId).success) return true;
  const workId = await withTenantTransaction(tenant,{userId:owner,readOnly:true},async (_,c) =>
    (await c.query('SELECT work_id FROM finnor_os.work_inputs WHERE tenant_id=$1 AND id=$2',[tenant,inputId])).rows[0]?.work_id);
  if (!workId) return true; // A standalone field experiment may use its own episode id.
  const current = () => withTenantTransaction(tenant, {userId:owner,readOnly:true,isolation:'repeatable read'},
    (_,c) => locate(c,tenant,owner,workId));
  const origin = await current();
  if (!origin || origin.duplicate || !origin.reviewers_active || origin.subject !== registered.ref.id ||
      origin.business !== owner || ctx.auth.role !== 'owner' || owner !== ctx.auth.userId ||
      economicHash(records.filter(r => r.estimandId === origin.subject).map(r => r.ref.id)) !== economicHash(origin.members))
    return false;
  const objection = origin.hold;
  if (!objection) return true;
  const assessment = records.find(r => r.ref.id === objection.successor);
  if (!objection.response || !assessment || assessment.ref.id !== origin.latest ||
      assessment.payload.historyKnowledgeAt !== fieldCut) return false;
  const scope = operatingScope(ctx,workId,origin,registered,m);
  const signal = AbortSignal.timeout(20000);
  const data = await readFinanceOperatingCut(ctx,scope,signal);
  return !!data && currentCut(data,scope,records) && matchesResponse(objection,assessment.ref.id,data) &&
    !!model(m,data,journalAt(m,records),owner).change && (await current())?.revision === origin.revision &&
    !signal.aborted && Date.parse(data.expiresAt) > Date.now();
}

/** One read for the Work route and future parent verifier, with no caller-
 * supplied financial context. A reported S7 line is not proof of earning. */
export async function readMandateFinance(ctx: PeMutationContext, workId: string, signal: AbortSignal):
    Promise<FinanceProjectionV1 | null> {
  const principalId = economicActor(ctx), tenantId = ctx.auth.tenantId;
  signal.throwIfAborted();
  if (!z.uuid().safeParse(workId).success) return null;
  await assertCurrentOwner(ctx);
  const current = () => withTenantTransaction(tenantId, {userId:principalId,readOnly:true,isolation:'repeatable read'},
    (_,c) => locate(c,tenantId,principalId,workId));
  const origin = await current();
  if (!origin) return null;
  const history = await listStoredEconomicHistory(ctx,origin.subject);
  const registered = history.records.find(r => r.ref.id === origin.subject);
  const members = history.records.filter(r => r.estimandId === origin.subject);
  if (!history.complete || !registered || registered.payload.mode !== 'PROSPECTIVE' ||
      registered.kind !== 'PREREGISTRATION' || !registered.event.rightsRef ||
      economicHash(members.map(r => r.ref.id)) !== economicHash(origin.members) ||
      members.some(r => r.event.rightsRef !== registered.event.rightsRef)) return null;
  const m = parseFieldTestMandate(registered.payload.mandate);
  if (registered.event.rightsRef !== origin.rights || !m.priceLeakagePilot || m.episodeId !== origin.input || m.reportingEntityId !== origin.entity ||
      origin.business !== principalId || !distinct([principalId,origin.reviewer,origin.finance]) ||
      m.independentFinanceReviewerRef.owner !== 'FINANCIAL_SOURCE' ||
      m.independentCausalReviewerRef.owner !== 'INDEPENDENT_VALUER' ||
      m.priceLeakagePilot.ledgerDestinationRef.owner !== 'FINANCIAL_SOURCE' || m.currency !== 'USD' || m.correctionOf ||
      Date.parse(m.registeredAt) > Date.parse(registered.knowledgeAt) ||
      Date.parse(registered.knowledgeAt) >= Date.parse(m.periodStartAt) ||
      m.priceLeakagePilot.eligibleLines.some(l => l.supplierCredit)) return null;
  const trials = members.filter(r => r.kind === 'BENCHMARK_REGISTRATION');
  if (trials.length > 1) return null;
  const trial = trials[0];
  const assessments = members.filter(r => r.kind === 'ASSESSMENT');
  const assessment = assessments.at(-1);
  const native = assessment?.payload.reconciliation as FieldTestReconciliationResult | undefined;
  if (assessment && (!native || economicHash(native.mandateRef) !== economicHash(registered.ref) ||
      native.reportingEntityId !== m.reportingEntityId || native.currency !== m.currency ||
      Date.parse(native.asOf) > Date.now())) return null;
  const scope = operatingScope(ctx,workId,origin,registered,m);
  signal.throwIfAborted();
  const data = await readFinanceOperatingCut(ctx,scope,signal);
  if (data && !currentCut(data,scope,members)) return null;
  const plan = trial && programmePlan.parse(trial.payload.plan);
  const programme = trial && await readFieldProgramme(ctx,{registrationId:trial.ref.id,
    assessmentId:assessment?.ref.id,...(data?.programmeSources ? {sources:data.programmeSources} : {})});
  const value = assessment && await readEnterpriseFieldTestValue(ctx,assessment.ref.id);
  const lines = journalAt(m,members);
  if (origin.duplicate) lines.valid = false;
  const { earned, change, bridge } = model(m,data,lines,principalId);
  const bank = cashAt(data,lines);
  const target = exactUsdMinor(m.targetAdditionalNetProfit);
  if (!bank || target === null) return null;

  signal.throwIfAborted();
  if (data && economicHash(await readFinanceOperatingCut(ctx,scope,signal)) !== economicHash(data)) return null;
  await assertCurrentOwner(ctx);
  const objection = origin.hold;
  const reviewed = !!change && matchesResponse(objection,assessment?.ref.id,data);
  const hold = reviewed ? null : objection;
  const notice = members.filter(r => ['COST','CORRECTION','INVALIDATION','VALUATION'].includes(r.kind)).at(-1);
  const stale = value?.status === 'RECONCILIATION_REQUIRED' || (native && !native.fieldAttributionLedger.claimCurrent);
  const reason = hold ? (hold.basis === 'SERVICE_ACCEPTANCE' ? 'SERVICE_ACCEPTANCE_CHALLENGED' :
      hold.basis === 'COST_COVERAGE' ? 'COST_COVERAGE_CHALLENGED' : 'FINANCE_COMPARISON_CHALLENGED') :
    !origin.reviewers_active ? 'ASSESSOR_UNAVAILABLE' :
    notice ? 'S7_'+notice.kind+'_REQUIRES_REVIEW' :
    stale ? 'S7_ASSESSMENT_OR_HISTORY_NEEDS_RECONCILIATION' : !lines.valid ? 'JOURNAL_RECONCILIATION_REQUIRED' :
    data && lines.posting && !change ? 'SERVICE_COMPARISON_OR_COST_COVERAGE_MISSING' : null;
  const predecessor = assessment?.ref.id ?? lines.credit?.ref.id ?? lines.posting?.ref.id ?? origin.subject;
  const supersession = reason ? { key: economicHash([origin.subject,predecessor,hold?.key ?? notice?.ref.id ??
    data?.cutDigest ?? origin.revision,reason]), predecessor, reason } : reviewed && objection?.response ?
    {key:objection.response,predecessor:objection.key,reason:'INDEPENDENT_COMPARISON_REVIEWED'} :
    lines.credit && lines.posting ?
    { key: lines.credit.ref.id, predecessor: lines.posting.ref.id, reason: 'ORIGINAL_PERIOD_ADJUSTMENT' } : null;
  const measured = programme?.fieldMeasurement;
  const lower = measured && !reason && data && native && native.fieldGate.independentFieldEvidenceEstablished &&
    native.fieldAttributionLedger.causalIdentification === 'DESIGN_BASED_CONDITIONAL' &&
    native.fieldAttributionLedger.completeCosts && !native.fieldAttributionLedger.overlappingExposureUnitIds.length &&
    native.priceLeakage?.completeEligibleCohort && measured.assessmentRef.id === assessment?.ref.id &&
    Date.parse(native.asOf) === Date.parse(m.periodEndAt) && native.programmeOpportunityLedger.elapsedMonths === 12
    ? cents(measured.attributableProfitLowerMinor) : null;
  const reasons = new Set([...(native?.fieldGate.blockingReasons ?? []),...(native?.priceLeakage?.reasons ?? []),
    ...(native?.reasons ?? []), ...(value?.gapReasons ?? []), ...(programme?.reasons ?? [])]);
  if (reason) reasons.add(reason);
  if (!data) reasons.add('OPERATING_CUT_UNAVAILABLE');
  if (data && !earned) reasons.add('EARNED_SERVICE_NOT_ESTABLISHED');
  if (earned && !change) {
    const basis = data?.comparison;
    if (!basis?.controlComplete) reasons.add('ORDINARY_CONTROL_INCOMPLETE');
    if (!basis?.costsComplete || !basis.expenses.length) reasons.add('INCREMENTAL_COSTS_INCOMPLETE');
    if (!basis?.exclusiveUnit) reasons.add('OVERLAPPING_OR_UNRESOLVED_ECONOMIC_ORIGIN');
    if (basis && economicHash([...basis.roster].sort()) !==
        economicHash(m.priceLeakagePilot.eligibleLines.map(line=>line.invoiceLineId).sort()))
      reasons.add('ELIGIBLE_POPULATION_MISMATCH');
  }
  if (change && !bridge?.illustrativeAfterTax) reasons.add('PRETAX_MODEL_CANNOT_MEASURE_NET_TARGET');
  if (lines.credit && !bank.net) reasons.add('NET_SETTLEMENT_REQUIRES_FRESH_EVIDENCE');
  if (lower === null) reasons.add('INDEPENDENT_CAUSAL_ESTIMATE_UNAVAILABLE');
  if (!reason && bridge?.alternative?.omittedUnits) reasons.add('ALTERNATIVE_EXCLUDES_REGISTERED_UNITS');
  if (!programme) reasons.add('FIELD_PROGRAMME_NOT_REGISTERED');
  reasons.add('INCREMENTAL_CASH_AND_DISTRIBUTION_NOT_ESTABLISHED');
  if (lower === null) reasons.add('INDEPENDENT_PROFIT_AND_CASH_NOT_ESTABLISHED');
  const expires = Math.min(Date.parse(history.knowledgeAt) + 20_000,
    data ? Date.parse(data.expiresAt) : Infinity, ctx.auth.deliverySession ? Date.parse(ctx.auth.deliverySession.expiresAt) : Infinity);
  if ((await current())?.revision !== origin.revision || !(expires > Date.now())) return null;
  signal.throwIfAborted();
  return {
    schema: 'finnor.finance-projection.v1', revision: economicHash([origin.revision,data]),
    phase: reason ? 'held' : change ? 'monitoring' : 'awaiting_basis',
    currentChild: {workId,inputId:origin.input,entityId:m.reportingEntityId},
    basis: {policy:m.accountingBasis,from:m.periodStartAt,untilExclusive:m.periodEndAt,tailEndExclusive:plan?.tailEndExclusiveAt ?? null},
    knowledgeAt:history.knowledgeAt, expiresAt:new Date(expires).toISOString(), mandateRef:registered.ref,
    assessmentRef:assessment?.ref ?? null, programmeRef:trial?.ref ?? null, gate:programme?.status === 'PASSED_SINGLE_PERIMETER_SCREEN' && !reason ? programme.status : 'OPEN',
    evidenceClass:native?.evidenceClass ?? null, funding:'REQUIRES_FRESH_OWNER_READ',
    journalQualification:'REPORTED_ONLY', operatingDigest:data?.cutDigest ?? null,
    journal:lines.journal, earnedService:origin.reviewers_active && !notice && !stale &&
      hold?.basis !== 'SERVICE_ACCEPTANCE' ? earned : null,
    grossReceipt:bank.gross,netCash:bank.net,appliedCash:bank.applied,refundTotal:bank.refunded,
    cashBridge:reason || !change ? null : bank.bridge,
    modeledCashChange:reason || !change ? null : bank.change, modeledChange:reason ? null : change, modeledBasis:'SERVICE_PRETAX',
    bridge:reason ? null : bridge ?? null,
    objective:{kind:'ADDITIONAL_NET_PROFIT',target:usd(target),horizonMonths:12,
      illustrativeGap:!reason && bridge?.illustrativeAfterTax ? usd(target - BigInt(bridge.illustrativeAfterTax.minor)) : null,
      qualifiedGap:lower === null ? null : usd(target - lower)},
    dispute:objection ? {key:objection.key,lineId:objection.line,basis:objection.basis,reason:objection.reason,
      requestedEvidence:objection.desired,at:objection.at,priorAssessmentId:objection.prior,
      responseKey:objection.response,status:reviewed && !reason ? 'REVIEWED':'HELD'} : null,
    attribution:{status:lower === null ? 'UNIDENTIFIED':'INDEPENDENT_FIELD_LOWER_BOUND',
      lower:lower === null ? null : usd(lower),upper:null,nativeLevel:native?.fieldAttributionLedger.causalIdentification ?? null},
    independentlyVerifiedProfit:null, additionalNet:null, incrementalCash:null, ownerDistribution:null,
    comparison:reason ? 'WITHDRAWN' : change ? 'MODELED' : 'UNVERIFIED', supersession, reasons:[...reasons],
    nextStep:reason ? 'REVIEW_NOTICE' : change ? 'INDEPENDENT_ASSESSMENT' : 'VERIFY_SOURCES',
    learningEligibility:reason ? 'WITHDRAWN' : 'UNVERIFIED',
    trainingAuthorityGranted:false, executionAuthorityGranted:false, releaseAuthorityGranted:false,
  };
}

/** A Work version cannot see a concurrent W2 return or S7 append. Recheck
 * both with the active owner in a single database snapshot at delivery. */
export async function isFinanceCurrent(ctx: PeMutationContext, projection: FinanceProjectionV1, signal: AbortSignal) {
  signal.throwIfAborted();
  const actor = economicActor(ctx), tenant = ctx.auth.tenantId;
  if (actor !== ctx.auth.userId || ctx.auth.role !== 'owner') return false;
  const {workId,inputId,entityId} = projection.currentChild;
  const current = () => withTenantTransaction(tenant,{userId:actor,readOnly:true,isolation:'repeatable read'},
    (_,c) => locate(c,tenant,actor,workId));
  const row = await current();
  if (!row || row.subject !== projection.mandateRef.id || row.entity !== entityId || row.input !== inputId) return false;
  let data: FinanceOperatingCut | null = null;
  if (projection.operatingDigest) {
    const {policy,from,untilExclusive} = projection.basis;
    data = await readFinanceOperatingCut(ctx,{tenantId:tenant,principalId:actor,workId,inputId,entityId,
      policy,from,untilExclusive,revision:row.revision,mandateId:row.subject,rightsRef:row.rights,
      purpose:'mandate-finance',currency:'USD',scale:2},signal);
    if (!data || data.cutDigest !== projection.operatingDigest || (await current())?.revision !== row.revision) return false;
  }
  signal.throwIfAborted();
  return economicHash([row.revision,data]) === projection.revision && Date.parse(projection.expiresAt) > Date.now();
}
