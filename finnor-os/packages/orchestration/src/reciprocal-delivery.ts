import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import { sha256 } from "../../planning/src/canonical";
import type { ProductionReview } from "../../shared-types/src/production-comparison";
import { internalParty } from "./delivery-settlement";
import { decimal, fixed } from "./mandate-intake";
import { nextOperatingCut, type Operations } from "./strategy-operations";

type Order = Operations["orders"][number];
type Exchange = NonNullable<ProductionReview["exchange"]>;
type Schedule = { net: bigint; outlay: bigint; pending?: string; needs: Map<string,number>;
  jobs: (Order | Operations["batches"][number])[] };
const min = (a: bigint, b: bigint) => a < b ? a : b;
const max = (a: bigint, b: bigint) => a > b ? a : b;

// Refusal on a principal blocks every alias. Never use an unidentified
// party to get around it. Conflicting terms have no unique clearing basis.
function discussion(data: Operations, id: string, now: number) {
  const term = data.terms.find(t => t.id === id);
  if (term?.status !== "open") return null;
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

export function compareExchange<P extends Schedule>(mandate: AcceptedMandate, data: Operations, plans: P[],
  describe: (plan: P) => Exchange["schedule"], now: number, cash: bigint, ceiling: bigint,
  rival: bigint, limit: number, fallback?: { outlay: bigint; firstUse: string | null }) {
  let visited = 0, exchange: Exchange | undefined, best = rival;
  const until = nextOperatingCut(data, now);
  let choices: Substitute[] = [];
  for (const p of plans) {
    if (p.pending || p.outlay <= cash || p.net <= rival) continue;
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
        if (gross > ceiling || cashNeeded > cash || net <= rival) continue;
        const failed = rival - downside;
        const score = screen ? failed + (net - failed) * BigInt(screen.passBps) / 10000n : net;
        if (score <= rival || score < best) continue;
        const orders = used.map(x => x.o.id);
        const option = { orders, offset: decimal(offset), payable: decimal(payable),
          ...(legs.length && { directPayment: { legs, total: decimal(paid), discount: decimal(discount),
            ownPayment: decimal(payable - paid) } }),
          cash: decimal(cashNeeded), remaining: decimal(cash - cashNeeded) };
        if (score > best || localNet !== net) { tied = []; localNet = net; }
        if (quote) tied.push(option);
        if (exchange && score === best && (net < fixed(exchange.conditionalNet) ||
            (net === fixed(exchange.conditionalNet) && (used.length > exchange.orders.length ||
              (used.length === exchange.orders.length && cashNeeded >= fixed(exchange.cash)))))) continue;
        best = score;
        choices = tied;
        const lots = used.map(({ o }) => ({ order:o.id, sku:o.sku, units:o.units, by:o.ship, face:o.proceeds }));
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

export function exchangeReview(x: Exchange) {
  const advantage = decimal(fixed(x.diligence?.expectedNet ?? x.conditionalNet) - fixed(x.versus));
  if (x.stage === "check") return "Unpriced. Spend nothing. Use existing records only to check common title, " +
    "invoice limits, the eligible debit, inspection cost and minimum cash on " + x.term + ". Keep the funded plan.";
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
