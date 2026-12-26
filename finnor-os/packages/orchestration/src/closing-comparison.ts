import { ClosingEvidenceSchema, type ClosingEvidence } from "@finnor/shared-types/src/closing-evidence";
import { closingReview } from "@finnor/shared-types/src/closing-review";
import type { LoadedEmployeeConversationThread } from "@finnor/db";
import type { ClosingReadinessResult, OperationalQueryResult } from "@finnor/shared-types/src/operational-queries";

type Item = { key: string; description: string; fields: unknown[] };
function deadline(at: string | null | undefined, asOf: string) {
  if (!at) return "unset";
  return at + (Date.parse(at) < Date.parse(asOf) ? " (past due)" : "");
}

function checks(r: ClosingEvidence): Item[] {
  const item = (key: string, description: string, ...fields: unknown[]) => ({ key, description, fields });
  const critical = new Map(r.criticalDependencies!.map(d => [d.dependencyId, d]));
  return [
    ...r.failedConditions.map(c => item("condition/" + c.id, "Failed · " + c.condition, c.state, c.reason)),
    ...r.invalidWaivers!.map(c => item("condition/" + c.id, "Invalid waiver · " + c.condition)),
    ...r.blockingConditions.map(c => item("condition/" + c.id, c.state.replaceAll("_", " ") + " · " + c.condition, c.reason)),
    ...r.unverifiedClosingItems.map(c => item("item/" + c.id, c.state.replaceAll("_", " ") + " · " + c.item)),
    // The eligibility engine and critical path have different membership.
    // Keep both, including prerequisites that do not currently prevent close.
    ...r.blockingDependencies!.map(d => item("blocking/" + d.dependencyId,
      "Blocker · " + (critical.get(d.dependencyId)?.blockedLabel || d.blocked.entityType.replaceAll("_", " ")), d.blocker, d.blocked)),
    ...r.criticalDependencies!.map(d => item("dependency/" + d.dependencyId,
      (d.resolved ? "Resolved" : "Dependency") + " · " +
      (d.blockerLabel || d.blocker.entityType.replaceAll("_", " ")) + " → " +
      (d.blockedLabel || d.blocked.entityType.replaceAll("_", " ")), d.blocker, d.blocked, d.blockerDueAt ?? null, d.blockedDueAt ?? null)),
    ...r.relevantDealRisks.map(c => item("risk/" + c.id, c.severity + " risk · " + c.statement, c.response, [...c.findingRefs].sort())),
    ...r.relevantFindings.map(c => item("finding/" + c.id, "Finding · " + c.statement)),
  ];
}
const excerpt = (s: string) => s.length > 148 ? s.slice(0, 147).trimEnd() + "…" : s;
const sorted = (rows: unknown[]) => JSON.stringify(rows.map(row => JSON.stringify(row)).sort());
const decisionEvidence = (r: ClosingEvidence) => sorted((r.decisionReadiness ?? []).map(d =>
  [d.decisionId, d.ready, [...d.unresolvedPropositionIds].sort()]));

/** The two receipts must have passed the same tenant, employee, instruction,
 * work and current-authorization checks within the same repeatable read. */
export function compareClosingChecks(before: ClosingEvidence, after: ClosingEvidence, sourceChanges: string[] = []) {
  if (before.dealId !== after.dealId || before.execution.id === after.execution.id ||
      Date.parse(before.asOf) >= Date.parse(after.asOf)) return null;
  const prev = closingReview(before), next = closingReview(after);
  if (prev.limited || next.limited) return "A closing review is incomplete. I can’t reliably compare the two checks.";
  const oldRows = checks(before), newRows = checks(after);
  const old = new Map(oldRows.map(item => [item.key, item]));
  const now = new Map(newRows.map(item => [item.key, item]));
  if (old.size !== oldRows.length || now.size !== newRows.length)
    return "Duplicate records prevent a reliable comparison. Review the source records.";
  const changes: string[] = [];
  if (prev.verdict !== next.verdict) changes.push(prev.verdict + " → " + next.verdict);
  if (before.verifiedClosing.status !== after.verifiedClosing.status)
    changes.push("Independent check · " + before.verifiedClosing.status + " → " + after.verifiedClosing.status);
  const recordedClosed = [before, after].some(r => r.verifiedClosing.status === "CLOSED");
  const target = (r: ClosingEvidence) => recordedClosed
    ? r.targetClosingAt || "unset" : deadline(r.targetClosingAt, r.asOf);
  if (target(before) !== target(after)) changes.push("Target close · " + target(before) + " → " + target(after));
  if (before.eligible !== after.eligible)
    changes.push("Recorded eligibility · " + (after.eligible ? "no → yes" : "yes → no"));
  if (decisionEvidence(before) !== decisionEvidence(after))
    changes.push("Closing decision evidence changed. Recheck the outstanding questions before relying on eligibility.");
  changes.push(...sourceChanges);
  const priorDependencies = new Map(before.criticalDependencies!.map(d => [d.dependencyId, d]));
  const reportedDeadlines = new Set<string>();
  for (const d of after.criticalDependencies!) {
    const previous = priorDependencies.get(d.dependencyId);
    if (!previous || previous.resolved || d.resolved) continue;
    for (const side of ["blocker", "blocked"] as const) {
      const from = deadline(previous[`${side}DueAt`], before.asOf);
      const to = deadline(d[`${side}DueAt`], after.asOf);
      if (from !== to) {
        reportedDeadlines.add("dependency/" + d.dependencyId);
        changes.push("Due · " + excerpt(d[`${side}Label`] || d[side].entityType.replaceAll("_", " ")) +
          " · " + from + " → " + to);
      }
    }
  }
  if (sorted(before.integrityErrors!) !== sorted(after.integrityErrors!)) changes.push("Record errors changed. Review the current checks.");
  for (const [key, current] of now) {
    const earlier = old.get(key);
    if (!earlier) changes.push("New in this review · " + excerpt(current.description));
    else if (current.description !== earlier.description)
      changes.push(excerpt(earlier.description) + " → " + excerpt(current.description));
    else if (!reportedDeadlines.has(key) && JSON.stringify(current.fields) !== JSON.stringify(earlier.fields))
      changes.push("Supporting details changed · " + excerpt(current.description));
  }
  for (const [key, earlier] of old) if (!now.has(key)) changes.push("No longer listed · " + excerpt(earlier.description));
  if (sorted(before.epistemicWarnings) !== sorted(after.epistemicWarnings))
    changes.push("Evidence warnings changed · " + before.epistemicWarnings.length + " before, " + after.epistemicWarnings.length + " now.");
  const lines = ["Compared with the check at " + before.asOf];
  if (!changes.length) lines.push("No differences found in the displayed closing checks, dependencies, risks, findings or target date.");
  else {
    lines.push(...changes.slice(0, 5).map(change => "• " + change));
    if (changes.length > 5) lines.push((changes.length - 5) + " additional changes. Review both saved checks.");
    if (oldRows.some(row => !now.has(row.key))) lines.push("A missing entry alone does not prove resolution.");
  }
  return lines.join("\n");
}

// Compare private references only on the authorized server-side results.
// Neither the source IDs nor the specification digest belong in the thread.
function sourceChanges(before: ClosingReadinessResult, after: ClosingReadinessResult) {
  const changes: string[] = [];
  if (before.verifiedClosing.specDigest !== after.verifiedClosing.specDigest)
    changes.push("Independent closing requirements changed. Review the current requirements before relying on this check.");
  for (const kind of ["relevantFindings", "relevantDealRisks"] as const) {
    const prior = new Map(before[kind].map(row => [row.id, row.evidenceRefs] as const));
    for (const row of after[kind]) {
      if (!prior.has(row.id)) continue;
      const refs = prior.get(row.id);
      if (!Array.isArray(refs) || !Array.isArray(row.evidenceRefs)) {
        changes.push("Source history is incomplete. Verify the underlying evidence.");
        break;
      }
      if (sorted(refs) !== sorted(row.evidenceRefs))
        changes.push("Sources changed · " + excerpt(String(row.statement)));
    }
  }
  return changes;
}

export function previousClosingComparison(
  loaded: LoadedEmployeeConversationThread,
  permitted: ReadonlyMap<string, OperationalQueryResult>,
  current: ClosingEvidence,
) {
  const last = loaded.messages.at(-1);
  if (!last || last.threadId !== loaded.thread.id || last.role !== "assistant" ||
      permitted.get(current.execution.workInputId)?.execution?.id !== current.execution.id ||
      current.execution.workId !== loaded.thread.activeWorkId ||
      last.workId !== current.execution.workId || last.workInputId !== current.execution.workInputId ||
      !last.outcomeRefs.some(ref => ref.kind === "work_query" && ref.intent === current.intent && ref.asOf === current.asOf)) return null;
  // Do not cross a withheld, different or unverified answer to find a match.
  const earlier = loaded.messages.slice(0, -1).reverse().find(m => m.role === "assistant");
  if (!earlier?.workInputId || earlier.threadId !== loaded.thread.id || earlier.sequence >= last.sequence) return null;
  const before = permitted.get(earlier.workInputId);
  const after = permitted.get(current.execution.workInputId);
  if (before?.intent !== "closing_readiness" || after?.intent !== "closing_readiness" ||
      before.status !== "ok" || after.status !== "ok" || after.dealId !== current.dealId ||
      after.asOf !== current.asOf || after.execution?.workId !== current.execution.workId) return null;
  const previous = ClosingEvidenceSchema.safeParse(before);
  if (!previous.success || earlier.workId !== previous.data.execution.workId ||
      earlier.workInputId !== previous.data.execution.workInputId ||
      !earlier.outcomeRefs.some(ref => ref.kind === "work_query" && ref.intent === current.intent && ref.asOf === previous.data.asOf)) return null;
  return compareClosingChecks(previous.data, current, sourceChanges(before, after));
}
