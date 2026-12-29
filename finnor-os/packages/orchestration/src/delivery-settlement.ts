import { z } from "zod";
import { Amount, Instant, type ReportingBasis } from "../../shared-types/src/mandate-v1";
import { fixed } from "./mandate-intake";

const id = z.string().min(1).max(256).refine(value => value.trim() === value);
const units = z.int().positive().max(1_000_000_000);
const amount = Amount.refine(a => !a.startsWith("-"));
const key = { agreement: id, id, at: Instant };
const payment = z.strictObject({ ...key, beneficiary: id, instrument: id, currency: id,
  amount, direction: z.enum(["cleared","returned"]) });
const treasury = z.array(payment).max(256);
const offsetId = z.string().regex(/^[a-f0-9]{64}$/).optional();
const books = z.array(z.strictObject({ ...key, beneficiary: id, instrument: id, currency: id,
  units, amount, offset: amount, offsetId, entries: z.array(payment).max(256), disputed: z.literal(false) })).min(1).max(64);
const survey = z.array(z.strictObject({ ...key, offset: amount, offsetId, released: z.literal(true),
  receipts: z.array(z.strictObject({ id, at: Instant, units, grade: id, rejected: z.int().nonnegative(),
    returned: z.int().nonnegative(), returnedAt: Instant.optional() })).min(1).max(64) })).min(1).max(64);

const unique = (ids: string[]) => new Set(ids).size === ids.length;
const time = Date.parse;
const held = (reason: string, agreement?: string) => ({ released: false, reason, agreement });

// Only readMissionStatement authenticates these three complete populations
// under the same immutable assessment and perimeter. This calculation can
// veto release. It never adds the amounts to income or authorizes a remedy.
export function reconcileDeliveries(basis: ReportingBasis, records: ReadonlyMap<string, unknown>, assessedAt: string) {
  const invoices = books.safeParse(records.get("FINANCIAL_SOURCE"));
  const surveys = survey.safeParse(records.get("INDEPENDENT_VALUER"));
  const bank = treasury.safeParse(records.get("TREASURY_SOURCE"));
  const orders = basis.commitments?.filter(c => c.supply) ?? [];
  const end = time(assessedAt);
  if (!Number.isFinite(end) || !orders.length || !invoices.success || !surveys.success || !bank.success)
    return held("Incomplete independent records");
  const postings = invoices.data.flatMap(i => i.entries);
  if (orders.length !== invoices.data.length || orders.length !== surveys.data.length ||
      postings.length !== bank.data.length || !unique(orders.map(o => o.supply!.agreement)) ||
      !unique(orders.flatMap(o => o.supply!.offsetId ? [o.supply!.offsetId] : [])) ||
      !unique(invoices.data.map(i => i.id)) || !unique(surveys.data.map(i => i.id)) ||
      !unique(surveys.data.flatMap(i => i.receipts.map(r => r.id))) ||
      !unique(postings.map(e => e.id)) || !unique(bank.data.map(e => e.id)))
    return held("Ambiguous coverage or reused evidence");
  const movements = new Map(bank.data.map(e => [e.id, e]));
  for (const order of orders) {
    const d = order.supply!, ref = d.agreement;
    const invoice = invoices.data.find(i => i.agreement === ref);
    const check = surveys.data.find(i => i.agreement === ref);
    const due = time(order.dueAt), first = time(d.effectiveAt);
    if (!invoice || !check || (fixed(d.offset) > 0n) !== !!d.offsetId ||
        invoice.offsetId !== d.offsetId || check.offsetId !== d.offsetId || invoice.currency !== basis.currency || invoice.beneficiary !== d.beneficiary ||
        invoice.instrument !== d.instrument || invoice.units !== d.units || fixed(invoice.offset) !== fixed(d.offset) ||
        fixed(check.offset) !== fixed(d.offset) || fixed(invoice.amount) !== fixed(order.amount) + fixed(d.offset) ||
        time(invoice.at) < first || time(invoice.at) > due || due > end || time(check.at) > end ||
        time(check.at) < time(d.serviceUntil))
      return held("Invoice, date, title or service release differs", ref);
    let usable = 0;
    for (const lot of check.receipts) {
      if (time(lot.at) < first || time(lot.at) > time(d.inspectBy) || lot.rejected !== lot.returned ||
          lot.rejected > lot.units || (lot.grade !== d.grade && lot.rejected !== lot.units) ||
          (lot.returned > 0) !== !!lot.returnedAt ||
          (lot.returnedAt && (time(lot.returnedAt) < time(lot.at) || time(lot.returnedAt) > time(check.at))))
        return held("Unresolved inspection or return", ref);
      usable += lot.units - lot.rejected;
    }
    if (usable !== d.units) return held("Usable delivery differs", ref);
    let paid = 0n, previous = -Infinity;
    for (const entry of invoice.entries) {
      const e = movements.get(entry.id);
      if (!e || entry.agreement !== ref || e.agreement !== ref || e.beneficiary !== d.beneficiary ||
          e.instrument !== d.instrument || e.currency !== basis.currency || entry.currency !== e.currency ||
          entry.instrument !== e.instrument || entry.beneficiary !== e.beneficiary ||
          entry.direction !== e.direction || fixed(entry.amount) !== fixed(e.amount) || fixed(e.amount) <= 0n ||
          time(entry.at) !== time(e.at) || time(e.at) <= previous || time(e.at) < time(invoice.at) || time(e.at) > due)
        return held("Unmatched bank movement or settlement time", ref);
      previous = time(e.at);
      paid += (e.direction === "cleared" ? 1n : -1n) * fixed(e.amount);
      if (paid < 0n || paid > fixed(order.amount)) return held("Interim overpayment or excess reversal", ref);
    }
    if (paid !== fixed(order.amount)) return held("Outstanding balance", ref);
  }
  return { released: true, reason: "Matched independent observations" };
}
