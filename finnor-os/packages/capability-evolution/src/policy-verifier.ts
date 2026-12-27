import type { ScenarioFacts, DecisionLimits, PolicyResult } from "../../shared-types/src/decision";
import type { Answer } from "./analysis";

type Node = PolicyResult["nodes"][number];
type Reason = PolicyResult["blocked"][number]["reason"];
type Probe = ScenarioFacts["probes"][number];
type Tree = {
  nodes: Node[];
  outcomes: Map<number, bigint>;
  peak: number;
  capital: bigint;
  probes: number;
  key: string;
  score: bigint;
};
const compare = (a: Tree, b: Tree) =>
  a.score !== b.score
    ? a.score > b.score
      ? -1
      : 1
    : a.probes - b.probes ||
      (a.capital === b.capital ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.capital < b.capital ? -1 : 1);
const move = ({ nodes: [root] }: Tree) => ({ kind: root!.kind, id: root!.id, score: root!.score });

// Independent oracle. Enumerate all finite informative schedules, including
// schedules with different second probes on the two sides. Reject empty
// partitions. At each leaf scan the feasible payoffs in integral minor units.
// The evaluator never inspects a candidate, its program or its choice of tests.
export function verifyPolicy(f: ScenarioFacts, limits?: DecisionLimits): Answer {
  const start = Date.parse(f.day);
  const end = Date.parse(limits?.horizon.through ?? "9999-12-31");
  if (start > end || (limits && f.day < limits.horizon.from)) throw Error("OUTSIDE_PERIOD");
  const cap = Math.min(f.cashLimitMinor, Number(limits?.availableMinor ?? Infinity));
  const ids = f.states.map((_, i) => i);
  const mass = (g: number[]) => g.reduce((m, i) => m + f.states[i]!.weightBps, 0);
  const reserved = (id: string) => limits?.reserved.includes(id);
  const blocked = new Map<string, Reason>();
  const floor = BigInt(f.floorMinor);
  const date = (day: number) => new Date(day).toISOString().slice(0, 10);
  const leaves = (g: number[], day: number, paid: number, path: string, root = false) => {
    const options: Tree[] = [];
    const weightBps = mass(g);
    for (const a of [null, ...f.strategies]) {
      const costMinor = a?.costMinor ?? 0;
      const outlay = paid + costMinor;
      const outcomes = new Map<number, bigint>();
      let score = 0n;
      for (const i of g) {
        const payoff = BigInt(a?.contributionMinor[i] ?? 0) - BigInt(outlay);
        outcomes.set(i, payoff);
        score += BigInt(f.states[i]!.weightBps) * payoff;
      }
      const reason =
        a && reserved(a.id)
          ? "RESERVED"
          : a && Date.parse(a.expiresOn) < day
            ? "EXPIRED"
            : outlay > cap
              ? "CASH"
              : [...outcomes.values()].some((n) => n < floor)
                ? "DOWNSIDE"
                : null;
      if (reason) {
        if (root && a) blocked.set(a.id, reason);
        continue;
      }
      options.push({
        outcomes,
        capital: BigInt(outlay) * BigInt(weightBps),
        peak: outlay,
        probes: 0,
        key: "A" + (a?.id ?? "") + "!",
        score,
        nodes: [
          {
            path,
            day: date(day),
            costMinor,
            weightBps,
            id: a?.id ?? null,
            kind: a ? "ACT" : "ABSTAIN",
            score: String(score),
          },
        ],
      });
    }
    return options.sort(compare);
  };
  const split = (p: Probe, g: number[], paid: number, day: number, root = false) => {
    const ends = day + p.delayDays * 86400000;
    const yes = g.filter((i) => p.yes.includes(f.states[i]!.id));
    const no = g.filter((i) => !yes.includes(i));
    const total = paid + p.feeMinor;
    const reason =
      reserved(p.id) || reserved("test")
        ? "RESERVED"
        : ends > end
          ? "EXPIRED"
          : total > cap
            ? "CASH"
            : !yes.length || !no.length
              ? "NO_INFORMATION"
              : null;
    if (reason) {
      if (root) blocked.set(p.id, reason);
      return null;
    }
    return { yes, no, total, ends };
  };
  const join = (
    p: Probe,
    g: number[],
    path: string,
    day: number,
    y: Tree,
    n: Tree,
    fallback: Tree | undefined,
  ): Tree => {
    const score = y.score + n.score;
    const head: Node = {
      id: p.id,
      kind: "TEST",
      path,
      weightBps: mass(g),
      day: date(day),
      costMinor: p.feeMinor,
      score: String(score),
    };
    if (fallback) {
      head.fallback = fallback.nodes[0]!.id;
      head.gain = String(score - fallback.score);
    }
    return {
      nodes: [head, ...y.nodes, ...n.nodes],
      outcomes: new Map([...y.outcomes, ...n.outcomes]),
      key: "T" + p.id + "!" + y.key + n.key,
      peak: Math.max(y.peak, n.peak),
      capital: y.capital + n.capital,
      probes: 1 + y.probes + n.probes,
      score,
    };
  };
  // No branch can visit more than four probes. Each partition strictly
  // shrinks the group. Even without empty-branch pruning, T(0) = 1 and
  // T(m) = 1 + m*T(m-1)^2, or 23,105 schedules at four probes.
  function schedules(g: number[], day: number, paid: number, path: string): Tree[] {
    const fallback = leaves(g, day, paid, path)[0];
    const all = fallback ? [fallback] : [];
    for (const probe of f.probes) {
      const s = split(probe, g, paid, day);
      if (!s) continue;
      const yes = schedules(s.yes, s.ends, s.total, path + "Y");
      const no = schedules(s.no, s.ends, s.total, path + "N");
      for (const y of yes) for (const n of no) all.push(join(probe, g, path, day, y, n, fallback));
    }
    return all;
  }
  const instant = leaves(ids, start, 0, "", true);
  const now = instant[0]!;
  const all = [...instant];
  for (const first of f.probes) {
    const s = split(first, ids, 0, start, true);
    if (!s) continue;
    const yes = schedules(s.yes, s.ends, s.total, "Y");
    const no = schedules(s.no, s.ends, s.total, "N");
    if (!yes.length || !no.length) blocked.set(first.id, "NO_SAFE_BRANCH");
    for (const a of yes) for (const b of no) all.push(join(first, ids, "", start, a, b, now));
  }
  all.sort(compare);
  const best = all[0]!;
  const rival = all.find((t) => t.nodes[0]!.id !== best.nodes[0]!.id);
  const one = all.find((t) => t.probes <= 1)!;
  const perfect = ids.reduce((total, i) => total + leaves([i], start, 0, "")[0]!.score, 0n);
  const worst = ids.reduce((i, j) => {
    const a = best.outcomes.get(i)!,
      b = best.outcomes.get(j)!;
    return a < b || (a === b && f.states[i]!.id < f.states[j]!.id) ? i : j;
  });
  const count = f.states.length;
  return {
    examined: count,
    matched: count,
    rows: [{ group: "Expected net", count, numerator: String(best.score), denominator: 10000 }],
    policy: {
      nodes: best.nodes,
      now: move(now),
      oneTest: move(one),
      perfectScore: String(perfect),
      rival: rival ? move(rival) : null,
      reversal: rival ? reversal(f, best, rival) : null,
      currency: f.currency,
      peakMinor: String(best.peak),
      cashLimitMinor: cap,
      floorMinor: f.floorMinor,
      lossBps: mass(ids.filter((i) => best.outcomes.get(i)! < 0n)),
      downside: { state: f.states[worst]!.id, netMinor: String(best.outcomes.get(worst)!) },
      blocked: [...blocked.keys()].sort().map((id) => ({ id, reason: blocked.get(id)! })),
      verifiedCashMinor: null,
      recognizedProfitMinor: null,
    },
  };
}

// Independent sensitivity check by bisection on the allowed probability
// movement. Zeroing a low probability state is allowed in the stress test.
function reversal(f: ScenarioFacts, best: Tree, rival: Tree): PolicyResult["reversal"] {
  const order = f.states
    .map((s, i) => ({ ...s, delta: best.outcomes.get(i)! - rival.outcomes.get(i)! }))
    .sort((a, b) => (a.delta === b.delta ? (a.id < b.id ? -1 : 1) : a.delta > b.delta ? -1 : 1));
  const target = order.filter((s) => s.delta === order.at(-1)!.delta)[0]!;
  if (target.delta >= 0n) return null;
  function shift(limit: number) {
    const from: { id: string; bps: number }[] = [];
    let remaining = limit;
    let score = best.score - rival.score;
    for (const s of order) {
      if (remaining === 0 || target.delta === s.delta) break;
      const bps = Math.min(remaining, s.weightBps);
      remaining -= bps;
      from.push({ id: s.id, bps });
      score -= BigInt(bps) * (s.delta - target.delta);
    }
    return { score, from };
  }
  let low = 0,
    high = 10000;
  while (high - low > 1) {
    const mid = (low + high) >>> 1;
    if (shift(mid).score < 0n) high = mid;
    else low = mid;
  }
  return { to: target.id, shiftBps: high, from: shift(high).from };
}
