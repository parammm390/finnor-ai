import { sha256 } from "../../planning/src/canonical";
import { z } from "zod";
import { Amount, Instant, type AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import type { MeterReview, ServicePlan } from "../../shared-types/src/meter-comparison";
import type { PeWorldStateResult } from "../../shared-types/src/operational-queries";
import { decimal, fixed } from "./mandate-intake";

const label = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/);
const quantity = z.int().min(0).max(1_000_000_000);
const price = Amount.refine(s => !s.startsWith("-") && s.length <= 22);
const line = z.record(label, z.union([quantity, z.string().min(1).max(64)]));
const ticket = z.strictObject({ number: label, lines: z.array(line).min(1).max(16) });
const scope = z.strictObject({ companyId: z.uuid(), currency: z.string().regex(/^[a-z]{3}$/i), account: label });
const invoices = scope.extend({
  posted: z.array(ticket.extend({ units: quantity.positive() })).min(4).max(32),
  unbilled: z.array(ticket).max(8).default([]),
});
const schedule = scope.extend({ dispatches: z.array(z.strictObject({
  ref: label, earliest: Instant, latest: Instant, jointService: z.boolean(),
  attributes: line, avoidable: price, changeCost: price,
})).min(2).max(9) });
const terms = scope.extend({ tariff: z.strictObject({
  orderBy: Instant, validThrough: Instant, jointService: z.boolean(),
  unitPrice: price, setupCost: price, maxUnits: quantity.positive(),
}) });
type Line = z.infer<typeof line>;
type Tariff = z.infer<typeof terms>["tariff"];
type Dispatch = z.infer<typeof schedule>["dispatches"][number];
export type Statement = Pick<ResearchSignal, "sourceId" | "versionId" | "contentHash"> & { content: string };
const canonical = (id: string) => id.trim().toLowerCase();
const unique = (ids: string[]) => {
  const keys = ids.map(canonical);
  return keys.every(Boolean) && new Set(keys).size === keys.length;
};

// One complete, current book per principal. Never choose the convenient
// version among duplicate books, superseding amendments or mixed accounts.
export function readStatements(m: AcceptedMandate, sources: Statement[], now: number) {
  const b = m.basis;
  if (!b || !m.period || m.root?.entityType !== "external_organization" ||
      canonical(m.root.entityId) !== canonical(b.companyId) ||
      !m.reportingCurrency || canonical(m.reportingCurrency) !== canonical(b.currency) || sources.length !== 3 ||
      !unique(sources.map(s => s.sourceId)) || !unique(sources.map(s => s.versionId))) return;
  const sheet = z.union([invoices, schedule, terms]);
  const sheets: z.infer<typeof sheet>[] = [];
  for (const s of sources) {
    let input: unknown;
    try { input = JSON.parse(s.content); } catch { return; }
    const compact = s.content.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : "");
    // Duplicate JSON members could otherwise replace a veto or a charge.
    if (JSON.stringify(input) !== compact) return;
    const parsed = sheet.safeParse(input);
    if (!parsed.success || canonical(parsed.data.companyId) !== canonical(b.companyId) ||
        canonical(parsed.data.currency) !== canonical(b.currency)) return;
    sheets.push(parsed.data);
  }
  const ledger = sheets.find(s => "posted" in s);
  const jobs = sheets.find(s => "dispatches" in s);
  const t = sheets.find(s => "tariff" in s);
  if (!ledger || !jobs || !t || !sheets.every(s => canonical(s.account) === canonical(ledger.account))) return;
  const { tariff } = t;
  const { posted, unbilled } = ledger;
  const { dispatches } = jobs;
  if (!fixed(tariff.unitPrice) || Date.parse(tariff.orderBy) <= now ||
      Date.parse(tariff.validThrough) < Date.parse(tariff.orderBy) ||
      !unique([...posted, ...unbilled].map(p => p.number)) || !unique(dispatches.map(j => j.ref))) return;
  if (dispatches.some(j => Date.parse(j.earliest) < Math.max(Date.parse(tariff.orderBy), Date.parse(m.period!.startAt)) ||
      Date.parse(j.latest) < Date.parse(j.earliest) || Date.parse(j.latest) > Date.parse(m.period!.endAt))) return;
  const all = [...posted, ...unbilled].flatMap(p => p.lines).concat(dispatches.map(d => d.attributes));
  const columns = Object.keys(all[0]!).sort();
  if (!columns.length || columns.length > 6 || !all.every(row => Object.keys(row).length === columns.length &&
      columns.every(k => Object.hasOwn(row, k) && typeof row[k] === typeof all[0]![k]))) return;
  const versions = [ledger, jobs, t].map(s => sources[sheets.indexOf(s)]!.versionId);
  return { posted, unbilled, dispatches, tariff, columns, versions };
}
export type StatementBook = NonNullable<ReturnType<typeof readStatements>>;

type Rule = { name: string; apply: (rows: Line[]) => number };
// Search over the fields and their types. Retain competing explanations,
// including longer programs which happen to fit the same historic totals.
function fit(book: StatementBook) {
  const { posted, columns } = book;
  const groups = [[], ...columns.flatMap((k,i) => [[k], ...columns.slice(i+1).map(j => [k,j])])];
  const measures = [null, ...columns.filter(k => typeof posted[0]!.lines[0]![k] === "number")];
  const rules: Rule[] = [];
  let formulas = 0;
  for (const by of groups) for (const field of measures) for (const peak of [true, false]) {
    if (field && by.includes(field)) continue;
    if (peak && !field && !by.length) continue;
    const name = (by.length ? (peak ? "sum" : "max") + " by " + by.join(",") + " of " : "") +
      (peak ? "max" : "sum") + "(" + (field ?? "1") + ")";
    const apply = (lines: Line[]) => {
      const subtotals = new Map<string, number>();
      for (const row of lines) {
        const group = JSON.stringify(by.map(k => row[k]));
        const value = field === null ? 1 : Number(row[field]);
        const prior = subtotals.get(group) ?? 0;
        subtotals.set(group, peak ? Math.max(prior, value) : prior + value);
      }
      const values = [...subtotals.values()];
      return peak ? values.reduce((a,v) => a+v,0) : Math.max(...values);
    };
    formulas++;
    if (posted.every(b => apply(b.lines) === b.units)) rules.push({ name, apply });
  }
  return { rules, formulas };
}

type Lot = ServicePlan["lots"][number];
function quote(rows: Dispatch[], tariff: Tariff, rules: Rule[]) {
  if (rows.length > 1 && (!tariff.jointService || rows.some(r => !r.jointService))) return;
  const when = Math.max(...rows.map(r => Date.parse(r.earliest)));
  if (when > Math.min(Date.parse(tariff.validThrough), ...rows.map(r => Date.parse(r.latest)))) return;
  const lines = rows.map(r => r.attributes);
  const quantities = rules.map(rule => rule.apply(lines));
  const low = Math.min(...quantities), high = Math.max(...quantities);
  if (!low || high > tariff.maxUnits) return;
  // Charge the upper envelope separately on every invoice, even when
  // different rules maximize different invoices. No receipt finances work.
  const cost = rows.reduce((n,r) => n + fixed(r.changeCost), fixed(tariff.setupCost)) + BigInt(high)*fixed(tariff.unitPrice);
  const lot = { refs: rows.map(r => r.ref), at: new Date(when).toISOString(), low, high, cost: decimal(cost) };
  return { lot, quantities };
}

/** For a fixed subset of changed dispatches the displaced bills are
 * invariant. Minimize charges over covers of that subset, then compare
 * all subsets, preserving every unaltered obligation. Each independent
 * service must run in the intersection of its promised windows. */
function scheduleFor(book: StatementBook, rules: Rule[], headroom: bigint): ServicePlan {
  const { dispatches, tariff } = book;
  const ceiling = 1 << dispatches.length;
  const charge = new Map<number, bigint>([[0,0n]]);
  const covers = new Map<number, Lot[]>([[0,[]]]);
  // At identical guaranteed net, compare each consistent price law on
  // the *whole* allocation. The upper charge less the actual charge is
  // measured in units at the same strictly positive price. Prefer a tie
  // only when no law loses and at least one improves. Never book upside.
  const slack = new Map<number,number[]>();
  const dominates = (a: number[], b: number[]) =>
    a.every((v,i) => v >= b[i]!) && a.some((v,i) => v > b[i]!);
  let best = 0n, single = 0n, winner = 0, saved = 0n;
  const independent = new Map<number,bigint>([[0,0n]]);
  for (let mask = 1; mask < ceiling; mask++) {
    const rows = dispatches.filter((_,i) => mask & (1<<i));
    const gross = rows.reduce((v,r) => v + fixed(r.avoidable), 0n);
    const offer = quote(rows, tariff, rules);
    if (offer) {
      const { lot, quantities } = offer;
      slack.set(mask, quantities.map(q => lot.high-q));
      covers.set(mask, [lot]);
      charge.set(mask, fixed(lot.cost));
      if (rows.length === 1) independent.set(mask, fixed(lot.cost));
    }
    const first = mask & -mask;
    if (first !== mask && independent.has(first) && independent.has(mask ^ first))
      independent.set(mask, independent.get(first)! + independent.get(mask ^ first)!);
    const alone = independent.get(mask);
    if (alone !== undefined && alone <= headroom && gross-alone > single) single = gross-alone;
    // Visit each unordered split once. Both sets are smaller than mask.
    for (let a = (mask-1)&mask; a; a = (a-1)&mask) {
      if (!(a & first)) continue;
      const b = mask ^ a;
      if (!charge.has(a) || !charge.has(b)) continue;
      const cost = charge.get(a)! + charge.get(b)!;
      const previous = charge.get(mask);
      if (previous !== undefined && cost > previous) continue;
      const right = slack.get(b)!;
      const both = slack.get(a)!.map((v,i) => v+right[i]!);
      if (cost === previous && !dominates(both, slack.get(mask)!)) continue;
      slack.set(mask, both);
      charge.set(mask, cost);
      covers.set(mask, [...covers.get(a)!, ...covers.get(b)!]);
    }
    const cost = charge.get(mask);
    if (cost === undefined || cost > headroom || gross-cost < best) continue;
    if (gross-cost === best && (!winner || !dominates(slack.get(mask)!,slack.get(winner)!))) continue;
    winner = mask;
    saved = gross;
    best = gross-cost;
  }
  return { lots: covers.get(winner)!, unchanged: dispatches.filter((_,i) => !(winner & (1<<i))).map(j => j.ref),
    avoidable: decimal(saved), expense: decimal(charge.get(winner)!), net: decimal(best), singleNet: decimal(single) };
}

// Before spending the one read, ask what is lost if two rules are
// confused. Every entry is a difference in possible contribution on a
// lawful invoice relative to retaining the same jobs. Preserve vetoes,
// setup, conversion, cap and gross cash even during experimental design.
// The maximum over invoices is a diagnostic, never a portfolio price.
function disputedCharges(book: StatementBook, rules: Rule[], cash: bigint) {
  const atRisk = rules.map(() => rules.map(() => 0n));
  const { dispatches, tariff } = book;
  if (rules.length < 2) return atRisk;
  for (let mask = 1; mask < (1 << dispatches.length); mask++) {
    const rows = dispatches.filter((_,i) => mask & (1<<i));
    const gross = rows.reduce((a,r) => a + fixed(r.avoidable), 0n);
    const values = rules.map(rule => {
      const lot = quote(rows, tariff, [rule])?.lot;
      if (!lot) return 0n;
      const cost = fixed(lot.cost);
      return cost <= cash && gross > cost ? gross-cost : 0n;
    });
    for (const [i,x] of values.entries()) for (let j=0; j<i; j++) {
      const y = values[j]!, gap = x > y ? x-y : y-x;
      if (gap > atRisk[i]![j]!) atRisk[i]![j] = gap;
    }
  }
  return atRisk;
}

// If there is no open measurement, design a read-only reconciliation
// from archived lines. Split rival explanations on a pair never billed
// together. The reference binds a later observation to those exact rows.
// No order, external test, or right to combine live jobs is created.
function designCheck(book: StatementBook, rules: Rule[], cash: bigint) {
  const exposure = disputedCharges(book,rules,cash);
  let smallest: bigint | undefined;
  const rows = book.posted.flatMap(b => b.lines.map((line,index) => ({
    ref: { number:b.number, line:index+1 }, line,
  }))).slice(0,32);
  let best: { number: string; lines: Line[]; sample: MeterReview["sample"] } | undefined;
  let tested = 0, separation = -1, range = -1;
  for (let i=0; i<rows.length; i++) for (let j=0; j<i; j++) {
    const a = rows[j]!, b = rows[i]!;
    if (a.ref.number === b.ref.number) continue;
    const lines = [a.line,b.line];
    const counts = new Map<number,number>();
    const readings = rules.map(r => r.apply(lines));
    for (const v of readings) {
      counts.set(v,1+(counts.get(v) ?? 0));
    }
    tested++;
    const values = [...counts.keys()];
    if (Math.min(...values) <= 0 || Math.max(...values) > book.tariff.maxUnits) continue;
    const split = rules.length - Math.max(...counts.values());
    const spread = Math.max(...values)-Math.min(...values);
    // Minimize the worst monetary disagreement left by the reading.
    // A probe separating many spellings of the same price can be useless.
    let unresolved = 0n;
    for (const [k,v] of readings.entries()) for (let l=0; l<k; l++) {
      const gap = exposure[k]![l]!;
      if (v === readings[l] && gap > unresolved) unresolved = gap;
    }
    if (smallest !== undefined && (unresolved > smallest || (unresolved === smallest &&
        (split < separation || (split === separation && spread <= range))))) continue;
    smallest = unresolved;
    separation = split;
    range = spread;
    const sample = [a.ref,b.ref];
    const number = "check" + sha256({ versions:book.versions, sample }).slice(7,31);
    best = { number, lines, sample };
  }
  return { best, tested };
}

export function meterProposal(book: StatementBook, headroom: bigint | null): StrategyProposal | undefined {
  if (headroom === null || headroom <= 0n) return;
  const { rules, formulas } = fit(book);
  if (!rules.length || rules.length > 32) return;
  const plans = new Map<string, ServicePlan>();
  let best = 0n, ambiguity = Infinity;
  const design = book.unbilled.length ? undefined : designCheck(book,rules,headroom);
  const tickets = design?.best ? [design.best] : book.unbilled;
  let meter: MeterReview | undefined;
  // A ticket is valuable only if at least one possible answer can change
  // the decision. Choose by attainable upside, with no invented prior.
  for (const ticket of tickets) {
    const groups = new Map<number, Rule[]>();
    for (const rule of rules) {
      const units = rule.apply(ticket.lines);
      groups.set(units, [...groups.get(units) ?? [], rule]);
    }
    const predictions = [];
    let upper = 0n;
    for (const [units, survivors] of groups) {
      const names = survivors.map(r => r.name);
      const key = JSON.stringify(names);
      if (!plans.has(key)) {
        // No conclusion on an incomplete search.
        if (plans.size >= 32) return;
        plans.set(key, scheduleFor(book, survivors, headroom));
      }
      const plan = plans.get(key)!;
      if (fixed(plan.net) > upper) upper = fixed(plan.net);
      predictions.push({ units, rules: names, plan });
    }
    const unresolved = Math.max(...predictions.map(p => p.rules.length));
    if (upper <= 0n || upper < best || (upper === best && unresolved >= ambiguity)) continue;
    ambiguity = unresolved;
    best = upper;
    meter = { versions: book.versions, bills: book.posted.length, formulas, ticket: ticket.number,
      tested: design?.tested ?? tickets.length, sample: design?.best?.sample, predictions };
  }
  if (!meter) return;
  return {
    key: "meter/" + book.versions[0], activity: "procurement", source: "evidence_source_version:" + book.versions[0],
    lever: "Rebook dispatches on the measured billing basis", exposure: "shared service",
    experiment: meter.sample
      ? "Reconcile archived lines " + meter.sample.map(s => s.number + " row " + s.line).join(" and ") +
        " together under " + meter.ticket + ". Test the recorded quantities without ordering service."
      : "Check billed units on " + meter.ticket + " against the frozen predictions before comparing alternatives.",
    projectedNet: null, cashRequired: "0", expiresAt: book.tariff.orderBy, objections: [], meter,
  };
}

// The world read may reject every proposed explanation. No extrapolation
// from an absent series or from a different entity, unit, or evidence cut.
export function checkMeter(proposal: StrategyProposal, companyId: string, world: PeWorldStateResult,
  since: string, sources: ResearchSignal[], executionId: string) {
  const meter = proposal.meter!;
  delete proposal.estimate;
  proposal.cashRequired = "0";
  proposal.projectedNet = null;
  const original = sources.filter(s => meter.versions.includes(s.versionId));
  const series = world.metricSeries.filter(s => s.subjectType === "external_organization" && s.subjectId === companyId &&
    s.metricKey === meter.ticket && s.unit === "billed_units" && s.frequency === "instant" && s.active === true);
  const readings = series.length === 1 && series[0]?.id
    ? world.metricObservations.filter(o => o.metricSeriesId === series[0]!.id && !o.supersededAt) : [];
  const reading = readings.length === 1 ? readings[0] : undefined;
  const evidence = reading && sources.find(s => typeof reading.id === "string" &&
    s.meterReading === sha256(reading.id).slice(7) && s.sourceId === reading.evidenceSourceId &&
    s.versionId === reading.evidenceVersionId && !original.some(ref => ref.sourceId === s.sourceId));
  meter.result = { executionId, status: "unconfirmed" };
  if (!evidence || !reading || original.length !== meter.versions.length || world.temporalCompleteness.status !== "complete" ||
      typeof reading.periodEnd !== "string" || reading.periodStart !== reading.periodEnd ||
      !(Date.parse(reading.periodEnd) >= Date.parse(since) && Date.parse(reading.periodEnd) <= Date.parse(world.validAt)) ||
      reading.valueType !== "number" || typeof reading.valueNumeric !== "string" ||
      !/^\d{1,11}(?:\.0{1,12})?$/.test(reading.valueNumeric) || Number(reading.valueNumeric) > 16_000_000_000)
    return "The separate meter reading is missing, ambiguous or incomplete. Keep the existing alternative.";
  const units = Number(reading.valueNumeric);
  const prediction = meter.predictions.find(p => p.units === units);
  meter.result = { executionId, units, version: evidence.versionId, status: prediction ? "consistent" : "refuted" };
  if (!prediction) return "The reading of " + units + " units contradicts every candidate. Withdraw the proposed switch.";
  const { plan } = prediction;
  proposal.projectedNet = plan.net;
  proposal.cashRequired = plan.expense;
  proposal.estimate = { contribution: plan.avoidable, incrementalCost: plan.expense };
  const match = prediction.rules.length === 1 ? "One rule fits the reading, " + prediction.rules[0] + "."
    : prediction.rules.length + " explanations remain. Compare the upper cost of each invoice.";
  return "Measured " + units + " units. " + match + " Performance and savings remain unverified.";
}
