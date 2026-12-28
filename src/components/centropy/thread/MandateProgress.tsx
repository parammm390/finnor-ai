import { useState } from "react"
import { replayRecipe, switchScenarios, type RepairFinding } from "../../../../finnor-os/packages/shared-types/src/repair-rule"
import type { ResearchSignal } from "../../../../finnor-os/packages/shared-types/src/mission-ports"
import type { WorkAggregateView } from "../product/contracts"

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
        {(value.research ?? []).map(r => r.repair && item.key === "repair/" + r.versionId &&
          item.source === "evidence_source_version:" + r.versionId
          ? <RepairSample key={value.mandate.workInputId + r.versionId} finding={r.repair} /> : null)}
        <small>Source · {item.source}</small>
      </div>)}
    </details>}
  </details>
}
