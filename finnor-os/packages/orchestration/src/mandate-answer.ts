import type { MandateRevision, StrategyProposal } from "../../shared-types/src/mission-ports";
import type { MandateQuestion } from "../../shared-types/src/mandate-question";
import { currentExchange } from "./reciprocal-delivery";
import { rankedInvestigations } from "./mission-allocation";
import { decimal, fixed } from "./mandate-intake";

export interface MandateEvent {
  revision: number;
  event: MandateRevision["event"];
  at: string;
  selected: number;
  assessmentChanged: boolean;
  decisionChanged: boolean;
  reason?: string | null;
}

export interface MandateBrief {
  current: MandateRevision;
  events: MandateEvent[]; // descending, no historical private text or amounts
  timezone: string;
  now: Date;
}

function calendar(zone: string) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
}

export function reportingZone(requested: string | undefined, fallback: string): string {
  try { return calendar(requested || fallback).resolvedOptions().timeZone; }
  catch { return requested ? reportingZone(undefined, fallback) : "UTC"; }
}

function recent({ events, now }: MandateBrief, zone: string) {
  // Subtract one calendar date, never 24 elapsed hours across DST.
  const local = calendar(zone);
  const date = new Date(local.format(now) + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - 1);
  const cutoff = date.toISOString().slice(0, 10);
  const rows = events.filter(e => Date.parse(e.at) <= +now);
  const changes = rows.filter(e => local.format(new Date(e.at)) >= cutoff);
  const prior = rows.at(changes.length);
  const window = "Since " + cutoff + " 00:00 " + zone + " through " + now.toISOString();
  const count = (event: MandateEvent["event"]) => changes.filter(e => e.event === event).length;
  const reads = count("read"), reviews = count("challenged");
  const before = prior ? " Previously " + prior.selected + " options selected at revision " + prior.revision + "."
    : rows.at(-1)?.revision === 1 ? " The mandate began in this window." : " Earlier history is incomplete.";
  return window + (changes.length ? " · " + reads + " recorded investigations, " + reviews + " portfolio reviews, " +
    changes.filter(e => e.assessmentChanged).length + " assessment changes and " + count("withdrawn") + " withdrawals."
    : " · No new mandate revisions.") + before +
    " These are recording dates. No separate dated cash or earnings change can be inferred.";
}

function money(r: MandateRevision, value: string | null) {
  if (value === null) return "unverified";
  const [whole, fraction] = value.split(".");
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "");
  return (r.mandate.reportingCurrency ?? "currency unresolved") + " " + grouped;
}

function interval(r: MandateRevision, range: MandateRevision["measures"]["netProfit"]) {
  if (!range) return "unverified";
  return money(r, range.lower) + (range.lower === range.upper ? "" : " to " + money(r, range.upper));
}

function earnings(r: MandateRevision) {
  const m = r.measures, b = r.mandate.basis;
  return "Attributable net profit " + interval(r, m.netProfit) + ". Cash collected " + interval(r, m.collectedCash) +
    ". Target " + money(r, r.mandate.intent.target) + ", remaining gap " + money(r, m.gap) + "." +
    (m.netProfit ? " Gross benefit " + interval(r,m.recognizedGrossBenefit) + ", incremental costs " + interval(r,m.incrementalCosts) +
      ". " + (b?.reportingEntityId ?? "Unresolved entity") + " · " + r.mandate.period?.startAt + " to " + r.mandate.period?.endAt +
      ". Finance assessment " + r.source!.assessment.id + "." : " No current independent finance assessment supports an earnings figure.") +
    " Incremental cash " + interval(r, m.incrementalCash ?? null) + "." +
    (m.netProfit && b?.baseline ? " Registered comparison " + b.baseline.comparatorProtocolRef.id +
      " against " + money(r, b.baseline.withoutProgramme) + " without the programme. Overlapping exposures are excluded from recognition." : "") +
    (m.programme ? " Bank record " + m.programme.sources.bank.id +
      ". Later refunds " + money(r, m.laterRefunds ?? null) + ". Cash change after lifecycle costs, lower bound " +
      money(r, m.lifecycleCashLower ?? null) + ". The gap uses the lower of the assessment and the corrected programme floor of " +
      money(r, m.programmeProfitLower ?? null) + "." : "") +
    (m.financialExceptions?.length ? " Finance exceptions remain open." : "") +
    (b?.commitments?.some(c => c.supply) && !m.obligationStatement?.treasury ?
      " Delivery and payment reconciliation remains open." : "");
}

function staffing(r: MandateRevision) {
  const check = r.organization?.groups.find(g => g.status === "checked" && g.vacancy);
  const v = check?.vacancy;
  if (!v) return "";
  return " The roster lists " + v.qualified + (v.qualified === 1 ? " available unit for " : " available units for ") +
    (v.qualified + 1) + (v.qualified ? " competing posts." : " post.") + " Cover post " + (v.post + 1) + " on " + r.proposals[v.index]!.lever +
    " before " + v.startBy + " and retest " + v.plan.map(i => r.proposals[i]!.lever).join(" + ") +
    ". That plan forecasts " + money(r, v.net) + " before the extra unit. The gain disappears at " +
    money(r, v.toTie) + " of extra cost. Upfront cash available after this plan is " + money(r, v.freeCash) +
    ". Confirm qualifications, availability and full switching cost. Check " + check.stepId + ".";
}

function compare(r: MandateRevision, p: StrategyProposal) {
  const a = p.allocation;
  const comparison = p.meter;
  const bill = comparison?.predictions.find(x => x.units === comparison.result?.units);
  const group = r.organization?.groups.find(g => g.keys.includes(p.key));
  const finding = group?.findings?.find(f => f.key === p.key);
  const alternatives = a?.alternative.map(i => r.proposals[i]?.lever).filter(Boolean);
  return p.lever + " · forecast " + money(r, p.projectedNet) +
    (p.estimate ? " (" + money(r,p.estimate.contribution) + " less " + money(r,p.estimate.incrementalCost) + ")" : "") +
    ", cash required " + money(r,p.cashRequired) + "." +
    (bill && comparison && p.projectedNet && !a?.alternativeCeiling ? " Separate bookings project " + money(r,bill.plan.singleNet) +
      ". Another " + money(r,decimal(fixed(p.projectedNet) - fixed(comparison.incumbent ?? "0"))) +
      " of added cost would erase the advantage over the incumbent. Recheck rights before " + p.expiresAt + "." : "") +
    (a?.ceiling || a?.alternativeCeiling ?
      " Search stopped early. The selected forecast is " + money(r,r.stress?.contribution ?? null) +
      (a.ceiling ? " with an upper bound of " + money(r,a.ceiling) : "") + ". Without this option, " +
      (alternatives?.join(", ") || "hold") + " gives " + money(r, a.alternativeNet) +
      (a.alternativeCeiling ? " with an upper bound of " + money(r,a.alternativeCeiling) : "") + "." +
      (a.latestStartAt ? " Start before " + a.latestStartAt + "." : "")
      : a ? " Losing this option costs an estimated " + money(r, a.foregoneNet) + " after substitution. Best remaining plan " +
      (alternatives?.join(", ") || "hold") + " at " + money(r, a.alternativeNet) + "." +
      (a.latestStartAt ? " Start before " + a.latestStartAt + "." : "") : "") +
    (a?.commonLoss && a.commonLoss !== a.foregoneNet ? " Withdrawing the shared evidence behind " +
      a.sharedEstimates + " estimates puts " + money(r,a.commonLoss) + " at risk." : "") +
    (a?.placement?.length ? " Matched roster positions " + a.placement.map(i => i + 1).join(", ") + ". No reservation." : "") +
    (finding?.switchBps != null ? " If only this quote changes, matching the substitute requires " +
      finding.switchBps / 100 + "% of gross benefit." : "") +
    (finding?.downside != null ? " With no benefit this quote contributes " + money(r, finding.downside) + "." : "") +
    (group?.exposedNet !== undefined && group.substituteNet !== undefined ?
      " Losing this group's evidence puts " + money(r,group.exposedNet) + " at risk and leaves a forecast of " +
      money(r,group.substituteNet) + " after replacement." : "") +
    " Source " + p.source + ". " + (p.key.startsWith("capacity/") && r.capacity?.flexibility
      ? p.experiment : finding?.nextEvidence ?? p.experiment);
}

function decision(r: MandateRevision, p: StrategyProposal | undefined) {
  const c = r.capacity;
  const contact = c && c.expected !== null && c.choice !== "hold" ? c.rationale + " Forecast with the test " + money(r,c.expected) + ", fallback " +
    money(r,c.fallback) + ". Difference " + money(r, decimal(fixed(c.expected) - fixed(c.fallback))) + ". Source " + c.source + "." : "";
  if (r.next.kind === "complete") return "The current assessment meets the target. No further decision is scheduled.";
  if (r.next.kind === "cancelled") return "This objective was cancelled. Check any outstanding commitments separately.";
  if (r.next.kind === "paused") return "This objective is paused. " + r.next.reason;
  if (c?.choice === "permission" && (!p || p.key === "capacity/schedule")) return "Pending decision · " + contact;
  if (p) return "Decision for review · " + compare(r,p) +
    (r.stress ? " Without the largest exposure the forecast gap is " + money(r, r.stress.remaining) + "." : "") +
    staffing(r) + " This comparison grants no execution rights.";
  return (contact || "No funded decision is established. " + (r.bindingConstraint ?? r.unknowns[0] ?? r.next.reason) + ".") + staffing(r);
}

function challenge(r: MandateRevision, question: string, selected: StrategyProposal[]) {
  const matches = [...question.matchAll(/(?:\b(usd|cad|aud|eur|gbp|nzd|hkd|sgd|inr|jpy|chf)\s*|([$€£]))?(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,12})?)(?![\d,]|\.\d)\s*(thousand|million|billion|trillion|bn|k|m|b|t)?\b/gi)];
  if (matches.length !== 1 || /%|\d[.,]\d{13,}/.test(question))
    return "Identify a single amount and its currency to trace it. " + earnings(r);
  const [, code, symbol, raw, scale] = matches[0]!;
  const currency = code?.toUpperCase() ?? (symbol === "€" ? "EUR" : symbol === "£" ? "GBP" : undefined);
  if ((currency && currency !== r.mandate.reportingCurrency) ||
      (symbol === "$" && !["USD","CAD","AUD","NZD","HKD","SGD"].includes(r.mandate.reportingCurrency ?? "")))
    return "The requested currency differs from the mandate or is unresolved.";
  const units: Record<string,bigint> = { k: 1000n, thousand: 1000n, million: 1000000n, m: 1000000n, bn: 1000000000n,
    b: 1000000000n, billion: 1000000000n, t: 1000000000000n, trillion: 1000000000000n };
  const n = fixed(raw!.replaceAll(",", "")) * (units[scale?.toLowerCase() ?? ""] ?? 1n);
  const equal = (v?: string | null) => !!v && fixed(v) === n;
  const labels: string[] = [];
  if (equal(r.mandate.intent.target)) labels.push("Original target from instruction " + r.mandate.instructionId);
  if (equal(r.measures.gap)) labels.push(r.measures.netProfit ? "Gap after subtracting the lower bound, floored at zero" :
    "Gap before any independently verified credit");
  for (const [key, label] of [["netProfit","attributed profit"],["incrementalCosts","incremental costs"],
    ["collectedCash","cash collected"],["recognizedGrossBenefit","gross benefit"]] as const) {
    const value = r.measures[key];
    if (equal(value?.lower) || equal(value?.upper)) labels.push("Current " + label + " boundary");
  }
  for (const p of selected) {
    if ([p.projectedNet,p.cashRequired,p.estimate?.contribution,p.estimate?.incrementalCost,p.allocation?.foregoneNet].some(equal))
      labels.push(compare(r,p));
  }
  if (r.capacity && [r.capacity.fallback, r.capacity.expected].some(equal)) labels.push(r.capacity.rationale + " Source " + r.capacity.source);
  return (labels.length ? labels.slice(0,3).join(". ") + "." + (labels.length > 1 ? " Several figures match." : "")
    : "No current figure supports that amount.") + " " + earnings(r);
}

/** All answers are views over the same fresh read. A proposal is a hypothesis,
 * a review is work done, and only the finance owner supplies earned amounts. */
export function answerMandate(brief: MandateBrief, topic: MandateQuestion, question: string, askedAt?: number, zone?: string) {
  const { current: r, events } = brief;
  const read = r.decisionRead, signal = r.research[0];
  const d = r.evidenceDuties?.find(x => x.missing === r.bindingConstraint) ?? r.evidenceDuties?.[0];
  const block = r.bindingConstraint ?? d?.missing ?? r.next.reason;
  const next = " Next · " + r.next.reason + (r.next.dueAt ? " Due " + r.next.dueAt + "." : "");
  const visible = events.filter(e => Date.parse(e.at) <= +brief.now);
  const latest = visible.find(e => e.decisionChanged || e.event === "withdrawn");
  const reason = visible.find(e => e.reason);
  const change = (reason ? " " + reason.reason + " at revision " + reason.revision + "." : "") +
    (latest ? " " + (latest.event === "withdrawn" ? "Evidence withdrawn" : "Selection changed") +
      " at revision " + latest.revision + " on " + latest.at + "." : "");
  const selected = rankedInvestigations(r.proposals, r.selected, brief.now);
  const metered = r.proposals.find(p => p.meter && p.key === read?.proposalKey);
  const meter = metered?.meter;
  const ruledOut = meter?.result?.status === "consistent" && meter.predictions.some(x => x.units !== meter.result?.units);
  const p = selected[0] ?? metered ?? r.proposals[0];
  const delivery = selected.find(option => option.deliveryTest);
  const finding = delivery?.deliveryTest && r.method ?
    "The original encoding lost on at least half the pilot. A reversible " +
    delivery.deliveryTest.program.length + "-pass filter cleared two local checks against the cheaper of plain and compressed delivery." +
    " Estimated net savings under the supplied tariff are " + money(r, delivery.projectedNet) +
    ". Receiver support, full operating costs and realized earnings remain unverified. Source " +
    delivery.deliveryTest.sourceVersion + ". " : "";
  const named = topic === "decisions" ? r.proposals.filter(proposal => {
    const name = proposal.lever.trim().toLowerCase();
    return name.length > 2 && question.toLowerCase().includes(name);
  }) : [];
  const inquiry=r.proposals.find(option=>option.key.startsWith("contrast/"));
  const answer = () => {
    if (inquiry && r.method && (topic==="inventions" || topic==="discovery"))
      return r.method.content.split("\n").slice(0,2).join(" ")+" "+inquiry.experiment+
        (r.selected.includes(inquiry.key) ? " Included in review." : " No operating change selected.")+
        " Independent custody, adoption and profit remain unverified. Reference "+r.method.digest+"."+next;
    switch (topic) {
      case "clarify": return "Which part of this objective should I trace first? I can check a decision, a blocker or an amount.";
      case "summary": {
        const lead = selected[0];
        const status = ["complete","cancelled","paused"].includes(r.next.kind);
        const focus = status || !lead || r.capacity?.choice === "permission" ? decision(r,lead)
          : "First review · " + lead.lever +
            (lead.allocation?.ceiling || lead.allocation?.alternativeCeiling ? ". Search incomplete"
              : lead.allocation ? ". Estimated value at stake after substitution " + money(r,lead.allocation.foregoneNet) : "") +
            (lead.allocation?.latestStartAt ? ". Start before " + lead.allocation.latestStartAt : "") + ".";
        return (r.policy?.frozen.length ? "Frozen · " + r.policy.frozen.join(", ") + ". " : "") +
          "Attributable profit " + interval(r,r.measures.netProfit) + ". Cash collected " + interval(r,r.measures.collectedCash) +
          ". Gap " + money(r,r.measures.gap) + ". " + focus +
          (lead && !status && d ? " Still unresolved · " + d.missing + "." : "") + change + (status ? "" : next);
      }
      case "earnings": return earnings(r);
      case "challenge": return challenge(r, question, selected);
      case "since": return recent(brief, reportingZone(zone, brief.timezone));
      case "decisions": {
        if (named.length > 1) return "More than one option matches. Ask about one alternative or its exact amount.";
        const option = named[0];
        if (option && !selected.includes(option)) {
          return option.lever + " was not selected. " +
            (option.objections.length ? "Objections · " + option.objections.join(". ") + ". " :
              "The record does not establish an independent disproof. ") + "Source " + option.source + ". " +
            decision(r, selected[0]) + change;
        }
        return decision(r,option ?? selected[0]) + change + next;
      }
      case "blockers": return "Main constraint · " + block + "." + staffing(r) + " " +
        (d ? "Check " + d.missing + " against " + d.source.replaceAll("_", " ") + " by " + d.expiresAt + ". Owner " + d.ownerId + "." : "") +
        (r.policy?.frozen.length ? " Restricted · " + r.policy.frozen.join(", ") + "." : "") +
        (r.unknowns.length > 1 ? " Also unresolved · " + r.unknowns.filter(x => x !== d?.missing).slice(0,2).join(", ") + "." : "") + next;
      case "discovery": return finding + (read ? read.observed + " Source " + read.executionId + ". " : "") +
        (read?.pricing ? "Break-even requires " + read.pricing.breakEvenRealizationBps / 100 + "% of estimated uplift. " + read.pricing.nextEvidence + " " : "") +
        (meter ? "Tested " + meter.formulas + " rules against " + meter.bills + " prior invoices. " +
          (meter.result?.status === "consistent" ? "The matching quantity supports a comparison only. " : "") :
          signal?.topics.length ? "Related prior evidence on " + signal.topics.join(", ") + " appears in version " + signal.versionId + ". " :
          r.mandate.root ? "No matching prior evidence surfaced in scoped recall. " : "A business subject is needed to search prior evidence. ") +
        "What the organization already knew is unverified." + change;
      case "inventions": {
        const exchange = currentExchange(r.proposals, brief.now);
        if (exchange) {
          const d = exchange.directPayment, risk = exchange.diligence;
          if (exchange.releases) return finding + (exchange.releases.some(v=>v.at)
            ? "Review separate exchanges with " + exchange.releases.length + " suppliers starting " + exchange.at +
              ". Secure every agreement before dispatch. Require custody of every invoice before the first release."
            : "Review a single release across " + exchange.releases.length +
              " suppliers on " + exchange.at + ". Each must accept its own payment and inspection terms before any release.") +
            " Combined cash required " + money(r,exchange.cash) + ". Conditional net " + money(r,exchange.conditionalNet) +
            " versus " + money(r,exchange.versus) + ". No approval or performance established. If any party declines, keep the funded option." + next;
          const route = d ? "Buyers would pay " + money(r,d.total) + " directly to " + exchange.party +
            " against inspected orders " + d.legs.map(l => l.order).join(", ") + " with discounts of " + money(r,d.discount) +
            ". Require payment at release on " + exchange.at + ". We would still owe " + money(r,d.ownPayment) + " on that debit."
            : "Apply " + money(r, exchange.offset) + " from " + exchange.orders.join(", ") +
              " only against simultaneous release for " + exchange.batch + ".";
          const boundary = exchange.stage === "check" ? " Unpriced ceiling only. Spend nothing."
            : exchange.substitutes ? " An alternative set can replace a blocked claim before agreement. Choose only one set." : "";
          return finding + "Test a simultaneous exchange on " + exchange.term + ". " + route +
            " Conditional net " + money(r, exchange.conditionalNet) + " versus " + money(r, exchange.versus) +
            (risk ? ". If rejected, " + money(r,risk.onFailure) + ". Weighted estimate " + money(r,risk.expectedNet) : "") +
            "." + boundary + " Terms and permission remain unverified." + next;
        }
        return finding + (r.method ? "Draft " + r.method.file + " v" + r.method.version + " · " + r.method.digest :
        "No current invention artifact") + ". Constraint · " + block + ". " +
        (p ? "Hypothesis · " + p.lever + ". Test · " + p.experiment + " Source " + p.source + "." : "No recorded test design.") +
        " No replicated result is established.";
      }
      case "competition": return "No validated competitor forecast, odds or response time is recorded." +
        (p?.activity === "pricing" ? " A rival matching our offer is a hypothesis. Check dated competing quotes before relying on the price uplift."
          : " Compare dated offers before and after the proposed change against unaffected customers.");
      case "refuted": return ruledOut
        ? "The reading on " + meter.ticket + " ruled out the other predicted quantities. " +
          "The remaining forecast still needs verification. Source " + meter.result!.executionId + "."
        : meter?.result?.status === "refuted"
        ? "The reading of " + meter.result.units + " units on " + meter.ticket +
          " ruled out all current billing rules. The proposed switch was withheld. Source " + meter.result.executionId + "."
        : "No strategy has been independently disproved by this record." +
        (r.incident ? " Reassessment triggered by " + r.incident.reason.replaceAll("_"," ") + " at step " + r.incident.stepId + "." : "") +
        change + (p?.objections.length ? " " + p.lever + " remains unproven · " + p.objections.join(". ") + "." : "");
      case "capability": return "No measured tenfold improvement is supported. Limiting evidence · " + block + "." + staffing(r) + " " +
        (r.organization ? r.organization.groups.filter(g => g.status === "checked").length + " of " + r.organization.groups.length +
          " review groups have results. " + r.organization.reason + " " : "") +
        (r.lesson?.recommendation ?? read?.pricing?.nextEvidence ?? r.next.reason) +
        " Compare independently accepted outcomes at matched labor, cost and time before scaling.";
    }
  };
  return answer() + "\n\n" + (askedAt && askedAt !== r.revision ? "Answer updated from revision " + askedAt + ". " : "") +
    "Mandate revision " + r.revision + " · checked " + brief.now.toISOString() + ".";
}
