import { sha256 } from "../../planning/src/canonical";
import type { MandateRevision, Organization, StrategyProposal } from "../../shared-types/src/mission-ports";
import { decimal, fixed } from "./mandate-intake";
import { latestOpportunityStart, rankedInvestigations } from "./mission-allocation";
import { challengeStrategies } from "./mandate-strategy";

type Group = Organization["groups"][number];
type Limits = {
  maxSteps: number; stepCount: number; maxParallelNodes: number;
  maxNodeAttempts: number; nodeAttemptCount: number;
  maxEstimatedCostMicros: number; reservedEstimatedCostMicros: number;
};
const source = (p: StrategyProposal) => p.source.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
const reference = (p: StrategyProposal) => sha256(p.key).slice(7);

// A shared observation or joint prerequisite is one failure domain. Take
// transitive closure before applying the staffing limit. Never split a chain
// just to fill a free slot. These are economic references, not worker grants.
function components(items: StrategyProposal[]) {
  const seen = new Set<StrategyProposal>();
  const parts: StrategyProposal[][] = [];
  for (const seed of items) {
    if (seen.has(seed)) continue;
    const part = [seed];
    seen.add(seed);
    for (const current of part) {
      for (const other of items) {
        if (seen.has(other)) continue;
        if (source(current) === source(other) || current.requiredRefs?.includes(reference(other)) ||
            other.requiredRefs?.includes(reference(current))) {
          seen.add(other);
          part.push(other);
        }
      }
    }
    parts.push(part);
  }
  return parts;
}

export function organizeInvestigations(r: MandateRevision, loop: Limits, slots: number, now: Date): Organization | undefined {
  if (!r.readId || !r.evidenceDigest || !r.selected.length) return;
  const items = rankedInvestigations(r.proposals, r.selected, now);
  if (items.length !== r.selected.length) return;
  const parts = components(items);
  const remaining = loop.maxSteps - loop.stepCount;
  const allowance = loop.maxEstimatedCostMicros - loop.reservedEstimatedCostMicros;
  const width = Math.max(1, Math.min(slots, loop.maxParallelNodes, loop.maxNodeAttempts - loop.nodeAttemptCount,
    remaining - 1, allowance >= remaining ? parts.length : 1));
  // When there is no contested alternative or time-sensitive option a
  // second assignment buys no extra observation. Compute the margins once.
  const contested = items.some(p => p.expiresAt || p.allocation?.alternative.some(i => !r.selected.includes(r.proposals[i]!.key)));
  const split = width > 1 && contested;
  const buckets = Array.from({ length: split ? width : parts.length }, (): StrategyProposal[] => []);
  for (const part of parts) {
    const lightest = buckets.reduce((a,b) => a.length <= b.length ? a : b);
    lightest.push(...part);
  }
  const reason = split ? "Test independent exposures against the displaced alternatives before the earliest start window closes."
    : parts.length === 1 ? "The selected work shares one evidence chain. Use one read and keep the dependencies together."
    : !contested ? "One read covers the independent estimates. No competing substitute or earlier expiry needs a separate check."
    : "Combine the checks within the available staffing and remaining attempt budget.";
  return { readId: r.readId, generation: r.generation, ownerId: r.ownerId, evidenceDigest: r.evidenceDigest,
    mode: split ? "parallel" : "pooled", reason, groups: buckets.map(items => ({
      keys: items.map(p => p.key), status: "pending",
      latestStartAt: new Date(Math.min(...items.map(p => latestOpportunityStart(p, r.mandate)!))).toISOString(),
      fallback: "Hold the affected estimate and compare the remaining funded alternatives without relying on its source.",
    })) };
}

// Thresholds round up: obtaining one basis point less must fail the test.
// The switching point also prices the best feasible replacement. It can
// be much more demanding than merely covering this quote's own costs.
function finding(p: StrategyProposal) {
  const gross = p.estimate ? fixed(p.estimate.contribution) : null;
  const cost = p.estimate ? fixed(p.estimate.incrementalCost) : null;
  const threshold = (needed: bigint) => gross !== null && gross > 0n && needed <= gross
    ? Number((10000n * (needed < 0n ? 0n : needed) + gross - 1n) / gross) : null;
  return {
    key: p.key, downside: cost === null || decimal(-cost).length > 48 ? null : decimal(-cost),
    breakEvenBps: cost === null ? null : threshold(cost),
    switchBps: gross === null || !p.allocation ? null : threshold(gross - fixed(p.allocation.foregoneNet)),
    nextEvidence: p.activity === "pricing" ? "Match invoice prices, concessions and returns to the control cohort."
      : p.activity === "procurement" ? "Match paid invoices and quantities to delivered units, switching costs and rebates."
      : p.activity === "capacity" ? "Check occupied slots, displaced orders and costs against independent delivery records."
      : p.activity === "acquisitions" ? "Check integration costs, transferred liabilities and ownership rights against the standalone case."
      : "Verify the contribution and incremental costs against an independent matched control.",
  };
}

/** Withdraw the group's evidence, including any competing estimate from
 * the same source. This is a counterfactual. Never book it or retry an effect. */
export function examineGroup(r: MandateRevision, group: Group, now: Date) {
  const items = group.keys.map(key => {
    const p = r.proposals.find(p => p.key === key);
    if (!p || p.objections.length || !r.selected.includes(key)) throw new Error("Unbound portfolio estimate");
    return p;
  });
  const withdrawn = new Set(items.map(source));
  const surviving = r.proposals.filter(p => !p.objections.length && !withdrawn.has(source(p)));
  const alt = challengeStrategies(r.mandate, surviving, r.measures.gap, r.unknowns, r.policy, now);
  const substitute = alt.selected.map(key => r.proposals.findIndex(p => p.key === key));
  const total = (keys: string[]) => r.proposals.reduce((v,p) => v + (keys.includes(p.key) ? fixed(p.projectedNet!) : 0n), 0n);
  const substituteNet = total(alt.selected);
  const exposedNet = decimal(total(r.selected) - substituteNet);
  return { findings: items.map(finding), substitute, substituteNet: decimal(substituteNet),
    ...(exposedNet.length <= 48 && { exposedNet }) };
}

export function pendingGroups(r: MandateRevision) {
  const o = r.organization;
  return r.next.kind === "learn" && o?.mode === "parallel"
    ? o.groups.flatMap((g, i) => g.status === "pending" ? [i] : []) : [];
}

export function reviewAssertion(evidence: string, index: number) {
  return { review: "portfolio_sensitivity", evidence, index };
}

function optionNotice(p: StrategyProposal, end: number) {
  // One additional lead interval (at most a day) for a fresh observation.
  return end - Math.min(86_400_000, Math.max(2000, p.leadTimeMs ?? 60_000));
}

export function noticeDue(r: MandateRevision, now: Date) {
  if (!r.readId || r.next.kind !== "review" || !r.next.dueAt || Date.parse(r.next.dueAt) > +now) return false;
  return r.proposals.some(p => {
    if ((!p.expiresAt && !p.leadTimeMs) || !r.selected.includes(p.key)) return false;
    const end = latestOpportunityStart(p, r.mandate);
    if (end === null || end <= +now) return false;
    const notice = optionNotice(p, end);
    return notice > Date.parse(r.observedAt) && notice <= +now;
  });
}

export function reviewWindow(r: MandateRevision, now: Date) {
  // Re-price even an unselected substitute on expiry. Give the owner a
  // single earlier warning when there is still time to preserve the option.
  let first = Infinity;
  for (const p of r.proposals) {
    if (!p.expiresAt && !p.leadTimeMs) continue;
    const end = latestOpportunityStart(p, r.mandate);
    if (end === null || end <= +now) continue;
    const notice = optionNotice(p, end);
    first = Math.min(first, r.selected.includes(p.key) && notice > +now ? notice : end);
  }
  return first;
}

export function expiredDuringAttempt(r: MandateRevision, now: Date) {
  return r.proposals.some(p => {
    const end = latestOpportunityStart(p, r.mandate);
    return end !== null && end > Date.parse(r.observedAt) && end <= +now;
  });
}

// Only an opaque receipt leaves the authority-checked mandate. A worker
// cannot turn arbitrary model output into a margin or a verified result.
export function sensitivityReceipt(r: MandateRevision, index: number, checked?: ReturnType<typeof examineGroup>) {
  const group = r.organization?.groups[index];
  if (!group || !pendingGroups(r).includes(index)) return;
  return sha256({ index, readId: r.readId, generation: r.generation, evidence: r.evidenceDigest,
    result: checked ?? examineGroup(r, group, new Date(r.observedAt)) });
}
