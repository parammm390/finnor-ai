"use client"

import { useLayoutEffect, useState } from "react"
import { z } from "zod"
import { decisionHistory, originalPreparation, verifyFinance } from "../../../../finnor-os/apps/api/lib/desk-decision-view"
import { getCurrentSessionKey, getVerifiedWorkspaceIdentity } from "../lib/centropy-auth"
import { SourceDialog } from "./DecisionReview"
import type { Citation } from "./decision-review"
import { exactCapitalAmount } from "./capital-formation-view"
import { CommercialComparison } from "./CommercialComparison"
import "./decision-review.css"

const identity = z.object({ tenantId: z.uuid(), employeeId: z.uuid() })
const observation = z.object({
  effectId: z.uuid(), decisionDigest: z.string(), sourceVersionId: z.uuid(), planRevisionId: z.uuid(),
  readbacks: z.array(z.object({
    classification: z.string(), checkedAt: z.iso.datetime(),
    evidence: z.object({ observed: z.object({ postedCreditMinor: z.string().regex(/^\d+$/).optional() }).nullish() }),
  })),
})

const fields = [
  ["eligible_units", "Eligible units"], ["cap_minor_units", "Credit cap"], ["cost_minor_units", "Cost"],
  ["processing_minutes", "Processing minutes"], ["exercise_deadline_at", "Exercise deadline"],
] as const

export function DecisionHistory({ history, workId, commitments, isCurrent, started }: {
  history: unknown; workId: string; commitments: unknown; isCurrent: () => boolean; started: number
}) {
  const [inspection, inspect] = useState<{ digest: string; citation: Citation } | null>(null)
  const session = getCurrentSessionKey()
  const viewer = identity.safeParse(session && getVerifiedWorkspaceIdentity(session)).data
  const d = decisionHistory.safeParse(history).data
  const commercial = d?.commercial
  const proposal = commercial?.exploration.result
  const limit = commercial ? Math.min(Date.parse(commercial.latestExclusive), Date.parse(commercial.deadlineAt),
    Date.parse(commercial.exploration.result.assumptions.terms.commitBy),
    proposal?.alternatives.find(a => a.key === proposal.proposal)?.latest ?? Infinity)
    : d?.rebate ? Date.parse(d.rebate.latestExclusive) : d?.monitoredRebate ? Date.parse(d.monitoredRebate.latestExclusive) : Infinity
  const expires = d ? started + limit - Date.parse(d.checkedAt) : Infinity
  const [tick, update] = useState(0)
  useLayoutEffect(() => {
    const remaining = expires - performance.now()
    if (!Number.isFinite(remaining) || remaining <= 0) return
    const timer = setTimeout(() => update(n => n + 1), Math.ceil(Math.min(remaining, 2_147_483_647)))
    return () => clearTimeout(timer)
  }, [expires, tick])
  if (!viewer || !d || d.workId !== workId || d.tenantId !== viewer.tenantId || d.employeeId !== viewer.employeeId)
    return <p role="status">The current decision history could not be verified.</p>
  const live = () => isCurrent() && getCurrentSessionKey() === session && performance.now() < expires
  const item = Array.isArray(commitments) && commitments.length === 1 ? commitments[0] : null
  const obligation = observation.safeParse(item).data
  const finance = obligation?.planRevisionId === d.planRevisionId ? verifyFinance(d.finance, workId, item) : null
  const gross = finance?.gross
  const destination = gross?.currentDestination
  const held = finance?.status === "RECONCILIATION_REQUIRED"
  const prepared = originalPreparation(d, item)
  const watch = d.monitoredRebate?.workId === workId && live() && !d.rebate && !d.commercial && !d.finance
    && Array.isArray(commitments) && commitments.length === 0 ? d.monitoredRebate : null
  const currency = watch?.economics.currency
  const digits = currency ? new Intl.NumberFormat(undefined, { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2 : 0
  const amount = (minor: string) => (minor.startsWith("-") ? "−" : "") + exactCapitalAmount(minor.replace(/^-/, ""), digits, currency ?? "")
  const rebate = prepared && d.rebate && live() && obligation?.decisionDigest === d.rebate.decisionDigest &&
    obligation.sourceVersionId === d.rebate.versionId && obligation.planRevisionId === d.planRevisionId ? d.rebate : watch
  const values = rebate?.originalDecision.calculation
  const terms = commercial && live() && commercial.workId === workId && commercial.workInputId === d.workInputId &&
    commercial.employeeId === viewer.employeeId && commercial.tenantId === viewer.tenantId &&
    commercial.objectiveLoopId === d.objectiveLoopId && commercial.planRevisionId === d.planRevisionId &&
    commercial.plannerAttemptId === d.plannerAttemptId && commercial.authorityRevision === d.authorityRevision
  return <section className="ct-review" aria-label="Decision history">
    <div className="ct-review__lead">
      <p className="ct-record-date">Checked <time dateTime={d.checkedAt}>{new Date(d.checkedAt).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
      })}</time></p>
      <h3 role="status">{held ? "Reconciliation required" : gross ? "Gross posting matched"
        : watch ? "Supplier rebate changed" : terms || rebate ? "Terms for review" : "Current finance status unverified"}</h3>
      {gross && <p><span className="ct-facts"><span>{gross.grossCreditMinor} {gross.currency} minor units</span><span>{gross.entityId}</span><span>{gross.postingDate}</span></span></p>}
      {held && <p>The earlier receipt stays in history. The current match has been withdrawn.</p>}
      {held && obligation?.readbacks.filter(b => b.classification === "divergent").map((b, i) =>
        <p key={i}><span className="ct-facts"><span>Conflicting destination read</span><span>{b.checkedAt}</span></span>{b.evidence.observed?.postedCreditMinor && <> {b.evidence.observed.postedCreditMinor} minor units</>}</p>)}
      {watch ? <>
        <p className="ct-review__change">Net rebate <strong>{amount(watch.economics.incumbentNetMinor)} → {amount(watch.economics.revisedNetMinor)}</strong></p>
        <p>{watch.originalDecision.recommendation === "switch_to_revised"
          ? "The revised offer is preferable under the current terms." : "Keep the prior offer under the current terms."}
          {" "}This watch is read-only. No supplier action was authorized.</p>
      </> : <p>Collection unverified. Net profit and incremental cash remain unknown.</p>}
    </div>
    {watch && values && <dl className="ct-review__facts">
      <div><dt>Gross rebate</dt><dd>{amount(values.incumbent.grossMinor)} → {amount(values.revised.grossMinor)}</dd></div>
      <div><dt>Cost</dt><dd>{amount(values.incumbent.terms.cost_minor_units)} → {amount(values.revised.terms.cost_minor_units)}</dd></div>
      <div><dt>Review before</dt><dd><time dateTime={watch.latestExclusive}>{new Date(watch.latestExclusive).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></dd></div>
      <div><dt>Monitoring deadline</dt><dd><time dateTime={watch.deadlineAt}>{new Date(watch.deadlineAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></dd></div>
    </dl>}
    {rebate && prepared && <dl className="ct-review__facts">
      <div><dt>Screened net change {rebate.economics.currency} minor units</dt>
        <dd>{rebate.economics.incumbentNetMinor} → {rebate.economics.revisedNetMinor}. Proposal only.</dd></div>
      <div><dt>Reviewed offer</dt><dd><span className="ct-facts"><span>{prepared.grossMinor} gross</span><span>{prepared.costMinor} cost.
        You can inspect these terms. Only the authorized owner can approve the exact effect.</span></span></dd></div>
      <div><dt>Competing commitment</dt><dd>The current alternative would displace the earlier opportunity.
        Total cost of {rebate.economics.defeatingTotalCostMinor} would defeat the improvement.</dd></div>
      <div><dt>Last safe review boundary</dt><dd>Before {rebate.latestExclusive}. Original deadline {rebate.deadlineAt}.</dd></div>
      <div><dt>Remaining</dt><dd><span className="ct-facts"><span>{rebate.remaining.actions} actions</span><span>{rebate.remaining.queries} queries</span><span>{rebate.remaining.steps} steps</span><span>{rebate.remaining.estimatedCostMicros} cost micros</span></span></dd></div>
    </dl>}
    {rebate && values && <details><summary>Changed terms and cited cells</summary>
      <div className="ct-review__terms" role="region" aria-label="Rebate comparison" tabIndex={0}>
      <table><caption>From the original offer to the revised offer {rebate.economics.currency} minor units</caption>
        <thead><tr><th scope="col">Term</th><th scope="col">Prior</th><th scope="col">Revised</th><th scope="col">Source</th></tr></thead>
        <tbody>{fields.map(([field, label]) => {
          const old = values.incumbent.citations[field]
          const next = values.revised.citations[field]
          const same = old.anchorId === next.anchorId
          return <tr key={field}>
            <th scope="row">{label}</th>
            <td>{values.incumbent.terms[field]}</td><td>{values.revised.terms[field]}</td>
            <td><button type="button" onClick={() => {
              if (!live()) return
              const source = same ? old : next
              inspect({ digest: rebate.decisionDigest, citation: {
                documentId: source.documentId, documentVersionId: source.versionId, byteSha256: source.byteSha256,
                anchorId: source.anchorId, anchorHash: source.anchorHash, context: label, historical: same,
                comparison: same ? { versionId: next.versionId, byteSha256: next.byteSha256, anchorHash: next.anchorHash } : undefined,
              } })
            }}>{same ? "Compare" : "Open revised"} {label.toLowerCase()}</button></td>
          </tr>
        })}</tbody>
      </table>
      </div>
      {inspection?.digest === rebate.decisionDigest && <SourceDialog citation={inspection.citation} live={live} close={() => inspect(null)} />}
    </details>}
    {terms && commercial && <CommercialComparison key={commercial.exploration.result.basis} view={commercial} live={live} />}
    {(commercial || d.rebate || d.monitoredRebate) && !terms && !rebate && <p role="status">The proposal needs a fresh owner read.</p>}
    <details><summary>Decision timeline and original conversation</summary>
      <ol className="ct-review__timeline">
        <li>{d.threadId && d.messageId ? <><a href={"/centropy/investigations/" + d.threadId}>Open original employee thread</a>
          <p><span className="ct-facts"><span>Thread {d.threadId}</span><span>message {d.messageId}</span></span></p></> : "Original conversation unavailable to this viewer."}
          <p><span className="ct-facts"><span>Work {d.workId}</span><span>input {d.workInputId}</span><span>objective {d.objectiveLoopId}</span></span></p></li>
        <li><span className="ct-facts"><span>Plan {d.planRevisionId}</span><span>attempt {d.plannerAttemptId ?? "Unavailable"}</span><span>rights revision {d.authorityRevision}</span></span></li>
        {prepared && <li><span className="ct-facts"><span>Original reservation {prepared.allocation.id}</span><span>{prepared.allocation.version}</span></span><p>Recorded against effect {prepared.effectId}. Recheck availability before any use.</p>
          <p><span className="ct-facts"><span>Source {prepared.sourceVersionId}</span><span>SHA-256 {prepared.sourceByteSha256}</span></span></p>
          {rebate && <p>Previous version {rebate.previousVersionId}. Its vote stays historical.</p>}</li>}
        {prepared && d.committee && d.committee.reservationId === prepared.allocation.id &&
          d.committee.versionId === prepared.sourceVersionId && <li>Committee decision {d.committee.decisionId}
            <p>Reviewed packet {d.committee.packet}</p>
            {d.committee.votes.map(v => <p key={v.id}><span className="ct-facts"><span>Historical vote {v.id}</span><span>{v.choice}</span><span>{v.recordedAt}</span></span></p>)}
            <p>Earlier votes cannot authorize another version.</p>
          </li>}
        {destination && <li><span className="ct-facts"><span>Funding basis</span><span>decision {destination.historicalVoteId ?? "Unavailable"}</span></span><p>Packet {destination.packetRevision ?? "Unavailable"}. This decision confers no new authority.</p>
          <p><span className="ct-facts"><span>Reservation {destination.reservation?.id ?? "Unverified"}</span><span>{destination.reservation ? "Settled and retained" : "Funding unverified"}</span></span></p>
          {destination.remainingBudget && <p><span className="ct-facts"><span>Remaining {destination.remainingBudget.quantity}</span><span>{destination.remainingBudget.unit}</span></span></p>}</li>}
        {destination && <li><span className="ct-facts"><span>Attempt {destination.attemptId}</span><span>sent {destination.sentAt}</span></span><p><span className="ct-facts"><span>Operation {destination.operationId}</span><span>independently observed {destination.checkedAt}</span></span></p></li>}
        {finance && <li><span className="ct-facts"><span>Posting {finance.postingRecordRef.id}</span><span>unit {finance.unitId}</span></span><p><span className="ct-facts"><span>Original deadline {gross?.originalDeadlineAt ?? finance.originalDeadlineAt}</span><span>checked {finance.asOf}</span></span></p>
          {finance.corrections.map(entry => <p key={entry.id}>Correction {entry.id}</p>)}</li>}
      </ol>
    </details>
  </section>
}
