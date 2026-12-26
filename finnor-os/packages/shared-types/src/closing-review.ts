import type { ClosingEvidence } from "./closing-evidence";
import type { ClosingReadinessResult } from "./operational-queries";

type Read = ClosingEvidence | ClosingReadinessResult;

// This describes the saved check, never a grant to close or an IC decision.
// A singleton read can still have omitted rows in any of its child collections.
export function closingReview(r: Read) {
  const state = r.verifiedClosing?.status;
  const coverage = r.coverage;
  const limited = r.status !== "ok" || r.truncated || r.page?.truncated || r.page?.hasMore ||
    r.count !== 1 || r.page?.returned !== r.count || coverage?.limited !== false ||
    coverage.risks !== r.relevantDealRisks?.length || coverage.findings !== r.relevantFindings?.length ||
    coverage.dependencies !== r.criticalDependencies?.length || coverage.warnings !== r.epistemicWarnings?.length ||
    ![r.failedConditions, r.blockingConditions, r.unverifiedClosingItems, r.invalidWaivers,
      r.integrityErrors, r.blockingDependencies, r.relevantDealRisks, r.relevantFindings,
      r.criticalDependencies, r.epistemicWarnings].every(Array.isArray);
  const blocked = [r.failedConditions, r.blockingConditions, r.unverifiedClosingItems,
    r.invalidWaivers, r.integrityErrors, r.blockingDependencies].some(rows => rows?.length);
  const verification = state === "NOT_REGISTERED" ? "No independent closing specification is registered."
    : !state || state === "UNAVAILABLE" ? "Independent closing verification was unavailable."
    : "Independent closing status · " + state.toLowerCase().replaceAll("_", " ");
  const describe = (verdict: string, next: string, ready = false) => ({ verdict, next, verification, limited, ready });
  if (limited) return describe("Review incomplete", "Check the full record before relying on this snapshot. Some checks may be missing.");
  if (state === "CLOSED" && !blocked)
    return describe("Recorded as closed", "Review the closing certificate and any remaining obligations.");
  if (blocked && (r.eligible || state === "CLOSED"))
    return describe("Conflicting closing records", "Reconcile the outstanding controls with the recorded status before proceeding.");
  if (!r.eligible && blocked)
    return describe("Not ready to close", "Resolve the blocking records, attach evidence and repeat the check.");
  if (!state || state === "UNAVAILABLE" || state === "NOT_REGISTERED")
    return describe("Independent check required", state === "NOT_REGISTERED"
      ? "Ask the deal lead to register the required closing checks."
      : "Obtain the independent closing review before relying on this result.");
  if (!r.eligible || state !== "READY_FOR_PUBLICATION")
    return describe("Not ready to close", "Review the independent closing checks and outstanding approvals with the deal lead.");
  const decisions = r.decisionReadiness?.filter(row => row.decisionType === "deal_close") ?? [];
  const decision = decisions[0];
  if (decisions.length !== 1 || decision?.decisionId !== "pe:decision:deal-close:" + r.dealId)
    return describe("Closing evidence required", "Obtain the closing decision for this deal and repeat the check.");
  if (!decision.ready || decision.unresolvedPropositionIds?.length !== 0 ||
      r.epistemicWarnings.some(warning => warning.predicate === "deal.close_eligible"))
    return describe("Conflicting closing records", "Resolve the evidence gaps in the deal closing decision before relying on eligibility.");
  return describe("Eligible under recorded controls", "Confirm current approvals and instructions with the deal lead before execution.", true);
}

// The severity of a risk alone does not establish that it blocks a required
// condition. Use the direct edge from the canonical eligibility calculation.
export function closingRiskIds(r: Pick<Read, "blockingDependencies">) {
  const ids = new Set<string>();
  for (const edge of r.blockingDependencies ?? []) {
    const from = edge.blocker as { entityType?: string; entityId?: string } | undefined;
    const to = edge.blocked as { entityType?: string } | undefined;
    if (from?.entityType === "pe_deal_risk" && from.entityId &&
        (to?.entityType === "pe_closing_condition" || to?.entityType === "pe_closing_item")) ids.add(from.entityId);
  }
  return ids;
}

export function orderedClosingRisks<T extends { id: string; severity?: unknown }>(rows: readonly T[], blockers: Set<string>) {
  const weight = (r: T) => (blockers.has(r.id) ? 10 : 0)
    + ["low", "medium", "high", "critical"].indexOf(String(r.severity));
  return [...rows].sort((a, b) => weight(b) - weight(a));
}
