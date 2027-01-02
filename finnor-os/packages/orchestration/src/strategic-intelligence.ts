import { randomBytes } from "node:crypto";
import { sha256 } from "../../planning/src/canonical";

const basis = 10000n;
const byId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const floor = (n: bigint, d: bigint) => n >= 0n ? n / d : (n - d + 1n) / d;
const validateIds = (ids: readonly string[]) => {
  if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) throw new RangeError("Invalid or duplicate identifier");
};
const weights = (values: readonly number[]) => {
  if (values.some(v => !Number.isInteger(v) || v < 0 || v > 10000) || values.reduce((a, b) => a + b, 0) !== 10000)
    throw new RangeError("Probabilities must sum to 10000 basis points");
  return values.map(BigInt);
};
type ValueInput = {
  states: readonly { id: string; probabilityBps: number }[];
  decisions: readonly { id: string; values: Readonly<Record<string, bigint>> }[];
  researchCost?: bigint;
};

function valueModel({ states, decisions, researchCost = 0n }: ValueInput) {
  validateIds(states.map(s => s.id));
  validateIds(decisions.map(d => d.id));
  if (!decisions.length || researchCost < 0n) throw new RangeError("Missing decisions or invalid research cost");
  const prior = weights(states.map(s => s.probabilityBps));
  const actions = [...decisions].sort((a, b) => byId(a.id, b.id)).map(d => ({
    id: d.id,
    payoffs: states.map(s => {
      if (!Object.hasOwn(d.values, s.id) || typeof d.values[s.id] !== "bigint") throw new RangeError("Missing state payoff");
      return d.values[s.id]!;
    }),
  }));
  function best(w: readonly bigint[]) {
    let selected: { id: string; value: bigint } | undefined;
    for (const a of actions) {
      const value = a.payoffs.reduce((sum, v, i) => sum + v * w[i]!, 0n);
      if (!selected || value > selected.value) selected = { id: a.id, value };
    }
    return selected!;
  }
  const current = best(prior);
  const perfect = states.map((_, i) => best(prior.map((_, j) => i === j ? 1n : 0n)));
  const evPerfect = perfect.reduce((sum, p, i) => sum + p.value * prior[i]!, 0n);
  return { prior, best, current, perfect, evPerfect, researchCost };
}

function researchGain(value: bigint, cost: bigint, denominator: bigint) {
  const gain = value - cost * denominator;
  return { worthResearching: gain > 0n, netResearchGain: floor(gain, denominator) };
}

export function computeEvpi(input: ValueInput) {
  const { current, perfect, evPerfect, researchCost } = valueModel(input);
  const value = evPerfect - current.value;
  return { expectedValueWithCurrentInfo: floor(current.value, basis), expectedValueWithPerfectInfo: floor(evPerfect, basis),
    evpi: floor(value, basis), exact: { current: current.value, perfect: evPerfect, evpi: value, denominator: basis },
    bestPriorDecisionId: current.id, bestDecisionByState: Object.fromEntries(input.states.map((s, i) => [s.id, perfect[i]!.id])),
    ...researchGain(value, researchCost, basis) };
}

export function computeEvsi(input: ValueInput & { signals: readonly string[];
  likelihoodBps: Readonly<Record<string, Readonly<Record<string, number>>>> }) {
  const { prior, best, current, evPerfect, researchCost } = valueModel(input);
  validateIds(input.signals);
  const likelihood = input.states.map(s => {
    const row = input.likelihoodBps[s.id];
    if (!Object.hasOwn(input.likelihoodBps, s.id) || !row) throw new RangeError("Missing state likelihoods");
    return weights(input.signals.map(id => {
      if (!Object.hasOwn(row, id)) throw new RangeError("Missing signal likelihood");
      return row[id]!;
    }));
  });
  const choices = input.signals.map((id, j) => {
    const joint = prior.map((p, i) => p * likelihood[i]![j]!);
    return { id, decision: joint.some(p => p > 0n) ? best(joint) : null };
  });
  const sample = choices.reduce((sum, c) => sum + (c.decision?.value ?? 0n), 0n);
  const denominator = basis * basis, evsi = sample - current.value * basis;
  return { expectedValueWithSampleInfo: floor(sample, denominator), evsi: floor(evsi, denominator),
    evpi: floor(evPerfect - current.value, basis), exact: { sample, evsi, denominator },
    bestDecisionBySignal: Object.fromEntries(choices.map(c => [c.id, c.decision?.id ?? null])),
    ...researchGain(evsi, researchCost, denominator) };
}

type DatedDecision = { id: string; value: bigint; capacity: bigint; deadlineMs: number };
type Point = { capacity: bigint; value: bigint };
const zero: Point = { capacity: 0n, value: 0n };
function extend(frontier: Point[], decision: DatedDecision, limit: bigint) {
  if (decision.value <= 0n) return frontier;
  const candidates = [...frontier, ...frontier.flatMap(p => p.capacity + decision.capacity <= limit
    ? [{ capacity: p.capacity + decision.capacity, value: p.value + decision.value }] : [])];
  candidates.sort((a, b) => a.capacity < b.capacity ? -1 : a.capacity > b.capacity ? 1 : a.value > b.value ? -1 : a.value < b.value ? 1 : 0);
  const result: Point[] = [];
  for (const p of candidates) if (!result.length || p.value > result.at(-1)!.value) result.push(p);
  return result;
}

export function rankByDeadlineSensitivity(decisions: readonly DatedDecision[], capacity: bigint, nowMs: number) {
  validateIds(decisions.map(d => d.id));
  if (capacity < 0n || !Number.isSafeInteger(nowMs) || decisions.some(d =>
    d.capacity < 0n || !Number.isSafeInteger(d.deadlineMs) || !Number.isSafeInteger(d.deadlineMs - nowMs)))
    throw new RangeError("Invalid decision capacity or deadline");
  const forward: Point[][] = [[zero]], backward: Point[][] = Array.from({ length: decisions.length + 1 });
  backward[decisions.length] = [zero];
  for (let i = 0; i < decisions.length; i++) forward.push(extend(forward[i]!, decisions[i]!, capacity));
  for (let i = decisions.length - 1; i >= 0; i--) backward[i] = extend(backward[i + 1]!, decisions[i]!, capacity);
  const portfolioValue = forward.at(-1)!.at(-1)!.value;
  return decisions.map((decision, i) => {
    let valueWithout = 0n, k = backward[i + 1]!.length - 1;
    for (const left of forward[i]!) {
      const right = backward[i + 1]!;
      while (k >= 0 && left.capacity + right[k]!.capacity > capacity) k--;
      if (k >= 0 && left.value + right[k]!.value > valueWithout) valueWithout = left.value + right[k]!.value;
    }
    return { id: decision.id, deadlineMs: decision.deadlineMs, portfolioValue, valueWithout,
      timeToDeadlineMs: Math.max(0, decision.deadlineMs - nowMs), valueLostIfDelayed: portfolioValue - valueWithout };
  }).sort((a, b) => {
    const dueA = a.timeToDeadlineMs === 0 && a.valueLostIfDelayed > 0n;
    const dueB = b.timeToDeadlineMs === 0 && b.valueLostIfDelayed > 0n;
    if (dueA !== dueB) return dueA ? -1 : 1;
    const x = a.valueLostIfDelayed * BigInt(b.timeToDeadlineMs || 1);
    const y = b.valueLostIfDelayed * BigInt(a.timeToDeadlineMs || 1);
    return (!dueA && x !== y ? x > y ? -1 : 1 : 0) || a.deadlineMs - b.deadlineMs ||
      (a.valueLostIfDelayed === b.valueLostIfDelayed ? byId(a.id, b.id) : a.valueLostIfDelayed > b.valueLostIfDelayed ? -1 : 1);
  });
}

type Scope = { tenantId: string; principalId: string; mandateId: string };
type Decision = { selectedIds: readonly string[]; net: bigint };
type SealInput = Scope & { incumbentDecision: Decision; sealedAt: string; nonce?: string };
type SealReceipt = Scope & { commitmentDigest: string; recordedAt: string };
type Evaluation = Scope & { evaluatedAt: string; discoveredDecision: Decision; receipt: SealReceipt };

function instant(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new RangeError("Use a canonical UTC timestamp");
  return ms;
}

function normalize(decision: Decision) {
  validateIds(decision.selectedIds);
  if (typeof decision.net !== "bigint") throw new RangeError("Decision net must be a bigint");
  return { net: decision.net.toString(), selectedIds: [...decision.selectedIds].sort(byId) };
}

/** Store only the digest in trusted custody before starting evaluation.
 * Keep the nonce and decision private until the reveal. */
export function createSealedIncumbentCommitment(input: SealInput) {
  const { tenantId, principalId, mandateId, sealedAt } = input;
  const nonce = input.nonce ?? randomBytes(32).toString("hex");
  if (![tenantId, principalId, mandateId].every(id => id.trim()) || !/^(?:[0-9a-f]{2}){16,64}$/.test(nonce))
    throw new RangeError("Invalid commitment scope or nonce");
  instant(sealedAt);
  const incumbentDecision = normalize(input.incumbentDecision);
  const commitmentDigest = sha256({ tenantId, principalId, mandateId, incumbentDecision, sealedAt, nonce });
  return { tenantId, principalId, mandateId, sealedAt, nonce,
    incumbentDecision: { net: input.incumbentDecision.net, selectedIds: incumbentDecision.selectedIds }, commitmentDigest };
}

type Commitment = ReturnType<typeof createSealedIncumbentCommitment>;
type Rejection = "INVALID_INPUT" | "SCOPE_MISMATCH" | "DIGEST_MISMATCH" | "RECEIPT_MISMATCH" | "NOT_PRECOMMITTED";
type ComparisonBase = { commitmentDigest: string; sealedAt: string; evaluatedAt: string };
export type DiscoveryVsIncumbentComparison = ComparisonBase & (
  { verified: false; reason: Rejection } |
  { verified: true; reason: null; incumbentNet: bigint; discoveredNet: bigint; netUplift: bigint; beatsIncumbent: boolean;
    newlyDiscoveredIds: string[]; droppedIncumbentIds: string[] });

/** The writer must acknowledge a durable, authenticated receipt; the initial
 * evaluation read belongs inside evaluate, not before this boundary. */
export async function evaluateWithSealedIncumbent(input: Omit<SealInput, "sealedAt">, ports: {
  now: () => string;
  record: (seal: Readonly<Scope & { commitmentDigest: string }>) => Promise<SealReceipt>;
  evaluate: () => Promise<Decision>;
}): Promise<DiscoveryVsIncumbentComparison> {
  const { tenantId, principalId, mandateId } = input;
  const scope = { tenantId, principalId, mandateId };
  const commitment = createSealedIncumbentCommitment({ ...input, sealedAt: ports.now() });
  const receipt = { ...await ports.record(Object.freeze({ ...scope, commitmentDigest: commitment.commitmentDigest })) };
  const evaluatedAt = ports.now();
  // Use the same rules before opening source records and again on the reveal.
  const evaluation = { ...scope, evaluatedAt, receipt };
  const admitted = verifySealedIncumbentCommitment(commitment, { ...evaluation,
    discoveredDecision: commitment.incumbentDecision });
  if (!admitted.verified) return admitted;
  return verifySealedIncumbentCommitment(commitment, { ...evaluation, discoveredDecision: await ports.evaluate() });
}

/** Evaluation clock, receipt and identities must come from the authorized
 * evaluation and pre-existing custody, never from the reveal submitter. */
export function verifySealedIncumbentCommitment(commitment: Commitment, evaluation: Evaluation): DiscoveryVsIncumbentComparison {
  const { commitmentDigest, sealedAt } = commitment;
  const { receipt, evaluatedAt } = evaluation;
  const base = { commitmentDigest, sealedAt, evaluatedAt };
  const fail = (reason: Rejection) => ({ ...base, verified: false as const, reason });
  if (!receipt) return fail("RECEIPT_MISMATCH");
  for (const k of ["tenantId", "principalId", "mandateId"] as const)
    if (commitment[k] !== evaluation[k] || receipt[k] !== evaluation[k]) return fail("SCOPE_MISMATCH");
  try {
    const reconstructed = createSealedIncumbentCommitment(commitment);
    if (reconstructed.commitmentDigest !== commitmentDigest) return fail("DIGEST_MISMATCH");
    if (receipt.commitmentDigest !== commitmentDigest) return fail("RECEIPT_MISMATCH");
    const recorded = instant(receipt.recordedAt);
    if (instant(sealedAt) > recorded || recorded >= instant(evaluatedAt)) return fail("NOT_PRECOMMITTED");
    const incumbent = reconstructed.incumbentDecision, discovered = normalize(evaluation.discoveredDecision);
    const incumbentNet = incumbent.net, discoveredNet = evaluation.discoveredDecision.net;
    const oldIds = new Set(incumbent.selectedIds), newIds = new Set(discovered.selectedIds);
    return { ...base, verified: true, reason: null, incumbentNet, discoveredNet,
      netUplift: discoveredNet - incumbentNet, beatsIncumbent: discoveredNet > incumbentNet,
      newlyDiscoveredIds: discovered.selectedIds.filter(id => !oldIds.has(id)),
      droppedIncumbentIds: incumbent.selectedIds.filter(id => !newIds.has(id)) };
  } catch {
    return fail("INVALID_INPUT");
  }
}
