import type { Journey } from "../../../shared-types/src/mission-evidence";
import { fixed, decimal } from "../mandate-intake";
import type { Raw } from "../mandate-journeys";
import type { Review } from "./statement";

export const holdoutPlan = "Hold the latest UTC intake day out. Fit one quote threshold on earlier closed days and compare it with both constant routes.";
type Request = { requestedAt: string; route: string; maxContribution: string };
type Result = { occurredAt: string; contribution: string };
type Cell = { balance: number; delta: bigint; pairs: number };
export type Day = Map<bigint,Cell>;
type Rule = { boundary: bigint; fastBelow: boolean; gain: bigint };

// Estimate matched differences, never individual counterfactuals. Select
// on training days only. Sorted prefix sums test both orientations of every
// distinct threshold in O(n log n). Ties keep the smallest boundary.
export function fit(training: Day[]) {
  const levels = new Map<bigint,{days:number;delta:bigint}>();
  let all = 0n;
  for (const day of training) for (const [quote,cell] of day) {
    const prior = levels.get(quote) ?? {days:0,delta:0n};
    levels.set(quote,{days:prior.days+1,delta:prior.delta+cell.delta});
    all += cell.delta;
  }
  if ([...levels.values()].some(x => x.days < 2)) return;
  let best: Rule | undefined, prefix = 0n;
  const constant = all > 0n ? all : 0n;
  const sorted = [...levels.keys()].sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  for (const boundary of sorted.slice(0,-1)) {
    prefix += levels.get(boundary)!.delta;
    for (const fastBelow of [true,false]) {
      const gain = (fastBelow ? prefix : all - prefix) - constant;
      if (gain > (best?.gain ?? 0n)) best = {boundary,fastBelow,gain};
    }
  }
  return best && { ...best, levels, constantFast:all > 0n };
}

// The protocol lives in the ticket-only revision. This is a historical
// prediction check, not permission to reroute a single order. Lost and
// refused arrivals stay in their original strata at their recorded zero.
export function checkRoute(d: Journey, intake: Map<string,Request>, final: Map<string,Result>, logs: Raw[]): Review | undefined {
  if (!d.forecast.check.includes(holdoutPlan) || d.blocks < 3 || d.quoteSensitivity !== "0" ||
      final.size !== intake.size || !logs.length) return;
  const days = new Map<string,Day>();
  for (const [id,r] of intake) {
    const day = new Date(r.requestedAt).toISOString().slice(0,10);
    const cells = days.get(day) ?? new Map<bigint,Cell>();
    const quote = fixed(r.maxContribution), fast = r.route === d.forecast.faster;
    const cell = cells.get(quote) ?? {balance:0,delta:0n,pairs:0};
    cell.balance += fast ? 1 : -1;
    cell.pairs += Number(fast);
    cell.delta += fixed(final.get(id)!.contribution) * (fast ? 1n : -1n);
    cells.set(quote,cell);
    days.set(day,cells);
  }
  for (const day of days.values()) if ([...day.values()].some(c => c.balance)) return;
  const held = [...days.keys()].sort().at(-1)!;
  for (const [id,r] of intake) {
    if (Date.parse(r.requestedAt) < Date.parse(held) && Date.parse(final.get(id)!.occurredAt) >= Date.parse(held)) return;
  }
  const last = days.get(held)!;
  days.delete(held);
  const rule = fit([...days.values()]);
  if (!rule) return;
  let chosen = 0n, faster = 0n, pairs = 0;
  const used = new Set<boolean>();
  for (const [quote,cell] of last) {
    if (!rule.levels.has(quote)) return;
    const fast = (quote <= rule.boundary) === rule.fastBelow;
    used.add(fast);
    if (fast) chosen += cell.delta;
    faster += cell.delta;
    pairs += cell.pairs;
  }
  if (used.size < 2) return;
  const vsFaster = chosen - faster, vsPrior = chosen - (rule.constantFast ? faster : 0n);
  const better = vsFaster > 0n && vsPrior > 0n && chosen > 0n;
  const versions = [...new Set([...d.tickets,...d.registers,...d.outcomes,...d.controls ?? []])].sort();
  return { origin:logs[0]!.origin, versions, disputed:false, topics:[
    "Historical hypothesis from " + days.size + " earlier days. Use the faster route " +
      (rule.fastBelow ? "at or below " : "above ") + d.currency + " " + decimal(rule.boundary) + " and the alternative otherwise",
    "Held out " + held + " with " + pairs + " matched pairs. Difference in " + d.currency + " against faster " +
      decimal(vsFaster) + ", against the best prior constant " + decimal(vsPrior),
    better ? "Both constant routes trailed on this day. Test selection and staffing in an authorized blind split" :
      "The rule failed to beat both constant routes. Retain the competing explanations",
    "Observational comparison only. No change to dispatch or earnings",
  ] };
}
