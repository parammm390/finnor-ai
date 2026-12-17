import type { AcquisitionBudget, AcquisitionUsage, EpistemicScope, InformationAction, InformationObservation } from "./contracts";
import {
  assertInformationAction, assertInformationObservationForAction, budgetAllowsAction,
  createInformationAction, informationActionFingerprint, informationActionPrivacyErrors,
} from "./information-actions";

/** A single actor at a single decision time. Each row must already include
 * continuation feasibility. Return an inclusion-minimal obstruction on failure. */
export function commonAction(rows: readonly { history: string; moves: readonly string[] }[]) {
  if (!rows.length || rows.length > 256 || new Set(rows.map(r => r.history)).size !== rows.length
    || rows.some(r => !r.history || r.moves.length > 256 || r.moves.some(m => !m))) {
    throw new RangeError("Unsupported history set");
  }
  const sets = rows.map(r => new Set(r.moves));
  const shared = (indices: number[]) => [...sets[indices[0]!]!].filter(m => indices.every(i => sets[i]!.has(m)));
  const indices = rows.map((_, i) => i);
  const [move] = shared(indices).sort();
  if (move) return { move, conflict: [] };
  for (const i of [...indices]) {
    const rest = indices.filter(j => i !== j);
    if (rest.length && !shared(rest).length) indices.splice(indices.indexOf(i), 1);
  }
  return { move: null, conflict: indices.map(i => rows[i]!.history) };
}

function distance(x: number, y: number) {
  let n = 0;
  for (let bits = x ^ y; bits; bits &= bits - 1) n++;
  return n;
}

/** Exhaust all pairs of free-lane vectors. A binary question can separate the
 * futures iff two balls cover the domain. Assigning overlap to the first ball
 * is sufficient. No assumed majority, exception bound or supplied classifier. */
export function nominationPolicies(input: readonly string[]) {
  const width = input[0]?.length ?? 0;
  if (width < 1 || width > 8 || input.length > 128 || new Set(input).size !== input.length
    || input.some(x => x.length !== width || !/^[01]+$/.test(x))) {
    throw new RangeError("Unsupported or ambiguous nomination domain");
  }
  const histories = [...input].sort();
  const values = histories.map(x => parseInt(x, 2));
  const lanes = Array.from({ length: 1 << width }, (_, i) => i);
  const cost = lanes.map(y => values.map(x => distance(x, y)));
  const all = values.map((_, i) => i);
  const label = (y: number) => y.toString(2).padStart(width, "0");
  function branch(indices: number[], answer: number, centre?: number) {
    let free = 0, relief = width + 1, worst = -1;
    for (const y of centre === undefined ? lanes : [centre]) {
      let maximum = -1, witness = -1;
      for (const i of indices) {
        const d = cost[y]![i]!;
        if (d > maximum) { maximum = d; witness = i; }
        if (maximum >= relief) break;
      }
      if (maximum < relief) { relief = maximum; free = y; worst = witness; }
    }
    return { answer, free: label(free), assignEarly: label(free ^ (lanes.length - 1)),
      relief, worst: histories[worst]!, members: indices.map(i => histories[i]!) };
  }
  const none = [branch(all, 0)];
  const raw = Array.from({ length: width }, (_, site) => [0, 1].flatMap(answer => {
    const group = all.filter(i => histories[i]![site] === String(answer));
    return group.length ? [branch(group, answer)] : [];
  }));
  // Keep the uncovered histories in 32-bit words. Test each unordered
  // pair once. An empty intersection means the two centres cover the cut.
  const words = Math.ceil(all.length / 32);
  const uncovered = new Uint32Array(words * lanes.length);
  for (let radius = 0; radius < none[0]!.relief; radius++) {
    uncovered.fill(0);
    for (const y of lanes) {
      const row = cost[y]!;
      for (const i of all) if (row[i]! > radius) {
        const word = y * words + (i >>> 5);
        uncovered[word] = uncovered[word]! | (1 << (i & 31));
      }
    }
    for (const first of lanes) {
      pair: for (let second = first + 1; second < lanes.length; second++) {
        for (let j = 0; j < words; j++) {
          if (uncovered[first * words + j]! & uncovered[second * words + j]!) continue pair;
        }
        const left = all.filter(i => cost[first]![i]! <= radius);
        const rest = all.filter(i => cost[first]![i]! > radius);
        return { none, raw, binary: [branch(left, 0, first), branch(rest, 1, second)] };
      }
    }
  }
  return { none, raw, binary: none };
}

export type InquiryScope = {
  scope: EpistemicScope & { workId: string };
  purpose: string;
  basis: string;
  now: number;
  budget: AcquisitionBudget;
  usage: AcquisitionUsage;
};

export function proposedObservation(context: InquiryScope, source: string, question: string, latencyMs: number) {
  const option = { adapterId: "SOURCE_TRUTH_OBSERVATION", kind: "INSPECT", expectedAuthority: "GOVERNED_OBSERVATION",
    reason: "Distinguish incompatible delivery commitments" } as const;
  const { scope, purpose, basis } = context;
  return createInformationAction(scope, {
    id: basis, requiredPropositionId: source, category: "EXTERNAL_UNKNOWN", reasonCodes: [],
    decisionDependency: { decisionId: scope.decisionId, criticality: "CONSEQUENTIAL", mandatory: true },
    whyUnresolved: option.reason, possibleAcquisitionActions: [option],
    consequenceOfActingWithoutResolution: "Insufficient relief for an admissible nomination",
  }, option, {
    query: { basis, source, question, purpose, recipient: scope.principalId, workId: scope.workId, tenantId: scope.tenantId },
    latency: { expectedMs: latencyMs, maximumMs: latencyMs },
    sensitivity: ["FINANCIAL"],
  });
}

/** The owner resolves the exact request, release and observable use together.
 * A proposed question, a caller-supplied reference or a signed assertion alone
 * never satisfies this boundary. No adapter is invoked from planning. */
export function examineObservation(context: InquiryScope, action: InformationAction, cutoff: number,
  answers: readonly number[], authorizationRefs: readonly string[], availableAt: number, result?: InformationObservation) {
  assertInformationAction(action);
  const { now, budget, usage } = context;
  const until = Math.min(cutoff, Date.parse(budget.deadline));
  const denied = { state: "denied", answer: null } as const;
  if (action.scope.tenantId !== context.scope.tenantId || action.scope.principalId !== context.scope.principalId
      || action.scope.workId !== context.scope.workId || action.scope.decisionId !== context.scope.decisionId
      || action.requiredInput.query.basis !== context.basis || action.requiredInput.query.purpose !== context.purpose
      || !authorizationRefs.length || authorizationRefs.some(ref => !ref)
      || informationActionPrivacyErrors({ ...action, privacyExposure: {
        ...action.privacyExposure, authorizationEvidenceRefs: [...authorizationRefs],
      } }).length) return denied;
  if (now >= until) return { state: "late", answer: null } as const;
  if (!result) {
    const budgetCheck = budgetAllowsAction(budget, usage, action, new Date(now).toISOString());
    if (!budgetCheck.allowed) return { state: "budget", answer: null, reasons: budgetCheck.reasonCodes } as const;
    return { state: now + action.latency.maximumMs >= until ? "late" : "pending", answer: null } as const;
  }
  try { assertInformationObservationForAction(action, result); } catch { return denied; }
  const observed = Date.parse(result.observedAt);
  if (observed > now || observed >= until || usage.costUnits < action.cost.toolUnits + action.cost.monetaryUnits
      || !usage.selectedActionFingerprints.includes(informationActionFingerprint(action))) return denied;
  if (result.outcome === "FAILED" && result.failureCode === "COUNTERPARTY_REFUSED") {
    return { state: "refused", answer: null } as const;
  }
  if (result.outcome !== "OBSERVED") return { state: result.outcome, answer: null } as const;
  const [evidence] = result.evidence;
  if (result.evidence.length !== 1 || !evidence || !evidence.id.trim() || evidence.freshness.status !== "FRESH"
      || result.propositionIds.length !== 1 || authorizationRefs.includes(evidence.id)
      || (evidence.freshness.maxAgeMs !== undefined && (!Number.isSafeInteger(evidence.freshness.maxAgeMs)
        || now - Date.parse(evidence.observedAt) > evidence.freshness.maxAgeMs))
      || evidence.confidence.level !== "VERIFIED" || typeof evidence.value !== "number" || !answers.includes(evidence.value)
      || !(availableAt <= Date.parse(evidence.observedAt) && Date.parse(evidence.observedAt) <= observed && observed <= Date.parse(evidence.ingestedAt)
        && Date.parse(evidence.ingestedAt) <= now)
      || (evidence.validAt !== undefined && !(Date.parse(evidence.validAt) <= now))
      || (evidence.validTo !== undefined && !(now < Date.parse(evidence.validTo)))) return denied;
  const validUntil = Math.min(until, evidence.validTo === undefined ? until : Date.parse(evidence.validTo),
    evidence.freshness.maxAgeMs === undefined ? until : Date.parse(evidence.observedAt) + evidence.freshness.maxAgeMs + 1);
  return { state: "observed", answer: evidence.value, evidenceId: evidence.id, observedAt: result.observedAt, validUntil } as const;
}

/** L3. The admitted roster, not a supplied pattern or answer, is the input.
 * For n >= 7 two vectors from the same radius-one ball differ in at most
 * two positions. Vectors from opposite balls differ in at least n-2. The
 * column majority of either complete ball recovers its centre. Require set
 * equality even when the omitted neighbour would not affect the decision. */
export function completeNominationPolicies(input: readonly string[], sites: readonly number[]) {
  const width = input[0]?.length ?? 0;
  if (width < 7 || width > 255 || input.length !== 2 * (width + 1)
      || sites.some(i => !Number.isInteger(i) || i < 0 || i >= width)
      || input.some(x => x.length !== width || !/^[01]+$/.test(x))) {
    throw new RangeError("Unsupported nomination roster");
  }
  const histories = [...input].sort();
  const complement = (x: string) => x.replace(/[01]/g, bit => bit === "0" ? "1" : "0");
  function differences(x: string, y: string) {
    let n = 0;
    for (let i = 0; i < width; i++) if (x[i] !== y[i]) n++;
    return n;
  }
  const group = histories.filter(h => differences(histories[0]!, h) <= 2);
  const positions = Array.from({ length: width }, (_, i) => i);
  const centre = positions.map(i => group.filter(h => h[i] === "1").length * 2 > group.length ? "1" : "0").join("");
  const remaining = new Set(histories);
  const balls = [centre, complement(centre)].map(free => {
    const members = [free, ...positions.map(i => free.slice(0, i) + complement(free[i]!) + free.slice(i + 1))];
    for (const h of members) if (!remaining.delete(h)) throw new RangeError("Incomplete nomination roster");
    return members.sort();
  });
  if (remaining.size) throw new RangeError("Uncovered history");

  function branch(members: string[], free: string, answer: number) {
    let relief = -1, worst = "";
    for (const h of members) {
      const d = differences(h, free);
      if (d > relief) { relief = d; worst = h; }
    }
    return { members, free, answer, relief, worst, assignEarly: complement(free) };
  }
  // Leave m positions opposite the matching centre. Unobserved cost is
  // max(min(n,m+1),min(n,n-m+1)). For one known site the other ball must
  // spend its inversion there, so the second term becomes n-1-m.
  function balanced(pattern: string, site?: number) {
    let left = Math.floor((width - Number(site !== undefined)) / 2);
    return positions.map(i => i !== site && left-- > 0 ? complement(pattern[i]!) : pattern[i]!).join("");
  }
  const raw: ReturnType<typeof branch>[][] = [];
  for (const i of new Set(sites)) {
    raw[i] = [0, 1].map(a => branch(histories.filter(h => Number(h[i]) === a),
      balanced(Number(centre[i]) === a ? centre : complement(centre), i), a));
  }
  return { none: [branch(histories, balanced(centre), 0)], raw,
    binary: balls.map((members, i) => branch(members, i ? complement(centre) : centre, i)) };
}
