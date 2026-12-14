"use client"

import type { CanvasWorkRefresh } from "./canvas-work-refresh"
import type { ReviewedWorkspace } from "./canvas-read-cut"
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react"
import type { IcWorkspace, UnderwritingWorkspace, WorkAggregateView } from "../product/contracts"
import { reviewFacts, words, type Citation } from "./decision-review"
import { IcVoteControl } from "./IcVoteControl"
import "./decision-review.css"

const CitationReader = lazy(() => import("./CitationReader").then(module => ({ default: module.CitationReader })))

function At({ time }: { time: string }) {
  return <time dateTime={time}>{new Date(time).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")}</time>
}

export function SourceDialog({ citation, live, close }: { citation: Citation; live?: () => boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    const opener = document.activeElement
    element.showModal()
    return () => {
      element.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return <dialog className="ct-review-dialog" aria-label="Cited evidence" ref={dialog} onCancel={event => { event.preventDefault(); close() }}>
    <button type="button" onClick={close}>Close evidence</button>
    <Suspense fallback={<p role="status">Opening the cited source…</p>}><CitationReader key={JSON.stringify(citation)} citation={citation} live={live} /></Suspense>
  </dialog>
}

export type ReviewState = { workRefresh?: CanvasWorkRefresh; recheckVote?: (signal: AbortSignal) => Promise<ReviewedWorkspace>; href: string | null; historical: boolean; canVote: boolean; generation?: number; isLive?: () => boolean; withdraw?: () => void; gap?: string | null }

export function DecisionReview({ ic, underwriting, work, review, ready, onRefresh, onGovernance }: {
  ic: IcWorkspace; underwriting?: UnderwritingWorkspace | null; work?: WorkAggregateView | null
  review: ReviewState; ready: boolean; onRefresh: () => void; onGovernance: () => void
}) {
  const [inspection, inspect] = useState<{ ref: Citation; generation?: number } | null>(null)
  const { previous, pin, constraints, boundaries, citations, failure } = reviewFacts(ic,
    review.historical ? null : underwriting, review.gap || review.historical ? null : work)
  const visible = !review.gap || review.historical
  const canVote = ready && !review.historical && !previous && review.canVote
  const canRenew = ready && previous && ic.controls.readyForReview && !review.historical
  const next = !ready || review.historical ? "Inspection only" : canVote ? "Review your vote"
    : canRenew ? "Renew committee review" : ic.decision?.decision ? words(ic.decision.decision)
    : ic.controls.recordDissent ? "Record dissent" : "Inspect committee record"
  const recommendation = ic.currentRecommendation
  const changes = ic.canvasEvidence?.documents.filter(row => row.currentVersionId && row.currentVersionId !== row.pinnedVersionId) ?? []
  const current = inspection && inspection.generation === review.generation && citations.some(ref =>
    ref.documentId === inspection.ref.documentId && ref.anchorHash === inspection.ref.anchorHash &&
    ref.documentVersionId === inspection.ref.documentVersionId && ref.anchorId === inspection.ref.anchorId &&
    ref.byteSha256 === inspection.ref.byteSha256 && ref.historical === inspection.ref.historical &&
    ref.context === inspection.ref.context &&
    (review.historical ? !inspection.ref.comparison :
      ref.comparison?.versionId === inspection.ref.comparison?.versionId &&
      ref.comparison?.byteSha256 === inspection.ref.comparison?.byteSha256))
  const controls = Object.keys(ic.controls).filter(key => ic.controls[key] === true && (key !== "recordVote" || canVote))
    .map(key => key === "readyForReview" ? "mark ready for review" : key === "createRecommendation" ? "create a recommendation"
      : key === "recordVote" ? "record a vote" : key === "prepareDecisionProposal" ? "prepare a decision proposal" : words(key))
  return <section aria-label="Decision review" className="ct-review" data-packet={ic.packetRevision?.id} data-review-state={canVote ? "vote" : canRenew ? "renew" : "inspect"}>
    <div className="ct-review__lead">
      <p className="ct-eyebrow">{review.historical ? "HISTORICAL REVIEW" : previous ? "PACKET CHANGED" : "COMMITTEE REVIEW"} · <At time={ic.asOf} /></p>
      <h3>{next}</h3>
      {review.gap ? <p role="status">{review.gap}</p> : null}
      {recommendation && <p><strong>{previous || review.historical ? "Earlier recommendation" : "Recommendation"} · {words(recommendation.outcome ?? "unavailable")}</strong> — {recommendation.rationale}</p>}
    </div>
    <dl className="ct-review__facts">
      <div><dt>Binding checks</dt><dd>{constraints.length ? constraints.map(words).join(" · ")
        : "No committee blocker reported. Execution rights must be verified separately."}</dd></div>
      <div><dt>What changed</dt><dd aria-live="polite">{ic.packetRevision?.changedSections.length
        ? ic.packetRevision.changedSections.map(words).join(" · ") : previous ? "The reviewed evidence changed." : "No reported packet difference."}
        {changes.map(row => <p key={row.pinnedVersionId}>Cited …{row.pinnedVersionId.slice(-8)} → latest …{row.currentVersionId?.slice(-8)}</p>)}</dd></div>
      <div><dt>Who may act</dt><dd>{ready && controls.length && !review.historical
        ? "You may " + new Intl.ListFormat("en", { type: "conjunction" }).format(controls) + "." : "No current action verified for you."}
        {ic.conditions.filter(item => item.required && item.ownerEmployeeId && item.state === "PENDING").map(item =>
          <p key={item.id}>{item.title} · {item.ownerEmployeeId === ic.viewer.employeeId ? "You" : item.ownerEmployeeId}</p>)}</dd></div>
      <div><dt>Next deadline</dt><dd>{boundaries.length ? boundaries.map(({at,label},i) => <p key={i}>
        {Date.parse(at) <= Date.parse(ic.asOf) ? "Elapsed · " : ""}{label} · <At time={at} /></p>) : "No binding date supplied."}
        <p>No verified lead time for a safe start.</p></dd></div>
      <div><dt>Nearest failing alternative</dt><dd>{failure && visible ? <details><summary>{failure.failures[0].message} · {failure.changed.length} changed inputs</summary>
        <p>Fewest changed inputs among evaluated runs in this model and time. This comparison changes no records.</p>
        <p>{failure.changed.join(", ")} · {failure.run.id}</p>
        {failure.failures.map(check => <p key={check.nodeId}>{check.code} · {check.message}</p>)}</details> : "No comparable failed check verified."}</dd></div>
      <div><dt>What would be displaced</dt><dd>{canRenew ? "Earlier votes stay on the previous packet and will not count in the next round." : "No displaced commitment is identified by this record."}</dd></div>
    </dl>
    {ic.votes.length > 0 && <details><summary>Recorded votes · {ic.votes.length}</summary><ol>{ic.votes.map(vote =>
      <li key={vote.id}><strong>{vote.choice}</strong> · {vote.employeeId === ic.viewer.employeeId ? "You" : vote.employeeId}
        <p>{previous || review.historical || vote.packetRevisionId !== ic.packetRevision?.id || vote.votingBasisVersion !== ic.case.votingBasisVersion ? "Historical vote" : "Reviewed packet"} · basis {String(vote.votingBasisVersion ?? "unknown")}</p>
        <code>{String(vote.packetRevisionId ?? "No packet recorded")}</code>
        <p>Memo {String(vote.memoId ?? "unknown")} · run {String(vote.underwritingRunId ?? "unknown")}</p>
        {vote.recordedAt && <At time={vote.recordedAt} />}</li>)}</ol></details>}
    {visible && pin && <details><summary>Reviewed run · {words(pin.validity)} · <At time={pin.worldAt} /></summary>
      <code>{pin.id}</code>{pin.result?.checks.map(check => <p key={check.nodeId}>{check.passed ? "Pass" : "Failed"} · {check.message}</p>)}</details>}
    <div className="ct-review__actions">
      {visible && citations.map(ref => <button type="button" key={JSON.stringify(ref)}
        onClick={() => inspect({ ref: review.historical ? { ...ref, comparison: undefined } : ref, generation: review.generation })}>Open {ref.historical ? "earlier " : ""}citation · {ref.anchorId}{ref.comparison && !review.historical ? " · Compare versions" : ""}</button>)}
      <button type="button" onClick={onGovernance}>{canRenew ? "Open review controls" : "Committee record"}</button>
    </div>
    {visible && current && <SourceDialog citation={inspection.ref} live={review.isLive} close={() => inspect(null)} />}
    {!review.historical && ic.case.state === "VOTING" && !ic.underwriting?.eligibilityBlockers.includes("ENTRY_SOURCE_SUPERSEDED")
      ? <IcVoteControl workspace={ic} writable={canVote} previous={previous} recheckVote={review.recheckVote} isLive={review.isLive} generation={review.generation} onRefresh={onRefresh} /> : null}
  </section>
}
