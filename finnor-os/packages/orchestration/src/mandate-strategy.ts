import { creditProposal } from "./strategy-credit";
import { repairProposal } from "./venture-repair";
import type { PeWorldStateResult } from "../../shared-types/src/operational-queries";
import type { AcceptedMandate, MissionRecords } from "../../shared-types/src/mandate-v1";
import { activityFor, restriction } from "./mission-policy";
import type { MissionPolicyState, ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import { allocateInvestigations, latestOpportunityStart, opportunityTerms, projectedNet, rankedInvestigations } from "./mission-allocation";
import { decimal, fixed, proofDuties } from "./mandate-intake";
import type { EvidenceCut } from "../../shared-types/src/mission-evidence";
import { serviceObjection } from "./mandate-research";
import { passThreshold, productionProposal } from "./strategy-production";
import type { Operations } from "./strategy-operations";
import { sha256 } from "../../planning/src/canonical";
import { Investigation, type EvidenceDuty, type MandateRevision } from "../../shared-types/src/mission-ports";

function topicActivity(topic: string | undefined) {
  switch (topic) {
    case "price": return "pricing" as const;
    case "cost": return "procurement" as const;
    case "capacity":
    case "product": return "capacity" as const;
    default: return "other" as const;
  }
}

/** Hypotheses are unpriced until a scoped owner record supplies the
 * population, exposure and costs. A proposal never creates an action. */
export function proposeStrategies(records: MissionRecords | null, priorRead: string | null, research: ResearchSignal[] = [],
  operating?: { data: Operations; mandate: AcceptedMandate; now: number }): StrategyProposal[] {
  const plan = operating && productionProposal(operating.data, operating.mandate, operating.now, availableHeadroom(operating.mandate));
  const source = priorRead ? "work_query_execution:" + priorRead : "mandate";
  const experiments = [
    ["renewal", "Offer a shorter renewal with a service floor", "Compare contribution net of concessions and service costs against matched renewal accounts."],
    ["capacity", "Sell cancellable capacity reservations", "Quote unused slots only. Compare utilization, performance obligations and displacement against the incumbent."],
    ["cost", "Exchange demand certainty for a lower unit price", "Reprice the same eligible volume with a capped commitment. Stress cancellation and working capital."],
    ["price", "Replace blanket discounts with earned rebates", "Rebuild the invoice waterfall and test realized margin after returns against a holdout."],
  ];
  const recalled = experiments.flatMap(([topic, lever, experiment]) => {
    const hit = research.find(r => r.topics.includes(topic!));
    return hit ? [{ key: "research/" + topic, activity: topicActivity(topic), lever: lever!, experiment: experiment!, source: "evidence_source_version:" + hit.versionId,
      exposure: "unverified", projectedNet: null, cashRequired: null, objections: [] }] : [];
  });
  const hypotheses = [
    ["price", "Recover unbilled contract entitlements", "Match delivered units to invoices and terms. Test churn and refunds against a holdout."],
    ["cost", "Pool eligible supplier volume", "Reprice the same delivered basket after rebates, switching costs and payment deadlines."],
    ["product", "Offer unused capacity as a prepaid service", "Test willingness to pay on unused capacity. Exclude deposits until performance and deduct displacement."],
  ].map(([key, lever, experiment]) => ({ key: "hypothesis/" + key, activity: topicActivity(key), lever: lever!, experiment: experiment!, source,
    exposure: "unverified", projectedNet: null, cashRequired: null, objections: [] }));
  return [...(records?.opportunities ?? []).map(item => ({
    ...opportunityTerms(item),
    activity: activityFor(item.lever, item.activity), key: "record/" + item.key, lever: item.lever, exposure: item.exposure, source: item.evidence,
    experiment: "Reconcile the eligible cohort, displacement, dated cash outflows and all incremental costs against the control.",
    estimate: { contribution: item.contribution, incrementalCost: item.cost },
    projectedNet: projectedNet(item.contribution, item.cost), cashRequired: item.cashRequired, objections: [],
  })), ...research.flatMap(r => r.repair ? [repairProposal(r, r.repair)] : []), ...research.flatMap(s => s.volume ? [creditProposal(s.volume)] : []), ...recalled, ...hypotheses, ...(plan ? [plan] : [])];
}

/** How much of the quoted price improvement must survive concessions,
 * churn and returns just to cover all stated incremental costs? Round up
 * to the first whole basis point which covers the cost. No attribution. */
export function investigatePricing(proposal: StrategyProposal, result: Pick<PeWorldStateResult,
  "portfolioHoldings" | "metricObservations" | "temporalCompleteness">) {
  if (proposal.activity !== "pricing" || !proposal.estimate || proposal.objections.length) return;
  const gross = fixed(proposal.estimate.contribution), cost = fixed(proposal.estimate.incrementalCost);
  if (gross <= cost || cost < 0n) return;
  const holdings = result.portfolioHoldings.length, observations = result.metricObservations.length;
  return { source: proposal.source, breakEvenRealizationBps: Number((cost * 10000n + gross - 1n) / gross),
    downsideIfNoUplift: decimal(-cost), holdings, observations,
    nextEvidence: holdings && observations && result.temporalCompleteness.status === "complete"
      ? "Match invoice lines to contract prices and compare realized contribution, concessions and churn with a holdout."
      : "Obtain the covered holdings and pre-change invoice population before testing price realization." };
}

// Counts refer only to the authorized query snapshot. They never establish
// a complete population or the existence of an eligible opportunity.
export function proposeFromRead(result: Pick<PeWorldStateResult, "portfolioHoldings" | "debtFacilities" |
  "metricObservations" | "temporalCompleteness">, executionId: string): StrategyProposal {
  const holdings = result.portfolioHoldings.length, debt = result.debtFacilities.length;
  const observations = result.metricObservations.length;
  const matched = holdings > 1 && observations > 0 && result.temporalCompleteness.status === "complete";
  const experiment = matched
    ? "Compare joint sourcing against independent orders in matched holdings. Check supplier concentration and displaced rebates."
    : debt > 0
      ? "Compare service costs under alternative payment terms. Reconcile maturities before testing. Exclude all proceeds of debt."
      : "Reconcile the ownership register to company ledgers and obtain pre-change observations before matching a control.";
  return { key: "read/" + (matched ? "pool" : debt ? "terms" : "population"),
    lever: matched ? "Test a purchasing pool with a holdout" : debt ? "Test payment terms against maturity dates" : "Establish a control population",
    experiment: `The read returned ${holdings} holdings, ${debt} debt facilities and ${observations} metric observations. ` + experiment,
    source: "work_query_execution:" + executionId, exposure: "unverified", projectedNet: null, cashRequired: null, objections: [] };
}

export function availableHeadroom(m: AcceptedMandate) {
  const b = m.basis;
  return b?.availableCash && b.liquidityFloor && b.commitments && b.fundingCap && b.approvalLimit
    ? [fixed(b.availableCash) - fixed(b.liquidityFloor) - b.commitments.reduce((n, v) => n + fixed(v.amount), 0n),
      fixed(b.fundingCap), fixed(b.approvalLimit)].reduce((a, v) => v < a ? v : a) : null;
}

const unpriced = "No costed eligible cohort";
const proofOnly = (x: string) => [...Object.values(proofDuties), "independent finance assessment",
  "prospective field ledger registration", "registered reporting entity and eligible population"].includes(x);

/** Exact bounded subset search. Conservatively hold back every dated obligation
 * before using any cash. No netting against possible future receipts. */
export function challengeStrategies(m: AcceptedMandate, proposals: StrategyProposal[], gap: string | null, unknowns: string[], policy?: MissionPolicyState, now = new Date(), cut?: EvidenceCut) {
  const headroom = availableHeadroom(m);
  const b = m.basis;
  const checked = proposals.map(p => {
    const objections: string[] = [];
    const service = serviceObjection(p, cut);
    if (service) objections.push(service);
    if (p.projectedNet === null && (!p.meter || p.meter.result)) objections.push(p.estimate ? "Net estimate exceeds the supported amount range" : unpriced);
    // A cost-only input can be justified only inside a profitable joint bundle.
    if (p.production?.contradictedBy) objections.push("Observed free units fall below the required balance");
    if (p.production && !p.production.complete) objections.push("Search budget reached. No economic limit established");
    if (headroom === null || !p.cashRequired) objections.push("Liquidity or funding proof missing");
    else if (fixed(p.cashRequired) > headroom) objections.push("Dated liquidity or funding limit");
    const reason = restriction(activityFor(p.lever, p.activity), b?.reservedDecisions, policy);
    if (reason) objections.push(reason);
    if (p.meter && restriction("capacity", b?.reservedDecisions, policy)) objections.push("Restricted capacity");
    if (p.key.startsWith("contrast/") && restriction("other",b?.reservedDecisions,policy))
      objections.push("Restricted operating change");
    if (p.key.startsWith("volume/") && (restriction("pricing",b?.reservedDecisions,policy) ||
        restriction("capacity",b?.reservedDecisions,policy))) objections.push("Restricted sale or capacity");
    if (p.expiresAt && Date.parse(p.expiresAt) <= +now) objections.push("Offer expired");
    if (unknowns.some(x => !proofOnly(x))) objections.push("Incomplete mandate evidence");
    return { ...p, objections };
  });
  // A job policy, metered, production or volume offer can consume the whole operating book.
  const exclusive=(p: StrategyProposal)=>p.production || p.meter || p.key.startsWith("volume/") || p.key.startsWith("contrast/");
  const ordinary = checked.filter(p => !exclusive(p));
  const wholeBook = checked.filter(exclusive);
  for (const p of wholeBook) {
    delete p.allocation;
    const last = latestOpportunityStart(p, m);
    if (last !== null && !(+now < last)) p.objections.push("Insufficient time before expiry");
    if (p.cashRequired !== null && fixed(p.cashRequired) < 0n) p.objections.push("Invalid cash requirement");
    if (p.requiredRefs?.length) p.objections.push("Missing independently funded inputs");
    if (checked.some(q => q !== p && q.key === p.key)) p.objections.push("Ambiguous opportunity");
  }
  let { selected, best, including } = allocateInvestigations(ordinary, headroom, m, now, gap);
  // Allocation uses positions within its input. Work and the principal's
  // alternatives refer to positions in the complete proposal list.
  for (const p of ordinary) if (p.allocation) {
    p.allocation.alternative = p.allocation.alternative.map(i => checked.indexOf(ordinary[i]!));
  }
  const incumbent = { net: decimal(best), selected };
  for (const p of checked) {
    if (!exclusive(p) || p.meter || p.objections.length || !p.projectedNet || fixed(p.projectedNet) <= best) continue;
    best = fixed(p.projectedNet);
    selected = [p.key];
  }
  for (const p of checked) if (p.meter) {
    p.meter = { ...p.meter, incumbent: decimal(best) };
    if (p.meter.result?.status !== "consistent" || p.objections.length || !p.projectedNet || fixed(p.projectedNet) <= best) continue;
    best = fixed(p.projectedNet);
    selected = [p.key];
  }
  // Losing a selected quote can free the entire book for a different use.
  // Include verified exclusive alternatives in both directions. A conditional
  // forecast must never lower the marginal value of the incumbent.
  const priced = wholeBook.filter(p => !p.objections.length && p.projectedNet !== null &&
    (!p.meter || p.meter.result?.status === "consistent") && fixed(p.projectedNet) > 0n);
  const winner = priced.find(p => selected.includes(p.key));
  for (const p of ordinary) if (winner) delete p.allocation;
  for (const p of winner ? [winner] : ordinary.filter(q => selected.includes(q.key))) {
    const last = latestOpportunityStart(p, m);
    let alt = p.allocation?.alternativeNet ?? incumbent.net;
    let positions = p.allocation?.alternative ?? incumbent.selected.map(key => checked.findIndex(q => q.key === key));
    for (const q of priced) if (p !== q && fixed(q.projectedNet!) > fixed(alt)) {
      alt = q.projectedNet!;
      positions = [checked.indexOf(q)];
    }
    p.allocation = { foregoneNet: decimal(best - fixed(alt)), alternativeNet: alt, alternative: positions,
      ...(last !== null && { latestStartAt: new Date(last).toISOString() }) };
  }
  const uncovered = gap === null ? null : decimal(fixed(gap) > best ? fixed(gap) - best : 0n);
  // A change to a single quote shifts every feasible bundle containing it
  // by the same amount. Compare the best such bundle against the entire
  // incumbent, even when a different use would monopolize the book.
  for (const p of ordinary) {
    if (!p.key.startsWith("record/")) continue;
    const marker=" Holding rights, cash, delivery and costs fixed,";
    const base=p.experiment.split(marker)[0]!;
    p.experiment=base;
    const price=including.get(p);
    if (price===undefined || gap===null || fixed(gap)<=best || selected.includes(p.key) || p.objections.length) continue;
    const threshold=decimal(best-price+1n), target=decimal(fixed(gap)-price);
    const test=base+marker+" require "+threshold+" additional net to beat the fallback and "+
      target+" to close the forecast gap. Verify willingness and terms independently.";
    if (test.length<=512) p.experiment=test;
  }
  const constraint = unknowns.find(x => x !== "independent finance assessment") ??
    (uncovered !== "0" ? checked.find(p => p.projectedNet && p.objections.length)?.objections[0] ??
      "Eligible non-overlapping contribution falls short" : "Independent attribution outstanding");
  for (const p of checked) if (p.production) {
    const lead = p.production.missingInput;
    const margin = lead && fixed(lead.beforeRemedy) - best;
    // An unavailable input is a question with a walk-away price. Its value
    // is never added to the selected plan or credited to the remaining gap.
    const missingInput = lead && margin !== undefined && margin > 0n && !p.production.contradictedBy &&
      !restriction("capacity", b?.reservedDecisions, policy)
      ? { ...lead, costToTie: decimal(margin) } : undefined;
    const buyer = p.production.missingBuyer;
    const missingBuyer = buyer && !p.production.contradictedBy && !restriction("capacity", b?.reservedDecisions, policy)
      ? { ...buyer, netToTie: decimal(best - fixed(buyer.beforeSale)) } : undefined;
    const wait = p.production.wait;
    const rival = [incumbent.net, p.production.immediate.net, p.production.otherCheck?.expected ?? "0"]
      .reduce((best,next) => fixed(best) >= fixed(next) ? best : next);
    const draft = p.production.exchange;
    const exchange = draft && !p.objections.length && fixed(draft.diligence?.expectedNet ?? draft.conditionalNet) > best &&
      Date.parse(draft.until) > +now && !restriction("pricing",b?.reservedDecisions,policy) &&
      !restriction("procurement",b?.reservedDecisions,policy) && !restriction("contact",b?.reservedDecisions,policy)
      ? { ...draft, versus: decimal(best) } : undefined;
    p.production = { ...p.production, incumbent, missingInput, missingBuyer, exchange,
      wait: wait && { ...wait, minimumPassBps: passThreshold(wait, rival) } };
  }
  return { proposals: checked, selected, uncovered, bindingConstraint: constraint };
}

/** A proposal may cover the forecast gap while none of its profit has been
 * earned. Only verified credit can retire the need for an investigation. */
export function chooseInvestigation(verifiedGap: string | null, proposals: StrategyProposal[], selected: string[], now = new Date()) {
  if (verifiedGap === "0") return { kind: "review" as const };
  // Fund a discriminating read without treating conditional value as an
  // eligible investment or reducing the forecast gap before the result.
  const question = proposals.find(p => p.meter && !p.meter.result && !p.objections.length &&
    p.expiresAt && Date.parse(p.expiresAt) > +now &&
    p.meter.predictions.some(a => fixed(a.plan.net) > fixed(p.meter!.incumbent ?? "0")));
  const proposal = question ?? rankedInvestigations(proposals, selected, now)[0];
  return { kind: "investigate" as const, proposal };
}

// The same immutable question must survive the proposal, challenge and
// readback revisions. Bind the economic cut rather than the changing cursor.
export function evidenceKey(r: Readonly<MandateRevision>, p: StrategyProposal, base: string) {
  const { key, objections, allocation, ...terms } = p;
  const digest = sha256({ version: 1, base, terms, mandate: r.mandate, owner: r.ownerId,
    policy: r.policy, generation: r.generation, authority: r.authorityRevision, cut: r.evidenceDigest,
    sequence: r.evidenceSequence, origins:r.fieldEvidence?.origins, recheck:r.fieldEvidence?.recheckAt,
    method: r.method?.digest, gap: r.measures.gap,
    fallback: r.proposals.filter(x => r.selected.includes(x.key)).map(x => [x.key,x.projectedNet,x.cashRequired,
      x.expiresAt,x.leadTimeMs,x.resourceRefs,x.requiredRefs]) });
  return base + "/ask-" + digest.slice(7);
}

/** A read duty is independent of investment selection. Only the native
 * controller can check live authority, reserve a query and dispatch it.
 * In particular, the existence of a key cannot confer evidence rights. */
export function chooseEvidenceRequest(r: Readonly<MandateRevision>, now: Date): EvidenceDuty | null {
  const m = r.mandate, cut = r.fieldEvidence, at = +now;
  if (!Number.isFinite(at) || !(at >= Date.parse(r.observedAt)) || !r.evidenceDigest || !cut || cut.limited ||
      !m.root || !m.period || !m.basis || !m.reportingCurrency || m.reportingCurrency !== m.basis.currency ||
      !m.grant.maxQueries || !m.grant.maxEstimatedCostMicros || r.measures.gap === null || fixed(r.measures.gap) <= 0n ||
      !r.method || r.method.comparison || sha256(r.method.content) !== r.method.digest ||
      !["proposed","challenged"].includes(r.event) || restriction("other",m.basis.reservedDecisions,r.policy) ||
      r.unknowns.some(x => !proofOnly(x))) return null;
  const requests = r.proposals.filter(p => p.key.startsWith("contrast/") && p.key.includes("/ask-"));
  const p = requests[0];
  if (!p || requests.length !== 1 || !p.activity || !p.expiresAt || p.projectedNet !== null || p.estimate ||
      p.meter || p.production || p.deliveryTest || r.selected.includes(p.key) || r.decisionRead?.proposalKey === p.key ||
      p.objections.some(reason => reason !== unpriced) ||
      p.key !== evidenceKey(r,p,p.key.slice(0,p.key.lastIndexOf("/ask-")))) return null;
  let committedExpiry: string | undefined;
  if (r.event==="challenged") {
    const committed=[r.next,...r.pending].filter(d=>d.proposalKey===p.key);
    const d=committed[0];
    if (!d || committed.length!==1 || d.kind!=="investigate" || d.reason!==p.experiment ||
        d.ownerId!==r.ownerId || d.activity!==p.activity || sha256(d.root)!==sha256(m.root) ||
        !d.dueAt || !(Date.parse(d.dueAt) <= at) || !d.expiresAt || !(at < Date.parse(d.expiresAt))) return null;
    committedExpiry = d.expiresAt;
  }
  const origin = cut.origins.filter(o => "evidence_source_version:" + o.versionId === p.source);
  const headroom = availableHeadroom(m);
  if (origin.length !== 1 || origin[0]!.derivedFrom.length || headroom === null || p.cashRequired === null ||
      fixed(p.cashRequired) < 0n || fixed(p.cashRequired) > headroom ||
      cut.origins.some(o => Date.parse(o.asOf) > at || Date.parse(o.knownAt) > at)) return null;
  const fallback = r.proposals.filter(q => r.selected.includes(q.key));
  if (fallback.length !== r.selected.length || fallback.some(q => q.objections.length || q.projectedNet === null)) return null;
  const until = Math.min(Date.parse(p.expiresAt),Date.parse(m.period.endAt),Date.parse(m.grant.controllerDeadline),
    ...fallback.map(q => latestOpportunityStart(q,m)!), ...cut.origins.map(o => o.expiresAt ? Date.parse(o.expiresAt) : Infinity),
    ...(m.basis.commitments ?? []).map(c => Date.parse(c.dueAt)),
    cut.recheckAt ? Date.parse(cut.recheckAt) : Infinity);
  // Re-evaluation can never extend, truncate or invent a committed window.
  if (!(at + (p.leadTimeMs ?? 0) < until) ||
      (committedExpiry !== undefined && Date.parse(committedExpiry) !== until)) return null;
  return Investigation.parse({ kind:"investigate", reason:p.experiment, activity:p.activity,
    ownerId:r.ownerId, proposalKey:p.key, root:m.root, dueAt:now.toISOString(), expiresAt:new Date(until).toISOString() });
}
