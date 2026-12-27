import { verifyPolicy } from "./policy-verifier";
import type { CapacityReserve, DecisionFacts, DecisionResult, DecisionLimits } from "../../shared-types/src/decision";
import type { Answer } from "./analysis";

type Schedule = Extract<DecisionFacts, { orders: unknown }>;
type Plan = DecisionResult["bestNow"];

// Independent exhaustive oracle. Gray-code traversal updates exactly one
// project per step. No branch bounds, worker program or sorted traversal
// assumptions enter the specification.
type AllocationFacts = Extract<DecisionFacts, { projects: unknown }>;
function verifyAllocation(f: AllocationFacts, result: DecisionResult, limits?: DecisionLimits) {
  const projects = f.projects.filter(
    (p) =>
      !limits?.reserved.includes(p.id) &&
      (!limits || (limits.horizon.from <= f.day && f.day <= limits.horizon.through)) &&
      !p.requirements?.some((w) => w.from > f.day || w.through < f.day),
  );
  const available = limits ? Math.min(Number.MAX_SAFE_INTEGER, Number(limits.availableMinor)) : Number.MAX_SAFE_INTEGER;
  const loads = f.resources.map(() => 0);
  type Ranked = { net: number; cost: number; picked: string[]; excess: number; shortfall: number };
  let first: Ranked = { net: 0, cost: 0, picked: [], excess: -1, shortfall: 0 };
  let second: Ranked | undefined, expansion: Ranked | undefined;
  const better = (a: Ranked, b: Ranked) =>
    a.net !== b.net
      ? a.net > b.net
      : a.cost !== b.cost
        ? a.cost < b.cost
        : a.picked.length !== b.picked.length
          ? a.picked.length < b.picked.length
          : a.picked.join(",") < b.picked.join(",");
  let net = 0,
    cost = 0;
  for (let k = 1; k < 1 << projects.length; k++) {
    const mask = k ^ (k >>> 1),
      change = k & -k;
    const p = projects[31 - Math.clz32(change)]!;
    const sign = mask & change ? 1 : -1;
    net += sign * (p.contributionMinor - p.costMinor);
    cost += sign * p.costMinor;
    let excess = -1;
    for (let j = 0; j < loads.length; j++) {
      loads[j] = loads[j]! + sign * p.uses[j]!;
      if (loads[j]! > f.resources[j]!.units) excess = excess === -1 ? j : -2;
    }
    if (cost > available || excess === -2 || net < (excess < 0 ? (second?.net ?? -Infinity) : (expansion?.net ?? 0)))
      continue;
    const picked = projects
      .filter((_, i) => mask & (1 << i))
      .map((p) => p.id)
      .sort();
    const item = { net, cost, picked, excess, shortfall: excess < 0 ? 0 : loads[excess]! - f.resources[excess]!.units };
    if (excess >= 0) {
      if (!expansion || better(item, expansion)) expansion = item;
    } else if (better(item, first)) {
      second = first;
      first = item;
    } else if (!second || better(item, second)) second = item;
  }
  const plan = (r: Ranked) => ({ selected: r.picked, netMinor: String(r.net), usesBackup: false });
  result.bestNow = plan(first);
  result.outlayMinor = String(first.cost);
  result.allocation = {
    day: f.day,
    runnerUp: second ? plan(second) : null,
    remaining: f.resources.map((r, j) => ({
      id: r.id,
      units: projects.reduce((n, p) => (first.picked.includes(p.id) ? n - p.uses[j]! : n), r.units),
    })),
    expansion:
      expansion && expansion.net > first.net
        ? {
            resource: f.resources[expansion.excess]!.id,
            extra: expansion.shortfall,
            proposal: plan(expansion),
            upsideBeforeFeeMinor: String(expansion.net - first.net),
          }
        : null,
  };
}

// Independent specification. Enumerate calendar days instead of solving an
// interval expression. Enumerate subsets instead of the worker's DP frontier.
// Nothing in this module reads a proposed program or candidate output.
export function verifyDecision(
  f: DecisionFacts,
  contactEligible: boolean,
  limits?: DecisionLimits,
  reserve?: CapacityReserve,
): Answer {
  if ("states" in f) return verifyPolicy(f, limits);
  const allowed = (date: string) => !limits || (date >= limits.horizon.from && date <= limits.horizon.through);
  const reserved = (id: string) => limits?.reserved.includes(id);
  const canAfford = (amount: number) => !limits || BigInt(amount) <= BigInt(limits.availableMinor);
  const examined = "choices" in f ? f.choices.length : "orders" in f ? f.orders.length : f.projects.length;
  const empty = (): Plan => ({ selected: [], netMinor: "0", usesBackup: false });
  const result: DecisionResult = {
    currency: f.currency,
    recommendation: "ABSTAIN",
    bestNow: empty(),
    outlayMinor: "0",
    window: null,
    test: null,
    strongestRejected: null,
    recognizedProfitMinor: null,
    verifiedCashMinor: null,
  };
  let matched = 0;
  if ("projects" in f) {
    const resources = f.resources.map((r) => (reserve?.id === r.id ? { ...r, units: r.units - reserve.units } : r));
    if (reserve && !resources.some((r) => r.id === reserve.id && r.units >= 0)) throw Error("INVALID_RESERVE");
    verifyAllocation({ ...f, resources }, result, limits);
    if (reserve) result.allocation!.protected = reserve;
    matched = examined;
  } else if ("choices" in f) {
    const calendar: string[] = [];
    const end = Date.parse(f.horizon.through);
    for (let time = Date.parse(f.horizon.from); time <= end; time += 86400000) {
      const day = new Date(time).toISOString().slice(0, 10);
      if (allowed(day)) calendar.push(day);
    }
    const choices = f.choices
      .map((option) => {
        const days = calendar.filter((day) => option.requirements.every((w) => day >= w.from && day <= w.through));
        const blocked = reserved(option.id)
          ? ("RESERVED" as const)
          : !canAfford(option.costMinor)
            ? ("SPEND_LIMIT" as const)
            : null;
        const feasible = !blocked && days.length >= option.durationDays;
        if (feasible) matched++;
        const windows = [...option.requirements, f.horizon, ...(limits ? [limits.horizon] : [])];
        return {
          id: option.id,
          cost: option.costMinor,
          blocked,
          latestStart: windows
            .map((w) => w.from)
            .sort()
            .at(-1)!,
          earliestEnd: windows.map((w) => w.through).sort()[0]!,
          requiredDays: option.durationDays,
          net: option.contributionMinor - option.costMinor,
          days,
          feasible,
        };
      })
      .sort((a, b) => b.net - a.net || a.cost - b.cost || (a.id < b.id ? -1 : 1));
    const winner = choices.find((o) => o.feasible && o.net > 0);
    if (winner) {
      result.bestNow = { selected: [winner.id], netMinor: String(winner.net), usesBackup: false };
      result.outlayMinor = String(winner.cost);
      const next = choices.find((o) => o !== winner && o.feasible && o.net > 0);
      result.contingency = {
        fallback: next ? { selected: [next.id], netMinor: String(next.net), usesBackup: false } : empty(),
        lostMinor: String(winner.net - (next?.net ?? 0)),
        slackDays: winner.days.length - winner.requiredDays,
      };
      result.window = { from: winner.days[0]!, through: winner.days.at(-1)! };
    }
    const rival = choices.find((o) => o !== winner);
    if (rival)
      result.strongestRejected = {
        id: rival.id,
        latestStart: rival.latestStart,
        earliestEnd: rival.earliestEnd,
        requiredDays: rival.requiredDays,
        netMinor: String(rival.net),
        reason:
          rival.blocked ??
          (rival.feasible ? "DOMINATED" : rival.days.length ? "INSUFFICIENT_DURATION" : "NO_COMMON_WINDOW"),
      };
  } else {
    matched = examined;
    function enumerate(records: Schedule, accepted: boolean): Plan {
      const { capacity, orders, backup, test } = records;
      let best = empty(),
        bestCost = 0;
      for (let mask = 1; mask < 1 << orders.length; mask++) {
        for (const move of accepted ? [false, true] : [false]) {
          const kept = orders
            .filter((_, i) => mask & (1 << i))
            .map((o) =>
              move && o.id === test.orderId
                ? { ...o, day: test.alternativeDay, costMinor: o.costMinor + test.discountMinor }
                : o,
            );
          if (
            kept.some(
              (o) =>
                !allowed(o.day) || reserved(o.id) || o.requirements?.some((w) => o.day < w.from || o.day > w.through),
            )
          )
            continue;
          const over = capacity
            .map((c) => ({
              day: c.day,
              excess: kept.filter((o) => o.day === c.day).reduce((n, o) => n + o.units, 0) - c.units,
            }))
            .filter((c) => c.excess > 0);
          if (over.some((c) => reserved("backup") || !backup || backup.day !== c.day || backup.units < c.excess))
            continue;
          const spend =
            orders.filter((_, i) => mask & (1 << i)).reduce((n, item) => n + item.costMinor, 0) +
            (over.length ? backup!.costMinor : 0) +
            (accepted ? test.costMinor : 0);
          if (!canAfford(spend)) continue;
          const total =
            kept.reduce((n, o) => n + o.contributionMinor - o.costMinor, 0) - (over.length ? backup!.costMinor : 0);
          const ids = kept.map((o) => o.id).sort();
          const betterTie =
            spend < bestCost ||
            (spend === bestCost &&
              (ids.length < best.selected.length ||
                (ids.length === best.selected.length && ids.join(",") < best.selected.join(","))));
          if (total > Number(best.netMinor) || (total === Number(best.netMinor) && betterTie)) {
            bestCost = spend;
            best = { netMinor: String(total), selected: ids, usesBackup: !!over.length };
          }
        }
      }
      return best;
    }
    const declined = (result.bestNow = enumerate(f, false));
    const required =
      f.orders.filter((o) => declined.selected.includes(o.id)).reduce((s, o) => s + o.costMinor, f.test.costMinor) +
      (declined.usesBackup ? f.backup!.costMinor : 0);
    result.outlayMinor = String(required - f.test.costMinor);
    if (reserved("test")) result.testBlocked = "RESERVED";
    else if (!allowed(f.test.alternativeDay)) result.testBlocked = "OUTSIDE_PERIOD";
    else if (!canAfford(required)) result.testBlocked = "FALLBACK_AT_RISK";
    else {
      const accepted = enumerate(f, true);
      const { probabilityBps, costMinor } = f.test;
      const p = BigInt(probabilityBps);
      const expected =
        (BigInt(accepted.netMinor) - BigInt(costMinor)) * p +
        (BigInt(declined.netMinor) - BigInt(costMinor)) * (10000n - p);
      const diff = expected - 10000n * BigInt(declined.netMinor);
      const gain = BigInt(accepted.netMinor) - BigInt(declined.netMinor);
      result.test = {
        orderId: f.test.orderId,
        alternativeDay: f.test.alternativeDay,
        discountMinor: f.test.discountMinor,
        accepted: gain === 0n ? declined : accepted,
        declined,
        expectedMinor: { numerator: String(expected), denominator: 10000 },
        improvementMinor: { numerator: String(diff), denominator: 10000 },
        costMinor,
        probabilityBps,
        contactEligible,
        breakEven: gain > 0n ? { numerator: String(costMinor), denominator: String(gain) } : null,
      };
      if (diff > 0n) result.recommendation = contactEligible ? "TEST" : "REQUEST_AUTHORITY";
    }
  }
  if (result.recommendation === "ABSTAIN" && result.bestNow.selected.length) result.recommendation = "ACT";
  return {
    examined,
    matched,
    rows: [{ group: "Best now", numerator: result.bestNow.netMinor, denominator: 1, count: examined }],
    decision: result,
  };
}

// Out-of-sample perturbations of an independent domain. No original labels,
// record values, identities or fixture answers are given to the proposer.
export function challengeDecision(seed: DecisionFacts, i: number) {
  const header = { schema: seed.schema, currency: "CAD" };
  const d = (n: number) => "2032-02-" + String(n).padStart(2, "0");
  const span = (a: number, b: number) => ({ from: d(a), through: d(b) });
  if ("states" in seed && i === 1) {
    // Complementarity trap. No subset of fewer than three readings has
    // positive standalone value. All three resolve the payoff exactly.
    const states = Array.from({ length: 8 }, (_, k) => ({ id: "Pattern" + k, weightBps: 1250 }));
    return {
      task: "Assess the expected net payoff of sequential tests.",
      facts: {
        ...header,
        day: d(2),
        cashLimitMinor: 8,
        floorMinor: -8,
        states,
        strategies: ["East", "West"].map((id, j) => ({
          id,
          expiresOn: d(5),
          costMinor: 1,
          contributionMinor: states.map((_, k) => ((k ^ (k >> 1) ^ (k >> 2)) % 2 === j ? 81 : 0)),
        })),
        probes: [0, 1, 2].map((bit) => ({
          id: "Read" + bit,
          feeMinor: 1,
          delayDays: 1,
          yes: states.filter((_, k) => k & (1 << bit)).map((s) => s.id),
        })),
      },
    };
  }
  if ("states" in seed)
    return {
      task: [
        "Which plan has the highest expected net value across scenarios?",
        "Assess the expected net payoff of sequential tests.",
        "Compare expected net return under uncertainty.",
      ][i]!,
      facts: {
        ...header,
        day: d(12),
        cashLimitMinor: 90,
        floorMinor: i === 2 ? 0 : -30,
        states: ["Dry", "Wet", "Flood"].map((id, j) => ({ id, weightBps: [5000, 3000, 2000][j] })),
        strategies: [
          { id: "Roof", costMinor: 20, expiresOn: d(i === 2 ? 12 : 16), contributionMinor: [120, 3, 0] },
          { id: "Canal", costMinor: 60, expiresOn: d(18), contributionMinor: [2, 200, 20] },
          { id: "Shelter", costMinor: 5, expiresOn: d(19), contributionMinor: [38, 46, 105] },
        ],
        probes: [
          { id: "Radar", delayDays: 1, feeMinor: 4, yes: ["Dry"] },
          { id: "Gauge", delayDays: 1, feeMinor: i === 2 ? 74 : 6, yes: i === 2 ? ["Dry"] : ["Wet"] },
        ],
      },
    };
  if ("projects" in seed)
    return {
      task: [
        "Choose the most profitable mix under the resource caps.",
        "Which bundle gives the highest net contribution within capacity?",
        "Find the best subset within all budgets and leave 2 units of Heat free.",
      ][i]!,
      facts: {
        ...header,
        day: d(12),
        resources: [
          { id: "Heat", units: 4 + i },
          { id: "Space", units: 7 - i },
        ],
        projects: [
          {
            id: "Glaze",
            contributionMinor: 530,
            costMinor: 150,
            uses: [2, 4],
            ...(seed.projects.some((p) => p.requirements) && { requirements: [span(10, 11 + i)] }),
          },
          { id: "Lathe", contributionMinor: 375, costMinor: 14, uses: [4, 3] },
          { id: "Glass", contributionMinor: 328, costMinor: 27, uses: [2, 1] },
          { id: "Slag", contributionMinor: 18, costMinor: 100, uses: [0, 0] },
        ],
      },
    };
  if ("choices" in seed)
    return {
      task: [
        "Which supplier has a common window for all permits?",
        "Rank the feasible options with overlapping approval windows.",
        "Choose the route whose clearances coincide.",
      ][i]!,
      facts: {
        ...header,
        horizon: span(5, 29),
        choices: [
          {
            id: "Ferry",
            contributionMinor: 800 + i,
            costMinor: 150,
            durationDays: 2,
            requirements: [span(3, 12 + i), span(13, 15), span(8, 22)],
          },
          { id: "Rail", contributionMinor: 490, costMinor: 10, durationDays: 2, requirements: [span(13, 24)] },
          { id: "Air", contributionMinor: 2000, costMinor: 10, durationDays: 4, requirements: [span(1, 7)] },
        ],
      },
    };
  const limited = seed.orders.some((o) => o.requirements);
  return {
    task: [
      "Is buying a sample worth the cost?",
      "Evaluate the inspection against the fallback.",
      "Price the research signal against current capacity.",
    ][i]!,
    facts: {
      ...header,
      capacity: [
        { day: d(28), units: 7 },
        { day: d(29), units: 5 },
      ],
      orders: [
        { id: "Dye", day: d(28), units: 5, contributionMinor: 330, costMinor: 24 },
        {
          id: "Silk",
          day: d(28),
          units: 4,
          contributionMinor: 297 + i,
          costMinor: 12,
          ...(limited && { requirements: [span(27, i === 2 ? 28 : 29)] }),
        },
        { id: "Trim", day: d(28), units: 1, contributionMinor: 82, costMinor: 4 },
      ],
      backup: i === 0 ? { day: d(28), units: 3, costMinor: 26 } : null,
      test: {
        orderId: "Silk",
        alternativeDay: d(29),
        discountMinor: 32,
        costMinor: 42,
        probabilityBps: 5517,
        fallbackSurvives: true,
        contactId: seed.test.contactId,
      },
    },
  };
}
