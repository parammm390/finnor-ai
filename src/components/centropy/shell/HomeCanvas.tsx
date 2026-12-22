"use client"

import { OwnerRecordsPanel } from "../controls/OwnerRecordsPanel"
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { ArrowRight, CircleAlert } from "lucide-react"
import { z } from "zod"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import { usePrivateRequestScope } from "@/components/centropy/lib/use-private-request-scope"
import { ConversationThreadSummarySchema } from "../thread/thread-contract"
import { userMessage } from "../lib/user-message"
import { attentionRows, readWorkspaceAttention, type AttentionItem } from "./workspace-attention"

const DealComparison = lazy(() => import("../pe/DealComparison"))
const WorkflowRecoveryDesk = lazy(() => import("../controls/WorkflowRecoveryDesk").then((module) => ({ default: module.WorkflowRecoveryDesk })))
const ArtifactCreationDesk = lazy(() => import("../controls/ArtifactCreationDesk").then((module) => ({ default: module.ArtifactCreationDesk })))
const SupportingReadDesk = lazy(() => import("../controls/SupportingReadDesk").then((module) => ({ default: module.SupportingReadDesk })))

const WorkSummarySchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  initialInstruction: z.string(),
  updatedAt: z.string().datetime(),
})
type WorkSummary = z.infer<typeof WorkSummarySchema>
type ReadState<T> = { data: T[]; error: string | null; status: "loading" | "ready" | "error" }

function dateLabel(value: string): string {
  return new Date(value).toLocaleDateString([], { month: "short", day: "numeric" })
}

export function HomeCanvas({ onOpenInvestigation, onSpecialists }: {
  onSpecialists: () => void
  onOpenInvestigation: (id: string) => void
}) {
  const [comparing, setComparing] = useState(false)
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [artifactOpen, setArtifactOpen] = useState(false)
  const [supportingOpen, setSupportingOpen] = useState(false)
  const [works, setWorks] = useState<ReadState<WorkSummary>>({ data: [], error: null, status: "loading" })
  const [attention, setAttention] = useState<ReadState<AttentionItem>>({ data: [], error: null, status: "loading" })
  const [attentionCoverage, setAttentionCoverage] = useState<string | null>(null)
  const [visibleWorks, setVisibleWorks] = useState(5)
  const [visibleAttention, setVisibleAttention] = useState(5)
  const [openingWorkId, setOpeningWorkId] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const opening = useRef(false)
  const scope = usePrivateRequestScope("centropy-home")

  useEffect(() => {
    let active = true
    void centropyGet<unknown>("works", { active: "true" }).then((result) => {
      if (!active) return
      const parsed = z.object({ works: z.array(WorkSummarySchema) }).parse(result)
      setWorks({ data: parsed.works, error: null, status: "ready" })
    }).catch((cause) => {
      if (active) setWorks({ data: [], error: userMessage(cause, "Active Work unavailable"), status: "error" })
    })
    void readWorkspaceAttention().then((result) => {
      if (!active) return
      setAttention({ data: result.items, error: null, status: "ready" })
      setAttentionCoverage(result.sourceStatus.status)
    }).catch((cause) => {
      if (active) setAttention({ data: [], error: userMessage(cause, "Attention unavailable"), status: "error" })
    })
    return () => { active = false }
  }, [])

  async function openWork(workId: string) {
    if (opening.current || !scope.allowed) return
    const key = scope.key
    opening.current = true; setOpeningWorkId(workId); setOpenError(null)
    try {
      const response = await centropyPost<unknown>("threads", { workId })
      const { thread } = z.object({ thread: ConversationThreadSummarySchema }).parse(response)
      if (scope.isCurrent(key)) onOpenInvestigation(thread.id)
    } catch (cause) {
      if (scope.isCurrent(key)) setOpenError(userMessage(cause, "This Work could not be opened"))
    } finally {
      opening.current = false
      if (scope.isCurrent(key)) setOpeningWorkId(null)
    }
  }

  const rows = attentionRows(attention.data, works.data)
  const blocked = works.data.filter(work => work.status === "blocked").length
  return <div className="ct-home">
    <header className="ct-home__intro"><h1>Work</h1><p>{works.status === "ready" ? `${works.data.length} active · ${blocked} blocked` : "Review work and outstanding decisions."}</p></header>

    {openError ? <p role="alert">{openError}</p> : null}
    {openingWorkId ? <p role="status">Opening the Work’s Investigation…</p> : null}
    <section className="ct-home__section">
      <details onToggle={event => setComparing(event.currentTarget.open)}>
        <summary>Compare deals</summary>
        {comparing && scope.allowed ? <Suspense fallback={<p role="status">Opening deals…</p>}><DealComparison key={scope.key} /></Suspense> : null}
      </details>
    </section>
    <div className="ct-home__queues">
      <section className="ct-home__section" aria-labelledby="ct-home-attention">
        <h2 id="ct-home-attention"><CircleAlert size={15} aria-hidden /> Needs your attention</h2>
        {attention.status === "loading" ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading human attention…</span><i /><i /></div> : null}
        {attention.error ? <p role="alert">{attention.error}</p> : null}
        {attention.status === "ready" ? <>
          {attentionCoverage !== "complete" ? <p className="ct-home__coverage">Some sources could not be checked. This list may be incomplete.</p> : null}
          {attention.data.length ? <>
            {rows.some(({ item }) => item.kind === "no_eligible_ai_worker") &&
              <button type="button" className="ct-specialist-link" onClick={onSpecialists}>Review specialist access</button>}
            <ol>{rows.slice(0, visibleAttention).map(({ item, title, guidance, occurrences }) => <li key={item.id}>
              <button type="button" disabled={Boolean(openingWorkId)} onClick={() => void openWork(item.workId)}>
                <span><strong>{title}</strong><small>{guidance}</small>
                  {(item.deadline || occurrences > 1) && <small>{[item.deadline && `Due ${dateLabel(item.deadline)}`, occurrences > 1 && `${occurrences} matching notices`].filter(Boolean).join(" · ")}</small>}
                </span><ArrowRight size={15} aria-hidden />
              </button>
            </li>)}</ol>
            {rows.length > visibleAttention ? <button type="button" className="ct-home__more" onClick={() => setVisibleAttention(count => count + 20)}>Show more attention items ({rows.length - visibleAttention} remaining)</button> : null}
          </> : <p>{attentionCoverage === "complete" ? "Nothing needs your review right now." : "No items returned from the available attention sources."}</p>}
        </> : null}
      </section>
      <section className="ct-home__section" aria-labelledby="ct-home-work">
        <h2 id="ct-home-work">Active work</h2>
        {works.status === "loading" ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading active Work…</span><i /><i /></div> : null}
        {works.error ? <p role="alert">{works.error}</p> : null}
        {works.status === "ready" ? works.data.length ? <>
          <ol>{works.data.slice(0, visibleWorks).map(work => <li key={work.id}>
            <button type="button" disabled={Boolean(openingWorkId)} onClick={() => void openWork(work.id)}>
              <span><strong>{work.initialInstruction}</strong><small data-state={work.status}>{work.status.replaceAll("_", " ")}</small></span>
              <time dateTime={work.updatedAt}>{dateLabel(work.updatedAt)}</time><ArrowRight size={15} aria-hidden />
            </button>
          </li>)}</ol>
          {works.data.length > visibleWorks ? <button type="button" className="ct-home__more" onClick={() => setVisibleWorks(count => count + 20)}>Show more Work ({works.data.length - visibleWorks} remaining)</button> : null}
        </> : <p>No active Work is recorded.</p> : null}
      </section>

    </div>
    <div className="ct-home__tools">
      <section className="ct-home__section"><OwnerRecordsPanel /></section>
      <section className="ct-home__section"><details onToggle={(event) => setWorkflowOpen(event.currentTarget.open)}><summary>Inspect workflow recovery</summary>{workflowOpen ? <Suspense fallback={<p>Opening workflow recovery…</p>}><WorkflowRecoveryDesk /></Suspense> : null}</details></section>
      <section className="ct-home__section"><details onToggle={(event) => setArtifactOpen(event.currentTarget.open)}><summary>Create an artifact draft</summary>{artifactOpen ? <Suspense fallback={<p>Opening artifact creation…</p>}><ArtifactCreationDesk /></Suspense> : null}</details></section>
      <section className="ct-home__section"><details onToggle={(event) => setSupportingOpen(event.currentTarget.open)}><summary>Inspect supporting canonical records</summary>{supportingOpen ? <Suspense fallback={<p>Opening supporting records…</p>}><SupportingReadDesk /></Suspense> : null}</details></section>
    </div>
  </div>
}
