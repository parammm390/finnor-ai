import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import { z } from "zod";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import type { ProductionReview } from "../../shared-types/src/production-comparison";
import type { PeWorldStateResult } from "../../shared-types/src/operational-queries";
import { sha256 } from "../../planning/src/canonical";
import { decimal, fixed } from "./mandate-intake";
import { nextOperatingCut, type Operations } from "./strategy-operations";
import { compareExchange } from "./reciprocal-delivery";

type Run = Operations["batches"][number];
type Order = Operations["orders"][number];
type Job = Run | Order;
type Plan = {
  jobs: Job[]; mask: number; net: bigint; outlay: bigint; costs: bigint;
  needs: Map<string,number>; pending?: string; second?: string;
  shortage?: { sku: string; by: string; extra: number };
};
const time = (job: Job) => Date.parse("ship" in job ? job.ship : job.start);
const earlier = (a: Job, b: Job) => time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const rank = (a: Plan, b: Plan) => a.net !== b.net ? a.net > b.net ? -1 : 1
  : a.outlay !== b.outlay ? a.outlay < b.outlay ? -1 : 1 : a.jobs.length - b.jobs.length;
const idle: Plan = { jobs: [], mask: 0, net: 0n, costs: 0n, outlay: 0n, needs: new Map() };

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
  const demand = new Set([...data.orders.flatMap(o => [o.sku, ...o.additional?.map(x => x.sku) ?? []]),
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

type Choice = { mask: number; count: number; net: bigint; outlay: bigint };

// Replacing a set of deliveries by the same number on the same terms,
// dates and physical draw leaves all subsequent jobs possible. The swap
// also works in BOTH branches if these deliveries precede an answer.
// Keep the best two at every affordable outlay to preserve the runner-up.
// Never group conversions, or sales with different timing or rights.
function deliveryChoices(orders: Order[], start: number, cash: bigint, spendNode: () => boolean) {
  let choices: Choice[] = [{ mask: 0, count: 0, net: 0n, outlay: 0n }];
  for (const [i, job] of orders.entries()) {
    const net = fixed(job.proceeds) - fixed(job.cost), cost = fixed(job.outlay);
    const next = [...choices];
    for (const p of choices) {
      if (!spendNode()) return [];
      if (p.outlay + cost <= cash) next.push({ mask: p.mask | (1 << (start + i)), count: p.count + 1,
        net: p.net + net, outlay: p.outlay + cost });
    }
    next.sort((a,b) => a.count - b.count || (a.net !== b.net ? a.net > b.net ? -1 : 1
      : a.outlay === b.outlay ? 0 : a.outlay < b.outlay ? -1 : 1));
    let count = -1, first = cash + 1n, second = cash + 1n;
    choices = next.filter(p => {
      if (p.count !== count) { count = p.count; first = second = cash + 1n; }
      // Two distinct predecessors at no greater cost dominate this set.
      // A lower-margin, more liquid set may still win under a cash limit.
      if (second <= p.outlay) return false;
      if (p.outlay < first) { second = first; first = p.outlay; }
      else second = p.outlay;
      return true;
    });
  }
  return choices.filter(c => c.count);
}

// Enumerate decisions at the time of issue, never at the time of receipt.
// A run may consume several lots, create multiple *different* goods and feed
// later runs. It incurs its full charge once, even if only one output sells.
// An unfilled order contributes nothing. No fractional or speculative output.
function portfolios(data: Operations, m: AcceptedMandate, now: number, cash: bigint, nodeLimit: number, testInput = false, keepInvoices = false) {
  const terms = new Map(data.terms.map(t => [t.id, t]));
  const excluded: string[] = [];
  const blocked = new Set<string>();
  const jobs = [...data.batches, ...data.orders].sort(earlier).filter(j => {
    const term = terms.get(j.term);
    const end = Date.parse("ship" in j ? j.ship : j.finish);
    const ok = !data.checks?.some(c => c.target === "job" && c.id === j.id && c.status !== "met") &&
      term && term.status !== "revoked" && Date.parse(term.expires) > end &&
      time(j) > now && time(j) >= Date.parse(m.period!.startAt) && end < Date.parse(m.period!.endAt) &&
      ("ship" in j ? Date.parse(j.settle) < Date.parse(m.period!.endAt) : true) &&
      (term.status !== "pending" || Date.parse(term.decisionAt) > now && Date.parse(term.decisionAt) < time(j) &&
        Date.parse(term.decisionAt) < Date.parse(data.validUntil) && fixed(term.checkCost) <= cash);
    if (!ok) excluded.push(j.id);
    return ok;
  });
  const free = new Map(data.stock.map(s => [s.sku, s.free]));
  const steps = jobs.map((job, i) => {
    const lines = data.movements.filter(x => x.batch === job.id);
    const term = terms.get(job.term)!;
    return { job, members: [job], mask: 1 << i, fee: fixed(term.accessFee ?? "0"), pending: term.status === "pending" ? term.id : undefined,
      issues: "ship" in job ? [job, ...job.additional ?? []].map(x => ({ sku: x.sku, quantity: -x.units }))
        : lines.filter(x => x.quantity < 0),
      receipts: lines.filter(x => x.quantity > 0), outlay: fixed(job.outlay), costs: fixed(job.cost),
      proceeds: "ship" in job ? fixed(job.proceeds) : 0n };
  });
  // Up to 32 dated jobs. A bit identifies an actual job, not a resource
  // or dollar amount. Equal cash is insufficient to prove equal commitments.
  const gates = testInput ? [] : data.terms.flatMap(t => {
    if (t.status !== "pending" || !steps.some(s => s.pending === t.id)) return [];
    const at = Date.parse(t.decisionAt), cost = fixed(t.checkCost);
    const early = jobs.reduce((mask,j,i) => time(j) <= at ? mask | (1 << i) : mask, 0);
    return [{ term: t.id, decisionAt: t.decisionAt, passBps: t.passBps, cost, early }];
  }).sort((a,b) => Date.parse(a.decisionAt) - Date.parse(b.decisionAt));
  const plans = [idle];
  const market = testInput ? undefined : unmatchedOutputs(data);
  let lead: { plan: Plan; output: NonNullable<ReturnType<typeof marketOutput>> } | undefined;
  function marketOutput(p: Plan) {
    if (!market?.size || p.pending) return;
    for (const j of p.jobs) if ("ship" in j && market.has(j.sku)) return market.get(j.sku);
  }
  let visited = 0, complete = true;
  function spendNode() {
    if (visited >= nodeLimit) { complete = false; return false; }
    visited++;
    return true;
  }
  // Combine whole choices once, before crossing them with earlier decisions.
  // Only adjacent identical demands qualify, so no batch crosses a delivery.
  const decisions: (typeof steps)[] = [];
  for (let i = 0; i < steps.length && complete; i++) {
    const step = steps[i]!, j = step.job;
    const group: Order[] = [];
    if ("ship" in j) {
      for (let k = i; k < jobs.length; k++) {
        const o = jobs[k]!;
        if (!("ship" in o) || o.additional || o.sku !== j.sku || o.units !== j.units ||
            o.term !== j.term || o.ship !== j.ship || o.settle !== j.settle) break;
        group.push(o);
      }
    }
    if (keepInvoices || group.length < 3) { decisions.push([step]); continue; }
    const choices = deliveryChoices(group, i, cash, spendNode);
    const variants = choices.map(c => {
      const members = group.filter((_,k) => c.mask & (1 << (i + k)));
      const costs = members.reduce((sum,o) => sum + fixed(o.cost), 0n);
      return { ...step, members, mask: c.mask, costs, proceeds: c.net + costs, outlay: c.outlay,
        issues: step.issues.map(line => ({ ...line, quantity: line.quantity * c.count })) };
    });
    if (variants.length) decisions.push(variants);
    i += group.length - 1;
  }
  // Balance is relative to opening stock. Retain the peak draw, even when
  // subsequent production replenishes the lot. This is the falsifiable count.
  function visit(index: number, p: Plan, balance: Map<string,number>, running: typeof steps) {
    if (index === decisions.length || !complete || !spendNode()) return;
    visit(index + 1, p, balance, running);
    for (const [k, step] of decisions[index]!.entries()) {
      if (!complete || (k > 0 && !spendNode())) return;
      take(index, step, p, balance, running);
    }
  }
  function take(index: number, step: typeof steps[number], p: Plan, balance: Map<string,number>, running: typeof steps) {
    const { job, issues, costs, proceeds, outlay, pending } = step;
    const available = new Map(balance);
    const later = running.filter(run => {
      if ("finish" in run.job && Date.parse(run.job.finish) > time(job)) return true;
      for (const x of run.receipts) available.set(x.sku, (available.get(x.sku) ?? 0) + x.quantity);
      return false;
    });
    const fee = step.fee && !p.jobs.some(j => j.term === job.term) ? step.fee : 0n;
    if (!complete || p.outlay + outlay + fee > cash || (gates.length !== 2 && p.pending && pending && p.pending !== pending)) return;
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
    const next = { jobs: [...p.jobs, ...step.members], mask: p.mask | step.mask, needs, shortage, net: p.net + proceeds - costs - fee,
      costs: p.costs + costs + fee, outlay: p.outlay + outlay + fee, pending: p.pending ?? pending,
      second: p.second ?? (p.pending && pending !== p.pending ? pending : undefined) };
    // Refusal can strand earlier costs even if no customer takes delivery.
    // Every open prefix can be the best available damage control. In the
    // approval branch even a losing sale can recover some of a sunk cost.
    if (gates.length || ("ship" in job && next.net > 0n)) plans.push(next);
    if ("ship" in job) {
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
  return { plans: plans.sort(rank), gates, buyer, complete, visited, excluded, blockedInputs: [...blocked].sort().slice(0,32) };
}

type Gate = ReturnType<typeof portfolios>["gates"][number];
type Option = { gate: Gate; yes: Plan; no: Plan; score: bigint; outlay: bigint; stopAll: bigint };
const scale = 10000n;
const down = (score: bigint) => score >= 0n ? score / scale : (score - scale + 1n) / scale;
const expected = (g: Gate, yes: Plan, no: Plan) =>
  (no.net - g.cost) * scale + (yes.net - no.net) * BigInt(g.passBps);

// The check can run alongside real work. Join the best two continuations
// by their EXACT decisions through the answer time. A batch started before
// the answer stays in both worlds, including its cost and remaining outputs.
// No joint probability assumptions. Only one gate can be investigated.
function priceWait(gates: Gate[], plans: Plan[], cash: bigint) {
  let best: Option | undefined;
  for (const gate of gates) {
    const afterRefusal = new Map<number,Plan>();
    for (const p of plans) {
      if (p.pending || p.outlay + gate.cost > cash) continue;
      const early = p.mask & gate.early;
      if (!afterRefusal.has(early)) afterRefusal.set(early, p);
    }
    const stopNo = afterRefusal.get(0)!;
    const stopYes = plans.find(p => !p.second && p.pending === gate.term && !(p.mask & gate.early) &&
      p.outlay + gate.cost <= cash && p.net > stopNo.net) ?? stopNo;
    const stopAll = down(expected(gate, stopYes, stopNo));
    const seen = new Set<number>();
    for (const yes of plans) {
      if (yes.second || yes.pending !== gate.term || yes.outlay + gate.cost > cash) continue;
      const early = yes.mask & gate.early;
      if (seen.has(early)) continue;
      seen.add(early);
      const no = afterRefusal.get(early);
      if (!no || yes.net <= no.net) continue;
      const score = expected(gate,yes,no);
      const outlay = gate.cost + (yes.outlay > no.outlay ? yes.outlay : no.outlay);
      if (!best || score > best.score || (score === best.score && (outlay < best.outlay ||
          outlay === best.outlay && (no.net > best.no.net || no.net === best.no.net && gate.term < best.gate.term))))
        best = { gate, yes, no, score, outlay, stopAll };
    }
  }
  return best;
}

// For one fixed path through the second reply, take the best continuation
// in each allowed state. Only the first reply can affect that path. Its
// earlier prefix, through the first reply, must match in all four states.
function pricePair(gates: Gate[], plans: Plan[], cash: bigint) {
  if (gates.length !== 2) return;
  const [a,b] = [gates[0]!, gates[1]!];
  const cost = a.cost + b.cost;
  if (cost > cash) return;
  const low = Math.max(0, a.passBps + b.passBps - 10000), high = Math.min(a.passBps, b.passBps);
  type Outcomes = [Plan, Plan, Plan, Plan];
  const available = new Map<number, Partial<Outcomes>>();
  for (const plan of plans) {
    if (cost + plan.outlay > cash) continue;
    const throughSecond = plan.mask & b.early;
    const needs = plan.second ? 3 : !plan.pending ? 0 : plan.pending === a.term ? 1 : 2;
    const group = available.get(throughSecond) ?? [];
    for (let state = 0; state < 4; state++) if ((state & needs) === needs) group[state] ??= plan;
    available.set(throughSecond, group);
  }
  const branch = (no: Plan, yes: Plan) => ({ no, yes, gain: yes.net - no.net,
    outlay: no.outlay > yes.outlay ? no.outlay : yes.outlay });
  type Branch = ReturnType<typeof branch>;
  const choices = new Map<number,{ refused: Branch[]; accepted: Branch[] }>();
  for (const [throughSecond, [neither, first, second, both]] of available) {
    const common = throughSecond & a.early;
    const pair = choices.get(common) ?? { refused: [], accepted: [] };
    if (neither && second) pair.refused.push(branch(neither, second));
    if (first && both) pair.accepted.push(branch(first, both));
    choices.set(common, pair);
  }

  let best: { payoffs: Outcomes; score: bigint; upper: bigint; outlay: bigint; common: number } | undefined;
  // Moving probability from the two single grants to both and neither
  // changes expected net by the difference in gains from the second grant.
  // For each refusal path, accepted paths split at that gain. On either
  // side the worst overlap is known. Two sorted sweeps keep the best
  // matching path at that endpoint, avoiding a quadratic product.
  const byGain = (x: Branch, y: Branch) => x.gain < y.gain ? -1 : x.gain > y.gain ? 1 : 0;
  for (const [common, {refused, accepted}] of choices) {
    refused.sort(byGain);
    accepted.sort(byGain);
    for (const ascending of [true, false]) {
      const limit = ascending ? high : low;
      const acceptValue = (p: Branch) => BigInt(a.passBps) * p.no.net + BigInt(limit) * p.gain;
      if (!ascending) { refused.reverse(); accepted.reverse(); }
      let i = 0, chosen: Branch | undefined;
      for (const r of refused) {
        while (i < accepted.length && (ascending ? accepted[i]!.gain <= r.gain : accepted[i]!.gain >= r.gain)) {
          const p = accepted[i++]!;
          if (!chosen || acceptValue(p) > acceptValue(chosen) ||
              (acceptValue(p) === acceptValue(chosen) && p.outlay < chosen.outlay)) chosen = p;
        }
        if (!chosen) continue;
        const score = acceptValue(chosen) + BigInt(10000 - a.passBps) * r.no.net +
          BigInt(b.passBps - limit) * r.gain - cost * scale;
        const outlay = cost + (r.outlay > chosen.outlay ? r.outlay : chosen.outlay);
        if (!best || score > best.score || (score === best.score && outlay < best.outlay)) {
          const upper = score + BigInt(ascending ? low - high : high - low) * (chosen.gain - r.gain);
          best = { payoffs: [r.no, chosen.no, r.yes, chosen.yes], score, upper, outlay, common };
        }
      }
    }
  }
  return best && { ...best, a, b, low, high, cost };
}

// One fixed-point quantum above the competing forecast. A null threshold
// means even certainty would not beat it. Never round a probability up
// to make a marginal plan look viable.
export function passThreshold(wait: NonNullable<ProductionReview["wait"]>, rival: string) {
  const no = fixed(wait.ifRefused.net), spread = fixed(wait.ifAccepted.net) - no;
  const needed = (fixed(rival) + fixed(wait.cost) - no + 1n) * scale;
  if (spread <= 0n || needed > spread * scale) return null;
  return needed <= 0n ? 0 : Number((needed + spread - 1n) / spread);
}

function describeWait(option: Option, immediate: Plan, plans: Plan[]) {
  const { yes, no, gate, score, stopAll } = option;
  const common = plans.find(p => p.mask === (yes.mask & gate.early))!;
  const wait = {
    term: gate.term, passBps: gate.passBps, decisionAt: gate.decisionAt, cost: decimal(gate.cost),
    ifAccepted: describe(yes), ifRefused: describe(no), common: describe(common),
    stopAll: decimal(stopAll), refusalAfterCheck: decimal(no.net - gate.cost),
    delayLoss: decimal(immediate.net - no.net), expected: decimal(down(score)), preferred: down(score) > immediate.net,
  };
  return { ...wait, minimumPassBps: passThreshold(wait, decimal(immediate.net)) };
}

export function productionProposal(data: Operations, m: AcceptedMandate, now: number, cash: bigint | null,
  nodeLimit = 32768, reconsideredAfter?: string): StrategyProposal | undefined {
  if (!m.period || !m.basis || cash === null || cash < 0n || now >= Date.parse(data.validUntil)) return;
  const { plans, gates, buyer, ...search } = portfolios(data, m, now, cash, nodeLimit);
  const open = plans.filter(p => !p.pending);
  const immediate = open[0]!, direct = open.find(p => p.jobs.every(j => "ship" in j))!;
  const option = search.complete && gates.length ? priceWait(gates, plans, cash) : undefined;
  const single = option && describeWait(option, immediate, plans);
  const prior = single?.preferred ? fixed(single.expected) : immediate.net;
  const pair = search.complete && gates.length === 2 ? pricePair(gates, plans, cash) : undefined;
  const joint = pair && down(pair.score) > prior ? {
    terms: [pair.a.term, pair.b.term], rates: [pair.a.passBps, pair.b.passBps], cost: decimal(pair.cost),
    overlap: [pair.low, pair.high], decisionAt: pair.a.decisionAt,
    lower: decimal(down(pair.score)), upper: decimal(down(pair.upper)), fallback: decimal(prior),
    common: describe(plans.find(p => p.mask === pair.common)!),
    ...(Date.parse(pair.a.decisionAt) < Date.parse(pair.b.decisionAt) && {
      later: { decisionAt: pair.b.decisionAt,
        afterRefusal: describe(plans.find(p => p.mask === (pair.payoffs[0].mask & pair.b.early))!),
        afterAcceptance: describe(plans.find(p => p.mask === (pair.payoffs[1].mask & pair.b.early))!) },
    }),
    neither: describe(pair.payoffs[0]), first: describe(pair.payoffs[1]),
    second: describe(pair.payoffs[2]), both: describe(pair.payoffs[3]),
  } : undefined;
  const wait = joint && single ? { ...single, preferred: false } : single;
  // Losing one right need not eliminate every other pending term.
  const remaining = wait?.preferred && gates.length > 1
    ? priceWait(gates.filter(g => g.term !== wait.term), plans, cash) : undefined;
  const otherCheck = remaining && down(remaining.score) > immediate.net
    ? { term: remaining.gate.term, decisionAt: remaining.gate.decisionAt, cost: decimal(remaining.gate.cost),
        expected: decimal(down(remaining.score)), outlay: decimal(remaining.outlay),
        ifAccepted: describe(remaining.yes), ifRefused: describe(remaining.no) } : undefined;
  const chosen = joint ? pair!.payoffs[3] : wait?.preferred ? option!.yes : immediate;
  const value = joint?.lower ?? decimal(prior);
  const outlay = joint ? pair!.outlay : wait?.preferred ? option!.outlay : immediate.outlay;
  const needs = new Map(chosen.needs);
  for (const plan of joint ? pair!.payoffs : wait?.preferred ? [option!.no] : [])
    for (const [sku, units] of plan.needs) needs.set(sku, Math.max(needs.get(sku) ?? 0, units));
  const requiredStock = [...needs].sort(([a],[b]) => a.localeCompare(b)).map(([sku, units]) => ({ sku, units }));
  let threshold: ProductionReview["threshold"];
  for (const {sku, units} of requiredStock) {
    const fits = (p: Plan) => (p.needs.get(sku) ?? 0) < units;
    const fallback = open.find(fits)!;
    const other = search.complete && gates.length ? priceWait(gates,plans.filter(fits),cash) : undefined;
    const together = search.complete && gates.length === 2 ? pricePair(gates, plans.filter(fits), cash) : undefined;
    const contingent = together && down(together.score) > fallback.net && (!other || down(together.score) > down(other.score))
      ? { term: "both checks", expected: decimal(down(together.score)) }
      : other && down(other.score) > fallback.net
      ? { term: other.gate.term, expected: decimal(down(other.score)) } : undefined;
    const loss = fixed(value) - (contingent ? fixed(contingent.expected) : fallback.net);
    if (!threshold || loss > fixed(threshold.atRisk))
      threshold = { sku, units, ifShort: describe(fallback), contingent, atRisk: decimal(loss) };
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
  const rights = search.complete && !joint && !wait?.preferred ? preferred.terms.map(id => {
    const outside = open.find(p => !p.jobs.some(j => j.term === id))!;
    const fee = fixed(data.terms.find(t => t.id === id)!.accessFee ?? "0");
    const advantage = chosen.net - outside.net, room = cash - chosen.outlay;
    return { id, fee: decimal(fee), without: decimal(outside.net), displaced: describe(outside).orders,
      economicLimit: decimal(fee + advantage), fundingLimit: decimal(fee + room) };
  }) : [];
  // Spend only the unused part of the node budget. A test can fail to
  // finish without invalidating a complete comparison of feasible schedules.
  const test = search.complete && search.blockedInputs.length && !joint && !wait?.preferred
    ? portfolios(data, m, now, cash, nodeLimit - search.visited, true) : undefined;
  const lead = test?.complete ? test.plans.find(p => p.shortage && p.net > immediate.net) : undefined;
  const missingInput = lead?.shortage && {
    ...lead.shortage, orders: describe(lead).orders, batches: describe(lead).batches,
    beforeRemedy: decimal(lead.net), costToTie: decimal(lead.net - immediate.net), availableOutlay: decimal(cash - lead.outlay),
  };
  const inputSearch = test && { visited: test.visited, complete: test.complete };
  const missingBuyer = buyer && { ...buyer, netToTie: decimal(fixed(value) - fixed(buyer.beforeSale)) };
  // Preserve whole invoice identities in the second search. Equal profit
  // and stock draw alone say nothing about which receivable can clear.
  const ceiling = m.basis.fundingCap && m.basis.approvalLimit
    ? [m.basis.fundingCap,m.basis.approvalLimit].map(fixed).reduce((a,b) => a < b ? a : b) : cash;
  const left = nodeLimit - search.visited - (test?.visited ?? 0);
  const possible = !data.exchangeRefused && search.complete && left > 0 && ceiling > cash && data.batches.some(b =>
    data.orders.some(o => !o.encumbered && (o.term === b.term || o.advance) && Date.parse(o.ship) < Date.parse(b.start)));
  const larger = possible ? portfolios(data,m,now,ceiling,left,false,true) : undefined;
  const found = larger?.complete ? compareExchange(m,data,larger.plans,describe,now,cash,ceiling,fixed(value),left-larger.visited,
    joint || wait?.preferred ? undefined : { outlay: immediate.outlay, firstUse: preferred.firstUse }) : undefined;
  const exchangeSearch = larger && { visited: larger.visited + (found?.visited ?? 0), complete: !!found?.complete };
  const production: ProductionReview = { ...search, ...(data.checks && { checks:data.checks }), exchange: found?.exchange, exchangeSearch, flows, rights, joint, otherCheck, missingBuyer, missingInput, inputSearch, reconsideredAfter, versions: data.versions, expires: nextOperatingCut(data, now),
    direct: describe(direct), immediate: describe(immediate), preferred, threshold, requiredStock, wait,
    alternative: describe(joint || wait?.preferred ? immediate : open[1] ?? idle) };
  const first = preferred.batches[0];
  const lever = joint?.later ? "Compare two checks with different reply dates"
    : joint ? "Compare two concurrent rights checks" : first ? "Run " + first + " for " + preferred.orders.length + " orders"
    : preferred.orders.length ? "Fill from existing stock" : "Keep stock uncommitted";
  const countTest = threshold ? "Check for at least " + threshold.units + " free units of " + threshold.sku +
    ". Below that, reprice the remaining orders." : "Verify missing inputs, current terms and all-in cost.";
  const condition = joint?.later
    ? "Verify both terms. Only the first reply can change work through " + joint.later.decisionAt +
      ". The forecast after both fees ranges from " + joint.lower + " to " + joint.upper + ". No commitment authorized. "
    : joint ? "Verify both terms. With unknown dependence the net forecast ranges from " +
    joint.lower + " to " + joint.upper + " after fees of " + joint.cost + ". The best plan with at most one check projects " +
    joint.fallback + ". " : wait?.preferred
    ? "Verify " + wait.term + " and the common commitments before relying on either outcome. " : "";
  const hold = data.checks?.find(c => c.status !== "met");
  const verify = hold ? "Check " + hold.key + " (" + hold.unit + ") for " + hold.id +
    " before reconsidering the " + hold.target + ". " : "";
  return { activity: "capacity", key: "production/" + sha256(production).slice(7), lever,
    source: "evidence_source_version:" + data.versions[0], exposure: "production", production,
    experiment: (verify + condition + countTest).slice(0,512), cashRequired: decimal(outlay), projectedNet: value, objections: [] };
}

// A world read can falsify a forecast. A matching number never authenticates
// a sale, a right, a bank receipt or a promise to perform.
export function challengeCount(p: ProductionReview, companyId: string, world: PeWorldStateResult,
  since: string, sources: Pick<ResearchSignal, "sourceId" | "versionId">[],
  cut: { sku: string; units: number } | undefined = p.threshold) {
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
