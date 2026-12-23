"use client"

import type { CanvasWorkRefresh } from "./canvas-work-refresh"
import type { CanvasCut, ReviewedWorkspace } from "./canvas-read-cut"
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react"
import type { IcWorkspace, UnderwritingWorkspace } from "../product/contracts"
import { reviewFacts, words, type Citation } from "./decision-review"
import { IcVoteControl } from "./IcVoteControl"
import { IcRecusalControl } from "./IcRecusalControl"
import { IcDebtCapacityHandoff } from "./IcDebtCapacityHandoff"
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
  ic: IcWorkspace; underwriting?: UnderwritingWorkspace | null; work?: CanvasCut["work"]
  review: ReviewState; ready: boolean; onRefresh: () => void; onGovernance: () => void
}) {
  const [inspection, inspect] = useState<{ ref: Citation; generation?: number } | null>(null)
  const { previous, pin, constraints, boundaries, citations, failure } = reviewFacts(ic,
    review.historical ? null : underwriting, review.gap || review.historical ? null : work)
  const visible = !review.gap || review.historical
  const superseded = Boolean(ic.debtCapacityHandoff) || ic.underwriting?.eligibilityBlockers.includes("ENTRY_SOURCE_SUPERSEDED")
  const canVote = ready && !review.gap && !review.historical && !previous && !superseded && review.canVote && ic.controls.recordVote
  const canRenew = ["VOTING", "CONDITIONS_PENDING"].includes(ic.case.state) && ready && !review.gap && previous && ic.controls.readyForReview && !review.historical
  const next = !ready || review.gap || review.historical ? "Inspection only" : canVote ? "Review your vote"
    : canRenew ? "Renew committee review" : ic.controls.openVoting ? "Open a fresh vote"
    : ic.controls.markReadyForVote ? "Check the revised packet" : ic.decision?.decision ? words(ic.decision.decision)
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
  return <section aria-label="Decision review" className="ct-review" data-case-version={ic.case.version} data-packet={ic.packetRevision?.id} data-review-state={canVote ? "vote" : canRenew ? "renew" : "inspect"}>
    <div className="ct-review__lead">
      <p className="ct-record-date">{review.historical ? "Historical review " : previous ? "Packet changed " : "As of "}<At time={ic.asOf} /></p>
      <h3 aria-live="polite">{next}</h3>
      {review.gap ? <p role="status">{review.gap}</p> : null}
      {recommendation && <p><strong><span className="ct-facts"><span>{superseded || ic.canvasEvidence?.historical || review.historical ? "Earlier recommendation" : "Recommendation"}</span><span>{words(recommendation.outcome ?? "unavailable")}</span></span></strong> — {recommendation.rationale}</p>}
      {!review.gap && !review.historical && ic.debtCapacityHandoff && <IcDebtCapacityHandoff item={ic.debtCapacityHandoff} caseId={ic.case.id} />}
    </div>
    <dl className="ct-review__facts">
      <div><dt>Binding checks</dt><dd>{constraints.length ? constraints.map(words).join(", ")
        : "No committee blocker reported. Execution rights must be verified separately."}</dd></div>
      <div><dt>What changed</dt><dd aria-live="polite">{ic.packetRevision?.changedSections.length
        ? ic.packetRevision.changedSections.map(words).join(", ") : previous ? "The reviewed evidence changed." : "No reported packet difference."}
        {changes.map(row => <p key={row.pinnedVersionId}>Cited …{row.pinnedVersionId.slice(-8)} → latest …{row.currentVersionId?.slice(-8)}</p>)}</dd></div>
      <div><dt>Who may act</dt><dd>{ready && !review.gap && controls.length && !review.historical
        ? "You may " + new Intl.ListFormat("en", { type: "conjunction" }).format(controls) + "." : "No current action verified for you."}
        {ic.conditions.filter(item => item.required && item.ownerEmployeeId && item.state === "PENDING").map(item =>
          <p key={item.id}><span className="ct-facts"><span>{item.title}</span><span>{item.ownerEmployeeId === ic.viewer.employeeId ? "You" : item.ownerEmployeeId}</span></span></p>)}</dd></div>
      <div><dt>Next deadline</dt><dd>{boundaries.length ? boundaries.map(({at,label},i) => <p key={i}>
        {Date.parse(at) <= Date.parse(ic.asOf) ? "Elapsed " : ""}{label} <At time={at} /></p>) : "No binding date supplied."}
        {!review.gap && !review.historical && work?.canvasChoices
          ? <p><span className="ct-facts"><span>Last safe review boundary</span><span>before</span></span><At time={work.canvasChoices.latestExclusive} />. An offer may close earlier.</p>
          : <p>No verified lead time for a safe start.</p>}</dd></div>
      <div><dt>Nearest failing alternative</dt><dd>{failure && visible ? <details><summary><span className="ct-facts"><span>{failure.failures[0].message}</span><span>{failure.changed.length} changed inputs</span></span></summary>
        <p>Fewest changed inputs among evaluated runs in this model and time. This comparison changes no records.</p>
        <p><span className="ct-facts"><span>{failure.changed.join(", ")}</span><span>{failure.run.id}</span></span></p>
        {failure.failures.map(check => <p key={check.nodeId}><span className="ct-facts"><span>{check.code}</span><span>{check.message}</span></span></p>)}</details> : "No comparable failed check verified."}</dd></div>
      <div><dt>What would be displaced</dt><dd>{previous && ic.votes.length ? "Earlier votes stay on the previous packet and will not count in the next round." : "No displaced commitment is identified by this record."}</dd></div>
    </dl>
    {visible && <details><summary>Decision timeline</summary>
      <ol className="ct-review__timeline">
        {work && !review.historical && <li>Work <code>{work.work.id}</code> as of <At time={work.work.updatedAt} /></li>}
        {ic.votes.map(v => <li key={v.id}>{v.recordedAt && <At time={v.recordedAt} />}<span className="ct-facts"><span>{v.choice}</span><span>basis {String(v.votingBasisVersion ?? "unknown")}</span></span><p><span className="ct-facts"><span>Recommendation {v.recommendationId}</span><span>packet</span></span><code>{String(v.packetRevisionId ?? "unavailable")}</code></p></li>)}
        {changes.map(doc => <li key={doc.pinnedVersionId}>Cited version {doc.pinnedVersionId} → replacement {doc.currentVersionId}</li>)}
        <li><span className="ct-facts"><span>Committee case revision {ic.case.version}</span><span>checked</span></span><At time={ic.asOf} />
          {ic.packetRevision && <p>Packet <code>{ic.packetRevision.id}</code></p>}</li>
      </ol>
    </details>}
    {ic.votes.length > 0 && <details><summary><span className="ct-facts"><span>Recorded votes</span><span>{ic.votes.length}</span></span></summary><ol>{ic.votes.map(vote =>
      <li key={vote.id}><strong>{vote.choice}</strong> {vote.employeeId === ic.viewer.employeeId ? "You" : vote.employeeId}
        <p><span className="ct-facts"><span>{previous || review.historical || vote.packetRevisionId !== ic.packetRevision?.id || vote.votingBasisVersion !== ic.case.votingBasisVersion ? "Historical vote" : "Reviewed packet"}</span><span>basis {String(vote.votingBasisVersion ?? "unknown")}</span></span></p>
        <code>{String(vote.packetRevisionId ?? "No packet recorded")}</code>
        <p><span className="ct-facts"><span>Memo {String(vote.memoId ?? "unknown")}</span><span>run {String(vote.underwritingRunId ?? "unknown")}</span></span></p>
        {vote.recordedAt && <At time={vote.recordedAt} />}
        {ic.dissents.filter(dissent => dissent.voteId === vote.id).map(dissent =>
          <p key={dissent.id}><span className="ct-facts"><span>Dissent</span><span>{dissent.rationale ?? "Rationale unavailable"}</span></span></p>)}</li>)}</ol></details>}
    {visible && pin && <details><summary><span className="ct-facts"><span>Reviewed run</span><span>{words(pin.validity)}</span></span><At time={pin.worldAt} /></summary>
      <code>{pin.id}</code>{pin.result?.checks.map(check => <p key={check.nodeId}><span className="ct-facts"><span>{check.passed ? "Pass" : "Failed"}</span><span>{check.message}</span></span></p>)}</details>}
    <div className="ct-review__actions">
      {visible && citations.map(ref => <button type="button" key={JSON.stringify(ref)}
        onClick={() => inspect({ ref: review.historical ? { ...ref, comparison: undefined } : ref, generation: review.generation })}><span className="ct-facts"><span>Open {ref.historical ? "earlier " : ""}citation</span><span>{ref.anchorId}{ref.comparison && !review.historical ? " Compare versions" : ""}</span></span></button>)}
      <button type="button" onClick={onGovernance}>{canRenew ? "Open review controls" : "Committee record"}</button>
    </div>
    {visible && current && <SourceDialog citation={inspection.ref} live={review.isLive} close={() => inspect(null)} />}
    {ready && !review.historical && !review.gap && <IcRecusalControl
      key={JSON.stringify([ic.case.id, ic.case.version, ic.viewer.employeeId, review.generation])}
      workspace={ic} isLive={review.isLive} onRefresh={onRefresh} />}
    {/* Retain local notes through the actual renewal transitions. The
        enclosing scope unmounts on withdrawal, tenant or case change. */}
    {!review.historical && ["VOTING", "READY_FOR_REVIEW", "QUESTIONS_OPEN", "READY_FOR_VOTE", "CONDITIONS_PENDING"].includes(ic.case.state)
      ? <IcVoteControl key={JSON.stringify([ic.case.tenantId, ic.case.id, ic.viewer.employeeId])} workspace={ic} writable={canVote} previous={previous} recheckVote={review.recheckVote} isLive={review.isLive} generation={review.generation} onRefresh={onRefresh} /> : null}
  </section>
}
