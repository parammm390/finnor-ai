import type { WorkAggregateView } from "../product/contracts"

export function MandateProgress({ value, compact = false }: { value: NonNullable<WorkAggregateView["mandateProgress"]>; compact?: boolean }) {
  const { mandate, measures, next, unknowns, capacity, policy, decisionRead } = value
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
    {value.fieldEvidence?.limited && <p role="status">The evidence exceeded the review limit. Coverage and route comparisons remain unresolved.</p>}
    {value.fieldEvidence?.journeys.map(journey => {
      const [fast, other] = journey.routes
      const forecast = journey.forecast
      const split = journey.split
      const result = split?.result
      const choice = {
        measure: "Hold the change pending evidence", recheck: "Reconcile the comparison",
        protect_access: "Preserve the alternative route", test_faster: "Review a limited trial",
      }[journey.choice]
      return <section aria-label="Service comparison" key={forecast.basis}>
        <strong>{journey.process} · {choice}</strong>
        <p>{journey.reason}</p>
        <p>Median service took {fast.medianServiceMs / 1000}s on {fast.route} and {other.medianServiceMs / 1000}s on {other.route}.
          {fast.missingTickets !== null && <> {fast.missingTickets} of {fast.arrivals} requests on {fast.route} had no ticket.
            Their combined quoted ceiling was {money(fast.absentValue)}.</>}</p>
        {journey.lower !== null && <p>Contribution difference across recorded arrivals · {money(journey.lower)}
          {journey.lower !== journey.upper && <> to {money(journey.upper)}</>}.
          {journey.latestBlock !== null && <> Latest matched day · {money(journey.latestBlock)}.</>}</p>}
        {journey.quoteSensitivity && journey.quoteSensitivity !== "0" && <p>Range widened by {money(journey.quoteSensitivity)} each way.
          This assumes each unit of difference in quoted value can shift contribution by at most one unit.</p>}
        {journey.staffing && <p>For the same operator, UTC day and quote, {fast.route} performed better in {journey.staffing.better} groups,
          worse in {journey.staffing.worse} and tied in {journey.staffing.tied}. This check covers tickets only.</p>}
        {journey.controls?.length && <p>Daily controls constrain the total across both routes. Missing customer outcomes remain unknown.</p>}
        {split?.plan && <p>Blind split · {split.plan.pairs.length} pairs · {split.lockedAt ? "locked at revision " + split.plan.revision : "pending commitment"}.
          {result && <> Difference by assigned route · {money(result.lower)}
            {result.upper !== result.lower && <> to {money(result.upper)}</>}. {result.missing} outcomes missing. {result.crossovers} changed routes.</>}</p>}
        <p>{forecast.check}</p>
        {journey.probe && <p>Check intake row {journey.probe.row} on {journey.probe.route} in version {journey.probe.versionId}.
          Its quoted ceiling is {money(journey.probe.ceiling)}.
          {journey.probe.above !== null && <> A final contribution above {money(journey.probe.above)} favors {journey.probe.route} even under the other missing outcomes.</>}</p>}
        <details>
          <summary>Predictions and evidence</summary>
          <p>{forecast.revision <= value.revision ? "Predictions recorded at revision " + forecast.revision : "Predictions pending review"}</p>
          <p>{forecast.throughput}</p><p>{forecast.selection}</p>
          {split?.plan && split.lockedAt && <>
            <p>Committed {split.lockedAt}. Review by {split.plan.until}. A proposal only. No customer was routed by this comparison.</p>
            <p>Roster rows for {fast.route} / {other.route} · {split.plan.pairs.map(([a,b]) => a + "/" + b).join(", ")}.</p>
            <p>{split.plan.rule}</p>
          </>}
          {result && <>
            <p>{fast.route} won {result.better} pairs and lost {result.worse}. Ties · {result.ties}. Uncertain · {result.uncertain}.
              Adjusted p-value at most {result.randomizationBound} under independent fair assignment and no effect on any request.
              Spillovers and average profit remain unverified.</p>
            <p>Refusals by original assignment · {result.refused[0]} / {result.refused[1]}.
              Lost to competitors · {result.lostToRival[0]} / {result.lostToRival[1]}.</p>
          </>}
          <p>Only recorded arrivals are covered. Bounds assume each outcome lies between zero and its quote.
            Staff assignment and changes in demand can explain the difference. Causation, cash and incremental profit remain unverified.</p>
          {journey.routes.map(route => <p key={route.route}>{route.route} · {route.tickets} tickets · {route.operators} recorded operators
            {route.arrivals !== null && <> · {route.arrivals} arrivals · {route.unresolved} unresolved
              {route.medianWaitMs !== null && <> · median wait {route.medianWaitMs / 1000}s</>}</>}
            {route.refused !== null && <> · {route.refused} refusals · {route.lostToRival} recorded losses to competitors</>}</p>)}
          <p>Company {journey.companyId} · events from {journey.firstEvent} to {journey.lastEvent}. For the current owner of this Work only.</p>
          {value.fieldEvidence?.origins.map(ref => {
            const kind = journey.tickets.includes(ref.versionId) ? "Service" : journey.registers.includes(ref.versionId) ? "Intake"
              : journey.outcomes.includes(ref.versionId) ? "Outcome" : journey.disputed?.includes(ref.versionId) ? "Disputed"
              : journey.controls?.includes(ref.versionId) ? "Daily control" : split?.queues.includes(ref.versionId) ? "Roster"
              : split?.dispatches.includes(ref.versionId) ? "Dispatch" : split?.returns.includes(ref.versionId) ? "Closing record" : null
            return kind && <p key={ref.versionId}>{kind} · {ref.sourceId} · version {ref.versionId}
              <br />As of {ref.asOf} · known by {ref.knownAt}{ref.expiresAt && <> · expires {ref.expiresAt}</>}</p>
          })}
        </details>
      </section>
    })}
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
