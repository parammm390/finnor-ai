import type { Allocation, FulfillmentFacts } from "../../packages/shared-types/src/fulfillment-discovery";

// Trusted inputs here are the lab's original typed facts and cash limit. Replay
// only the submitted lines. A candidate's own totals and feasibility claims play
// no part in scoring, and a feasible loss remains a loss.
export function evaluate(facts: FulfillmentFacts, cashCents: number, plan: Allocation[]): number {
  if (!Number.isSafeInteger(cashCents) || cashCents < 0) throw new Error("Invalid cash limit");
  if (!Array.isArray(plan) || plan.length > 240) throw new Error("Invalid plan");
  const seen = new Set<string>();
  const picked = new Map<string, number>();
  const shipped = new Map<string, number>();
  const filled = new Map<string, number>();
  let expense = 0;
  for (const line of plan) {
    if (!line || Object.keys(line).length !== 4 || !Number.isSafeInteger(line.units) || line.units < 1 || line.units > 30) {
      throw new Error("Invalid allocation");
    }
    const request = facts.requests.find(r => r.id === line.requestId);
    const lot = facts.lots.find(l => l.id === line.lotId);
    const lane = facts.lanes.find(l => l.id === line.laneId);
    if (!request || !lot || !lane) throw new Error("Unknown reference");
    const key = [request.id, lot.id, lane.id].join("/");
    if (seen.has(key)) throw new Error("Allocation repeated");
    seen.add(key);
    if (lot.sku !== request.sku || lot.site !== lane.from || request.destination !== lane.to) {
      throw new Error("Incompatible route or product");
    }
    if (lot.readyDay + lane.days > request.dueDay) throw new Error("Late delivery");
    if (!request.splitAllowed && line.units !== request.units) throw new Error("Order cannot split");
    picked.set(lot.id, (picked.get(lot.id) ?? 0) + line.units);
    shipped.set(lane.id, (shipped.get(lane.id) ?? 0) + line.units);
    filled.set(request.id, (filled.get(request.id) ?? 0) + line.units);
    expense += line.units * (lot.unitCostCents + lane.unitCostCents);
  }
  for (const lot of facts.lots) {
    if ((picked.get(lot.id) ?? 0) + lot.held > lot.units) throw new Error("Insufficient free stock");
  }
  for (const lane of facts.lanes) {
    if ((shipped.get(lane.id) ?? 0) > lane.capacity) throw new Error("Lane over capacity");
  }
  if (expense > cashCents) throw new Error("Upfront cash exceeded");
  let revenue = 0;
  for (const request of facts.requests) {
    if (!filled.has(request.id)) continue;
    if (filled.get(request.id) !== request.units) throw new Error("Incorrect order quantity");
    revenue += request.units * request.unitPriceCents;
  }
  return revenue - expense;
}

type State = { free: number[]; spent: number; revenue: number };

// Exact forward dynamic program for small laboratory instances. After each
// order we retain every reachable vector of remaining lot and lane quantities.
// Equal vectors imply identical spend (unit costs attach to these resources)
// and identical future options, so only the highest revenue at each vector
// matters. There is no search cut-off or assumption of per-unit profitability.
export function optimum(facts: FulfillmentFacts, cashCents: number): number {
  if (!Number.isSafeInteger(cashCents) || cashCents < 0) throw new Error("Invalid cash limit");
  const { lots, lanes, requests } = facts;
  const initial = [...lots.map(l => l.units - l.held), ...lanes.map(l => l.capacity)];
  let states = new Map<string, State>([[initial.join(","), { free: initial, spent: 0, revenue: 0 }]]);
  for (const order of requests) {
    const paths = lots.flatMap((lot, i) => lanes.flatMap((lane, j) => {
      if (lot.sku !== order.sku || lane.to !== order.destination || lane.from !== lot.site ||
          order.dueDay - lane.days < lot.readyDay) return [];
      return [{ lot: i, lane: lots.length + j, cost: lot.unitCostCents + lane.unitCostCents }];
    }));
    const next = new Map(states); // Declining this order is always legal.
    for (const state of states.values()) {
      const free = state.free.slice();
      const revenue = state.revenue + order.units * order.unitPriceCents;
      // A split is a multiset of unit paths, visited once in path-index
      // order. Repeated units on one path correspond to a single line.
      function ship(start: number, remaining: number, spent: number) {
        const quantity = order.splitAllowed ? 1 : remaining;
        for (let i = start; i < paths.length; i++) {
          const { lot, lane, cost } = paths[i]!;
          const total = spent + cost * quantity;
          if (total > cashCents || free[lot]! < quantity || free[lane]! < quantity) continue;
          free[lot]! -= quantity;
          free[lane]! -= quantity;
          if (remaining > quantity) {
            ship(i, remaining - quantity, total);
          } else {
            const key = free.join(",");
            if ((next.get(key)?.revenue ?? -1) < revenue) {
              next.set(key, { free: free.slice(), spent: total, revenue });
            }
          }
          free[lot]! += quantity;
          free[lane]! += quantity;
        }
      }
      ship(0, order.units, state.spent);
    }
    states = next;
  }
  let best = 0;
  for (const state of states.values()) best = Math.max(best, state.revenue - state.spent);
  return best;
}
