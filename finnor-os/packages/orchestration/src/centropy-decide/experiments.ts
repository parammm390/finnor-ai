// A column is a joint state of the business, instrument and respondent.
// Answer labels partition columns. Decisions at a node must be common to
// every still indistinguishable state. Null means infeasible, never zero.
// All amounts in a cut share one currency and the mandate's 12-place grid.
export type Alternative = {
  key: string;
  net: readonly (bigint | null)[];
  cash: bigint;
  // Incremental outlay that depends on the observed branch. Reserve the
  // highest possible debit across states that remain indistinguishable.
  contingentCash?: readonly bigint[];
  until: number;
  from?: number;
  requires?: Readonly<Record<string, string>>;
};
export type Probe = {
  id: string;
  kind: "observe" | "design" | "wait" | "reserve";
  fee: bigint;
  maximumMs: number;
  until: number;
  answers: readonly string[];
  requires?: Readonly<Record<string, string>>;
  // A reservation holds cash until resolution, in addition to its sunk fee.
  hold?: bigint;
};
export type Policy = {
  choice: string;
  kind: Probe["kind"] | "act" | "stop";
  // Exact value = numerator / mass. Without weights, quote bounds only.
  numerator: bigint | null;
  mass: bigint | null;
  worst: bigint;
  best: bigint;
  maximumFees: bigint;
  branches: { answer: string; policy: Policy }[];
};
export type Study = {
  now: number;
  until: number;
  cash: bigint;
  feeCap: bigint;
  // Counts or integer probability masses, never a default uniform prior.
  weights?: readonly bigint[];
  alternatives: readonly Alternative[];
  probes: readonly Probe[];
  maxSteps: number;
  maxNodes: number;
  deadlineMs?: number;
  // Re-price the other complete portfolios after spending or waiting.
  // The callback must use only known observations, never a hidden state.
  replacement?: (at: number, spent: bigint, held: bigint, history: ReadonlyMap<string,string>) =>
    { key: string; net: bigint } | null;
  replacementCeiling?: bigint;
};
const low = (a: bigint,b: bigint) => a < b ? a : b;
const high = (a: bigint,b: bigint) => a > b ? a : b;
const time = (n: number) => Number.isSafeInteger(n) && Math.abs(n) <= 8640000000000000;
const fits = (requires: Alternative["requires"], history: Map<string,string>) =>
  !requires || Object.entries(requires).every(([id,answer]) => history.get(id) === answer);

function improves(a: Policy, b: Policy) {
  if (a.numerator !== null && b.numerator !== null) {
    if (a.numerator !== b.numerator) return a.numerator > b.numerator;
    // Do not buy a measurement on an expectation tie.
    if (!b.branches.length) return false;
  }
  if (a.worst !== b.worst) return a.worst > b.worst;
  if (a.numerator === null && a.best !== b.best) return a.best > b.best;
  return a.maximumFees < b.maximumFees;
}

/** Finite-horizon value of information. This is an advisory search over
 * feasible whole alternatives. No branch can reserve or exercise a right. */
export function compareExperiments(s: Study) {
  const { weights, alternatives, probes } = s;
  const width = alternatives[0]?.net.length ?? 0;
  if (!width || width > 128 || alternatives.length > 256 || probes.length > 4096 ||
      !time(s.now) || !time(s.until) || s.now >= s.until || s.cash < 0n || s.feeCap < 0n ||
      !Number.isSafeInteger(s.maxNodes) || s.maxNodes < 0 || s.maxNodes > 100000 ||
      !Number.isInteger(s.maxSteps) || s.maxSteps < 0 || s.maxSteps > 8 ||
      (s.deadlineMs !== undefined && !time(s.deadlineMs)) ||
      (weights && (weights.length !== width || weights.some(w => w <= 0n))) ||
      (s.replacement && s.replacementCeiling === undefined) ||
      new Set(alternatives.map(a => a.key)).size !== alternatives.length ||
      alternatives.some(a => !a.key || a.net.length !== width || a.cash < 0n || !time(a.until) ||
        (a.contingentCash && (a.contingentCash.length !== width || a.contingentCash.some(c=>c<0n))) ||
        (a.from !== undefined && !time(a.from))) ||
      new Set(probes.map(q => q.id)).size !== probes.length ||
      probes.some(q => !q.id || q.fee < 0n || (q.hold ?? 0n) < 0n || !time(q.until) ||
        !time(q.maximumMs) || q.maximumMs < 0 || q.answers.length !== width || q.answers.some(v => !v)))
    throw new RangeError("Invalid decision cut");
  const columns = Array.from({length: width}, (_,i) => i);
  const mass = (set: number[]) => weights ? set.reduce((v,i) => v + weights[i]!, 0n) : null;
  const history = new Map<string,string>();
  let nodes = 0, complete = true;
  const limit = () => nodes >= s.maxNodes || s.deadlineMs !== undefined && Date.now() >= s.deadlineMs;
  function immediate(set: number[], at: number, spent: bigint, held: bigint) {
    const total = mass(set);
    function constant(key: string, net: bigint, stop = false): Policy {
      const value = net - spent;
      return { choice: key, kind: stop ? "stop" : "act", mass: total,
        numerator: total === null ? null : total*value, worst: value, best: value, maximumFees: spent, branches: [] };
    }
    let winner = constant("", 0n, true);
    const other = s.replacement?.(at, spent, held, history);
    if (other) {
      if (other.net > s.replacementCeiling!) throw new RangeError("Replacement exceeds the declared bound");
      if (other.net > 0n) winner = constant(other.key, other.net);
    }
    for (const a of alternatives) {
      if (a.until <= at || (a.from ?? at) > at || !fits(a.requires, history) ||
          set.some(i => a.net[i] === null || a.cash + spent + held + (a.contingentCash?.[i] ?? 0n) > s.cash)) continue;
      const values = set.map(i => a.net[i]! - spent);
      const p: Policy = { kind: "act", choice: a.key, mass: total, maximumFees: spent, branches: [],
        numerator: weights ? set.reduce((v,i,j) => v + weights[i]!*values[j]!,0n) : null,
        worst: values.reduce(low), best: values.reduce(high) };
      if (improves(p, winner)) winner = p;
    }
    return winner;
  }
  const incumbent = immediate(columns, s.now, 0n, 0n);
  function solve(set: number[], at: number, spent: bigint, held: bigint): Policy {
    let winner = history.size ? immediate(set, at, spent, held) : incumbent;
    if (history.size >= s.maxSteps) return winner;
    for (const q of probes) {
      if (limit()) { complete = false; break; }
      if (history.has(q.id) || !fits(q.requires, history)) continue;
      const resolve = at + q.maximumMs, paid = spent + q.fee, reserved = held + (q.hold ?? 0n);
      if (resolve >= Math.min(q.until, s.until) || paid > s.feeCap || paid + reserved > s.cash) continue;
      const groups = new Map<string,number[]>();
      for (const i of set) {
        const answer = q.answers[i]!;
        if (!groups.has(answer)) groups.set(answer, []);
        groups.get(answer)!.push(i);
      }
      // A deterministic wait or option can change feasibility. An
      // uninformative measurement cannot justify its own purchase.
      if (groups.size < 2 && (q.kind === "observe" || q.kind === "design")) continue;
      const branches: Policy["branches"] = [];
      for (const [answer, members] of groups) {
        if (limit()) { complete = false; break; }
        nodes++;
        history.set(q.id, answer);
        const policy = solve(members, resolve, paid, reserved);
        history.delete(q.id);
        branches.push({answer, policy});
        if (!complete) break;
      }
      if (!complete) break; // Never average a partial set of answers.
      const plans = branches.map(b => b.policy);
      const p: Policy = { kind: q.kind, choice: q.id, branches, mass: mass(set),
        numerator: weights ? plans.reduce((v,b) => v + b.numerator!,0n) : null,
        worst: plans.map(b => b.worst).reduce(low), best: plans.map(b => b.best).reduce(high),
        maximumFees: plans.map(b => b.maximumFees).reduce(high) };
      if (improves(p, winner)) winner = p;
    }
    return winner;
  }
  const policy = solve(columns, s.now, 0n, 0n);
  // Relax all timing, fees, rights and feasibility and reveal every state.
  // Even an interrupted search retains a fully evaluated policy and gap.
  const maxima = columns.map(i => alternatives.reduce((v,a) => high(v,a.net[i] ?? 0n),high(0n,s.replacementCeiling ?? 0n)));
  const ceiling = weights ? maxima.reduce((v,x,i) => v + weights[i]!*x,0n) : maxima.reduce(low);
  const gap = complete ? 0n : ceiling - (policy.numerator ?? policy.worst);
  return { policy, incumbent, nodes, complete, ceiling, gap, authorityGranted: false as const };
}
