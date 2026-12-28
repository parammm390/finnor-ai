import type { WorkAggregateView } from "../product/contracts"

export function MandateProgress({ value, compact = false }: { value: NonNullable<WorkAggregateView["mandateProgress"]>; compact?: boolean }) {
  const { mandate, measures, next, unknowns, capacity, policy, decisionRead } = value
  const money = (n: string | null) => {
    if (n === null) return "Unavailable"
    const [whole, fraction] = n.split(".")
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "")
    return [mandate.reportingCurrency, grouped].filter(Boolean).join(" ")
  }
  const interval = (v: typeof measures.netProfit | undefined) => !v || v.lower === v.upper ? money(v?.lower ?? null) : money(v.lower) + " to " + money(v.upper)
  const scope = unknowns.includes("company and reporting perimeter")
  const currency = unknowns.includes("reporting currency")
  const review = next.kind === "review" && next.dueAt
  const sources = new Map<string, NonNullable<typeof value.evidenceDuties>>()
  for (const item of value.evidenceDuties ?? []) {
    const key = JSON.stringify([item.source, item.ownerId, item.expiresAt])
    const group = sources.get(key)
    if (group) group.push(item)
    else sources.set(key, [item])
  }
  return <details className="ct-mandate" open={!compact}>
    <summary>{value.event === "withdrawn" ? "Completion withdrawn · " :
        measures.gap === "0" && value.event !== "verified" ? "Settlement pending · " : ""}
      Verified net profit · {interval(measures.netProfit)}
      {compact && <span className="ct-mandate__gap">Gap {money(measures.gap)}{policy?.frozen.length ? " · Restrictions in force" : ""}</span>}
      {review && <span className="ct-mandate__review">Next review · <time dateTime={review}>
        {new Date(review).toISOString().slice(0, 16).replace("T", " ")} UTC</time></span>}
    </summary>
    {review && (scope || currency) && <p className="ct-mandate__scope">
      {scope ? "Confirm which company and operations to include" : "Confirm the reporting currency"}
      {scope && currency ? " and the reporting currency" : ""}.</p>}
    {compact && <details><summary>Original instruction</summary><p>{mandate.wording}</p></details>}
    {measures.gap === "0" && value.event !== "verified" &&
      <p>The profit target is covered. Work stays open pending {unknowns[0] ?? "the final settlement checks"}.</p>}
    {measures.financialExceptions?.map(issue => <p key={issue}>Finance exception · {issue.toLowerCase().replaceAll("_", " ")}</p>)}
    {policy && policy.epoch > 1 && <section aria-label="Current instructions">
      <strong>Owner instructions · revision {policy.epoch}</strong>
      <p>{policy.instruction}</p>
      {policy.frozen.length > 0 && <p>Frozen · {policy.frozen.map(a => a === "other" ? "Unclear scope requires review" : a).join(", ")}</p>}
    </section>}
    {decisionRead && <p>Completed {decisionRead.activity} investigation · {decisionRead.observed}</p>}
    {decisionRead?.pricing && <p>Pricing breaks even if at least {decisionRead.pricing.breakEvenRealizationBps / 100}% of the estimated uplift survives.
      Without an uplift the estimated result is {money(decisionRead.pricing.downsideIfNoUplift)}. {decisionRead.pricing.nextEvidence}</p>}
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
      {measures.laterRefunds && <><dt>Refunded after period close</dt><dd>{money(measures.laterRefunds)}</dd></>}
      <dt>Incremental cash in period</dt><dd>{interval(measures.incrementalCash)}</dd>
      {measures.lifecycleCashLower && <><dt>Incremental cash through settlement, lower bound</dt><dd>{money(measures.lifecycleCashLower)}</dd></>}
      {measures.programmeProfitLower && <><dt>Programme profit after corrections, lower bound</dt><dd>{money(measures.programmeProfitLower)}</dd></>}
      {measures.minimumUnrestrictedCash && <><dt>Lowest unrestricted cash</dt><dd>{money(measures.minimumUnrestrictedCash)}</dd></>}
      <dt>Recognized gross benefit</dt><dd>{interval(measures.recognizedGrossBenefit)}</dd>
      <dt>Incremental costs</dt><dd>{interval(measures.incrementalCosts)}</dd>
    </dl>
    <p>{next.reason}</p>
    <details><summary>Books, limits and dates</summary>
    <dl>
      <dt>Owner distributions</dt><dd>{interval(measures.ownerDistributions)}</dd>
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
      <dt>Next scheduled step</dt><dd>{next.dueAt ?? "None scheduled"}</dd>
      <dt>Controller deadline</dt><dd>{mandate.grant.controllerDeadline}</dd>
    </dl>
    {mandate.basis?.reservedDecisions?.length ? <p>Reserved decisions · {mandate.basis.reservedDecisions.join(", ")}</p> : null}
    {mandate.basis?.commitments?.map((c, i) => <p key={i}>{c.obligation} · {money(c.amount)} due {c.dueAt}</p>)}
    </details>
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
      {Array.from(sources, ([key, duties]) => {
        const first = duties[0]
        return <section key={key}>
          <strong>Check {({ operating_profile: "the operating records", field_ledger: "the independent field ledger",
            authority: "current permissions", owner_instruction: "the owner's instructions" })[first.source]}</strong>
          <ul>{duties.map((d, i) => <li key={i}>{d.missing}</li>)}</ul>
          <p>Owner {first.ownerId} · Deadline {first.expiresAt}</p>
        </section>
      })}
    </details> : unknowns.length > 0 && <p>Still needed · {unknowns.join(", ")}</p>}
    {value.evidenceSequence ? <p>Owner evidence · revision {value.evidenceSequence}</p> : null}
    {!mandate.basis?.ledger && mandate.intent.horizon === "rolling_months" &&
      <p>The clock started at acceptance. Look for a matching comparison registered before that date.
        A new comparison can measure future changes only.</p>}
    {value.source && <p>Assessment · {value.source.assessment.id}</p>}
    {measures.programme && <details>
      <summary>Journal and collection sources</summary>
      <p>Finance · {measures.programme.sources.finance.id}</p>
      <p>Bank · {measures.programme.sources.bank.id}</p>
      <p>Cash baseline · {measures.programme.sources.cashBaseline.id}</p>
      <p>Attribution · {measures.programme.sources.cashAttribution.id}</p>
      <p>Collections include matched receipts less refunds within the reporting period.</p>
    </details>}
    {measures.obligationStatement && <p>Obligations reviewed · {measures.obligationStatement.finance.id} · {measures.obligationStatement.witness.id}</p>}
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
