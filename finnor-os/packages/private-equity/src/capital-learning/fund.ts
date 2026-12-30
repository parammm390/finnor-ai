import type { AllocationCheck, CanonicalAllocationProblem } from "@finnor/shared-types";
import { prepareCanonicalAllocationSubsetEvaluator, verifyCanonicalAllocation } from "../../../epistemic-runtime/src/allocation-checker";
import { allocationDecimal as decimal, allocationDerivedQuantity as quantity } from "../../../epistemic-runtime/src/allocation-contracts";
import { ExperimentRational } from "../../../epistemic-runtime/src/experiment-numerics";
import { readAllocationEpisodeCut } from "../allocation-experience";
import { PeDomainError, type PeMutationContext } from "../types";

const stressLevels = [0, 500, 1000, 2000] as const;
const financial = new Set(["CASH", "BORROWING_HEADROOM", "COMMITTED_CAPITAL", "COUNTERPARTY_EXPOSURE"]);
const compare = (a: string, b: string) => quantity(a).compare(quantity(b));
const minus = (a: string, b: string) => decimal(quantity(a).sub(quantity(b)));
const demand = (value: boolean) => {
  if (!value) throw new PeDomainError("IC_HISTORY_HASH_MISMATCH", "Portfolio replay failed its original-space check.");
};
const expired = () => { throw new PeDomainError("IC_LIMIT", "The portfolio cannot be fully checked within the review budget."); };

// Find the first limit hit as all positive financial maxima (after reserves)
// and covenant maxima contract together. Keep each unit separate. Taking a
// minimum over ratios is valid across currencies, summing balances is not.
function bottleneck(p: CanonicalAllocationProblem, check: AllocationCheck) {
  const units = new Map<string,string>();
  for (const resource of p.resources) {
    if (financial.has(resource.resourceClass)) units.set("resource:"+resource.resourceId,resource.unit);
    for (const c of resource.covenants) units.set("covenant:"+c.id,c.unit);
  }
  let binding: (AllocationCheck["witnesses"][number] & { unit: string }) | null = null;
  let fraction: ExperimentRational | null = null;
  for (const w of check.witnesses) {
    const unit = units.get(w.constraintId);
    if (!unit) continue;
    const maximum = quantity(w.maximum);
    if (maximum.n <= 0n) continue; // Never relax an existing zero or negative limit.
    const ratio = quantity(w.margin).div(maximum);
    if (fraction && fraction.compare(ratio) <= 0) continue;
    fraction = ratio;
    binding = { ...w, unit };
  }
  return { binding, fraction };
}

export function stressFund(p: CanonicalAllocationProblem, original: string[], deadline = Date.now()+1500) {
  const ids = p.policies.map(policy => policy.ref.id).sort();
  const subsets = 2 ** ids.length;
  const size = subsets * p.jointModel.scenarios.length * (p.mandate.horizon.periods+1)
    * (ids.length + p.resources.reduce((sum,r) => sum+1+r.covenants.length,0));
  if (ids.length > 8 || size > 60_000 || Date.now() >= deadline)
    return { state: "LIMIT" as const, policies: ids.length, executionAuthorityGranted: false as const };
  const evaluator = prepareCanonicalAllocationSubsetEvaluator(p);
  const choices = Array.from({ length: subsets }, (_, mask) => {
    if (Date.now() >= deadline) expired();
    const selected = ids.filter((_,index) => Boolean(mask & (1 << index)));
    const check = evaluator.inspect(selected);
    const { binding, fraction } = bottleneck(p,check);
    return { selected, objective: check.objective, binding, fraction,
      reasons: check.reasons.slice(0,6), omittedReasons: Math.max(0,check.reasons.length-6) };
  });
  const eligible = choices.filter(c => c.objective !== null).sort((a,b) =>
    compare(b.objective!,a.objective!) || a.selected.length-b.selected.length);
  const prior = choices.find(c => JSON.stringify(c.selected) === JSON.stringify([...original].sort()));
  demand(!!prior && prior.objective !== null);
  const zero = choices[0]!;
  const summarize = (choice?: typeof zero) => {
    if (!choice) return null;
    const { fraction, ...details } = choice;
    return { ...details, maximumUniformCut: fraction ? fraction.exact("fraction").display : null };
  };
  const reported = new Map<string, AllocationCheck["scenarioValues"]>();
  const stress = stressLevels.map(bps => {
    const reduction = new ExperimentRational(BigInt(bps),10_000n);
    const passes = (c: typeof zero) => c.objective !== null && (!c.fraction || c.fraction.compare(reduction) >= 0);
    const best = eligible.find(passes);
    if (best && !reported.has(JSON.stringify(best.selected))) {
      // Re-read the full choice through the single-candidate verifier before
      // reporting it. Never turn an unfinished enumeration into a ranking.
      if (Date.now() >= deadline) expired();
      const checked = verifyCanonicalAllocation(p,best.selected);
      demand(checked.feasible && checked.objective === best.objective);
      reported.set(JSON.stringify(best.selected),checked.scenarioValues);
    }
    return { bps, originalSurvives: passes(prior!), noNewPolicySurvives: passes(zero),
      feasible: eligible.filter(passes).length, best: summarize(best),
      costOfResilience: best ? minus(eligible[0]!.objective!,best.objective!) : null,
      scenarios: best ? reported.get(JSON.stringify(best.selected)) : null };
  });
  if (Date.now() >= deadline) expired();
  return { state: "CHECKED" as const, checked: choices.length, unit: p.mandate.utility.unit,
    horizon: p.mandate.horizon, original: summarize(prior), noNewPolicy: summarize(zero),
    hasStressableLimits: !!prior?.binding, stress,
    alternatives: ids.map(id => {
      const required = eligible.find(c => c.selected.includes(id));
      const excluded = eligible.find(c => !c.selected.includes(id));
      const policy = p.policies.find(t => t.ref.id === id)!;
      const first = policy.nodes.find(n => n.id === policy.rootNodeId)!;
      const action = policy.problem.actions.find(a => a.id === first.actionId)!;
      return { id, action: action.id, kind: action.kind, earliest: action.earliestPeriod, latest: action.lastPeriod,
        alone: summarize(choices.find(c => c.selected.length === 1 && c.selected[0] === id)),
        bestIncluding: summarize(required), bestExcluding: summarize(excluded),
        inclusionCost: required ? minus(eligible[0]!.objective!,required.objective!) : null,
        exclusionCost: excluded ? minus(eligible[0]!.objective!,excluded.objective!) : null };
    }),
    resources: p.resources.map(r => ({ id: r.resourceId, class: r.resourceClass, unit: r.unit,
      safetyMargin: r.safetyMargin, existingUse: r.existingUse, availability: r.availability,
      covenants: r.covenants.map(c => c.id) })),
    commitments: p.outstanding.map(o => ({ reservation:o.reservationRef.id, status:o.status, use:o.envelopes })),
    minimumUtility: p.mandate.risk.minimumUtility, constraints: p.jointModel.choiceConstraints,
    assumptions: p.jointModel.assumptions, executionAuthorityGranted: false as const };
}

export async function readFund(ctx: PeMutationContext) {
  if (ctx.auth.role !== "owner") throw new PeDomainError("IC_CASE_NOT_FOUND","Portfolio unavailable");
  const deadline = Date.now()+15_000;
  const cut = await readAllocationEpisodeCut(ctx, { knowledgeCut: new Date().toISOString() }, deadline);
  const until = Math.min(deadline, Date.now()+1800);
  const models = cut.acceptedAllocations.map(({ problem, certificate, knowledgeAt }) => {
    const result = stressFund(problem, certificate.check.selectedPolicyIds, until);
    if (result.state === "CHECKED") demand(result.original?.objective === certificate.check.objective);
    return { episode: problem.episodeId, certificate: certificate.ref.id, mandate: problem.mandate.ref.id,
      knowledgeAt, validUntil: certificate.validUntil, result };
  });
  const response = { cut: cut.knowledgeCut, digest: cut.cutDigest, episodes: cut.episodes.length,
    records: cut.records.map(({kind,knowledgeAt,episodeId,ref}) => ({kind,knowledgeAt,episodeId,ref:ref.id})),
    models, authority: "FRESH_CLEAR_RESERVATION_AND_EFFECT_APPROVAL_REQUIRED", economicCredit: null };
  if (Date.now() >= deadline || Buffer.byteLength(JSON.stringify(response)) > 1_048_576) expired();
  return response;
}
