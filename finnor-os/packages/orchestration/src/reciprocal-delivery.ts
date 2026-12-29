import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import { sha256 } from "../../planning/src/canonical";
import type { ProductionReview } from "../../shared-types/src/production-comparison";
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

// A conditional exchange of title at the start of ONE run. Goods must
// already be deliverable to neutral custody, and the counterparty must
// still owe the corresponding invoices at that instant. No anticipated
// customer receipt, collateral release or circular self-funding. A missing
// settlement basis can produce a question only, never a funded schedule.
export function compareExchange<P extends Schedule>(mandate: AcceptedMandate, data: Operations, plans: P[],
  describe: (plan: P) => Exchange["schedule"], now: number, cash: bigint, ceiling: bigint,
  rival: bigint, limit: number) {
  let visited = 0, exchange: Exchange | undefined;
  const until = nextOperatingCut(data, now);
  for (const p of plans) {
    if (p.pending || p.outlay <= cash || p.net <= rival) continue;
    for (const run of p.jobs) {
      if ("ship" in run) continue;
      const quote = discussion(data, run.term, now);
      if (quote === null || (quote && quote.batch !== run.id)) continue;
      const face = min(fixed(run.cost), fixed(run.outlay));
      const debit = quote ? fixed(quote.debit) : face;
      if (debit <= 0n || debit > face) continue;
      const fee = fixed(quote?.inspectionCost ?? "0"), minimum = fixed(quote?.minimumCash ?? "0");
      const at = Date.parse(run.start);
      const eligible = p.jobs.filter((j): j is Order => "ship" in j && j.term === run.term &&
        Date.parse(j.ship) < at && at < Date.parse(j.settle) && fixed(j.proceeds) > 0n);
      // The opening balance has to cover every other outlay, even if no
      // further receipts arrive. At equal net, expose the fewest claims
      // to title checks and coordinated release, then conserve cash.
      for (let mask = 1; mask < 2 ** eligible.length; mask++) {
        if (visited === limit) return { visited, complete: false };
        visited++;
        const used = eligible.filter((_, i) => mask & (1 << i));
        const offset = used.reduce((n,o) => n + fixed(o.proceeds),0n);
        if (offset > debit) continue;
        const premium = max(0n, minimum - (debit - offset));
        const gross = p.outlay + fee + premium, cashNeeded = gross - offset;
        const net = p.net - fee - premium;
        if (gross > ceiling || cashNeeded > cash || net <= rival) continue;
        const payable = debit - offset + premium;
        if (exchange) {
          const best = fixed(exchange.conditionalNet), prior = fixed(exchange.cash);
          if (net < best || (net === best && (used.length > exchange.orders.length ||
              (used.length === exchange.orders.length && cashNeeded >= prior)))) continue;
        }
        const maxExtra = min(cash - cashNeeded, ceiling - gross);
        const lots = used.map(o => ({ order:o.id, sku:o.sku, units:o.units, by:o.ship, face:o.proceeds }));
        const digest = sha256({ mandate, versions:data.versions, term:run.term, quote:quote ?? null,
          jobs:p.jobs, lots, at:run.start, until, payable:decimal(payable), fee:decimal(fee) }).slice(7);
        exchange = {
          digest,
          stage: quote ? "draft" : "check", term: run.term, batch: run.id, at: run.start, until,
          ...(quote && { party: quote.party, inspector: quote.inspector }),
          face: decimal(debit), gross: decimal(gross), cash: decimal(cashNeeded), remaining: decimal(cash - cashNeeded),
          offset: decimal(offset), payable: decimal(payable), premium: decimal(premium), fee: decimal(fee),
          maxExtra: decimal(maxExtra), conditionalNet: decimal(net), versus: decimal(rival),
          orders: used.map(o => o.id), lots, schedule: describe(p),
          requiredStock: [...p.needs].map(([sku,units]) => ({ sku,units })),
        };
      }
    }
  }
  return { visited, complete: true, exchange };
}

export function exchangeReview(x: Exchange) {
  const advantage = decimal(fixed(x.conditionalNet) - fixed(x.versus));
  const limit = " Additional expense must be below " + advantage + " and fit within " + x.maxExtra +
    " of funding room. Include failed checks. Preserve the funded alternative.";
  return x.stage === "check"
    ? "Use existing records only. Check common title, invoice limits, the eligible debit, inspection cost and minimum cash on " +
      x.term + ". Test simultaneous release only." + limit
    : "Check title and grade with " + x.inspector + " before any transfer. Review simultaneous discharge of " +
      x.offset + " against " + x.batch + " with " + x.payable + " remaining payable. Require separate permission and signed terms." + limit;
}
