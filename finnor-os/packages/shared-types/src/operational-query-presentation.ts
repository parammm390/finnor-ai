import type { OperationalQueryIntent, OperationalQueryResult } from "./operational-queries";

export function dependencyLabel(ref: { entityType: string; entityId: string }, state: string | null, text?: string | null) {
  const type = ref.entityType.replace(/^pe_/, "").replaceAll("_", " ");
  const reference = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(ref.entityId) ? "" : " " + ref.entityId;
  return (text ? "“" + text + "”" : type + reference) + (state ? " (" + state.replaceAll("_", " ") + ")" : "");
}

export function evidenceGap(warning: { predicate: string; status: string; reason: string }) {
  const name = warning.predicate === "closing_condition.evidence_sufficient" ? "Sufficient evidence for the closing condition"
    : warning.predicate === "closing_condition.waiver_valid" ? "Validity of a waiver"
    : warning.predicate === "closing_item.verified" ? "Verification of the closing item"
    : warning.predicate.replaceAll(".", " ").replaceAll("_", " ");
  const reason = warning.reason.replaceAll("_", " ").trim();
  return name + " · " + (warning.status === "UNKNOWN" ? "Unconfirmed" : warning.status.toLowerCase())
    + (reason ? " (" + reason.toLowerCase() + ")" : "");
}

// Used by both the direct response and a reopened, authorized Work result.
export function queryTitle(intent: OperationalQueryIntent): string {
  return intent.split("_").map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
}

export function operationalQueryPresentation(result: OperationalQueryResult) {
  const facts: Array<{ label: string; value: string }> = [
    { label: "Status", value: result.status },
    { label: "Records", value: String(result.count) },
  ];
  let summary = `${queryTitle(result.intent)} returned ${result.count} record${result.count === 1 ? "" : "s"}.`;

  if (result.status === "unavailable") {
    return { summary: "The source was unavailable. I couldn’t verify any matches.", facts };
  }
  if (result.intent === "party_lookup") {
    const names = result.rows.map(row => [row.displayName, row.organizationName, row.title].filter(Boolean).join(" · "));
    summary = result.resolution === "not_found" || !names.length
      ? "No matching person or company was found in the workspace directory."
      : [result.resolution === "ambiguous" ? "Several directory entries match. Which one did you mean?"
        : result.resolution === "inactive" ? "This directory entry is inactive." : "Matching directory entries", ...names.slice(0, 5)].join("\n");
  } else if (result.intent === "work_list") {
    facts.push({ label: "Works", value: String(result.works.length) });
    facts.push({ label: "Tasks", value: String(result.tasks.length) });
    summary = `There are ${result.works.length} matching work items and ${result.tasks.length} matching tasks.`;
  } else if (result.intent === "attention_queue") {
    facts.push({ label: "Source status", value: result.sourceStatus.status });
    facts.push({ label: "Actionable items", value: String(result.items.length) });
    summary = result.sourceStatus.status === "unavailable"
      ? "The attention queue is unavailable; this is not a clear queue."
      : result.sourceStatus.status === "partial"
        ? `The attention queue is partial and contains ${result.items.length} verified actionable item${result.items.length === 1 ? "" : "s"}.`
        : `There are ${result.items.length} verified actionable attention item${result.items.length === 1 ? "" : "s"}.`;
  } else if (result.intent === "agent_activity") {
    facts.push({ label: "Actions", value: String(result.actions.length) });
    facts.push({ label: "Workflows", value: String(result.workflows.length) });
  } else if (result.intent === "workforce_status") {
    facts.push({ label: "Configuration", value: result.configurationState });
    facts.push({ label: "Current assignments", value: String(result.currentAssignments.length) });
    facts.push({ label: "Failed / reassigned", value: String(result.blockedOrFailedAssignments.length) });
    facts.push({ label: "Learning proposals", value: String(result.proposals.filter((proposal) => proposal.status === "proposed").length) });
    summary = result.configurationState === "unconfigured"
      ? "The AI workforce is unconfigured; no worker identities are being inferred."
      : `${result.workers.length} configured AI worker${result.workers.length === 1 ? " is" : "s are"} recorded with ${result.currentAssignments.length} current assignment${result.currentAssignments.length === 1 ? "" : "s"}.`;
  } else if (result.intent === "closing_readiness") {
    facts.push({ label: "Eligible", value: result.eligible ? "Yes" : "No" });
    facts.push({ label: "Blocking conditions", value: String(result.blockingConditions.length) });
    const named = (rows: Record<string, unknown>[], field: string, kind: string) => rows
      .map((row) => {
        const name = typeof row[field] === "string" ? String(row[field]).trim() : "";
        const state = typeof row.state === "string" ? String(row.state).replaceAll("_", " ") : "";
        return name ? `${kind} “${name}”${state ? ` (${state})` : ""}` : "";
      })
      .filter(Boolean);
    const reasons = [
      ...named(result.blockingConditions, "condition", "Unmet closing condition"),
      ...named(result.failedConditions, "condition", "Failed closing condition"),
      ...named(result.unverifiedClosingItems, "item", "Unverified closing item"),
      ...result.integrityErrors.map((error) => `Integrity error: ${error}`),
    ];
    const partial = result.status !== "ok" || result.truncated || result.page?.hasMore || result.coverage?.limited;
    const deal = result.dealName?.trim() || "The deal";
    const verdict = partial ? "I can’t confirm closing readiness from this partial read."
      : result.eligible ? deal + " is currently eligible to close under the verified controls."
      : deal + " is not ready to close.";
    const detail = [...new Set(reasons)].slice(0, 3);
    const lines = [verdict, ...detail.map(reason => "• " + reason)];
    if (reasons.length > detail.length) lines.push("Review the full record for the remaining checks.");
    if (!result.eligible && !reasons.length) lines.push("Check the recorded dependencies, evidence and approvals. No named condition was returned.");
    // Cite a finding as the basis for a blocking risk only when both edges
    // exist in the snapshot. An unrelated critical risk is not a close gate.
    const blockingRisk = result.relevantDealRisks?.find(risk => result.criticalDependencies?.some(d =>
      !d.resolved && d.blocker.entityType === "pe_deal_risk" && d.blocker.entityId === risk.id &&
      [...result.blockingConditions, ...result.failedConditions, ...result.unverifiedClosingItems].some(item => item.id === d.blocked.entityId)));
    if (blockingRisk) {
      const finding = result.relevantFindings?.find(f => blockingRisk.findingRefs?.includes(f.id));
      const evidence = [finding?.statement, blockingRisk.statement].filter((x): x is string => typeof x === "string" && !!x.trim());
      if (evidence.length) lines.push("", evidence.map(x => x.slice(0, 420)).join(" "));
      if (typeof blockingRisk.response === "string" && blockingRisk.response.trim()) {
        lines.push("", "Recorded response", blockingRisk.response.slice(0, 620));
      }
    }
    if (result.targetClosingAt && Date.parse(result.targetClosingAt) < Date.parse(result.asOf))
      lines.push("", "The target close of " + result.targetClosingAt.slice(0, 10) + " has passed. Confirm the revised date.");
    lines.push("", "This readiness check covers conditions required for closing. Optional open conditions are excluded.");
    summary = lines.join("\n");
  } else if (result.intent === "deal_context" && result.deal) {
    const overview = [result.deal.name, result.deal.status].filter((v): v is string => typeof v === "string").join(" — ") || summary;
    const lines = [overview];
    if (result.target?.name) lines.push("Target · " + result.target.name);
    if (result.lead?.name) lines.push("Deal lead · " + result.lead.name);
    if (typeof result.deal.targetClosingAt === "string") lines.push("Target close · " + result.deal.targetClosingAt.slice(0, 10));
    for (const [key, name] of [["requests", "Diligence requests"], ["dealRisks", "Risks"], ["closingConditions", "Closing conditions"]] as const) {
      const counts = Object.entries(result.counts?.[key] ?? {}).filter(([, n]) => n > 0);
      if (counts.length) lines.push(name + " · " + counts.map(([state, n]) => n + " " + state.replaceAll("_", " ")).join(", "));
    }
    if (result.truncated || result.page?.hasMore || result.status !== "ok") lines.push("Only part of the deal record was available.");
    summary = lines.join("\n");
  } else if (result.intent === "critical_dependencies") {
    const dependencies = result.rows.slice(0, 5).map(row => {
      const from = dependencyLabel(row.blocker, row.blockerState, row.blockerLabel);
      const to = dependencyLabel(row.blocked, row.blockedState, row.blockedLabel);
      const owners = new Set(row.ownerRefs?.map(owner => owner.partyType + " " + owner.partyId));
      const visible = row.blockerLabel !== undefined || row.blockedLabel !== undefined;
      const attribution = !visible ? "Related owners · " + ([...owners].join(", ") || "None recorded")
        + "\n  Source · " + (row.dependencyId ? "Dependency " + row.dependencyId : "Dependency reference missing")
        : (owners.size ? owners.size + (owners.size === 1 ? " owner" : " owners") + " recorded" : "No owner recorded")
          + (row.blockerDueAt ? " · Due " + row.blockerDueAt.slice(0, 10) : "");
      return "• " + from + (row.resolved ? " previously blocked " : " blocks ") + to + "\n  " + attribution;
    });
    const partial = result.truncated || result.status !== "ok" || result.page?.hasMore;
    if (dependencies.length) {
      summary = result.rows.length + (result.rows.length === 1 ? " critical dependency" : " critical dependencies")
        + (partial ? " in this partial read" : "") + "\n" + dependencies.join("\n");
      if (result.rows.length > dependencies.length) summary += "\n" + (result.rows.length - dependencies.length) + " more in the saved result.";
    } else summary = partial ? "No dependencies were visible in this partial read." : "No unresolved critical dependencies were recorded for this deal.";
  } else if (result.intent === "open_requests") {
    const partial = result.truncated || result.status !== "ok" || result.page?.hasMore;
    summary = result.rows.length
      ? (partial ? "Open requests in this part of the record" : `${result.rows.length} open ${result.rows.length === 1 ? "request" : "requests"}`)
      : partial ? "No requests were visible in this partial read." : "No open or acknowledged requests were recorded for this deal.";
    const items = result.rows.slice(0, 5).map(row => {
      const request = typeof row.requestText === "string" ? row.requestText.trim() : "";
      const requirement = row.requiresAcceptedDeliverable === true ? "An accepted deliverable is required."
        : row.requiresAcceptedDeliverable === false ? "Record fulfilment against the request."
        : "The acceptance requirement is unknown.";
      const due = typeof row.dueAt === "string" ? ` · ${row.overdue ? "overdue since" : "due"} ${row.dueAt.slice(0, 10)}` : "";
      return `• ${request ? request.slice(0, 250) + (request.length > 250 ? "…" : "") : "Request text unavailable"} (${row.state}${due})\n  ${requirement}`;
    });
    if (items.length) summary += "\n" + items.join("\n");
    if (result.rows.length > items.length) summary += "\n" + (result.rows.length - items.length) + " more requests in this result.";
  } else if (result.intent === "deal_workstreams" || result.intent === "open_findings" || result.intent === "open_deal_risks") {
    const subject = result.intent === "open_findings" ? "open findings" : result.intent === "open_deal_risks" ? "open risks" : "workstreams";
    const partial = result.truncated || result.page?.hasMore || result.status !== "ok";
    summary = result.rows.length ? queryTitle(result.intent) + " · " + result.rows.length + (partial ? " visible in this partial read" : "")
      : partial ? "No " + subject + " were visible in this partial read." : "No " + subject + " are recorded for this deal.";
    const labels = result.rows.slice(0, 5).flatMap(row => {
      const label = [row.name, row.statement, row.requestText].find(value => typeof value === "string" && value.trim());
      if (typeof label !== "string") return [];
      const state = [row.severity, row.state, row.blocking === true ? "blocking" : null]
        .filter((x): x is string => typeof x === "string" && !!x).map(x => x.replaceAll("_", " ")).join(" · ");
      const response = typeof row.response === "string" && row.response ? "\n  " + row.response.slice(0, 300) : "";
      return [label.trim().slice(0, 250) + (state ? " (" + state + ")" : "") + response];
    });
    if (labels.length) summary += "\n" + labels.map(label => `• ${label}`).join("\n");
  } else if (result.intent === "pe_world_state") {
    facts.push({ label: "Temporal completeness", value: result.temporalCompleteness.status });
    facts.push({ label: "State at", value: result.stateAt });
    if (result.temporalReview) {
      const review = result.temporalReview;
      const evidenceChanges = review.changes.filter((item) => item.kind === "evidence_version_recorded");
      const modelChanges = review.changes.filter((item) => item.kind === "underwriting_run_completed" || item.kind === "underwriting_run_failed");
      const recommendationChanges = review.changes.filter((item) => item.kind === "ic_recommendation_recorded");
      const recommendationRunRefs = recommendationChanges.flatMap((item) => item.causalRefs.filter((ref) => ref.relationship === "underwriting_run").map((ref) => ref.id));
      const linkedRun = modelChanges.find((item) => recommendationRunRefs.includes(item.subject.id));
      const incomplete = review.baselineStatus !== "complete" || review.activityTruncated || review.basisCoverage.status !== "complete" || review.activitySources.some((source) => source.status !== "complete");
      facts.push({ label: "Window", value: `${review.sinceAt} to ${review.untilAt}` });
      facts.push({ label: "Recorded changes shown", value: `${review.changes.length}${review.activityTruncated ? "+ (truncated)" : ""}` });
      facts.push({ label: "Evidence versions", value: String(evidenceChanges.length) });
      facts.push({ label: "Underwriting runs", value: String(modelChanges.length) });
      facts.push({ label: "IC recommendation events", value: String(recommendationChanges.length) });
      facts.push({ label: "Historical baseline", value: review.baselineStatus === "unavailable_before_baseline" ? `Unavailable before ${review.baselineAt ?? "the recorded baseline"}` : review.baselineStatus });
      facts.push({ label: "IC basis coverage", value: review.basisCoverage.status });
      for (const comparison of review.recommendationComparisons.slice(0, 6)) {
        const before = comparison.baseline?.outcome.replaceAll("_", " ").toLowerCase();
        const current = comparison.current?.outcome.replaceAll("_", " ").toLowerCase();
        facts.push({ label: `Recommendation · ${comparison.caseId}`, value: comparison.assessment === "unverified"
          ? `Prior selection is unverified; current selection: ${current ?? "none recorded"}`
          : `${before ?? "no selected recommendation"} → ${current ?? "no selected recommendation"} · ${comparison.assessment.replaceAll("_", " ")}` });
      }
      for (const comparison of review.modelComparisons.slice(0, 6)) {
        facts.push({ label: `Selected model basis · ${comparison.caseId}`, value: `${comparison.baselineRunId} → ${comparison.currentRunId}; changed inputs: ${Object.keys(comparison.changedInputs).join(", ") || "none"}; ${Object.keys(comparison.changedOutputs).length} changed outputs` });
      }
      for (const [index, change] of review.changes.filter((item) => ["evidence_version_recorded", "underwriting_run_completed", "underwriting_run_failed", "ic_recommendation_recorded", "ic_case_transition"].includes(item.kind)).slice(0, 6).entries()) {
        const source = change.sourceRefs[0];
        facts.push({ label: `Observed change ${index + 1}`, value: `${change.label} at ${change.occurredAt}${source ? ` · ${source.table}:${source.id}` : ""}` });
      }
      const verifiedComparisons = review.recommendationComparisons.filter((item) => item.assessment !== "unverified");
      const recommendationImpact = verifiedComparisons.length
        ? verifiedComparisons.slice(0, 3).map((item) => {
          const before = item.baseline?.outcome.replaceAll("_", " ").toLowerCase() ?? "no selected recommendation";
          const current = item.current?.outcome.replaceAll("_", " ").toLowerCase() ?? "no selected recommendation";
          const basis = item.assessment === "changed_basis"
            ? "; the recorded Run, memo or rationale basis changed"
            : "";
          return `IC recommendation for case ${item.caseId}: ${before} → ${current} (${item.assessment.replaceAll("_", " ")}${basis})${item.current ? `, explicitly based on Run ${item.current.underwritingRunId} and memo ${item.current.memoId}` : ""}.`;
        }).join(" ")
        : linkedRun
        ? `An IC recommendation was recorded in this window with an explicit link to Underwriting Run ${linkedRun.subject.id}.`
        : recommendationChanges.length
          ? "An IC recommendation event was recorded, but this bounded read did not prove a changed underwriting basis."
          : "This bounded read did not show an IC recommendation change; it does not prove the recommendation was unaffected.";
      const modelImpact = review.modelComparisons.slice(0, 3).map((item) => {
        const inputs = Object.keys(item.changedInputs).length;
        const outputs = Object.keys(item.changedOutputs).length;
        return `The selected model comparison for case ${item.caseId} records ${inputs} changed input${inputs === 1 ? "" : "s"} and ${outputs} changed output${outputs === 1 ? "" : "s"}.`;
      }).join(" ");
      summary = `${review.changes.length}${review.activityTruncated ? " or more" : ""} recorded Deal changes since ${review.sinceAt}, including ${evidenceChanges.length} evidence version${evidenceChanges.length === 1 ? "" : "s"} and ${modelChanges.length} Underwriting Run event${modelChanges.length === 1 ? "" : "s"}. ${recommendationImpact}${modelImpact ? ` ${modelImpact}` : ""} The record does not prove that an evidence change caused the recommendation.${incomplete ? " Historical or source coverage is partial; absence of other changes is unverified." : ""}`;
    } else {
      summary = `PE world state is ${result.temporalCompleteness.status} at ${result.stateAt}.`;
    }
  } else if ("resolution" in result) {
    facts.push({ label: "Resolution", value: String(result.resolution) });
  }

  if (result.page?.hasMore || result.truncated || result.status === "partial") {
    summary += "\nOnly part of the source is shown. Additional records may change this answer.";
  }
  return { summary, facts };
}
