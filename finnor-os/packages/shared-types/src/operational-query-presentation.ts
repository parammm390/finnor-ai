import type { OperationalQueryIntent, OperationalQueryResult } from "./operational-queries";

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
  if (result.intent === "reviewed_analysis_v1" && Array.isArray(result.data.rows)) {
    const policy = result.data.policy;
    if (policy) {
      const root = policy.nodes[0]!;
      const digits = new Intl.NumberFormat("en-US", {style:"currency", currency:policy.currency})
        .resolvedOptions().maximumFractionDigits ?? 2;
      // Every root expectation has denominator 10,000. Keep the smallest
      // decisive difference, even if it is a fraction of one minor unit.
      const money = (value:bigint|number|string, divisor=1) => {
        const n=BigInt(value), d=BigInt(divisor);
        const scale = 10n ** BigInt(digits);
        const abs=n<0n?-n:n;
        const whole=abs/(d*scale);
        const rem=abs%(d*scale);
        const decimals=(rem*10000n/d).toString().padStart(digits+4,"0");
        const fraction=(decimals.slice(0,digits)+decimals.slice(digits).replace(/0+$/,""));
        return (rem*10000n%d===0n?"":"≈ ")+(n<0n?"−":"")+policy.currency+" "+whole.toLocaleString("en-US")+(fraction?"."+fraction:"");
      };
      const expected=(x:string)=>money(x,10000);
      const name=(x:typeof policy.now)=>x.kind==="TEST"?"test "+x.id:x.id??"stand aside";
      const advantage=BigInt(root.score)-BigInt(policy.now.score);
      summary=root.kind==="TEST"?"Evaluate "+root.id+" first for "+money(root.costMinor)+"."
        :root.kind==="ACT"?"Prefer "+root.id+" now. No eligible test improves expected net value."
        :"Stand aside. No feasible strategy improves on preserving cash.";
      summary+=" Expected net value after all listed costs is "+expected(root.score)+".";
      if(advantage>0n)summary+=" That adds "+money(advantage,10000)+" over the best immediate choice ("+name(policy.now)+").";
      summary+=" Worst modeled outcome is "+money(policy.downside.netMinor)+" in "+policy.downside.state+
        ". Loss probability is "+policy.lossBps/100+"%.";
      facts.push({label:"Immediate alternative",value:name(policy.now)+" at "+expected(policy.now.score)},
        {label:"Liquidity check",value:"Peak outlay "+money(policy.peakMinor)+" within "+money(policy.cashLimitMinor)+
          ". Required minimum net outcome "+money(policy.floorMinor)},
        {label:"At most one test",value:name(policy.oneTest)+" at "+expected(policy.oneTest.score)+
          ". Adaptive follow-up adds "+money(BigInt(root.score)-BigInt(policy.oneTest.score),10000)});
      const byPath=new Map(policy.nodes.map(n=>[n.path,n]));
      const label=(path:string)=>[...path].map((side,i)=>byPath.get(path.slice(0,i))!.id+(side==="Y"?" yes":" no")).join(" then ");
      for(const node of policy.nodes){
        const condition=node.path?"If "+label(node.path):"First decision";
        let value=node.day+" · "+(node.kind==="TEST"?"test "+node.id+" for "+money(node.costMinor):
          node.kind==="ACT"?"prefer "+node.id+" with outlay "+money(node.costMinor):"stop and preserve remaining cash");
        if(node.gain!==undefined) value+=". Adds "+money(node.gain,node.weightBps)+" over "+(node.fallback??"standing aside");
        else if(node.kind==="TEST")value+=". No immediate fallback satisfies the downside floor after fees";
        if(node.path)value+=". Path probability "+node.weightBps/100+"%. Conditional net "+money(node.score,node.weightBps);
        facts.push({label:condition,value});
        // Keep the opening answer usable even for a full depth-four tree.
        if(node.path && (node.path.length===1 || policy.nodes.length<=7)) {
          const action=node.kind==="TEST"?"evaluate "+node.id+" for "+money(node.costMinor):node.kind==="ACT"?"prefer "+node.id:"stop";
          summary+=" "+condition+", "+action+" on "+node.day+".";
        }
      }
      if(policy.nodes.length>7)summary+=" See the decision paths for later outcomes.";
      if(policy.rival){
        const r=policy.reversal;
        const rival=name(policy.rival)+" at "+expected(policy.rival.score);
        const why=r?"Moving "+r.shiftBps/100+" percentage points to "+r.to+" from "+
          r.from.map(s=>s.id+" ("+s.bps/100+" points)").join(", ")+" makes that fixed alternative strictly better"
          :"Reweighting these scenarios alone cannot put that fixed alternative ahead";
        facts.push({label:"Best different first move",value:rival},{label:"Forecast sensitivity",value:why});
        summary+=" Next best first move is "+rival+". "+why+".";
      }
      const reasons={RESERVED:"reserved decision",EXPIRED:"outside the eligible dates",CASH:"exceeds available cash or approval limit",
        DOWNSIDE:"breaches the loss limit",NO_INFORMATION:"does not distinguish any scenarios",NO_SAFE_BRANCH:"at least one outcome has no feasible continuation"};
      if(policy.blocked.length)facts.push({label:"Excluded first moves",value:policy.blocked.map(s=>s.id+" ("+reasons[s.reason]+")").join(", ")});
      facts.push({label:"Further research",value:"Even free, immediate, perfect information can add at most "+
        money(BigInt(policy.perfectScore)-BigInt(root.score),10000)+" under this forecast"});
      if(policy.blocked.length && root.kind==="ABSTAIN")summary+=" Excluded choices include "+
         policy.blocked.slice(0,2).map(b=>b.id+" ("+reasons[b.reason]+")").join(", ")+".";
      summary+=" Peak outlay is "+money(policy.peakMinor)+". Projections only. No test or purchase was authorized or executed. Verified cash and attributable profit remain unknown.";
      return {summary,facts};
    }
    const d = result.data.decision;
    if (d) {
      const format = new Intl.NumberFormat("en-US", { style:"currency", currency:d.currency, currencyDisplay:"code" });
      const scale = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2);
      const money = (minor:string,denominator=1) => format.format(Number(minor) / denominator / scale);
      const plan = (p:typeof d.bestNow) => (p.selected.join(" + ") || "No allocation") +
        (p.usesBackup ? " with backup" : "") + " at " + money(p.netMinor);
      summary = ({ACT:"Prefer the current option.", ABSTAIN:"Keep capacity free.", TEST:"Testing has the higher expected value.",
        REQUEST_AUTHORITY:"Request permission before contacting the counterparty."})[d.recommendation];
      facts.push({ label:"Best now", value:plan(d.bestNow) });
      if (d.outlayMinor !== undefined) facts.push({label:"Cash required now", value:money(d.outlayMinor)});
      if (d.contingency) {
        const c = d.contingency;
        facts.push({label:"Scheduling cushion",value:c.slackDays+" day(s) beyond the minimum"},
          {label:"If the winner is lost",value:plan(c.fallback)+". Net value at risk "+money(c.lostMinor)});
      }
      if (d.allocation) {
        const a = d.allocation, x = a.expansion;
        if (a.protected) facts.push({label:"Kept free",value:a.protected.units+" units of "+a.protected.id+" excluded from every mix"});
        facts.push({label:(a.protected?"Additional capacity remaining on ":"Capacity remaining on ")+a.day, value:a.remaining.map(r=>r.id+" "+r.units).join(", ")});
        if (a.runnerUp) facts.push({label:"Next feasible mix",value:plan(a.runnerUp)});
        facts.push({label:"One-limit sensitivity",value:x?
          "With "+x.extra+(x.extra===1?" more unit of ":" more units of ")+x.resource+", "+plan(x.proposal)+". Improvement requires an all-in fee below "+
          money(x.upsideBeforeFeeMinor)+" and a fresh cash and authority check":
          "Relaxing any one resource limit alone cannot improve net value"});
      }
      if (d.window) facts.push({ label:"Common window", value:d.window.from+" through "+d.window.through });
      if (d.strongestRejected) {
        const r = d.strongestRejected;
        const reason = {RESERVED:"it requires a reserved decision",SPEND_LIMIT:"it exceeds available cash or the approval limit",NO_COMMON_WINDOW:"the prerequisites never coincide", INSUFFICIENT_DURATION:"the overlap is too short",
          DOMINATED:"its net value does not beat the selected option"}[r.reason];
        facts.push({label:"Strongest rejected option", value:r.id+" at "+money(r.netMinor)+" because "+reason});
        if (r.reason === "NO_COMMON_WINDOW" || r.reason === "INSUFFICIENT_DURATION") facts.push({label:"Timing constraint",
          value:"The last prerequisite starts "+r.latestStart+". The first expires "+r.earliestEnd+". "+r.requiredDays+" day(s) required"});
      }
      if (d.testBlocked) facts.push({ label:"Test excluded", value:{
        RESERVED:"The test is a reserved decision", OUTSIDE_PERIOD:"The alternative date falls outside the mandate",
        FALLBACK_AT_RISK:"The test would put the fallback beyond the spending limit"}[d.testBlocked] });
      if (d.test) {
        const test = d.test;
        const threshold = test.breakEven ? Number(test.breakEven.numerator)/Number(test.breakEven.denominator) : null;
        const moved = test.breakEven ? " with "+test.orderId+" moved to "+test.alternativeDay : "";
        facts.push({label:"Signal", value: (test.probabilityBps/100)+"% acceptance for a discount of "+
            money(String(test.discountMinor))+". Test fee "+money(String(test.costMinor))},
          {label:"Break-even acceptance", value:threshold===null || threshold>1 ? "No profitable probability" : (threshold*100).toFixed(2)+"%"},
          {label:"If accepted",value:plan(test.accepted)+moved}, {label:"If declined",value:plan(test.declined)},
          {label:"Test after costs", value:money(test.expectedMinor.numerator, test.expectedMinor.denominator)},
          {label:"Change from acting now", value:money(test.improvementMinor.numerator, test.improvementMinor.denominator)});
      }
      summary += facts.slice(2).map(row => " "+row.label+" — "+row.value+".").join("");
      summary += " Projections only. No action was taken. Verified cash and attributable profit remain unknown.";
      return { summary, facts };
    }
    const basis = result.data.basis === "INFERRED_FROM_EXAMPLES" ? "Inferred from worked examples" : "Calculated from the selected records";
    summary = basis + ". " + result.data.matched + " of " + result.data.examined + " records matched.";
    for (const row of result.data.rows) facts.push({ label: row.group, value: row.denominator === 1
      ? row.numerator : row.numerator + " / " + row.denominator });
    summary += facts.slice(2, 10).map(row => " " + row.label + " = " + row.value + ".").join("");
    if (result.data.rows.length > 8) summary += " See the query result for all groups.";
    return { summary, facts };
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
    const listedBlockers = `${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? `; and ${reasons.length - 3} more` : ""}`;
    summary = result.eligible
      ? "The deal is currently eligible to close under the verified controls."
      : reasons.length > 0
        ? `The deal is not ready to close. Recorded blockers: ${listedBlockers}${/[.!?]$/.test(listedBlockers) ? "" : "."}`
        : "The deal is not ready to close. The readiness record has no named closing blocker; inspect its status, dependencies, and evidence coverage.";
    summary += " This readiness check covers conditions required for closing; optional open conditions are not included.";
  } else if (result.intent === "deal_context" && result.deal) {
    summary = [result.deal.name, result.deal.status].filter((value): value is string => typeof value === "string").join(" — ") || summary;
  } else if (result.intent === "critical_dependencies") {
    const label = (ref: { entityType: string; entityId: string }, state: string | null) =>
      `${ref.entityType.replace(/^pe_/, "").replaceAll("_", " ")} ${ref.entityId}${state ? ` (${state.replaceAll("_", " ")})` : ""}`;
    const dependencies = result.rows.slice(0, 5).map(row =>
      `• ${label(row.blocker, row.blockerState)} ${row.resolved ? "previously blocked" : "blocks"} ${label(row.blocked, row.blockedState)}`
      + `\n  Related owners · ${row.ownerRefs?.map(owner => owner.partyType + " " + owner.partyId).join(", ") || "None recorded"}`
      + `\n  Source · ${row.dependencyId ? "Dependency " + row.dependencyId : "Dependency reference missing"}`);
    if (dependencies.length) summary += "\n" + dependencies.join("\n");
    else if (result.status === "ok" && !result.truncated && !result.page?.hasMore) summary = "No unresolved critical dependencies were recorded for this deal.";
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
    const labels = result.rows.slice(0, 5).flatMap(row => {
      const label = [row.name, row.statement, row.requestText].find(value => typeof value === "string" && value.trim());
      return typeof label === "string" ? [label.trim().slice(0, 250)] : [];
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
