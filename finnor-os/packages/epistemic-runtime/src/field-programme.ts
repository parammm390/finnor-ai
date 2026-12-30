/** Single-reporting-perimeter, USD Stage 4 screen. No mutation, pricing,
 * assignment or accounting authority. Quantities ending in Minor are cents;
 * there are deliberately no floats, annualisation or forecast-to-cash paths. */
import { z } from 'zod';
import { economicsProtocol, economicsSources } from './realized-economics';
import { economicHash, EconomicContractError } from './economic-attribution';
import type { EconomicRef, EconomicInterval } from '../../shared-types/src/economic-attribution';
import type { FieldTestMandate } from '../../shared-types/src/field-test-attribution';
import { fieldCloseSources, fieldCosts, fieldEnrollment, fieldSourceRef, validFieldEnrollment,
  fieldId as text, fieldMoney as nonnegative, fieldDigest as sha, fieldInstant as instant } from './field-programme-evidence';

const signed = z.string().regex(/^(?:0|-?[1-9]\d{0,25})$/);
export const sourceRef = fieldSourceRef;
const day = 86400000;
const midnight = (s: string) => Number.isFinite(Date.parse(s)) && Date.parse(s) % day === 0;
export const fail = (code: string): never => { throw new EconomicContractError(code); };
export const programmeRoles = ['BUSINESS_OWNER','FINANCIAL_SOURCE','INDEPENDENT_VALUER','TREASURY_SOURCE'] as const;
export type ProgrammeRole = typeof programmeRoles[number];
export const programmeEndorsements = z.object({
  BUSINESS_OWNER: sourceRef, FINANCIAL_SOURCE: sourceRef, INDEPENDENT_VALUER: sourceRef, TREASURY_SOURCE: sourceRef,
}).strict();
export const programmeSources = z.object({
  bank: sourceRef, finance: sourceRef, comparison: sourceRef.optional(), field: fieldCloseSources.optional(),
  economics: economicsSources.optional(), cashBaseline: sourceRef.optional(), cashAttribution: sourceRef.optional(),
}).strict().refine(v => Boolean(v.cashBaseline) === Boolean(v.cashAttribution), {
  message: 'Provide both the control cash record and the independent assessment, or neither.',
});
export const headroomModel = z.object({
  schema:z.literal('finnor.field-headroom-upper.v1'),completeEligibleUniverseDigest:sha,
  // Consumption is a certified minimum; value is a post-ownership, net-of-
  // recognized-costs upper bound. Omitting a real shared constraint loosens
  // the bound, omitting an eligible opportunity invalidates it.
  ownershipAndFeasibleSetDigest:sha,priceDenominator:nonnegative.refine(s=>BigInt(s)>0n),
  resources:z.array(z.object({id:text,capacity:nonnegative,dualPriceNumerator:nonnegative}).strict()).min(1).max(128),
  opportunities:z.array(z.object({id:text,maxEligibleUnits:nonnegative,netProfitUpperPerUnitMinor:signed,
    minimumUse:z.array(z.object({resourceId:text,amount:nonnegative}).strict()).max(128)}).strict()).min(1).max(2048),
}).strict();
export type HeadroomModel=z.infer<typeof headroomModel>;
/** Weak LP duality. For nonnegative resource prices y, add each finite
 * opportunity cap times its remaining positive reduced profit. This bounds
 * every integer or fractional feasible allocation without trusting a solver.
 * Floor is conservative for an integral-cent monetary objective. */
export function economicHeadroom(h:HeadroomModel) {
  const q=BigInt(h.priceDenominator),resources=new Map(h.resources.map(r=>[r.id,r]));
  if(q<=0n||resources.size!==h.resources.length||new Set(h.opportunities.map(o=>o.id)).size!==h.opportunities.length)
    fail('HEADROOM_RESOURCE_OR_OPPORTUNITY_INVALID');
  let dual=0n,uncoupled=0n;
  for(const r of h.resources)dual+=BigInt(r.capacity)*BigInt(r.dualPriceNumerator);
  for(const o of h.opportunities) {
    if(new Set(o.minimumUse.map(a=>a.resourceId)).size!==o.minimumUse.length)fail('HEADROOM_RESOURCE_USAGE_DUPLICATED');
    const upper=BigInt(o.netProfitUpperPerUnitMinor),limit=BigInt(o.maxEligibleUnits);
    let residual=q*upper;
    for(const a of o.minimumUse){
      const r=resources.get(a.resourceId);if(!r)fail('HEADROOM_UNDECLARED_RESOURCE');
      residual-=BigInt(a.amount)*BigInt(r!.dualPriceNumerator);
    }
    if(residual>0n)dual+=limit*residual;
    if(upper>0n)uncoupled+=limit*upper;
  }
  const tight=dual/q<uncoupled?dual/q:uncoupled;
  return {upperMinor:tight.toString(),uncoupledUpperMinor:uncoupled.toString(),
    opportunityCount:h.opportunities.length,resourceCount:h.resources.length,
    qualification:'CONDITIONAL_UPPER_BOUND_ONLY_NOT_A_FEASIBLE_PORTFOLIO_OR_REALIZED_MONEY' as const};
}
// One immutable Treasury account cut, one earmark. Splits need a fresh
// owner cut reflecting the previous hold. A liquidity forecast is not a cut.
const programmeFunding = z.object({
  treasuryApprovalRef: sourceRef, reservationRef: sourceRef, fundedExposureMinor: nonnegative,
  validFromAt: instant, validUntilAt: instant,
  source: z.object({
    accountId: text, revision: text, asOf: instant, unrestrictedMinor: nonnegative,
    heldMinor: nonnegative, dueNowMinor: nonnegative,
  }).strict(),
}).strict();
export function treasuryEarmarkKey(entity: string, account: string, revision: string) {
  return 'treasury-earmark:' + economicHash([entity, account, revision]);
}
export const programmePlan = z.object({
  schema: z.literal('finnor.field-programme-protocol.v1'),
  siteId: text, currency: z.literal('USD'), ownerWaterfallDigest: sha, matchedEnvelopeDigest: sha,
  // Digests freeze the accounting/first-year basis and the preregistered
  // assignment, pairing, clustering, uncertainty and exclusion rules.
  accountingPolicyDigest: sha, inferencePolicyDigest: sha, permissionAndRiskScopeDigest: sha,
  study:economicsProtocol.optional(), funding:programmeFunding.optional(), headroom:headroomModel.optional(), field:fieldEnrollment.optional(), tailEndExclusiveAt: instant,
  liquidityFloorMinor: nonnegative, peakFundedLimitMinor: nonnegative, grossDeploymentLimitMinor: nonnegative,
  stressLossLimitMinor: nonnegative, outstandingLimitMinor: nonnegative,
  challengers: z.array(z.object({ id:text, role:z.enum(['EQUIPPED_INCUMBENT','FULL_STACK_CHALLENGER']),
    stackAndTermsDigest:sha }).strict()).min(1).max(32),
}).strict();
export type ProgrammePlan = z.infer<typeof programmePlan>;
export function validProgramme(m: FieldTestMandate, p: ProgrammePlan) {
  const start = new Date(m.periodStartAt), end = new Date(m.periodEndAt), plusYear = new Date(start);
  plusYear.setUTCFullYear(plusYear.getUTCFullYear()+1);
  const pilots = m.priceLeakagePilot;
  if(p.headroom) economicHeadroom(p.headroom);
  if (p.funding) {
    const { source, treasuryApprovalRef, reservationRef, validFromAt, validUntilAt, fundedExposureMinor } = p.funding;
    if (!p.field || treasuryApprovalRef.owner !== 'TREASURY_SOURCE' || reservationRef.owner !== 'TREASURY_SOURCE' ||
        treasuryApprovalRef.id === reservationRef.id ||
        reservationRef.id !== treasuryEarmarkKey(m.reportingEntityId, source.accountId, source.revision) ||
        BigInt(fundedExposureMinor) === 0n || BigInt(fundedExposureMinor) < BigInt(p.peakFundedLimitMinor) ||
        BigInt(source.unrestrictedMinor) - BigInt(source.heldMinor) - BigInt(source.dueNowMinor) -
          BigInt(p.liquidityFloorMinor) < BigInt(fundedExposureMinor) ||
        Date.parse(source.asOf) < Date.parse(m.registeredAt) || Date.parse(source.asOf) > Date.parse(validFromAt) ||
        Date.parse(validFromAt) > start.getTime() || Date.parse(validUntilAt) < Date.parse(p.tailEndExclusiveAt)) {
      fail('FIELD_PROGRAMME_TREASURY_FUNDING_SCOPE_INVALID');
    }
  }
  if (p.field && (!p.headroom || !validFieldEnrollment(m, p.field,
    new Set(p.headroom.resources.map(resource => resource.id)),
    new Set(p.headroom.opportunities.map(opportunity => opportunity.id))) ||
    !p.challengers.some(row => row.role === 'EQUIPPED_INCUMBENT' && row.id === p.field!.incumbent.challengerId &&
      row.stackAndTermsDigest === p.field!.incumbent.stackAndTermsDigest))) {
    fail('FIELD_PROGRAMME_ELIGIBLE_WORK_AND_FUNDS_REQUIRED');
  }
  if (!pilots || m.currency !== 'USD' || !midnight(m.periodStartAt) || !midnight(m.periodEndAt) ||
      plusYear.getTime() !== end.getTime() || !midnight(p.tailEndExclusiveAt) ||
      Date.parse(p.tailEndExclusiveAt) < end.getTime() + pilots.reversalWindowDays * day ||
      Date.parse(p.tailEndExclusiveAt) > end.getTime()+366*day ||
      m.counterfactualMethod !== 'DESIGN_BASED_CLUSTER_CONTROL' ||
      !p.challengers.some(c => c.role === 'EQUIPPED_INCUMBENT') ||
      new Set(p.challengers.map(c=>c.id)).size !== p.challengers.length ||
      new Set(p.challengers.map(c=>c.stackAndTermsDigest)).size !== p.challengers.length) fail('FIELD_PROGRAMME_PROTOCOL_INVALID');
}
export const programmeIntent = (tenantId:string, mandateRef:EconomicRef, plan:ProgrammePlan) =>
  ({schema:'finnor.field-programme-endorsement.v1', tenantId, mandateRef, plan});
/** Treasury attests existing approval and earmark in two immutable originals.
 * The approval has no reservation reference in its preimage. The earmark binds
 * the exact approval and assigns its funded exposure to this S7 mandate. */
export function programmeFundingClaims(tenantId: string, m: FieldTestMandate, mandateRef: EconomicRef, p: ProgrammePlan) {
  const funding = p.funding;
  if (!funding || !p.field || !m.priceLeakagePilot) return fail('FIELD_PROGRAMME_TREASURY_FUNDING_REQUIRED');
  const basis = {
    tenantId, siteId: p.siteId, entityId: m.reportingEntityId, reportingEntityRef: m.reportingEntityRef,
    fundedAccountsDigest: p.field.fundedAccountsDigest, source: funding.source,
    permissionAndRiskScopeDigest: p.permissionAndRiskScopeDigest,
    currency: m.currency, eligiblePopulationRef: m.eligiblePopulationRef, rightsGrantRef: m.rightsGrantRef,
    cohortDigest: economicHash(m.priceLeakagePilot.eligibleLines), periodStartAt: m.periodStartAt,
    periodEndAt: m.periodEndAt, tailEndExclusiveAt: p.tailEndExclusiveAt,
    validFromAt: funding.validFromAt, validUntilAt: funding.validUntilAt,
  };
  return {
    approval: { schema: 'finnor.field-programme-treasury-approval.v1', ...basis,
      liquidityFloorMinor: p.liquidityFloorMinor, peakFundedLimitMinor: p.peakFundedLimitMinor,
      grossDeploymentLimitMinor: p.grossDeploymentLimitMinor, stressLossLimitMinor: p.stressLossLimitMinor,
      outstandingLimitMinor: p.outstandingLimitMinor },
    reservation: { schema: 'finnor.field-programme-treasury-reservation.v1', ...basis, mandateRef,
      treasuryApprovalRef: funding.treasuryApprovalRef, fundedExposureMinor: funding.fundedExposureMinor, status: 'RESERVED' },
  };
}
export const controlTraceKey=(registrationRef:EconomicRef,assessmentRef:EconomicRef,id:string)=>'field-control:'+economicHash([registrationRef,assessmentRef,id]);
export const closeKey = (registrationRef:EconomicRef, assessmentRef:EconomicRef, source:'bank'|'finance'|'cashBaseline'|'cashAttribution'|'comparison') =>
  'field-programme:'+source+':'+economicHash([registrationRef,assessmentRef]);
function usdMinorParts(dollars: string) {
  if (typeof dollars !== 'string' || dollars.length > 36) return null;
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(dollars);
  if (!m) return null;
  const sign = m[1] === '-' ? -1n : 1n;
  const fraction = (m[3] ?? '').padEnd(2, '0');
  // A common exact scale lets us reject reversed bounds before rounding,
  // even if both endpoints fall within the same cent.
  return { scaled: sign * BigInt(m[2]! + fraction.padEnd(36, '0')),
    cents: sign * (BigInt(m[2]!) * 100n + BigInt(fraction.slice(0, 2))),
    subcent: /[1-9]/.test(fraction.slice(2)) };
}
export function exactUsdMinor(dollars: string): bigint | null {
  const value = usdMinorParts(dollars);
  return value && !value.subcent ? value.cents : null;
}
export function conservativeUsdMinorBounds(dollars: EconomicInterval) {
  const lower = usdMinorParts(dollars.lower), upper = usdMinorParts(dollars.upper);
  if (!lower || !upper || lower.scaled > upper.scaled) return null;
  return {
    lower: lower.cents - (lower.scaled < 0n && lower.subcent ? 1n : 0n),
    upper: upper.cents + (upper.scaled > 0n && upper.subcent ? 1n : 0n),
  };
}
// Explicit plan components. Neither open pipeline nor a booked invoice is
// a forecast, an independent lower bound, or incremental cash.
export const netProfitPlan = z.object({
  schema:z.literal('finnor.net-profit-plan.v1'), closeDigest:sha, asOf:instant,
  estimatedToDateMinor:signed, remainingMinor:signed, afterCostsTaxAndOverlap:z.literal(true),
}).strict();
export function ownerProgress(target:bigint, plan:z.infer<typeof netProfitPlan>|null,
    lower:bigint|null, incrementalCash:bigint|null, confirmedRevenue:bigint|null) {
  const gap=(amount:bigint|null)=>amount===null ? null : String(target>amount ? target-amount : 0n);
  const total=plan ? BigInt(plan.estimatedToDateMinor)+BigInt(plan.remainingMinor) : null;
  const floor=confirmedRevenue!==null && confirmedRevenue>0n ? (confirmedRevenue+9n)/10n : null;
  return {
    currency:'USD', scale:2, targetMinor:String(target),
    estimatedToDateMinor:plan?.estimatedToDateMinor??null, remainingPlanMinor:plan?.remainingMinor??null,
    forecastMinor:total?.toString()??null, forecastGapMinor:gap(total),
    independentlySupportedLowerMinor:lower?.toString()??null, evidenceGapMinor:gap(lower),
    incrementalCashMinor:incrementalCash?.toString()??null, tenPercentRequiredMinor:floor?.toString()??null,
    tenPercentSupported:floor===null || lower===null ? null : lower>=floor,
    forecastCreditGranted:false, executionAuthorityGranted:false,
  };
}

const bounds = z.object({lowerMinor:signed,upperMinor:signed}).strict().refine(x=>BigInt(x.lowerMinor)<=BigInt(x.upperMinor));
const binding = {registrationRef:sourceRef, assessmentRef:sourceRef, matchedEnvelopeDigest:sha, from:instant, untilExclusive:instant};
const amounts = {unrestrictedMinor: signed, restrictedMinor: nonnegative};
const moneyEvent = z.enum(['OPERATING','INVESTING','DEBT_PRINCIPAL','EQUITY_PRINCIPAL','RESTRICT','RELEASE','RISK_ONLY','DAILY_CLOSE']);
export const bankClose = z.object({schema:z.literal('finnor.field-programme-bank-close.v1'),...binding,
  entityId:text, currency:z.literal('USD'), opening:z.object(amounts).strict(),
  checkpoints:z.array(z.object({eventId:text,at:instant,...amounts,
    movement:z.object({ bankEntryId:text.nullable(), kind:moneyEvent, actualMinor:signed }).strict().optional(),
  }).strict()).min(1).max(8192),
  // Includes intraday movements as well as closing balances; the independent
  // source attests ALL local material events, not just a contestant's sample.
  fullPopulationDigest:sha, fundedAccountsDigest:sha.optional(), allMaterialEventsAndDailyCloses:z.literal(true),
}).strict();
const risk = {fundedMinor: nonnegative, stressedLossMinor:nonnegative, outstandingMinor:nonnegative};
export const financeClose = z.object({schema:z.literal('finnor.field-programme-finance-close.v1'),...binding,
  entityId:text,currency:z.literal('USD'),bankRef:sourceRef,fullPopulationDigest:sha,
  opening:z.object({...amounts,...risk}).strict(),
  events:z.array(z.object({id:text,at:instant,kind:moneyEvent,amountMinor:signed,withoutPolicyNetMinor:signed,
    capitalDeployedMinor:nonnegative,...risk}).strict()).min(1).max(8192),
  // NOT FINNOR-computed evidence of causal attribution; protected finance
  // explicitly accepts the exact S7 assessment, including paid/unpaid costs.
  bookAndCashReconciled:z.literal(true), costsLossesTaxAndReversalsClosed:z.literal(true),
  noOtherClaimOnTheseUnits:z.literal(true), lossesAndNonadoptionIncluded:z.literal(true), fieldCosts:fieldCosts.optional(),
}).strict();
export const armTreasuryClose=z.object({
  schema:z.literal('finnor.matched-treasury-close.v1'),cutDigest:sha,ledgerDigest:sha,
  reservationRef:sourceRef,bankRef:sourceRef,coverageThroughTail:z.literal(true),
  V5:bankClose,NO_PRODUCT:bankClose,
}).strict();
export const cashBaselineClose = z.object({
  schema: z.literal('finnor.field-programme-cash-baseline.v1'), ...binding, entityId: text,
  currency: z.literal('USD'), eligiblePopulationRef: sourceRef, inferencePolicyDigest: sha,
  controlCashRecordsDigest: sha, completeMaterialCashCoverage: z.literal(true),
  events: z.array(z.object({eventId: text, at: instant, kind: z.enum(['OPERATING', 'INVESTING', 'DEBT_PRINCIPAL', 'EQUITY_PRINCIPAL']), amountMinor: signed}).strict()).max(8192),
}).strict();
export const comparisonClose = z.object({schema:z.literal('finnor.field-programme-comparison-close.v1'),...binding,
  financeRef:sourceRef,inferencePolicyDigest:sha,eligiblePopulationRef:sourceRef,
  independentlyAcceptedFullPopulation:z.literal(true),residualConfoundingUnresolved:z.literal(false),
  controls:z.array(z.object({id:text,stackAndTermsDigest:sha,matchedEnvelopeDigest:sha,
    realizedNetProfit:bounds, traceDigest:sha, traceRef:sourceRef, allCostsAndFailedCasesIncluded:z.literal(true)}).strict()).min(1).max(32),
}).strict();
export const controlTrace=z.object({schema:z.literal('finnor.field-programme-control-trace.v1'),...binding,
  id:text,stackAndTermsDigest:sha,eligiblePopulationRef:sourceRef,currency:z.literal('USD'),entityId:text,
  // Owned book totals per preregistered cluster/case, not cash movements or
  // projected opportunities. Shared operating costs have canonical identities.
  cases:z.array(z.object({interventionId:text,unitId:text,receiptDigest:sha,
    disposition:z.enum(['VERIFIED','REFUSED','FAILED','NONADOPTED','REVERSED','LATE']),
    realizedRecognizedNetBeforeSharedCostsMinor:signed,withoutInterventionNetMinor:signed}).strict()).min(1).max(4096),
  sharedCosts:z.array(z.object({canonicalId:text,costMinor:nonnegative}).strict()).max(4096),
}).strict();
export type ControlTrace=z.infer<typeof controlTrace>;
/** The operator signs its own terminal population, not a prediction that its
 * adjudicator can turn into an observation later. S6 supplies both signature
 * knowledge instants; the database supplies the named S7 assessment instant. */
export function controlTraceAtClosedCut(untilExclusive:string, assessmentAt:string, primaryAt:string, adjudicatedAt:string) {
  const end=Date.parse(untilExclusive), assessment=Date.parse(assessmentAt);
  const primary=Date.parse(primaryAt), adjudicated=Date.parse(adjudicatedAt);
  return [end,assessment,primary,adjudicated].every(Number.isFinite) &&
    primary>=Math.max(end,assessment) && primary<=adjudicated;
}
export function controlPoint(t:ControlTrace,enrolled:ReadonlyArray<{interventionId:string;invoiceLineId:string}>) {
  const expected=new Map(enrolled.map(v=>[v.interventionId,v.invoiceLineId])),seen=new Set<string>();
  if(enrolled.length!==t.cases.length||new Set(t.cases.map(c=>c.receiptDigest)).size!==t.cases.length||
      new Set([...t.sharedCosts.map(c=>c.canonicalId),...t.cases.map(c=>c.unitId)]).size!==t.sharedCosts.length+t.cases.length)return null;
  let total=0n;
  for(const row of t.cases) {
    if(seen.has(row.interventionId)||expected.get(row.interventionId)!==row.unitId)return null;
    seen.add(row.interventionId);
    const change=BigInt(row.realizedRecognizedNetBeforeSharedCostsMinor)-BigInt(row.withoutInterventionNetMinor);
    if(!['VERIFIED','LATE'].includes(row.disposition)&&change>0n)return null;
    total+=change;
  }
  return total-t.sharedCosts.reduce((a,c)=>a+BigInt(c.costMinor),0n);
}
export type BankClose = z.infer<typeof bankClose>;
export type FinanceClose = z.infer<typeof financeClose>;
export type CashBaselineClose = z.infer<typeof cashBaselineClose>;

/** The controller allocates the observed no-FINNOR cash to the trial's
 * canonical events. The independent control source supplies the same terms
 * on its own signed series, including an explicit zero where warranted. */
export function cashBaselineReconciles(finance: FinanceClose, baseline: CashBaselineClose) {
  const cashRows = finance.events.filter(event => event.kind === 'OPERATING' || event.kind === 'INVESTING' ||
    event.kind === 'DEBT_PRINCIPAL' || event.kind === 'EQUITY_PRINCIPAL');
  const sourceRows = new Map(baseline.events.map(event => [event.eventId, event]));
  return finance.entityId === baseline.entityId && finance.currency === baseline.currency &&
    finance.from === baseline.from && finance.untilExclusive === baseline.untilExclusive &&
    finance.matchedEnvelopeDigest === baseline.matchedEnvelopeDigest &&
    economicHash(finance.registrationRef) === economicHash(baseline.registrationRef) &&
    economicHash(finance.assessmentRef) === economicHash(baseline.assessmentRef) &&
    cashRows.length === baseline.events.length && sourceRows.size === baseline.events.length &&
    new Set(cashRows.map(event => event.id)).size === cashRows.length && cashRows.every(event => {
    const control = sourceRows.get(event.id);
    return control?.at === event.at && control.kind === event.kind && control.amountMinor === event.withoutPolicyNetMinor;
  });
}

export function cashAttributionClaim(baseline: CashBaselineClose, refs: {financeRef: EconomicRef; baselineRef: EconomicRef}) {
  return {
    schema: 'finnor.field-programme-cash-attribution.v1',
    registrationRef: baseline.registrationRef, assessmentRef: baseline.assessmentRef, entityId: baseline.entityId,
    currency: baseline.currency, from: baseline.from, untilExclusive: baseline.untilExclusive,
    eligiblePopulationRef: baseline.eligiblePopulationRef, inferencePolicyDigest: baseline.inferencePolicyDigest,
    matchedEnvelopeDigest: baseline.matchedEnvelopeDigest, ...refs, independentlyAcceptedFixedCounterfactual: true,
  };
}

export type ComparisonClose = z.infer<typeof comparisonClose>;

/** Material-event/daily bank bridge. Financing and transfers affect liquidity,
 * not eligible incremental realization. Costs including debt interest/fees
 * are operating cash; investing outlays are uses, not profit. */
export function evaluateCash(p: ProgrammePlan, finance:FinanceClose, bank:BankClose) {
  const reasons = new Set<string>(), bad = (v:string) => reasons.add(v);
  const start = Date.parse(finance.from), end = Date.parse(finance.untilExclusive);
  if (end <= start || end-start>(p.field ? 1098 : 732)*day || !midnight(finance.from) || !midnight(finance.untilExclusive) ||
      (p.field && (p.field.cashFrom !== finance.from || bank.fundedAccountsDigest !== p.field.fundedAccountsDigest)) ||
      bank.from!==finance.from || bank.untilExclusive!==finance.untilExclusive || bank.entityId!==finance.entityId ||
      bank.fullPopulationDigest!==finance.fullPopulationDigest || bank.checkpoints.length!==finance.events.length ||
      bank.opening.unrestrictedMinor!==finance.opening.unrestrictedMinor || bank.opening.restrictedMinor!==finance.opening.restrictedMinor)
    bad('CASH_SOURCE_CUT_MISMATCH');
  let free=BigInt(finance.opening.unrestrictedMinor), restricted=BigInt(finance.opening.restrictedMinor), incremental=0n;
  let gross=BigInt(p.field?.openingGrossDeployedMinor ?? '0');
  const dated = [];
  const floor=BigInt(p.liquidityFloorMinor);
  let firstBreach: string | null = free < floor ? finance.from : null;
  const negative = (value: bigint) => value < 0n ? value : 0n;
  let minimum=free, peak=0n, stress=0n, unresolved=0n;
  const maxima=(v:{fundedMinor:string;stressedLossMinor:string;outstandingMinor:string})=>{
    const max=(x:bigint,y:bigint)=>x>y?x:y;
    minimum=minimum<free?minimum:free; peak=max(peak,BigInt(v.fundedMinor)); stress=max(stress,BigInt(v.stressedLossMinor));
    unresolved=max(unresolved,BigInt(v.outstandingMinor)); if(restricted<0n)bad('CASH_RESTRICTED_BALANCE_NEGATIVE');
  };
  maxima(finance.opening);
  const ids=new Set<string>(), bankEntries=new Set<string>(); let previous=start, nextDailyClose=start+day-1;
  for(const [i,v] of finance.events.entries()) {
    const at=Date.parse(v.at), amount=BigInt(v.amountMinor), deployed=BigInt(v.capitalDeployedMinor), base=BigInt(v.withoutPolicyNetMinor);
    if(ids.has(v.id)||at<previous||at<start||at>=end||at>nextDailyClose) bad('CASH_EVENT_ORDER_OR_COVERAGE_INVALID');
    ids.add(v.id); previous=at;
    if(v.kind==='DAILY_CLOSE') {
      if(at!==nextDailyClose || amount!==0n || deployed!==0n || base!==0n) bad('CASH_DAILY_CLOSE_INVALID');
      nextDailyClose+=day;
    }
    if(v.kind==='RISK_ONLY'&&(amount!==0n||deployed!==0n||base!==0n))bad('CASH_RISK_EVENT_HAS_MOVEMENT');
    if((v.kind==='RESTRICT'&&amount>=0n)||(v.kind==='RELEASE'&&amount<=0n))bad('CASH_RESTRICTION_SIGN_INVALID');
    if(v.kind==='RESTRICT'||v.kind==='RELEASE')restricted-=amount;
    // Both arms must classify operating/investing cash explicitly. A
    // comparator-only cash flow has zero actual movement but is still tagged
    // OPERATING or INVESTING, never a risk measurement or a financing entry.
    const economic = v.kind==='OPERATING'||v.kind==='INVESTING';
    const principal = v.kind==='DEBT_PRINCIPAL'||v.kind==='EQUITY_PRINCIPAL';
    let delta = 0n;
    if(economic) delta = amount-base;
    else if(p.field && principal) {
      if(base>0n)bad('CASH_FINANCING_IS_NOT_A_COMPARATOR_OUTCOME');
      delta = negative(amount)-negative(base);
    } else if(v.kind!=='RISK_ONLY'&&base!==0n)bad('CASH_FINANCING_IS_NOT_A_COMPARATOR_OUTCOME');
    incremental += delta;
    free+=amount; gross+=deployed; maxima(v);
    if (firstBreach === null && free < floor) firstBreach = v.at;
    const countsDeployment=v.kind==='INVESTING'||(p.field&&(principal||economic));
    if(countsDeployment&&amount<0n&&deployed< -amount)bad('CASH_CAPITAL_DEPLOYMENT_UNDERCOUNTED');
    if(p.field) dated.push({eventId:v.id,at:v.at,kind:v.kind,actualMinor:v.amountMinor,
      withoutPolicyMinor:v.withoutPolicyNetMinor,incrementalMinor:String(delta),
      cumulativeIncrementalMinor:String(incremental),unrestrictedMinor:String(free),restrictedMinor:String(restricted),
      capitalDeployedMinor:v.capitalDeployedMinor,fundedMinor:v.fundedMinor,
      stressedLossMinor:v.stressedLossMinor,outstandingMinor:v.outstandingMinor});
    const b=bank.checkpoints[i];
    if(p.field) {
      const movement = b?.movement;
      if (!movement || movement.kind !== v.kind || movement.actualMinor !== v.amountMinor ||
          (amount === 0n) !== (movement.bankEntryId === null) ||
          (movement.bankEntryId !== null && bankEntries.has(movement.bankEntryId))) bad('FIELD_PRIMARY_BANK_MOVEMENT_UNPROVEN');
      if (movement?.bankEntryId) bankEntries.add(movement.bankEntryId);
    }
    if(!b||b.eventId!==v.id||b.at!==v.at||BigInt(b.unrestrictedMinor)!==free||BigInt(b.restrictedMinor)!==restricted)
      bad('CASH_BANK_READBACK_MISMATCH');
  }
  if(nextDailyClose!==end+day-1 || finance.events.at(-1)?.kind!=='DAILY_CLOSE')bad('CASH_DAILY_COVERAGE_INCOMPLETE');
  if(incremental<=0n)bad('INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE');
  if(minimum<floor)bad('MINIMUM_LIQUIDITY_BREACHED');
  if(peak>BigInt(p.peakFundedLimitMinor))bad('PEAK_FUNDED_LIMIT_BREACHED');
  if(gross>BigInt(p.grossDeploymentLimitMinor))bad('GROSS_DEPLOYMENT_LIMIT_BREACHED');
  if(stress>BigInt(p.stressLossLimitMinor))bad('STRESSED_LOSS_LIMIT_BREACHED');
  if(unresolved>BigInt(p.outstandingLimitMinor))bad('OUTSTANDING_LIMIT_BREACHED');
  if(finance.events.at(-1)?.outstandingMinor!=='0')bad('OUTSTANDING_TAIL_NOT_DISCHARGED');
  return {reasons:[...reasons],eventCount:finance.events.length,incrementalMinor:String(incremental),minUnrestrictedMinor:String(minimum),
    peakFundedMinor:String(peak),grossDeployedMinor:String(gross),peakStressLossMinor:String(stress),peakOutstandingMinor:String(unresolved),
    ...(p.field ? {firstBreach,from:finance.from,untilExclusive:finance.untilExclusive,dated} : {})};
}
export function compareRealized(p:ProgrammePlan, compare:ComparisonClose, candidateLowerMinor:bigint|null) {
  const registered=new Map(p.challengers.map(v=>[v.id,v]));
  if (registered.size !== p.challengers.length || compare.inferencePolicyDigest !== p.inferencePolicyDigest ||
      compare.matchedEnvelopeDigest !== p.matchedEnvelopeDigest || compare.untilExclusive !== p.tailEndExclusiveAt)
    return {reason:'MATCHED_CONTROL_SET_INCOMPLETE',strongestUpperMinor:null};
  const seen=new Set<string>(), traces=new Set<string>(); let best:bigint|null=null, positive=false;
  for(const c of compare.controls){
    if(!registered.has(c.id)||seen.has(c.id)||traces.has(c.traceDigest)||registered.get(c.id)!.stackAndTermsDigest!==c.stackAndTermsDigest||
      c.matchedEnvelopeDigest!==p.matchedEnvelopeDigest)return {reason:'MATCHED_CONTROL_SET_INCOMPLETE',strongestUpperMinor:null};
    seen.add(c.id);traces.add(c.traceDigest);const u=BigInt(c.realizedNetProfit.upperMinor);
    if(BigInt(c.realizedNetProfit.lowerMinor)>0n)positive=true;
    if(best===null||u>best)best=u;
  }
  if(seen.size!==registered.size)return {reason:'MATCHED_CONTROL_SET_INCOMPLETE',strongestUpperMinor:null};
  if(!positive||best===null||best<=0n)return {reason:'POSITIVE_COMPARATOR_NOT_ESTABLISHED',strongestUpperMinor:null};
  return {reason:candidateLowerMinor===null||candidateLowerMinor<100n*best?'CONSERVATIVE_100X_NOT_MET':null,strongestUpperMinor:best.toString()};
}

// Private analytics on the already reconciled candidate history. Rows are
// never supplied by the viewer. Each renewal needs a second earned, paid
// delivery after the first collection, with no shared ultimate buyer group.
const strategy = z.enum(['EXPAND','INTERNAL','LICENSE','CLOSE']);
const commercialClose = z.object({
  schema:z.literal('finnor.repeat-economics.v1'), basisDigest:sha,
  sameRightsAndHorizon:z.literal(true), noAffiliatesOrSubsidies:z.literal(true),
  replacementTeamOperating:z.literal(true), allCostsAndLossesIncluded:z.literal(true),
  stressedMonthNetMinor:signed,
  sales:z.array(z.object({unitId:text, buyerGroup:text, contract:text,
    phase:z.enum(['ORIGINAL','RENEWAL']), acceptedOrderAt:instant}).strict()).min(4).max(4096),
  options:z.array(z.object({strategy,lowerMinor:signed,upperMinor:signed}).strict()).length(4),
}).strict();
type PurchaseEvidence = {
  unitId:string; disposition:string; collectedAt:string|null; refundedAt:string|null;
  delivery:{deliveredAt:string;posting:{collectionId:string|null;amountMinor:string;reversal:unknown}|null}|null;
  cashMinor:string; netMinor:string;
};

export function reviewRepeatEconomics(input:unknown, binding:string, rows:PurchaseEvidence[],
    lower:bigint, cashLower:bigint) {
  const parsed=commercialClose.safeParse(input);
  if (!parsed.success || parsed.data.basisDigest!==binding) return null;
  const {options,sales,stressedMonthNetMinor}=parsed.data;
  if (new Set(options.map(o=>o.strategy)).size!==strategy.options.length ||
      options.some(o=>BigInt(o.upperMinor)<BigInt(o.lowerMinor))) return null;
  const byUnit=new Map(rows.map(row=>[row.unitId,row]));
  const buyers=new Map<string,Map<string,{contract:string;ordered:number;paid:number}>>();
  const payments=new Set<string>(), contracts=new Map<string,string>();
  for (const sale of sales) {
    const row=byUnit.get(sale.unitId), post=row?.delivery?.posting, pay=post?.collectionId;
    if (!row?.delivery || row.disposition!=='DELIVERED' || !row.collectedAt || row.refundedAt ||
        !pay || payments.has(pay) || post.reversal || BigInt(post.amountMinor)<=0n ||
        (contracts.has(sale.contract) && contracts.get(sale.contract)!==sale.buyerGroup)) return null;
    const ordered=Date.parse(sale.acceptedOrderAt), paid=Date.parse(row.collectedAt);
    if (!(ordered<=Date.parse(row.delivery.deliveredAt) && Date.parse(row.delivery.deliveredAt)<=paid)) return null;
    payments.add(pay);
    contracts.set(sale.contract,sale.buyerGroup);
    byUnit.delete(sale.unitId);
    const orders=buyers.get(sale.buyerGroup)??new Map();
    if (orders.has(sale.phase)) return null;
    orders.set(sale.phase,{contract:sale.contract,ordered,paid});
    buyers.set(sale.buyerGroup,orders);
  }
  // Every delivery must be explained. Nonadoption and losses are still
  // charged to the aggregate even when a case had no sale.
  if ([...byUnit.values()].some(r=>r.delivery || BigInt(r.netMinor)>0n || BigInt(r.cashMinor)>0n)) return null;
  let repeated=0;
  for (const orders of buyers.values()) {
    const first=orders.get('ORIGINAL'), renewal=orders.get('RENEWAL');
    if (!first || (renewal && (first.contract!==renewal.contract || renewal.ordered<=first.paid))) return null;
    if (renewal) repeated++;
  }
  const positive=lower>0n && cashLower>0n && BigInt(stressedMonthNetMinor)>0n;
  const dominant=options.find(a=>options.every(b=>a===b || BigInt(a.lowerMinor)>BigInt(b.upperMinor)));
  return {distinctGroups:buyers.size, renewedGroups:repeated, stressedMonthNetMinor, positive,
    preferredForReview:dominant?.strategy==='EXPAND' && (!positive || repeated<2) ? null : dominant?.strategy??null,
    options, independentBuyerAuditRequired:true, expansionAuthorityGranted:false};
}
