import { z } from "zod";
import { Amount, DirectedReceipts, Instant, type ReportingBasis } from "../../shared-types/src/mandate-v1";
import { fixed } from "./mandate-intake";

const id = z.string().min(1).max(256).refine(value => value.trim() === value);
const units = z.int().positive().max(1_000_000_000);
const amount = Amount.refine(a => !a.startsWith("-"));
const key = { agreement: id, id, at: Instant };
const payment = z.strictObject({ ...key, beneficiary: id, instrument: id, currency: id,
  payer: id.optional(), claim: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  amount, direction: z.enum(["cleared","returned"]) });
const movements = z.array(payment).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const receipt = z.strictObject({ group: digest, reference: id });
const commit = receipt.extend({ status: z.literal("committed"), at: Instant,
  agreements: z.array(digest).min(1).max(64), entries: z.array(id).max(256) });
const treasury = z.union([movements.transform(entries => ({ entries, commits: [] })),
  z.strictObject({ movements, commits: z.array(commit).min(1).max(64) })
    .transform(t => ({ entries:t.movements, commits:t.commits }))]);
const offsetId = z.string().regex(/^[a-f0-9]{64}$/).optional();
const books = z.array(z.strictObject({ ...key, beneficiary: id, instrument: id, currency: id,
  units, amount, offset: amount, offsetId, directed: DirectedReceipts.optional(), receipt: receipt.optional(), entries: z.array(payment).max(256), disputed: z.literal(false) })).min(1).max(64);
const survey = z.array(z.strictObject({ ...key, offset: amount, offsetId, directed: DirectedReceipts.optional(), receipt: receipt.optional(), released: z.literal(true),
  receipts: z.array(z.strictObject({ id, at: Instant, units, grade: id, rejected: z.int().nonnegative(),
    returned: z.int().nonnegative(), returnedAt: Instant.optional() })).min(1).max(64) })).min(1).max(64);

const unique = (ids: string[]) => new Set(ids).size === ids.length;
const time = Date.parse;
const held = (reason: string, agreement?: string) => ({ released: false, reason, agreement });

// Reject every known spelling of an internal principal on either side of
// an external transfer. Matching references cannot prove independence.
export const partyKey = (s: string) => s.normalize("NFKC").trim().toLowerCase();
export function internalParty(basis: ReportingBasis | null | undefined, party: string) {
  const key = partyKey(party);
  return !basis || !key || [basis.companyId,basis.reportingEntityId,basis.reportingEntityRef?.id]
    .some(id => !!id && partyKey(id) === key);
}

type Directions = z.infer<typeof DirectedReceipts>;
function sameClaims(expected: Directions, found: Directions = []) {
  return expected.length === found.length && expected.every(d => found.some(x =>
    d.claim === x.claim && d.buyer === x.buyer && time(d.by) === time(x.by) &&
    (d.notBefore ? !!x.notBefore && time(d.notBefore) === time(x.notBefore) : !x.notBefore) &&
    fixed(d.face) === fixed(x.face) && fixed(d.discount) === fixed(x.discount) && fixed(d.amount) === fixed(x.amount)));
}

type Duty = NonNullable<ReportingBasis["commitments"]>[number];
const sameMembers = (expected: string[], actual: string[]) =>
  expected.length === actual.length && unique(actual) && actual.every(x => expected.includes(x));

// A legacy statement can give two financed purchases the same close
// without saying if either may clear early. Hold the ambiguity if the
// records show a split. This timing veto alone proves no atomic transfer.
function sharedCloses(orders: Duty[]) {
  const seen = new Set<number>(), common = new Set<number>();
  for (const o of orders) {
    const d = o.supply!;
    if (d.release || fixed(o.amount) === 0n || (!d.offsetId && !d.directed?.length)) continue;
    const due = time(o.dueAt);
    if (seen.has(due)) common.add(due);
    seen.add(due);
  }
  return common;
}

// Treasury reports actual committed batches. Match each batch against
// the full contractual set and the independent ledger and survey, never
// against a subset chosen from whichever movements happened to arrive.
function jointEvidence(orders: Duty[], invoices: z.infer<typeof books>, checks: z.infer<typeof survey>,
  commits: z.infer<typeof commit>[]) {
  const groups = new Map<string,Duty[]>();
  for (const order of orders) {
    const { agreement, release } = order.supply!;
    if (release?.kind !== "atomic") {
      if (invoices.some(i => i.agreement === agreement && i.receipt) ||
          checks.some(s => s.agreement === agreement && s.receipt)) return false;
      continue;
    }
    const members = groups.get(release.group) ?? [];
    members.push(order);
    groups.set(release.group,members);
  }
  if (commits.length !== groups.size || !unique(commits.map(c => c.group)) ||
      !unique(commits.map(c => c.reference))) return false;
  for (const [group, members] of groups) {
    const proof = commits.find(c => c.group === group);
    const names = members.map(o => o.supply!.agreement);
    if (!proof || !sameMembers(names,proof.agreements)) return false;
    const at = time(proof.at), ids: string[] = [];
    for (const o of members) {
      const { agreement, release, effectiveAt } = o.supply!;
      const invoice = invoices.find(i => i.agreement === agreement);
      const survey = checks.find(s => s.agreement === agreement);
      if (release?.kind !== "atomic" || !sameMembers(names,release.agreements) ||
          at !== time(release.at) || at < time(effectiveAt) || at > time(o.dueAt) ||
          invoice?.receipt?.group !== group || invoice.receipt.reference !== proof.reference ||
          survey?.receipt?.group !== group || survey.receipt.reference !== proof.reference ||
          time(invoice.at) > at || time(survey.at) < at ||
          invoice.entries.some(e => time(e.at) !== at || e.direction !== "cleared")) return false;
      ids.push(...invoice.entries.map(e => e.id));
    }
    if (!sameMembers(ids,proof.entries)) return false;
  }
  return true;
}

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
      postings.length !== bank.data.entries.length || !unique(orders.map(o => o.supply!.agreement)) ||
      !unique(orders.flatMap(o => [...(o.supply!.offsetId ? [o.supply!.offsetId] : []),
        ...(o.supply!.directed ?? []).map(x => x.claim)])) ||
      !unique(invoices.data.map(i => i.id)) || !unique(surveys.data.map(i => i.id)) ||
      !unique(surveys.data.flatMap(i => i.receipts.map(r => r.id))) ||
      !unique(postings.map(e => e.id)) || !unique(bank.data.entries.map(e => e.id)))
    return held("Ambiguous coverage or reused evidence");
  if (!jointEvidence(orders,invoices.data,surveys.data,bank.data.commits))
    return held("Missing or inconsistent joint settlement receipt");
  const common = sharedCloses(orders);
  const movements = new Map(bank.data.entries.map(e => [e.id, e]));
  for (const order of orders) {
    const d = order.supply!, ref = d.agreement;
    const invoice = invoices.data.find(i => i.agreement === ref);
    const check = surveys.data.find(i => i.agreement === ref);
    const due = time(order.dueAt), first = time(d.effectiveAt);
    if (!invoice || !check || internalParty(basis,d.beneficiary) || (fixed(d.offset) > 0n) !== !!d.offsetId ||
        invoice.offsetId !== d.offsetId || check.offsetId !== d.offsetId || invoice.currency !== basis.currency || invoice.beneficiary !== d.beneficiary ||
        invoice.instrument !== d.instrument || invoice.units !== d.units || fixed(invoice.offset) !== fixed(d.offset) ||
        fixed(check.offset) !== fixed(d.offset) || fixed(invoice.amount) !== fixed(order.amount) + fixed(d.offset) ||
        time(invoice.at) < first || time(invoice.at) > due || due > end || time(check.at) > end ||
        time(check.at) < time(d.serviceUntil))
      return held("Invoice, date, title or service release differs", ref);
    if (!d.release && (d.offsetId || d.directed?.length) && common.has(due) &&
        invoice.entries.some(e => time(e.at) !== due || e.direction !== "cleared"))
      return held("Separate payment rights or common settlement time unconfirmed",ref);
    const claims = d.directed ?? [];
    if (!sameClaims(claims,invoice.directed) || !sameClaims(claims,check.directed) ||
        claims.some(c => c.buyer.trim() !== c.buyer || internalParty(basis,c.buyer) ||
          partyKey(c.buyer) === partyKey(d.beneficiary) ||
          fixed(c.face) !== fixed(c.amount) + fixed(c.discount) || time(c.by) < first || time(c.by) > due ||
          (c.notBefore && (time(c.notBefore) < first || time(c.notBefore) > time(c.by)))))
      return held("Directed receivable, buyer, discount or deadline differs",ref);
    const directed = new Map(claims.map(c => [c.claim,0n]));
    const ownLimit = fixed(order.amount) - claims.reduce((n,c) => n + fixed(c.amount),0n);
    if (ownLimit < 0n) return held("Directed payments exceed the cash obligation",ref);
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
    let paid = 0n, own = 0n, previous = -Infinity;
    const simultaneous = new Map<string,string>();
    for (const entry of invoice.entries) {
      const e = movements.get(entry.id);
      if (!e || entry.agreement !== ref || e.agreement !== ref || e.beneficiary !== d.beneficiary ||
          e.instrument !== d.instrument || e.currency !== basis.currency || entry.currency !== e.currency ||
          entry.instrument !== e.instrument || entry.beneficiary !== e.beneficiary ||
          entry.direction !== e.direction || fixed(entry.amount) !== fixed(e.amount) || fixed(e.amount) <= 0n ||
          time(entry.at) !== time(e.at) || time(e.at) < previous || time(e.at) < time(invoice.at) || time(e.at) > due)
        return held("Unmatched bank movement or settlement time", ref);
      // Independent accounts can settle at the same instant. In one
      // account, opposite movements with no ordering could hide a breach.
      if (time(e.at) !== previous) simultaneous.clear();
      const account = e.claim ?? "owner";
      if (simultaneous.has(account) && simultaneous.get(account) !== e.direction)
        return held("Unordered reversal on the same account",ref);
      simultaneous.set(account,e.direction);
      previous = time(e.at);
      const delta = (e.direction === "cleared" ? 1n : -1n) * fixed(e.amount);
      if (entry.claim !== e.claim || entry.payer !== e.payer || (!!e.claim !== !!e.payer))
        return held("Unmatched payer or receivable",ref);
      if (e.claim) {
        const leg = claims.find(c => c.claim === e.claim);
        if (!leg || leg.buyer !== e.payer || time(e.at) > time(leg.by) ||
            (leg.notBefore && time(e.at) < time(leg.notBefore)))
          return held("Missing, mistimed or unrelated directed payment",ref);
        const applied = directed.get(e.claim)! + delta;
        if (applied < 0n || applied > fixed(leg.amount)) return held("Excess directed movement",ref);
        directed.set(e.claim,applied);
      } else {
        own += delta;
        if (own < 0n || own > ownLimit) return held("Excess owner movement",ref);
      }
      paid += delta;
      if (paid < 0n || paid > fixed(order.amount)) return held("Interim overpayment or excess reversal", ref);
    }
    if (paid !== fixed(order.amount) || own !== ownLimit || claims.some(c => directed.get(c.claim) !== fixed(c.amount)))
      return held("Outstanding balance", ref);
  }
  return { released: true, reason: "Matched independent observations" };
}
