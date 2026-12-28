import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import { z } from "zod";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import type { ProductionReview } from "../../shared-types/src/production-comparison";
import type { PeWorldStateResult } from "../../shared-types/src/operational-queries";
import { sha256 } from "../../planning/src/canonical";
import { decimal, fixed } from "./mandate-intake";
import { nextOperatingCut, type Operations } from "./strategy-operations";

type Run = Operations["batches"][number];
type Order = Operations["orders"][number];
type Job = Run | Order;
type Plan = {
  jobs: Job[]; net: bigint; outlay: bigint; costs: bigint;
  needs: Map<string,number>; pending?: string;
  shortage?: { sku: string; by: string; extra: number };
};
const time = (job: Job) => Date.parse("ship" in job ? job.ship : job.start);
const earlier = (a: Job, b: Job) => time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const rank = (a: Plan, b: Plan) => a.net !== b.net ? a.net > b.net ? -1 : 1
  : a.outlay !== b.outlay ? a.outlay < b.outlay ? -1 : 1 : a.jobs.length - b.jobs.length;
const idle: Plan = { jobs: [], net: 0n, costs: 0n, outlay: 0n, needs: new Map() };

function describe(p: Plan): ProductionReview["direct"] {
  const orders = p.jobs.filter((j): j is Order => "ship" in j);
  return {
    orders: orders.map(o => o.id), batches: p.jobs.filter(j => "start" in j).map(j => j.id),
    terms: [...new Set(p.jobs.map(j => j.term))].sort(),
    net: decimal(p.net), costs: decimal(p.costs), proceeds: decimal(p.net + p.costs), outlay: decimal(p.outlay),
    firstUse: p.jobs.length ? new Date(time(p.jobs[0]!)).toISOString() : null,
    collectBy: orders.length ? new Date(Math.max(...orders.map(o => Date.parse(o.settle)))).toISOString() : null,
  };
}

// A sale can require a second, still unknown buyer to justify a run.
// Index only truly unassigned co-products. Skip ambiguous attribution,
// existing demand (even expired offers) and any known internal use.
function unmatchedOutputs(data: Operations) {
  const demand = new Set([...data.orders.map(o => o.sku),
    ...data.movements.filter(x => x.quantity < 0).map(x => x.sku)]);
  const outputs = data.movements.filter(x => x.quantity > 0).sort((a,b) => a.sku.localeCompare(b.sku));
  const bySale = new Map<string, { sku: string; units: number; availableAt: string; batch: string }>();
  for (const sold of outputs) {
    if (!demand.has(sold.sku) || data.stock.some(s => s.sku === sold.sku && s.free > 0) ||
        outputs.some(x => x.sku === sold.sku && x.batch !== sold.batch)) continue;
    const extra = outputs.find(x => x.batch === sold.batch && !demand.has(x.sku));
    const run = data.batches.find(b => b.id === sold.batch);
    if (extra && run) bySale.set(sold.sku, { sku: extra.sku, units: extra.quantity, availableAt: run.finish, batch: run.id });
  }
  return bySale;
}

// Enumerate decisions at the time of issue, never at the time of receipt.
// A run may consume several lots, create multiple *different* goods and feed
// later runs. It incurs its full charge once, even if only one output sells.
// An unfilled order contributes nothing. No fractional or speculative output.
function portfolios(data: Operations, m: AcceptedMandate, now: number, cash: bigint, nodeLimit: number, testInput = false) {
  const terms = new Map(data.terms.map(t => [t.id, t]));
  const excluded: string[] = [];
  const blocked = new Set<string>();
  const jobs = [...data.batches, ...data.orders].sort(earlier).filter(j => {
    const term = terms.get(j.term);
    const end = Date.parse("ship" in j ? j.ship : j.finish);
    const ok = term && term.status !== "revoked" && Date.parse(term.expires) > end &&
      time(j) > now && time(j) >= Date.parse(m.period!.startAt) && end < Date.parse(m.period!.endAt) &&
      ("ship" in j ? Date.parse(j.settle) < Date.parse(m.period!.endAt) : true) &&
      (term.status !== "pending" || Date.parse(term.decisionAt) > now && Date.parse(term.decisionAt) < time(j));
    if (!ok) excluded.push(j.id);
    return ok;
  });
  const free = new Map(data.stock.map(s => [s.sku, s.free]));
  const steps = jobs.map(job => {
    const lines = data.movements.filter(x => x.batch === job.id);
    const term = terms.get(job.term)!;
    return { job, fee: fixed(term.accessFee ?? "0"), pending: term.status === "pending" ? term.id : undefined,
      issues: "ship" in job ? [{ sku: job.sku, quantity: -job.units }] : lines.filter(x => x.quantity < 0),
      receipts: lines.filter(x => x.quantity > 0), outlay: fixed(job.outlay), costs: fixed(job.cost),
      proceeds: "ship" in job ? fixed(job.proceeds) : 0n };
  });
  const plans = [idle];
  const market = testInput ? undefined : unmatchedOutputs(data);
  let lead: { plan: Plan; output: NonNullable<ReturnType<typeof marketOutput>> } | undefined;
  function marketOutput(p: Plan) {
    if (!market?.size || p.pending) return;
    for (const j of p.jobs) if ("ship" in j && market.has(j.sku)) return market.get(j.sku);
  }
  let visited = 0, complete = true;
  // Balance is relative to opening stock. Retain the peak draw, even when
  // subsequent production replenishes the lot. This is the falsifiable count.
  function visit(index: number, p: Plan, balance: Map<string,number>, running: typeof steps) {
    if (index === steps.length || !complete) return;
    if (visited >= nodeLimit) { complete = false; return; }
    visited++;
    const step = steps[index]!, { job, issues, costs, proceeds, outlay, pending } = step;
    const available = new Map(balance);
    const later = running.filter(run => {
      if ("finish" in run.job && Date.parse(run.job.finish) > time(job)) return true;
      for (const x of run.receipts) available.set(x.sku, (available.get(x.sku) ?? 0) + x.quantity);
      return false;
    });
    // Explore the direct sale and the unmodified fallback first.
    visit(index + 1, p, available, later);
    const fee = step.fee && !p.jobs.some(j => j.term === job.term) ? step.fee : 0n;
    if (!complete || p.outlay + outlay + fee > cash || (p.pending && pending && p.pending !== pending)) return;
    if (testInput && pending) return;
    let shortage = p.shortage;
    const needs = new Map(p.needs);
    for (const x of issues) {
      const left = (available.get(x.sku) ?? 0) + x.quantity;
      const short = -left - (free.get(x.sku) ?? 0);
      if (short > 0) {
        blocked.add(x.sku);
        // Only a second, isolated search can relax one *production input*.
        // It cannot create saleable goods, rights, cash or a second remedy.
        if (!testInput || (shortage && x.sku !== shortage.sku) || ("ship" in job && short > (shortage?.extra ?? 0))) return;
        shortage = { sku: x.sku, by: shortage?.by ?? new Date(time(job)).toISOString(),
          extra: Math.max(short, shortage?.extra ?? 0) };
      }
      if (-left > (needs.get(x.sku) ?? 0)) needs.set(x.sku, -left);
      available.set(x.sku, left);
    }
    const next = { jobs: [...p.jobs, job], needs, shortage, net: p.net + proceeds - costs - fee,
      costs: p.costs + costs + fee, outlay: p.outlay + outlay + fee, pending: p.pending ?? pending };
    if ("ship" in job) {
      if (next.net > 0n) plans.push(next);
      // Retain even a losing run for the break-even question. It never
      // enters the feasible ranking on the strength of an unpriced sale.
      if (market?.size && (!lead || rank(next,lead.plan) < 0)) {
        const output = marketOutput(next);
        if (output) lead = { plan: next, output };
      }
    }
    visit(index + 1, next, available, "finish" in job ? [...later, step] : later);
  }
  visit(0, idle, new Map(), []);
  const buyer = lead && complete ? { ...lead.output, orders: describe(lead.plan).orders,
    decideBefore: new Date(time(lead.plan.jobs[0]!)).toISOString(), beforeSale: decimal(lead.plan.net),
    availableOutlay: decimal(cash - lead.plan.outlay) } : undefined;
  return { plans: plans.sort(rank), buyer, complete, visited, excluded, blockedInputs: [...blocked].sort().slice(0,32) };
}

// A pending term can justify one discriminating investigation. Price both
// branches AFTER ties have expired and the observation has consumed cash.
// Never infer joint probabilities or assume the current fallback survives.
function priceWait(data: Operations, plans: Plan[], immediate: Plan, cash: bigint) {
  let best: { term: string; cost: bigint; passBps: number; decisionAt: string; yes: Plan; no: Plan; score: bigint } | undefined;
  for (const t of data.terms) {
    if (t.status !== "pending") continue;
    const cost = fixed(t.checkCost), at = Date.parse(t.decisionAt);
    if (cost > cash || at >= Date.parse(data.validUntil)) continue;
    const survives = (p: Plan) => p.outlay + cost <= cash && (!p.jobs.length || time(p.jobs[0]!) > at);
    const no = plans.find(p => !p.pending && survives(p))!;
    const yes = plans.find(p => (!p.pending || p.pending === t.id) && survives(p))!;
    if (yes.net <= no.net) continue;
    const score = (no.net - cost) * 10000n + (yes.net - no.net) * BigInt(t.passBps);
    if (!best || score > best.score || (score === best.score && (cost < best.cost ||
        cost === best.cost && t.id < best.term)))
      best = { term: t.id, cost, passBps: t.passBps, decisionAt: t.decisionAt, yes, no, score };
  }
  if (!best) return;
  const { yes, no, cost, term, passBps, decisionAt, score } = best;
  const wait = {
    term, passBps, decisionAt, cost: decimal(cost), ifAccepted: describe(yes), ifRefused: describe(no),
    expected: decimal(score / 10000n), delayLoss: decimal(immediate.net - no.net),
    preferred: score / 10000n > immediate.net,
  };
  return { wait, yes, outlay: cost + (yes.outlay > no.outlay ? yes.outlay : no.outlay) };
}

export function productionProposal(data: Operations, m: AcceptedMandate, now: number, cash: bigint | null,
  nodeLimit = 32768, reconsideredAfter?: string): StrategyProposal | undefined {
  if (!m.period || !m.basis || cash === null || cash < 0n || now >= Date.parse(data.validUntil)) return;
  const { plans, buyer, ...search } = portfolios(data, m, now, cash, nodeLimit);
  const open = plans.filter(p => !p.pending);
  const immediate = open[0]!, direct = open.find(p => p.jobs.every(j => "ship" in j))!;
  const inquiry = search.complete ? priceWait(data, plans, immediate, cash) : undefined;
  const chosen = inquiry?.wait.preferred ? inquiry.yes : immediate;
  const value = inquiry?.wait.preferred ? inquiry.wait.expected : decimal(immediate.net);
  const outlay = inquiry?.wait.preferred ? inquiry.outlay : immediate.outlay;
  const rivals = inquiry?.wait.preferred ? plans.filter(p =>
    (!p.pending || p.pending === chosen.pending) && p.outlay + fixed(inquiry.wait.cost) <= cash &&
      (!p.jobs.length || time(p.jobs[0]!) > Date.parse(inquiry.wait.decisionAt))) : open;
  let threshold: ProductionReview["threshold"];
  for (const [sku, units] of [...chosen.needs].sort(([a],[b]) => a.localeCompare(b))) {
    const ifShort = rivals.find(p => (p.needs.get(sku) ?? 0) < units)!;
    const loss = chosen.net - ifShort.net;
    if (!threshold || loss > fixed(threshold.atRisk))
      threshold = { sku, units, ifShort: describe(ifShort), atRisk: decimal(loss) };
  }
  const preferred = describe(chosen);
  const flows = data.movements.flatMap(line => {
    const batch = data.batches.find(b => b.id === line.batch);
    return batch && preferred.batches.includes(batch.id)
      ? [{ ...line, at: line.quantity < 0 ? batch.start : batch.finish }] : [];
  }).sort((a,b) => Date.parse(a.at) - Date.parse(b.at) || a.batch.localeCompare(b.batch) || a.sku.localeCompare(b.sku));
  // Derive a negotiating limit without inventing a counterparty price.
  // Compare with the best schedule that does not require the right. Require
  // the full gross charge to fit cash even if every expected receipt fails.
  const rights = search.complete && !inquiry?.wait.preferred ? preferred.terms.map(id => {
    const outside = open.find(p => !p.jobs.some(j => j.term === id))!;
    const fee = fixed(data.terms.find(t => t.id === id)!.accessFee ?? "0");
    const advantage = chosen.net - outside.net, room = cash - chosen.outlay;
    return { id, fee: decimal(fee), without: decimal(outside.net), displaced: describe(outside).orders,
      economicLimit: decimal(fee + advantage), fundingLimit: decimal(fee + room) };
  }) : [];
  // Spend only the unused part of the node budget. A test can fail to
  // finish without invalidating a complete comparison of feasible schedules.
  const test = search.complete && search.blockedInputs.length && !inquiry?.wait.preferred
    ? portfolios(data, m, now, cash, nodeLimit - search.visited, true) : undefined;
  const lead = test?.complete ? test.plans.find(p => p.shortage && p.net > immediate.net) : undefined;
  const missingInput = lead?.shortage && {
    ...lead.shortage, orders: describe(lead).orders, batches: describe(lead).batches,
    beforeRemedy: decimal(lead.net), costToTie: decimal(lead.net - immediate.net), availableOutlay: decimal(cash - lead.outlay),
  };
  const inputSearch = test && { visited: test.visited, complete: test.complete };
  const missingBuyer = buyer && { ...buyer, netToTie: decimal(fixed(value) - fixed(buyer.beforeSale)) };
  const production: ProductionReview = { ...search, flows, rights, missingBuyer, missingInput, inputSearch, reconsideredAfter, versions: data.versions, expires: nextOperatingCut(data, now),
    direct: describe(direct), immediate: describe(immediate), preferred, threshold, wait: inquiry?.wait,
    alternative: describe(inquiry?.wait.preferred ? immediate : open[1] ?? idle) };
  const first = preferred.batches[0];
  const lever = first ? "Run " + first + " for " + preferred.orders.length + " orders"
    : preferred.orders.length ? "Fill from existing stock" : "Keep stock uncommitted";
  const countTest = threshold ? "Check for at least " + threshold.units + " free units of " + threshold.sku +
    ". Below that, reprice the remaining orders." : "Verify missing inputs, current terms and all-in cost.";
  const condition = inquiry?.wait.preferred ? "Resolve " + inquiry.wait.term + " before commitment. " : "";
  return { activity: "capacity", key: "production/" + sha256(production).slice(7), lever,
    source: "evidence_source_version:" + data.versions[0], exposure: "production", production,
    experiment: condition + countTest, cashRequired: decimal(outlay), projectedNet: value, objections: [] };
}

// A world read can falsify a forecast. A matching number never authenticates
// a sale, a right, a bank receipt or a promise to perform.
export function challengeCount(p: ProductionReview, companyId: string, world: PeWorldStateResult,
  since: string, sources: Pick<ResearchSignal, "sourceId" | "versionId">[]) {
  const cut = p.threshold;
  if (!cut) return;
  const series = world.metricSeries.filter(s => s.subjectType === "external_organization" && s.subjectId === companyId &&
    s.metricKey === cut.sku && s.unit === "available_units" && s.frequency === "instant" && s.active === true);
  if (series.length !== 1 || !series[0]?.id) return;
  const originals = sources.filter(s => p.versions.includes(s.versionId));
  if (originals.length !== p.versions.length) return;
  const uuid = z.uuid();
  const counts = world.metricObservations.filter(o => series[0]!.id === o.metricSeriesId &&
    uuid.safeParse(o.evidenceSourceId).success && !originals.some(s => s.sourceId === o.evidenceSourceId) &&
    uuid.safeParse(o.evidenceVersionId).success &&
    sources.some(s => s.sourceId === o.evidenceSourceId && s.versionId === o.evidenceVersionId) &&
    typeof o.periodStart === "string" && Date.parse(o.periodStart) === Date.parse(String(o.periodEnd)) &&
    o.valueType === "number" && typeof o.valueNumeric === "string" && /^\d{1,20}(?:\.\d{1,12})?$/.test(o.valueNumeric) &&
    typeof o.periodEnd === "string" && Date.parse(o.periodEnd) >= Date.parse(since) &&
    Date.parse(o.periodEnd) <= Date.parse(world.validAt) && !o.supersededAt &&
    typeof o.evidenceVersionId === "string" && !p.versions.includes(o.evidenceVersionId));
  if (!counts.length) return;
  // An older low count must not defeat its correction. At the most recent
  // instant take the lower conflicting quantity for a conservative challenge.
  const latest = Math.max(...counts.map(o => Date.parse(String(o.periodEnd))));
  const current = counts.filter(o => Date.parse(String(o.periodEnd)) === latest);
  const floor = current.map(o => fixed(String(o.valueNumeric)) / fixed("1")).reduce((a,b) => a < b ? a : b);
  if (floor < BigInt(cut.units)) return { status: "short" as const, limit: Number(floor) };
  if (current.length === 1 && world.temporalCompleteness.status === "complete")
    return { status: "supported" as const };
}
