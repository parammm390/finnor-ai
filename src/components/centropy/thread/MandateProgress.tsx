import type { WorkAggregateView } from "../product/contracts"

export function MandateProgress({ value, compact = false }: { value: NonNullable<WorkAggregateView["mandateProgress"]>; compact?: boolean }) {
  const { mandate, measures, next, unknowns, capacity, policy, decisionRead } = value
  const money = (n: string | null) => {
    if (n === null) return "Unavailable"
    const [whole, fraction] = n.split(".")
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "")
    return [mandate.reportingCurrency, grouped].filter(Boolean).join(" ")
  }
  const schedule = value.proposals.find(p => p.production && value.selected.includes(p.key))
  const interval = (v: typeof measures.netProfit) => !v || v.lower === v.upper ? money(v?.lower ?? null) : money(v.lower) + " to " + money(v.upper)
  return <details className="ct-mandate" open={!compact}>
    <summary>Verified net profit · {interval(measures.netProfit)}
      {compact && schedule && <small> · Order forecast {money(schedule.projectedNet)}</small>}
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
    {!schedule && value.proposals.some(p => p.production?.contradictedBy) &&
      value.proposals.filter(p => value.selected.includes(p.key)).map(p =>
        <p key={p.key}>Now investigating {p.lever} · {money(p.projectedNet)} projected.</p>)}
    {value.proposals.map(p => p.production && <ProductionDecision key={p.key} proposal={p}
      selected={value.selected.includes(p.key)} money={money} />)}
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
      <p>Check {joint.terms.join(" and ")} together by {joint.decisionAt}. Both fees total {money(joint.cost)}.
        The two estimates are {joint.rates.map(rate => rate / 100 + "%").join(" and ")}.
        They leave the chance of both grants between {joint.overlap.map(rate => rate / 100 + "%").join(" and ")}.</p>
      <p>With fees deducted the forecast ranges from {money(joint.lower)} to {money(joint.upper)}.
        The best plan using at most one check projects {money(joint.fallback)}.</p>
      <p>Commit before either answer · {[...joint.common.batches, ...joint.common.orders].join(", ") || "nothing"}.</p>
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
