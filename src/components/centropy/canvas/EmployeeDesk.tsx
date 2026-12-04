"use client"

import Link from "next/link"
import { ArrowLeft, ArrowRight, ChevronDown, Copy, Inbox, LogOut, RefreshCw } from "lucide-react"
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react"
import { z } from "zod"
import { centropyGet } from "../lib/api"
import { useCentropyAuth } from "../lib/centropy-auth"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import "./employee-desk.css"

const version = z.object({
  id: z.string().uuid(), versionNumber: z.number().int(), contentHash: z.string(), asOf: z.string().datetime(),
})
const evidence = z.object({ sourceId: z.string().uuid(), changed: z.boolean(), cited: version, current: version })
const workRecord = z.object({
  id: z.string().uuid(), instruction: z.string(), status: z.string(), updatedAt: z.string().datetime(),
  href: z.string().regex(/^\/centropy\/desk\/work\?workId=[0-9a-f-]{36}$/i),
  investigationId: z.string().uuid().optional(),
  drafts: z.array(z.object({
    documentId: z.string().uuid(), versionId: z.string().uuid(), title: z.string(), ordinal: z.number().int(),
  })).optional(),
  exhibit: z.object({
    title: z.string(), current: z.boolean(),
    versions: z.array(z.object({ id: z.string().uuid(), content: z.string() })),
  }).optional(),
  evidence: z.array(evidence),
  evidenceComplete: z.boolean().default(false),
  events: z.array(z.object({ sequence: z.number(), type: z.string(), status: z.string(), createdAt: z.string().datetime() })),
  approvals: z.array(z.object({
    actionId: z.string().uuid(), actionType: z.string(), summary: z.string().nullable(),
    sequence: z.number().nullable(), approverCapability: z.string(), actorCanReview: z.boolean(),
  })),
})
const desk = z.object({ works: z.array(workRecord) })

const subscribeToMount = () => () => {}
const clientMounted = () => true
const serverMounted = () => false
const utcTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })

type WorkItem = z.infer<typeof workRecord>
type Evidence = z.infer<typeof evidence>
type Version = z.infer<typeof version>
type Review = WorkItem["approvals"][number]
export type ExhibitSelection = { sourceId: string; versionId: string; compare: boolean }

function label(value: string) {
  const text = value.replaceAll("_", " ")
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function DeskFrame({ title, role, actions, children, back = false }: {
  title: string; role: string | null; actions?: ReactNode; children: ReactNode; back?: boolean;
}) {
  return <main className="ct-app ct-employee-desk">
    <header className="ed-bar">
      <div className="ed-bar-inner">
        <div className="ed-brand"><span className="ed-brand-mark" aria-hidden="true" />CENTROPY<span className="ed-bar-divider" /> <span>Employee workspace</span></div>
        <span className="ed-pilot">Read-only pilot</span>
      </div>
    </header>
    <div className="ed-content">
      {back && <Link className="ed-back" href="/centropy/desk"><ArrowLeft size={16} aria-hidden="true" /> Back to desk</Link>}
      <div className="ed-intro">
        <div><h1>{title}</h1><p className="ed-muted">{role && `${label(role)} · `}{back ? "Assigned Work" : "Work assigned to or owned by you"}</p></div>
        {actions && <div className="ed-actions">{actions}</div>}
      </div>
      {children}
    </div>
  </main>
}

function Skeleton({ message }: { message: string }) {
  return <div className="ed-card ed-skeleton" role="status">
    <span>{message}</span><i aria-hidden="true" /><i aria-hidden="true" />
  </div>
}

function CopyField({ name, value }: { name: string; value: string }) {
  const [feedback, setFeedback] = useState("")
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setFeedback(`Copied ${name}`)
    } catch {
      setFeedback("Clipboard unavailable. Select and copy the value.")
    }
  }
  return <div className="ed-copy"><span>{name}</span><code>{value}</code>
    <button type="button" className="ed-copy-action" onClick={() => void copy()} aria-label={`Copy ${name}`}><Copy size={14} aria-hidden="true" /></button>
    <span role="status" className={feedback ? "ed-copy-feedback" : "ct-visually-hidden"}>{feedback}</span>
  </div>
}

function Activity({ events }: { events: WorkItem["events"] }) {
  if (!events.length) return null
  return <details className="ed-activity ed-disclosure">
    <summary>Recent activity <ChevronDown className="ed-chevron" size={15} aria-hidden="true" /></summary>
    <ol>{events.map(event => <li key={event.sequence}>
      <span>{label(event.type)}</span><time dateTime={event.createdAt}>{utcTime.format(new Date(event.createdAt))} UTC</time>
    </li>)}</ol>
  </details>
}

function WorkHeading({ work }: { work: WorkItem }) {
  return <header className="ed-card-head">
    <h2>{work.instruction}</h2>
    <div className="ed-card-meta">
      <span className="ed-status" data-status={work.status}><i aria-hidden="true" />{label(work.status)}</span>
      <time className="ed-muted" dateTime={work.updatedAt}>Updated {utcTime.format(new Date(work.updatedAt))} UTC</time>
    </div>
  </header>
}

function reviewTitle(review: Review) {
  return review.summary || label(review.actionType)
}

function reviewerName(review: Review) {
  return review.approverCapability === "approve:pe_diligence_review" ? "the diligence reviewer" : "an eligible reviewer"
}

function investigationHref(work: WorkItem, review?: Review) {
  if (!work.investigationId) return null
  const query = new URLSearchParams({ selectedWorkId: work.id })
  if (review) query.set("reviewActionId", review.actionId)
  return `/centropy/investigations/${work.investigationId}?${query}`
}

function NextActions({ work, headingRef }: { work: WorkItem; headingRef?: Ref<HTMLHeadingElement> }) {
  return <section className="ed-next" aria-labelledby="desk-next-action">
    <h3 id="desk-next-action" ref={headingRef} tabIndex={-1}>Next action</h3>
    {work.approvals.length ? <ul>{work.approvals.map(review => {
      const reviewHref = review.actorCanReview ? investigationHref(work, review) : null
      return <li key={review.actionId}>
        <strong>{reviewTitle(review)}</strong>
        <p>{review.sequence === null ? "Direct approval" : `Step ${review.sequence}`} · Awaiting review</p>
        {reviewHref ? <Link className="ed-link" href={reviewHref} prefetch={false}>Open approval review <ArrowRight size={14} aria-hidden="true" /></Link>
          : <p>{review.actorCanReview ? "You’re eligible to review. This Work has no approval link on the desk." : `Waiting for ${reviewerName(review)}.`}</p>}
      </li>
    })}</ul> : <p>{work.status === "awaiting_approval" ? "Work is awaiting approval. The next review step is unavailable." : "No pending review is recorded."}</p>}
  </section>
}

function ResumeWork({ work }: { work: WorkItem }) {
  const href = investigationHref(work)
  if (!href) return null
  return <section className="ed-exhibits" aria-labelledby="desk-resume">
    <h3 id="desk-resume">Continue Work</h3>
    {work.drafts?.length ? <ul>{work.drafts.map(draft => {
      const query = new URLSearchParams({ artifactMode: "draft", artifactDocumentId: draft.documentId,
        artifactVersionId: draft.versionId, artifactWorkId: work.id })
      return <li key={draft.versionId}><Link className="ed-link" prefetch={false}
        href={`${href}&${query}`}>Resume {draft.title} · draft v{draft.ordinal} <ArrowRight size={14} aria-hidden="true" /></Link></li>
    })}</ul> : null}
    <Link className="ed-link" href={href} prefetch={false}>Resume Investigation <ArrowRight size={14} aria-hidden="true" /></Link>
  </section>
}

function exhibitHref(work: WorkItem, item: Evidence, exact: Version, compare = false) {
  const query = new URLSearchParams({ sourceId: item.sourceId, versionId: exact.id })
  if (compare) query.set("compare", "1")
  return `${work.href}&${query}`
}

function Exhibits({ work }: { work: WorkItem }) {
  return <section className="ed-exhibits" aria-labelledby="desk-exhibits">
    <h3 id="desk-exhibits">Sources and changes</h3>
    {work.evidence.length > 0 && <ul>{work.evidence.map((item, index) => <li key={item.sourceId}>
      <strong>{`Exhibit ${item.sourceId.slice(0, 8)}`}</strong>
      <div className="ed-links">
        <Link id={`desk-cited-${item.sourceId}`} className="ed-link" href={exhibitHref(work, item, item.cited)} prefetch={false}
          aria-label={`Open cited version ${item.cited.versionNumber} for exhibit ${index + 1}`}>Cited v{item.cited.versionNumber}</Link>
        {item.changed && <Link id={`desk-change-${item.sourceId}`} className="ed-link" href={exhibitHref(work, item, item.current, true)} prefetch={false}
          aria-label={`Compare cited version ${item.cited.versionNumber} with latest recorded version ${item.current.versionNumber} for exhibit ${index + 1}`}>
          Compare v{item.cited.versionNumber} → v{item.current.versionNumber}
        </Link>}
      </div>
    </li>)}</ul>}
    {!work.evidenceComplete ? <p className="ed-muted">The brief has incomplete source history.</p>
      : !work.evidence.length && <p className="ed-muted">This Work has no recorded citations.</p>}
  </section>
}

function Exhibit({ work, selection, headingRef }: {
  work: WorkItem; selection: ExhibitSelection; headingRef: Ref<HTMLHeadingElement>;
}) {
  const record = work.evidence.find(item => item.sourceId === selection.sourceId)
  const cited = record?.cited.id === selection.versionId
  const valid = record && (selection.compare ? record.changed && record.current.id === selection.versionId
    : cited || record.current.id === selection.versionId)
  const versions = valid && record ? selection.compare ? [record.cited, record.current] : [cited ? record.cited : record.current] : []
  const returnFocus = `desk-${selection.compare ? "change" : "cited"}-${selection.sourceId}`
  return <section className="ed-exhibits ed-exhibit" aria-labelledby="desk-exhibit">
    <h3 id="desk-exhibit" ref={headingRef} tabIndex={-1}>{selection.compare ? "Compare exhibit versions" : "Exact exhibit version"}</h3>
    {valid && record ? <>
      {work.exhibit && <p className="ed-exhibit-title">{work.exhibit.title}</p>}
      {selection.compare && <p role="status">{work.exhibit?.current === true ? "Latest source version checked. Review the change against the cited version."
        : work.exhibit ? "A newer source version exists. Reconcile this brief before making a decision."
          : "Current source version could not be checked with the available access."}</p>}
      <div className="ed-versions">{versions.map(exact => {
        const current = work.exhibit?.current === true && exact.id === selection.versionId
        const name = exact.id === record.cited.id ? `Cited version ${exact.versionNumber}`
          : `${current ? "Current source" : "Latest recorded"} version ${exact.versionNumber}`
        const content = work.exhibit?.versions.find(item => item.id === exact.id)?.content
        return <section key={exact.id} className="ed-version" aria-label={name}>
          <h4>{name}</h4>
          <p className="ed-muted">As of <time dateTime={exact.asOf}>{utcTime.format(new Date(exact.asOf))} UTC</time></p>
          {content ? <p className="ed-exhibit-text">{content}</p> : <p>Exact source content is unavailable for this brief.</p>}
          <details className="ed-disclosure"><summary>Version identifiers <ChevronDown className="ed-chevron" size={15} aria-hidden="true" /></summary>
            <CopyField name="Source ID" value={record.sourceId} />
            <CopyField name="Version ID" value={exact.id} />
            <CopyField name="Content hash" value={exact.contentHash} />
          </details>
        </section>
      })}</div>
      {selection.compare && <p className="ed-muted">Materiality and approval are reviewer decisions.</p>}
    </> : <p role="alert">This version is unavailable in the current brief. Choose a recorded version.</p>}
    <Link href={`${work.href}&focus=${returnFocus}`} className="ed-link" prefetch={false}><ArrowLeft size={14} aria-hidden="true" /> Back to brief</Link>
  </section>
}

function WorkCard({ work }: { work: WorkItem }) {
  const actionable = work.approvals.filter(review => review.actorCanReview)
  const waiting = work.approvals.filter(review => !review.actorCanReview)
  const changed = work.evidence.filter(item => item.changed).length
  return <article className="ed-card" aria-label={work.instruction}>
    <WorkHeading work={work} />
    <div className="ed-card-actions">
      <Link className="ed-primary" href={work.href} prefetch={false}>Open decision brief <ArrowRight size={16} aria-hidden="true" /></Link>
      <p className="ed-muted">
        {actionable.length > 0 ? `${actionable.length} for your review` : waiting.length ? `Waiting for ${reviewerName(waiting[0])}` : work.status === "awaiting_approval" ? "Review step unavailable" : "No pending review recorded"}
        {changed > 0 ? ` · ${changed} changed ${changed === 1 ? "exhibit" : "exhibits"}` : ""}
      </p>
    </div>
  </article>
}

function DeskItems({ works }: { works: WorkItem[] }) {
  const groups = [
    { title: "You can act", works: works.filter(work => work.approvals.some(review => review.actorCanReview)) },
    { title: "Waiting on someone else", works: works.filter(work => work.approvals.length > 0 && !work.approvals.some(review => review.actorCanReview)) },
    { title: "Other Work", works: works.filter(work => !work.approvals.length) },
  ]
  return <section className="ed-items" aria-label="Your Work">
    {works.length ? groups.filter(group => group.works.length).map(group => <section className="ed-items ed-review-group" aria-label={group.title} key={group.title}>
      <h2>{group.title}</h2>{group.works.map(work => <WorkCard key={work.id} work={work} />)}
    </section>) : <div className="ed-card ed-empty"><Inbox size={21} aria-hidden="true" />
      <h2>No Work on your desk yet</h2><p>Work will show up here when it’s assigned to you or you become its owner.</p>
    </div>}
  </section>
}

export function EmployeeDesk() {
  const mounted = useSyncExternalStore(subscribeToMount, clientMounted, serverMounted)
  const auth = useCentropyAuth()
  const { allowed, available, key, isCurrent, invalidate } = usePrivateRequestScope("employee-desk", "WORKFORCE_PARTICIPANT")
  const [read, setRead] = useState<{ key: string; data: z.infer<typeof desk> | null } | null>(null)
  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    void centropyGet("me/desk", undefined, controller.signal).then(value => {
      const data = desk.parse(value)
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, data })
    }).catch(() => {
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, data: null })
    })
    return () => controller.abort()
  }, [allowed, key, isCurrent])
  const current = allowed && read?.key === key ? read : null
  const loading = !mounted || auth.loading || auth.roleLoading
  return <DeskFrame title="Your desk" role={mounted ? auth.role : null} actions={mounted && (auth.session ? <>
    <button type="button" disabled={!allowed} onClick={invalidate}><RefreshCw size={16} aria-hidden="true" /> Refresh</button>
    <button type="button" onClick={() => void auth.signOut()}><LogOut size={16} aria-hidden="true" /> Sign out</button>
  </> : !auth.loading && <Link href="/centropy/login?desk=1">Sign in</Link>)}>
    {loading || (allowed && !current) ? <Skeleton message="Loading your employee desk…" /> :
      !allowed ? <p className="ed-card ed-message" role="status">{auth.roleError ?? auth.authError ??
        (!available ? "Your desk is unavailable while offline or in the background." : auth.session ? "Your desk is unavailable." : "Sign in to see your desk.")}</p> :
      current?.data ? <DeskItems works={current.data.works} /> :
      <p className="ed-card ed-message" role="alert">Your desk is unavailable. Try refreshing.</p>}
  </DeskFrame>
}

export function EmployeeDeskWork({ workId, selection, returnFocus }: { workId: string | null; selection: ExhibitSelection | null; returnFocus?: string }) {
  const mounted = useSyncExternalStore(subscribeToMount, clientMounted, serverMounted)
  const auth = useCentropyAuth()
  const sourceId = selection?.sourceId
  const versionId = selection?.versionId
  const compare = selection?.compare
  const identity = JSON.stringify([workId, sourceId, versionId, compare, returnFocus])
  const { allowed, available, key, isCurrent, invalidate } = usePrivateRequestScope(`employee-desk-work:${identity}`, "WORKFORCE_PARTICIPANT")
  const [read, setRead] = useState<{ key: string; work: WorkItem | null } | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const focused = useRef<string | null>(null)
  useEffect(() => {
    if (!allowed || !workId) return
    const controller = new AbortController()
    const params: Record<string, string> = { view: "desk" }
    if (sourceId && versionId) {
      params.sourceId = sourceId
      params.versionId = versionId
      if (compare) params.compare = "1"
    }
    void centropyGet(`works/${workId}`, params, controller.signal).then(value => {
      const { work } = z.object({ work: workRecord }).parse(value)
      if (work.id !== workId) throw new Error("Work ID did not match")
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, work })
    }).catch(() => {
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, work: null })
    })
    return () => controller.abort()
  }, [allowed, key, isCurrent, workId, sourceId, versionId, compare])
  const current = allowed && read?.key === key ? read : null
  const ready = Boolean(current?.work)
  useEffect(() => {
    if (!ready || focused.current === identity) return
    const returnTarget = returnFocus ? document.getElementById(returnFocus) : null
    const target = returnTarget ?? heading.current
    target?.focus()
    focused.current = identity
  }, [identity, ready, returnFocus])
  const loading = !mounted || auth.loading || auth.roleLoading
  return <DeskFrame title="Decision brief" role={mounted ? auth.role : null} back actions={mounted && auth.session ? <button
    type="button" disabled={!allowed || !workId} onClick={invalidate}><RefreshCw size={16} aria-hidden="true" /> Refresh brief</button> : undefined}>
    {loading ? <Skeleton message="Loading your decision brief…" />
      : !workId ? <p className="ed-card ed-message" role="alert">Work not found or unavailable.</p>
      : !allowed ? <p className="ed-card ed-message" role="status">{auth.roleError ?? auth.authError ??
        (!available ? "Your brief is unavailable while offline or in the background." : auth.session ? "Your Work record is unavailable." : <Link href="/centropy/login?desk=1">Sign in to view Work</Link>)}</p>
      : !current ? <Skeleton message="Loading your decision brief…" />
      : !current.work ? <p className="ed-card ed-message" role="alert">Work not found or unavailable. You can refresh the brief.</p>
      : <article className="ed-card">
        <WorkHeading work={current.work} />
        {selection ? <Exhibit work={current.work} selection={selection} headingRef={heading} /> : <NextActions work={current.work} headingRef={heading} />}
        {selection && <NextActions work={current.work} />}
        <Exhibits work={current.work} />
        {!selection && <ResumeWork work={current.work} />}
        <Activity events={current.work.events} />
      </article>}
  </DeskFrame>
}
