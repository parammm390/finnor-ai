"use client"

import { useSearchParams } from "next/navigation"
import { changeView, viewChoice } from "../shell/workspace-view"
import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { ArrowRight, ArrowUpRight, RefreshCw, Search } from "lucide-react"
import { centropyPost } from "@/components/centropy/lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { useCompanyBrainRoots } from "@/components/centropy/pe/use-pe-data"
import { refKey, type CandidateCompanyBrainAction, type CompanyBrainEdge, type CompanyBrainFact, type CompanyBrainNode, type CompanyBrainObjectRef, type CompanyBrainProjection, type CompanyBrainSearchResult, type CompanyBrainSourceRef, type PeWorldRootRef } from "@/components/centropy/pe/contracts"
import { GrowthBusinessInvitations } from "./GrowthOperatingProgramPanel"
import { ClosingProgrammePanel } from "../closing/ClosingProgrammePanel"
import { LiveInstitutionalControl } from "../controls/LiveInstitutionalControl"
import { isHumanOnlyPlannerAction } from "@/lib/centropy/browser-route-decisions"
import { userMessage } from "../lib/user-message"
const WorldRelationships = lazy(() => import("./WorldRelationships").then((module) => ({ default: module.WorldRelationships })))
const HumanControlDesk = lazy(() => import("../controls/HumanControlDesk").then((module) => ({ default: module.HumanControlDesk })))
const WorldWorkRecord = lazy(() => import("./WorldWorkRecord").then(module => ({ default: module.WorldWorkRecord })))
const RealWorldServicePanel = lazy(() => import("./RealWorldServicePanel").then(module => ({ default: module.RealWorldServicePanel })))
const ConfidentialComputationPanel = lazy(() => import("./ConfidentialComputationPanel").then(module => ({ default: module.ConfidentialComputationPanel })))

type WorldTab = "overview" | "record" | "relationships" | "provenance" | "history" | "evidence" | "decisions" | "actions"
type WorldGroup = "all" | "risks" | "committee" | "evidence" | "work" | "underwriting"
type Traverse = { nodes: CompanyBrainNode[]; edges: CompanyBrainEdge[]; page?: { truncated: boolean; total: number } }
type Provenance = { sourceRefs: CompanyBrainSourceRef[]; evidenceNodes: CompanyBrainNode[] }
type History = { support: string; entries: Array<{ version: number; recordedAt: string; observedAt: string | null }> }
type Actions = { actions: CandidateCompanyBrainAction[]; authorization: string }
type Detail = Traverse | Provenance | History | Actions | null

const TABS: Array<{ id: WorldTab; label: string }> = [
  { id: "overview", label: "Overview" }, { id: "relationships", label: "Relationships" }, { id: "provenance", label: "Provenance" },
  { id: "history", label: "History" }, { id: "evidence", label: "Evidence" }, { id: "decisions", label: "Decisions" }, { id: "actions", label: "Actions" },
]
const GROUPS: Array<{ id: WorldGroup; label: string }> = [
  { id: "all", label: "All" }, { id: "risks", label: "Risks" }, { id: "committee", label: "Committee" },
  { id: "evidence", label: "Evidence" }, { id: "work", label: "Work" }, { id: "underwriting", label: "Underwriting" },
]
const labelType = (type: string) => type.replace(/^pe_/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase()
const textValue = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : typeof value === "string" && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value) ? value.replaceAll("_", " ") : typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : value == null ? "No value recorded" : "Structured source value"
const technicalFact = (fact: CompanyBrainFact) => /(^id$|(?:_|\b)id$|Id$|hash$|Hash$|ref$|Ref$|tenant|^version$|graphVersion|sourceSystem|observedAt)/i.test(fact.key) || (typeof fact.value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{23,}$/i.test(fact.value))
const validDate = (value: string) => new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
const rootKey = (root: PeWorldRootRef) => `${root.entityType}:${root.entityId}`
function inGroup(node: CompanyBrainNode, group: WorldGroup) {
  if (group === "all") return true
  if (group === "risks") return /risk|finding|dissent|conflict/.test(node.type)
  if (group === "committee") return /ic_|decision|vote/.test(node.type)
  if (group === "evidence") return /evidence|source|document|artifact/.test(node.type)
  if (group === "work") return /work|plan|action|effect|receipt|attention|agent/.test(node.type)
  return /underwriting|assumption|scenario|sensitivity/.test(node.type)
}
function worldPriority(node: CompanyBrainNode, root: PeWorldRootRef | null): number {
  if (root && node.ref.type === root.entityType && node.ref.id === root.entityId) return 0
  if (node.type === "pe_deal_risk") return 1
  if (node.type === "pe_finding") return 2
  if (node.type === "pe_closing_condition" || node.type === "pe_closing_item") return 3
  if (node.type === "pe_ic_decision_proposal" || node.type === "pe_decision") return 4
  if (node.type === "underwriting_run") return 5
  if (/work/.test(node.type)) return 6
  if (/attention/.test(node.type)) return 7
  return 10
}

type WorldExplorerProps = {
  root: PeWorldRootRef | null
  projection: CompanyBrainProjection | null
  projectionStatus: "idle" | "loading" | "ready" | "error"
  projectionError: string | null
  initialObject: CompanyBrainObjectRef | null
  workId?: string | null
  onSelectRoot: (root: PeWorldRootRef) => void
  onSelectObject: (ref: CompanyBrainObjectRef) => void
  onAsk: (node: CompanyBrainNode, prompt?: string) => void
  onRefresh: () => void
}
export function WorldExplorer(props: WorldExplorerProps) {
  const scope = usePrivateRequestScope(`${props.root?.entityType ?? "none"}:${props.root?.entityId ?? "none"}:${props.initialObject?.type ?? "none"}:${props.initialObject?.id ?? "none"}`)
  if (!scope.allowed) return null
  if (props.root && props.projectionStatus === "error") return <p role="alert">The current context is unavailable. Reload authorized sources to continue.</p>
  return <WorldExplorerContent key={scope.key} {...props} />
}
function WorldExplorerContent({ root, projection, projectionStatus, projectionError, initialObject, workId, onSelectRoot, onSelectObject, onAsk, onRefresh }: WorldExplorerProps) {
  const roots = useCompanyBrainRoots()
  const [query, setQuery] = useState("")
  const [searchResults, setSearchResults] = useState<CompanyBrainSearchResult[] | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const search = useSearchParams()
  const group = viewChoice(search, "brainGroup", GROUPS.map(item => item.id), "all")
  const [page, setPage] = useState({ query, group, count: 10 })
  const limit = page.group === group && page.query === query ? page.count : 10
  const showMore = <button type="button" className="ct-session-more" onClick={() => setPage({ query, group, count: limit + 10 })}>Show more</button>
  const [controlsOpen, setControlsOpen] = useState(false)
  const [closingControlsOpen, setClosingControlsOpen] = useState(false)
  const selected = initialObject ?? projection?.nodes.find(node =>
    node.ref.type === root?.entityType && node.ref.id === root?.entityId)?.ref ?? null
  const tabs = TABS.map(item => item.id)
  if (selected?.type === "work") tabs.push("record")
  const tab = viewChoice(search, "brainTab", tabs, selected?.type === "work" ? "record" : "overview")
  const [result, setResult] = useState<{ key: string; data: Detail; error: string | null } | null>(null)
  const rootsList = useMemo(() => [...new Map((roots.data ?? []).flatMap((result) => result.rootRefs.map((ref) => [rootKey(ref), { root: ref, label: result.ref.id === ref.entityId ? result.label : `${labelType(ref.entityType)} ${ref.entityId.slice(0, 8)}` }]))).values()], [roots.data])

  useEffect(() => {
    if (!query.trim()) { setSearchResults(null); setSearchError(null); setSearching(false); return }
    let active = true
    setSearching(true)
    setSearchResults(null)
    setSearchError(null)
    const timer = window.setTimeout(() => {
      void centropyPost<{ results: CompanyBrainSearchResult[] }>("company-brain/search", { query: query.trim(), ...(root ? { root: { entityType: root.entityType, entityId: root.entityId } } : {}), limit: 50 })
        .then((result) => { if (active) { setSearchResults(Array.isArray(result.results) ? result.results : []); setSearchError(null) } })
        .catch((cause) => { if (active) { setSearchResults(null); setSearchError(userMessage(cause, "Search unavailable")) } })
        .finally(() => { if (active) setSearching(false) })
    }, 250)
    return () => { active = false; window.clearTimeout(timer) }
  }, [query, root])

  const selectedNode = projection?.nodes.find((node) => selected && refKey(node.ref) === refKey(selected)) ?? null
  const rootNode = root && projection?.nodes.find(node => node.ref.type === root.entityType && node.ref.id === root.entityId)
  const otherRoots = root ? rootsList.filter(item => rootKey(item.root) !== rootKey(root)) : rootsList
  const ordinaryFacts = selectedNode?.facts.filter((fact) => !technicalFact(fact)) ?? []
  const technicalFacts = selectedNode?.facts.filter(technicalFact) ?? []
  const selectedKey = selected ? refKey(selected) : null
  const detailKey = JSON.stringify([selectedKey, tab])
  const tabNeedsRead = tab !== "overview" && tab !== "record"
  const detail = result?.key === detailKey ? result.data : null
  const detailError = result?.key === detailKey ? result.error : null
  const detailLoading = tabNeedsRead && result?.key !== detailKey
  useEffect(() => {
    if (!root || !selected || !selectedNode || !tabNeedsRead) { setResult(null); return }
    let active = true
    setResult(null)
    const operation = tab === "relationships" ? "traverse" : tab === "evidence" ? "evidence-lineage" : tab === "decisions" ? "decision-lineage" : tab === "actions" ? "available-actions" : tab
    const body = { root: { entityType: root.entityType, entityId: root.entityId }, ref: selected, ...(operation === "traverse" ? { depth: 2, direction: "both", limit: 80 } : {}), ...(operation === "history" ? { limit: 50 } : {}) }
    void centropyPost<Detail>(`company-brain/${operation}`, body)
      .then((result) => { if (active) setResult({ key: detailKey, data: result, error: null }) })
      .catch((cause) => { if (active) setResult({ key: detailKey, data: null, error: userMessage(cause, "Record unavailable.") }) })
    return () => { active = false }
  }, [root, selectedNode, tab, selected, detailKey, tabNeedsRead])

  const shownNodes = query.trim() && root
    ? (searchResults ?? []).flatMap((result) => projection?.nodes.find((node) => inGroup(node, group) && refKey(node.ref) === refKey(result.ref)) ?? [])
    : [...(projection?.nodes.filter((node) => inGroup(node, group)) ?? [])].sort((left, right) => worldPriority(left, root) - worldPriority(right, root) || left.label.localeCompare(right.label))
  const shownRoots = query.trim() && !root
    ? [...new Map((searchResults ?? []).flatMap(result => result.rootRefs.map(candidate => [rootKey(candidate), {
      root: candidate,
      label: rootsList.find(item => rootKey(item.root) === rootKey(candidate))?.label
        ?? (candidate.entityId === result.ref.id ? result.label : `${labelType(candidate.entityType)} ${candidate.entityId.slice(0, 8)}`),
    }] as const))).values()]
    : rootsList

  function pick(ref: CompanyBrainObjectRef) { onSelectObject(ref) }
  function selectRoot(next: PeWorldRootRef) { onSelectRoot(next) }
  const closingDealId = root?.entityType === "pe_deal" ? root.entityId : selectedNode?.rootRefs.find((ref) => ref.entityType === "pe_deal")?.entityId
  const closingType = selectedNode?.type === "pe_closing_condition" ? "closing-waivers" : selectedNode?.type === "pe_closing_item" ? "closing-verification" : null
  const closingVersion = Number(selectedNode?.version)
  const closingEligible = Boolean(selectedNode && (closingType === "closing-waivers" ? ["open", "evidence_pending"].includes(selectedNode.state ?? "") : selectedNode.state === "ready"))
  const [serviceInvitationsOpen, setServiceInvitationsOpen] = useState(false)

  return <div className="ct-world">
    <header className="ct-world__header">
      <h2>{root ? rootNode?.label ?? "Records" : "Deals and organizations"}</h2>
      <button type="button" onClick={onRefresh} disabled={projectionStatus === "loading"} aria-label="Refresh records" title="Refresh records">
        <RefreshCw size={16} aria-hidden />
      </button>
    </header>
    <div className="ct-world__toolbar">
      <label>
        <Search size={17} aria-hidden />
        <span className="ct-visually-hidden">Search World</span>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)}
          placeholder={root ? "Search records…" : "Search by name or ID…"} />
      </label>
      {otherRoots.length > 0 && <select aria-label="Choose record" value={root ? rootKey(root) : ""} onChange={event => {
        const found = otherRoots.find(item => rootKey(item.root) === event.target.value)
        if (found) selectRoot(found.root)
      }}>
        <option value={root ? rootKey(root) : ""} disabled>{root ? "Switch record" : "Choose record"}</option>
        {otherRoots.map(item => <option value={rootKey(item.root)} key={rootKey(item.root)}>{item.label}</option>)}
      </select>}
    </div>
    {searching ? <p className="ct-world__status" role="status">Searching records…</p> : null}
    {searchError ? <p className="ct-world__error" role="alert">{searchError}</p> : null}
    {roots.error ? <p className="ct-world__error" role="alert">Records unavailable. {roots.error}</p> : null}
    {!root ? <div className="ct-world__roots">{shownRoots.length ? shownRoots.slice(0, limit).map((item) => <button type="button" key={rootKey(item.root)} onClick={() => selectRoot(item.root)}><span><strong>{item.label}</strong><small>{labelType(item.root.entityType)}</small></span><ArrowRight size={16} /></button>) : roots.status === "loading" ? <p role="status">Loading records…</p> : searchResults && !searching ? <p>No matching records.</p> : null}{shownRoots.length > limit && showMore}</div> : <>
      {projectionStatus === "loading" && !projection ? <p className="ct-world__status" role="status">Loading records…</p> : null}
      {projectionError ? <p className="ct-world__error" role="alert">Records unavailable. {projectionError}</p> : null}
      {projection ? <>{(projection.bounds.truncated || projection.sourceStatus.some(source => source.status !== "complete")) && <p className="ct-world__warning" role="status">Some records may be missing.</p>}
        {group==="work"?<Suspense fallback={<p role="status">Opening confidential computation…</p>}><ConfidentialComputationPanel root={root} onWorkCreated={id=>{
         onRefresh();pick({namespace:"core",owner:"@finnor/db",type:"work",id})
        }}/></Suspense>:null}
        <div className="ct-world__body">
          <aside className="ct-world__index" aria-label="World records">
            <div className="ct-world__groups" role="group" aria-label="Filter records">
              {GROUPS.map(item => <button type="button" key={item.id} aria-pressed={group === item.id}
                onClick={() => changeView({ brainGroup: item.id === "all" ? null : item.id })}>{item.label}</button>)}
            </div>
            <div className="ct-world__objects">
              {shownNodes.slice(0, limit).map(node => <button type="button" key={refKey(node.ref)}
                aria-pressed={refKey(node.ref) === selectedKey} onClick={() => pick(node.ref)}>
                <strong>{node.label}</strong>
                <small>{labelType(node.type)}</small>
                <ArrowRight size={14} aria-hidden />
              </button>)}
              {!shownNodes.length && !searching && !searchError && (!query.trim() || searchResults) && <p>No matching records.</p>}
              {shownNodes.length > limit && showMore}
            </div>
          </aside>
          <section className="ct-world__detail" aria-label="Selected record">{selectedNode ? <>
            <header>
              {selectedNode !== rootNode && <h3>{selectedNode.label}</h3>}
              {selectedNode.epistemicState !== "KNOWN" && <span className="ct-truth" data-state={selectedNode.epistemicState}>{selectedNode.epistemicState.toLowerCase()}</span>}
              {selectedNode.state && <span>{textValue(selectedNode.state)}</span>}
              <button type="button" onClick={() => onAsk(selectedNode)}>Ask Centropy <ArrowUpRight size={15} aria-hidden /></button>
            </header>
            <nav aria-label="Object detail">
              {selectedNode.type === "work" && <button type="button" aria-current={tab === "record" ? "page" : undefined}
                onClick={() => changeView({ brainTab: "record" })}>Work record</button>}
              {TABS.map(item => <button type="button" key={item.id} aria-current={tab === item.id ? "page" : undefined}
                onClick={() => changeView({ brainTab: item.id })}>{item.label}</button>)}
            </nav>
            {tab === "overview" ? <div className="ct-world__detail-content">{ordinaryFacts.length ? <dl>{ordinaryFacts.map((fact) => <div key={fact.key}><dt>{labelType(fact.key)}</dt><dd>{textValue(fact.value)}{fact.epistemicState !== "KNOWN" && <span className="ct-truth" data-state={fact.epistemicState}>{fact.epistemicState.toLowerCase()}</span>}</dd></div>)}</dl> : null}{technicalFacts.length ? <details className="ct-world__technical"><summary>Record details</summary><dl>{technicalFacts.map((fact) => <div key={fact.key}><dt>{labelType(fact.key)}</dt><dd>{textValue(fact.value)}</dd></div>)}</dl></details> : null}{selectedNode.epistemicWarnings.map((warning) => <p className="ct-world__warning" key={warning.propositionId}>{warning.reason}</p>)}</div> : null}
            {tab === "record" && selectedNode.type === "work" ? <Suspense fallback={<p role="status">Loading work…</p>}><WorldWorkRecord key={selectedNode.ref.id} root={root} workId={selectedNode.ref.id} onChanged={onRefresh} /></Suspense> : null}
            {tab === "overview" && selectedNode.type === "pe_deal" ? <ClosingProgrammePanel key={selectedNode.ref.id} transactionId={selectedNode.ref.id} onChanged={onRefresh} /> : null}
            {detailLoading ? <p className="ct-world__status" role="status">Loading {tab}…</p> : null}
            {detailError ? <p className="ct-world__error" role="alert">{detailError}</p> : null}
            {(tab === "relationships" || tab === "evidence" || tab === "decisions") && detail && "nodes" in detail &&
              <div className="ct-world__detail-content">
                <Suspense fallback={<p role="status">Loading connections…</p>}>
                  <WorldRelationships key={detailKey} nodes={detail.nodes} edges={detail.edges} selected={selectedNode} truncated={detail.page?.truncated} onSelect={pick} />
                </Suspense>
              </div>}
            {tab === "provenance" && detail && "sourceRefs" in detail && <div className="ct-world__detail-content" aria-label="Source records and evidence">
              {detail.sourceRefs.map(source => <div className="ct-world__source" key={JSON.stringify([source.owner, source.table, source.id, source.fieldPath])}>
                <strong>{labelType(source.table)}</strong><small>{source.owner} <code>{source.id}</code></small>
              </div>)}
              {detail.evidenceNodes.map(node => <button className="ct-world__related" key={refKey(node.ref)} type="button" onClick={() => pick(node.ref)}>
                {node.label} <ArrowRight size={14} aria-hidden />
              </button>)}
              {!detail.sourceRefs.length && !detail.evidenceNodes.length && <p>No sources recorded.</p>}
            </div>}
            {tab === "history" && detail && "entries" in detail && <div className="ct-world__detail-content">
              {detail.support !== "complete" && <p className="ct-world__warning">{labelType(detail.support)}</p>}
              {detail.entries.map(entry => <div className="ct-world__history" key={entry.version + ":" + entry.recordedAt}>
                <strong>Version {entry.version}</strong><time dateTime={entry.recordedAt}>{validDate(entry.recordedAt)}</time>
              </div>)}
              {!detail.entries.length && <p>No versions found.</p>}
            </div>}
            {tab === "actions" && detail && "actions" in detail && <div className="ct-world__detail-content">
              {detail.actions.map(action => {
                const review = isHumanOnlyPlannerAction(action.actionType)
                return <button type="button" className="ct-world__related" key={action.actionType} title="Permissions are checked when you run the action."
                  onClick={() => onAsk(selectedNode, review
                    ? `Open the canonical record for ${selectedNode.label} so I can review its human decision controls.`
                    : `Prepare this governed action for ${selectedNode.label}: ${action.label}. Verify authority and effects before execution.`)}>
                  <strong>{action.label}</strong>
                  <span>{review ? "Open record" : "Ask Centropy"}</span><ArrowRight size={13} aria-hidden />
                </button>
              })}
              {!detail.actions.length && <p>No actions available.</p>}
            </div>}
            {root && projectionStatus !== "error" && ["pe_deal", "pe_investment_case", "pe_opportunity", "pe_strategy", "pe_fund", "pe_vehicle", "pe_portfolio_holding", "pe_security", "pe_debt_facility", "pe_metric_series", "pe_outcome", "pe_exit", "pe_closing_condition", "pe_closing_item", "pe_decision", "underwriting_run", "underwriting_scenario", "external_organization"].includes(selectedNode.ref.type)
              ? <LiveInstitutionalControl root={root} focus={selectedNode.ref} workId={workId} onChanged={onRefresh} /> : null}
          </> : null}</section>
        </div>
      </> : null}
    </>}
    {root && projection ? <details className="ct-record-controls" onToggle={(event) => setControlsOpen(event.currentTarget.open)}><summary>Review institutional and model record changes</summary><p>Record known identities, responsibilities, authority, evidence, or model bindings in the selected investment context.</p>{controlsOpen ? <Suspense fallback={<p>Opening record controls…</p>}><HumanControlDesk groups={["institutional-records", "model-records", "workflow-controls"]} context={{ root, rootRef: root, dealId: root.entityType === "pe_deal" ? root.entityId : undefined, investmentCaseId: projection.nodes.find((node) => node.type === "pe_investment_case")?.ref.id }} writable={projectionStatus === "ready"} onRecorded={onRefresh} /></Suspense> : null}</details> : null}
    {closingType && selectedNode && closingDealId ? <details id="ct-world-closing-controls" className="ct-record-controls" onToggle={(event) => setClosingControlsOpen(event.currentTarget.open)}><summary>Review this human closing decision</summary><p>You author this decision. Its canonical action is grounded and pauses for a separate exact-effect approval before execution.</p>{closingControlsOpen ? <Suspense fallback={<p>Opening the human decision control…</p>}><HumanControlDesk key={`${selectedNode.ref.id}:${closingVersion}`} groups={[closingType]} context={{ payload: { dealId: closingDealId, ...(closingType === "closing-waivers" ? { closingConditionId: selectedNode.ref.id } : { closingItemId: selectedNode.ref.id }), expectedVersion: closingVersion } }} writable={projectionStatus === "ready" && closingEligible && Number.isInteger(closingVersion) && closingVersion > 0} onRecorded={onRefresh} /></Suspense> : null}</details> : null}
    <aside className="ct-invitations" aria-label="Invitations">
      <h3>Invitations</h3>
    <details onToggle={event => setServiceInvitationsOpen(event.currentTarget.open)}>
      <summary>My purpose-bound service invitations</summary>
      {serviceInvitationsOpen ? <Suspense fallback={<p role="status">Reading your service invitations…</p>}><RealWorldServicePanel /></Suspense> : null}
    </details>
    <GrowthBusinessInvitations contextKey={root ? `${root.entityType}:${root.entityId}` : "all-roots"}
      companyId={root?.entityType === "external_organization" ? root.entityId : undefined} />
    </aside>
  </div>
}
