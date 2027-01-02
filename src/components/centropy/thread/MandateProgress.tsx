import { useState } from "react"
import { replayRecipe, switchScenarios, type RepairFinding } from "../../../../finnor-os/packages/shared-types/src/repair-rule"
import type { ResearchSignal } from "../../../../finnor-os/packages/shared-types/src/mission-ports"
import type { WorkAggregateView } from "../product/contracts"
import { MandateScope } from "./MandateScope"

const constraintLabels = {
  pricing: "Prices fixed", acquisitions: "No acquisitions", procurement: "Procurement paused",
  capacity: "Capacity fixed", contact: "No outreach", other: "Confirm limits before acting",
} as const

function amountLabel(amount: string | null, currency: string | null) {
  if (amount === null) return "Unavailable"
  const [whole, fraction] = amount.split(".")
  const tail = fraction ? "." + fraction : ""
  const iso = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + tail
  if (currency !== "INR") return [currency, iso].filter(Boolean).join(" ")
  const indian = whole.replace(/\B(?=(?:\d{2})*\d{3}$)/g, ",") + tail
  return "₹" + indian + " (INR " + iso + ")"
}

function exactTime(instant: string) {
  return new Date(instant).toISOString().replace("T", " ").replace(/(?:\.000)?Z$/, " UTC")
}

type Progress = NonNullable<WorkAggregateView["mandateProgress"]>

function DecisionCard({ value, money }: { value: Progress; money: (amount: string | null) => string }) {
  const [assumeNoBenefit, setAssumeNoBenefit] = useState(false)
  const { decisionRead, next, holdBaseline } = value
  const option = value.proposals.find(p => p.key === decisionRead?.proposalKey) ??
    value.proposals.find(p => p.key === next.proposalKey) ??
    value.proposals.find(p => value.selected.includes(p.key))
  const rival = option?.allocation?.alternative.map(i => value.proposals[i]?.lever).filter(Boolean).join(" + ")
  const deadline = option?.allocation?.latestStartAt ?? option?.expiresAt ?? next.dueAt ?? next.expiresAt
  const downside = decisionRead?.pricing?.downsideIfNoUplift ??
    (option?.estimate ? option.estimate.incrementalCost === "0" ? "0" : "-" + option.estimate.incrementalCost : null)
  return <section className="ct-mandate-card" aria-label="Decision and evidence">
    <h3>{option?.lever ?? "What needs checking next?"}</h3>
    <dl>
      <dt>What we found</dt><dd>{decisionRead?.observed ?? (option ? "A candidate for investigation, not a verified finding." : "No supported finding yet.")}</dd>
      {option && <><dt>Source</dt><dd>{option.source}</dd></>}
      <dt>Why now</dt><dd>{deadline ? "Review before the next deadline." : "No time-sensitive opportunity has been established."}</dd>
      <dt>Strongest competing explanation</dt><dd>{option?.estimate ? "The apparent gain may have happened without this change." : "No competing explanation is supported yet."}</dd>
      <dt>What could disprove it</dt><dd>{decisionRead?.pricing?.nextEvidence ?? option?.experiment ?? next.reason}</dd>
      <dt>Next move</dt><dd>{next.reason}</dd>
      <dt>Responsible</dt><dd>{!next.ownerId || next.ownerId === value.ownerId ? "Work owner" : "Assigned reviewer"}</dd>
      <dt>Review by</dt><dd>{deadline ? <time dateTime={deadline}>{exactTime(deadline)}</time> : "No deadline recorded"}</dd>
    </dl>
    <h4>Do nothing (hold baseline)</h4>
    <dl>
      <dt>Expected profit without a change</dt><dd>{money(holdBaseline?.baselineProfit ?? null)}</dd>
      <dt>Additional profit from this decision</dt><dd>{money("0")}</dd>
      <dt>Potential cost of delay</dt><dd>{holdBaseline?.opportunityCost == null ? "Not estimated" : money(holdBaseline.opportunityCost) + " in projected profit forgone"}</dd>
      {rival && <><dt>Best other option</dt><dd>{rival} · {money(option?.allocation?.alternativeNet ?? null)}</dd></>}
    </dl>
    {downside !== null && <fieldset>
      <legend>What if the expected benefit does not materialize?</legend>
      <label><input type="checkbox" checked={assumeNoBenefit} onChange={event => setAssumeNoBenefit(event.target.checked)} /> Assume no benefit</label>
      <p aria-live="polite">Projected additional profit · {money(assumeNoBenefit ? downside : option?.projectedNet ?? null)}</p>
      <small>Preview only. No decision or record changes.</small>
    </fieldset>}
  </section>
}

function SwitchCosts({ finding }: { finding: RepairFinding }) {
  const [friction, setFriction] = useState("0")
  const [cost, setCost] = useState("0")
  const analysis = switchScenarios(finding.incumbentMinor ?? [], friction, cost)
  return <fieldset>
    <legend>What if buyers switch? · {finding.currency} minor units</legend>
    <label>Buyer switching cost per job
      <input value={friction} inputMode="numeric" maxLength={18} onChange={e => setFriction(e.target.value)} />
    </label>
    <label>Our cost per job including acquisition and support
      <input value={cost} inputMode="numeric" maxLength={18} onChange={e => setCost(e.target.value)} />
    </label>
    <p aria-live="polite">{!analysis ? "Enter nonnegative whole amounts."
      : !analysis.best.groups ? "No price beats the incumbent and covers delivery."
      : <>At {String(analysis.best.price)} each, {analysis.best.groups} possible switches leave {String(analysis.best.contribution)} before fixed costs.
        {" "}After losing one, {String(analysis.best.retained)} remains against {finding.internalMinor} of internal work.
        {analysis.full.price !== analysis.best.price && <> The highest total, {String(analysis.full.contribution)} at {String(analysis.full.price)} each,
          drops to {String(analysis.full.retained)} after one loss.</>}</>}</p>
    <small>Assumes one job per group at a strictly lower total price. Both cost inputs start at zero for comparison.</small>
  </fieldset>
}

function RepairSample({ finding }: { finding: NonNullable<ResearchSignal["repair"]> }) {
  const [sample, setSample] = useState("")
  const second = finding.secondUse
  const alternate = second && sample && replayRecipe([finding.rule, ...second.continuation], sample)
  const result = sample && replayRecipe([finding.rule, ...finding.continuation ?? []], sample)
  return <details>
    <summary>Try the repair · {finding.previews.length} drafts from {finding.pending} pending rows</summary>
    <p>Examples from lines {finding.training.join(", ")}.
      {finding.alternatives.length > 0 && " Outside prices from lines " + finding.alternatives.join(", ") + "."}</p>
    {finding.continuation && <p>The trial combines {1 + finding.continuation.length} operations. Pending drafts use the first desk’s original procedure only.</p>}
    {second && <p>Two services share the first step. The second fits {second.groups} groups on lines {second.alternatives.join(", ")}. Check both results before approaching anyone.</p>}
    {finding.previews.map(p => <p key={p.line}>Line {p.line} → <code>{p.result}</code></p>)}
    <label>Test one {"divideBy" in finding.rule ? "quantity" : "identifier"} locally
      <input value={sample} maxLength={128} autoComplete="off" spellCheck={false}
        onChange={event => setSample(event.target.value)} />
    </label>
    <p aria-live="polite">{second && "First use · "}{sample ? result ?? "Format differs. Keep this job for manual review." : "Enter a sample to preview the result."}</p>
    {second && sample && <p aria-live="polite">Second use · {alternate ?? "Keep this job for manual review."}</p>}
    {!!finding.incumbentMinor?.length && <SwitchCosts finding={finding} />}
    <small>Draft only. No record changed and no message sent.</small>
  </details>
}

export function MandateProgress({ value, compact = false, advice, onScopeChanged }: {
  value: NonNullable<WorkAggregateView["mandateProgress"]>
  compact?: boolean
  advice?: WorkAggregateView["computeAdvice"]
  onScopeChanged?: () => void
}) {
  const quote = advice && advice.revision === value.revision && value.event !== "withdrawn" &&
    value.event !== "verified" && value.event !== "cancel" && value.event !== "interrupt" &&
    advice.executionAuthorityGranted === false && advice.reservation === null &&
    Number.isSafeInteger(advice.validUntil) && advice.validUntil <= 8.64e15 && advice.validUntil > Date.parse(value.observedAt)
    ? advice : undefined
  const suggestion = quote?.decision === "investigate" && quote.selected && quote.permissionFor === null
    ? "Recommended check · " + quote.selected
    : quote?.decision === "request_permission" && quote.permissionFor && quote.selected === null
      ? "Permission needed for " + quote.permissionFor
      : quote?.decision === "retain" && quote.selected === null && quote.permissionFor === null
        ? "Keep the current plan" : null
  const { mandate, measures, next, unknowns, capacity, policy, decisionRead, organization } = value
  const money = (n: string | null) => {
    if (n === null) return "Unavailable"
    const [whole, fraction] = n.split(".")
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "")
    return [mandate.reportingCurrency, grouped].filter(Boolean).join(" ")
  }
  const schedule = value.proposals.find(p => p.production && value.selected.includes(p.key))
  const displayKey = (key: string) => value.proposals.find(p => p.key === key)?.lever ?? key
  const internal = value.selected.includes("capacity/internal") ? capacity?.internal : undefined
  const flexibility = internal?.flexibility ?? capacity?.flexibility
  const compared = internal ? value.proposals.find(p => p.key === "capacity/internal") : undefined
  const interval = (v: typeof measures.netProfit | undefined) => !v || v.lower === v.upper ? money(v?.lower ?? null) : money(v.lower) + " to " + money(v.upper)
  const scopeMissing = unknowns.includes("company and reporting perimeter")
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
      {compact && schedule && <small> · Order forecast {money(schedule.projectedNet)}</small>}
      {compact && <span className="ct-mandate__gap">Gap {money(measures.gap)}{policy?.frozen.length ? " · Restrictions in force" : ""}</span>}
      {review && <span className="ct-mandate__review">Next review · <time dateTime={review}>
        {new Date(review).toISOString().slice(0, 16).replace("T", " ")} UTC</time></span>}
    </summary>
    {!compact && <>
      <header className="ct-mandate-card ct-mandate-target">
        <p>{mandate.intent.metric === "incremental_net_profit" ? "Additional net profit" :
          mandate.intent.metric === "incremental_operating_profit" ? "Additional operating profit" : "Profit metric not set"}</p>
        <h2>{mandate.intent.target === null ? "Target amount not set" : amountLabel(mandate.intent.target, mandate.reportingCurrency)}</h2>
        <p>{mandate.period ? <><time dateTime={mandate.period.startAt}>{exactTime(mandate.period.startAt)}</time>
          {" to "}<time dateTime={mandate.period.endAt}>{exactTime(mandate.period.endAt)}</time>{" (end exclusive)"}</> : "Reporting dates not set"}</p>
        {!!policy?.frozen.length && <ul>{policy.frozen.map(item => <li key={item}>{constraintLabels[item]}</li>)}</ul>}
      </header>
      <MandateScope key={mandate.workId} workId={mandate.workId} onChanged={onScopeChanged} />
      {value.perEntityFinance && <p>Per-company finance · {interval(value.perEntityFinance.netProfit)}. Consolidation has not been verified; this result does not count toward the target.</p>}
      <DecisionCard key={value.revision} value={value} money={money} />
    </>}
    {quote && suggestion && <p aria-label="Compute advice">
      {suggestion}. Recheck before <time dateTime={new Date(quote.validUntil).toISOString()}>
        {new Date(quote.validUntil).toISOString().slice(0, 19).replace("T", " ")} UTC</time>.
      {" "}No budget reserved or execution authorized.
    </p>}
    {review && (compact && scopeMissing || currency) && <p className="ct-mandate__scope">
      {compact && scopeMissing ? "Confirm which company and operations to include" : "Confirm the reporting currency"}
      {compact && scopeMissing && currency ? " and the reporting currency" : ""}.</p>}
    {compact && <details><summary>Original instruction</summary><p>{mandate.wording}</p></details>}
    {measures.gap === "0" && value.event !== "verified" &&
      <p>The profit target is covered. Work stays open pending {unknowns[0] ?? "the final settlement checks"}.</p>}
    {measures.financialExceptions?.map(issue => <p key={issue}>Finance exception · {issue.toLowerCase().replaceAll("_", " ")}</p>)}
    {policy && policy.epoch > 1 && <section aria-label="Current instructions">
      <strong>Owner instructions · revision {policy.epoch}</strong>
      <p>{policy.instruction}</p>
      {policy.frozen.length > 0 && <p>Frozen · {policy.frozen.map(a => a === "other" ? "Unclear scope requires review" : a).join(", ")}</p>}
    </section>}
    {organization && <section aria-label="Current investigation">
      <strong>{organization.mode === "parallel" ? "Independent reviews" : organization.mode === "delegated" ? "Specialist review" : "Shared review"}</strong>
      <p>{organization.reason}</p>
      {organization.groups.map(group => <details key={group.keys[0] ?? "staffing"}>
        <summary>{group.keys.length ? group.keys.map(displayKey).join(" + ") : "Unfunded work"} · {group.status === "checked" ? "Analysis ready" :
          group.status === "pending" ? "Pending" : "Reviewer needed"}</summary>
        <p>Start before {group.latestStartAt} · Fallback · {group.fallback}</p>
        {group.exposedNet !== undefined && group.substituteNet !== undefined && <p>
          If this evidence is lost, {money(group.exposedNet)} of the forecast is at risk.
          The best substitute is {group.substitute?.map(i => value.proposals[i]?.lever).join(" + ") || "to hold"} at {money(group.substituteNet)}.
        </p>}
        {group.substituteCeiling && group.substituteNet && <p>Search incomplete. A replacement yields {money(group.substituteNet)}.
          The upper bound is {money(group.substituteCeiling)}.</p>}
        {group.vacancy && <section className="ct-mandate__staffing" aria-label="Staffing comparison">
          <strong>{group.vacancy.qualified + 1} {group.vacancy.qualified ? "posts compete" : "post waits"} for {group.vacancy.qualified} available {group.vacancy.qualified === 1 ? "unit" : "units"}</strong>
          <p>Confirm coverage for {value.proposals[group.vacancy.index]?.lever}, post {group.vacancy.post + 1},
            before <time dateTime={group.vacancy.startBy}>{group.vacancy.startBy.slice(0, 19).replace("T", " ")} UTC</time>.</p>
          <dl>
            <dt>With extra capacity</dt><dd>{group.vacancy.plan.map(i => value.proposals[i]?.lever).join(" + ")}</dd>
            <dt>Forecast before extra cost</dt><dd>{money(group.vacancy.net)}</dd>
            <dt>Cost that erases the gain</dt><dd>{money(group.vacancy.toTie)}</dd>
            <dt>Cash left for upfront fees</dt><dd>{money(group.vacancy.freeCash)}</dd>
          </dl>
          <p>Check qualifications and switching costs. No capacity has been reserved.</p>
        </section>}
        {group.findings?.map(f => <section key={f.key}>
          <strong>{displayKey(f.key)}</strong>
          {f.downside !== null && <p>Without the expected benefit · {money(f.downside)}</p>}
          {f.breakEvenBps !== null && <p>Break-even · {f.breakEvenBps / 100}% of forecast benefit</p>}
          {f.switchBps !== null && <p>To match the alternative if only this quote changes · {f.switchBps / 100}% of gross benefit</p>}
          <p>{f.nextEvidence}</p>
        </section>)}
        {group.stepId && <small>Review {group.stepId}</small>}
      </details>)}
    </section>}
    {decisionRead && <p>Completed {decisionRead.activity} investigation · {decisionRead.observed}</p>}
    {decisionRead?.pricing && <p>Pricing breaks even if at least {decisionRead.pricing.breakEvenRealizationBps / 100}% of the estimated uplift survives.
      Without an uplift the estimated result is {money(decisionRead.pricing.downsideIfNoUplift)}. {decisionRead.pricing.nextEvidence}</p>}
    {value.fieldEvidence?.limited && <p role="status">The evidence exceeded the review limit. Coverage and route comparisons remain unresolved.</p>}
    {value.fieldEvidence?.journeys.map(journey => {
      const [fast, other] = journey.routes
      const forecast = journey.forecast
      const audit = journey.perimeter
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
        {audit && audit.matched > 0 && <section aria-label="Before intake">
          <strong>{audit.outside[0] + audit.outside[1]} earlier arrivals missing from intake</strong>
          <p>{fast.route} · {audit.outside[0]} missing. {other.route} · {audit.outside[1]} missing.
            A separate checkpoint matched {audit.matched} registered requests, including {audit.holdout} on the final day.</p>
          {audit.lower === null || audit.upper === null
            ? <p>Contribution outside the register has no verified two-sided limit.</p>
            : <p>Difference including earlier arrivals · {money(audit.lower)}
              {audit.lower !== audit.upper && <> to {money(audit.upper)}</>}.</p>}
          {audit.question !== journey.reason && <p>{audit.question}</p>}
          {audit.service && <p>A separate route record covers the service window. Check any disagreement before using the original assignment.</p>}
          {audit.splits && <details>
            <summary>Which arrivals to total together</summary>
            <p>Starting register {audit.frames[0]}. Closing book {audit.witnesses[0]}. Count rows from one.</p>
            {audit.splits.map(x => <p key={x.batch}>
              For closing row {x.batch}, total starting rows {x.positions.join(", ")} together.</p>)}
          </details>}
          {audit.subtotals && <details>
            <summary>Which closing batches to check</summary>
            <p>First book {audit.witnesses[0]}. Second book {audit.witnesses[1]}.</p>
            {audit.subtotals.map(x => <p key={x.first + "/" + x.second}>
              First book row {x.first} and second book row {x.second} share {x.members} arrivals. Obtain a total for that intersection.</p>)}
          </details>}
          {audit.batches && <p>{audit.batches.columns.length} closing {audit.batches.columns.length === 1 ? "book" : "books"} reconciled
            across {audit.batches.intersections} groups. Individual amounts remain unknown.</p>}
          {audit.sensitivity && <p>{audit.batches ? "Allowing unverified routes to vary gives an outer range of" :
            "Keeping each day’s group sizes fixed, changing unverified routes allows"}{" "} {money(audit.sensitivity.lower)}
            {" to "}{money(audit.sensitivity.upper)}. Separate route records agree on {audit.sensitivity.anchored} omitted arrivals.
            {audit.sensitivity.followUp && <> Verify row {audit.sensitivity.followUp.row} of the checkpoint first.
              Confirmation would tighten the adverse bound by {money(audit.sensitivity.followUp.tightensBy)}.</>}</p>}
          <p>The calculation assumes the same assignment rule before enrollment.
            A policy change or shared reporting error can invalidate that link.</p>
        </section>}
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
          {audit?.columns && <p>Checkpoint test · revision {audit.revision}. In sorted field order, identity, group and time occupy columns {audit.columns.join(", ")}.
            {audit.projection && <> Closing check · checkpoint column {audit.projection[0]} links to column {audit.projection[1]}.
              The contribution is in column {audit.projection[2]}.</>}
            {audit.read && <> The check used worker step {audit.read.step}, with {audit.read.reservedMicros} estimated cost micros reserved.</>}</p>}
          {audit?.batches?.columns.map((cols,i) => <p key={i}>Closing book {audit.witnesses[i]} · checkpoint column {cols[0]}
            {" "}links to the batch listed in column {cols[1]}. Column {cols[2]} holds the total.</p>)}
          <p>Only recorded arrivals are covered. Bounds assume each outcome lies between zero and its quote.
            Staff assignment and changes in demand can explain the difference. Causation, cash and incremental profit remain unverified.</p>
          {journey.routes.map(route => <p key={route.route}>{route.route} · {route.tickets} tickets · {route.operators} recorded operators
            {route.arrivals !== null && <> · {route.arrivals} arrivals · {route.unresolved} unresolved
              {route.medianWaitMs !== null && <> · median wait {route.medianWaitMs / 1000}s</>}</>}
            {route.refused !== null && <> · {route.refused} refusals · {route.lostToRival} recorded losses to competitors</>}</p>)}
          <p>Company {journey.companyId} · events from {journey.firstEvent} to {journey.lastEvent}. For the current owner of this Work only.</p>
          {value.fieldEvidence?.origins.map(ref => {
            const kind = journey.tickets.includes(ref.versionId) ? "Service" : journey.registers.includes(ref.versionId) ? "Intake"
              : audit?.frames.includes(ref.versionId) ? "Before intake" : audit?.witnesses.includes(ref.versionId) ? "Closing check"
              : audit?.anchors?.includes(ref.versionId) ? "Route check"
              : journey.outcomes.includes(ref.versionId) ? "Outcome" : journey.disputed?.includes(ref.versionId) ? "Disputed"
              : journey.controls?.includes(ref.versionId) ? "Daily control" : split?.queues.includes(ref.versionId) ? "Roster"
              : split?.dispatches.includes(ref.versionId) ? "Dispatch" : split?.returns.includes(ref.versionId) ? "Closing record" : null
            return kind && <p key={ref.versionId}>{kind} · {ref.sourceId} · version {ref.versionId}
              <br />As of {ref.asOf} · known by {ref.knownAt}{ref.expiresAt && <> · expires {ref.expiresAt}</>}</p>
          })}
        </details>
      </section>
    })}
    {!schedule && value.proposals.some(p => p.production?.contradictedBy) &&
      value.proposals.filter(p => value.selected.includes(p.key)).map(p =>
        <p key={p.key}>Now investigating {p.lever} · {money(p.projectedNet)} projected.</p>)}
    {value.proposals.map(p => p.meter && <BillingReview key={p.key} proposal={p}
      selected={value.selected.includes(p.key)} money={money} />)}
    {value.proposals.map(p => p.production && <ProductionDecision key={p.key} proposal={p}
      selected={value.selected.includes(p.key)} money={money} />)}
    {capacity && <section aria-label="Capacity decision">
      <strong>{internal ? "Use internal slots for the comparison" : capacity.flexibility ? "Capacity under current terms" : ({ act: "Keep the fallback", test: "Test the alternate day", permission: "Contact permission needed", hold: "Capacity decision on hold" })[capacity.choice]}</strong>
      <p>{compared?.experiment ?? capacity.rationale}</p>
      <dl>
        {internal && <><dt>Without buying extra slots</dt><dd>{money(internal.contribution)}</dd></>}
        <dt>Fallback contribution</dt><dd>{money(capacity.fallback)}{capacity.usesBackup && " with backup"}</dd>
        {capacity.expected === null ? flexibility && <><dt>Upper bound from one date change</dt>
          <dd>{money(flexibility.incrementalCeiling)} before concessions · {flexibility.movesCompared} changes tested</dd></> : <>
        <dt>Expected after test cost</dt><dd>{money(capacity.expected)}</dd>
        <dt>Before test cost if accepted</dt><dd>{money(capacity.ifAccepted)}</dd>
        <dt>Before test cost if declined</dt><dd>{money(capacity.ifRejected)}</dd></> }
      </dl>
      <small>Estimates from {capacity.source}. No buyer contact or sale recorded by this comparison.</small>
    </section>}
    {value.incident && <p>{({ disputed: "Evidence disputed", read_failed: "Investigation interrupted", evidence_changed: "Evidence changed" })[value.incident.reason]} · Reassessment {value.incident.stepId}</p>}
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
        {item.allocation && value.selected.includes(item.key) && <details>
          <summary>{item.allocation.ceiling || item.allocation.alternativeCeiling ? "Search incomplete" :
            "Forecast at stake · " + money(item.allocation.foregoneNet)}</summary>
          {item.allocation.ceiling && <p>Portfolio forecast upper bound · {money(item.allocation.ceiling)}</p>}
          {item.allocation.alternativeCeiling && <p>Replacement forecast upper bound · {money(item.allocation.alternativeCeiling)}</p>}
          {item.allocation.commonLoss && item.allocation.commonLoss !== item.allocation.foregoneNet &&
            <p>Loss if {item.allocation.sharedEstimates} estimates lose shared evidence · {money(item.allocation.commonLoss)}</p>}
          {item.allocation.placement?.length && <p>Matched roster positions · {item.allocation.placement.map(i => i + 1).join(", ")}. No reservation.</p>}
          {item.estimate && <p>Contribution {money(item.estimate.contribution)} less incremental costs {money(item.estimate.incrementalCost)}.</p>}
          <p>{item.allocation.alternativeCeiling ? "Feasible plan" : "Best plan"} without this option · {item.allocation.alternative.map(i => value.proposals[i]?.lever).join(" + ") || "Hold"} · {money(item.allocation.alternativeNet)}</p>
          {item.allocation.latestStartAt && <p>Start before {item.allocation.latestStartAt}</p>}
          <small>Mandate revision {value.revision} · Authority revision {value.authorityRevision ?? "unavailable"}. Forecast only.</small>
        </details>}
        {item.objections.length > 0 && <p>{item.objections.join(". ")}</p>}
        {(value.research ?? []).map(r => r.repair && item.key === "repair/" + r.versionId &&
          item.source === "evidence_source_version:" + r.versionId
          ? <RepairSample key={value.mandate.workInputId + r.versionId} finding={r.repair} /> : null)}
        <small>Source · {item.source}</small>
      </div>)}
    </details>}
  </details>
}

function BillingReview({ proposal, selected, money }: {
  proposal: NonNullable<WorkAggregateView["mandateProgress"]>["proposals"][number]
  selected: boolean
  money: (amount: string | null) => string
}) {
  const { ticket, predictions, result, bills, formulas, tested, incumbent, sample } = proposal.meter!
  const match = predictions.find(p => p.units === result?.units)
  const plan = match?.plan
  const at = (time: string) => new Date(time).toISOString().slice(0,19).replace("T"," ") + " UTC"
  return <section aria-label="Billing comparison">
    <strong>{selected ? "Investigate a change to dispatches" : "Keep the existing plan"}</strong>
    <p>No payment or commitment authorized.</p>
    {sample && <p>Reconcile {sample.map(s => s.number + " row " + s.line).join(" and ")} together without ordering service.</p>}
    <p>{ticket} · {result?.status === "refuted" ? "The measured " + result.units + " units contradict every estimate."
      : !match ? "Waiting for a separate measurement of billed units."
      : "Measured " + match.units + " units. " + (match.rules.length === 1
        ? "One billing rule fits." : match.rules.length + " possible billing rules remain.")}</p>
    {plan && <><dl>
      <dt>Avoidable charges</dt><dd>{money(plan.avoidable)}</dd>
      <dt>Replacement and switching costs</dt><dd>{money(plan.expense)}</dd>
      <dt>Projected saving</dt><dd>{money(plan.net)}</dd>
      <dt>Best separate bookings</dt><dd>{money(plan.singleNet)}</dd>
      <dt>Existing alternative</dt><dd>{money(incumbent ?? null)}</dd>
    </dl>
    {plan.lots.map(lot => <p key={lot.refs[0]}>{lot.refs.join(", ")} · {at(lot.at)}<br />
      {lot.low === lot.high ? lot.high : lot.low + " to " + lot.high} units · budget {money(lot.cost)}</p>)}
    {!!plan.unchanged.length && <p>Keep existing service for {plan.unchanged.join(", ")}.</p>}</>}
    {proposal.expiresAt && <p>Order window closes {at(proposal.expiresAt)}.</p>}
    <details><summary>How the charge was tested</summary>
      <p>Compared {formulas} rules with {bills} bills and considered {tested} {sample ? "pairs of archived lines" : "open tickets"}.
        Each group must meet every service window and fit the most expensive surviving estimate.</p>
      {predictions.map(p => <p key={p.units}>{p.units} units would support {money(p.plan.net)} in projected savings.
        <br />{p.rules.join(" · ")}</p>)}
    </details>
  </section>
}

function ProductionDecision({ proposal, selected, money }: {
  proposal: NonNullable<WorkAggregateView["mandateProgress"]>["proposals"][number]
  selected: boolean
  money: (amount: string | null) => string
}) {
  const review = proposal.production!
  const { preferred, direct, immediate, alternative, threshold, incumbent, wait, joint, missingInput, missingBuyer } = review
  const orders = (plan: typeof direct) => plan.orders.join(", ") || "idle"
  const heading = review.contradictedBy ? "Schedule withdrawn" : !review.complete ? "Comparison incomplete"
    : !selected ? "Alternative reviewed" : joint || wait?.preferred ? "Contingent plan for review" : "Selected for investigation"
  return <section aria-label="Order comparison">
    <strong>{heading} · {money(proposal.projectedNet)} projected</strong>
    {!joint && preferred.batches.length > 0 && <p>
      {preferred.batches.length === 1 && preferred.orders.length > 1
        ? "One run can supply several orders. Charging the full run to each order would count its cost twice. "
        : "The delivery plan uses output from earlier runs. "}
      The plan pairs {preferred.batches.join(", ")} with orders {orders(preferred)}.
    </p>}
    <p>{review.contradictedBy ? "Before the count, shipping from stock projected" : "Shipping from stock alone projects"} {money(direct.net)} ({orders(direct)}).
      {incumbent && incumbent.selected.length > 0 && <> The existing plan projects {money(incumbent.net)} ({incumbent.selected.join(", ")}).</>}</p>
    {incumbent && review.complete && !review.contradictedBy && review.exchange && <div>
      {!selected && <p>Review this alternative separately. The funded choice and profit gap stay unchanged.</p>}
      <strong>{review.exchange.stage === "check" ? "Unpriced possibility" : "Draft for review"} · {review.exchange.releases ? (review.exchange.releases.some(v => v.at) ? "Dated exchanges" : "Joint release") : review.exchange.term}</strong>
      {review.exchange.releases ? <div>
        {review.exchange.releases.some(v => v.at)
          ? <p>Before {review.exchange.until} and before dispatch, require permission and binding terms from every supplier. Secure all invoices before the first exchange. Require full funding and independent inspection at each date. If any party declines, keep the funded schedule.</p>
          : <p>Confirm every supplier by {review.exchange.until}. Release together at {review.exchange.at} only if every party agrees and every inspection passes. Otherwise keep the funded schedule.</p>}
        <ul>{review.exchange.releases.map(x => <li key={x.batch}>
          <strong>{x.party} · {x.batch}</strong>{x.at && <> · {x.at}</>} · {x.inspector} inspects {x.orders.join(", ")}. Offset {money(x.offset)}.
          {x.directPayment && <> {x.directPayment.legs.map(l=>l.buyer + " pays " + money(l.amount) + " on " + l.order).join(", ")}. Discounts {money(x.directPayment.discount)}.</>}
          {" "}We pay {money(x.directPayment?.ownPayment ?? x.payable)}. Inspection {money(x.fee)}. Concession {money(x.premium)}.
        </li>)}</ul>
      </div> : <p>By {review.exchange.until}, check common title, inspection and the cash minimum.
        One possible arrangement would hold {review.exchange.orders.join(", ")} in custody for simultaneous release against {review.exchange.batch} on {review.exchange.at}.
        An offset of {money(review.exchange.offset)} would leave {money(review.exchange.payable)} payable.
        {review.exchange.inspector && <> Verify each quantity and grade with {review.exchange.inspector}.</>}</p>}
      {review.exchange.directPayment && <div>
        <strong>Pay the supplier directly at release</strong>
        <ul>{review.exchange.directPayment.legs.map(leg => <li key={leg.order}>{leg.buyer} · {leg.order} · {money(leg.amount)} after a discount of {money(leg.discount)}. Funds ready by {leg.readyAt}.</li>)}</ul>
        <p>Require irrevocable payment of {money(review.exchange.directPayment.total)} to {review.exchange.party} at release on {review.exchange.at}. Record both ends of the payment window.
          We would pay the remaining {money(review.exchange.directPayment.ownPayment)}. Deduct the discounts once and remove the original collections.</p>
      </div>}
      {review.exchange.substitutes && <details>
        <summary>Alternative invoices at the same margin</summary>
        <p>Use only one set, chosen before signing. If a party refuses, withdraw every set.</p>
        <ul>{review.exchange.substitutes.map(x => <li key={x.orders.join(",")}>{x.orders.join(", ")} · offset {money(x.offset)} · payable {money(x.payable)} · cash needed {money(x.cash)}
          {x.directPayment && <> · {x.directPayment.legs.map(l => l.buyer + " pays " + money(l.amount) + " on " + l.order).join(", ")} · we pay {money(x.directPayment.ownPayment)}</>}
        </li>)}</ul>
      </details>}
      {review.exchange.diligence && <p>Resolve by {review.exchange.diligence.by}. The review costs {money(review.exchange.diligence.cost)}.
        A failure costs a further {money(review.exchange.diligence.failureCost)}, leaving {money(review.exchange.diligence.onFailure)} net on the fallback.
        At the stated {review.exchange.diligence.passBps / 100}% success rate, the weighted estimate is {money(review.exchange.diligence.expectedNet)}.</p>}
      <p>Gross outlay {money(review.exchange.gross)} includes {money(review.exchange.premium)} in concessions and {money(review.exchange.fee)} for inspection.
        Cash needed {money(review.exchange.cash)}. Conditional net {money(review.exchange.conditionalNet)} versus {money(review.exchange.versus)}.
        {review.exchange.stage === "check" && " Assumes zero fees and the full eligible debit. Do not spend money on this check."}
        {" "}No permission, signed terms or earnings established.</p>
    </div>}
    {missingBuyer && <p>One market to test before {missingBuyer.decideBefore} · {missingBuyer.batch} would also yield {missingBuyer.units} units of {missingBuyer.sku}.
      The existing orders would net {money(missingBuyer.beforeSale)} on that schedule.
      A new sale must add more than {money(missingBuyer.netToTie)} after all costs.
      No buyer or right to sell has been verified.</p>}
    {missingInput && <p>Can the team free {missingInput.extra} more {missingInput.extra === 1 ? "unit" : "units"} of {missingInput.sku} by {missingInput.by} for orders {missingInput.orders.join(", ")}?
      To improve the decision, the total added cost must stay below {money(missingInput.costToTie)} and the extra cash needed cannot exceed {money(missingInput.availableOutlay)}.
      No value credited until the source, timing and cost are verified.</p>}
    {review.otherCheck && !review.contradictedBy && <p>If the first right is lost, checking {review.otherCheck.term} instead
      projects {money(review.otherCheck.expected)} after the fee. Reserve {money(review.otherCheck.outlay)}.
      The decision is due {review.otherCheck.decisionAt}.</p>}
    {joint && !review.contradictedBy && <div>
      <p>{joint.later ? <>Request both checks up front. Expect {joint.terms[0]} at {joint.decisionAt} and {joint.terms[1]} at {joint.later.decisionAt}.</>
        : <>Check {joint.terms.join(" and ")} together by {joint.decisionAt}.</>} Both fees total {money(joint.cost)}.
        The two estimates are {joint.rates.map(rate => rate / 100 + "%").join(" and ")}.
        They leave the chance of both grants between {joint.overlap.map(rate => rate / 100 + "%").join(" and ")}.</p>
      <p>With fees deducted the forecast ranges from {money(joint.lower)} to {money(joint.upper)}.
        The best plan using at most one check projects {money(joint.fallback)}.</p>
      <p>Commit before either answer · {[...joint.common.batches, ...joint.common.orders].join(", ") || "nothing"}.</p>
      {joint.later && <p>Through the second reply, including work already started
        <br />If {joint.terms[0]} is refused · {[...joint.later.afterRefusal.batches, ...joint.later.afterRefusal.orders].join(", ") || "nothing"}
        <br />If granted · {[...joint.later.afterAcceptance.batches, ...joint.later.afterAcceptance.orders].join(", ") || "nothing"}</p>}
      <p>No payment or commitment authorized.</p>
      {[joint.neither, joint.first, joint.second, joint.both].map((plan, i) =>
        <p key={i}>{["Neither", joint.terms[0], joint.terms[1], "Both"][i]} · {orders(plan)} · {money(plan.net)} before check fees</p>)}
    </div>}
    {wait && !review.contradictedBy && <div>
      {wait.common?.firstUse && <p>Before the answer on {wait.decisionAt}, both outcomes require {[
        ...wait.common.batches, ...wait.common.orders,
      ].join(", ")}. First commitment · {wait.common.firstUse}. Gross outlay before the answer · {money(wait.common.outlay)} plus the check.
        Stopping all work for the answer would project {money(wait.stopAll ?? null)}.</p>}
      <p>Checking {wait.term} costs {money(wait.cost)}. At {wait.passBps / 100}% estimated acceptance,
        the plan projects {money(wait.expected)} after this cost. The answer is due {wait.decisionAt}.</p>
      <p>Accepted · {orders(wait.ifAccepted)} at {money(wait.ifAccepted.net)} before the check cost.
        Refused · {wait.ifRefused.orders.length ? orders(wait.ifRefused) : "no deliveries"} at {money(wait.ifRefused.net)} before the check cost.
        {wait.refusalAfterCheck !== undefined && <> Refusal would leave {money(wait.refusalAfterCheck)} after the check.</>}</p>
      {wait.minimumPassBps !== undefined && <p>{wait.minimumPassBps === null
        ? "Even certain acceptance cannot beat the best immediate alternative."
        : "Estimated acceptance must reach " + wait.minimumPassBps / 100 + "% to beat the best immediate alternative."}
        {" "}No payment or commitment authorized.</p>}
    </div>}
    {review.contradictedBy && (review.shortfalls ??
      [{ sku:threshold?.sku, units:threshold?.units, observed:review.observedLimit }]).map(s =>
      <p key={s.sku}>Counted {s.observed} free units of {s.sku}. This plan requires {s.units}. The earlier projection has been withdrawn.</p>)}
    {!review.contradictedBy && threshold && <p>Verify at least {threshold.units} free {threshold.units === 1 ? "unit" : "units"} of {threshold.sku}.
      {threshold.contingent
        ? <> With one fewer, the order book favors checking {threshold.contingent.term} at {money(threshold.contingent.expected)} expected.</>
        : <> With one fewer, the order book falls back to {orders(threshold.ifShort)} at {money(threshold.ifShort.net)}.</>}
    </p>}
    <details>
      <summary>Costs, competing orders and sources</summary>
      {review.inputSearch && !review.inputSearch.complete && <p>Search for changes to scarce inputs stopped at the calculation limit.</p>}
      <p>Immediate schedule · {orders(immediate)} at {money(immediate.net)}.
        {review.complete && <> Alternative · {orders(alternative)} at {money(alternative.net)}.</>}</p>
      <p>{joint ? "If both are accepted, proceeds of " : wait?.preferred ? "If accepted, proceeds of " : "Proceeds of "} {money(preferred.proceeds)} less costs of {money(preferred.costs)}.
        Gross cash to protect across outcomes · {money(proposal.cashRequired)}.</p>
      {wait?.common && <p>The refusal would give up {money(wait.delayLoss)} against the immediate schedule before the check cost.
        {wait.ifRefused.batches.length > 0 && <> Runs on refusal · {wait.ifRefused.batches.join(", ")}.</>}
        {" "}Gross outlay by outcome before the check · {money(wait.ifAccepted.outlay)} if accepted and {money(wait.ifRefused.outlay)} if refused.</p>}
      {preferred.firstUse && <p>First use · {preferred.firstUse}. Collection due by {preferred.collectBy}.</p>}
      {review.flows.map(f => <p key={f.batch + ":" + f.sku}>{f.batch} {f.quantity < 0 ? "uses" : "produces"} {Math.abs(f.quantity)} {f.sku} · {f.at}</p>)}
      {preferred.terms.length > 0 && <p>Required terms · {preferred.terms.join(", ")}</p>}
      {review.rights.map(t => <p key={t.id}>Without {t.id}, the order book projects {money(t.without)} ({t.displaced.join(", ") || "idle"}).
        The separate access fee is {money(t.fee)}. This schedule ties that fallback at {money(t.economicLimit)}.
        Funding caps the fee at {money(t.fundingLimit)}.</p>)}
      {review.excluded.length > 0 && <p>Outside current terms or dates · {review.excluded.join(", ")}</p>}
      {review.blockedInputs.length > 0 && <p>Short in at least one combination · {review.blockedInputs.join(", ")}</p>}
      {review.contradictedBy && <p>Conflicting read · {review.contradictedBy}</p>}
      {review.reconsideredAfter && <p>Repriced after read · {review.reconsideredAfter}</p>}
      <p>Evidence versions · {review.versions.join(", ")}</p>
      <small>Estimates from available records. Check rights, quality, costs and acceptance before commitment. No sale or cash verified.</small>
    </details>
  </section>
}
