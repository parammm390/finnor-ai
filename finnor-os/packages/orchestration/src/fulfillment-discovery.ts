import { FulfillmentFacts, FulfillmentReview, type Allocation } from "../../shared-types/src/fulfillment-discovery";

type Mode = "solo" | "isolated" | "manager" | "peer";
type Witness = { plan: Allocation[]; revenueCents: number; costCents: number; contributionCents: number };
type Worker = { floor: number; search: Generator<Witness | null>; done: boolean };
export const SEARCH_LIMIT = 16_384;
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// No pre-selected opportunities. Join the book of unserved demand to the
// physical stock and freight records, including the cost of every sold unit.
function prepare(facts: FulfillmentFacts) {
  return facts.requests.map(request => {
    const routes = facts.lots.flatMap((lot, i) => lot.sku !== request.sku || lot.units <= lot.held ? [] :
      facts.lanes.flatMap((lane, j) => lane.from === lot.site && lane.to === request.destination &&
        lot.readyDay + lane.days <= request.dueDay &&
        (request.splitAllowed || Math.min(lot.units - lot.held, lane.capacity) >= request.units) ? [{
          i, j, lotId: lot.id, laneId: lane.id, cost: lot.unitCostCents + lane.unitCostCents,
        }] : []));
    routes.sort((a, b) => a.cost - b.cost || cmp(a.lotId, b.lotId) || cmp(a.laneId, b.laneId));
    // Ignoring shared capacity and assuming the cheapest route for every
    // unit can only overstate the contribution of a fulfilled request.
    // Can this one order physically ship? At a site, every route
    // usable by a late lot also works for every earlier lot in this
    // book. Giving the least flexible lots first pick is exact for
    // quantity, regardless of prices. Distinct sites never share a lane.
    let missing = request.units;
    if (request.splitAllowed) {
      const slots = facts.lanes.map(l => l.capacity);
      const lots = [...new Set(routes.map(r => r.i))]
        .sort((a,b) => facts.lots[b]!.readyDay - facts.lots[a]!.readyDay);
      for (const i of lots) {
        let free = facts.lots[i]!.units - facts.lots[i]!.held;
        for (const r of routes) {
          if (r.i !== i || !free) continue;
          const take = Math.min(free, slots[r.j]!);
          missing -= take;
          free -= take;
          slots[r.j]! -= take;
        }
        if (missing <= 0) break;
      }
    } else if (routes.length) missing = 0;
    const upper = missing > 0 ? 0 :
      request.units * (request.unitPriceCents - (routes[0]?.cost ?? request.unitPriceCents));
    return { request, routes, upper };
  }).filter(order => order.upper > 0)
    .sort((a, b) => b.upper - a.upper || cmp(a.request.id, b.request.id));
}

// Partition by including/excluding the first orders. Each worker owns its
// own inventory, cash and reservation state. Only a feasible lower bound
// crosses partitions. A branch yields before expansion, including dead ends.
function explorer(facts: FulfillmentFacts, cash: number, book: ReturnType<typeof prepare>, prefix: number, mask: number) {
  const stock = facts.lots.map(l => l.units - l.held);
  const capacity = facts.lanes.map(l => l.capacity);
  const path: Allocation[] = [];
  const required = (k: number) => k < prefix && Boolean(mask & (1 << k));
  const excluded = (k: number) => k < prefix && !required(k);
  const upper = Array<number>(book.length + 1).fill(0);
  for (let k = book.length - 1; k >= 0; --k) upper[k] = upper[k + 1]! + (excluded(k) ? 0 : book[k]!.upper);

  // A relaxed market can buy the cheapest stock and freight independently
  // and sell individual units to the highest bidders. For any volume it
  // earns at least as much as a legal plan of that volume. Marginal gains
  // never increase, and pre-sale spend never decreases.
  const prices = book.map(({request}, i) => ({i, ...request})).sort((a,b) => b.unitPriceCents - a.unitPriceCents);
  const ranked = (rows: { unitCostCents: number }[]) =>
    rows.map(({unitCostCents}, i) => ({i, unitCostCents})).sort((a,b) => a.unitCostCents - b.unitCostCents);
  const lots = ranked(facts.lots), lanes = ranked(facts.lanes);
  function relaxed(k: number, balance: number) {
    let gain = 0, l = 0, t = 0, available = 0, slots = 0;
    for (const bid of prices) {
      if (bid.i < k || excluded(bid.i)) continue;
      let wanted = bid.units;
      while (wanted) {
        while (!available && l < lots.length) available = stock[lots[l++]!.i]!;
        while (!slots && t < lanes.length) slots = capacity[lanes[t++]!.i]!;
        if (!available || !slots) return gain;
        const rate = lots[l-1]!.unitCostCents + lanes[t-1]!.unitCostCents;
        if (rate >= bid.unitPriceCents || rate > balance) return gain;
        const n = Math.min(available, slots, wanted, rate ? Math.floor(balance / rate) : wanted);
        gain += n * (bid.unitPriceCents - rate);
        balance -= n * rate;
        available -= n;
        slots -= n;
        wanted -= n;
      }
    }
    return gain;
  }

  // Further bounds for the remaining portfolio relax the problem three different
  // ways. Each stock unit can earn at most its best remaining margin, and
  // the same is true of a freight slot. Each order gets its cheapest live
  // route, ignoring competition from other orders. Taking the minimum is
  // safe even when filling a profitable order requires a loss on some units.
  const lotMargin = stock.map(() => 0);
  const laneMargin = capacity.map(() => 0);
  function remaining(k: number, balance: number) {
    lotMargin.fill(0);
    laneMargin.fill(0);
    let orders = 0;
    for (let o = k; o < book.length; ++o) {
      if (excluded(o)) continue;
      const { request: q, routes } = book[o]!;
      const needed = q.splitAllowed ? 1 : q.units;
      let cheapest: number | undefined;
      let seenLots = 0, seenLanes = 0, free = 0, space = 0;
      for (const { i, j, cost } of routes) {
        if (stock[i]! < needed || capacity[j]! < needed) continue;
        if (cheapest === undefined) {
          if (cost * q.units > balance || cost >= q.unitPriceCents) break;
          cheapest = cost;
        }
        if (!(seenLots & (1 << i))) { free += stock[i]!; seenLots |= 1 << i; }
        if (!(seenLanes & (1 << j))) { space += capacity[j]!; seenLanes |= 1 << j; }
        const margin = q.unitPriceCents - cost;
        lotMargin[i] = Math.max(lotMargin[i]!, margin);
        laneMargin[j] = Math.max(laneMargin[j]!, margin);
      }
      if (cheapest !== undefined && Math.min(free, space) >= q.units)
        orders += q.units * (q.unitPriceCents - cheapest);
    }
    return Math.min(orders,
      stock.reduce((n, units, i) => n + units * lotMargin[i]!, 0),
      capacity.reduce((n, units, j) => n + units * laneMargin[j]!, 0));
  }

  // Two completed prefixes reaching the same remaining inventory and
  // freight slots have spent exactly the same (additive unit costs). The
  // higher-revenue one dominates. Keep this cache local to one search.
  const visited = book.map(() => new Map<string, number>());
  function* visit(k: number, revenue: number, cost: number): Generator<Witness | null> {
    yield null;
    if (k === book.length || revenue - cost + upper[k]! <= state.floor) return;
    const marketBound = revenue - cost + relaxed(k, cash - cost);
    if (marketBound <= state.floor) return;
    const ceiling = Math.min(marketBound, revenue - cost + (k ? remaining(k, cash - cost) : upper[k]!));
    if (ceiling <= state.floor) return;
    if (k > 0) {
      const key = String.fromCharCode(...stock, ...capacity);
      const seen = visited[k]!;
      if ((seen.get(key) ?? -1) >= revenue) return;
      seen.set(key, revenue);
    }
    const { request, routes } = book[k]!;
    const sale = request.unitPriceCents * request.units;

    // Increasing route index removes permutations of the same shipment.
    function* fill(start: number, left: number, spent: number): Generator<Witness | null> {
      for (let r = start; r < routes.length; ++r) {
        yield null;
        const { i, j, lotId, laneId, cost: rate } = routes[r]!;
        const minSpend = spent + left * rate;
        if (minSpend > cash || minSpend - cost >= sale ||
            revenue + sale - minSpend + upper[k + 1]! <= state.floor) break;
        const max = Math.min(left, stock[i]!, capacity[j]!);
        for (let units = max; units >= (request.splitAllowed ? 1 : left); --units) {
          const next = spent + rate * units;
          stock[i]! -= units;
          capacity[j]! -= units;
          path.push({ requestId: request.id, lotId, laneId, units });
          if (left === units) {
            const gain = revenue + sale - next;
            // Remaining orders are optional in the global problem. A
            // completed prefix can stand on its own as an incumbent.
            if (gain > state.floor) yield { plan: path.slice(), revenueCents: revenue + sale, costCents: next, contributionCents: gain };
            yield* visit(k + 1, revenue + sale, next);
          } else {
            yield null;
            yield* fill(r + 1, left - units, next);
          }
          path.pop();
          capacity[j]! += units;
          stock[i]! += units;
          // A descendant (or a peer) may have attained the entire
          // parent's upper bound. Stop enumerating equivalent routings.
          if (state.floor >= ceiling) return;
        }
      }
    }
    if (!excluded(k)) yield* fill(0, request.units, cost);
    if (state.floor < ceiling && !required(k)) yield* visit(k + 1, revenue, cost);
  }
  const state: Worker = { floor: 0, search: visit(0, 0, 0), done: false };
  return state;
}

// Cooperative, deterministic search. Same worker order, partitions, total
// expansion budget and compiler in the three team modes. A manager relays
// the best score every 16 rounds. Peers publish as soon as they improve it.
// No communication between workflows in isolated mode. This tests timing,
// not model intelligence. No network, action, or learned authorization.
export function searchFulfillment(input: FulfillmentFacts, cash: number, mode: Mode, budget = SEARCH_LIMIT) {
  const facts = FulfillmentFacts.parse(input);
  if (!Number.isSafeInteger(cash) || cash < 0 || !Number.isSafeInteger(budget) || budget < 1 || budget > SEARCH_LIMIT)
    throw new RangeError("Expected nonnegative whole cents and a bounded positive search budget");
  const book = prepare(facts);
  const prefix = mode === "solo" ? 0 : Math.min(book.length, 2);
  const workers = Array.from({ length: 1 << prefix }, (_, m) => explorer(facts, cash, book, prefix, (1 << prefix) - 1 - m));
  let best: Witness = { plan: [], contributionCents: 0, costCents: 0, revenueCents: 0 };
  let steps = 0, deliveries = 0, rounds = 0;
  function broadcast() {
    for (const w of workers) {
      if (w.done || w.floor >= best.contributionCents) continue;
      w.floor = best.contributionCents;
      ++deliveries;
    }
  }
  while (steps < budget && workers.some(w => !w.done)) {
    for (const w of workers) {
      if (w.done || steps >= budget) continue;
      const step = w.search.next();
      ++steps;
      if (step.done) w.done = true;
      else if (step.value) {
        w.floor = step.value.contributionCents;
        if (w.floor > best.contributionCents) {
          best = step.value;
          if (mode === "peer") broadcast();
        }
      }
    }
    ++rounds;
    if (mode === "manager" && rounds % 16 === 0) broadcast();
  }
  return { ...best, steps, deliveries, exhaustive: workers.every(w => w.done) };
}

// Keep a low-overhead solo baseline on the signed path. Never promote an
// experimental coordination mode automatically on the strength of a lab run.
export function reviewFulfillment(input: FulfillmentFacts, cashCents: number): FulfillmentReview {
  const best = searchFulfillment(input, cashCents, "solo");
  const alternative = best.exhaustive && input.requests.some(r => r.splitAllowed)
    ? searchFulfillment({ ...input, requests: input.requests.map(r => ({ ...r, splitAllowed: false })) }, cashCents, "solo")
    : null;
  return FulfillmentReview.parse({
    source: input.source.trim(), currency: input.currency, asOf: input.asOf,
    status: best.plan.length ? "candidate" : best.exhaustive ? "no_gain" : "incomplete",
    exhaustive: best.exhaustive, plan: best.plan, revenueCents: best.revenueCents, costCents: best.costCents,
    contributionCents: best.contributionCents, spendLimitCents: cashCents,
    searchSteps: best.steps + (alternative?.steps ?? 0),
    singleSourceCents: best.exhaustive && (!alternative || alternative.exhaustive)
      ? (alternative ?? best).contributionCents : null,
    executionAuthorityGranted: false, verifiedProfit: null, verifiedCash: null,
  });
}
