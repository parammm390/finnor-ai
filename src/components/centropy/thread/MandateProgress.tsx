import { OfferBuilder } from "./OfferBuilder"
import type { VentureReview } from "../../../../finnor-os/packages/shared-types/src/venture-discovery"
import type { FulfillmentReview } from "../../../../finnor-os/packages/shared-types/src/fulfillment-discovery"
import type { WorkAggregateView } from "../product/contracts"

export function MandateProgress({ value, compact = false }: { value: NonNullable<WorkAggregateView["mandateProgress"]>; compact?: boolean }) {
  const { mandate, measures, next, unknowns, capacity, policy, decisionRead, fulfillment } = value
  const money = (n: string | null) => {
    if (n === null) return "Unavailable"
    const [whole, fraction] = n.split(".")
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "")
    return [mandate.reportingCurrency, grouped].filter(Boolean).join(" ")
  }
  const interval = (v: typeof measures.netProfit) => !v || v.lower === v.upper ? money(v?.lower ?? null) : money(v.lower) + " to " + money(v.upper)
  return <details className="ct-mandate" open={!compact}>
    <summary>Verified net profit · {interval(measures.netProfit)}
      {compact && <small> · Gap {money(measures.gap)}{policy?.frozen.length ? " · Restrictions in force" : ""}</small>}
      {compact && value.venture && <small> · Market research ({value.venture.leads.length})</small>}
      {compact && fulfillment && <small> · {fulfillment.status === "candidate" ? "Order plan to review" : "Order search"}</small>}
    </summary>
    {compact && <p>{mandate.wording}</p>}
    {policy && policy.epoch > 1 && <section aria-label="Current instructions">
      <strong>Owner instructions · revision {policy.epoch}</strong>
      <p>{policy.instruction}</p>
      {policy.frozen.length > 0 && <p>Frozen · {policy.frozen.map(a => a === "other" ? "Unclear scope requires review" : a).join(", ")}</p>}
    </section>}
    {decisionRead && <p>Completed {decisionRead.activity} investigation · {decisionRead.observed}</p>}
    {decisionRead?.pricing && <p>Pricing breaks even if at least {decisionRead.pricing.breakEvenRealizationBps / 100}% of the estimated uplift survives.
      Without an uplift the estimated result is {money(decisionRead.pricing.downsideIfNoUplift)}. {decisionRead.pricing.nextEvidence}</p>}
    {value.venture && <VentureDiscovery review={value.venture} />}
    {policy && policy.frozen.length === 0 && mandate.basis?.reservedDecisions?.length === 0 &&
      !["complete", "cancelled", "paused"].includes(next.kind) &&
      <OfferBuilder key={[mandate.tenantId, value.ownerId, mandate.workId, value.generation].join("/")} />}
    {fulfillment && <OrderDiscovery review={fulfillment} />}
    {capacity && <section aria-label="Capacity decision">
      <strong>{({ act: "Keep the fallback", test: "Test the alternate day", permission: "Contact permission needed", hold: "Capacity decision on hold" })[capacity.choice]}</strong>
      <p>{capacity.rationale}</p>
      <dl>
        <dt>Fallback contribution</dt><dd>{money(capacity.fallback)}{capacity.usesBackup && " with backup"}</dd>
        <dt>Expected after test cost</dt><dd>{money(capacity.expected)}</dd>
        <dt>Before test cost if accepted</dt><dd>{money(capacity.ifAccepted)}</dd>
        <dt>Before test cost if declined</dt><dd>{money(capacity.ifRejected)}</dd>
      </dl>
      <small>Estimates from {capacity.source}. No buyer contact or sale recorded by this comparison.</small>
    </section>}
    <dl>
      <dt>Target</dt><dd>{money(mandate.intent.target)}{mandate.intent.multiple && " · " + mandate.intent.multiple + "×"}</dd>
      <dt>Metric</dt><dd>{mandate.intent.metric.replaceAll("_", " ")}</dd>
      <dt>Gap to target</dt><dd>{money(measures.gap)}</dd>
      {value.selected.length > 0 && <><dt>Gap if the selected plan succeeds</dt><dd>{money(value.uncovered)}</dd></>}
      <dt>Operating profit</dt><dd>{interval(measures.verifiedOperatingProfit)}</dd>
      <dt>Cash collected</dt><dd>{interval(measures.collectedCash)}</dd>
      <dt>Owner distributions</dt><dd>{interval(measures.ownerDistributions)}</dd>
      <dt>Recognized gross benefit</dt><dd>{interval(measures.recognizedGrossBenefit)}</dd>
      <dt>Incremental costs</dt><dd>{interval(measures.incrementalCosts)}</dd>
      <dt>Postings</dt><dd>{interval(measures.postings)}</dd>
      <dt>Projected</dt><dd>{interval(measures.projected)}</dd>
      <dt>Reporting perimeter</dt><dd>{mandate.basis?.perimeter ?? "Unresolved"}</dd>
      <dt>Reporting entity</dt><dd>{mandate.basis?.reportingEntityId ?? "Unresolved"}</dd>
      <dt>Accounting basis</dt><dd>{mandate.basis?.accountingBasis ?? "Unresolved"}</dd>
      <dt>Without programme</dt><dd>{money(mandate.basis?.baseline?.withoutProgramme ?? null)}</dd>
      <dt>Incremental cost policy</dt><dd>{mandate.basis?.incrementalCosts ?? "Unresolved"}</dd>
      <dt>Available cash</dt><dd>{money(mandate.basis?.availableCash ?? null)}</dd>
      <dt>Liquidity floor</dt><dd>{money(mandate.basis?.liquidityFloor ?? null)}</dd>
      <dt>Funding cap</dt><dd>{money(mandate.basis?.fundingCap ?? null)}</dd>
      <dt>Approval limit</dt><dd>{money(mandate.basis?.approvalLimit ?? null)}</dd>
      <dt>Period starts</dt><dd>{mandate.period?.startAt ?? "Unresolved"}</dd>
      <dt>Period ends</dt><dd>{mandate.period?.endAt ?? "Unresolved"}</dd>
      <dt>Revision recorded</dt><dd>{value.observedAt}</dd>
      <dt>Duty owner</dt><dd>{next.ownerId ?? value.ownerId}</dd>
      {next.expiresAt && <><dt>Duty expires</dt><dd>{next.expiresAt}</dd></>}
      <dt>Next review</dt><dd>{next.dueAt ?? "None scheduled"}</dd>
      <dt>Controller deadline</dt><dd>{mandate.grant.controllerDeadline}</dd>
    </dl>
    {mandate.basis?.reservedDecisions?.length ? <p>Reserved decisions · {mandate.basis.reservedDecisions.join(", ")}</p> : null}
    {mandate.basis?.commitments?.map((c, i) => <p key={i}>{c.obligation} · {money(c.amount)} due {c.dueAt}</p>)}
    <p>{next.reason}</p>
    {value.pending.length > 0 && <details>
      <summary>Outstanding duties · {value.pending.length}</summary>
      {value.pending.map((duty, i) => <p key={i}>{duty.reason}{duty.dueAt && " Due " + duty.dueAt}
        {duty.ownerId && " · Owner " + duty.ownerId}{duty.expiresAt && " · Expires " + duty.expiresAt}</p>)}
    </details>}
    {value.bindingConstraint && <p>Binding constraint · {value.bindingConstraint}</p>}
    {value.stress && value.selected.length > 0 && <p>Projected contribution · {money(value.stress.contribution)}. With the largest exposure removed, the projected gap is {money(value.stress.remaining)}.</p>}
    {value.method && <details><summary>Investigation method · draft {value.method.version}</summary><pre>{value.method.content}</pre></details>}
    {value.evidenceDuties?.length ? <details>
      <summary>Evidence still needed · {value.evidenceDuties.length}</summary>
      {value.evidenceDuties.map(d => <section key={d.missing}>
        <strong>{d.missing}</strong>
        <p>Check {({ operating_profile: "the operating records", field_ledger: "the independent field ledger",
          authority: "current permissions", owner_instruction: "the owner's instructions" })[d.source]} and reassess.
          {" "}Owner {d.ownerId} · Deadline {d.expiresAt}</p>
      </section>)}
    </details> : unknowns.length > 0 && <p>Still needed · {unknowns.join(", ")}</p>}
    {value.evidenceSequence ? <p>Owner evidence · revision {value.evidenceSequence}</p> : null}
    {value.source && <p>Assessment · {value.source.assessment.id}</p>}
    {measures.programme && <details>
      <summary>Journal and collection sources</summary>
      <p>Finance · {measures.programme.sources.finance.id}</p>
      <p>Bank · {measures.programme.sources.bank.id}</p>
      <p>Collections include matched receipts less refunds within the reporting period.</p>
    </details>}
    {measures.operatingStatement && <p>Operating profit review · {measures.operatingStatement.witness.id}</p>}
    {measures.distributionStatement && <p>Distribution review · {measures.distributionStatement.witness.id}</p>}
    {value.proposals.length > 0 && <details>
      <summary>Options reviewed · {value.proposals.length}</summary>
      {value.proposals.map((item, index) => <div key={index}>
        <p><strong>{item.lever}</strong> {value.selected.includes(item.key) ? "Selected for review. " : ""}{item.experiment}</p>
        {item.projectedNet !== null && <p>Projected net contribution · {money(item.projectedNet)}. Cash required · {money(item.cashRequired)}.</p>}
        {item.objections.length > 0 && <p>{item.objections.join(". ")}</p>}
        <small>Source · {item.source}</small>
      </div>)}
    </details>}
  </details>
}

function usd(cents: number) {
  const digits = String(cents).padStart(3, "0")
  return "USD " + digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + digits.slice(-2)
}

function count(n: number, label: string) {
  return n + " " + label + (n === 1 ? "" : "s")
}

function OrderDiscovery({ review }: { review: FulfillmentReview }) {
  const { plan, status, contributionCents, exhaustive, singleSourceCents } = review
  const requests = Array.from(new Set(plan.map(row => row.requestId)))
  const units = plan.reduce((total, row) => total + row.units, 0)
  return <section aria-label="Order fulfillment review">
    {status === "candidate" ? <>
      <strong>Projected contribution · {usd(contributionCents)}</strong>
      <p>{count(requests.length, "request")} · {count(units, "unit")} · Compared with leaving these requests unfilled.</p>
      <p>Standalone forecast. Do not add this gain to other plans that may use the same funds or stock.</p>
      {!exhaustive && <p>Search limit reached. A better plan may exist.</p>}
      <dl>
        <dt>Projected sales</dt><dd>{usd(review.revenueCents)}</dd>
        <dt>Stock and freight</dt><dd>{usd(review.costCents)}</dd>
        <dt>Spending limit</dt><dd>{usd(review.spendLimitCents)}</dd>
        {exhaustive && singleSourceCents !== null && <>
          <dt>Best without splits</dt><dd>{usd(singleSourceCents)}</dd>
          <dt>Gain from allowing splits</dt><dd>{usd(contributionCents - singleSourceCents)}</dd>
        </>}
      </dl>
      <details>
        <summary>Review lots and routes</summary>
        {requests.map(id => <div key={id}>
          <strong>Request {id}</strong>
          <ul>{plan.filter(row => row.requestId === id).map(row =>
            <li key={row.lotId + "/" + row.laneId}>{count(row.units, "unit")} from lot {row.lotId} via {row.laneId}</li>
          )}</ul>
        </div>)}
        <p>Recheck stock, deadlines and permission to split before committing.</p>
      </details>
    </> : <strong>{status === "no_gain" ? "No positive contribution under the supplied constraints."
      : "Search stopped before finding a profitable plan. Other options remain unchecked."}</strong>}
    <p>Snapshot · {review.source} · <time dateTime={review.asOf}>{review.asOf}</time></p>
    <small>Delivery days count from the snapshot. No dispatch authorized. This review verifies neither profit nor cash.</small>
  </section>
}

function VentureDiscovery({ review }: { review: VentureReview }) {
  return <section aria-label="New business research">
    <strong>New business research</strong>
    <p>{review.examined} public observations through {review.cutoff}. Demand and profit remain unverified. No action authorized.</p>
    {!review.leads.length && <p>No supported connection. Look for another independent report of the problem or a specific capability.</p>}
    {review.leads.map(({ sources, signal, draft, challenge, stage, question }, i) => {
      const [a, b, c] = sources
      return <details key={a.id + "/" + b.id} open={!i}>
        <summary>{draft?.title ?? signal.join(" · ")} · {a.ticker} / {b.ticker}</summary>
        {challenge && <p><strong>{stage === "blocked" ? "Hold for conflicting evidence" : "Check the existing alternative"}</strong>
          {" · "}{challenge.ticker} · {challenge.date} · {challenge.text}</p>}
        {draft ? <>
          <p><strong>Research draft · {draft.market}</strong> · {draft.buyer}</p>
          <p>{draft.problem}</p><p>{draft.product}</p>
          <p>Proposed business model · {draft.model}</p>
          <p>Alternative · {draft.alternative}</p>
          <p>{draft.transfer}</p>
        </> : <p>Two issuers describe a related constraint. Investigate whether an approach reported by {c.ticker} could address it.</p>}
        {stage !== "blocked" && <p><strong>Test before investing</strong> · {question}</p>}
        {draft && <p>Stop condition · {draft.stop}</p>}
        <details><summary>Check the source records</summary>
          {[...sources, ...(challenge ? [challenge] : [])].map(r => <section key={r.id}>
            <strong>{r.ticker} · {r.date} · {r.role}</strong>
            <p>{r.text}</p><small>{r.url}</small>
          </section>)}
        </details>
      </details>
    })}
    {review.unmatchedDrafts > 0 && <p>Drafts without a retained evidence match · {review.unmatchedDrafts}</p>}
  </section>
}
