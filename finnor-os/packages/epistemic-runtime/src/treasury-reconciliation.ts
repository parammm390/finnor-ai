import { z } from 'zod';
import { economicHash } from './economic-attribution';
import { fieldMoney as amount, fieldId as id } from './field-programme-evidence';

// Local read adapter for a reviewed supplier offer. Original owner evidence is
// always an independent argument. A proposal cannot supply any opening balance.
const tick = z.number().int().nonnegative().safe();
const calendar = z.tuple([tick, tick, tick, tick, tick]);
const terms = z.object({
  id, termRef: id, availableAt: tick, bindingUntil: tick, enforceable: z.boolean(),
  routes: z.enum(['both','one']), upfront: amount, deferred: amount,
  obligation: z.enum(['NONE','FIXED','ONLY_AGAINST_IRREVOCABLE_COLLECTION']),
}).strict();
const facts = z.object({
  tenantId:id, workId:id, principalId:id, entityId:id, originalDeadline:tick,
  evidence:id, rights:id, revision:id, currency:z.literal('USD'), dates:calendar,
  opening:amount, prior:amount, floor:amount, amendment:amount, collection:amount, lossLimit:amount,
  answer:z.object({ref:id, recipient:id, availableAt:tick, expiresAt:tick, allowed:z.boolean(),
    route:z.enum(['A','B']),fee:amount}).strict().nullable(),
  offers:z.array(terms).min(1).max(32),
}).strict();

export function replayTreasuryOffers(basis:unknown, asOf:number) {
  const parsed = facts.safeParse(basis);
  if (!parsed.success) return {status:'UNSUPPORTED' as const};
  const b = parsed.data, [start,early,due,late,end] = b.dates;
  if (!(start < early && early < due && due < late && late < end) || b.collection === '0' ||
      b.offers.some(o => (o.deferred === '0') !== (o.obligation === 'NONE')) ||
      new Set(b.offers.map(o=>o.id)).size !== b.offers.length ||
      new Set(b.offers.map(o=>o.termRef)).size !== b.offers.length) return {status:'UNSUPPORTED' as const};
  if (!Number.isSafeInteger(asOf) || asOf < start || asOf >= Math.min(early,b.originalDeadline))
    return {status:'UNRESOLVED' as const};
  const alternatives = b.offers.map(o => {
    const exclusions:string[] = [], answer=b.answer;
    if (!o.enforceable || o.availableAt > start || o.bindingUntil <= end) exclusions.push('TERM_UNAVAILABLE');
    if (o.routes === 'one' && (!answer?.allowed || answer.recipient !== b.principalId ||
        answer.availableAt > start || answer.expiresAt <= asOf)) exclusions.push('NO_AUTHORIZED_EARLY_ANSWER');
    const debit = BigInt(b.amendment) + BigInt(o.upfront) + BigInt(o.routes === 'one' ? answer?.fee ?? '0' : '0');
    const installment = BigInt(o.deferred), contingent = o.obligation === 'ONLY_AGAINST_IRREVOCABLE_COLLECTION';
    if (contingent && installment > BigInt(b.collection)) exclusions.push('COLLECTION_CANNOT_FUND_TERM');
    const scenarios = (['early','late','absent'] as const).map(event => {
      const receiptDate = event === 'early' ? early : event === 'late' ? late : null;
      const payableDate = contingent ? receiptDate : o.obligation === 'FIXED' ? due : null;
      const opening = BigInt(b.opening)-BigInt(b.prior);
      const dates = b.dates.map(date => {
        const received = receiptDate !== null && date >= receiptDate ? BigInt(b.collection) : 0n;
        const paid = payableDate !== null && date >= payableDate ? installment : 0n;
        const balance = opening-debit+received-paid;
        return {date, balance:String(balance), headroom:String(balance-BigInt(b.floor)),
          unconditionalDue:String(o.obligation === 'FIXED' ? installment-paid : 0n),
          contingentOutstanding:String(contingent ? installment-paid : 0n)};
      });
      const worst = dates.reduce((x,y)=>BigInt(x.balance) <= BigInt(y.balance) ? x : y);
      const loss = opening-BigInt(b.amendment)-BigInt(dates.at(-1)!.balance);
      return {event,dates,loss:String(loss),worst:worst.balance,binding:worst.date,
        firstBreach:dates.find(d=>BigInt(d.headroom)<0n)?.date ?? null};
    });
    if (scenarios.some(s=>s.firstBreach !== null)) exclusions.push('DATED_CASH_FLOOR');
    if (scenarios.some(s=>BigInt(s.loss)>BigInt(b.lossLimit))) exclusions.push('INVESTMENT_LOSS_LIMIT');
    return {id:o.id, termRef:o.termRef, exclusions, scenarios,
      worst:scenarios.reduce((x,y)=>BigInt(x.worst)<=BigInt(y.worst)?x:y).worst};
  });
  return {status:'REPLAYED' as const,basisDigest:economicHash(b),alternatives,
    executionAuthorityGranted:false, recognizedProfit:null, collectedCash:null};
}
