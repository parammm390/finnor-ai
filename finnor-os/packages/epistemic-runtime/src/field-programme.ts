/** Single-reporting-perimeter, USD Stage 4 screen. No mutation, pricing,
 * assignment or accounting authority. Quantities ending in Minor are cents;
 * there are deliberately no floats, annualisation or forecast-to-cash paths. */
import { z } from 'zod';
import { economicHash, EconomicContractError } from './economic-attribution';
import type { EconomicInterval, EconomicRef } from '../../shared-types/src/economic-attribution';
import type {
  FieldTestAccountingLine, FieldTestExecutionOutcome, FieldTestMandate, FieldTestReconciliationResult,
} from '../../shared-types/src/field-test-attribution';

const text = z.string().min(1).max(256);
const signed = z.string().regex(/^(?:0|-?[1-9]\d{0,25})$/);
const nonnegative = z.string().regex(/^(?:0|[1-9]\d{0,25})$/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.string().datetime().refine(x => new Date(x).toISOString() === x);
export const sourceRef = z.object({owner: text, id: z.string().min(1).max(4096), version: text, contentDigest: sha}).strict();
const day = 86400000;
const midnight = (s: string) => Number.isFinite(Date.parse(s)) && Date.parse(s) % day === 0;
export const fail = (code: string): never => { throw new EconomicContractError(code); };
export const V5_PRIOR_REVENUE_MINOR = 10_000_000_000_000n;
export const V5_NET_PROFIT_TARGET_MINOR = 100_000_000_000_000n;
export const programmeRoles = ['BUSINESS_OWNER','FINANCIAL_SOURCE','INDEPENDENT_VALUER','TREASURY_SOURCE'] as const;
export type ProgrammeRole = typeof programmeRoles[number];
export const programmeEndorsements = z.object({
  BUSINESS_OWNER: sourceRef, FINANCIAL_SOURCE: sourceRef, INDEPENDENT_VALUER: sourceRef, TREASURY_SOURCE: sourceRef,
}).strict();
export const programmeSources = z.object({
  bank: sourceRef, finance: sourceRef, cashBaseline: sourceRef.optional(), cashAttribution: sourceRef.optional(),
  comparison: sourceRef.optional(),
}).strict();
export const admissionRoles = ['BUSINESS_OWNER', 'FINANCIAL_SOURCE', 'TREASURY_SOURCE', 'CONTROL_SOURCE'] as const;
const programmeFunding = z.object({
  treasuryApprovalRef: sourceRef,
  reservationRef: sourceRef,
  fundedExposureMinor: nonnegative,
  validFromAt: instant,
  validUntilAt: instant,
}).strict();
const admission = z.object({
  cashStartsAt: instant,
  predecessorWorkIds: z.array(z.string().uuid()).max(4096),
  funding: programmeFunding.optional(),
  incumbent: z.object({
    id: text,
    operator: text,
    operatingPolicyRef: sourceRef,
    staffingAndTools: z.string().min(1).max(4096),
    fullyLoadedOperatingBudgetMinor: nonnegative,
  }).strict(),
  sources: z.object({
    BUSINESS_OWNER: sourceRef, FINANCIAL_SOURCE: sourceRef, TREASURY_SOURCE: sourceRef, CONTROL_SOURCE: sourceRef,
  }).strict(),
}).strict();
const headroomModel = z.object({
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
export const programmePlan = z.object({
  schema: z.literal('finnor.field-programme-protocol.v1'),
  siteId: text, currency: z.literal('USD'), ownerWaterfallDigest: sha, matchedEnvelopeDigest: sha,
  // Digests freeze the accounting/first-year basis and the preregistered
  // assignment, pairing, clustering, uncertainty and exclusion rules.
  accountingPolicyDigest: sha, inferencePolicyDigest: sha, permissionAndRiskScopeDigest: sha,
  headroom:headroomModel.optional(), tailEndExclusiveAt: instant,
  admission: admission.optional(),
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
  if (!pilots || m.currency !== 'USD' || !midnight(m.periodStartAt) || !midnight(m.periodEndAt) ||
      plusYear.getTime() !== end.getTime() || !midnight(p.tailEndExclusiveAt) ||
      Date.parse(p.tailEndExclusiveAt) < end.getTime() + pilots.reversalWindowDays * day ||
      Date.parse(p.tailEndExclusiveAt) > end.getTime()+366*day ||
      m.counterfactualMethod !== 'DESIGN_BASED_CLUSTER_CONTROL' ||
      !p.challengers.some(c => c.role === 'EQUIPPED_INCUMBENT') ||
      new Set(p.challengers.map(c=>c.id)).size !== p.challengers.length ||
      new Set(p.challengers.map(c=>c.stackAndTermsDigest)).size !== p.challengers.length) fail('FIELD_PROGRAMME_PROTOCOL_INVALID');
  if (p.admission) {
    const { cashStartsAt, incumbent, predecessorWorkIds, funding } = p.admission;
    const opened = Date.parse(cashStartsAt);
    if (!midnight(cashStartsAt) || opened > Date.parse(m.registeredAt) || start.getTime() - opened > 366 * day ||
        new Set(predecessorWorkIds).size !== predecessorWorkIds.length ||
        !p.challengers.some(c => c.id === incumbent.id && c.role === 'EQUIPPED_INCUMBENT' &&
          c.stackAndTermsDigest === economicHash(incumbent))) fail('FIELD_PROGRAMME_ADMISSION_SCOPE_INVALID');
    if (funding && (funding.treasuryApprovalRef.owner !== 'TREASURY_SOURCE' ||
        funding.reservationRef.owner !== 'TREASURY_SOURCE' || funding.treasuryApprovalRef.id === funding.reservationRef.id ||
        BigInt(funding.fundedExposureMinor) < BigInt(p.peakFundedLimitMinor) ||
        Date.parse(funding.validFromAt) > start.getTime() || Date.parse(funding.validUntilAt) < Date.parse(p.tailEndExclusiveAt))) {
      fail('FIELD_PROGRAMME_TREASURY_FUNDING_SCOPE_INVALID');
    }
  }
}
export const programmeIntent = (tenantId:string, mandateRef:EconomicRef, plan:ProgrammePlan) =>
  ({schema:'finnor.field-programme-endorsement.v1', tenantId, mandateRef, plan});
export function programmeAdmissionClaims(tenantId: string, m: FieldTestMandate, mandateRef: EconomicRef, p: ProgrammePlan) {
  if (!p.admission || !m.priceLeakagePilot) return fail('FIELD_PROGRAMME_OPERATING_ADMISSION_REQUIRED');
  const { cashStartsAt, incumbent, predecessorWorkIds, funding } = p.admission;
  const basis = {
    schema: 'finnor.field-programme-admission.v1', tenantId, mandateRef, siteId: p.siteId,
    entityId: m.reportingEntityId, currency: m.currency, cashStartsAt, periodStartAt: m.periodStartAt,
    periodEndAt: m.periodEndAt, tailEndExclusiveAt: p.tailEndExclusiveAt, matchedEnvelopeDigest: p.matchedEnvelopeDigest,
    cohortDigest: economicHash(m.priceLeakagePilot.eligibleLines), predecessorWorkIds,
  };
  return {
    BUSINESS_OWNER: { ...basis, role: 'BUSINESS_OWNER', eligiblePopulationRef: m.eligiblePopulationRef,
      rightsGrantRef: m.rightsGrantRef, destinationRef: m.priceLeakagePilot.ledgerDestinationRef,
      permissionAndRiskScopeDigest: p.permissionAndRiskScopeDigest },
    FINANCIAL_SOURCE: { ...basis, role: 'FINANCIAL_SOURCE', reportingEntityRef: m.reportingEntityRef,
      annualRevenueBaseline: m.annualRevenueBaseline, accountingPolicyDigest: p.accountingPolicyDigest,
      ownerWaterfallDigest: p.ownerWaterfallDigest },
    TREASURY_SOURCE: { ...basis, role: 'TREASURY_SOURCE', permissionAndRiskScopeDigest: p.permissionAndRiskScopeDigest,
      headroomDigest: p.headroom ? economicHash(p.headroom) : null, liquidityFloorMinor: p.liquidityFloorMinor,
      peakFundedLimitMinor: p.peakFundedLimitMinor, grossDeploymentLimitMinor: p.grossDeploymentLimitMinor,
      stressLossLimitMinor: p.stressLossLimitMinor, outstandingLimitMinor: p.outstandingLimitMinor,
      ...(funding ? { funding } : {}) },
    CONTROL_SOURCE: { ...basis, role: 'CONTROL_SOURCE', incumbent, eligiblePopulationRef: m.eligiblePopulationRef,
      inferencePolicyDigest: p.inferencePolicyDigest, permissionAndRiskScopeDigest: p.permissionAndRiskScopeDigest },
  };
}

/** Treasury attests existing approval and earmark in two immutable originals.
 * The approval has no reservation reference in its preimage. The earmark binds
 * the exact approval and assigns its funded exposure to this S7 mandate. */
export function programmeFundingClaims(tenantId: string, m: FieldTestMandate, mandateRef: EconomicRef, p: ProgrammePlan) {
  const funding = p.admission?.funding;
  if (!funding || !m.priceLeakagePilot) return fail('FIELD_PROGRAMME_TREASURY_FUNDING_REQUIRED');
  const basis = {
    tenantId, siteId: p.siteId, entityId: m.reportingEntityId, reportingEntityRef: m.reportingEntityRef,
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
export const closeKey = (registrationRef:EconomicRef, assessmentRef:EconomicRef,
  source:'bank'|'finance'|'cashBaseline'|'cashAttribution'|'comparison') =>
  'field-programme:'+source+':'+economicHash([registrationRef,assessmentRef]);
function usdMinorParts(dollars: string) {
  const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(dollars);
  if (!m || dollars.length > 36) return null;
  const sign = m[1] === '-' ? -1n : 1n;
  const fraction = (m[3] ?? '').padEnd(2, '0');
  return {sign, cents:sign * (BigInt(m[2]!) * 100n + BigInt(fraction.slice(0,2))), subcent:/[1-9]/.test(fraction.slice(2))};
}
export function exactUsdMinor(dollars: string): bigint | null {
  const value = usdMinorParts(dollars);
  return value && !value.subcent ? value.cents : null;
}
/** Confidence bounds may contain fractions of a cent. Expand the interval
 * outwards before applying the cent-denominated thresholds. */
export function conservativeUsdMinorBounds(dollars: EconomicInterval) {
  const lower = usdMinorParts(dollars.lower), upper = usdMinorParts(dollars.upper);
  if (!lower || !upper) return null;
  const low = lower.cents - (lower.sign < 0n && lower.subcent ? 1n : 0n);
  const high = upper.cents + (upper.sign > 0n && upper.subcent ? 1n : 0n);
  return low <= high ? {lower: low, upper: high} : null;
}
const bounds = z.object({lowerMinor:signed,upperMinor:signed}).strict().refine(x=>BigInt(x.lowerMinor)<=BigInt(x.upperMinor));
const binding = {registrationRef:sourceRef, assessmentRef:sourceRef, matchedEnvelopeDigest:sha, from:instant, untilExclusive:instant};
const amounts = {unrestrictedMinor: signed, restrictedMinor: nonnegative};
const risk = {fundedMinor: nonnegative, stressedLossMinor:nonnegative, outstandingMinor:nonnegative};
const moneyEvent = z.enum(['OPERATING','INVESTING','DEBT_PRINCIPAL','EQUITY_PRINCIPAL','RESTRICT','RELEASE','RISK_ONLY','DAILY_CLOSE']);
const counterfactualCashEvent = z.enum(['OPERATING','INVESTING']);
export const bankClose = z.object({schema:z.literal('finnor.field-programme-bank-close.v1'),...binding,
  entityId:text, currency:z.literal('USD'), opening:z.object(amounts).strict(),
  checkpoints:z.array(z.object({eventId:text,at:instant,...amounts}).strict()).min(1).max(8192),
  // Includes intraday movements as well as closing balances; the independent
  // source attests ALL local material events, not just a contestant's sample.
  fullPopulationDigest:sha, allMaterialEventsAndDailyCloses:z.literal(true),
  exposureDigest: sha.optional(),
}).strict();
const postingsAndCosts = z.object({
  cases: z.array(z.object({
    interventionId: text,
    workId: z.string().uuid().nullable(),
    destinationReadbackRef: sourceRef.nullable(),
    effect: z.object({ id: z.string().uuid(), semanticHash: sha, reservationRef: sourceRef }).strict().nullable(),
  }).strict()).min(1).max(4096),
  coveredWorkIds: z.array(z.string().uuid()).max(8192),
  costs: z.array(z.object({
    canonicalId: text, workId: z.string().uuid().nullable(), accruedAt: instant,
    kind: z.enum(['OPERATING', 'FINANCING', 'TAX', 'LOSS', 'REVERSAL']), amountMinor: nonnegative,
    sourceRef: sourceRef.optional(),
    cashPayments: z.array(z.object({ eventId: text, amountMinor: nonnegative }).strict()).max(8192),
  }).strict()).max(8192),
}).strict();
export const financeClose = z.object({schema:z.literal('finnor.field-programme-finance-close.v1'),...binding,
  entityId:text,currency:z.literal('USD'),bankRef:sourceRef,fullPopulationDigest:sha,
  opening:z.object({...amounts,...risk}).strict(),
  events:z.array(z.object({id:text,at:instant,kind:moneyEvent,amountMinor:signed,withoutPolicyNetMinor:signed,
    capitalDeployedMinor:nonnegative,...risk}).strict()).min(1).max(8192),
  // NOT FINNOR-computed evidence of causal attribution; protected finance
  // explicitly accepts the exact S7 assessment, including paid/unpaid costs.
  bookAndCashReconciled:z.literal(true), costsLossesTaxAndReversalsClosed:z.literal(true),
  noOtherClaimOnTheseUnits:z.literal(true), lossesAndNonadoptionIncluded:z.literal(true),
  operatingAccount: postingsAndCosts.optional(),
}).strict();
export const cashBaselineClose = z.object({
  schema: z.literal('finnor.field-programme-cash-baseline.v1'), ...binding, entityId: text,
  currency: z.literal('USD'), eligiblePopulationRef: sourceRef, inferencePolicyDigest: sha,
  controlCashRecordsDigest: sha, completeMaterialCashCoverage: z.literal(true),
  events: z.array(z.object({eventId: text, at: instant, kind: counterfactualCashEvent, amountMinor: signed}).strict()).max(8192),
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
export type ComparisonClose = z.infer<typeof comparisonClose>;
export type CashBaselineClose = z.infer<typeof cashBaselineClose>;

/** The controller allocates the observed no-FINNOR cash to the trial's
 * canonical events. The independent control source supplies the same terms
 * on its own signed series, including an explicit zero where warranted. */
export function cashBaselineReconciles(finance: FinanceClose, baseline: CashBaselineClose) {
  const cashRows = finance.events.filter(event => event.kind === 'OPERATING' || event.kind === 'INVESTING');
  const sourceRows = new Map(baseline.events.map(event => [event.eventId, event]));
  return cashRows.length === baseline.events.length && sourceRows.size === baseline.events.length &&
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

export function fieldOfferDispositionClaim(mandateRef: EconomicRef, populationRef: EconomicRef, outcome: FieldTestExecutionOutcome) {
  const {manualAttestationRef: _, ...facts} = outcome;
  return {schema: 'finnor.field-programme-offer-disposition.v1', mandateRef, populationRef, outcome: facts};
}

export function programmeExposureDigest(finance: FinanceClose) {
  const amounts = ({ fundedMinor, stressedLossMinor, outstandingMinor }: Pick<FinanceClose['opening'], keyof typeof risk>) =>
    ({ fundedMinor, stressedLossMinor, outstandingMinor });
  return economicHash({ opening: amounts(finance.opening), events: finance.events.map(event =>
    ({ id: event.id, at: event.at, capitalDeployedMinor: event.capitalDeployedMinor, ...amounts(event) })) });
}

// The source owner uses the same immutable S6 slot for a journal object under any mandate.
export const fieldJournalKey = (destination: EconomicRef, canonicalId: string) =>
  'field-journal-line:' + economicHash([destination.owner, destination.id, canonicalId]);

export function outsideYearChargeClaim(finance: FinanceClose, charge: NonNullable<FinanceClose['operatingAccount']>['costs'][number]) {
  const { sourceRef: _, ...facts } = charge;
  return { schema: 'finnor.field-programme-outside-year-charge.v1', registrationRef: finance.registrationRef,
    assessmentRef: finance.assessmentRef, entityId: finance.entityId, currency: finance.currency, charge: facts };
}

/** Join the independently signed finance account to the exact S7 books and
 * fully offered Work. Predecessor and tail charges debit the trial once, while
 * first-year recognized amounts stay on their original accounting basis. */
export function evaluateOperatingAccount(p: ProgrammePlan, m: FieldTestMandate, finance: FinanceClose,
    assessment: FieldTestReconciliationResult, outcomes: readonly FieldTestExecutionOutcome[],
    lines: readonly FieldTestAccountingLine[]) {
  const reasons = new Set<string>();
  const account = finance.operatingAccount;
  if (!p.admission || !account || !m.priceLeakagePilot) {
    return { reasons: ['SIGNED_OPERATING_ACCOUNT_MISSING'], outsideYearChargeMinor: 0n };
  }
  const enrolled = new Map(m.priceLeakagePilot.eligibleLines.map(line => [line.interventionId, line]));
  const executions = new Map(outcomes.map(outcome => [outcome.interventionId, outcome]));
  const audits = new Map(assessment.fieldAttributionLedger.interventions.map(audit => [audit.interventionId, audit]));
  const offered = new Set(p.admission.predecessorWorkIds);
  const seenCases = new Set<string>(), caseWork = new Set<string>(), effects = new Set<string>();
  for (const row of account.cases) {
    const line = enrolled.get(row.interventionId);
    const outcome = executions.get(row.interventionId);
    const audit = audits.get(row.interventionId);
    if (!line || seenCases.has(row.interventionId) || !outcome || !audit || audit.executionStatus !== outcome.status ||
        (row.workId !== null && caseWork.has(row.workId))) reasons.add('FIELD_OFFERED_COHORT_NOT_RECONCILED');
    seenCases.add(row.interventionId);
    if (row.workId !== null) {
      caseWork.add(row.workId);
      offered.add(row.workId);
    }
    if (outcome?.originalWorkId !== row.workId || (line?.supplierCredit && line.supplierCredit.workId !== row.workId)) {
      reasons.add('FIELD_ORIGINAL_WORK_MISMATCH');
    }
    if (audit?.executionVerified || row.effect || outcome?.originalEffect) {
      const original = outcome?.originalEffect;
      if (!audit?.executionVerified || !row.workId || !row.effect || !original || !row.destinationReadbackRef ||
          row.destinationReadbackRef.owner !== 'DESTINATION_SOURCE' ||
          economicHash(row.destinationReadbackRef) !== economicHash(outcome?.providerReadbackRef ?? null) ||
          row.effect.reservationRef.owner !== 'S5' || row.workId !== original.workId || row.effect.id !== original.effectId ||
          row.effect.semanticHash !== original.semanticHash || economicHash(row.effect.reservationRef) !== economicHash(original.reservationRef) ||
          effects.has(row.effect.id)) reasons.add('FIELD_EFFECT_OR_RESERVATION_JOIN_UNPROVEN');
      if (row.effect) effects.add(row.effect.id);
    }
  }
  if (seenCases.size !== enrolled.size || new Set(account.coveredWorkIds).size !== account.coveredWorkIds.length ||
      account.coveredWorkIds.length !== offered.size || account.coveredWorkIds.some(id => !offered.has(id))) {
    reasons.add('FIELD_OFFERED_WORK_COST_COVERAGE_INCOMPLETE');
  }

  const workByIntervention = new Map(account.cases.map(row => [row.interventionId, row.workId]));
  const books = new Map(lines.map(line => [line.canonicalObjectId, line]));
  if (books.size !== lines.length) reasons.add('FIELD_JOURNAL_EXCLUSIVITY_UNPROVEN');
  const journal = m.priceLeakagePilot.ledgerDestinationRef;
  const payments = new Map<string, bigint>();
  const seenCosts = new Set<string>();
  const start = Date.parse(m.periodStartAt), end = Date.parse(m.periodEndAt);
  const events = new Map(finance.events.map(event => [event.id, event]));
  let outsideYearChargeMinor = 0n;
  for (const charge of account.costs) {
    const booked = books.get(charge.canonicalId);
    const amount = BigInt(charge.amountMinor);
    const at = Date.parse(charge.accruedAt);
    if (seenCosts.has(charge.canonicalId) || (charge.workId && !offered.has(charge.workId)) ||
        at < Date.parse(p.admission.cashStartsAt) || at >= Date.parse(p.tailEndExclusiveAt)) {
      reasons.add('FIELD_COST_IDENTITY_OR_CUT_INVALID');
    }
    seenCosts.add(charge.canonicalId);
    if (at >= start && at < end) {
      const signedAmount = charge.kind === 'REVERSAL' ? -amount : amount;
      const classification = charge.kind === 'REVERSAL' ? booked?.priceLeakageBasis?.kind === 'REVERSAL' :
        booked?.recognitionClass === 'INCREMENTAL_COST';
      if (!booked || !classification || exactUsdMinor(booked.amount.lower) !== signedAmount ||
          exactUsdMinor(booked.amount.upper) !== signedAmount || Date.parse(booked.accrualAt) !== at ||
          (booked.interventionId === null ? charge.workId !== null : workByIntervention.get(booked.interventionId) !== charge.workId)) {
        reasons.add('FIELD_COST_NOT_RECONCILED_TO_S7_BOOKS');
      }
    } else {
      if (booked) reasons.add('FIELD_OUTSIDE_YEAR_CHARGE_DUPLICATES_BOOKS');
      if (charge.sourceRef?.owner !== 'FINANCIAL_SOURCE' || charge.sourceRef.id !== fieldJournalKey(journal, charge.canonicalId)) {
        reasons.add('FIELD_OUTSIDE_YEAR_CHARGE_SOURCE_MISSING');
      }
      outsideYearChargeMinor += amount;
    }
    let paid = 0n;
    const used = new Set<string>();
    for (const payment of charge.cashPayments) {
      const event = events.get(payment.eventId);
      const cash = BigInt(payment.amountMinor);
      if (used.has(payment.eventId) || cash <= 0n || !event || event.kind !== 'OPERATING' || BigInt(event.amountMinor) >= 0n) {
        reasons.add('FIELD_COST_PAYMENT_NOT_RECONCILED_TO_CASH');
      }
      used.add(payment.eventId);
      payments.set(payment.eventId, (payments.get(payment.eventId) ?? 0n) + cash);
      paid += cash;
    }
    if (paid > amount) reasons.add('FIELD_COST_PAYMENT_NOT_RECONCILED_TO_CASH');
  }
  for (const [id, paid] of payments) {
    const event = events.get(id);
    if (event && paid > -BigInt(event.amountMinor)) reasons.add('FIELD_CASH_PAYMENT_DOUBLE_COUNTED');
  }
  for (const line of lines) {
    if (Date.parse(line.accrualAt) >= end) reasons.add('FIELD_FIRST_YEAR_BOUNDARY_MISMATCH');
    if (line.sourceRef.owner !== 'FINANCIAL_SOURCE' || line.sourceRef.id !== fieldJournalKey(journal, line.canonicalObjectId)) {
      reasons.add('FIELD_JOURNAL_EXCLUSIVITY_UNPROVEN');
    }
    if ((line.recognitionClass === 'INCREMENTAL_COST' || line.priceLeakageBasis?.kind === 'REVERSAL') &&
        !seenCosts.has(line.canonicalObjectId)) reasons.add('FIELD_BOOKED_LOSS_OR_COST_MISSING');
  }
  return { reasons: [...reasons], outsideYearChargeMinor };
}

/** Material-event/daily bank bridge. Financing and transfers affect liquidity,
 * not eligible incremental realization. Costs including debt interest/fees
 * are operating cash; investing outlays are uses, not profit. */
export function evaluateCash(p: ProgrammePlan, finance:FinanceClose, bank:BankClose) {
  const reasons = new Set<string>(), bad = (v:string) => reasons.add(v);
  const start = Date.parse(finance.from), end = Date.parse(finance.untilExclusive);
  const maximumDays = p.admission ? 1098 : 732;
  if (end <= start || end-start>maximumDays*day || !midnight(finance.from) || !midnight(finance.untilExclusive) ||
      bank.from!==finance.from || bank.untilExclusive!==finance.untilExclusive || bank.entityId!==finance.entityId ||
      bank.fullPopulationDigest!==finance.fullPopulationDigest || bank.checkpoints.length!==finance.events.length ||
      bank.opening.unrestrictedMinor!==finance.opening.unrestrictedMinor || bank.opening.restrictedMinor!==finance.opening.restrictedMinor)
    bad('CASH_SOURCE_CUT_MISMATCH');
  let free=BigInt(finance.opening.unrestrictedMinor), restricted=BigInt(finance.opening.restrictedMinor), incremental=0n, gross=0n;
  let minimum=free, peak=0n, stress=0n, unresolved=0n;
  const maxima=(v:{fundedMinor:string;stressedLossMinor:string;outstandingMinor:string})=>{
    const max=(x:bigint,y:bigint)=>x>y?x:y;
    minimum=minimum<free?minimum:free; peak=max(peak,BigInt(v.fundedMinor)); stress=max(stress,BigInt(v.stressedLossMinor));
    unresolved=max(unresolved,BigInt(v.outstandingMinor)); if(restricted<0n)bad('CASH_RESTRICTED_BALANCE_NEGATIVE');
  };
  maxima(finance.opening);
  const ids=new Set<string>(); let previous=start, nextDailyClose=start+day-1;
  for(const [i,v] of finance.events.entries()) {
    const at=Date.parse(v.at), amount=BigInt(v.amountMinor), deployed=BigInt(v.capitalDeployedMinor), base=BigInt(v.withoutPolicyNetMinor);
    if(ids.has(v.id)||at<previous||at<start||at>=end||at>nextDailyClose) bad('CASH_EVENT_ORDER_OR_COVERAGE_INVALID');
    ids.add(v.id); previous=at;
    if(v.kind==='DAILY_CLOSE') {
      if(at!==nextDailyClose || amount!==0n || deployed!==0n || base!==0n) bad('CASH_DAILY_CLOSE_INVALID');
      nextDailyClose+=day;
      previous=at+1;
    }
    if(v.kind==='RISK_ONLY'&&(amount!==0n||deployed!==0n||base!==0n))bad('CASH_RISK_EVENT_HAS_MOVEMENT');
    if((v.kind==='RESTRICT'&&amount>=0n)||(v.kind==='RELEASE'&&amount<=0n))bad('CASH_RESTRICTION_SIGN_INVALID');
    if(v.kind==='RESTRICT'||v.kind==='RELEASE')restricted-=amount;
    // Both arms must classify operating/investing cash explicitly. A
    // comparator-only cash flow has zero actual movement but is still tagged
    // OPERATING or INVESTING, never a risk measurement or a financing entry.
    if(v.kind==='OPERATING'||v.kind==='INVESTING')incremental+=amount-base;
    else if(v.kind!=='RISK_ONLY'&&base!==0n)bad('CASH_FINANCING_IS_NOT_A_COMPARATOR_OUTCOME');
    free+=amount; gross+=deployed; maxima(v);
    // Full funding outlay counted once even when part of the risk is hedged.
    if(v.kind==='INVESTING'&&amount<0n&&deployed< -amount)bad('CASH_CAPITAL_DEPLOYMENT_UNDERCOUNTED');
    const b=bank.checkpoints[i];
    if(!b||b.eventId!==v.id||b.at!==v.at||BigInt(b.unrestrictedMinor)!==free||BigInt(b.restrictedMinor)!==restricted)
      bad('CASH_BANK_READBACK_MISMATCH');
  }
  if(nextDailyClose!==end+day-1 || finance.events.at(-1)?.kind!=='DAILY_CLOSE')bad('CASH_DAILY_COVERAGE_INCOMPLETE');
  const reconciled = reasons.size === 0;
  if(incremental<=0n)bad('INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE');
  if(minimum<BigInt(p.liquidityFloorMinor))bad('MINIMUM_LIQUIDITY_BREACHED');
  if(peak>BigInt(p.peakFundedLimitMinor))bad('PEAK_FUNDED_LIMIT_BREACHED');
  if(gross>BigInt(p.grossDeploymentLimitMinor))bad('GROSS_DEPLOYMENT_LIMIT_BREACHED');
  if(stress>BigInt(p.stressLossLimitMinor))bad('STRESSED_LOSS_LIMIT_BREACHED');
  if(unresolved>BigInt(p.outstandingLimitMinor))bad('OUTSTANDING_LIMIT_BREACHED');
  if(finance.events.at(-1)?.outstandingMinor!=='0')bad('OUTSTANDING_TAIL_NOT_DISCHARGED');
  return {reasons:[...reasons],reconciled,eventCount:finance.events.length,incrementalMinor:String(incremental),minUnrestrictedMinor:String(minimum),
    peakFundedMinor:String(peak),grossDeployedMinor:String(gross),peakStressLossMinor:String(stress),peakOutstandingMinor:String(unresolved)};
}
export function compareRealized(p:ProgrammePlan, compare:ComparisonClose, candidateLowerMinor:bigint|null) {
  const registered=new Map(p.challengers.map(v=>[v.id,v]));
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
