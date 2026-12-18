import { allocationSchedule, verifyCanonicalResourceSchedules, type CanonicalResourceScheduleInput } from "../../allocation-resource-check";
import { allocationDerivedQuantity as quantity } from "../../allocation-contracts";
import { proposeReliefPolicy, type ReliefBook } from "./relief-policy";
import { checkReliefBacking } from "./relief-verification";
import { epistemicHash } from "../../source-precedence";

type Cut = Omit<CanonicalResourceScheduleInput,"paths">;
type Claim = { programme: string; required: boolean; value: string };
type Choice = { count: number; value: bigint; mask: bigint };
type Objective = "COUNT_FIRST" | "VALUE_FIRST";
function better(a: Choice, b: Choice, objective: Objective) {
  if (objective === "VALUE_FIRST" && a.value !== b.value) return a.value > b.value;
  return a.count > b.count || (a.count === b.count && a.value > b.value);
}

/**
 * Whole programmes, one fungible pool, one date. Protect required duties,
 * then maximize covered count and only then supplied value. The value is a
 * planning input, not booked income. Distinct offers retain their input order
 * for ties. This reduction is invalid for shared primary sites, correlated
 * shocks, signed covenants or non-interchangeable service.
 */
export function clearReliefCapacity(book: ReliefBook, claims: Claim[], cut: Cut, resourceId: string, period: number) {
  return clear(book, claims, cut, resourceId, period, "COUNT_FIRST");
}

// Private planning comparison only. The caller must independently admit the
// mandate and pin the whole opportunity set, including retained exposures.
export function compareReliefObjectives(book: ReliefBook, claims: Claim[], cut: Cut, resourceId: string, period: number,
  mandate: { fund: string; revision: string; objective: Objective; expiresAt: number }, expectedDigest: string) {
  if (!mandate?.fund || !mandate.revision || !Number.isSafeInteger(mandate.expiresAt) ||
      mandate.expiresAt <= book.decideAt || !["COUNT_FIRST","VALUE_FIRST"].includes(mandate.objective) ||
      expectedDigest !== epistemicHash({book, claims, cut, resourceId, period, mandate}))
    return {status:"UNRESOLVED" as const, reason:"NO_CURRENT_MANDATE"};
  const count = clear(book, claims, cut, resourceId, period, "COUNT_FIRST");
  if (count.status !== "CHECKED") return count;
  const value = clear(book, claims, cut, resourceId, period, "VALUE_FIRST");
  if (value.status !== "CHECKED") return value;
  return {status:"COMPARED" as const, mandate, expectedDigest,
    selected:mandate.objective === "COUNT_FIRST" ? count : value,
    alternative:mandate.objective === "COUNT_FIRST" ? value : count,
    executionAuthorityGranted:false as const};
}

function clear(book: ReliefBook, claims: Claim[], cut: Cut, resourceId: string, period: number, objective: Objective) {
  const pool = cut.resources.find(r => r.resourceId === resourceId);
  if (!pool || book.joint !== "CARTESIAN" || cut.resources.some(r => r.covenants.length) ||
      claims.length !== book.programmes.length || claims.some((c,i) => c.programme !== book.programmes[i]!.id ||
        typeof c.required !== "boolean" || typeof c.value !== "string" || !/^(0|[1-9][0-9]{0,25})$/.test(c.value)))
    return { status: "UNSUPPORTED" as const, reason: "UNPROVED_DECOMPOSITION" };

  // First verify ALL offers in one original domain. In a Cartesian product
  // equality with the sum lower bound proves every local cost is minimal.
  const policy = proposeReliefPolicy(book);
  const full = checkReliefBacking(book,policy,cut,resourceId,period);
  if (!("proof" in full)) return full;
  const proof = full.proof;
  if (!proof.minimumProved) return { status: "UNRESOLVED" as const, reason: "MINIMUM_NOT_ESTABLISHED" };
  const baseline = verifyCanonicalResourceSchedules({ ...cut, paths: [
    { id: "prior", increment: allocationSchedule(cut.resources,cut.horizon.periods) },
  ] });
  if (!baseline.feasible) return { status: "UNRESOLVED" as const, reason: "PRIOR_EXPOSURE", baseline };
  const dates = baseline.witnesses.filter(w => w.constraintId === "resource:" + resourceId &&
    (pool.kind === "OCCUPANCY" ? w.period === period : w.period >= period));
  const binding = dates.reduce((a,b) => quantity(a.margin).compare(quantity(b.margin)) <= 0 ? a : b);
  const slack = quantity(binding.margin);
  const maximum = proof.worst.units;
  // Cap the search at demand before converting to a machine integer.
  const available = Number(slack.n / slack.d < BigInt(maximum) ? slack.n / slack.d : BigInt(maximum));
  const sizes = proof.worst.local.map(v => v.units);
  const required = claims.reduce((sum,c,i) => sum + (c.required ? sizes[i]! : 0),0);
  if (required > available) return { status: "INFEASIBLE" as const, required, available, binding,
    counterexample: full.witness, reason: "REQUIRED_PROGRAMMES" };

  // One predecessor per attainable integer use. No fractional awards, no
  // price-based admission. Compute the extra-unit counterfactual in this pass.
  const limit = Math.min(maximum,available+1);
  let states = new Map<number,Choice>([[0,{count:0,value:0n,mask:0n}]]);
  for (const [i,c] of claims.entries()) {
    const next = c.required ? new Map<number,Choice>() : new Map(states);
    for (const [occupied,prior] of states) {
      const used = occupied + sizes[i]!;
      if (used > limit) continue;
      const candidate = {count:prior.count+1,value:prior.value+BigInt(c.value),mask:prior.mask | (1n << BigInt(i))};
      const current = next.get(used);
      if (!current || better(candidate,current,objective)) next.set(used,candidate);
    }
    states = next;
  }
  const choose = (cap:number) => Array.from(states).filter(([k])=>k<=cap)
    .reduce((a,b)=>better(b[1],a[1],objective) ? b : a);
  const [used,solution] = choose(available), [,extra] = choose(limit);
  const selected = (_:unknown,i:number) => (solution.mask & (1n<<BigInt(i))) !== 0n;
  const accepted = claims.filter(selected);
  const displaced = claims.flatMap((c,i) => selected(c,i) ? [] : [{ ...c, relief: sizes[i]!,
    shortfall: used + sizes[i]! - available, date: book.deliverAt }]);
  const marginal = { date: book.deliverAt, additionalProgrammes: extra.count - solution.count,
    changeInPlanningValue: String(extra.value - solution.value) };
  // A subset is lifted only by removing OPTIONAL obligations from a checked
  // product. Recheck its joint assignments and exposure, never union receipts.
  const subset = { ...book, programmes: book.programmes.filter(selected) };
  const chosen = accepted.length === claims.length ? policy : accepted.length ? proposeReliefPolicy(subset) : null;
  const result = chosen === policy ? full : chosen ? checkReliefBacking(subset,chosen,cut,resourceId,period) : null;
  if ((result && (result.status !== "COVERED" || result.proof.worst.units !== used)) ||
      claims.some((c,i)=>c.required && !selected(c,i))) return { status: "UNRESOLVED" as const, reason: "LIFT_FAILED" };
  return { status:"CHECKED" as const, available, used, binding, accepted, displaced, marginal,
    planningValue:String(solution.value), originalDigest:proof.sourceDigest, policy:chosen,
    coverage:result, executionAuthorityGranted:false as const };
}

/**
 * Local optima need not compose for a non-rectangular relation. When the
 * constructive choice fails, search the actual message-indexed policies of
 * a small coupled book. The mask denotes placements, never nature's moves.
 * Bounds are on work and original sizes. Exhaustion is not an impossibility
 * certificate. A found policy still goes through the independent checker.
 */
export function solveJointRelief(book: ReliefBook, cut: Cut, resourceId: string, period: number) {
  const policy = proposeReliefPolicy(book);
  const first = checkReliefBacking(book,policy,cut,resourceId,period);
  if (first.status !== "UNRESOLVED" || !("failure" in first) || !first.failure ||
      !first.checked.reasons.every(r => r.startsWith("COVENANT_LIMIT:") || r.startsWith("RESOURCE_LIMIT:")))
    return { policy, result: first, evaluated: 1 };
  const bits = policy.assignments.reduce((sum,a) => sum +
    a.freeByMessage.reduce((n,v) => n+v.free.length,0),0);
  if (bits > 12 || cut.resources.length > 4 || cut.outstanding.length > 16 ||
      cut.resources.some(r=>r.covenants.length > 2) || cut.horizon.periods > 4)
    return { policy, result: first, evaluated: 1, gap: "SEARCH_PROFILE" };
  const limit = Math.min(2**bits, Math.floor(32768 /
    (book.joint === "CARTESIAN" ? first.proof.branches : book.joint.tuples.length + first.proof.branches)));
  for (let mask=0; mask<limit; mask++) {
    const alternative = structuredClone(policy);
    let index=0;
    for (const a of alternative.assignments) for (const row of a.freeByMessage)
      row.free = Array.from(row.free,()=> (mask & (1<<index++)) ? "A" : "B").join("");
    const trial = checkReliefBacking(book,alternative,cut,resourceId,period);
    if (trial.status === "COVERED") return { policy:alternative, result:trial, evaluated:mask+2 };
  }
  return { policy, result:first, evaluated:limit+1, gap:"NO_SEPARATE_IMPOSSIBILITY_PROOF" };
}
