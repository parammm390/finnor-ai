"use client"

import { OwnerRecordsPanel } from "../controls/OwnerRecordsPanel"
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { changeView, viewChoice } from "./workspace-view"
import { ArrowRight } from "lucide-react"
import { z } from "zod"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import { usePrivateRequestScope } from "@/components/centropy/lib/use-private-request-scope"
import { ConversationThreadSummarySchema } from "../thread/thread-contract"
import { userMessage } from "../lib/user-message"
import { ReviewDeadline } from "./ReviewDeadline"
import { workQueue, readWorkspaceAttention, type AttentionItem } from "./workspace-attention"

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
const filters = [
  { id: "all", label: "All work" },
  { id: "review", label: "Needs review" },
  { id: "active", label: "Active" },
] as const

type QueueData = {
  works: WorkSummary[]
  attention: AttentionItem[]
  errors: string[]
  incomplete: boolean
}

async function readQueue(signal: AbortSignal): Promise<QueueData> {
  const [active, review] = await Promise.allSettled([
    centropyGet<unknown>("works", { active: "true", view: "summary" }, signal)
      .then(result => z.object({ works: z.array(WorkSummarySchema) }).parse(result).works),
    readWorkspaceAttention(signal),
  ])
  const errors = new Set<string>()
  if (active.status === "rejected") errors.add(userMessage(active.reason, "Active work is unavailable."))
  if (review.status === "rejected") errors.add(userMessage(review.reason, "Review requests are unavailable."))
  return {
    works: active.status === "fulfilled" ? active.value : [],
    attention: review.status === "fulfilled" ? review.value.items : [],
    errors: [...errors],
    incomplete: review.status === "fulfilled" && review.value.incomplete,
  }
}

export function HomeCanvas({ onOpenInvestigation }: { onOpenInvestigation: (id: string, workId: string) => void }) {
  const scope = usePrivateRequestScope("centropy-home")
  return scope.allowed ? <WorkList key={scope.key} scope={scope} onOpenInvestigation={onOpenInvestigation} /> : null
}

function WorkList({ scope, onOpenInvestigation }: {
  scope: ReturnType<typeof usePrivateRequestScope>
  onOpenInvestigation: (id: string, workId: string) => void
}) {
  const filter = viewChoice(useSearchParams(), "workFilter", filters.map(item => item.id), "all")
  const [comparing, setComparing] = useState(false)
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [artifactOpen, setArtifactOpen] = useState(false)
  const [supportingOpen, setSupportingOpen] = useState(false)
  const [queue, setQueue] = useState<QueueData | null>(null)
  const [retry, setRetry] = useState(0)
  const [limit, setLimit] = useState({ filter, count: 5 })
  const visible = limit.filter === filter ? limit.count : 5
  const [openingWorkId, setOpeningWorkId] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const opening = useRef(false)
  const { key, isCurrent } = scope
  useEffect(() => {
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && isCurrent(key)
    // A mount can be replayed before the first microtask. Only launch reads
    // for the surviving view, including when the user explicitly retries.
    queueMicrotask(async () => {
      if (!current()) return
      const data = await readQueue(controller.signal)
      if (current()) setQueue(data)
    })
    return () => controller.abort()
  }, [key, isCurrent, retry])

  async function openWork(workId: string) {
    if (opening.current || !scope.allowed) return
    const key = scope.key
    opening.current = true; setOpeningWorkId(workId); setOpenError(null)
    try {
      const response = await centropyPost<unknown>("threads", { workId })
      const { thread } = z.object({ thread: ConversationThreadSummarySchema }).parse(response)
      if (scope.isCurrent(key)) onOpenInvestigation(thread.id, workId)
    } catch (cause) {
      if (scope.isCurrent(key)) setOpenError(userMessage(cause, "Could not open this investigation."))
    } finally {
      opening.current = false
      if (scope.isCurrent(key)) setOpeningWorkId(null)
    }
  }

  const rows = queue ? workQueue(queue.attention, queue.works).filter(row =>
    filter === "review" ? row.notices.length > 0 : filter === "active" ? row.active : true,
  ) : []
  const partial = queue && (queue.errors.length > 0 || queue.incomplete)
  return <div className="ct-home">
    <header className="ct-home__intro">
      <h1>Work</h1>
      <div className="ct-view-options" role="group" aria-label="Filter work">
        {filters.map(({ id, label }) => <button key={id} type="button" aria-pressed={filter === id}
          onClick={() => changeView({ workFilter: id === "all" ? null : id })}>{label}</button>)}
      </div>
    </header>
    <section className="ct-home__section ct-work-queue" aria-label="Investigations" aria-busy={!queue}>
      {openError && <p role="alert">{openError}</p>}
      {partial && <div className="ct-home__coverage" role="alert">
        {queue.errors.map((error, index) => <p key={index}>{error}</p>)}
        {queue.incomplete && <p>Some review requests may be missing.</p>}
        <button type="button" className="ct-home__more" onClick={() => { setQueue(null); setRetry(value => value + 1) }}>Retry loading work</button>
      </div>}
      {!queue ? <div className="ct-list-skeleton" role="status">
        <span className="ct-visually-hidden">Loading work…</span><i /><i /><i /><i /><i />
      </div> : rows.length ? <>
        <ol>{rows.slice(0, visible).map(row => {
          const notice = row.notices[0]
          const title = notice && !row.active ? notice.title : row.title
          return <li key={row.id}>
            <button type="button" disabled={Boolean(openingWorkId)} onClick={() => void openWork(row.id)}>
              <span>
                <strong>{title}</strong>
                {notice ? <>
                  {notice.title !== title && <small>{notice.title}</small>}
                  {notice.guidance !== title && notice.guidance !== notice.title && <small>{notice.guidance}</small>}
                  {notice.item.deadline && <ReviewDeadline value={notice.item.deadline} />}
                </> : row.blocked && <small data-state="blocked">Blocked</small>}
              </span>
              {openingWorkId === row.id ? <span role="status">Opening…</span> : <ArrowRight size={16} aria-hidden />}
            </button>
            {row.notices.length > 1 && <details>
              <summary>Show more requests</summary>
              <ul>{row.notices.slice(1).map(({ item, title: reason, guidance }) => <li key={item.id}>
                {reason !== title && <strong>{reason}</strong>}
                {guidance !== reason && <span>{guidance}</span>}
                {item.deadline && <ReviewDeadline value={item.deadline} />}
              </li>)}</ul>
            </details>}
          </li>
        })}</ol>
        {rows.length > visible && <button type="button" className="ct-home__more" onClick={() => setLimit({ filter, count: visible + 10 })}>Show more</button>}
      </> : !partial && (filter === "all" ? <Link className="ct-workspace-action" href="/centropy">New investigation</Link>
        : <button type="button" className="ct-home__more" onClick={() => changeView({ workFilter: null })}>Show all work</button>)}
    </section>
    <div className="ct-home__tools">
      <section className="ct-home__section">
        <details onToggle={event => setComparing(event.currentTarget.open)}>
          <summary>Compare deals</summary>
          {comparing && scope.allowed ? <Suspense fallback={<p role="status">Opening deals…</p>}><DealComparison key={scope.key} /></Suspense> : null}
        </details>
      </section>
      <section className="ct-home__section"><OwnerRecordsPanel /></section>
      <section className="ct-home__section"><details onToggle={(event) => setWorkflowOpen(event.currentTarget.open)}><summary>Recover a workflow</summary>{workflowOpen ? <Suspense fallback={<p>Opening workflow recovery…</p>}><WorkflowRecoveryDesk /></Suspense> : null}</details></section>
      <section className="ct-home__section"><details onToggle={(event) => setArtifactOpen(event.currentTarget.open)}><summary>Create a draft</summary>{artifactOpen ? <Suspense fallback={<p>Opening artifact creation…</p>}><ArtifactCreationDesk /></Suspense> : null}</details></section>
      <section className="ct-home__section"><details onToggle={(event) => setSupportingOpen(event.currentTarget.open)}><summary>Review supporting records</summary>{supportingOpen ? <Suspense fallback={<p>Opening supporting records…</p>}><SupportingReadDesk /></Suspense> : null}</details></section>
    </div>
  </div>
}
