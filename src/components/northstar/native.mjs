// Centropy pure query, lifecycle and objective evaluators. Generated from finnor-os. No server data.

// packages/private-equity/src/state-machines.ts
var PE_TRANSITIONS = {
  strategy: { draft: ["active"], active: ["retired"], retired: [] },
  opportunity: {
    identified: ["screening", "rejected"],
    screening: ["qualified", "rejected"],
    qualified: ["promoted", "rejected"],
    promoted: [],
    rejected: []
  },
  investment_case: {
    draft: ["active", "archived"],
    active: ["superseded", "archived"],
    superseded: ["archived"],
    archived: []
  },
  thesis: { draft: ["active", "retired"], active: ["superseded", "retired"], superseded: ["retired"], retired: [] },
  assumption: { active: ["superseded", "invalidated"], superseded: [], invalidated: [] },
  decision: { draft: ["final"], final: ["superseded"], superseded: [] },
  deal: { active: ["closed", "terminated"], closed: [], terminated: [] },
  deal_party: { active: ["removed"], removed: [] },
  workstream: { not_started: ["active", "cancelled"], active: ["complete", "cancelled"], complete: [], cancelled: [] },
  request: { open: ["acknowledged", "fulfilled", "cancelled"], acknowledged: ["fulfilled", "cancelled"], fulfilled: [], cancelled: [] },
  deliverable: {
    expected: ["received", "superseded", "cancelled"],
    received: ["accepted", "rejected", "superseded", "cancelled"],
    rejected: ["received", "superseded", "cancelled"],
    accepted: ["superseded"],
    superseded: [],
    cancelled: []
  },
  finding: { open: ["resolved", "accepted", "superseded"], resolved: ["superseded"], accepted: ["superseded"], superseded: [] },
  deal_risk: { open: ["mitigating", "resolved", "accepted"], mitigating: ["resolved", "accepted"], resolved: [], accepted: [] },
  milestone: { pending: ["achieved", "cancelled"], achieved: [], cancelled: [] },
  closing_condition: { open: ["evidence_pending", "satisfied", "waived", "failed"], evidence_pending: ["satisfied", "waived", "failed"], satisfied: [], waived: [], failed: [] },
  closing_item: { open: ["ready", "cancelled"], ready: ["verified", "cancelled"], verified: [], cancelled: [] }
};
function transitionAllowed(lifecycle, from, to) {
  return PE_TRANSITIONS[lifecycle][from]?.includes(to) ?? false;
}
function assertTransition(lifecycle, from, to) {
  if (!transitionAllowed(lifecycle, from, to)) {
    throw new Error(`invalid ${lifecycle} transition ${from} -> ${to}`);
  }
}
function isPositiveDependencyResolution(entityType, state) {
  switch (entityType) {
    case "pe_workstream":
      return state === "complete" || state === "cancelled";
    case "pe_request":
      return state === "fulfilled" || state === "cancelled";
    case "pe_deliverable":
      return state === "accepted" || state === "superseded" || state === "cancelled";
    case "pe_finding":
      return state === "resolved" || state === "accepted" || state === "superseded";
    case "pe_deal_risk":
      return state === "resolved" || state === "accepted";
    case "pe_milestone":
      return state === "achieved" || state === "cancelled";
    case "pe_closing_condition":
      return state === "satisfied" || state === "waived";
    case "pe_closing_item":
      return state === "verified" || state === "cancelled";
    default:
      return false;
  }
}

// packages/shared-types/src/operational-query-presentation.ts
function queryTitle(intent) {
  return intent.split("_").map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
}
function operationalQueryPresentation(result) {
  const facts = [
    { label: "Status", value: result.status },
    { label: "Records", value: String(result.count) }
  ];
  let summary = `${queryTitle(result.intent)} returned ${result.count} record${result.count === 1 ? "" : "s"}.`;
  if (result.status === "unavailable") {
    return { summary: "The source was unavailable. I couldn\u2019t verify any matches.", facts };
  }
  if (result.intent === "party_lookup") {
    const names = result.rows.map((row) => [row.displayName, row.organizationName, row.title].filter(Boolean).join(" \xB7 "));
    summary = result.resolution === "not_found" || !names.length ? "No matching person or company was found in the workspace directory." : [result.resolution === "ambiguous" ? "Several directory entries match. Which one did you mean?" : result.resolution === "inactive" ? "This directory entry is inactive." : "Matching directory entries", ...names.slice(0, 5)].join("\n");
  } else if (result.intent === "work_list") {
    facts.push({ label: "Works", value: String(result.works.length) });
    facts.push({ label: "Tasks", value: String(result.tasks.length) });
    summary = `There are ${result.works.length} matching work items and ${result.tasks.length} matching tasks.`;
  } else if (result.intent === "attention_queue") {
    facts.push({ label: "Source status", value: result.sourceStatus.status });
    facts.push({ label: "Actionable items", value: String(result.items.length) });
    summary = result.sourceStatus.status === "unavailable" ? "The attention queue is unavailable; this is not a clear queue." : result.sourceStatus.status === "partial" ? `The attention queue is partial and contains ${result.items.length} verified actionable item${result.items.length === 1 ? "" : "s"}.` : `There are ${result.items.length} verified actionable attention item${result.items.length === 1 ? "" : "s"}.`;
  } else if (result.intent === "agent_activity") {
    facts.push({ label: "Actions", value: String(result.actions.length) });
    facts.push({ label: "Workflows", value: String(result.workflows.length) });
  } else if (result.intent === "workforce_status") {
    facts.push({ label: "Configuration", value: result.configurationState });
    facts.push({ label: "Current assignments", value: String(result.currentAssignments.length) });
    facts.push({ label: "Failed / reassigned", value: String(result.blockedOrFailedAssignments.length) });
    facts.push({ label: "Learning proposals", value: String(result.proposals.filter((proposal) => proposal.status === "proposed").length) });
    summary = result.configurationState === "unconfigured" ? "The AI workforce is unconfigured; no worker identities are being inferred." : `${result.workers.length} configured AI worker${result.workers.length === 1 ? " is" : "s are"} recorded with ${result.currentAssignments.length} current assignment${result.currentAssignments.length === 1 ? "" : "s"}.`;
  } else if (result.intent === "closing_readiness") {
    facts.push({ label: "Eligible", value: result.eligible ? "Yes" : "No" });
    facts.push({ label: "Blocking conditions", value: String(result.blockingConditions.length) });
    const named = (rows, field, kind) => rows.map((row) => {
      const name = typeof row[field] === "string" ? String(row[field]).trim() : "";
      const state = typeof row.state === "string" ? String(row.state).replaceAll("_", " ") : "";
      return name ? `${kind} \u201C${name}\u201D${state ? ` (${state})` : ""}` : "";
    }).filter(Boolean);
    const reasons = [
      ...named(result.blockingConditions, "condition", "Unmet closing condition"),
      ...named(result.failedConditions, "condition", "Failed closing condition"),
      ...named(result.unverifiedClosingItems, "item", "Unverified closing item"),
      ...result.integrityErrors.map((error) => `Integrity error: ${error}`)
    ];
    const listedBlockers = `${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? `; and ${reasons.length - 3} more` : ""}`;
    summary = result.eligible ? "The deal is currently eligible to close under the verified controls." : reasons.length > 0 ? `The deal is not ready to close. Recorded blockers: ${listedBlockers}${/[.!?]$/.test(listedBlockers) ? "" : "."}` : "The deal is not ready to close. The readiness record has no named closing blocker; inspect its status, dependencies, and evidence coverage.";
    summary += " This readiness check covers conditions required for closing; optional open conditions are not included.";
  } else if (result.intent === "deal_context" && result.deal) {
    summary = [result.deal.name, result.deal.status].filter((value) => typeof value === "string").join(" \u2014 ") || summary;
  } else if (result.intent === "critical_dependencies") {
    const label = (ref, state) => `${ref.entityType.replace(/^pe_/, "").replaceAll("_", " ")} ${ref.entityId}${state ? ` (${state.replaceAll("_", " ")})` : ""}`;
    const dependencies = result.rows.slice(0, 5).map((row) => `\u2022 ${label(row.blocker, row.blockerState)} ${row.resolved ? "previously blocked" : "blocks"} ${label(row.blocked, row.blockedState)}
  Related owners \xB7 ${row.ownerRefs?.map((owner) => owner.partyType + " " + owner.partyId).join(", ") || "None recorded"}
  Source \xB7 ${row.dependencyId ? "Dependency " + row.dependencyId : "Dependency reference missing"}`);
    if (dependencies.length) summary += "\n" + dependencies.join("\n");
    else if (result.status === "ok" && !result.truncated && !result.page?.hasMore) summary = "No unresolved critical dependencies were recorded for this deal.";
  } else if (result.intent === "open_requests") {
    const partial = result.truncated || result.status !== "ok" || result.page?.hasMore;
    summary = result.rows.length ? partial ? "Open requests in this part of the record" : `${result.rows.length} open ${result.rows.length === 1 ? "request" : "requests"}` : partial ? "No requests were visible in this partial read." : "No open or acknowledged requests were recorded for this deal.";
    const items = result.rows.slice(0, 5).map((row) => {
      const request = typeof row.requestText === "string" ? row.requestText.trim() : "";
      const requirement = row.requiresAcceptedDeliverable === true ? "An accepted deliverable is required." : row.requiresAcceptedDeliverable === false ? "Record fulfilment against the request." : "The acceptance requirement is unknown.";
      const due = typeof row.dueAt === "string" ? ` \xB7 ${row.overdue ? "overdue since" : "due"} ${row.dueAt.slice(0, 10)}` : "";
      return `\u2022 ${request ? request.slice(0, 250) + (request.length > 250 ? "\u2026" : "") : "Request text unavailable"} (${row.state}${due})
  ${requirement}`;
    });
    if (items.length) summary += "\n" + items.join("\n");
    if (result.rows.length > items.length) summary += "\n" + (result.rows.length - items.length) + " more requests in this result.";
  } else if (result.intent === "deal_workstreams" || result.intent === "open_findings" || result.intent === "open_deal_risks") {
    const labels = result.rows.slice(0, 5).flatMap((row) => {
      const label = [row.name, row.statement, row.requestText].find((value) => typeof value === "string" && value.trim());
      return typeof label === "string" ? [label.trim().slice(0, 250)] : [];
    });
    if (labels.length) summary += "\n" + labels.map((label) => `\u2022 ${label}`).join("\n");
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
        facts.push({ label: `Recommendation \xB7 ${comparison.caseId}`, value: comparison.assessment === "unverified" ? `Prior selection is unverified; current selection: ${current ?? "none recorded"}` : `${before ?? "no selected recommendation"} \u2192 ${current ?? "no selected recommendation"} \xB7 ${comparison.assessment.replaceAll("_", " ")}` });
      }
      for (const comparison of review.modelComparisons.slice(0, 6)) {
        facts.push({ label: `Selected model basis \xB7 ${comparison.caseId}`, value: `${comparison.baselineRunId} \u2192 ${comparison.currentRunId}; changed inputs: ${Object.keys(comparison.changedInputs).join(", ") || "none"}; ${Object.keys(comparison.changedOutputs).length} changed outputs` });
      }
      for (const [index, change] of review.changes.filter((item) => ["evidence_version_recorded", "underwriting_run_completed", "underwriting_run_failed", "ic_recommendation_recorded", "ic_case_transition"].includes(item.kind)).slice(0, 6).entries()) {
        const source = change.sourceRefs[0];
        facts.push({ label: `Observed change ${index + 1}`, value: `${change.label} at ${change.occurredAt}${source ? ` \xB7 ${source.table}:${source.id}` : ""}` });
      }
      const verifiedComparisons = review.recommendationComparisons.filter((item) => item.assessment !== "unverified");
      const recommendationImpact = verifiedComparisons.length ? verifiedComparisons.slice(0, 3).map((item) => {
        const before = item.baseline?.outcome.replaceAll("_", " ").toLowerCase() ?? "no selected recommendation";
        const current = item.current?.outcome.replaceAll("_", " ").toLowerCase() ?? "no selected recommendation";
        const basis = item.assessment === "changed_basis" ? "; the recorded Run, memo or rationale basis changed" : "";
        return `IC recommendation for case ${item.caseId}: ${before} \u2192 ${current} (${item.assessment.replaceAll("_", " ")}${basis})${item.current ? `, explicitly based on Run ${item.current.underwritingRunId} and memo ${item.current.memoId}` : ""}.`;
      }).join(" ") : linkedRun ? `An IC recommendation was recorded in this window with an explicit link to Underwriting Run ${linkedRun.subject.id}.` : recommendationChanges.length ? "An IC recommendation event was recorded, but this bounded read did not prove a changed underwriting basis." : "This bounded read did not show an IC recommendation change; it does not prove the recommendation was unaffected.";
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

// packages/shared-types/src/workspace-questions.ts
var workspaceExamples = {
  closing_readiness: "Review the current closing conditions and show me what can still block the deal.",
  open_requests: "Which diligence requests still need evidence, and what would satisfy each one?",
  critical_dependencies: "Find the dependencies holding up this deal. Show the owner and source for each.",
  objective_help: "Help me define a bounded objective and the evidence that would verify completion."
};
function normalize(text) {
  return text.trim().replace(/\s+/g, " ").replace(/[?!.]+$/, "").toLowerCase();
}
function dealQuestion(text) {
  const question = normalize(text);
  for (const intent of ["closing_readiness", "open_requests", "critical_dependencies"]) {
    if (question === normalize(workspaceExamples[intent])) return intent;
  }
  if (/^(?:which|what) (?:open )?(?:diligence )?requests (?:still )?need (?:evidence|a response)$/.test(question) || /^(?:show|list)(?: me)? (?:the )?(?:open |outstanding )?diligence requests(?: for this deal)?$/.test(question)) return "open_requests";
  if (/^(?:what(?:'s| is) (?:still )?blocking (?:this |the )?(?:closing|close)|(?:show|list)(?: me)? (?:the )?(?:current |open )?closing conditions)$/.test(question)) return "closing_readiness";
  if (/^(?:which|what) dependencies (?:are )?(?:blocking|holding up) (?:this|the) deal$/.test(question)) return "critical_dependencies";
  return null;
}

// packages/shared-types/src/deal-mission.ts
var dealChecks = {
  closing_readiness: {
    sample: "Confirm closing readiness for this deal.",
    request: /^(?:confirm|check|verify|ensure) (?:the )?(?:deal(?:'s)? )?closing readiness(?: is eligible)?(?: for (?:this|the selected) deal)?$|^(?:confirm|verify|ensure) (?:that )?(?:this|the selected|the) deal is (?:eligible|ready) (?:for closing|to close)$/
  },
  open_requests: {
    sample: "Confirm no open requests remain.",
    request: /^(?:confirm|verify|ensure|check) (?:that )?(?:there are )?no open (?:deal )?requests(?: remain)?(?: for (?:this|the selected) deal)?$/
  },
  critical_dependencies: {
    sample: "Confirm no critical dependencies remain.",
    request: /^(?:confirm|verify|ensure|check) (?:that )?(?:there are )?no (?:open )?critical (?:deal )?dependencies(?: remain)?(?: for (?:this|the selected) deal)?$/
  }
};
function dealMissionGap(text, check) {
  const objective = text.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.?!]$/, "").replace(/^please /, "");
  if (dealChecks[check].request.test(objective)) return null;
  return "This check can only verify the selected deal condition. Use \u201C" + dealChecks[check].sample + "\u201D or describe the other outcome in a message so its evidence can be specified separately.";
}

// <stdin>
var MAX_ROWS = 100;
var MAX_DEPENDENCY_DEPTH = 16;
function pick(row, fields) {
  return Object.fromEntries(fields.flatMap((field) => row[field] === void 0 ? [] : [[field, row[field]]]));
}
var FINDING_FIELDS = [
  "id",
  "dealId",
  "workstreamId",
  "relatedRequestId",
  "statement",
  "severity",
  "materiality",
  "ownerPartyType",
  "ownerPartyId",
  "state",
  "createdAt",
  "updatedAt"
];
var RISK_FIELDS = [
  "id",
  "dealId",
  "workstreamId",
  "statement",
  "severity",
  "ownerPartyType",
  "ownerPartyId",
  "response",
  "state",
  "createdAt",
  "updatedAt"
];
function entityState(graph) {
  const result = /* @__PURE__ */ new Map();
  for (const [type, rows] of [
    ["pe_workstream", graph.workstreams],
    ["pe_request", graph.requests],
    ["pe_deliverable", graph.deliverables],
    ["pe_finding", graph.findings],
    ["pe_deal_risk", graph.dealRisks],
    ["pe_milestone", graph.milestones],
    ["pe_closing_condition", graph.closingConditions],
    ["pe_closing_item", graph.closingItems]
  ]) for (const row of rows) result.set(`${type}:${String(row.id)}`, String(row.state));
  return result;
}
function isoOrNull(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}
function entityMetadata(graph) {
  const metadata = /* @__PURE__ */ new Map();
  const add = (entityType, rows, dueFields = []) => {
    for (const row of rows) {
      const owner = typeof row.ownerPartyType === "string" && typeof row.ownerPartyId === "string" ? { partyType: row.ownerPartyType, partyId: row.ownerPartyId } : void 0;
      const dueAt = dueFields.map((field) => isoOrNull(row[field])).find((value) => value !== null) ?? null;
      metadata.set(`${entityType}:${String(row.id)}`, { state: typeof row.state === "string" ? row.state : null, dueAt, ...owner ? { owner } : {} });
    }
  };
  add("pe_workstream", graph.workstreams, ["dueAt", "targetAt"]);
  add("pe_request", graph.requests, ["dueAt"]);
  add("pe_deliverable", graph.deliverables, ["dueAt"]);
  add("pe_finding", graph.findings);
  add("pe_deal_risk", graph.dealRisks);
  add("pe_milestone", graph.milestones, ["targetAt"]);
  add("pe_closing_condition", graph.closingConditions);
  add("pe_closing_item", graph.closingItems);
  return metadata;
}
function dependencyRows(graph, includeResolved) {
  const states = entityState(graph);
  const metadata = entityMetadata(graph);
  const workByEntity = /* @__PURE__ */ new Map();
  for (const link of graph.workLinks) {
    const entityType = String(link.entityType);
    const entityId = String(link.entityId);
    const item = { workId: String(link.workId), entityType, entityId };
    const key = `${entityType}:${entityId}`;
    workByEntity.set(key, [...workByEntity.get(key) ?? [], item]);
  }
  const dependencies = graph.dependencies.map((row) => {
    const blocker = { entityType: String(row.blockerType), entityId: String(row.blockerId) };
    const blocked = { entityType: String(row.blockedType), entityId: String(row.blockedId) };
    const resolved = Boolean(row.removedAt) || isPositiveDependencyResolution(blocker.entityType, states.get(`${blocker.entityType}:${blocker.entityId}`) ?? "");
    const blockerMeta = metadata.get(`${blocker.entityType}:${blocker.entityId}`);
    const blockedMeta = metadata.get(`${blocked.entityType}:${blocked.entityId}`);
    const ownerRefs = [blockerMeta?.owner, blockedMeta?.owner].filter((owner) => owner !== void 0 && ["employee", "team", "location", "external_organization", "external_contact"].includes(owner.partyType)).map((owner) => ({ partyType: owner.partyType, partyId: owner.partyId }));
    const workRefs = [...workByEntity.get(`${blocker.entityType}:${blocker.entityId}`) ?? [], ...workByEntity.get(`${blocked.entityType}:${blocked.entityId}`) ?? []].filter((item, index, all) => all.findIndex((candidate) => candidate.workId === item.workId && candidate.entityType === item.entityType && candidate.entityId === item.entityId) === index).slice(0, MAX_ROWS);
    return {
      dependencyId: String(row.id),
      blocker,
      blocked,
      resolved,
      blockerState: blockerMeta?.state ?? null,
      blockedState: blockedMeta?.state ?? null,
      blockerDueAt: blockerMeta?.dueAt ?? null,
      blockedDueAt: blockedMeta?.dueAt ?? null,
      workRefs,
      ownerRefs
    };
  });
  const active = dependencies.filter((row) => !row.resolved);
  const outgoing = /* @__PURE__ */ new Map();
  for (const edge of active) {
    const key = `${edge.blocker.entityType}:${edge.blocker.entityId}`;
    outgoing.set(key, [...outgoing.get(key) ?? [], edge]);
  }
  const pathsFrom = (edge) => {
    const first = [edge.blocker, edge.blocked];
    const paths = [];
    const visit = (path, seen) => {
      const tail = path[path.length - 1];
      const key = `${tail.entityType}:${tail.entityId}`;
      if (path.length >= MAX_DEPENDENCY_DEPTH || tail.entityType === "pe_closing_condition" || tail.entityType === "pe_closing_item") {
        paths.push(path);
        return;
      }
      const next = outgoing.get(key)?.filter((candidate) => !seen.has(candidate.dependencyId)) ?? [];
      if (!next.length) {
        paths.push(path);
        return;
      }
      for (const candidate of next.slice(0, MAX_ROWS)) visit([...path, candidate.blocked], new Set(seen).add(candidate.dependencyId));
    };
    visit(first, /* @__PURE__ */ new Set([edge.dependencyId]));
    return paths.slice(0, MAX_ROWS);
  };
  return dependencies.filter((row) => includeResolved || !row.resolved).map((row) => ({ ...row, paths: row.resolved ? [] : pathsFrom(row) }));
}
function warningsForEntity(warnings, dealId, entityType, entityId, predicate) {
  const propositionId = `pe:v1:${dealId}:${entityType}:${entityId}:${predicate}`;
  return warnings.filter((warning) => warning.propositionId === propositionId).slice(0, MAX_ROWS);
}
function findings(graph, warnings = []) {
  return graph.findings.filter((row) => row.state === "open").map((row) => ({
    ...pick(row, FINDING_FIELDS),
    id: String(row.id),
    state: String(row.state),
    evidenceRefs: graph.evidenceLinks.filter((link) => link.entityType === "pe_finding" && link.entityId === row.id && !link.archivedAt).map((link) => String(link.evidenceVersionId ?? link.evidenceSourceId)).sort(),
    riskRefs: graph.findingRiskLinks.filter((link) => link.findingId === row.id).map((link) => String(link.dealRiskId)).sort(),
    epistemicWarnings: warningsForEntity(warnings, String(graph.deal.id), "pe_finding", String(row.id), "finding.current")
  }));
}
function risks(graph, warnings = []) {
  return graph.dealRisks.filter((row) => ["open", "mitigating"].includes(String(row.state))).map((row) => ({
    ...pick(row, RISK_FIELDS),
    id: String(row.id),
    state: String(row.state),
    evidenceRefs: graph.evidenceLinks.filter((link) => link.entityType === "pe_deal_risk" && link.entityId === row.id && !link.archivedAt).map((link) => String(link.evidenceVersionId ?? link.evidenceSourceId)).sort(),
    findingRefs: graph.findingRiskLinks.filter((link) => link.dealRiskId === row.id).map((link) => String(link.findingId)).sort(),
    epistemicWarnings: warningsForEntity(warnings, String(graph.deal.id), "pe_deal_risk", String(row.id), "deal_risk.current")
  }));
}
function filterRequest(request, graph, warnings = []) {
  if (request.intent === "deal_workstreams") {
    return graph.workstreams.filter((row) => (!request.states?.length || request.states.includes(String(row.state))) && (!request.owner || row.ownerPartyType === request.owner.partyType && row.ownerPartyId === request.owner.partyId));
  }
  if (request.intent === "open_requests") {
    return graph.requests.filter((row) => ["open", "acknowledged"].includes(String(row.state)) && (!request.workstreamId || row.workstreamId === request.workstreamId) && (request.dueState === void 0 || request.dueState === "any" || request.dueState === "overdue" === Boolean(row.overdue)) && (!request.requestedFrom || graph.dealParties.some((party) => party.id === row.requestedFromDealPartyId && party.partyType === request.requestedFrom.partyType && party.partyId === request.requestedFrom.partyId)));
  }
  if (request.intent === "open_findings") {
    return findings(graph, warnings).filter((row) => (!request.workstreamId || row.workstreamId === request.workstreamId) && (!request.severities?.length || request.severities.includes(row.severity)));
  }
  if (request.intent === "open_deal_risks") {
    return risks(graph, warnings).filter((row) => (!request.workstreamId || row.workstreamId === request.workstreamId) && (!request.severities?.length || request.severities.includes(row.severity)));
  }
  return [];
}
function canonical(value) {
  if (value === void 0) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const row = value;
  return `{${Object.keys(row).filter((key) => row[key] !== void 0).sort().map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
}
function atPath(value, path) {
  let current = value;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return void 0;
      current = current[segment];
    } else {
      if (!current || typeof current !== "object" || Array.isArray(current)) return void 0;
      current = current[segment];
    }
  }
  return current;
}
function partialMatch(actual, expected) {
  if (!expected || typeof expected !== "object") return canonical(actual) === canonical(expected);
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((item) => actual.some((candidate) => partialMatch(candidate, item)));
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  return Object.entries(expected).every(([key, value]) => partialMatch(actual[key], value));
}
function evaluateObjectiveAssertion(value, assertion) {
  const actual = atPath(value, assertion.path);
  let satisfied = false;
  switch (assertion.operator) {
    case "exists":
      satisfied = actual !== void 0 && actual !== null;
      break;
    case "not_exists":
      satisfied = actual === void 0 || actual === null;
      break;
    case "eq":
      satisfied = canonical(actual) === canonical(assertion.expected);
      break;
    case "not_eq":
      satisfied = canonical(actual) !== canonical(assertion.expected);
      break;
    case "gte":
      satisfied = typeof actual === "number" && typeof assertion.expected === "number" && actual >= assertion.expected;
      break;
    case "lte":
      satisfied = typeof actual === "number" && typeof assertion.expected === "number" && actual <= assertion.expected;
      break;
    case "contains":
      satisfied = typeof actual === "string" && typeof assertion.expected === "string" && actual.includes(assertion.expected);
      break;
    case "array_contains":
      satisfied = Array.isArray(actual) && actual.some((item) => partialMatch(item, assertion.expected));
      break;
  }
  return { satisfied, actual };
}
function dealCondition(statement, dealId, intent) {
  const assertion = intent === "closing_readiness" ? { path: ["eligible"], operator: "eq", expected: true } : { path: ["rows", 0], operator: "not_exists" };
  return {
    version: 1,
    statement,
    mode: "all",
    source: "explicit",
    criteria: [
      { kind: "no_open_execution" },
      { kind: "canonical_query", request: { intent, dealId }, assertion },
      { kind: "decision_evidence", minimumCount: 1, accepted: ["canonical_query", "business_effect", "matched_event", "delegation", "computer_run"] }
    ]
  };
}
export {
  assertTransition,
  dealChecks,
  dealCondition,
  dealMissionGap,
  dealQuestion,
  dependencyRows,
  evaluateObjectiveAssertion,
  filterRequest,
  isPositiveDependencyResolution,
  operationalQueryPresentation,
  transitionAllowed
};
