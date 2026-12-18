"use client"

import { useLayoutEffect, useState } from "react"
import { z } from "zod"
import { decisionHistory, originalPreparation, verifyFinance } from "../../../../finnor-os/apps/api/lib/desk-decision-view"
import { getCurrentSessionKey, getVerifiedWorkspaceIdentity } from "../lib/centropy-auth"
import { SourceDialog } from "./DecisionReview"
import type { Citation } from "./decision-review"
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
    : d?.rebate ? Date.parse(d.rebate.latestExclusive) : Infinity
  const expires = d ? started + limit - Date.parse(d.checkedAt) : Infinity
  const [, update] = useState(0)
  useLayoutEffect(() => {
    const remaining = expires - performance.now()
    if (!Number.isFinite(remaining) || remaining <= 0) return
    const timer = setTimeout(() => update(n => n + 1), Math.ceil(Math.min(remaining, 2_147_483_647)))
    return () => clearTimeout(timer)
  }, [expires])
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
  const rebate = prepared && d.rebate && live() && obligation?.decisionDigest === d.rebate.decisionDigest &&
    obligation.sourceVersionId === d.rebate.versionId && obligation.planRevisionId === d.planRevisionId ? d.rebate : null
  const values = rebate?.originalDecision.calculation
  const terms = commercial && live() && commercial.workId === workId && commercial.workInputId === d.workInputId &&
    commercial.employeeId === viewer.employeeId && commercial.tenantId === viewer.tenantId &&
    commercial.objectiveLoopId === d.objectiveLoopId && commercial.planRevisionId === d.planRevisionId &&
    commercial.plannerAttemptId === d.plannerAttemptId && commercial.authorityRevision === d.authorityRevision
  return <section className="ct-review" aria-label="Decision history">
    <div className="ct-review__lead">
      <p className="ct-eyebrow">ORIGINAL WORK · <time dateTime={d.checkedAt}>{d.checkedAt}</time></p>
      <h3 role="status">{held ? "Reconciliation required" : gross ? "Gross posting matched"
        : terms || rebate ? "Terms for review" : "Current finance status unverified"}</h3>
      {gross && <p>{gross.grossCreditMinor} {gross.currency} minor units · {gross.entityId} · {gross.postingDate}</p>}
      {held && <p>The earlier receipt stays in history. The current match has been withdrawn.</p>}
      {held && obligation?.readbacks.filter(b => b.classification === "divergent").map((b, i) =>
        <p key={i}>Conflicting destination read · {b.checkedAt}
          {b.evidence.observed?.postedCreditMinor && <> · {b.evidence.observed.postedCreditMinor} minor units</>}</p>)}
      <p>Collection unverified. Net profit and incremental cash remain unknown.</p>
    </div>
    {rebate && prepared && <dl className="ct-review__facts">
      <div><dt>Screened net change · {rebate.economics.currency} minor units</dt>
        <dd>{rebate.economics.incumbentNetMinor} → {rebate.economics.revisedNetMinor}. Proposal only.</dd></div>
      <div><dt>Reviewed offer</dt><dd>{prepared.grossMinor} gross · {prepared.costMinor} cost.
        You can inspect these terms. Only the authorized owner can approve the exact effect.</dd></div>
      <div><dt>Competing commitment</dt><dd>The current alternative would displace the earlier opportunity.
        Total cost of {rebate.economics.defeatingTotalCostMinor} would defeat the improvement.</dd></div>
      <div><dt>Last safe review boundary</dt><dd>Before {rebate.latestExclusive}. Original deadline {rebate.deadlineAt}.</dd></div>
      <div><dt>Remaining</dt><dd>{rebate.remaining.actions} actions · {rebate.remaining.queries} queries · {rebate.remaining.steps} steps · {rebate.remaining.estimatedCostMicros} cost micros</dd></div>
    </dl>}
    {rebate && values && <details><summary>Changed terms and cited cells</summary>
      <table><caption>From the original offer to the revised offer · {rebate.economics.currency} minor units</caption>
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
      {inspection?.digest === rebate.decisionDigest && <SourceDialog citation={inspection.citation} live={live} close={() => inspect(null)} />}
    </details>}
    {terms && commercial && <CommercialComparison key={commercial.exploration.result.basis} view={commercial} live={live} />}
    {(commercial || d.rebate) && !terms && !rebate && <p role="status">The proposal needs a fresh owner read.</p>}
    <details><summary>Decision timeline and original conversation</summary>
      <ol className="ct-review__timeline">
        <li>{d.threadId && d.messageId ? <><a href={"/centropy/investigations/" + d.threadId}>Open original employee thread</a>
          <p>Thread {d.threadId} · message {d.messageId}</p></> : "Original conversation unavailable to this viewer."}
          <p>Work {d.workId} · input {d.workInputId} · objective {d.objectiveLoopId}</p></li>
        <li>Plan {d.planRevisionId} · attempt {d.plannerAttemptId ?? "Unavailable"} · rights revision {d.authorityRevision}</li>
        {prepared && <li>Original reservation {prepared.allocation.id} · {prepared.allocation.version}
          <p>Recorded against effect {prepared.effectId}. Recheck availability before any use.</p>
          <p>Source {prepared.sourceVersionId} · SHA-256 {prepared.sourceByteSha256}</p>
          {rebate && <p>Previous version {rebate.previousVersionId}. Its vote stays historical.</p>}</li>}
        {prepared && d.committee && d.committee.reservationId === prepared.allocation.id &&
          d.committee.versionId === prepared.sourceVersionId && <li>Committee decision {d.committee.decisionId}
            <p>Reviewed packet {d.committee.packet}</p>
            {d.committee.votes.map(v => <p key={v.id}>Historical vote {v.id} · {v.choice} · {v.recordedAt}</p>)}
            <p>Earlier votes cannot authorize another version.</p>
          </li>}
        {destination && <li>Funding basis · decision {destination.historicalVoteId ?? "Unavailable"}
          <p>Packet {destination.packetRevision ?? "Unavailable"}. This decision confers no new authority.</p>
          <p>Reservation {destination.reservation?.id ?? "Unverified"} · {destination.reservation ? "Settled and retained" : "Funding unverified"}</p>
          {destination.remainingBudget && <p>Remaining {destination.remainingBudget.quantity} · {destination.remainingBudget.unit}</p>}</li>}
        {destination && <li>Attempt {destination.attemptId} · sent {destination.sentAt}
          <p>Operation {destination.operationId} · independently observed {destination.checkedAt}</p></li>}
        {finance && <li>Posting {finance.postingRecordRef.id} · unit {finance.unitId}
          <p>Original deadline {gross?.originalDeadlineAt ?? finance.originalDeadlineAt} · checked {finance.asOf}</p>
          {finance.corrections.map(entry => <p key={entry.id}>Correction {entry.id}</p>)}</li>}
      </ol>
    </details>
  </section>
}
