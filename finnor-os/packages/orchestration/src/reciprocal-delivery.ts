import type { StrategyProposal } from "../../shared-types/src/mission-ports";
import { nonpositiveContribution } from "./mission-allocation";
import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import { sha256 } from "../../planning/src/canonical";
import type { ProductionReview } from "../../shared-types/src/production-comparison";
import { internalParty } from "./delivery-settlement";
import { decimal, fixed } from "./mandate-intake";
import { nextOperatingCut, type Operations } from "./strategy-operations";

type Order = Operations["orders"][number];
// One receivable covers the whole order, including every additional item.
function invoiceLot(o: Order) {
  return { order:o.id, sku:o.sku, units:o.units, by:o.ship, face:o.proceeds,
    ...(o.additional && { additional:o.additional }) };
}

type Exchange = NonNullable<ProductionReview["exchange"]>;
type Schedule = { net: bigint; outlay: bigint; pending?: string; needs: Map<string,number>;
  jobs: (Order | Operations["batches"][number])[] };
const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;

// Refusal on a principal blocks every alias. Never use an unidentified
// party to get around it. Conflicting terms have no unique clearing basis.
function discussion(data: Operations, id: string, now: number) {
  const term = data.terms.find(t => t.id === id);
  if (term?.status !== "open" ||
      data.checks?.some(c => c.target === "exchange" && c.id === id && c.status !== "met")) return null;
  const limit = term.dealing;
  if (!limit) return data.terms.some(t => t.dealing) ? null : undefined;
  if (limit.status === "refused" || Date.parse(limit.until) <= now || limit.inspector.toLowerCase() === limit.party.toLowerCase() ||
      data.terms.some(t => t.id !== id && t.dealing?.party.toLowerCase() === limit.party.toLowerCase())) return null;
  return limit;
}

type Indicative = NonNullable<ReturnType<typeof discussion>>;
type Substitute = NonNullable<Exchange["substitutes"]>[number];

// Other buyers can fund the supplier, but only by a separately priced,
// irrevocable instruction against inspected goods. The buyer cannot also
// be the inspector or supplier. No loan, second collection or future sale.
function direct(mandate: AcceptedMandate, o: Order, quote: Indicative | undefined, data: Operations, now: number, at: number) {
  const a = o.advance;
  if (!a || !quote?.acceptsDirectPayment || internalParty(mandate.basis,a.buyer) ||
      a.payee !== quote.party || a.inspector !== quote.inspector ||
      Date.parse(a.until) <= now || Date.parse(a.readyAt) < Date.parse(o.ship) || Date.parse(a.readyAt) > at ||
      fixed(a.discount) >= fixed(o.proceeds) || a.buyer.toLowerCase() === a.inspector.toLowerCase() ||
      data.terms.some(t => t.dealing?.party.toLowerCase() === a.buyer.toLowerCase())) return;
  const t = data.terms.find(t => t.id === o.term);
  if (t?.status !== "open" || t.dealing || t.diligence || Date.parse(t.expires) <= at) return;
  return { order: o.id, buyer: a.buyer, readyAt: a.readyAt, discount: a.discount,
    amount: decimal(fixed(o.proceeds) - fixed(a.discount)) };
}

// Before a refusal, an inspector can exclude one instrument from consideration.
// Keep a witness for each removal, all at the same net on the same schedule.
// These are alternative terms in a single discussion, never cumulative rights.
function substitutes(primary: Exchange, tied: Substitute[]) {
  const alternatives = new Set<Substitute>();
  for (const order of primary.orders) {
    let best: Substitute | undefined;
    for (const option of tied) {
      // Only replace title, never the agreed concession or the gross
      // ceiling. A different payer needs its own complete instructions.
      if (option.orders.includes(order) || option.directPayment?.discount !== primary.directPayment?.discount) continue;
      if (!best || option.orders.length < best.orders.length ||
          (option.orders.length === best.orders.length && fixed(option.cash) < fixed(best.cash))) best = option;
    }
    if (best) alternatives.add(best);
  }
  return alternatives.size ? [...alternatives] : undefined;
}

type Release = NonNullable<Exchange["releases"]>[number];
type Part = { at: string; terms: Release; quote: Indicative; cost: bigint;
  discount: bigint; credit: bigint; invoices: Order[] };

// Keep the claims that help but cannot fund this schedule alone. A path
// takes at most one set per run. Do not assume that partial acceptance
// preserves the cash limit or that two uncertain checks are independent.
function compatible(parts: Part[], more: Part) {
  const keys = (v: Part) => [v.terms.party, ...v.terms.directPayment?.legs.map(l=>l.buyer) ?? []]
    .map(s=>s.toLowerCase());
  const buyers = keys(more);
  // Independent bilateral set-offs can mature on different dates if
  // every claim can be in custody before the first exchange. A buyer's
  // payment instruction cannot stand in for that continuing custody.
  const at = Date.parse(more.at);
  if (parts.some(p => Date.parse(p.at) !== at)) {
    const first = Math.min(at, ...parts.map(p => Date.parse(p.at)));
    if ([...parts,more].some(p => p.terms.directPayment ||
        p.invoices.some(o => Date.parse(o.ship) >= first))) return false;
  }
  return parts.every(p =>
    !p.invoices.some(a => more.invoices.some(b => a.id === b.id)) &&
    !buyers.includes(p.terms.inspector.toLowerCase()) && !keys(p).includes(more.terms.inspector.toLowerCase()) &&
    !keys(p).some(k=>buyers.includes(k)));
}

export function compareExchange<P extends Schedule>(mandate: AcceptedMandate, data: Operations, plans: P[],
  describe: (plan: P) => Exchange["schedule"], now: number, cash: bigint, ceiling: bigint,
  rival: bigint, limit: number, fallback?: { outlay: bigint; firstUse: string | null }) {
  let visited = 0, exchange: Exchange | undefined, best = rival;
  const until = nextOperatingCut(data, now);
  let choices: Substitute[] = [];
  for (const p of plans) {
    if (p.pending || p.outlay <= cash || p.net <= rival) continue;
    const groups: Part[][] = [];
    for (const run of p.jobs) {
      if ("ship" in run) continue;
      const quote = discussion(data, run.term, now);
      if (quote === null || (quote && (quote.batch !== run.id || internalParty(mandate.basis,quote.party) ||
          internalParty(mandate.basis,quote.inspector)))) continue;
      const term = data.terms.find(t => t.id === run.term)!;
      const screen = term.diligence;
      const check = fixed(screen?.cost ?? "0"), downside = check + fixed(screen?.failureCost ?? "0");
      const fallbackCash = (fallback?.outlay ?? 0n) + downside;
      // A paid investigation must finish before the first irreversible use
      // in either branch. Withheld terms cannot justify paying to find them.
      if (screen && (!quote || !fallback || !screen.passBps || fallbackCash > cash || fallbackCash > ceiling ||
          Date.parse(screen.by) <= now || Date.parse(screen.by) >= Date.parse(quote.until) ||
          Date.parse(screen.by) >= Date.parse(data.validUntil) ||
          (fallback.firstUse && Date.parse(screen.by) >= Date.parse(fallback.firstUse)) ||
          p.jobs.some(j => Date.parse(screen.by) >= Date.parse("ship" in j ? j.ship : j.start)))) continue;
      const face = min(fixed(run.cost), fixed(run.outlay));
      const debit = quote ? fixed(quote.debit) : face;
      if (debit <= 0n || debit > face) continue;
      const fee = fixed(quote?.inspectionCost ?? "0"), minimum = fixed(quote?.minimumCash ?? "0");
      const at = Date.parse(run.start);
      const eligible = p.jobs.flatMap<{o: Order; leg: ReturnType<typeof direct>}>(o => {
        if (!("ship" in o) || o.encumbered || Date.parse(o.ship) >= at || at >= Date.parse(o.settle) ||
            fixed(o.proceeds) <= 0n) return [];
        if (o.term === run.term) return o.advance ? [] : [{ o, leg: undefined }];
        const leg = direct(mandate,o, quote, data, now, at);
        if (leg && screen && Date.parse(screen.by) >= Date.parse(o.advance!.until)) return [];
        return leg ? [{ o, leg }] : [];
      });
      const group: Part[] = [];
      let tied: Substitute[] = [];
      let localNet: bigint | undefined;
      for (let mask = 1; mask < 2 ** eligible.length; mask++) {
        if (visited >= limit) return { visited, complete: false };
        visited++;
        const used = eligible.filter((_, i) => mask & (1 << i));
        const offset = used.reduce((n,x) => x.leg ? n : n + fixed(x.o.proceeds), 0n);
        if (offset > debit) continue;
        const legs = used.flatMap(x => x.leg ? [x.leg] : []);
        const paid = legs.reduce((n,l) => n + fixed(l.amount), 0n);
        const discount = legs.reduce((n,l) => n + fixed(l.discount), 0n);
        const premium = max(0n, minimum - (debit - offset));
        const payable = debit - offset + premium;
        if (paid > payable) continue;
        const gross = p.outlay + fee + premium + check, cashNeeded = gross - offset - paid;
        const net = p.net - fee - premium - check - discount;
        if (gross > ceiling || net <= rival) continue;
        const orders = used.map(x => x.o.id);
        const funding = legs.length ? {directPayment:{legs,total:decimal(paid),discount:decimal(discount),
          ownPayment:decimal(payable-paid)}} : {};
        if (quote && !screen && offset + paid > fee + premium) {
          group.push({at:run.start,quote,invoices:used.map(u=>u.o),discount,credit:offset+paid,cost:fee+premium,
            terms:{term:run.term,batch:run.id,party:quote.party,inspector:quote.inspector,orders,
              face:decimal(debit),offset:decimal(offset),payable:decimal(payable),fee:decimal(fee),premium:decimal(premium),...funding}});
        }
        if (cashNeeded > cash) continue;
        const failed = rival - downside;
        const score = screen ? failed + (net - failed) * BigInt(screen.passBps) / 10000n : net;
        if (score <= rival || score < best) continue;
        const option = { orders, offset: decimal(offset), payable: decimal(payable), ...funding,
          cash: decimal(cashNeeded), remaining: decimal(cash - cashNeeded) };
        if (score > best || localNet !== net) { tied = []; localNet = net; }
        if (quote) tied.push(option);
        if (exchange && score === best && (net < fixed(exchange.conditionalNet) ||
            (net === fixed(exchange.conditionalNet) && (used.length > exchange.orders.length ||
              (used.length === exchange.orders.length && cashNeeded >= fixed(exchange.cash)))))) continue;
        best = score;
        choices = tied;
        const lots = used.map(({ o }) => invoiceLot(o));
        const maxExtra = min(cash - cashNeeded, ceiling - gross);
        const digest = sha256({ mandate, versions:data.versions, term:run.term, quote:quote ?? null,
          jobs:p.jobs, lots, at:run.start, until, payable:option.payable, fee:decimal(fee),
          ...(screen && { screen }) }).slice(7);
        exchange = {
          digest, ...option,
          stage: quote ? "draft" : "check", term: run.term, batch: run.id, at: run.start, until,
          ...(quote && { party: quote.party, inspector: quote.inspector }),
          face: decimal(debit), gross: decimal(gross), premium: decimal(premium), fee: decimal(fee),
          ...(screen && { diligence: { ...screen, onFailure: decimal(failed),
            fallbackCash: decimal(fallbackCash), expectedNet: decimal(score) } }),
          maxExtra: decimal(maxExtra), conditionalNet: decimal(net), versus: decimal(rival),
          lots, schedule: describe(p), requiredStock: [...p.needs].map(([sku,units]) => ({ sku,units })),
        };
      }
      if (group.length) groups.push(group);
    }
    // Explore only combinations still capable of improving the incumbent.
    // Every attempted extension consumes the original shared node budget.
    function extend(next: number, path: Part[], gross: bigint, needed: bigint, net: bigint): boolean {
      for (let i=next; i<groups.length; i++) for (const part of groups[i]!) {
        if (visited >= limit) return false;
        visited++;
        const total = gross + part.cost, due = needed + part.cost - part.credit;
        const gain = net - part.cost - part.discount;
        if (total > ceiling || gain <= best || !compatible(path,part)) continue;
        const all = [...path,part];
        if (due > cash) {
          if (!extend(i+1,all,total,due,gain)) return false;
          continue;
        }
        const dated = all.some(v=>Date.parse(v.at) !== Date.parse(all[0]!.at));
        if (dated) all.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
        const first = all[0]!, releases = all.map(v=>dated ? {...v.terms,at:v.at} : v.terms);
        const sum = (k:"face"|"offset"|"payable"|"fee"|"premium") =>
          decimal(releases.reduce((n,item)=>n+fixed(item[k]),0n));
        const lots = all.flatMap(v=>v.invoices.map(invoiceLot));
        const digest = sha256({ mandate,versions:data.versions,jobs:p.jobs,releases,lots,
          quotes:all.map(v=>v.quote),at:first.at,until }).slice(7);
        best = gain;
        choices = [];
        exchange = {digest,stage:"draft",term:first.terms.term,batch:first.terms.batch,at:first.at,until,
          face:sum("face"),offset:sum("offset"),payable:sum("payable"),premium:sum("premium"),fee:sum("fee"),
          gross:decimal(total),cash:decimal(due),remaining:decimal(cash-due),maxExtra:decimal(min(cash-due,ceiling-total)),
          conditionalNet:decimal(gain),versus:decimal(rival),orders:lots.map(l=>l.order),lots,releases,
          schedule:describe(p),requiredStock:[...p.needs].map(([sku,units])=>({sku,units}))};
      }
      return true;
    }
    if (groups.length > 1) {
      for (let i=0; i<groups.length-1; i++) for (const a of groups[i]!) {
        const due = p.outlay + a.cost - a.credit, net = p.net - a.cost - a.discount;
        if (due > cash && net > best && !extend(i+1,[a],p.outlay+a.cost,due,net))
          return { visited, complete: false };
      }
    }
  }
  if (exchange) {
    const other = substitutes(exchange, choices);
    if (other) {
      exchange.substitutes = other;
      // An expense cap on the discussion must be safe on every offered set.
      exchange.maxExtra = decimal(other.reduce((n,a) => min(n,fixed(a.remaining)),fixed(exchange.maxExtra)));
      exchange.digest = sha256({ primary:exchange.digest, alternatives:other }).slice(7);
    }
  }
  return { visited, complete: true, exchange };
}

// Only a challenged proposal has an incumbent. A draft may improve a
// different funded schedule or an idle plan. It never pays down the gap.
export function currentExchange(proposals: StrategyProposal[], now: Date) {
  for (const p of proposals) {
    const review = p.production;
    const offer = review?.exchange;
    if (offer && review?.incumbent && review.complete && !review.contradictedBy &&
        Date.parse(offer.until) > +now && p.objections.every(reason => reason === nonpositiveContribution)) return offer;
  }
}

export function exchangeReview(x: Exchange) {
  const advantage = decimal(fixed(x.diligence?.expectedNet ?? x.conditionalNet) - fixed(x.versus));
  if (x.stage === "check") return "Unpriced. Spend nothing. Use existing records only to check common title, " +
    "invoice limits, the eligible debit, inspection cost and minimum cash on " + x.term + ". Keep the funded plan.";
  if (x.releases?.some(r=>r.at)) return "Review separate dates for " + x.releases.length +
    " suppliers. Require permission and binding terms from every party before dispatch. Hold each invoice in custody before the first exchange." +
    " Require full funding. Verify title and inspection independently at each release. If anyone declines, keep the funded plan.";
  if (x.releases) return "Review simultaneous release across " + x.releases.length +
    " suppliers. Verify every invoice and independent inspection. Require signed terms, separate permission and a single conditional release." +
    " If any party declines, release nothing and retain the funded schedule.";
  const direct = x.directPayment
    ? " Require irrevocable buyer payments of " + x.directPayment.total + " to " + x.party +
      " at release. Our remaining payment is " + x.directPayment.ownPayment + "."
    : " Review simultaneous discharge of " + x.offset + " against " + x.batch + " with " + x.payable + " remaining payable.";
  const alternative = x.substitutes ? " Choose one eligible set before signing. Never combine sets or reopen after refusal." : "";
  const risk = x.diligence ? " Rejection leaves " + x.diligence.onFailure + " net. Check the assumed success rate." : "";
  const message = "Check title and grade with " + x.inspector + " before any transfer." + direct + alternative + risk +
    " Require separate permission and signed terms. Further expense must be below " + advantage + " and fit within " +
    x.maxExtra + " of funding room. Include failed checks. Preserve the funded alternative.";
  return message.length <= 512 ? message : "Check title and grade with " + x.inspector +
    " before any transfer. Confirm every payment, fallback and refusal cost. Require permission and signed terms." + alternative;
}
