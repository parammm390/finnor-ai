"use client"

import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import { z } from "zod"
import { centropyGet, centropyPost } from "../lib/api"
import { getCurrentSessionKey, getVerifiedWorkspaceIdentity, useCentropyAuth } from "../lib/centropy-auth"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { IC_VOTE_CHOICES } from "./ic-vote-model"
import { IcDebtCapacityHandoff } from "./IcDebtCapacityHandoff"
import "./participants.css"

const version = z.number().int().positive()
const task = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("CORRECTION"), id: z.uuid(), expectedCaseVersion: version }).strict(),
  z.object({ kind: z.literal("BLOCKED_REVIEW"), id: z.uuid(), reason: z.literal("DEBT_CAPACITY_EXCEEDED"),
    packetRevisionId: z.string().regex(/^sha256:[a-f0-9]{64}$/), supersededRunId: z.uuid(),
    amendedRunId: z.uuid(), amendmentVersionId: z.uuid(), currency: z.string().regex(/^[A-Z]{3}$/),
    priorProposedDebt: z.string().regex(/^-?\d+$/), proposedDebt: z.string().regex(/^-?\d+$/),
    debtCapacity: z.string().regex(/^-?\d+(?:\.\d+)?$/), headroom: z.string().regex(/^-?\d+(?:\.\d+)?$/) }).strict(),
  z.object({ kind: z.literal("BALLOT"), id: z.uuid(), recommendationId: z.uuid(), memoId: z.uuid(),
    underwritingRunId: z.uuid(), expectedVotingBasisVersion: version,
    expectedPacketRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    outcome: z.enum(["INVEST", "DECLINE", "DEFER", "INVEST_WITH_CONDITIONS", "CONTINUE_DILIGENCE"]),
    recordedChoice: z.enum(IC_VOTE_CHOICES).nullable() }).strict(),
])
const inbox = z.object({ employeeId: z.uuid(), tasks: z.array(task).max(100) }).strict()

const packetEvidence = z.object({
  employeeId:z.uuid(), caseId:z.uuid(), revision:z.string().regex(/^sha256:[a-f0-9]{64}$/),
  documents:z.array(z.object({
    kind:z.enum(["MEMO","DECK","WORKBOOK_CHANGES","ARTIFACT_ANCHOR","UNDERWRITING_RUN"]), versionId:z.uuid(),
    sha256:z.string().regex(/^[a-f0-9]{64}$/), lines:z.array(z.string().min(1)).min(1),
  }).strict()).min(2).max(65),
}).strict()
const evidenceTitle = { MEMO:"Investment memo", DECK:"Committee presentation", WORKBOOK_CHANGES:"Changes in the reviewed workbook", ARTIFACT_ANCHOR:"Cited evidence", UNDERWRITING_RUN:"Underwriting outputs" }

export function IcParticipantWorkspace() {
  const auth = useCentropyAuth()
  const { key, isCurrent, allowed, invalidate } = usePrivateRequestScope("committee", "IC_PARTICIPANT")
  const [read, setRead] = useState<{ key: string; data: z.infer<typeof inbox> | null }>()
  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    const session = getCurrentSessionKey()
    const identity = z.object({ employeeId: z.uuid(), role: z.literal("participant") })
      .safeParse(session && getVerifiedWorkspaceIdentity(session))
    void centropyGet("private-equity/ic/assignments", undefined, controller.signal).then(value => {
      const data = inbox.parse(value)
      if (!identity.success || identity.data.employeeId !== data.employeeId) throw Error("Assignment unavailable")
      if (isCurrent(key)) setRead({ key, data })
    }).catch(() => { if (isCurrent(key)) setRead({ key, data: null }) })
    const release = onBusinessInvalidation(event => {
      if (event.source === "resync" || event.tags.some(tag => ["authority","ic","artifact","underwriting","canvas"].includes(tag))) invalidate()
    })
    return () => { controller.abort(); release() }
  }, [allowed, key, isCurrent, invalidate])
  const data = allowed && read?.key === key ? read.data : undefined
  return <main className="ct-participant">
    <nav><Link href="/centropy/desk">Employee desk</Link><Link href="/centropy/workforce">Open your workforce contracts</Link>
      <button type="button" onClick={() => void auth.signOut()}>Sign out</button></nav>
    <div className="ct-participant__body"><h1>Committee assignments</h1>
      <p>Only your current assignments appear here. A vote does not authorize spending or execution.</p>
      <button type="button" onClick={invalidate}>Refresh assignments</button>
      {!allowed || data === null ? <p role="alert">Assignments unavailable.</p> :
        !data ? <p role="status">Checking assignments…</p> :
        !data.tasks.length ? <p>No current committee tasks.</p> :
        data.tasks.map(item => item.kind === "BLOCKED_REVIEW"
          ? <BlockedReview key={key + item.id + item.kind} item={item} />
          : <Assignment key={key + item.id + (item.kind === "BALLOT" ? item.expectedPacketRevision : item.expectedCaseVersion)} item={item} employee={data.employeeId}
            current={() => isCurrent(key)} />)}
    </div>
  </main>
}

type CommitteeTask = z.infer<typeof task>

function BlockedReview({ item }: { item: Extract<CommitteeTask, { kind: "BLOCKED_REVIEW" }> }) {
  return <article aria-label="Decision review">
    <IcDebtCapacityHandoff item={item} caseId={item.id} />
  </article>
}

function Assignment({ item, employee, current }: { item: Exclude<CommitteeTask, { kind: "BLOCKED_REVIEW" }>; employee: string; current: () => boolean }) {
  const [value, setValue] = useState("")
  const [confirmed, confirm] = useState(false)
  const [notice, setNotice] = useState("")
  const sent = useRef(false)
  const request = useRef<AbortController | null>(null)
  const [review, setReview] = useState<z.infer<typeof packetEvidence> | "loading" | "blocked" | null>(null)
  const reviewable = item.kind === "CORRECTION" || (!!review && typeof review === "object"
    && review.employeeId === employee && review.caseId === item.id && review.revision === item.expectedPacketRevision)
  useEffect(() => () => { request.current?.abort() }, [])
  async function openPacket() {
    if (item.kind !== "BALLOT" || !current()) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setReview("loading")
    confirm(false)
    setValue("")
    try {
      const response = await centropyGet("private-equity/ic/assignments",
        { caseId:item.id, revision:item.expectedPacketRevision }, controller.signal)
      const packet = packetEvidence.parse(response)
      if (packet.caseId !== item.id || packet.revision !== item.expectedPacketRevision || packet.employeeId !== employee
          || !packet.documents.some(d => d.kind === "MEMO")
          || !packet.documents.some(d => d.kind === "UNDERWRITING_RUN" && d.versionId === item.underwritingRunId))
        throw Error("The packet changed")
      if (current() && !controller.signal.aborted) setReview(packet)
    } catch {
      if (current() && !controller.signal.aborted) setReview("blocked")
    }
  }
  async function submit() {
    if (!current() || sent.current || !reviewable || !confirmed || !value.trim()) return
    sent.current = true
    setNotice("Submitting…")
    const idempotencyKey = crypto.randomUUID()
    const receipt = z.object({ icCaseId: z.literal(item.id), employeeId: z.literal(employee) })
    try {
      if (item.kind === "CORRECTION") {
        receipt.extend({ correctionId: z.uuid() }).parse(await centropyPost(`private-equity/ic/cases/${item.id}/questions`, {
          expectedCaseVersion: item.expectedCaseVersion, question: value.trim(), requiredBeforeVote: true,
          requiredBeforeDecision: true, idempotencyKey,
        }))
        if (current()) setNotice("Correction submitted for resolution before voting.")
      } else {
        receipt.extend({ packetRevisionId: z.literal(item.expectedPacketRevision), choice: z.literal(value) })
          .parse(await centropyPost(`private-equity/ic/cases/${item.id}/votes`, {
            recommendationId: item.recommendationId, memoId: item.memoId, underwritingRunId: item.underwritingRunId,
            expectedPacketRevision: item.expectedPacketRevision, expectedVotingBasisVersion: item.expectedVotingBasisVersion,
            choice: value, idempotencyKey,
          }))
        if (current()) setNotice("Your official vote was recorded: " + value)
      }
    } catch {
      if (current()) {
        setReview(null)
        confirm(false)
        setNotice("Not confirmed. Refresh assignments to check the record before retrying.")
      }
    }
  }
  const recorded = item.kind === "BALLOT" && item.recordedChoice
  return <article><h2>{item.kind === "CORRECTION" ? "Submit a correction" : "Review a recommendation"}</h2>
    <p>Case {item.id}</p>
    {item.kind === "CORRECTION" ?
      <label>Correction for the case owner revision {item.expectedCaseVersion}
        <textarea maxLength={10000} disabled={!!notice} value={value} onChange={e => { setValue(e.target.value); confirm(false) }} />
      </label> : <>
      <p><span className="ct-facts"><span>Recommendation: {item.outcome.replaceAll("_", " ")}</span><span>voting basis {item.expectedVotingBasisVersion}</span></span></p>
      <details><summary>Check exact packet references</summary><p>Packet {item.expectedPacketRevision}</p>
        <p><span className="ct-facts"><span>Memo {item.memoId}</span><span>Recommendation {item.recommendationId}</span><span>Underwriting {item.underwritingRunId}</span></span></p></details>
      {review && typeof review === "object" && reviewable ? <section aria-label="Current voting packet" className="ct-participant__packet">
        {review.documents.map((document, index) => <section key={document.versionId + "-" + index}>
          <h3>{evidenceTitle[document.kind]}</h3>
          {document.lines.map((line,i) => <p key={i}>{line}</p>)}
          <details><summary>Source version and fingerprint</summary>
            <p>{document.versionId}</p><code>{document.sha256}</code></details>
        </section>)}
        <button type="button" onClick={() => { setReview(null); confirm(false); setValue("") }}>Close packet</button>
      </section> : <>
        <button type="button" disabled={review === "loading" || !!notice} onClick={() => void openPacket()}>
          {review === "loading" ? "Checking evidence…" : "Open voting packet"}</button>
        {review === "blocked" && <p role="alert">The full packet couldn’t be verified. Refresh assignments or ask the case owner to confirm your access to the memo, supporting documents and underwriting.</p>}
      </>}
      {recorded ? <p>Your recorded vote: {recorded}</p> : reviewable && <label>Your vote
        <select value={value} disabled={!!notice} onChange={e => { setValue(e.target.value); confirm(false) }}>
          <option value="">Choose a vote</option>{IC_VOTE_CHOICES.map(choice => <option key={choice}>{choice}</option>)}
        </select></label>}
    </>}
    {!recorded && reviewable && <><label><input type="checkbox" checked={confirmed} disabled={!!notice || !value.trim()}
      onChange={e => confirm(e.target.checked)} />
      {item.kind === "BALLOT" ? "I reviewed this exact packet and confirm my vote." :
        "This correction must be resolved before voting. It does not edit the source."}</label>
      <button type="button" disabled={!!notice || !confirmed} onClick={() => void submit()}>
        {item.kind === "BALLOT" ? "Record my vote" : "Send correction"}</button></>}
    {notice && <p role="status">{notice}</p>}
  </article>
}
