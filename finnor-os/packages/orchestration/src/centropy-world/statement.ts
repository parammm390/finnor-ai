import { z } from "zod";
import { sha256 } from "../../../planning/src/canonical";
import { Instant } from "../../../shared-types/src/mandate-v1";
import { decimal, fixed } from "../mandate-intake";
import type { Origin } from "../../../shared-types/src/mission-evidence";
import type { Raw } from "../mandate-journeys";

// All monetary columns are decimal major units. Each row must name a
// physical case and line, including remittances and subsequent credits.
// A statement can contradict a disposition. It cannot supply one.
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const amount = z.string().regex(/^\d{1,22}(?:\.\d{1,12})?$/);
const key = { caseId: id, process: id };
const line = { ...key, invoiceLineId: id, currency: z.string().regex(/^[A-Z]{3}$/) };
const invoice = z.strictObject({ ...line, billedAt: Instant, amount, unit: id, quantity: amount,
  tax: amount.optional(), cost: amount.optional(), exposure: amount.optional(),
  ownershipBps: z.string().regex(/^\d{1,5}$/).refine(n => Number(n) <= 10000).optional(),
  eliminated: amount.optional() });
const credit = z.strictObject({ ...line, returnedAt: Instant, returnId: id, amount });
const receipt = z.strictObject({ ...line, paidAt: Instant, paymentId: id, amount, restricted: amount, refund: amount });
const close = z.strictObject({ ...line, closedAt: Instant, net: z.string().regex(/^-?\d{1,22}(?:\.\d{1,12})?$/),
  cash: z.string().regex(/^-?\d{1,22}(?:\.\d{1,12})?$/), returns: amount });
const exception = z.strictObject({ ...key, exceptionAt: Instant });
const entry = z.union([invoice, credit, receipt, close, exception]);
type Entry = z.infer<typeof entry>;
type Posted<T> = { row: T; origin: Origin };
type Amounts = { invoice?: Posted<z.infer<typeof invoice>>; close?: Posted<z.infer<typeof close>>;
  credits: Posted<z.infer<typeof credit>>[]; payments: Posted<z.infer<typeof receipt>>[]; caseId: string };
const at = (r: Entry) => Date.parse("billedAt" in r ? r.billedAt : "returnedAt" in r ? r.returnedAt :
  "paidAt" in r ? r.paidAt : "closedAt" in r ? r.closedAt : r.exceptionAt);
const kind = (r: Entry) => "billedAt" in r ? "invoice" : "returnedAt" in r ? "credit" :
  "paidAt" in r ? "receipt" : "closedAt" in r ? "close" : "exception";

export type Review = { origin: Origin; versions: string[]; topics: string[]; disputed: boolean; recheckAt?: number };
export function isStatement(row: object) {
  return "invoiceLineId" in row || "exceptionAt" in row || "billedAt" in row ||
    "paymentId" in row || "returnId" in row;
}
type CaseBooks = { logs: Raw[]; arrivals: Raw[]; outcomes: Raw[]; statements: Raw[] };
const registers = {
  requestedAt: z.object({ ...key, route:id, requestedAt:Instant, dueAt:Instant.optional(), currency:z.string(), maxContribution:amount }),
  finishedAt: z.object({ ...key, route:id, startedAt:Instant, finishedAt:Instant, operatorId:id.optional() }),
  occurredAt: z.object({ ...key, status:z.enum(["delivered","refused","lost","cancelled"]), occurredAt:Instant,
    currency:z.string(), contribution:amount, competitorId:id.optional() }),
};
type CaseRow = { time:number; start?:number; route?:string; status?:string; due?:number; cap?:bigint; value?:bigint };

// Count in both directions over independent rosters. A blank is unknown.
// Keep the original event positions in Raw and only return aggregates.
export function reviewStatement(g: CaseBooks, currency: string, family: (o: Origin) => string): Review | undefined {
  if (!g.statements.length && !g.arrivals.some(log => log.rows.some(r => "dueAt" in r))) return;
  const all = [...g.statements, ...g.arrivals, ...g.logs, ...g.outcomes];
  const versions = [...new Set(all.map(r => r.origin.versionId))].sort();
  const origin = (g.statements[0] ?? g.arrivals[0])!.origin;
  const disputed = (reason: string): Review => ({ origin, versions, disputed: true,
    topics: [reason, "Check original line identities, timestamps, currency and independent registers"] });
  const roles = new Map<string,string>();
  const bind = (o: Origin, role: string) => {
    const id = family(o);
    if (roles.has(id) && roles.get(id) !== role) return false;
    roles.set(id, role);
    return true;
  };
  function cases(logs: Raw[], field: keyof typeof registers) {
    const result = new Map<string,CaseRow>(), seen = new Map<string,string>();
    for (const log of logs) for (const raw of log.rows) {
      const parsed = registers[field].safeParse(raw);
      if (!parsed.success || !bind(log.origin,field)) return;
      const row = parsed.data;
      if ("currency" in row && row.currency !== currency) return;
      const digest = sha256(row);
      if (seen.has(row.caseId) && seen.get(row.caseId) !== digest) return;
      seen.set(row.caseId,digest);
      const event: CaseRow = "requestedAt" in row ? { time:Date.parse(row.requestedAt), route:row.route,
        due:row.dueAt ? Date.parse(row.dueAt) : undefined, cap:fixed(row.maxContribution) }
        : "finishedAt" in row ? { time:Date.parse(row.finishedAt), start:Date.parse(row.startedAt), route:row.route }
        : { time:Date.parse(row.occurredAt), status:row.status, value:fixed(row.contribution) };
      if (event.time > Date.parse(log.origin.asOf) || (event.start !== undefined && event.start > event.time) ||
          (event.due !== undefined && event.due < event.time) ||
          (event.status && event.status !== "delivered" && event.value !== 0n)) return;
      result.set(row.caseId,event);
    }
    return result;
  }
  const arrivals = cases(g.arrivals, "requestedAt"), work = cases(g.logs, "finishedAt"), results = cases(g.outcomes, "occurredAt");
  if (!arrivals || !work || !results) return disputed("Conflicting or dependent case registers");
  for (const [key,a] of arrivals) {
    const job = work.get(key), done = results.get(key);
    if ((job && (a.route !== job.route || job.start! < a.time)) ||
        (done && (done.time < (job?.time ?? a.time) || done.value! > a.cap!)))
      return disputed("Case route, contribution or chronology disagrees across registers");
  }
  const lines = new Map<string, Amounts>(), seen = new Map<string,string>();
  const exceptions = new Map<string,number>(), billed = new Set<string>();
  for (const log of g.statements) for (const raw of log.rows) {
    const parsed = entry.safeParse(raw);
    if (!parsed.success) return disputed("Unresolved statement columns or units");
    const row = parsed.data;
    if (at(row) > Date.parse(log.origin.asOf) || !bind(log.origin,kind(row)) ||
        ("currency" in row && row.currency !== currency)) return disputed("Incompatible statement time, currency or origin");
    const key = [kind(row), "returnId" in row ? row.returnId : "paymentId" in row ? row.paymentId :
      "invoiceLineId" in row ? row.invoiceLineId : row.caseId].join("/");
    const digest = sha256(row);
    if (seen.has(key)) {
      if (seen.get(key) !== digest) return disputed("Conflicting postings under one identity");
      continue;
    }
    seen.set(key,digest);
    if ("exceptionAt" in row) { exceptions.set(row.caseId, at(row)); continue; }
    const item: Amounts = lines.get(row.invoiceLineId) ?? { caseId: row.caseId, credits: [], payments: [] };
    if (item.caseId !== row.caseId) return disputed("One line points to multiple cases");
    const source = log.origin;
    if ("billedAt" in row) { item.invoice = { row, origin: source }; billed.add(row.caseId); }
    else if ("paidAt" in row) item.payments.push({ row, origin: source });
    else if ("returnedAt" in row) item.credits.push({ row, origin: source });
    else item.close = { row, origin: source };
    lines.set(row.invoiceLineId,item);
  }
  let matched = 0, unmatched = 0, net = 0n, freeCash = 0n, exposure = 0n;
  for (const item of lines.values()) {
    if (!item.invoice) { unmatched++; continue; }
    const bill = item.invoice.row, end = item.close?.row;
    if (fixed(bill.quantity) <= 0n || item.credits.some(c => at(c.row) < at(bill)) ||
        item.payments.some(p => fixed(p.row.restricted) + fixed(p.row.refund) > fixed(p.row.amount)))
      return disputed("Invalid quantity, credit date or cash restriction");
    if (end && (results.get(item.caseId)?.time ?? -Infinity) > at(end))
      return disputed("Independent close disagrees with the order timeline");
    if (!end || !item.payments.length || bill.tax === undefined || bill.cost === undefined ||
        bill.eliminated === undefined || bill.exposure === undefined || bill.ownershipBps === undefined) continue;
    const credits = item.credits.reduce((n,c) => n + fixed(c.row.amount),0n);
    const collected = item.payments.reduce((n,p)=>n+fixed(p.row.amount),0n);
    const refunds = item.payments.reduce((n,p)=>n+fixed(p.row.refund),0n);
    // An agreeing ledger is not sufficient if receipts overpay an order
    // or a refund has no matching credit. Reopen a close on later postings.
    if (collected>fixed(bill.amount) || refunds>credits ||
        item.payments.some(p=>at(p.row)<at(bill)) ||
        [...item.payments,...item.credits].some(p=>at(p.row)>at(end)))
      return disputed("Independent close disagrees with posted returns, tax, ownership or unrestricted cash");
    const cash = item.payments.reduce((n,p) => n + fixed(p.row.amount) - fixed(p.row.refund) - fixed(p.row.restricted),0n);
    // This close states its returns total explicitly. No implicit zero,
    // no rounding of a residual stake and no mixing of cash with earnings.
    const share = (fixed(bill.amount) - credits - fixed(bill.cost) - fixed(bill.tax) - fixed(bill.eliminated)) *
      BigInt(bill.ownershipBps);
    if (credits > fixed(bill.amount) || credits !== fixed(end.returns) || share !== fixed(end.net) * 10000n ||
        cash !== fixed(end.cash) || at(bill)>at(end))
      return disputed("Independent close disagrees with posted returns, tax, ownership or unrestricted cash");
    if (!arrivals.has(item.caseId) || !work.has(item.caseId) || results.get(item.caseId)?.status !== "delivered") continue;
    matched++;
    net += fixed(end.net);
    freeCash += cash;
    exposure += fixed(bill.exposure);
  }
  const minus = (keys: Iterable<string>, other: { has(id: string): boolean }) => {
    let count = 0;
    for (const key of keys) if (!other.has(key)) count++;
    return count;
  };
  const outside = minus(billed,arrivals), offQueue = minus(work.keys(),arrivals);
  const late = new Set([...arrivals].flatMap(([key,a]) => {
    const completed = work.get(key);
    return completed && a.due !== undefined && completed.time > a.due ? [key] : [];
  }));
  const supported = [...exceptions].filter(([key,time]) => late.has(key) &&
    time >= arrivals.get(key)!.time && time <= work.get(key)!.time).length;
  const count = (status: string) => [...results.values()].filter(r => r.status === status).length;
  const missing = minus(arrivals.keys(),work), unbilled = minus(work.keys(),billed);
  const issues = outside + offQueue + unmatched + minus(results.keys(),arrivals) + minus(billed,work);
  const totals = matched && matched === lines.size && !issues
    ? "Matched line close only, " + currency + " owner share " + decimal(net) + ", unrestricted receipts " +
      decimal(freeCash) + ", contractual exposure " + decimal(exposure) + ". No incremental credit"
    : "Close unresolved. Check separate journal, credits, bank restrictions and ownership";
  return { origin, versions, disputed: issues > 0, topics: [
    arrivals.size + " requests, " + missing + " without tickets, " + offQueue + " off-queue jobs, " +
      count("refused") + " refused, " + count("cancelled") + " cancelled, " + count("lost") + " lost, " + late.size + " late, " +
      minus(arrivals.keys(),results) + " without a disposition in this cut",
    unbilled + " worked without billing, " + minus(billed,work) + " billed without work, " + outside +
      " billed outside intake, " + unmatched + " unlinked lines. Check timing, exemptions and source coverage",
    supported + " of " + exceptions.size + " reported exceptions coincide with independently timed delays. Cause unknown",
    totals,
  ] };
}
