"use client"

import { useLayoutEffect, useRef, useState } from "react"
import type { ReviewedWorkspace } from "./canvas-read-cut"
import { ArrowRight, ShieldCheck } from "lucide-react"
import { z } from "zod"
import { centropyPost } from "@/components/centropy/lib/api"
import type { IcWorkspace } from "@/components/centropy/product/contracts"
import { IC_VOTE_CHOICES, icVoteBasis, sameVoteBasis, type IcVoteBasis, type IcVoteChoice } from "./ic-vote-model"
import { userMessage } from "../lib/user-message"

const VoteResponseSchema = z.object({
  vote: z.object({ id: z.string().uuid(), tenantId: z.uuid(), employeeId: z.uuid(), icCaseId: z.string().uuid(), recommendationId: z.string().uuid(), memoId: z.string().uuid(), underwritingRunId: z.string().uuid(), votingBasisVersion: z.number().int(), packetRevisionId: z.string(), choice: z.enum(IC_VOTE_CHOICES) }).passthrough(),
  case: z.object({ id: z.string().uuid() }).passthrough(),
  idempotent: z.boolean(),
}).passthrough()

type Review = { generation: number; basis: IcVoteBasis; choice: IcVoteChoice; rationale: string; idempotencyKey: string }
const label = (value: string) => value.replaceAll("_", " ").toLowerCase()

export function IcVoteControl({ workspace, writable, previous = false, generation = 0, isLive, recheckVote, onRefresh }: { previous?: boolean; recheckVote?: (signal: AbortSignal) => Promise<ReviewedWorkspace>; generation?: number; isLive?: () => boolean; workspace: IcWorkspace; writable: boolean; onRefresh: () => void }) {
  const [choice, setChoice] = useState<IcVoteChoice | "">("")
  const [rationale, setRationale] = useState("")
  const [reviewed, setReviewed] = useState<Review | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ voteId: string; packet: string; message: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const lock = useRef(false)
  const { basis, reasons } = icVoteBasis(workspace)
  const request = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    request.current = controller
    return () => controller.abort()
  }, [generation, writable, workspace.viewer.employeeId, workspace.case.id, workspace.packetRevision?.id])
  const currentReview = writable && reviewed && reviewed.generation === generation && basis && sameVoteBasis(reviewed.basis, basis) && reviewed.choice === choice && reviewed.rationale === rationale.trim() ? reviewed : null

  function reviewVote() {
    setError(null)
    setNotice(null)
    setAcknowledged(false)
    if (!basis || !writable || !choice || (isLive && !isLive())) return
    setReviewed({ generation, basis, choice, rationale: rationale.trim(), idempotencyKey: crypto.randomUUID() })
  }

  async function recordVote() {
    if (!currentReview || !acknowledged || !writable || lock.current) return
    const signal = request.current?.signal
    if (!signal || signal.aborted || (isLive && !isLive())) return
    lock.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    let submitted = false
    try {
      if (!recheckVote) throw new Error("Reopen the committee decision to verify the complete review.")
      const fresh = await recheckVote(signal)
      if (signal.aborted || (isLive && !isLive())) return
      if (fresh.viewer?.employeeId !== workspace.viewer.employeeId || fresh.case?.tenantId !== workspace.case.tenantId || fresh.case?.id !== currentReview.basis.caseId) throw new Error("The IC read did not return the reviewed case.")
      const next = icVoteBasis(fresh).basis
      if (!next || !sameVoteBasis(next, currentReview.basis)) throw new Error("The official voting basis or your eligibility changed. Refresh and review again.")
      submitted = true
      const result = VoteResponseSchema.parse(await centropyPost<unknown>(`private-equity/ic/cases/${currentReview.basis.caseId}/votes`, {
        recommendationId: currentReview.basis.recommendationId, memoId: currentReview.basis.memoId,
        underwritingRunId: currentReview.basis.underwritingRunId, expectedVotingBasisVersion: currentReview.basis.votingBasisVersion,
        expectedPacketRevision: currentReview.basis.packetRevisionId,
        ...(fresh.reviewedWork ? { reviewedWork: fresh.reviewedWork } : {}),
        choice: currentReview.choice, ...(currentReview.rationale ? { rationale: currentReview.rationale } : {}), idempotencyKey: currentReview.idempotencyKey,
      }))
      if (signal.aborted || (isLive && !isLive())) return
      if (result.vote.employeeId !== workspace.viewer.employeeId || result.vote.tenantId !== workspace.case.tenantId) throw new Error("The vote receipt did not match the signed reviewer.")
      if (result.case.id !== currentReview.basis.caseId || result.vote.icCaseId !== currentReview.basis.caseId || result.vote.recommendationId !== currentReview.basis.recommendationId || result.vote.memoId !== currentReview.basis.memoId || result.vote.underwritingRunId !== currentReview.basis.underwritingRunId || result.vote.votingBasisVersion !== currentReview.basis.votingBasisVersion || result.vote.packetRevisionId !== currentReview.basis.packetRevisionId || result.vote.choice !== currentReview.choice) throw new Error("The vote response did not match the reviewed basis. Refresh the IC case before any further action.")
      setNotice({ voteId: result.vote.id, packet: result.vote.packetRevisionId,
        message: `${result.idempotent ? "Existing" : "Official"} ${label(result.vote.choice)} vote recorded ${result.vote.id.slice(0, 8)}.` })
      setReviewed(null)
      setAcknowledged(false)
      onRefresh()
    } catch (cause) {
      if (signal.aborted) return
      setReviewed(null)
      setAcknowledged(false)
      setError(submitted
        ? `${userMessage(cause, "The vote could not be verified.")} If the request may have reached the server, refresh the case before retrying.`
        : "No vote sent. The decision needs a fresh review. Your draft is still here.")
      onRefresh()
    } finally { setBusy(false); lock.current = false }
  }

  // No vote surface for a non-voting round without a local draft.
  if (!writable && !choice && !rationale && workspace.case.state !== "VOTING") return null
  return <section className="ct-ic-vote" aria-label="Official committee vote">
    <header><span><ShieldCheck size={16} /> OFFICIAL HUMAN VOTE</span><strong>{basis && writable ? "Eligible basis" : "Unavailable"}</strong></header>
    <p>The verified session identifies the voter. Centropy cannot cast a vote as an agent.</p>
    {!writable && (choice || rationale) && <p role="status">Draft saved in this view. Review the current packet and confirm again before recording.</p>}
    {reasons.length ? <div className="ct-ic-vote__blockers"><strong>Voting control blockers</strong><ul>{reasons.map((reason) => <li key={reason}>{reason.startsWith("SOURCE_NOT_CURRENT:") ? <>The cited version is no longer current. <details>
        <summary>Document ID</summary><code>{reason.slice("SOURCE_NOT_CURRENT:".length)}</code></details></>
        : reason === "VOTING_PACKET_CHANGED_RENEW_REVIEW" ? "The packet changed. Renew the review before voting."
        : reason === "VOTE_CONTROL_UNAVAILABLE" ? "Voting is unavailable for this packet." : reason.replaceAll("_", " ")}</li>)}</ul></div> : null}
    {basis || rationale || choice ? <>
      {basis ? <details><summary>Review exact voting basis</summary><dl className="ct-ic-vote__basis"><div><dt>Recommendation</dt><dd><span className="ct-facts"><span>{basis.recommendationOutcome.replaceAll("_", " ")}</span><span>{basis.recommendationId}</span></span></dd></div><div><dt>Rationale</dt><dd>{basis.recommendationRationale}</dd></div><div><dt>Memo</dt><dd>{basis.memoId}</dd></div><div><dt>Underwriting run</dt><dd>{basis.underwritingRunId}</dd></div><div><dt>Voting basis</dt><dd>Version {basis.votingBasisVersion}</dd></div></dl></details> : null}
      <label className="ct-ic-vote__field">Your choice<select disabled={busy} value={choice} onChange={(event) => { setReviewed(null); setChoice(event.target.value as IcVoteChoice | ""); setAcknowledged(false) }}><option value="">Choose an official vote</option>{IC_VOTE_CHOICES.map((value) => <option key={value} value={value}>{label(value)}</option>)}</select></label>
      <label className="ct-ic-vote__field">Your rationale<textarea readOnly={busy} value={rationale} maxLength={10_000} rows={3} onChange={(event) => { setReviewed(null); setRationale(event.target.value); setAcknowledged(false) }} placeholder="Optional rationale recorded with your vote" /></label>
      {!currentReview ? <button className="ct-ic-vote__primary" type="button" disabled={!basis || !writable || !choice || busy} onClick={reviewVote}>Review official vote <ArrowRight size={14} /></button> : <div className="ct-ic-vote__review"><strong>Review before recording</strong><p>You are recording {label(currentReview.choice)} on the exact recommendation, memo, underwriting run, and voting basis above. This vote becomes an immutable IC record.</p><label><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} /> I reviewed the pinned basis and this is my official vote.</label><div><button type="button" disabled={busy} onClick={() => { setReviewed(null); setAcknowledged(false) }}>Cancel</button><button type="button" disabled={!writable || !acknowledged || busy} onClick={() => void recordVote()}>{busy ? "Recording…" : "Record my vote"}</button></div></div>}
    </> : null}
    {!writable ? <p className="ct-ic-vote__error">{previous
      ? "The packet changed. Review the new evidence before a new vote."
      : "A vote is unavailable on the current basis."}</p> : null}
    {notice && !previous && notice.packet === workspace.packetRevision?.id && !workspace.votes.some(v => v.id === notice.voteId)
      ? <p role="status" className="ct-ic-vote__notice">{notice.message}</p> : null}
    {error ? <p role="alert" className="ct-ic-vote__error">{error}</p> : null}
  </section>
}
