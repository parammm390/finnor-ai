import type { WorkAggregateView } from "../product/contracts"

export function MandateProgress({ value, compact = false }: { value: NonNullable<WorkAggregateView["mandateProgress"]>; compact?: boolean }) {
  const { mandate, measures, next, unknowns, capacity, policy, decisionRead, organization } = value
  const money = (n: string | null) => {
    if (n === null) return "Unavailable"
    const [whole, fraction] = n.split(".")
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction ? "." + fraction : "")
    return [mandate.reportingCurrency, grouped].filter(Boolean).join(" ")
  }
  const interval = (v: typeof measures.netProfit) => !v || v.lower === v.upper ? money(v?.lower ?? null) : money(v.lower) + " to " + money(v.upper)
  const displayKey = (key: string) => value.proposals.find(p => p.key === key)?.lever ?? key
  const internal = value.selected.includes("capacity/internal") ? capacity?.internal : undefined
  const flexibility = internal?.flexibility ?? capacity?.flexibility
  const compared = internal ? value.proposals.find(p => p.key === "capacity/internal") : undefined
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
    {organization && <section aria-label="Current investigation">
      <strong>{organization.mode === "parallel" ? "Independent reviews" : "Shared review"}</strong>
      <p>{organization.reason}</p>
      {organization.groups.map(group => <details key={group.keys[0]}>
        <summary>{group.keys.map(displayKey).join(" + ")} · {group.status === "checked" ? "Analysis ready" :
          group.status === "pending" ? "Pending" : "Reviewer needed"}</summary>
        <p>Start before {group.latestStartAt} · Fallback · {group.fallback}</p>
        {group.exposedNet !== undefined && group.substituteNet !== undefined && <p>
          If this evidence is lost, {money(group.exposedNet)} of the forecast is at risk.
          The best substitute is {group.substitute?.map(i => value.proposals[i]?.lever).join(" + ") || "to hold"} at {money(group.substituteNet)}.
        </p>}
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
        {item.allocation && value.selected.includes(item.key) && <details>
          <summary>Forecast at stake · {money(item.allocation.foregoneNet)}</summary>
          {item.estimate && <p>Contribution {money(item.estimate.contribution)} less incremental costs {money(item.estimate.incrementalCost)}.</p>}
          <p>Best plan without this option · {item.allocation.alternative.map(i => value.proposals[i]?.lever).join(" + ") || "Hold"} · {money(item.allocation.alternativeNet)}</p>
          {item.allocation.latestStartAt && <p>Start before {item.allocation.latestStartAt}</p>}
          <small>Mandate revision {value.revision} · Authority revision {value.authorityRevision ?? "unavailable"}. Forecast only.</small>
        </details>}
        {item.objections.length > 0 && <p>{item.objections.join(". ")}</p>}
        <small>Source · {item.source}</small>
      </div>)}
    </details>}
  </details>
}
