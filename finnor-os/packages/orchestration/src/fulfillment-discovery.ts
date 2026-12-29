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
    // Multiple routes from one lot do not manufacture stock. Likewise two
    // lots competing for one freight lane cannot each claim its capacity.
    const stock = [...new Set(routes.map(r => r.i))].reduce((n, i) =>
      n + facts.lots[i]!.units - facts.lots[i]!.held, 0);
    const capacity = [...new Set(routes.map(r => r.j))].reduce((n, j) => n + facts.lanes[j]!.capacity, 0);
    const upper = request.units > Math.min(stock, capacity) ? 0 :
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

  function* visit(k: number, revenue: number, cost: number): Generator<Witness | null> {
    yield null;
    if (k === book.length || revenue - cost + upper[k]! <= state.floor) return;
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
        }
      }
    }
    if (!excluded(k)) yield* fill(0, request.units, cost);
    if (!required(k)) yield* visit(k + 1, revenue, cost);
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
