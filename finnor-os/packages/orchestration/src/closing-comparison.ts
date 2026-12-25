import { ClosingEvidenceSchema, type ClosingEvidence } from "@finnor/shared-types/src/closing-evidence";
import { closingReview } from "@finnor/shared-types/src/closing-review";
import type { LoadedEmployeeConversationThread } from "@finnor/db";
import type { OperationalQueryResult } from "@finnor/shared-types/src/operational-queries";

type Item = { key: string; description: string; fields: unknown[] };
function checks(r: ClosingEvidence): Item[] {
  const item = (key: string, description: string, ...fields: unknown[]) => ({ key, description, fields });
  return [
    ...r.failedConditions.map(c => item("condition/" + c.id, "Failed · " + c.condition, c.state, c.reason)),
    ...r.invalidWaivers!.map(c => item("condition/" + c.id, "Invalid waiver · " + c.condition)),
    ...r.blockingConditions.map(c => item("condition/" + c.id, c.state.replaceAll("_", " ") + " · " + c.condition, c.reason)),
    ...r.unverifiedClosingItems.map(c => item("item/" + c.id, c.state.replaceAll("_", " ") + " · " + c.item)),
    ...r.blockingDependencies!.map(d => {
      const detail = r.criticalDependencies!.find(c => c.dependencyId === d.dependencyId);
      return item("dependency/" + d.dependencyId, "Blocker · " + (detail?.blockedLabel || d.blocked.entityType.replaceAll("_", " ")),
        d.blocker, d.blocked, detail?.blockerDueAt);
    }),
    ...r.relevantDealRisks.map(c => item("risk/" + c.id, c.severity + " risk · " + c.statement, c.response, [...c.findingRefs].sort())),
    ...r.relevantFindings.map(c => item("finding/" + c.id, "Finding · " + c.statement)),
  ];
}
const excerpt = (s: string) => s.length > 148 ? s.slice(0, 147).trimEnd() + "…" : s;
const sorted = (rows: unknown[]) => JSON.stringify(rows.map(row => JSON.stringify(row)).sort());

/** The two receipts must have passed the same tenant, employee, instruction,
 * work and current-authorization checks within the same repeatable read. */
export function compareClosingChecks(before: ClosingEvidence, after: ClosingEvidence) {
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
  if (before.targetClosingAt !== after.targetClosingAt)
    changes.push("Target close · " + (before.targetClosingAt || "unset") + " → " + (after.targetClosingAt || "unset"));
  if (sorted(before.integrityErrors!) !== sorted(after.integrityErrors!)) changes.push("Record errors changed. Review the current checks.");
  for (const [key, current] of now) {
    const earlier = old.get(key);
    if (!earlier) changes.push("New in this review · " + excerpt(current.description));
    else if (current.description !== earlier.description)
      changes.push(excerpt(earlier.description) + " → " + excerpt(current.description));
    else if (JSON.stringify(current.fields) !== JSON.stringify(earlier.fields))
      changes.push("Supporting details changed · " + excerpt(current.description));
  }
  for (const [key, earlier] of old) if (!now.has(key)) changes.push("No longer listed · " + excerpt(earlier.description));
  if (sorted(before.epistemicWarnings) !== sorted(after.epistemicWarnings))
    changes.push("Evidence warnings changed · " + before.epistemicWarnings.length + " before, " + after.epistemicWarnings.length + " now.");
  const lines = ["Compared with the check at " + before.asOf];
  if (!changes.length) lines.push("No differences found in the displayed closing checks, risks, findings or target date.");
  else {
    lines.push(...changes.slice(0, 5).map(change => "• " + change));
    if (changes.length > 5) lines.push((changes.length - 5) + " additional changes. Review both saved checks.");
    if (oldRows.some(row => !now.has(row.key))) lines.push("A missing entry alone does not prove resolution.");
  }
  return lines.join("\n");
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
  const previous = ClosingEvidenceSchema.safeParse(permitted.get(earlier.workInputId));
  if (!previous.success || earlier.workId !== previous.data.execution.workId ||
      earlier.workInputId !== previous.data.execution.workInputId ||
      !earlier.outcomeRefs.some(ref => ref.kind === "work_query" && ref.intent === current.intent && ref.asOf === previous.data.asOf)) return null;
  return compareClosingChecks(previous.data, current);
}
