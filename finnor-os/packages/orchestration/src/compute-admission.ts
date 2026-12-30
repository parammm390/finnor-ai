import { createHash } from "node:crypto";
import { ER_ONE, ER_ZERO, ExperimentRational as R, sumRationals } from "../../epistemic-runtime/src/experiment-numerics";
import type { ExperimentExact } from "@finnor/shared-types";
import type { modelBudgetEnvelopeTx } from "@finnor/db";

type Envelope = Awaited<ReturnType<typeof modelBudgetEnvelopeTx>>;
export type ComputeParent = {
  tenantId: string; companyId: string; principalId: string; workId: string; workInputId: string;
  mandateRevision: string; policyEpoch: string; budgetParent: string; deadlineAt: number;
  evidenceVersions: Record<string, string>;
  planId?: string; reservationId?: string; assignmentGeneration?: string; requestId?: string;
  observationId?: string; assessmentId?: string;
};
type Choice = {
  id: string; period: string; slots: number; contribution: string;
  requires?: string[]; excludes?: string[]; validUntil?: number;
};
export type InspectionRoute = {
  id: string;
  kind: "exact_read" | "query" | "solver" | "stronger_model" | "rival_hypothesis" | "buyer_test" | "wait";
  evidenceKey: string;
  /** Current, independently read rights. An observation never adds a grant. */
  requiredRight?: string;
  /** Exclusive capability or price expiry applies only to this method. */
  usableUntil?: number;
  upperTokens: number | null;
  elapsedMs: Record<"queue" | "coldStart" | "reconstruction" | "switching" | "run" | "retry" | "verification" | "review", number | null>;
  /** Nonoverlapping incremental costs, after conversion into the objective unit.
   * The fee includes metered compute. Never add the ledger a second time. */
  costs: Record<"fee" | "delay" | "displacement" | "verification", string | null>;
  displaced?: string;
  outcomes: Array<{ id: string; probability: string | null; facts: string[] }>;
};
export type MissionFrontier = {
  unit: string; knownFacts: string[]; currentRights: string[]; observedKeys: string[];
  capacity: Array<{ period: string; available: number; backup?: { slots: number; fee: string } }>;
  opportunities: Array<{ id: string; requiredRight?: string; choices: Choice[] }>;
  routes: InspectionRoute[];
};

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const money = (value: string) => R.decimal(value);
const num = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 0) throw Error("INVALID_MISSION_BOUND");
  return n;
};
function unique(values: string[]) {
  if (values.some(v => typeof v !== "string" || !v.trim()) || new Set(values).size !== values.length)
    throw Error("AMBIGUOUS_MISSION_IDENTITY");
}
type Selection = { opportunity: string; choice: string; period: string };
type Alternative = { value: R; selected: Selection[]; backup: string[] };
type State = { used: number[]; selected: Selection[]; gross: R };

/** Finite per-period capacity slice. Opportunity owners supply legal choices
 * and residual capacity after protected obligations. No proposed allocation or
 * expected result enters this search. A backup lot is paid once iff needed. */
function solve(f: MissionFrontier, eligible: number[], budget: { remaining: number }): Alternative {
  const zero = f.capacity.map(() => 0);
  let states = new Map<string, State>([[zero.join(), { used: zero, selected: [], gross: ER_ZERO }]]);
  for (const [i, opportunity] of f.opportunities.entries()) {
    if (!eligible[i]) continue;
    const next = new Map(states); // declining this opportunity is always legal
    for (const [j, choice] of opportunity.choices.entries()) {
      if (!(eligible[i]! & (1 << j))) continue;
      const period = f.capacity.findIndex(row => row.period === choice.period);
      const resource = f.capacity[period]!;
      const contribution = money(choice.contribution);
      for (const state of states.values()) {
        if (--budget.remaining < 0) throw Error("MISSION_SEARCH_LIMIT");
        const used = [...state.used];
        const count = num(used[period]! + choice.slots);
        if (count > num(resource.available + (resource.backup?.slots ?? 0))) continue;
        used[period] = count;
        const key = used.join(), incumbent = next.get(key), gross = state.gross.add(contribution);
        if (!incumbent || gross.compare(incumbent.gross) > 0) {
          next.set(key, { used, gross, selected: [...state.selected, {
            opportunity: opportunity.id, choice: choice.id, period: choice.period,
          }] });
        }
        if (next.size > 4096) throw Error("MISSION_SEARCH_LIMIT");
      }
    }
    states = next;
  }
  let best: Alternative = { value: ER_ZERO, selected: [], backup: [] };
  for (const state of states.values()) {
    const backup = f.capacity.filter((row, i) => state.used[i]! > row.available);
    const value = state.gross.sub(sumRationals(backup.map(row => money(row.backup!.fee))));
    if (value.compare(best.value) > 0)
      best = { value, selected: state.selected, backup: backup.map(row => row.period) };
  }
  return best;
}

const timeFields = ["queue","coldStart","reconstruction","switching","run","retry","verification","review"] as const;
const costFields = ["fee","delay","displacement","verification"] as const;
type Estimate = {
  id: string; kind: InspectionRoute["kind"]; evidenceKey: string; displaced: string | null;
  costs: InspectionRoute["costs"]; elapsedMs: InspectionRoute["elapsedMs"]; upperTokens: number | null;
  reason: string; latestSafeStart: number | null; totalCost: ExperimentExact | null;
  branches: Array<{ observation: string; probability: string | null; choice: ReturnType<typeof describe> }>;
  gross: ExperimentExact | null; marginal: ExperimentExact | null; expected: ExperimentExact | null;
  downside: ExperimentExact | null; breakEvenFee: ExperimentExact | null;
  breakEven: { observation: string; probability: ExperimentExact } | null;
};
const describe = (a: Alternative, unit: string) => ({
  selected: a.selected.map(item => ({ ...item })), backup: [...a.backup], value: a.value.exact(unit),
});

/** Advice only. No authority, reservation, contact, cash posting or model call.
 * Always re-solve on current inputs. No history is mutated or used as a grant. */
export function admitMissionCompute(parent: ComputeParent, frontier: MissionFrontier, envelope: Envelope) {
  const f = structuredClone(frontier), unit = f.unit, now = num(envelope.nowMs);
  if (Object.values({ tenant: parent.tenantId, company: parent.companyId, principal: parent.principalId,
    work: parent.workId, input: parent.workInputId, mandate: parent.mandateRevision,
    epoch: parent.policyEpoch, budget: parent.budgetParent, unit }).some(x => !x?.trim())
    || Object.keys(parent.evidenceVersions).length === 0 || Object.values(parent.evidenceVersions).some(v => !v?.trim()))
    throw Error("UNBOUND_MISSION_INPUT");
  if (f.capacity.length > 16 || !f.capacity.length || f.opportunities.length > 64 || f.routes.length > 32
    || f.opportunities.some(o => o.choices.length > 16) || f.routes.some(r => r.outcomes.length > 32))
    throw Error("MISSION_INPUT_LIMIT");
  unique(f.capacity.map(row => row.period));
  unique(f.opportunities.map(o => o.id));
  unique(f.routes.map(r => r.id));
  for (const o of f.opportunities) unique(o.choices.map(c => c.id));
  for (const row of f.capacity) {
    num(row.available);
    if (row.backup) { num(row.backup.slots); money(row.backup.fee); }
  }
  const remainingMs = Math.max(0, num(parent.deadlineAt) - now);
  const budget = { remaining: 250_000 };
  // Only eligibility varies between solves on this immutable frontier. Recheck
  // rights, facts and expiry at each arrival. One 16-bit mask per opportunity
  // uniquely identifies the ordered choices, including mutually exclusive ones.
  // Never reuse prices, route decisions or an allocation across admissions.
  const allocations = new Map<string, Alternative>();
  const periods = new Set(f.capacity.map(row => row.period));
  function allocate(facts: Set<string>, at: number): Alternative {
    const eligible = f.opportunities.map(opportunity => {
      if (opportunity.requiredRight && !f.currentRights.includes(opportunity.requiredRight)) return 0;
      let mask = 0;
      for (const [i, choice] of opportunity.choices.entries()) {
        if (!periods.has(choice.period) || num(choice.slots) === 0)
          throw Error("UNBOUND_MISSION_CAPACITY");
        if (choice.validUntil !== undefined && at >= num(choice.validUntil)
          || choice.requires?.some(key => !facts.has(key)) || choice.excludes?.some(key => facts.has(key))) continue;
        mask |= 1 << i;
      }
      return mask;
    });
    const key = eligible.join();
    const existing = allocations.get(key);
    if (existing) return existing;
    const result = solve(f, eligible, budget);
    allocations.set(key, result);
    return result;
  }
  const fallback = allocate(new Set(f.knownFacts), now);
  const exact = (r: R) => r.exact(unit);
  let best = ER_ZERO, permission = ER_ZERO, winner: Estimate | undefined, gated: Estimate | undefined;
  const estimates = f.routes.map(route => {
    const { id, kind, evidenceKey, elapsedMs, costs, upperTokens } = route;
    const out: Estimate = { id, kind, evidenceKey, displaced: route.displaced ?? null, costs, elapsedMs, upperTokens,
      latestSafeStart: null, totalCost: null, branches: [], gross: null, marginal: null, expected: null, downside: null,
      breakEvenFee: null, breakEven: null, reason: "unknown" };
    const reject = (reason: string) => { out.reason = reason; return out; };
    if (!evidenceKey?.trim() || f.observedKeys.includes(evidenceKey)) return reject("duplicate_evidence");
    if (!route.outcomes.length || timeFields.some(k => elapsedMs[k] == null)) return reject("unknown_timing_or_outcomes");
    unique(route.outcomes.map(o => o.id));
    const duration = num(timeFields.reduce((total, k) => total + num(elapsedMs[k]!), 0));
    const deadline = Math.min(parent.deadlineAt, num(route.usableUntil ?? parent.deadlineAt));
    out.latestSafeStart = deadline - duration;
    if (remainingMs === 0 || duration > remainingMs ||
        route.usableUntil !== undefined && now >= out.latestSafeStart) return reject("late");
    if (upperTokens == null || kind === "stronger_model" && upperTokens === 0) return reject("unknown_token_bound");
    if (num(upperTokens) > 0 && (envelope.cap === null || envelope.unknown !== 0 ||
      envelope.available === null || upperTokens > envelope.available)) return reject("insufficient_compute");
    if (costFields.some(k => costs[k] == null)) return reject("unknown_conversion");
    const total = sumRationals(costFields.map(k => money(costs[k]!)));
    out.totalCost = exact(total);
    // Exclude invalid forecasts before they consume the shared search budget.
    // Keep null probabilities so the owner can still see break-even terms.
    let probabilities: R[] | null = null;
    try {
      const known = route.outcomes.flatMap(o => o.probability == null ? [] : [R.decimal(o.probability)]);
      if (known.length === route.outcomes.length) probabilities = known;
      const comparison = sumRationals(known).compare(ER_ONE);
      if (comparison > 0 || probabilities && comparison !== 0) return reject("invalid_distribution");
    } catch { return reject("invalid_distribution"); }
    let choices: Alternative[];
    try {
      choices = route.outcomes.map(o => allocate(new Set([...f.knownFacts, ...o.facts]), now + duration));
    } catch (error) {
      if (error instanceof Error && error.message === "MISSION_SEARCH_LIMIT") return reject("search_exhausted");
      throw error;
    }
    out.branches = route.outcomes.map((o,i) => ({
      observation: o.id, probability: o.probability, choice: describe(choices[i]!, unit),
    }));
    const ranked = choices.map((a,i) => ({ value: a.value, index: i })).sort((a,b) => a.value.compare(b.value));
    const low = ranked[0]!, high = ranked[ranked.length-1]!;
    out.downside = exact(low.value.sub(fallback.value).sub(total));
    if (choices.length === 2 && high.value.compare(low.value) > 0) {
      out.breakEven = { observation: route.outcomes[high.index]!.id,
        probability: fallback.value.add(total).sub(low.value).div(high.value.sub(low.value)).exact() };
    }
    if (!probabilities) return reject("unknown_probability");
    const posterior = sumRationals(choices.map((a,i) => a.value.mul(probabilities[i]!)));
    const gross = posterior.sub(fallback.value), gain = gross.sub(total);
    out.gross = exact(gross);
    out.marginal = exact(gain);
    out.expected = exact(posterior.sub(total));
    out.breakEvenFee = exact(gain.add(money(costs.fee!)));
    if (gain.n <= 0n) return reject(gain.n === 0n ? "retain_on_tie" : "dominated");
    if (kind === "buyer_test" && !route.requiredRight || route.requiredRight && !f.currentRights.includes(route.requiredRight)) {
      if (gain.compare(permission) > 0) { permission = gain; gated = out; }
      return reject("permission_required");
    }
    if (gain.compare(best) > 0 || gain.compare(best) === 0 && winner && upperTokens < winner.upperTokens!) {
      best = gain; winner = out;
    }
    return reject("eligible");
  });
  const request = permission.compare(best) > 0 ? gated : undefined;
  const strongest = [...estimates].filter(x => x.marginal !== null && x !== winner && x !== request)
    .sort((a,b) => new R(BigInt(b.marginal!.numerator),BigInt(b.marginal!.denominator))
      .compare(new R(BigInt(a.marginal!.numerator),BigInt(a.marginal!.denominator))))[0];
  const cut = { parent: structuredClone(parent), frontier: f, envelope: { ...envelope } };
  return {
    inputDigest: hash(cut), parent: cut.parent, envelope: cut.envelope, remainingMs,
    decision: request ? "request_permission" : winner ? "investigate" : "retain",
    selected: request ? null : winner?.id ?? null, permissionFor: request?.id ?? null,
    strongestRejected: request && winner ? winner.id : strongest?.id ?? null,
    latestSafeStart: (request ?? winner)?.latestSafeStart ?? null,
    fallback: describe(fallback, unit), estimates, modelRequired: !request && (winner?.upperTokens ?? 0) > 0,
    executionAuthorityGranted: false as const, reservation: null, verifiedCash: null,
    qualification: "CONDITIONAL_ON_SUPPLIED_CURRENT_FACTS" as const,
  };
}
