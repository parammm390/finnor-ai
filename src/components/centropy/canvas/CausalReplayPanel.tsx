"use client"

import { useEffect, useState } from "react"
import { ArrowLeft, ArrowRight, GitBranch, RefreshCw } from "lucide-react"
import { centropyGet } from "@/components/centropy/lib/api"
import { ReplayPlanSchema, ReplayViewSchema, ReplayWindowSchema, type ReplayItem, type ReplayPlan, type ReplayWindowPage } from "./causal-replay-contract"
import { InspectionWindow, readInspectionPosition, saveInspectionPosition, useInspectionWindows, type InspectionPage } from "./InspectionWindow"
import { useCentropyAuth } from "../lib/centropy-auth"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"

const narrations = ["trigger", "context", "plan", "governance", "execution", "verification", "outcome"] as const
const label = (value: string) => value.replaceAll("_", " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()

export function CausalReplayPanel({ workId, onClose, returnLabel = "Canvas" }: { workId: string; onClose: () => void; returnLabel?: string }) {
  const scope = usePrivateRequestScope(`causal-replay:${workId}`, "WORKFORCE_PARTICIPANT")
  const { session } = useCentropyAuth()
  return <ReplayRead key={scope.key} workId={workId} onClose={onClose} returnLabel={returnLabel}
    storageKey={`centropy:replay-window:${session?.user.id}:${workId}`} scope={scope} />
}

function ReplayRead({ workId, storageKey, scope, onClose, returnLabel }: {
  workId: string; storageKey: string; scope: ReturnType<typeof usePrivateRequestScope>; onClose: () => void; returnLabel: string
}) {
  const [result, setResult] = useState<ReplayPlan | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const { allowed, key, isCurrent } = scope

  useEffect(() => {
    if (!allowed) { setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const position = refresh === 0 ? readInspectionPosition(storageKey) : null
    const storedView = ReplayViewSchema.safeParse(position?.section)
    const pinned = position && storedView.success && /^[a-f0-9]{64}$/.test(position.revision) && position.offset % 24 === 0
    const requested = pinned ? { section: storedView.data, offset: position.offset } : { section: "path", offset: 0 }
    const query: Record<string, string> = pinned
      ? { revision: position.revision, section: requested.section, offset: String(requested.offset) }
      : {}
    const current = () => !controller.signal.aborted && isCurrent(key)
    void centropyGet<unknown>(`works/${workId}/replay`, { view: "plan", ...query }, controller.signal).then(raw => {
      if (!current()) return
      const data = ReplayPlanSchema.parse(raw)
      const first = decodePage(data.first, workId, data.plan)
      if (first.section !== requested.section || first.offset !== requested.offset) {
        throw new Error("The replay opened a different history window.")
      }
      setResult(data)
    }).catch(cause => {
      if (current()) setError(userMessage(cause, "Causal replay unavailable"))
    }).finally(() => { if (current()) setLoading(false) })
    return () => controller.abort()
  }, [allowed, isCurrent, key, refresh, storageKey, workId])

  return <div className="ct-replay">
    <header className="ct-replay__header"><button type="button" onClick={onClose}><ArrowLeft size={16} /> {returnLabel}</button><div><span>Read-only history</span><h2>Why did this happen?</h2></div><button type="button" onClick={() => setRefresh(value => value + 1)} aria-label="Refresh causal replay" disabled={loading || !allowed}><RefreshCw size={16} /></button></header>
    {!allowed ? <p role="status">The private replay is unavailable.</p> : null}
    {loading && allowed ? <p role="status">Reading the durable causal projection…</p> : null}
    {error ? <div className="ct-canvas__invalid" role="alert"><h3>Replay unavailable</h3><p>{error}</p><button type="button" onClick={() => setRefresh(value => value + 1)}>Read current replay</button></div> : null}
    {result ? <ReplayHistory key={`${result.plan.revision}:${result.plan.asOf}`} result={result} storageKey={storageKey} isCurrent={() => isCurrent(key)} /> : null}
  </div>
}

function decodePage(raw: ReplayWindowPage, workId: string, plan: ReplayPlan["plan"]): InspectionPage<ReplayItem> {
  if (plan.work.id !== workId || raw.workId !== workId || raw.revision !== plan.revision ||
      raw.total !== plan.totals[raw.section] || raw.offset % plan.windowSize !== 0 ||
      (raw.offset > 0 && raw.offset >= raw.total) || raw.items.length !== Math.min(plan.windowSize, raw.total - raw.offset)) {
    throw new Error("The replay data did not match the pinned Work history.")
  }
  return { section: raw.section, range: "", offset: raw.offset, total: raw.total, records: raw.items }
}

function ReplayHistory({ result, storageKey, isCurrent }: { result: ReplayPlan; storageKey: string; isCurrent: () => boolean }) {
  const { plan } = result
  const { work, completeness, explanation, asOf, revision } = plan
  const windows = useInspectionWindows<ReplayItem>(decodePage(result.first, work.id, plan), plan.windowSize, isCurrent, async (location, signal) => {
    const raw = ReplayWindowSchema.parse(await centropyGet<unknown>(`works/${work.id}/replay`, {
      view: location.section, revision, offset: String(location.offset),
    }, signal))
    return decodePage(raw, work.id, plan)
  })
  const { page, show } = windows
  const activeTab = page.section
  useEffect(() => { saveInspectionPosition(storageKey, revision, page) }, [page, revision, storageKey])
  const labels = { path: "Causal path", moments: "Recorded moments", gaps: "Missing links" } as const

  return <>
    <p className="ct-replay__objective">{work.objective}</p>
    <div className="ct-replay__meta"><span>{work.status.replaceAll("_", " ")}</span><span>{completeness.status === "complete" ? "complete" : "incomplete"} coverage</span><span><span className="ct-facts"><span>{completeness.provenEdges} proven</span><span>{completeness.missingEdges} missing links</span></span></span><time dateTime={asOf}>As of {new Date(asOf).toLocaleString()}</time></div>
    <p className="ct-replay__scope">Plan and execution here describe recorded Work actions. The Thread shows instruction phases separately.</p>
    <div className="ct-replay__narrative">{narrations.map(section => explanation[section] ? <div key={section}><span>{label(section)}</span><p>{explanation[section]}</p></div> : null)}</div>
    <nav className="ct-replay__tabs" aria-label="Replay views">{Object.entries(labels).map(([view, title]) =>
      <button type="button" key={view} aria-current={activeTab === view ? "page" : undefined} onClick={() => show({ section: view, range: "", offset: 0 })}>{title}</button>
    )}</nav>
    <section className={`ct-replay__${activeTab}`}>
      {activeTab === "path" ? <><h3><GitBranch size={18} /> Backend declared relationships</h3><p>Only recorded edges establish causality here. A nearby timestamp does not create a link.</p></> : null}
      {activeTab === "moments" ? <><h3>Recorded moments</h3><p>These events are ordered in time. Open Causal path for relationships between them.</p></> : null}
      {activeTab === "gaps" ? <h3>Representation gaps</h3> : null}
      <InspectionWindow window={windows} label={`${labels[activeTab as keyof typeof labels]} window`}>
        {page.total ? <div role="list">{page.records.map((item, index) => {
          const ordinal = page.offset + index
          const position = { role: "listitem", "aria-posinset": ordinal + 1, "aria-setsize": page.total, "data-inspection-ordinal": ordinal, tabIndex: -1 }
          if (typeof item === "string") return <p key={ordinal} {...position}>{item}</p>
          if ("at" in item) return <div className="ct-replay__moment" key={item.at} {...position}><time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time><strong>{item.headline}</strong><span><span className="ct-facts"><span>{label(item.stage)}</span><span>{item.nodeCount} linked node{item.nodeCount === 1 ? "" : "s"}</span></span></span></div>
          return <div className="ct-replay__edge" data-certainty={item.certainty} key={item.id} {...position}><div><span>{item.fromStage ? label(item.fromStage) : "source"}</span><strong>{item.from}</strong></div><div className="ct-replay__edge-link"><span>{label(item.relation)}</span><ArrowRight size={16} /><small>{item.certainty}{item.evidenceCount ? ` ${item.evidenceCount} evidence refs` : ""}</small></div><div><span>{item.toStage ? label(item.toStage) : "target"}</span><strong>{item.to}</strong></div>{item.explanation ? <p>{item.explanation}</p> : null}</div>
        })}</div> : <p>{activeTab === "path" ? "No causal edges are represented in this projection." : activeTab === "moments" ? "No recorded moments were returned." : "No gap is reported within the backend projection’s bounds."}</p>}
      </InspectionWindow>
      {activeTab === "gaps" && Object.values(plan.truncated).some(Boolean) ? <p>Projection bounds truncated part of the history.</p> : null}
    </section>
  </>
}
