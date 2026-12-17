/** Single-entity, matched triples in USD cents. The application resolves the
 * independent sources. These functions never accept instructions to move money. */
import {z} from 'zod';
import type {EconomicRef} from '../../shared-types/src/economic-attribution';
import type {FieldTestMandate} from '../../shared-types/src/field-test-attribution';
import type {ProgrammePlan, BankClose, FinanceClose} from './field-programme';
import {economicHash} from './economic-attribution';
import {
  fieldDigest as hash, fieldId as id, fieldInstant as at, fieldMoney as money, fieldSourceRef as ref,
  type FieldDestinationClose, type FieldAllocationClose, type AssessedFieldEvidence,
} from './field-programme-evidence';

const positive = money.refine(v => v !== '0');
const fixedMinimum = 10_000_000_000_000_000n;
const unique = (ids:string[]) => new Set(ids).size === ids.length;
const max = (a:bigint,b:bigint) => a>b?a:b;
const min = (a:bigint,b:bigint) => a<b?a:b;
export const economicsProtocol = z.object({ rosterRef:ref, ceilingRef:ref }).strict();
export const economicsSources = z.object({controller:ref, treasury:ref, control:ref, evaluator:ref}).strict();
export const studySlot = (registration:EconomicRef,assessment:EconomicRef,role:keyof z.infer<typeof economicsSources>) =>
  'realization:' + economicHash([registration,assessment,role]);

// Break the reference cycle. The protocol endorsements subsequently include
// both originals, which in turn sign this exact pre-intervention basis.
export function studyBasis(tenantId:string, mandateRef:EconomicRef, plan:ProgrammePlan) {
  const {study:_refs,...terms} = plan;
  return economicHash({tenantId,mandateRef,terms});
}
export const assignmentRoster = z.object({
  schema:z.literal('finnor.matched-economic-roster.v1'), basisDigest:hash,
  assignedAt:at, externalPopulationDigest:hash, interferenceBoundaryDigest:hash,
  noCrossClusterSpillovers:z.literal(true), v5StackDigest:hash,
  matches:z.array(z.object({
    candidateId:id, noProductId:id, v5UnitId:id, v5ClusterId:id,
  }).strict()).min(1).max(2048),
}).strict();
type Roster = z.infer<typeof assignmentRoster>;

export function completeAssignment(m:FieldTestMandate,p:ProgrammePlan,r:Roster) {
  const original = m.priceLeakagePilot?.eligibleLines ?? [];
  const cases = new Map(original.map(line=>[line.interventionId,line]));
  if (!p.field || !p.funding || !p.headroom || original.length !== r.matches.length*2 ||
      cases.size !== original.length || Date.parse(r.assignedAt)<Date.parse(m.registeredAt) ||
      Date.parse(r.assignedAt)>=Date.parse(m.periodStartAt) ||
      !unique(r.matches.flatMap(pair=>[pair.candidateId,pair.noProductId])) ||
      !unique([...original.map(line=>line.invoiceLineId),...r.matches.map(pair=>pair.v5UnitId)])) return false;
  const arms = new Map<string,string>();
  function bind(cluster:string,arm:string) {
    if (arms.has(cluster)) return arms.get(cluster) === arm;
    arms.set(cluster,arm);
    return true;
  }
  return r.matches.every(pair=>{
    const a=cases.get(pair.candidateId), n=cases.get(pair.noProductId);
    return a?.arm==='FINNOR' && n?.arm==='CONTROL' && bind(a.clusterId,'CANDIDATE') &&
      bind(n.clusterId,'NO_PRODUCT') && bind(pair.v5ClusterId,'V5');
  });
}

export const ceilingEvidence = z.object({
  schema:z.literal('finnor.economic-ceiling.v1'), basisDigest:hash,
  coverage:z.enum(['UNKNOWN','COMPLETE']), interactionScopeDigest:hash,
  allLegalCombinationsCovered:z.boolean(), droppedConstraints:z.array(id).max(128),
  resources:z.array(z.object({id,capacity:money}).strict()).min(1).max(128),
  inventory:z.array(z.object({
    id, channel:z.enum(['OPERATIONS','PRODUCT','DEMAND','CONTROL','TERMS','REALIZATION','AVOIDED_LOSS','INTERACTION']),
    from:at, untilExclusive:at, maxEligibleUnits:money, grossUpperMinor:money, minimumCostsMinor:money,
    ownerNumerator:money, ownerDenominator:positive,
    minimumUse:z.array(z.object({resourceId:id,amount:money}).strict()).max(128),
  }).strict()).max(2048),
}).strict();
type Ceiling = z.infer<typeof ceilingEvidence>;
export function ceilingDigests(c:Pick<Ceiling,'inventory'|'interactionScopeDigest'|'resources'|'droppedConstraints'>) {
  return {completeEligibleUniverseDigest:economicHash(c.inventory),
    ownershipAndFeasibleSetDigest:economicHash([c.interactionScopeDigest,c.resources,c.droppedConstraints])};
}

/** Check the relaxation against an independent original inventory. Even a
 * zero residual for an omitted opportunity invalidates completeness. Use the
 * positive reduced profits and the conserved priced capacity separately. */
export function checkEconomicCeiling(m:FieldTestMandate,p:ProgrammePlan,c:Ceiling) {
  const h=p.headroom;
  if (!h || c.coverage!=='COMPLETE' || !c.allLegalCombinationsCovered) return null;
  const digests=ceilingDigests(c);
  const inventory=new Map(c.inventory.map(v=>[v.id,v]));
  const prices=new Map(h.resources.map(v=>[v.id,v]));
  if (h.completeEligibleUniverseDigest!==digests.completeEligibleUniverseDigest ||
      h.ownershipAndFeasibleSetDigest!==digests.ownershipAndFeasibleSetDigest ||
      inventory.size!==c.inventory.length || h.opportunities.length!==inventory.size ||
      !unique(h.opportunities.map(o=>o.id)) || !unique(c.resources.map(v=>v.id)) ||
      c.resources.length!==prices.size || h.resources.length!==prices.size) return null;
  let capacity=0n, reduced=0n, gross=0n;
  for (const resource of c.resources) {
    const price=prices.get(resource.id);
    if (!price || price.capacity!==resource.capacity) return null;
    capacity+=BigInt(resource.capacity)*BigInt(price.dualPriceNumerator);
  }
  const q=BigInt(h.priceDenominator);
  for (const item of h.opportunities) {
    const row=inventory.get(item.id);
    if (!row || row.maxEligibleUnits!==item.maxEligibleUnits || row.from>=row.untilExclusive ||
        Date.parse(row.from)<Date.parse(m.periodStartAt) || Date.parse(row.untilExclusive)>Date.parse(m.periodEndAt) ||
        BigInt(row.ownerNumerator)>BigInt(row.ownerDenominator) ||
        !unique(row.minimumUse.map(v=>v.resourceId)) || economicHash(row.minimumUse)!==economicHash(item.minimumUse)) return null;
    const d=BigInt(row.ownerDenominator);
    // Round up to avoid understating the ceiling on aggregated fractional shares.
    const owned=(BigInt(row.grossUpperMinor)*BigInt(row.ownerNumerator)+d-1n)/d-BigInt(row.minimumCostsMinor);
    if (owned!==BigInt(item.netProfitUpperPerUnitMinor)) return null;
    let price=0n;
    for (const use of row.minimumUse) {
      const resource=prices.get(use.resourceId);
      if (!resource) return null;
      price+=BigInt(use.amount)*BigInt(resource.dualPriceNumerator);
    }
    gross+=max(0n,owned)*BigInt(row.maxEligibleUnits);
    reduced+=max(0n,owned*q-price)*BigInt(row.maxEligibleUnits);
  }
  const upper=min(gross,(capacity+reduced)/q);
  return {upperMinor:String(upper),uncoupledUpperMinor:String(gross),pricedCapacityNumerator:String(capacity),
    residualNumerator:String(reduced),denominator:String(q),droppedConstraints:c.droppedConstraints,
    belowAbsoluteMinimum:upper<fixedMinimum,feasibleLowerMinor:null};
}

const arm=z.enum(['CANDIDATE','NO_PRODUCT','V5']);
const charge=z.object({
  canonicalId:id, incurredAt:at, amountMinor:positive, paymentId:id.nullable(), displacedUnitId:id.nullable(),
  kind:z.enum(['OPERATING','IMPLEMENTATION','PEOPLE','REMOTE','DEFERRED','RECOVERY','DOWNTIME','HARM',
    'PARTNER','FINANCING','TAX','IDLE','CREDIT_LOSS','LOSS','OPPORTUNITY']),
}).strict();
const realization=z.object({
  unitId:id, arm, entityId:id, currency:z.literal('USD'), clusterId:id,
  disposition:z.enum(['DELIVERED','DENIED','FAILED','UNFINISHED','NONADOPTED','REVERSED']),
  receiptDigest:hash, costs:z.array(charge).max(512), liabilityMinor:money,
  delivery:z.object({
    effectId:id, reservationId:id, attemptId:id, authorityDigest:hash, evidenceDigest:hash, historicalVoteDigest:hash,
    budgetRemainingMinor:money, deadline:at, deliveredAt:at, reservedAt:at, committedAt:at,
    posting:z.object({lineId:id,canonicalId:id,earnedAt:at,amountMinor:positive,collectionId:id.nullable(),
      reversal:z.object({lineId:id,canonicalId:id,correctedAt:at,refundId:id.nullable()}).strict().nullable(),
    }).strict().nullable(),
  }).strict().nullable(),
}).strict();
type Unit = z.infer<typeof realization>;
export const realizedLedger=z.object({
  schema:z.literal('finnor.realized-ledger.v1'), cutDigest:hash,
  units:z.array(realization).min(3).max(6144), costsAndLossesComplete:z.literal(true),
  noOtherBeneficiaryClaim:z.literal(true),
}).strict();
export type RealizedLedger=z.infer<typeof realizedLedger>;
export const qualifiedControl=z.object({
  schema:z.literal('finnor.qualified-v5-economic-control.v1'),cutDigest:hash,ledgerDigest:hash,
  stackDigest:hash,independentCampaignDigest:hash,liveFullV5:z.literal(true),sameTechniquesAvailable:z.literal(true),
  inheritedGatesPassed:z.literal(true),allocationAndDestinationReceiptsDigest:hash,
}).strict();
export const independentFinding=z.object({
  schema:z.literal('finnor.economic-inference.v1'),cutDigest:hash,ledgerDigest:hash,
  controlRef:ref,treasuryRef:ref,controllerRef:ref,inferencePolicyDigest:hash,
  interferenceBoundaryDigest:hash,fullAssignedPopulation:z.literal(true),unresolvedInterference:z.literal(false),
  candidateProfitErrorMinor:money,v5ProfitErrorMinor:money,candidateCashErrorMinor:money,v5CashErrorMinor:money,
}).strict();
type Finding=z.infer<typeof independentFinding>;
export type ArmAccounts={bank:BankClose;finance:FinanceClose};
export type Accounts=Record<Unit['arm'],ArmAccounts>;
export type StudyClose={
  plan:ProgrammePlan; mandate:FieldTestMandate; roster:Roster; ledger:RealizedLedger;
  destination:FieldDestinationClose; allocation:FieldAllocationClose; evidence:AssessedFieldEvidence;
  accounts:Accounts; finding:Finding; approvedCeilingMinor:string;
};
export function realizationCustody(units:Unit[]) {
  return economicHash(units.map(({unitId,arm,receiptDigest,delivery})=>{
    if (!delivery) return {unitId,arm,receiptDigest,delivery:null};
    const {posting:_accounting,...custody}=delivery;
    return {unitId,arm,receiptDigest,delivery:custody};
  }));
}

// Deliberately narrow cash profile. One payment per entry, no FX, partial
// refunds or financing proceeds. Unsupported netting cannot fill a receipt.
function movements(account:ArmAccounts, ids:Set<string>, reasons:Set<string>) {
  const entries=new Map<string,FinanceClose['events'][number]>();
  const baseline=new Map<string,bigint>(), actual=new Map<string,bigint>();
  let previous='';
  for (const [i,event] of account.finance.events.entries()) {
    const checkpoint=account.bank.checkpoints[i], movement=checkpoint?.movement;
    if (event.at<=previous || !movement || checkpoint?.at!==event.at || checkpoint?.eventId!==event.id ||
        movement.actualMinor!==event.amountMinor || movement.kind!==event.kind ||
        !['DAILY_CLOSE','RISK_ONLY','OPERATING'].includes(event.kind)) reasons.add('AMBIGUOUS_OR_UNSUPPORTED_CASH_TRACE');
    previous=event.at;
    if (event.withoutPolicyNetMinor!=='0') baseline.set(event.at,BigInt(event.withoutPolicyNetMinor));
    if (event.amountMinor==='0') continue;
    if (!movement?.bankEntryId || ids.has(movement.bankEntryId) || entries.has(event.id))
      reasons.add('BANK_RECEIPT_ALREADY_USED_OR_MISSING');
    else ids.add(movement.bankEntryId);
    entries.set(event.id,event);
    actual.set(event.at,BigInt(event.amountMinor));
  }
  return {entries,actual,baseline};
}

const sameFlows=(a:Map<string,bigint>,b:Map<string,bigint>)=>a.size===b.size &&
  [...a].every(([at,value])=>b.get(at)===value);

function matchPayment(entries:ReturnType<typeof movements>['entries'],eventId:string|null,amount:bigint,from:string) {
  const event=eventId ? entries.get(eventId) : null;
  if (!event || event.kind!=='OPERATING' || event.at<from || BigInt(event.amountMinor)!==amount) return null;
  entries.delete(event.id);
  return event.at;
}

export function reconcileRealizations(input:StudyClose, exactMinor:(dollars:string)=>bigint|null) {
  const {plan,mandate,roster,accounts,ledger,destination,allocation,evidence,finding}=input;
  const reasons=new Set<string>(), bankIds=new Set<string>();
  const traces={
    CANDIDATE:movements(accounts.CANDIDATE,bankIds,reasons),
    NO_PRODUCT:movements(accounts.NO_PRODUCT,bankIds,reasons),
    V5:movements(accounts.V5,bankIds,reasons),
  };
  for (const [name,account] of Object.entries(accounts)) {
    if ([account.finance,account.bank].some(book=>book.entityId!==mandate.reportingEntityId ||
        book.currency!==mandate.currency || book.from!==plan.field?.cashFrom || book.untilExclusive!==plan.tailEndExclusiveAt ||
        book.matchedEnvelopeDigest!==plan.matchedEnvelopeDigest) ||
        (name!=='CANDIDATE' && account.bank.fundedAccountsDigest===accounts.CANDIDATE.bank.fundedAccountsDigest))
      reasons.add('UNMATCHED_ACCOUNT_OR_ENTITY');
  }
  if (accounts.V5.bank.fundedAccountsDigest===accounts.NO_PRODUCT.bank.fundedAccountsDigest ||
      traces.NO_PRODUCT.baseline.size || !sameFlows(traces.NO_PRODUCT.actual,traces.CANDIDATE.baseline) ||
      !sameFlows(traces.NO_PRODUCT.actual,traces.V5.baseline)) reasons.add('NO_PRODUCT_BANK_TRACE_MISMATCH');
  const enrolled=new Map(plan.field?.cases.map(x=>[x.interventionId,x]));
  const eligible=new Map(mandate.priceLeakagePilot?.eligibleLines.map(x=>[x.interventionId,x]));
  const expected=new Map<string,{arm:Unit['arm'];cluster:string;interventionId?:string}>();
  for (const pair of roster.matches) {
    expected.set(pair.v5UnitId,{arm:'V5',cluster:pair.v5ClusterId});
    for (const key of [pair.candidateId,pair.noProductId]) {
      const item=eligible.get(key);
      if (item) expected.set(item.invoiceLineId,{arm:key===pair.candidateId?'CANDIDATE':'NO_PRODUCT',
        cluster:item.clusterId, interventionId:key});
    }
  }
  if (!completeAssignment(mandate,plan,roster) || expected.size!==ledger.units.length ||
      !unique(ledger.units.map(x=>x.unitId)) || !unique(ledger.units.map(x=>x.receiptDigest)))
    reasons.add('ASSIGNED_POPULATION_OR_OWNER_OVERLAP');
  const delivered=new Map(destination.cases.map(x=>[x.interventionId,x]));
  const reserved=new Map(allocation.reservations.map(x=>[x.interventionId,x]));
  const lines=new Map(evidence.realizedLines?.map(line=>[line.lineId,line]));
  const expenses=new Map(accounts.CANDIDATE.finance.fieldCosts?.entries.map(x=>[x.canonicalId,x]));
  if (!evidence.realizedLines || lines.size!==evidence.realizedLines.length) reasons.add('ORIGINAL_BOOK_UNAVAILABLE');
  const claims=new Set<string>(), history=[], losers:string[]=[];
  const profit={CANDIDATE:0n,V5:0n,NO_PRODUCT:0n}, cash={...profit};
  let unpaid=0n, contingent=0n;
  function claim(kind:string,key:string) {
    const token=kind+':'+key;
    if (claims.has(token)) reasons.add('SECOND_ECONOMIC_CLAIM');
    claims.add(token);
  }
  for (const unit of ledger.units) {
    const d=unit.delivery, assignment=expected.get(unit.unitId), intervention=assignment?.interventionId;
    const original=intervention ? enrolled.get(intervention) : undefined, outcome=intervention ? delivered.get(intervention) : undefined;
    const reservation=intervention ? reserved.get(intervention) : undefined;
    const entries=traces[unit.arm].entries;
    if (!assignment || assignment.arm!==unit.arm || assignment.cluster!==unit.clusterId ||
        unit.entityId!==mandate.reportingEntityId || unit.currency!==mandate.currency)
      reasons.add('UNASSIGNED_OR_FOREIGN_UNIT');
    if (unit.arm==='NO_PRODUCT' && (!outcome || outcome.outcomeDigest!==unit.receiptDigest ||
        outcome.performed!==null || !['NONADOPTED','REFUSED','FAILED'].includes(outcome.disposition)))
      reasons.add('HOLDOUT_CONTAMINATION_OR_MISSING_RECEIPT');
    if (unit.arm==='CANDIDATE' && (!original || !outcome || outcome.workId!==original.workId ||
        outcome.outcomeDigest!==unit.receiptDigest ||
        ({VERIFIED_READBACK:'DELIVERED',REVERSED:'REVERSED',FAILED:'FAILED',NONADOPTED:'NONADOPTED',
          REFUSED:'DENIED',OVERRIDDEN:'DENIED',RECOMMENDATION_ONLY:'UNFINISHED',
          HTTP_ACCEPTED_ONLY:'UNFINISHED',PARTIAL:'UNFINISHED'} as const)[outcome.disposition]!==unit.disposition))
      reasons.add('ORIGINAL_CASE_MISMATCH');
    if (Boolean(d)!==['DELIVERED','REVERSED'].includes(unit.disposition)) reasons.add('DELIVERY_NOT_PROVEN');
    let net=0n, paid=0n, recognized=0n;
    let collectedAt:string|null=null, refundedAt:string|null=null;
    if (d) {
      claim('effect',d.effectId); claim('reservation',d.reservationId); claim('attempt',d.attemptId);
      if (!plan.funding || d.reservedAt<plan.funding.validFromAt || d.committedAt>=plan.funding.validUntilAt ||
          BigInt(d.budgetRemainingMinor)>BigInt(plan.funding.fundedExposureMinor))
        reasons.add('DELIVERY_OUTSIDE_TREASURY_BACKING');
      if (d.reservedAt>d.committedAt || d.committedAt>d.deliveredAt || d.deliveredAt>d.deadline ||
          Date.parse(d.committedAt)<Date.parse(mandate.periodStartAt) || d.deliveredAt>=plan.tailEndExclusiveAt ||
          (unit.arm==='CANDIDATE' && (!original || !outcome || !reservation ||
            d.authorityDigest!==original.permittedScopeDigest || d.reservationId!==reservation.reservationId ||
            d.effectId!==outcome.performed?.effectId || d.reservedAt!==reservation.reservedAt ||
            d.committedAt!==reservation.consumedAt || d.deliveredAt>outcome.recordedAt ||
            Date.parse(d.deadline)!==Date.parse(eligible.get(original.interventionId)!.deadline))))
        reasons.add('DELIVERY_OUTSIDE_OWNER_RIGHT_OR_CLOCK');
      const post=d.posting;
      if (Boolean(post?.reversal)!==(unit.disposition==='REVERSED')) reasons.add('REVERSAL_UNRESOLVED');
      if (post) {
        claim('journal',post.canonicalId); claim('line',post.lineId);
        const amount=BigInt(post.amountMinor);
        if (post.earnedAt<d.deliveredAt || Date.parse(post.earnedAt)>=Date.parse(mandate.periodEndAt))
          reasons.add('UNEARNED_OR_OUT_OF_YEAR_RECOGNITION');
        const checkLine=(lineId:string,canonical:string,value:bigint,when:string,reverses:string|null)=>{
          if (unit.arm!=='CANDIDATE') return;
          const line=lines.get(lineId);
          const pilot=mandate.priceLeakagePilot!, supplier=eligible.get(intervention!)?.supplierCredit;
          const credit=line?.priceLeakageBasis?.supplierCredit;
          if (!line || line.canonicalObjectId!==canonical || line.interventionId!==intervention ||
              (reverses===null && (Boolean(supplier)!==Boolean(credit) || (credit && credit.effectId!==d.effectId))) ||
              line.recognitionClass!==(supplier?'REALIZED_EXPENSE_REDUCTION':'REALIZED_OPERATING_REVENUE') ||
              line.sourceRef.owner!=='FINANCIAL_SOURCE' || line.costCategory!==null ||
              line.priceLeakageBasis?.kind!==(reverses===null?'POSTING':'REVERSAL') ||
              economicHash(line.priceLeakageBasis.destinationRef)!==economicHash(pilot.ledgerDestinationRef) ||
              Date.parse(line.periodCloseAt)<Date.parse(line.accrualAt) ||
              Date.parse(line.periodCloseAt)>=Date.parse(plan.tailEndExclusiveAt) ||
              (reverses===null ? line.accrualAt!==when :
                (line.accrualAt<post.earnedAt || Date.parse(line.accrualAt)>=Date.parse(mandate.periodEndAt) ||
                 line.accrualAt>when || line.periodCloseAt<when)) || line.reportingEntityId!==unit.entityId || line.currency!==unit.currency ||
              line.priceLeakageBasis?.reversesLineId!==reverses || exactMinor(line.amount.lower)!==value ||
              exactMinor(line.amount.upper)!==value) reasons.add('CONTROLLER_POSTING_UNBOUND');
          lines.delete(lineId);
        };
        checkLine(post.lineId,post.canonicalId,amount,post.earnedAt,null);
        recognized=amount;
        if (post.collectionId!==null) {
          collectedAt=matchPayment(entries,post.collectionId,amount,post.earnedAt);
          if (!collectedAt) reasons.add('COLLECTION_UNPROVEN');
          else paid+=amount;
        } else if (!post.reversal) reasons.add('COLLECTION_UNPROVEN');
        const reversal=post.reversal;
        if (reversal) {
          claim('journal',reversal.canonicalId); claim('line',reversal.lineId);
          if (reversal.correctedAt<(collectedAt ?? post.earnedAt) || reversal.correctedAt>=plan.tailEndExclusiveAt ||
              Boolean(collectedAt)!==Boolean(reversal.refundId)) reasons.add('REVERSAL_UNRESOLVED');
          checkLine(reversal.lineId,reversal.canonicalId,-amount,reversal.correctedAt,post.lineId);
          if (reversal.refundId) {
            refundedAt=matchPayment(entries,reversal.refundId,-amount,reversal.correctedAt);
            if (!refundedAt) reasons.add('REVERSAL_UNRESOLVED');
            else paid-=amount;
          }
          recognized=0n;
        }
      }
    }
    net+=recognized;
    for (const cost of unit.costs) {
      claim('journal',cost.canonicalId);
      const amount=BigInt(cost.amountMinor);
      if (cost.incurredAt<accounts[unit.arm].finance.from || cost.incurredAt>=plan.tailEndExclusiveAt)
        reasons.add('CHARGE_OUTSIDE_TAIL');
      net-=amount;
      if (unit.arm==='CANDIDATE') {
        const known=expenses.get(cost.canonicalId);
        if (!known || (known.displacedUnitId ?? null)!==cost.displacedUnitId || known.chargeMinor!==cost.amountMinor || known.incurredAt!==cost.incurredAt ||
            (known.caseId!==null && known.caseId!==intervention) || known.payments.length!==Number(Boolean(cost.paymentId)) ||
            (cost.paymentId && (known.payments[0]?.eventId!==cost.paymentId || known.payments[0]?.amountMinor!==cost.amountMinor)))
          reasons.add('ORIGINAL_COST_ALLOCATION_MISMATCH');
        expenses.delete(cost.canonicalId);
      }
      if (cost.kind==='OPPORTUNITY') {
        if (cost.paymentId || !cost.displacedUnitId || expected.has(cost.displacedUnitId)) reasons.add('DISPLACEMENT_UNPROVEN');
        else claim('displaced',cost.displacedUnitId);
      } else if (cost.displacedUnitId || !matchPayment(entries,cost.paymentId,-amount,cost.incurredAt)) {
        unpaid+=amount;
        reasons.add('UNPAID_OR_MISSING_COST');
      } else paid-=amount;
    }
    contingent+=BigInt(unit.liabilityMinor);
    if (unit.liabilityMinor!=='0' || unit.disposition==='UNFINISHED') reasons.add('LIABILITY_OR_EXPOSURE_OPEN');
    if (net<0n) losers.push(unit.unitId);
    profit[unit.arm]+=net;
    cash[unit.arm]+=paid;
    history.push({unitId:unit.unitId,arm:unit.arm,workId:original ? original.workId : null,
      disposition:unit.disposition,receiptDigest:unit.receiptDigest,delivery:d,recognizedMinor:String(recognized),
      costs:unit.costs,netMinor:String(net),cashMinor:String(paid),collectedAt,refundedAt,liabilityMinor:unit.liabilityMinor});
  }
  if (lines.size || expenses.size || Object.values(traces).some(trace=>trace.entries.size))
    reasons.add('UNASSIGNED_JOURNAL_OR_BANK_MOVEMENT');
  const candidate=profit.CANDIDATE-profit.NO_PRODUCT, v5=profit.V5-profit.NO_PRODUCT;
  const lower=candidate-BigInt(finding.candidateProfitErrorMinor), upper=v5+BigInt(finding.v5ProfitErrorMinor);
  const cashLower=cash.CANDIDATE-cash.NO_PRODUCT-BigInt(finding.candidateCashErrorMinor);
  const cashUpper=cash.V5-cash.NO_PRODUCT+BigInt(finding.v5CashErrorMinor);
  if (v5-BigInt(finding.v5ProfitErrorMinor)<100_000_000_000_000n ||
      cash.V5-cash.NO_PRODUCT-BigInt(finding.v5CashErrorMinor)<=0n) reasons.add('POSITIVE_QUALIFIED_V5_NOT_ESTABLISHED');
  if (candidate>BigInt(input.approvedCeilingMinor)) reasons.add('OBSERVATION_EXCEEDS_INDEPENDENT_CEILING');
  const required=max(fixedMinimum,100n*upper);
  const adverse:string[]=[];
  if (lower<required) adverse.push('FIRST_YEAR_PROFIT_THRESHOLD_MISSED');
  if (cashLower<=0n || cashLower<100n*cashUpper) adverse.push('FIXED_TAIL_CASH_THRESHOLD_MISSED');
  return {reasons:[...reasons],adverse,unpaidMinor:String(unpaid),openLiabilityMinor:String(contingent),
    measurement:reasons.size ? null : {candidateLowerMinor:String(lower),v5UpperMinor:String(upper),
      candidateCashLowerMinor:String(cashLower),v5CashUpperMinor:String(cashUpper),
      profitRequiredMinor:String(required),cashRequiredMinor:String(100n*cashUpper),
      losers,history,uncertainty:finding}};
}

// A one-year, common-equity sensitivity, not an update to the mark, the LP
// statement or the operating book. Dates and nominal cash remain separate.
const sale = z.object({enterpriseMinor:positive,debtMinor:money,saleCostsMinor:money}).strict();
export const exitPlan = z.object({
  decisionId:id,entityId:id,currency:z.literal('USD'),embeddedOrigin:id,asOf:at,expiresAt:at,
  nextCloseAt:at,tailEndExclusiveAt:at,approvedMarkRef:id,lpStatementRef:id,
  executableBid:z.boolean(),conflictCleared:z.boolean(),sell:sale,hold:sale,
  newCapitalMinor:money,hurdleBps:positive,
  alternative:z.object({assetId:id,capitalMinor:positive,yearEndNetMinor:money,available:z.boolean()}).strict(),
  interests:z.array(z.object({vehicleId:id,kind:z.enum(['FUND','CO_INVEST']),
    shareBps:positive,capitalMinor:money,feeMinor:money}).strict()).min(1).max(128),
}).strict();
const deficiency = z.object({decisionId:id,entityId:id,obligationId:id,knownAt:at,
  amountMinor:positive,route:z.enum(['NORMALIZED_DEBT','WORKING_CAPITAL'])}).strict();
const closingBook = z.object({
  decisionId:id,entityId:id,currency:z.literal('USD'),saleId:id,bookedAt:at,throughExclusive:at,
  actual:sale,adjustmentId:id.nullable(),workingCapitalMinor:money,
  entries:z.array(z.object({vehicleId:id,journalId:id,netMinor:money,openLiabilityMinor:money}).strict()).max(128),
}).strict();
const depositBook = z.object({
  saleId:id,currency:z.literal('USD'),throughExclusive:at,
  contributions:z.array(z.object({vehicleId:id,bankEntryId:id,at,amountMinor:positive}).strict()).max(128),
  deposits:z.array(z.object({vehicleId:id,journalId:id,bankEntryId:id,at,amountMinor:positive}).strict()).max(128),
}).strict();

const proceeds=(s:z.infer<typeof sale>)=>BigInt(s.enterpriseMinor)-BigInt(s.debtMinor)-BigInt(s.saleCostsMinor);
const bps=10_000n;
const ceilRatio=(n:bigint,d:bigint)=>(n+d-1n)/d;

// Inputs to this private projection are separate owner cuts. Matching them
// does not attest to their authenticity or entitle a viewer to another vehicle.
type ExitDelivery={posting:Pick<NonNullable<NonNullable<Unit['delivery']>['posting']>,'canonicalId'|'reversal'>|null};
export function reviewExit(origin:{entityId:string;opportunityId:string;tailEndExclusiveAt:string;history:{delivery:ExitDelivery|null}}, decision:unknown,
    corrections:unknown, asOf:string, controller:unknown=null, treasury:unknown=null) {
  const p=exitPlan.parse(decision), adjustment=z.array(deficiency).max(1).parse(corrections)[0];
  const anniversary=new Date(p.asOf);
  anniversary.setUTCFullYear(anniversary.getUTCFullYear()+1);
  const now=proceeds(p.sell), later=proceeds(p.hold), newCapital=BigInt(p.newCapitalMinor);
  const invested=now+newCapital, rate=bps+BigInt(p.hurdleBps);
  const posting=origin.history.delivery?.posting;
  const alt=p.alternative;
  if (!at.safeParse(asOf).success || asOf<p.asOf || p.expiresAt<=p.asOf || p.expiresAt>p.nextCloseAt ||
      p.nextCloseAt!==anniversary.toISOString() || p.tailEndExclusiveAt<=p.nextCloseAt ||
      !posting || posting.reversal || origin.tailEndExclusiveAt>p.asOf ||
      p.entityId!==origin.entityId || p.embeddedOrigin!==origin.opportunityId ||
      alt.assetId===p.entityId || BigInt(alt.capitalMinor)!==invested || now<0n ||
      !unique([p.entityId,...p.interests.map(i=>i.vehicleId)]) ||
      p.interests.reduce((s,i)=>s+BigInt(i.shareBps),0n)!==bps ||
      p.interests.reduce((s,i)=>s+BigInt(i.capitalMinor),0n)!==newCapital ||
      (adjustment && (adjustment.entityId!==p.entityId || adjustment.decisionId!==p.decisionId ||
        adjustment.knownAt>asOf || adjustment.knownAt<p.asOf || adjustment.obligationId===p.embeddedOrigin))) return null;
  const deficiencyMinor=BigInt(adjustment?.amountMinor ?? '0');
  const corrected=later-deficiencyMinor;
  const fees=p.interests.reduce((s,i)=>s+BigInt(i.feeMinor),0n);
  const net=corrected-fees;
  if (net<0n) return null;
  const required=ceilRatio(invested*rate,bps)+fees;
  const holdPV=(net*bps+rate/2n)/rate-newCapital;
  const reopen=!p.executableBid || !p.conflictCleared || asOf>=p.expiresAt;
  const alternative=BigInt(alt.yearEndNetMinor);
  const hurdle=invested*rate;
  const best=alt.available && alternative>net && alternative*bps>hurdle ? 'REINVEST' :
    net*bps===hurdle || (alt.available && alternative*bps===max(hurdle,net*bps)) ? 'TIE' :
    net*bps>hurdle ? 'HOLD' : 'SELL';
  const interests=[];
  for (const interest of p.interests) {
    const share=BigInt(interest.shareBps);
    const sell=now*share/bps, hold=corrected*share/bps-BigInt(interest.feeMinor);
    if (hold<0n || now*share%bps || corrected*share%bps) return null;
    interests.push({...interest,sellMinor:String(sell),holdMinor:String(hold),
      holdClearsHurdle:hold*bps>=(sell+BigInt(interest.capitalMinor))*rate});
  }
  const divergent=new Set(interests.map(i=>i.holdClearsHurdle)).size>1;
  const comparison={decisionId:p.decisionId,asOf,originalAsOf:p.asOf,expiresAt:p.expiresAt,
    interests,choice:reopen || divergent?'REOPEN':best,originalHoldMinor:String(later),sellMinor:String(now),
    holdMinor:String(corrected),holdPresentMinor:String(holdPV),sellAdvantageMinor:String(now-holdPV),
    requiredProceedsMinor:String(required),requiredEnterpriseMinor:String(required+BigInt(p.hold.debtMinor)+
      BigInt(p.hold.saleCostsMinor)+deficiencyMinor),correction:adjustment ?? null,
    alternativeId:alt.assetId,alternativeAvailable:alt.available,alternativeNetMinor:alt.yearEndNetMinor,
    markReviewRef:p.approvedMarkRef,lpReviewRef:p.lpStatementRef,executionAuthorityGranted:false,
    additionalOperatingCreditMinor:'0',recognizedProfit:null};
  const pending={...comparison,collections:null};
  if (!controller || !treasury || asOf<p.tailEndExclusiveAt) return pending;
  const book=closingBook.parse(controller), bank=depositBook.parse(treasury);
  const workingCapital=adjustment?.route==='WORKING_CAPITAL'?deficiencyMinor:0n;
  const total=proceeds(book.actual)-workingCapital;
  if (book.decisionId!==p.decisionId || book.entityId!==p.entityId || book.saleId!==bank.saleId ||
      book.bookedAt!==p.nextCloseAt || book.throughExclusive!==p.tailEndExclusiveAt ||
      bank.throughExclusive!==book.throughExclusive || book.adjustmentId!==(adjustment?.obligationId ?? null) ||
      BigInt(book.workingCapitalMinor)!==workingCapital || total<0n ||
      BigInt(book.actual.debtMinor)!==BigInt(p.hold.debtMinor)+deficiencyMinor-workingCapital ||
      book.entries.length!==p.interests.length || bank.deposits.length!==p.interests.length ||
      bank.contributions.length!==p.interests.filter(i=>i.capitalMinor!=='0').length ||
      !unique([posting.canonicalId,...book.entries.map(e=>e.journalId)]) ||
      !unique([...bank.contributions,...bank.deposits].map(e=>e.bankEntryId))) return pending;
  const collections=[];
  for (const interest of p.interests) {
    const ledger=book.entries.find(e=>e.vehicleId===interest.vehicleId);
    const capital=bank.contributions.find(e=>e.vehicleId===interest.vehicleId);
    if (interest.capitalMinor!=='0' && (!capital || capital.at!==p.asOf ||
        capital.amountMinor!==interest.capitalMinor)) return pending;
    const cash=bank.deposits.find(e=>e.vehicleId===interest.vehicleId);
    const allocation=total*BigInt(interest.shareBps);
    if (!ledger || !cash || ledger.journalId!==cash.journalId || ledger.openLiabilityMinor!=='0' ||
        cash.at<book.bookedAt || cash.at>=book.throughExclusive || allocation%bps!==0n ||
        allocation/bps-BigInt(interest.feeMinor)!==BigInt(ledger.netMinor) || ledger.netMinor!==cash.amountMinor)
      return pending;
    collections.push({...interest,...cash,bookedAt:book.bookedAt,saleId:book.saleId,capital,
      netOfNewCapitalMinor:String(BigInt(cash.amountMinor)-BigInt(interest.capitalMinor))});
  }
  return {...comparison,collections};
}

// Diagnostic only. The capacity campaign is independent of the economics
// screen; its absence must never be treated as zero latency or a win.
const serviceCut=z.object({
  ledgerDigest:hash,reviewPolicyDigest:hash,capacityMinutes:positive,untilExclusive:at,
  records:z.array(z.object({receiptDigest:hash,verifiedAt:at,readyAt:at.nullable(),
    journalId:id.nullable(),reviewRef:id.nullable()}).strict()).max(2048),
}).strict();
export function compareFinanceService(measurement:ReturnType<typeof reconcileRealizations>['measurement'],
    candidate:unknown,control:unknown) {
  const c=serviceCut.safeParse(candidate), x=serviceCut.safeParse(control);
  if (!measurement || !c.success || !x.success || c.data.capacityMinutes!==x.data.capacityMinutes ||
      c.data.reviewPolicyDigest!==x.data.reviewPolicyDigest || c.data.untilExclusive!==x.data.untilExclusive ||
      !unique([...c.data.records,...x.data.records].flatMap(r=>r.reviewRef?[r.reviewRef]:[]))) return null;
  const history=measurement.history;
  function profile(cut:z.infer<typeof serviceCut>,arm:'V5'|'CANDIDATE') {
    const eligible=history.filter(h=>h.arm===arm && h.delivery);
    const observed=new Map(cut.records.map(r=>[r.receiptDigest,r]));
    if (!eligible.length || eligible.length!==cut.records.length || observed.size!==eligible.length ||
        cut.ledgerDigest!==measurement!.uncertainty.ledgerDigest) return null;
    const elapsed:number[]=[];
    let reconciled=0;
    for (const h of eligible) {
      const r=observed.get(h.receiptDigest), d=h.delivery!, posting=d.posting;
      if (!r || r.verifiedAt!==d.deliveredAt || r.verifiedAt>=cut.untilExclusive) return null;
      if (!r.readyAt) {
        if (r.journalId || r.reviewRef) return null;
        continue;
      }
      if (!posting || r.journalId!==posting.canonicalId || !r.reviewRef ||
          r.readyAt<(posting.reversal?.correctedAt ?? posting.earnedAt) || r.readyAt>=cut.untilExclusive) return null;
      elapsed.push(Date.parse(r.readyAt)-Date.parse(r.verifiedAt));
      reconciled++;
    }
    elapsed.sort((a,b)=>a-b);
    return {eligible:eligible.length,reconciled,pending:eligible.length-reconciled,
      p95Ms:elapsed[Math.ceil(eligible.length*0.95)-1] ?? null};
  }
  const trial=profile(c.data,'CANDIDATE'), baseline=profile(x.data,'V5');
  if (!trial || !baseline) return null;
  return {trial,baseline,capacityMinutes:c.data.capacityMinutes,
    receipts100x:baseline.reconciled>0 && trial.reconciled>=100*baseline.reconciled,
    latency100x:!!baseline.p95Ms && trial.p95Ms!==null && BigInt(trial.p95Ms)*100n<=BigInt(baseline.p95Ms),
    qualification:'DIAGNOSTIC_ONLY_REQUIRES_INDEPENDENT_CAMPAIGN'};
}
