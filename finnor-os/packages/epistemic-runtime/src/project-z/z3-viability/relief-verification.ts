import { allocationSchedule, verifyCanonicalResourceSchedules, type CanonicalResourceScheduleInput } from "../../allocation-resource-check";
import { allocationDerivedQuantity as quantity } from "../../allocation-contracts";
import { epistemicHash } from "../../source-precedence";
import { originalReliefBook, reliefPolicy, type ReliefBook, type ReliefPolicy, type Programme } from "./relief-policy";

type Use = { history: number; message: string; units: number };
type Extremum = { units: number; local: Use[] };
const unsupported = (reason: string) => ({ status: "UNSUPPORTED" as const, reason });
const unresolved = (reason: string) => ({ status: "UNRESOLVED" as const, reason });

function distance(a: string, b: string) {
  let mismatches = 0;
  for (let i = 0; i < a.length; i++) if (a.charCodeAt(i) !== b.charCodeAt(i)) mismatches++;
  return mismatches;
}

/** Exactly two disjoint Hamming balls. Membership + cardinality + no
 * duplicates proves equality, independently of how the list was built. */
function complete(p: Programme) {
  const n = p.sites.length;
  const size = 2 * (1 + n + (p.exceptions === 2 ? n * (n - 1) / 2 : 0));
  if (n <= 2 * p.exceptions || p.pattern.length !== n || p.nominations.length !== size ||
      new Set(p.nominations).size !== size) return;
  const sides = [];
  for (const x of p.nominations) {
    const d = distance(x, p.pattern);
    if (x.length !== n || Math.min(d, n - d) > p.exceptions) return;
    sides.push(d <= p.exceptions ? "first" : "second");
  }
  return sides;
}

function messages(p: Programme, x: string, at: number, side: string) {
  const r = p.release;
  if (r.disposition === "denied" || r.recipient !== p.earlyActor || at < r.availableAt ||
      at >= r.expiresAt || r.kind === "none") return ["silent"];
  const message = r.kind === "raw" ? x[p.sites.indexOf(r.rawSite!)]! :
    r.kind === "detail" ? x : side;
  return r.disposition === "may_be_silent" ? [message, "silent"] : [message];
}

// Lower bound independent of the placement constructor. Within a ball an
// adversary flips up to r remaining *matches*. Enumerate the distance of
// every possible centre choice, including both values of a disclosed bit.
function unavoidable(p: Programme, message: string): number {
  const n = p.sites.length, r = p.exceptions;
  if (message === "first" || message === "second") return r;
  if (message.length === n && /^[AB]+$/.test(message)) return 0;
  const raw = message !== "silent";
  const w = n - Number(raw);
  let best = n;
  for (let i = 0; i <= w; i++) {
    const first = Math.min(w, i + r);
    const second = Math.min(w, w - i + r - Number(raw));
    best = Math.min(best, Math.max(first, second));
  }
  // Taking the disclosed slot can only add one collision.
  return best;
}

/** Expand both real jobs at every site of a witness. The operator has no
 * action before the placement, or after the original delivery deadline. */
export function liftReliefWitness(book: ReliefBook, policy: ReliefPolicy, point: Extremum) {
  return point.local.map(({ history, message }, i) => {
    const p = book.programmes[i]!, x = p.nominations[history]!;
    const y = policy.assignments[i]!.freeByMessage.find(row => row.message === message)!.free;
    return { programme: p.id, message, nomination: x, earlyActor: p.earlyActor, deliveryActor: p.deliveryActor,
      assignments: p.sites.map((site, j) => ({ site, early: y[j] === "A" ? "B" : "A",
        nominated: x[j]!, late: y[j] === x[j] ? x[j]! : "RELIEF" })) };
  });
}

/** Check a proposed policy against a separately supplied original book.
 * Silence is adversarial even for a true statement. Every path progresses
 * through placement and then delivery, with no loops, retries or dropped jobs. */
export function verifyReliefPolicy(source: ReliefBook, policy: ReliefPolicy) {
  const parsed = originalReliefBook.safeParse(source);
  if (!parsed.success) return unsupported("RELIEF_PROFILE");
  const candidate = reliefPolicy.safeParse(policy);
  if (!candidate.success) return unresolved("POLICY_GRAMMAR");
  policy = candidate.data;
  const b = parsed.data, n = b.programmes.length;
  if (b.decideAt >= b.deliverAt || b.deliverAt > b.deadline) return unsupported("DELIVERY_CLOCK");
  const sites = b.programmes.flatMap(p => p.sites);
  if (new Set(sites).size !== sites.length || new Set(b.programmes.map(p => p.id)).size !== n)
    return unsupported("SHARED_PRIMARY_OR_DUPLICATE_PROGRAMME");
  const sourceDigest = epistemicHash(b);
  if (policy.sourceDigest !== sourceDigest || policy.revision !== b.revision || policy.assignments.length !== n) return unresolved("POLICY_BINDING");
  let histories = 0, branches = 0, lowerBound = 0;
  const byProgramme: { least: Use[]; greatest: Use[] }[] = [];
  for (const [i, p] of b.programmes.entries()) {
    const a = policy.assignments[i]!;
    if (p.release.kind === "raw" && !p.sites.includes(p.release.rawSite!)) return unsupported("RAW_SITE");
    const sides = complete(p);
    if (!sides) return unresolved("ORIGINAL_DOMAIN_INCOMPLETE");
    if (a.programme !== p.id || a.actor !== p.earlyActor || a.later !== "USE_NOMINATED_LANE_OR_RELIEF")
      return unresolved("ACTOR_OR_DELIVERY");
    const slots = new Map(a.freeByMessage.map(row => [row.message, row.free]));
    if (slots.size !== a.freeByMessage.length) return unresolved("INDISTINGUISHABLE_HISTORIES");
    const seen = new Set<string>(), least: Use[] = [], greatest: Use[] = [];
    for (const [history, x] of p.nominations.entries()) {
      histories++;
      for (const message of messages(p, x, b.decideAt, sides[history]!)) {
        const y = slots.get(message);
        if (!y || y.length !== x.length || /[^AB]/.test(y)) return unresolved("MISSING_OR_INVALID_PLACEMENT");
        seen.add(message);
        branches++;
        const demand = { history, message, units: distance(x, y) };
        if (!least[history] || least[history]!.units > demand.units) least[history] = demand;
        if (!greatest[history] || greatest[history]!.units < demand.units) greatest[history] = demand;
      }
    }
    if (seen.size !== slots.size) return unresolved("UNAVAILABLE_OBSERVATION");
    let bound = 0;
    for (const message of seen) bound = Math.max(bound, unavoidable(p, message));
    // In a product the local adversaries can all act at once. For an
    // explicit relation only a full projection onto each component is known.
    lowerBound = b.joint === "CARTESIAN" ? lowerBound + bound : Math.max(lowerBound, bound);
    byProgramme.push({ least, greatest });
  }

  const total = (local: Use[]): Extremum => ({ units: local.reduce((sum, e) => sum + e.units, 0), local });
  let worst: Extremum, best: Extremum;
  if (b.joint === "CARTESIAN") {
    worst = total(byProgramme.map(p => p.greatest.reduce((a, v) => a.units >= v.units ? a : v)));
    best = total(byProgramme.map(p => p.least.reduce((a, v) => a.units <= v.units ? a : v)));
  } else {
    // The supplied original tuples constrain nominations; optional silence
    // remains independent. Never combine peaks from incompatible tuples.
    if (b.joint.tuples.length * n > 262144) return unsupported("JOINT_RELATION_LIMIT");
    const rows = new Set<string>(), covered = byProgramme.map(() => new Set<number>());
    worst = { units: -1, local: [] };
    best = { units: Infinity, local: [] };
    for (const tuple of b.joint.tuples) {
      const key = tuple.join(",");
      if (tuple.length !== n || rows.has(key) || tuple.some((v, i) => v >= byProgramme[i]!.least.length))
        return unresolved("INVALID_JOINT_RELATION");
      rows.add(key);
      tuple.forEach((v, i) => covered[i]!.add(v));
      const lo = total(tuple.map((v, i) => byProgramme[i]!.least[v]!));
      const hi = total(tuple.map((v, i) => byProgramme[i]!.greatest[v]!));
      if (lo.units < best.units) best = lo;
      if (hi.units > worst.units) worst = hi;
    }
    if (covered.some((v, i) => v.size !== byProgramme[i]!.least.length)) return unresolved("MISSING_JOINT_PROJECTION");
  }
  if (worst.units < lowerBound) return unresolved("INCONSISTENT_BOUND");
  return { status: "CHECKED" as const, sourceDigest, policyDigest: epistemicHash(policy),
    histories, branches, worst, best, lowerBound, minimumProved: worst.units === lowerBound };
}

type Cut = Omit<CanonicalResourceScheduleInput, "paths">;

/** The only variable increment in this profile is the scalar number of
 * collisions on one date. Each canonical prefix and signed covenant is
 * affine in that scalar, so BOTH attained endpoints suffice. No slicing. */
export function checkReliefBacking(book: ReliefBook, policy: ReliefPolicy, cut: Cut, resourceId: string, period: number) {
  const proof = verifyReliefPolicy(book, policy);
  if (proof.status !== "CHECKED") return proof;
  const pool = cut.resources.find(r => r.resourceId === resourceId);
  const date = Date.parse(cut.horizon.startAt) + period * cut.horizon.periodMs;
  if (!pool || pool.resourceClass !== "OPERATIONAL_CAPACITY" || pool.currency !== null ||
      !["OCCUPANCY", "CUMULATIVE_EXPENDITURE"].includes(pool.kind) ||
      !Number.isInteger(period) || period < 0 || period > cut.horizon.periods || date !== book.deliverAt)
    return unsupported("RELIEF_RESOURCE_OR_DATE");
  if (!(Date.parse(cut.knowledgeAt) <= book.decideAt) ||
      cut.resources.some(r => !(Date.parse(r.validUntil) > book.deliverAt))) return unresolved("BACKING_CLOCK");
  const paths = [proof.best, proof.worst].map((point, index) => {
    const increment = allocationSchedule(cut.resources, cut.horizon.periods);
    increment.get(resourceId)![period] = quantity(String(point.units));
    return { id: index ? "maximum-relief" : "minimum-relief", increment };
  });
  const checked = verifyCanonicalResourceSchedules({ ...cut, paths });
  const failure = checked.witnesses.find(w => w.constraintId === "resource:" + resourceId &&
    w.scenarioId === "maximum-relief" && quantity(w.margin).n < 0n) ??
    checked.witnesses.find(w => quantity(w.margin).n < 0n);
  const witness = failure?.scenarioId === "minimum-relief" ? proof.best : proof.worst;
  const limiting = failure?.constraintId === "resource:" + resourceId && failure.scenarioId === "maximum-relief";
  const actualShortfall = limiting && quantity(failure!.margin).add(quantity(String(proof.worst.units - proof.lowerBound))).n < 0n;
  const exactCut = checked.reasons.every(r => r.startsWith("RESOURCE_LIMIT:") || r.startsWith("COVENANT_LIMIT:"));
  return { status: checked.feasible ? "COVERED" as const :
    exactCut && actualShortfall ? "INFEASIBLE" as const : "UNRESOLVED" as const,
    proof, checked, witness: liftReliefWitness(book, policy, witness), failure,
    executionAuthorityGranted: false as const };
}
