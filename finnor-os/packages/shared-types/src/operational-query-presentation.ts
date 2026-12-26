import { closingReview, closingRiskIds, orderedClosingRisks } from "./closing-review";
import type { DealWorkstreamsResult, OpenDealRisksResult, OpenFindingsResult, OperationalPartySummary, OperationalQueryIntent, OperationalQueryResult } from "./operational-queries";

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

function partyName(person: OperationalPartySummary & { membershipRole?: string | null }) {
  return [person.displayName, person.organizationName, person.title, person.membershipRole,
    person.status && person.status !== "active" ? person.status : null].filter(Boolean).join(" · ");
}

function when(value?: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
}

export function dealListEntries(result: DealWorkstreamsResult | OpenFindingsResult | OpenDealRisksResult) {
  const rows = result.intent === "deal_workstreams" ? result.rows : orderedClosingRisks<(typeof result.rows)[number]>(result.rows, new Set());
  return rows.map(row => {
    const label = [row.name, row.statement].find(value => typeof value === "string" && value.trim());
    const state = [row.severity, row.state, row.blocking === true ? "blocking" : null,
        row.requiredForClose === true ? "required for close" : null, typeof row.dueAt === "string" ? "due " + when(row.dueAt) : null]
        .filter((x): x is string => typeof x === "string" && !!x).map(x => x.replaceAll("_", " ")).join(" · ");
    const warnings = Array.isArray(row.epistemicWarnings) ? row.epistemicWarnings.map(evidenceGap) : [];
    return { id: row.id, label: String(label ?? "Description unavailable"), state,
      response: typeof row.response === "string" ? row.response : "", warnings };
  });
}

// Both views describe the same saved page. Keep the chat short and expose
// every returned item on the Canvas, without implying another page was read.
export function operationalQueryPresentation(result: OperationalQueryResult, view: "chat" | "canvas" = "chat") {
  const facts: Array<{ label: string; value: string }> = [
    { label: "Status", value: result.status },
    { label: "Records", value: String(result.count) },
  ];
  let summary = `${queryTitle(result.intent)} returned ${result.count} record${result.count === 1 ? "" : "s"}.`;

  if (result.status === "unavailable") {
    return { summary: "The source was unavailable. I couldn’t verify any matches.", facts };
  }
  const partial = result.truncated || result.page?.truncated || result.page?.hasMore || result.status === "partial";
  const show = (heading: string, rows: string[]) => {
    const visible = view === "canvas" ? rows : rows.slice(0, 5);
    return [heading, ...visible.map(row => "• " + (view === "chat" && row.length > 600 ? row.slice(0, 599) + "…" : row)),
      ...(visible.length < rows.length ? [String(rows.length - visible.length) + " more in the saved result."]
        : view === "chat" && visible.some(row => row.length > 600) ? ["See the saved result for full details."] : [])].join("\n");
  };
  if (result.intent === "party_lookup" || result.intent === "team_roster" || result.intent === "party_context") {
    const matches = result.intent === "party_lookup" ? result.rows : result.candidates;
    facts.push({ label: "Resolution", value: result.resolution });
    if (result.resolution === "not_found") summary = "No matching person or company was found in the workspace directory.";
    else if (result.resolution === "ambiguous") summary = show("Several directory entries match. Which one did you mean?", matches.map(partyName));
    else if (result.resolution === "inactive") summary = show("This directory entry is inactive.", matches.map(partyName));
    else if (result.intent === "team_roster" && result.team) {
      const n = result.members.length;
      summary = show(result.team.displayName + " · " + n + (n === 1 ? " member" : " members") + (partial ? " shown" : ""), result.members.map(partyName));
    } else if (result.intent === "party_context" && result.party) {
      summary = show(partyName(result.party), [
        ...result.teams.map(team => "Team · " + partyName(team)),
        ...result.locations.map(location => "Location · " + partyName(location)),
        ...result.relationships.map(r => r.relationship.replaceAll("_", " ") + " · " + (r.label || "Name unavailable")),
      ]);
    } else summary = show("Matching directory entries", matches.map(partyName));
  } else if (result.intent === "company_context") {
    summary = result.context ? show("Company records", result.context.nodes.map(node =>
      [node.label || node.entityType.replaceAll("_", " "), node.status].filter(Boolean).join(" · ")))
      : result.resolution === "ambiguous" ? "Several records match. Specify the exact company name or ID."
        : "No matching company record was available.";
  } else if (result.intent === "work_list") {
    const { works, tasks } = result;
    facts.push({ label: "Works", value: String(works.length) }, { label: "Tasks", value: String(tasks.length) });
    const counts = [works.length && works.length + (works.length === 1 ? " work item" : " work items"),
      tasks.length && tasks.length + (tasks.length === 1 ? " task" : " tasks")].filter(Boolean);
    summary = show(counts.length ? counts.join(" and ") + (partial ? " shown" : "") : "No matching work or tasks were visible.", [
      ...tasks.map(t => [t.title, t.status, t.priority && t.priority + " priority", t.dueAt && "due " + when(t.dueAt)].filter(Boolean).join(" · ")),
      ...works.map(w => "Work " + w.id.slice(0, 8) + " · " + w.status.replaceAll("_", " ") + " · updated " + when(w.updatedAt)),
    ]);
  } else if (result.intent === "attention_queue") {
    facts.push({ label: "Source status", value: result.sourceStatus.status }, { label: "Actionable items", value: String(result.items.length) });
    summary = result.sourceStatus.status === "unavailable" ? "The attention queue is unavailable. I couldn’t check what needs you."
      : !result.items.length && (partial || result.sourceStatus.status === "partial") ? "No items were visible in this partial queue."
      : show((result.sourceStatus.status === "partial" ? "Partial queue · " : "") + result.items.length +
        (result.items.length === 1 ? " item needs attention" : " items need attention"),
        result.items.map(item => [item.reason, item.deadline && "Due " + when(item.deadline),
          item.nextHumanBoundary.description].filter(Boolean).join("\n  ")));
  } else if (result.intent === "agent_activity") {
    facts.push({ label: "Actions", value: String(result.actions.length) }, { label: "Workflows", value: String(result.workflows.length) });
    const events = [...result.actions, ...result.workflows].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    const range = result.range ? " · " + when(result.range.start) + " to " + when(result.range.end) : "";
    const heading = result.focus === "latest" ? events.length ? "Latest visible event" : "No matching event was visible"
      : (result.focus === "unresolved_event" ? "I couldn’t verify the requested event filter. Specify a date or run ID.\n" : "")
        + (events.length ? "Recorded activity" : "No action or workflow events were visible") + range;
    summary = show(heading,
      events.map(row => [("actionType" in row ? row.actionType : row.workflowType).replaceAll("_", " "),
        row.status.replaceAll("_", " "), when(row.occurredAt)].join(" · ")));
  } else if (result.intent === "workforce_status") {
    facts.push({ label: "Configuration", value: result.configurationState });
    facts.push({ label: "Current assignments", value: String(result.currentAssignments.length) });
    facts.push({ label: "Failed / reassigned", value: String(result.blockedOrFailedAssignments.length) });
    facts.push({ label: "Learning proposals", value: String(result.proposals.filter((proposal) => proposal.status === "proposed").length) });
    summary = result.configurationState === "unconfigured" ? "No AI workforce is configured."
      : show(result.currentAssignments.length + " current assignments · " + result.blockedOrFailedAssignments.length + " blocked or failed",
        result.workers.map(w => [w.name, w.runtimeStatus, w.profileStatus, "load " + w.currentLoad].join(" · ")));
  } else if (result.intent === "closing_readiness") {
    const review = closingReview(result);
    facts.push({ label: "Closing review", value: review.verdict });
    facts.push({ label: "Blocking conditions", value: String(result.blockingConditions.length) });
    const named = (rows: Record<string, unknown>[], field: string, kind: string) => rows
      .map((row) => {
        const name = typeof row[field] === "string" ? String(row[field]).trim() : "";
        const state = typeof row.state === "string" ? String(row.state).replaceAll("_", " ") : "";
        return name ? `${kind} “${name}”${state ? ` (${state})` : ""}` : "";
      })
      .filter(Boolean);
    const reasons = [
      ...named(result.failedConditions, "condition", "Failed closing condition"),
      ...named(result.invalidWaivers ?? [], "condition", "Invalid waiver for"),
      ...named(result.blockingConditions, "condition", "Unmet closing condition"),
      ...named(result.unverifiedClosingItems, "item", "Unverified closing item"),
      ...result.integrityErrors.map((error) => `Integrity error: ${error}`),
    ];
    const deal = result.dealName?.trim() || "The deal";
    const detail = [...new Set(reasons)].slice(0, 3);
    const lines = [deal + " · " + review.verdict + " as of " + result.asOf.slice(0, 10), ...detail.map(reason => "• " + reason)];
    if (reasons.length > detail.length) lines.push("Review the full record for the remaining checks.");
    const dependencies = result.blockingDependencies?.length ?? 0;
    if (dependencies) lines.push(dependencies + (dependencies === 1 ? " dependency blocks closing." : " dependencies block closing."));
    const blockerIds = closingRiskIds(result);
    const blockingRisk = orderedClosingRisks(result.relevantDealRisks ?? [], blockerIds).find(r => blockerIds.has(r.id));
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
    lines.push("", review.verification, review.next, "This check covers required closing controls only, so optional open conditions are not included. It does not authorize execution.");
    summary = lines.join("\n");
  } else if (result.intent === "deal_context" && result.deal) {
    const overview = [result.deal.name, result.deal.status].filter((v): v is string => typeof v === "string").join(" — ") || summary;
    const lines = [overview];
    if (result.target?.name) lines.push("Target · " + result.target.name);
    if (result.lead?.name) lines.push("Deal lead · " + result.lead.name);
    if (typeof result.deal.targetClosingAt === "string") lines.push("Target close · " + result.deal.targetClosingAt.slice(0, 10));
    for (const [key, name] of [["requests", "Diligence requests"], ["dealRisks", "Risks"], ["findings", "Findings"], ["workstreams", "Workstreams"], ["deliverables", "Deliverables"], ["closingConditions", "Closing conditions"], ["closingItems", "Closing items"]] as const) {
      const counts = Object.entries(result.counts?.[key] ?? {}).filter(([, n]) => n > 0);
      if (counts.length) lines.push(name + " · " + counts.map(([state, n]) => n + " " + state.replaceAll("_", " ")).join(", "));
    }
    if (result.epistemicWarnings?.length) lines.push(result.epistemicWarnings.length + " evidence gaps recorded.");
    summary = lines.join("\n");
  } else if (result.intent === "critical_dependencies") {
    const dependencies = (view === "canvas" ? result.rows : result.rows.slice(0, 5)).map(row => {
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
    if (dependencies.length) {
      summary = result.rows.length + (result.rows.length === 1 ? " critical dependency" : " critical dependencies")
        + (partial ? " in this partial read" : "") + "\n" + dependencies.join("\n");
      if (result.rows.length > dependencies.length) summary += "\n" + (result.rows.length - dependencies.length) + " more in the saved result.";
    } else summary = partial ? "No dependencies were visible in this partial read." : "No unresolved critical dependencies were recorded for this deal.";
  } else if (result.intent === "open_requests") {
    summary = result.rows.length
      ? (partial ? "Open requests in this part of the record" : `${result.rows.length} open ${result.rows.length === 1 ? "request" : "requests"}`)
      : partial ? "No requests were visible in this partial read." : "No open or acknowledged requests were recorded for this deal.";
    const items = (view === "canvas" ? result.rows : result.rows.slice(0, 5)).map(row => {
      const request = typeof row.requestText === "string" ? row.requestText.trim() : "";
      const requirement = row.requiresAcceptedDeliverable === true ? "An accepted deliverable is required."
        : row.requiresAcceptedDeliverable === false ? "Record fulfilment against the request."
        : "The acceptance requirement is unknown.";
      const due = typeof row.dueAt === "string" ? ` · ${row.overdue ? "overdue since" : "due"} ${row.dueAt.slice(0, 10)}` : "";
      return `• ${request ? view === "chat" && request.length > 250 ? request.slice(0, 250) + "…" : request : "Request text unavailable"} (${row.state}${due})\n  ${requirement}`;
    });
    if (items.length) summary += "\n" + items.join("\n");
    if (result.rows.length > items.length) summary += "\n" + (result.rows.length - items.length) + " more requests in this result.";
  } else if (result.intent === "deal_workstreams" || result.intent === "open_findings" || result.intent === "open_deal_risks") {
    const subject = result.intent === "open_findings" ? "open findings" : result.intent === "open_deal_risks" ? "open risks" : "workstreams";
    summary = result.rows.length ? queryTitle(result.intent) + " · " + result.rows.length + (partial ? " visible in this partial read" : "")
      : partial ? "No " + subject + " were visible in this partial read." : "No " + subject + " are recorded for this deal.";
    summary = show(summary, dealListEntries(result).map(({ label, state, response, warnings }) =>
      [label + (state ? " (" + state + ")" : ""), response, ...warnings].filter(Boolean).join("\n  ")));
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

  if (partial) {
    summary += "\nOnly part of the source is shown. Additional records may change this answer.";
  }
  return { summary, facts };
}
