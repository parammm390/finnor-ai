"use client"

import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { changeView, viewChoice } from "../shell/workspace-view"
import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronDown, Copy, FileText, History, ListChecks, LogOut, RefreshCw } from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react"
import { z } from "zod"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { centropyGet } from "../lib/api"
import { useCentropyAuth } from "../lib/centropy-auth"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { standingSettlementView } from "../product/contracts"
import { SettlementCommitments } from "./SettlementCommitments"
import "./employee-desk.css"

const DecisionHistory = lazy(() => import("./DecisionHistory").then(m => ({ default: m.DecisionHistory })))

const version = z.object({
  id: z.string().uuid(), versionNumber: z.number().int(), contentHash: z.string(), asOf: z.string().datetime(),
})
const evidence = z.object({ sourceId: z.string().uuid(), changed: z.boolean(), cited: version, current: version })
const count = z.number().int().nonnegative()
const supplierExceptions = z.object({
  waiting: count, disputed: count, superseded: count, transferred: count,
  approval: count, overdue: count, deadline: z.iso.datetime(),
}).strict()
const workRecord = z.object({
  supplierExceptions: supplierExceptions.optional(),
  deadlineAt: z.iso.datetime().optional(), atRisk: z.boolean().optional(),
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
const decisionBrief = workRecord.extend({
  hasDecision: z.boolean().optional(),
  review: z.unknown().optional(),
  standingSettlement: z.array(standingSettlementView.extend({
    planRevisionId: z.uuid().optional(), sourceVersionId: z.uuid().optional(),
    decisionDigest: z.string().optional(), disputedMinor: z.string().regex(/^\d+$/).optional(),
    preparedAction: z.unknown().optional(),
  })).default([]),
})

const subscribeToMount = () => () => {}
const clientMounted = () => true
const serverMounted = () => false
const utcDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" })
const utcTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" })

type WorkItem = z.infer<typeof desk>["works"][number]
type Evidence = z.infer<typeof evidence>
type Review = WorkItem["approvals"][number]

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
        <div className="ed-brand"><span className="ed-brand-mark" aria-hidden="true" />Centropy<span className="ed-bar-divider" /> <span>Employee workspace</span></div>
        {role === "owner" ? <Link className="ed-back" href="/centropy"><ArrowLeft size={16} aria-hidden /> Back to Centropy</Link>
          : <Link className="ed-back" href="/centropy/workforce">Workforce</Link>}
      </div>
    </header>
    <div className="ed-content">
      {back && <Link className="ed-back" href="/centropy/desk"><ArrowLeft size={16} aria-hidden="true" /> Back to desk</Link>}
      <div className="ed-intro">
        <div><h1>{title}</h1>
          <p className="ed-muted">{role ? `${label(role)} ` : ""}{back ? "Review context from this Work only" : "Work assigned to or owned by you"}</p></div>
        {actions && <div className="ed-actions">{actions}</div>}
      </div>
      {children}
    </div>
  </main>
}

function Skeleton({ message }: { message: string }) {
  return <div className="ed-card ed-skeleton" role="status">
    <span className="ct-visually-hidden">{message}</span>
    <i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" />
  </div>
}

function Status({ status }: { status: string }) {
  return <span className="ed-status" data-status={status}><i aria-hidden="true" />{label(status)}</span>
}

function Updated({ value }: { value: string }) {
  const delta = new Date(value).getTime() - Date.now()
  const minutes = Math.trunc(delta / 60_000)
  const days = Math.trunc(minutes / 1440)
  const hours = Math.trunc(minutes / 60)
  const text = days ? relative.format(days, "day") : hours ? relative.format(hours, "hour")
    : minutes ? relative.format(minutes, "minute") : "just now"
  return <time className="ed-muted" dateTime={value} title={value}>Updated {text}</time>
}

function CopyField({ name, value }: { name: string; value: string }) {
  const [feedback, setFeedback] = useState("")
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setFeedback("Copied")
    } catch {
      setFeedback("Couldn’t copy")
    }
  }
  return <div className="ed-copy"><span>{name}</span><code title={value}>{value}</code>
    <button type="button" className="ed-copy-action" onClick={() => void copy()} aria-label={`Copy ${name}`}><Copy size={14} aria-hidden="true" /></button>
    <span role="status" className={feedback ? "ed-copy-feedback" : "ct-visually-hidden"}>{feedback && `${feedback}: ${name}`}</span>
  </div>
}

function Provenance({ items }: { items: Evidence[] }) {
  return <details className="ed-disclosure">
    <summary><FileText size={15} aria-hidden="true" /> Provenance <ChevronDown className="ed-chevron" size={15} aria-hidden="true" /></summary>
    <div className="ed-provenance">{items.map(item => <div className="ed-provenance-source" key={item.sourceId}>
      <CopyField name="Source ID" value={item.sourceId} />
      <CopyField name="Cited version ID" value={item.cited.id} />
      <CopyField name="Cited hash" value={item.cited.contentHash} />
      {item.changed && <><CopyField name="Latest version ID" value={item.current.id} /><CopyField name="Latest hash" value={item.current.contentHash} /></>}
    </div>)}</div>
  </details>
}

function Activity({ events }: { events: WorkItem["events"] }) {
  const lines = (rows: WorkItem["events"]) => rows.map(event => <li key={event.sequence}>
    <span>{label(event.type)}</span><time dateTime={event.createdAt} title={event.createdAt}>{utcTime.format(new Date(event.createdAt))} UTC</time>
  </li>)
  return <section className="ed-activity" aria-label="Recent activity">
    <h3><History size={16} aria-hidden="true" /> Recent activity</h3>
    {events.length ? <><ol>{lines(events.slice(0, 3))}</ol>
      {events.length > 3 && <details className="ed-disclosure">
        <summary>{events.length - 3} earlier {events.length === 4 ? "event" : "events"}<ChevronDown className="ed-chevron" size={15} aria-hidden="true" /></summary>
        <ol start={4}>{lines(events.slice(3))}</ol>
      </details>}</> : <p className="ed-muted">No Work events recorded yet.</p>}
  </section>
}

function Change({ items, complete }: { items: Evidence[]; complete: boolean }) {
  return <section className="ed-detail" aria-label="What changed">
        <span className="ed-detail-icon ed-change-icon"><ArrowUpRight size={17} aria-hidden="true" /></span>
        <div><h3>What changed</h3>
          {items.length ? <ul>{items.map(item => <li key={item.sourceId}>
            <strong>Exhibit {item.changed ? <>v{item.cited.versionNumber} <span className="ed-version-arrow">→</span> v{item.current.versionNumber}</> : <>v{item.cited.versionNumber}</>}</strong>
            <p>Cited <time dateTime={item.cited.asOf} title={item.cited.asOf}>{utcDate.format(new Date(item.cited.asOf))}</time>
              {item.changed ? <> <span aria-hidden="true"> </span> Latest <time dateTime={item.current.asOf} title={item.current.asOf}>{utcDate.format(new Date(item.current.asOf))}</time></> : " No newer version recorded"}</p>
          </li>)}</ul> : <p>{complete ? "No cited exhibit versions recorded on this Work." : "The complete cited exhibit history is unavailable."}</p>}
          {!complete && items.length > 0 ? <p>The cited exhibit history is incomplete; additional sources or invalid records may be omitted.</p> : null}
        </div>
      </section>
}

function reviewTitle(review: Review) {
  return review.summary || label(review.actionType)
}

function isDiligenceReview(review: Review) {
  return review.approverCapability === "approve:pe_diligence_review"
}

function waitingOn(review: Review) {
  return isDiligenceReview(review) ? "You’re waiting on the diligence reviewer." : "You’re waiting on an eligible reviewer."
}

function AffectedReview({ reviews, brief = false }: { reviews: Review[]; brief?: boolean }) {
  return <section className="ed-detail" aria-label="Affected review">
        <span className="ed-detail-icon ed-review-icon"><ListChecks size={17} aria-hidden="true" /></span>
        <div><h3>Affected review</h3>
          {reviews.length ? <ul>{reviews.map(review => <li key={review.actionId}>
            <strong>{reviewTitle(review)}</strong>
            <p>{review.sequence === null ? "Direct approval Awaiting review" : `Step ${review.sequence} Awaiting review`}</p>
            {!brief && <p className={review.actorCanReview ? "ed-can-review" : undefined}>
              {review.actorCanReview ? "You can review this in the approval flow." : waitingOn(review)}
            </p>}
          </li>)}</ul> : <p>No pending review step is recorded for this Work.</p>}
        </div>
      </section>
}

type Version = z.infer<typeof version>
export type ExhibitSelection = { sourceId: string; versionId: string; compare: boolean }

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
        <p><span className="ct-facts"><span>{review.sequence === null ? "Direct approval" : `Step ${review.sequence}`}</span><span>Awaiting review</span></span></p>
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
        href={`${href}&${query}`}><span className="ct-facts"><span>Resume {draft.title}</span><span>draft v{draft.ordinal}</span></span><ArrowRight size={14} aria-hidden="true" /></Link></li>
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

function WorkHeading({ work }: { work: WorkItem }) {
  return <header className="ed-card-head"><div><h2>{work.instruction}</h2></div>
    <div className="ed-card-meta">
      {work.deadlineAt && <time dateTime={work.deadlineAt}>Due {new Date(work.deadlineAt).toLocaleString(undefined,
        { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })}</time>}
      <Status status={work.status} /><Updated value={work.updatedAt} />
    </div>
  </header>
}

function SupplierExceptions({ item }: { item: z.infer<typeof supplierExceptions> }) {
  const deadline = new Date(item.deadline)
  return <section className="ed-detail" aria-label="Supplier credits to review">
    <span className="ed-detail-icon" aria-hidden="true"><ListChecks size={17} /></span>
    <div>
      <h3>Supplier credits to review</h3>
      {item.disputed > 0 && <p><strong>{item.disputed} disputed</strong> Compare the destination posting with the approved claim before recognizing a credit.</p>}
      {item.superseded > 0 && <p><span className="ct-facts"><span>{item.superseded} with changed or unavailable terms</span><span>Recheck the source before approval.</span></span></p>}
      {item.transferred > 0 && <p><span className="ct-facts"><span>{item.transferred} reassigned</span><span>Check the new owner’s authority.</span></span></p>}
      {item.approval > 0 && <p>{item.approval} awaiting approval</p>}
      {item.waiting > 0 && <p><span className="ct-facts"><span>{item.waiting} awaiting confirmation</span><span>Check the original operation before retrying.</span></span></p>}
      <p>{item.overdue > 0 && <strong>{item.overdue} past due </strong>}Earliest cutoff <time dateTime={item.deadline}>{utcTime.format(deadline)} UTC</time></p>
    </div>
  </section>
}

function DecisionGuidance({ work }: { work: WorkItem }) {
  const eligible = work.approvals.filter(item => item.actorCanReview)
  if (!eligible.length) return null
  const changed = work.evidence.some(item => item.changed)
  return <div className="ed-muted">
    <p>{eligible.length === 1 ? "An eligible reviewer must decide before this step can proceed."
      : `You can review ${eligible.length} steps here. Each requires a separate decision.`}</p>
    <p>{!work.evidenceComplete ? "Hold the decision until you can verify the missing evidence."
      : changed ? "Compare the changed source with the cited version before deciding. Request a revision if the terms have changed."
      : "Check the proposed terms and authority. Approve only if both match the mandate. Declining stops this proposal."}</p>
  </div>
}

function WorkCard({ work }: { work: WorkItem }) {
  return <article className="ed-card" aria-label={work.instruction}>
    <WorkHeading work={work} />
    {work.supplierExceptions && <SupplierExceptions item={work.supplierExceptions} />}
    <div className="ed-detail-grid">
      <Change items={work.evidence} complete={work.evidenceComplete} />
      <AffectedReview reviews={work.approvals} />
    </div>
    <DecisionGuidance work={work} />
    <div className="ed-card-actions"><Link className="ed-primary" href={work.href}>Open decision brief <ArrowRight size={16} aria-hidden="true" /></Link>
      {work.evidence.length > 0 && <Provenance items={work.evidence} />}
    </div>
    <Activity events={work.events} />
  </article>
}

const queueCursor = z.object({ deadline: z.iso.datetime({ precision: 6 }), id: z.uuid() }).strict()
const supplierPage = z.object({
  items: z.array(z.object({ id: z.uuid(), instruction: z.string(), supplierExceptions }).strict()).max(20),
  next: queueCursor.nullable(),
}).strict()
type QueueCursor = z.infer<typeof queueCursor>

function DeskOverview({ works, owner, scope, revision }: {
  works: WorkItem[]
  owner: boolean
  scope: ReturnType<typeof usePrivateRequestScope>
  revision: number
}) {
  const { key, isCurrent } = scope
  const tab = viewChoice(useSearchParams(), "deskTab", ["recent", "supplier"], "recent")
  const [cursors, setPages] = useState<QueueCursor[]>([])
  const pages = tab === "supplier" && owner ? cursors : null
  const [response, setResponse] = useState<{ pages: QueueCursor[]; data: z.infer<typeof supplierPage> | null }>()
  useEffect(() => {
    if (!owner || !pages) return
    const controller = new AbortController()
    const after = pages.at(-1)
    const params = { queue: "supplier", ...(after && { afterDeadline: after.deadline, afterId: after.id }) }
    const accept = (data: z.infer<typeof supplierPage> | null) => {
      if (!controller.signal.aborted && isCurrent(key)) setResponse({ pages, data })
    }
    void centropyGet("me/desk", params, controller.signal)
      .then(value => accept(supplierPage.parse(value))).catch(() => accept(null))
    return () => controller.abort()
  }, [key, isCurrent, revision, owner, pages])
  if (!owner) return <DeskItems works={works} />
  const page = response?.pages === pages ? response?.data : undefined
  return <>
    <nav className="ed-summary" aria-label="Work lists">
      <div className="ed-actions">
        <button type="button" aria-pressed={!pages} onClick={() => changeView({ deskTab: null })}>Recent Work</button>
        <button type="button" aria-pressed={!!pages} onClick={() => changeView({ deskTab: "supplier" })}>Supplier follow-up</button>
      </div>
    </nav>
    {!pages ? <DeskItems works={works} /> :
      page === undefined ? <Skeleton message="Loading supplier credits…" /> :
      !page ? <p role="alert" className="ed-message">Supplier follow-up is unavailable. Refresh to try again.</p> :
      <section className="ed-items" aria-label="Assigned supplier credits">
        <p role="status" className="ed-muted">{page.items.length ? "Page " + (pages.length + 1)
          : pages.length ? "No more credits on this page." : "No supplier credits need follow-up."}</p>
        {page.items.map(item => <article className="ed-card" key={item.id}>
          <header className="ed-card-head"><h2>{item.instruction}</h2></header>
          <SupplierExceptions item={item.supplierExceptions} />
          <div className="ed-card-actions">
            <Link className="ed-primary" href={"/centropy/desk/work?workId=" + item.id}>Open decision brief <ArrowRight size={16} aria-hidden="true" /></Link>
          </div>
        </article>)}
        {(pages.length > 0 || page.next) && <nav aria-label="Credit pages" className="ed-actions">
          {pages.length > 0 && <button type="button" onClick={() => setPages(pages.slice(0, -1))}>Previous</button>}
          {page.next && <button type="button" onClick={() => page.next && setPages([...pages, page.next])}>Next</button>}
        </nav>}
      </section>}
  </>
}

function DeskItems({ works }: { works: WorkItem[] }) {
  const [limit, setLimit] = useState(5)
  const exceptions = works.filter(work => work.supplierExceptions).sort((a, b) =>
    Number(Boolean(b.supplierExceptions?.disputed)) - Number(Boolean(a.supplierExceptions?.disputed))
    || a.supplierExceptions!.deadline.localeCompare(b.supplierExceptions!.deadline))
  const routine = works.filter(work => !work.supplierExceptions)
  const withoutReview = routine.filter(work => !work.approvals.length)
  const needsAttention = (work: WorkItem) => work.atRisk || ["blocked", "failed", "awaiting_approval"].includes(work.status)
  const groups = [
    { title: "Supplier credits needing follow-up", works: exceptions },
    { title: "You can act", works: routine.filter(work => work.approvals.some(review => review.actorCanReview)) },
    { title: "Waiting on someone else", works: routine.filter(work => work.approvals.length > 0 && !work.approvals.some(review => review.actorCanReview)) },
    { title: "Blocked or due within 24 hours", works: withoutReview.filter(needsAttention) },
    { title: "Changed evidence", works: withoutReview.filter(work => !needsAttention(work) && work.evidence.some(item => item.changed)) },
    { title: "Completed", works: withoutReview.filter(work => work.status === "completed" && !needsAttention(work) && !work.evidence.some(item => item.changed)) },
    { title: "No pending review", works: withoutReview.filter(work => work.status !== "completed" && !needsAttention(work) && !work.evidence.some(item => item.changed)) },
  ]
  if (!works.length) return <h2 className="ed-muted">No work assigned</h2>
  return <section className="ed-items" aria-label="Your Work">
    {works.length === 20 && <p className="ed-muted">Showing the first 20 assigned items, with pending reviews and deadlines first.</p>}
    {groups.filter(group => group.works.length).map(group => <section className="ed-items ed-review-group" aria-label={group.title} key={group.title}>
      <h3>{group.title}</h3>
      {group.works.slice(0, limit).map(work => <WorkCard key={work.id} work={work} />)}
    </section>)}
    {groups.some(group => group.works.length > limit) &&
      <button type="button" onClick={() => setLimit(value => value + 10)}>Show more</button>}
  </section>
}

function DecisionDetail({ workId, isCurrent, revision }: { workId: string; isCurrent: () => boolean; revision: number }) {
  const [open, setOpen] = useState(false)
  const [result, setDetail] = useState<{ revision: number; started: number; work: z.infer<typeof decisionBrief> | null }>()
  const detail = result?.revision === revision ? result : undefined
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const started = performance.now()
    void centropyGet(`works/${workId}`, { view: "desk", history: "decision" }, controller.signal).then(value => {
      const { work } = z.object({ work: decisionBrief }).parse(value)
      if (controller.signal.aborted || !isCurrent()) return
      setDetail({ revision, started, work: work.id === workId && work.review != null ? work : null })
    }).catch(() => {
      if (!controller.signal.aborted && isCurrent()) setDetail({ revision, started, work: null })
    })
    return () => controller.abort()
  }, [open, workId, isCurrent, revision])
  return <>
    <button type="button" className="ed-back" aria-expanded={open} onClick={() => {
      setDetail(undefined)
      setOpen(!open)
    }}>{open ? "Hide decision history" : "Inspect decision history"}</button>
    {open && (detail === undefined ? <p role="status">Checking the original decision…</p>
      : !detail.work ? <p role="status">The original decision could not be verified.</p>
      : <Suspense fallback={<p role="status">Opening decision history…</p>}>
        <DecisionHistory history={detail.work.review} workId={workId} commitments={detail.work.standingSettlement}
          isCurrent={isCurrent} started={detail.started} />
      </Suspense>)}
  </>
}

function DecisionBrief({ work, mayInspect, revision, isCurrent, onWorkUnavailable, selection, returnFocus }: {
  selection: ExhibitSelection | null
  returnFocus?: string
  mayInspect: boolean; revision: number; work: z.infer<typeof decisionBrief>; isCurrent: () => boolean; onWorkUnavailable: () => void }) {
  const heading = useRef<HTMLHeadingElement | null>(null)
  useEffect(() => {
    const target = returnFocus ? document.getElementById(returnFocus) : null
    if (target) target.focus()
    else heading.current?.focus()
  }, [returnFocus, selection])
  return <article className="ed-card" aria-label={work.instruction}>
    <WorkHeading work={work} />
    {selection && <Exhibit work={work} selection={selection} headingRef={heading} />}
    <NextActions work={work} headingRef={selection ? undefined : heading} />
    <div className="ed-detail-grid">
      <Change items={work.evidence} complete={work.evidenceComplete} />
      <AffectedReview reviews={work.approvals} brief />
    </div>
    {mayInspect && (work.hasDecision || work.standingSettlement.length > 0) &&
      <DecisionDetail workId={work.id} isCurrent={isCurrent} revision={revision} />}
    <div className="ed-brief-sections">
      <section aria-label="Who acts next">
        <h3>Who acts next</h3>
        {work.approvals.length ? work.approvals.map(review => <div key={review.actionId}>
          {work.approvals.length > 1 && <strong>{reviewTitle(review)}</strong>}
          <p>{isDiligenceReview(review) ? "Diligence reviewer" : "Reviewer holding the required capability"} <code>{review.approverCapability}</code></p>
          <p className="ed-muted">Reviewer not yet assigned in this record.</p>
        </div>) : <p>Next responsible role is not recorded.</p>}
      </section>
      <section aria-label="What you can do">
        <h3>What you can do</h3>
        {work.approvals.map(review => <div key={review.actionId}>
          {work.approvals.length > 1 && <strong>{reviewTitle(review)}</strong>}
          <p className={review.actorCanReview ? "ed-can-review" : undefined}>
            {review.actorCanReview ? "You can review this in the approval flow." : waitingOn(review)}
          </p>
        </div>)}
        <p className="ed-muted">{work.evidence.length ? "Read this Work and inspect the recorded versions in Provenance." : "Read this Work and its recent activity."} No approval is submitted from this brief.</p>
      </section>
      <section aria-label="Impact">
        <h3>Impact</h3>
        {work.standingSettlement.length ? <SettlementCommitments commitments={work.standingSettlement} workId={work.id} isCurrent={isCurrent} onWorkUnavailable={onWorkUnavailable} />
          : <p>Financial impact isn’t known from this record. {work.evidence.length ? "See Sources and changes for the versions recorded on this brief." : work.evidenceComplete ? "No cited exhibit versions are recorded on this Work." : "The complete cited exhibit history is unavailable."}</p>}
        {work.evidence.length > 0 && <Provenance items={work.evidence} />}
      </section>
    </div>
    <Exhibits work={work} />
    {mayInspect && !selection && <ResumeWork work={work} />}
    <Activity events={work.events} />
  </article>
}

// A refresh never inherits an earlier request's right to disclose a receipt.
// Keep harmless polling in-place so it cannot reset a disclosure or focus.
function useDeskUpdates(scope: ReturnType<typeof usePrivateRequestScope>, workId?: string | null) {
  const { allowed, invalidate } = scope
  const [revision, refresh] = useState(0)
  useEffect(() => {
    if (!allowed || workId === null) return
    const timer = setInterval(() => refresh(n => n + 1), 30_000)
    const release = onBusinessInvalidation(({ path, source, tags }) => {
      if (source === "resync" || tags.some(t => ["authority", "connections", "m365"].includes(t))) return invalidate()
      const target = path?.match(/^\/?works\/([a-f0-9-]{36})(?:\/|$)/i)?.[1]
      if (target && workId && target.toLowerCase() !== workId.toLowerCase()) return
      if (target || tags.some(t => ["work", "documents", "artifacts", "receipt", "corrections", "ic"].includes(t))) invalidate()
    })
    return () => { clearInterval(timer); release() }
  }, [allowed, invalidate, workId])
  return revision
}

export function EmployeeDesk() {
  const mounted = useSyncExternalStore(subscribeToMount, clientMounted, serverMounted)
  const auth = useCentropyAuth()
  const scope = usePrivateRequestScope("employee-desk", "WORKFORCE_PARTICIPANT")
  const { allowed, key, isCurrent } = scope
  const revision = useDeskUpdates(scope)
  const [read, setRead] = useState<{ key: string; data: z.infer<typeof desk> | null } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    if (allowed) void centropyGet("me/desk", undefined, controller.signal).then(value => {
      const data = desk.parse(value)
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, data })
    }).catch(() => {
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, data: null })
    })
    return () => controller.abort()
  }, [allowed, key, isCurrent, revision])
  const current = scope.allowed && read?.key === scope.key ? read : null
  const loading = !mounted || auth.loading || auth.roleLoading
  return <DeskFrame title="Your desk" role={mounted ? auth.role : null} actions={mounted && (auth.session ? <>
    <button type="button" disabled={!allowed} onClick={scope.invalidate}><RefreshCw size={16} aria-hidden="true" /> Refresh</button>
    <button type="button" onClick={() => void auth.signOut()}><LogOut size={16} aria-hidden="true" /> Sign out</button>
  </> : !auth.loading && <Link href="/centropy/login?desk=1">Sign in</Link>)}>
    {loading || (allowed && !current) ? <Skeleton message="Loading your employee desk…" /> :
      !allowed ? <p className="ed-card ed-message" role="status">{auth.roleError ?? auth.authError ??
        (!scope.available ? "Your desk is unavailable while offline or in the background." : auth.session ? "Your desk is unavailable." : "Sign in to see your desk.")}</p> :
      current?.data ? <DeskOverview key={key} works={current.data.works} owner={auth.role === "owner"} scope={scope} revision={revision} /> :
      <p className="ed-card ed-message" role="alert">Your desk is unavailable. Try refreshing.</p>}
  </DeskFrame>
}

export function EmployeeDeskWork({ workId, selection = null, returnFocus }: {
  workId: string | null
  selection?: ExhibitSelection | null
  returnFocus?: string
}) {
  const sourceId = selection?.sourceId
  const versionId = selection?.versionId
  const compare = selection?.compare
  const mounted = useSyncExternalStore(subscribeToMount, clientMounted, serverMounted)
  const auth = useCentropyAuth()
  const scope = usePrivateRequestScope(JSON.stringify(["employee-desk-work", workId, sourceId, versionId, compare]), "WORKFORCE_PARTICIPANT")
  const { allowed, key, isCurrent } = scope
  const revision = useDeskUpdates(scope, workId)
  const isCurrentWork = useCallback(() => isCurrent(key), [key, isCurrent])
  const [read, setRead] = useState<{ key: string; work: z.infer<typeof decisionBrief> | null } | null>(null)
  useEffect(() => {
    if (!allowed || !workId) return
    const controller = new AbortController()
    const params: Record<string, string> = { view: "desk" }
    if (auth.role === "owner" && sourceId && versionId) {
      params.sourceId = sourceId
      params.versionId = versionId
      if (compare) params.compare = "1"
    }
    void centropyGet(`works/${workId}`, params, controller.signal).then(value => {
      const { work } = z.object({ work: decisionBrief }).parse(value)
      if (work.id !== workId) throw new Error("Work ID did not match")
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, work })
    }).catch(() => {
      if (!controller.signal.aborted && isCurrent(key)) setRead({ key, work: null })
    })
    return () => controller.abort()
  }, [allowed, key, isCurrent, workId, revision, sourceId, versionId, compare, auth.role])
  const current = allowed && read?.key === key ? read : null
  const loading = !mounted || auth.loading || auth.roleLoading
  return <DeskFrame title="Decision brief" role={mounted ? auth.role : null} back>
    {loading ? <Skeleton message="Loading your decision brief…" />
      : !workId ? <p className="ed-card ed-message" role="alert">Work not found or unavailable.</p>
      : !allowed ? <p className="ed-card ed-message" role="status">{auth.roleError ?? auth.authError ??
        (auth.session ? "Your Work record is unavailable." : <Link href="/centropy/login?desk=1">Sign in to view Work</Link>)}</p>
      : !current ? <Skeleton message="Loading your decision brief…" />
      : !current.work ? <p className="ed-card ed-message" role="alert">Work not found or unavailable. You can refresh the brief.</p>
      : <DecisionBrief key={key} selection={selection} returnFocus={returnFocus} revision={revision} mayInspect={auth.role === "owner"} work={current.work} isCurrent={isCurrentWork}
          onWorkUnavailable={() => { if (isCurrent(key)) { scope.invalidate(); setRead({ key, work: null }) } }} />}
  </DeskFrame>
}
