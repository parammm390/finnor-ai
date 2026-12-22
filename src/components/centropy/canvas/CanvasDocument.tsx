"use client"

import { OwnerRecordsPanel } from "../controls/OwnerRecordsPanel"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react"
import { ArrowDown, ArrowUp, ArrowUpRight, CircleAlert, FileCheck2, FileText, Layers3, Pin, RefreshCw } from "lucide-react"
import type { PeWorldRootRef } from "@/components/centropy/pe/contracts"
import type { IcWorkspace, UnderwritingWorkspace, WorkAggregateView } from "@/components/centropy/product/contracts"
import { CanvasBlockSchema, CanvasDocumentEnvelopeSchema, type CanvasBlock } from "./canvas-contract"
import { WorkStageGlyph } from "../thread/AgentMotion"
import { CanvasSectionNav, canvasSectionDomId } from "./CanvasSectionNav"
import type { CanvasCut } from "./canvas-read-cut"
import { DecisionReview, type ReviewState } from "./DecisionReview"
import { CanvasInstrument } from "./CanvasInstrument"
import type { CreatedDeck } from "./ArtifactTemplateDesk"
import { useCanvasPreferences } from "./use-canvas-preferences"
import { verifiedWorkDeck, type WorkDeck } from "./work-deck-model"

const SettlementCommitments = lazy(() => import("./SettlementCommitments").then(module => ({ default: module.SettlementCommitments })))
const CommercialComparison = lazy(() => import("./CommercialComparison").then(module => ({ default: module.CommercialComparison })))
const ComputeSearchPanel = lazy(() => import("./ComputeSearchPanel").then(module=>({default:module.ComputeSearchPanel})))
const CapitalProgramPanel = lazy(() => import("./CapitalProgramPanel").then(module=>({default:module.CapitalProgramPanel})))
const CapitalFormationPanel = lazy(() => import("./CapitalFormationPanel").then(module=>({default:module.CapitalFormationPanel})))
const BranchRehearsalPanel = lazy(() => import("./BranchRehearsalPanel").then(module=>({default:module.BranchRehearsalPanel})))
const InterfaceSynthesisPanel = lazy(() => import("./InterfaceSynthesisPanel").then(module=>({default:module.InterfaceSynthesisPanel})))
const EnterpriseApplicationPanel = lazy(() => import("./EnterpriseApplicationPanel").then(module=>({default:module.EnterpriseApplicationPanel})))
const LearnedPolicyPanel = lazy(() => import("./LearnedPolicyPanel").then(module=>({default:module.LearnedPolicyPanel})))
const UniformAlgorithmPanel = lazy(() => import("./UniformAlgorithmPanel").then(module=>({default:module.UniformAlgorithmPanel})))
const IdentifiedSystemPanel = lazy(() => import("./IdentifiedSystemPanel").then(module=>({default:module.IdentifiedSystemPanel})))
const DeliberationPanel = lazy(() => import("./DeliberationPanel").then(module=>({default:module.DeliberationPanel})))
const ProgramSynthesisPanel = lazy(() => import("./ProgramSynthesisPanel").then(module=>({default:module.ProgramSynthesisPanel})))
const InstitutionProgramPanel = lazy(() => import("./InstitutionProgramPanel").then(module=>({default:module.InstitutionProgramPanel})))
const WorkforceExecutionPanel = lazy(() => import("./WorkforceExecutionPanel").then(module=>({default:module.WorkforceExecutionPanel})))
const EvidenceWorkbench = lazy(() => import("./EvidenceWorkbench").then(module=>({default:module.EvidenceWorkbench})))
const PrimaryDiligencePanel = lazy(() => import("./PrimaryDiligencePanel").then(module=>({default:module.PrimaryDiligencePanel})))
const BilateralOpportunityPanel = lazy(() => import("./BilateralOpportunityPanel").then(module=>({default:module.BilateralOpportunityPanel})))
const ApplicationSemanticsPanel = lazy(() => import("./ApplicationSemanticsPanel").then(module => ({ default: module.ApplicationSemanticsPanel })))
const UnderwritingScenarioLab = lazy(() => import("./UnderwritingScenarioLab").then((module) => ({ default: module.UnderwritingScenarioLab })))
const IcCaseContinuation = lazy(() => import("./IcCaseContinuation").then((module) => ({ default: module.IcCaseContinuation })))
const IcHumanControls = lazy(() => import("../controls/IcHumanControls").then((module) => ({ default: module.IcHumanControls })))
const IcReplaceUnderwritingRun = lazy(() => import("../controls/IcHumanControls").then((module) => ({ default: module.IcReplaceUnderwritingRun })))
const ArtifactCanvas = lazy(() => import("./ArtifactCanvas").then((module) => ({ default: module.ArtifactCanvas })))
const ArtifactTemplateDesk = lazy(() => import("./ArtifactTemplateDesk").then((module) => ({ default: module.ArtifactTemplateDesk })))
const ResearchCapabilityDesk = lazy(() => import("./ResearchCapabilityDesk").then(module => ({ default: module.ResearchCapabilityDesk })))
const SourceDiagnostics = lazy(() => import("./SourceDiagnostics").then((module) => ({ default: module.SourceDiagnostics })))
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ClosingProgrammePanel = lazy(() => import("../closing/ClosingProgrammePanel").then(module => ({ default: module.ClosingProgrammePanel })))

function dateLabel(value: string) { return new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) }
function Truth({ state }: { state: CanvasBlock["truthState"] }) { return <span className="ct-truth" data-state={state}>{state.replaceAll("_", " ").toLowerCase()}</span> }
function readinessBlockerLabel(code: string): string {
  if (code === "MISSING_EXACT_MEMO_RECOMMENDATION_OR_RUN") return "The committee basis is missing a current memo, matching recommendation, or pinned underwriting run."
  if (code === "RECOMMENDATION_BASIS_STALE") return "The recommendation does not match the current memo and underwriting run."
  if (code === "ENTRY_SOURCE_SUPERSEDED") return "A cited exhibit for the pinned underwriting run was superseded."
  if (code.startsWith("REQUIRED_QUESTION:")) return `Required question ${code.slice("REQUIRED_QUESTION:".length)} is unresolved.`
  return code.replaceAll("_", " ").toLowerCase()
}

function SourceReferences({ block, onInspectEntity }: { onSelectProgramWork?: (workId: string) => void; block: CanvasBlock; onInspectEntity?: (id: string) => void }) {
  return <div className="ct-source-refs">
    {block.sourceRefs.length ? <details><summary>Inspect {block.sourceRefs.length} source reference{block.sourceRefs.length === 1 ? "" : "s"}</summary><ul>{block.sourceRefs.map((source) => {
      const object = block.entityRefs.find((ref) => ref.id === source.id)
      return <li key={`${source.owner}:${source.table}:${source.id}:${source.fieldPath ?? ""}`}><strong>{source.table.replaceAll("_", " ")}</strong><span>{source.owner} · {source.id}{source.fieldPath ? ` · ${source.fieldPath}` : ""}</span>{object && onInspectEntity ? <button type="button" onClick={() => onInspectEntity(`${object.type}:${object.id}`)}>Inspect object <ArrowUpRight size={13} /></button> : null}</li>
    })}</ul><p>These are exact recorded references. Document content and anchors require their owning source.</p></details> : <span>No source reference attached</span>}
    <small>{block.entityRefs.length} object{block.entityRefs.length === 1 ? "" : "s"} · {block.workRefs.length} Work link{block.workRefs.length === 1 ? "" : "s"}</small>
  </div>
}
function artifactRef(value: unknown): { documentId: string; versionId: string; projection: Record<string, unknown> } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  return typeof record.documentId === "string" && typeof record.documentVersionId === "string" ? { documentId: record.documentId, versionId: record.documentVersionId, projection: record } : null
}

function PinnedArtifact({ artifact, name, onOpen }: { artifact: NonNullable<ReturnType<typeof artifactRef>>; name: string; onOpen: (documentId: string, versionId: string, projection: Record<string, unknown>) => void }) {
  return <button type="button" aria-label={`Open ${name}, pinned version ${artifact.versionId}`} onClick={() => onOpen(artifact.documentId, artifact.versionId, artifact.projection)}>
    <FileText size={17} />
    <span><strong>Open {name}</strong><small title={artifact.versionId}>Version …{artifact.versionId.slice(-8)}</small></span>
    <ArrowUpRight size={15} />
  </button>
}

function RecordRows({ rows, onInspect }: { rows: Array<{ id: string; label: string; state: string; detail?: string }>; onInspect?: (id: string) => void }) {
  return rows.length ? <div className="ct-canvas-rows">{rows.map((row) => <div className="ct-canvas-row" key={row.id}><span className="ct-canvas-row__status" data-state={row.state.toLowerCase()}>{row.state.replaceAll("_", " ")}</span><div><strong>{row.label}</strong>{row.detail ? <p>{row.detail}</p> : null}</div>{onInspect ? <button type="button" onClick={() => onInspect(row.id)} aria-label={`Inspect ${row.label} in WORLD`}><ArrowUpRight size={16} /></button> : null}</div>)}</div> : <p className="ct-canvas__empty">No records are present in the selected source scope.</p>
}

type UnderwritingPayload = Extract<CanvasBlock, { type: "underwriting_summary" }>["payload"]
type IcPayload = Extract<CanvasBlock, { type: "ic_governance" }>["payload"]
type BasisReview = ReviewState
type BasisPayload = Extract<CanvasBlock, { type: "decision_basis" }>["payload"]

function displayFinancialValue(value: string, unit: string): string {
  if (!/^-?\d+(?:\.\d+)?$/.test(value)) return value
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return value
  if (unit === "rate") { const scaled = numeric * 100; const shown = scaled.toFixed(1); return `${Math.abs(scaled - Number(shown)) > 1e-9 ? "≈" : ""}${shown}%` }
  if (unit === "multiple") { const shown = numeric.toFixed(2); return `${Math.abs(numeric - Number(shown)) > 1e-9 ? "≈" : ""}${shown}×` }
  if (/money/.test(unit)) { const [whole, fractional = ""] = value.split("."); const rounded = fractional.length > 2 && /[1-9]/.test(fractional.slice(2)); const shown = rounded ? numeric.toLocaleString(undefined, { maximumFractionDigits: 2 }) : `${Number(whole).toLocaleString()}${fractional ? `.${fractional}` : ""}`; return `${rounded ? "≈" : ""}${shown}` }
  return value
}

function outputPriority(nodeId: string): number {
  if (/gross.sponsor.irr/i.test(nodeId)) return 0
  if (/gross.sponsor.moic/i.test(nodeId)) return 1
  if (/sponsor.exit.proceeds/i.test(nodeId)) return 2
  if (/exit.enterprise.value/i.test(nodeId)) return 3
  if (/exit.equity.value/i.test(nodeId)) return 4
  if (/forecast.revenue/i.test(nodeId)) return 5
  return 100
}

function UnderwritingContent({ payload, workspace, writable, onRefresh, workId }: { payload: UnderwritingPayload; workspace?: UnderwritingWorkspace | null; writable?: boolean; onRefresh?: () => void; workId?: string | null }) {
  const [labOpen, setLabOpen] = useState(false)
  const highlights = payload.outputs.filter((output) => !output.value.includes(": ")).sort((left, right) => outputPriority(left.nodeId) - outputPriority(right.nodeId)).slice(0, 6)
  return <>
    {payload.runId ? <p className="ct-canvas-block__lede"><strong>{payload.status === "FAILED" ? "Failed candidate" : payload.evidenceFreshness === "stale" ? "Stale candidate" : payload.validity !== "VALID" ? `${payload.validity.toLowerCase().replaceAll("_", " ")} candidate` : "Candidate"} · {payload.basisRelation === "pinned" ? "same run as the committee pin" : payload.basisRelation === "not_pinned" ? "not the committee basis" : "committee basis unverified"}</strong></p> : null}
    <div className="ct-canvas-block__metrics"><div><strong>{payload.status}</strong><span>persisted run</span></div><div><strong>{payload.validity}</strong><span>validity</span></div><div><strong>{payload.failedChecks.length}</strong><span>failed checks</span></div></div>
    <p className="ct-canvas-block__lede">{payload.investmentCaseTitle} · {payload.modelName} · {payload.scenarioName}{payload.modelVersion ? ` · ${payload.modelVersion}` : ""}</p>
    {payload.runId ? <RunIdentity runId={payload.runId} modelVersionId={payload.modelVersionId} /> : null}
    {payload.evidenceFreshness === "stale" ? <p className="ct-canvas-block__warning">The candidate’s evidence no longer qualifies. Its outputs are withheld.</p> : null}
    {highlights.length ? <div className="ct-underwriting-highlights">{highlights.map((output) => <div key={output.nodeId}><span>{output.label}</span><strong title={`Exact source value: ${output.value}`}>{displayFinancialValue(output.value, output.unit)}</strong><small>{output.unit} · {output.truthClass.replaceAll("_", " ")}</small></div>)}</div> : <p>No scalar run outputs are recorded.</p>}
    {payload.outputs.length ? <details className="ct-underwriting-all"><summary>Inspect all {payload.outputs.length} persisted outputs</summary><div className="ct-instrument-table" role="table" aria-label="Persisted underwriting outputs"><div role="row" className="ct-instrument-table__head"><span role="columnheader">Output</span><span role="columnheader">Value</span><span role="columnheader">Unit</span><span role="columnheader">Truth</span></div>{payload.outputs.map((output) => <div role="row" key={output.nodeId}><strong role="cell">{output.label}</strong><span role="cell" title={`Exact source value: ${output.value}`}>{displayFinancialValue(output.value, output.unit)}</span><span role="cell">{output.unit}</span><span role="cell">{output.truthClass.replaceAll("_", " ")}</span></div>)}</div></details> : null}
    {payload.failedChecks.map((check) => <p className="ct-canvas-block__warning" key={`${check.nodeId}:${check.code}`}>{check.severity} check · {check.message}</p>)}
    {workspace && onRefresh ? <><button className="ct-canvas-block__replay" type="button" aria-expanded={labOpen} onClick={() => setLabOpen((value) => !value)}><Layers3 size={15} /> {labOpen ? "Close scenario laboratory" : "Open scenario laboratory"} <ArrowUpRight size={14} /></button>{labOpen ? <Suspense fallback={<p>Opening scenario laboratory…</p>}><UnderwritingScenarioLab key={workspace.investmentCase.id} workspace={workspace} writable={Boolean(writable)} onRefresh={onRefresh} workId={workId} /></Suspense> : null}</> : null}
  </>
}

function IcContent({ payload, workspace, writable, basisReview, onRefresh, onSelectIcCase, onInspectEntity, onOpenArtifact, onOpenDraft, createdDeck, workDeck, onDeckCreated }: { payload: IcPayload; workspace?: IcWorkspace | null; writable?: boolean; basisReview?: BasisReview; onRefresh?: () => void; onSelectIcCase?: (id: string) => void; onInspectEntity?: (id: string) => void; onOpenArtifact?: (documentId: string, versionId: string, projection: Record<string, unknown>) => void; onOpenDraft?: (documentId: string, versionId: string) => void; createdDeck?: CreatedDeck | null; workDeck?: WorkDeck | null; onDeckCreated?: (deck: CreatedDeck) => void }) {
  const memoArtifact = artifactRef(workspace?.artifacts.memo)
  const deckArtifact = artifactRef(workspace?.artifacts.deck)
  const workbookArtifact = basisReview?.historical ? null : artifactRef(workspace?.artifacts.workbook)
  const memoUnavailable = Boolean(workspace?.memo && !memoArtifact)
  return <>
    <p className="ct-canvas-block__lede">{payload.caseTitle} · {payload.caseState.replaceAll("_", " ")}</p>
    {basisReview?.historical ? <p>This committee record is read-only. Readiness shown here describes the linked revision, not current permission to act.</p> : null}
    <div className="ct-canvas-block__metrics"><div><strong>{payload.terminalDecision ? "Complete" : payload.votingEligible ? "Eligible" : "Not eligible"}</strong><span>voting</span></div><div><strong>{payload.terminalDecision ? "Recorded" : payload.decisionEligible ? "Eligible" : "Not eligible"}</strong><span>decision</span></div><div><strong>{payload.quorum ? `${payload.quorum.actual}/${payload.quorum.required}` : "Unknown"}</strong><span>quorum{payload.quorum ? ` · ${payload.quorum.status}` : ""}</span></div></div>
    {workspace?.canvasEvidence?.historical ? <p role="status" className="ct-canvas-block__warning">This committee record is pinned to earlier evidence. Review the current packet before acting.</p> : null}
    {workspace?.memo?.sourceCompleteness === "CONFLICTING" ? <p className="ct-canvas-block__warning">Source evidence is conflicting. Reconcile it before using this memo as a decision basis.</p> : null}
    <div className="ct-ic-artifacts" aria-label="Pinned committee artifacts">
      <div><span>PINNED ARTIFACTS</span><p>Open the exact versions recorded by the committee.</p></div>
      <div>
        {memoArtifact && onOpenArtifact ? <PinnedArtifact artifact={memoArtifact} name="memo" onOpen={onOpenArtifact} /> : null}
        {deckArtifact && onOpenArtifact ? <PinnedArtifact artifact={deckArtifact} name="deck" onOpen={onOpenArtifact} /> : null}
        {workbookArtifact && onOpenArtifact ? <PinnedArtifact artifact={workbookArtifact} name="workbook" onOpen={onOpenArtifact} /> : null}
        {memoUnavailable ? <p role="status">The pinned memo is unavailable in this workspace.</p> : null}
        {!memoUnavailable && !memoArtifact && !deckArtifact && !workbookArtifact ? <p>No exact artifact version is pinned in the loaded committee record.</p> : null}
      </div>
    </div>
    {onDeckCreated && onOpenDraft ? <Suspense fallback={<p>Reading IC deck preparation…</p>}><ArtifactTemplateDesk caseTitle={payload.caseTitle} createdDeck={createdDeck ?? null} workDeck={workDeck ?? null} onDeckCreated={onDeckCreated} onOpenDraft={onOpenDraft} /></Suspense> : null}
    {workspace && onSelectIcCase && !basisReview?.historical ? <Suspense fallback={<p>Reading IC case continuity…</p>}><IcCaseContinuation workspace={workspace} onSelectCase={onSelectIcCase} /></Suspense> : null}
    {payload.blockers.length ? <div className="ct-ic-blockers"><strong>Recorded readiness blockers</strong><ul>{payload.blockers.map((blocker, index) => <li key={`${blocker}:${index}`} title={blocker}>{readinessBlockerLabel(blocker)}</li>)}</ul></div> : <p className="ct-canvas__empty">No readiness blocker is recorded.</p>}
    <div className="ct-canvas-block__subhead">Questions · {payload.questions.length}</div><RecordRows rows={payload.questions} onInspect={onInspectEntity} />
    <div className="ct-ic-summary"><span>{payload.votes} votes</span><span>{payload.dissents} dissents</span><span>{payload.conditions} conditions</span></div>
    {workspace ? <details className="ct-ic-record"><summary>Inspect committee record and pinned basis</summary><div>
      <section><strong>Selected memo and deck</strong><p>Memo · {workspace.case.currentMemoId ?? "No memo pinned"}</p><p>Deck · {workspace.deck?.id ?? "No deck selected"}</p><p>Underwriting run · {workspace.case.primaryUnderwritingRunId ?? "No run pinned"}</p></section>
      <section><strong>Current recommendation</strong>{workspace.currentRecommendation ? <><p>{workspace.currentRecommendation.outcome?.replaceAll("_", " ") ?? "Outcome not recorded"} · revision {workspace.currentRecommendation.revision ?? "unknown"}</p><p>{workspace.currentRecommendation.rationale ?? "No rationale recorded"}</p></> : <p>No current recommendation recorded.</p>}</section>
      <section><strong>Recorded votes</strong>{workspace.votes.length ? <ul>{workspace.votes.map((vote) => <li key={vote.id}>{vote.choice?.replaceAll("_", " ") ?? "Choice unavailable"}{vote.rationale ? ` · ${vote.rationale}` : ""}</li>)}</ul> : <p>No votes recorded.</p>}</section>
      <section><strong>Dissent and conditions</strong>{workspace.dissents.map((dissent) => <p key={dissent.id}>Dissent · {dissent.rationale ?? "Rationale unavailable"}</p>)}{workspace.conditions.map((condition) => <p key={condition.id}>{condition.title ?? "Condition"} · {condition.state?.replaceAll("_", " ") ?? "state unavailable"}</p>)}{!workspace.dissents.length && !workspace.conditions.length ? <p>None recorded.</p> : null}</section>
    </div></details> : null}
    {workspace && onRefresh ? <Suspense fallback={<p>Reading committee controls…</p>}><IcHumanControls workspace={workspace} writable={Boolean(writable)} onRecorded={onRefresh} /></Suspense> : null}
    {payload.decision ? <p className="ct-canvas-block__outcome"><strong>Persisted Decision</strong>{payload.decision}</p> : null}
  </>
}

function RunIdentity({ runId, modelVersionId }: { runId: string; modelVersionId?: string | null }) {
  return <p>Run <code style={{ overflowWrap: "anywhere" }}>{runId}</code>{modelVersionId ? <> · Model version <code style={{ overflowWrap: "anywhere" }}>{modelVersionId}</code></> : null}</p>
}

function BasisContent({ payload, workspace, writable, href, onOpenArtifact }: { payload: BasisPayload; workspace?: IcWorkspace | null; writable?: boolean; href?: string | null; onOpenArtifact?: (documentId: string, versionId: string, projection: Record<string, unknown>) => void }) {
  const memo = artifactRef(workspace?.artifacts.memo)
  return <>
    <p className="ct-canvas-block__lede"><strong>{payload.state === "historical" ? "Historical revision · read-only" : payload.state === "current" ? "Current pin" : payload.state === "stale" ? "Stale pin" : "Blocked"}</strong>{payload.votingBasisVersion !== null ? ` · Voting basis version ${payload.votingBasisVersion}` : ""}</p>
    {payload.runId ? <RunIdentity runId={payload.runId} modelVersionId={payload.modelVersionId} /> : null}
    {payload.status && payload.validity ? <p>Run status: {payload.status} · Validity: {payload.validity}</p> : null}
    {payload.reason ? <p className="ct-canvas-block__warning">{payload.reason}</p> : null}
    {payload.outputs.length ? <details className="ct-underwriting-all"><summary>Inspect pinned run outputs</summary><ul>{payload.outputs.map(output => <li key={output.nodeId}>{output.label} · {displayFinancialValue(output.value, output.unit)} · {output.unit} · {output.truthClass.replaceAll("_", " ")}</li>)}</ul></details> : null}
    {payload.nextAction === "review_vote" && writable && workspace ? <p><strong>Next action:</strong> <a href={`#${canvasSectionDomId(`review:${workspace.case.id}`)}`}>Review your vote on this basis</a></p> : null}
    {payload.nextAction === "inspect_memo" && memo && onOpenArtifact ? <p><strong>Next action:</strong> <button type="button" className="ct-canvas-block__replay" onClick={() => onOpenArtifact(memo.documentId, memo.versionId, memo.projection)}>Open exact pinned memo <ArrowUpRight size={14} /></button></p> : null}
    {href ? <p><Link href={href} prefetch={false}>Link to this exact committee revision</Link></p> : null}
  </>
}

function BlockContent({ root, workId, onSelectProgramWork, block, onInspectEntity, onOpenReplay, onOpenArtifact, onOpenDraft, createdDeck, workDeck, onDeckCreated, underwriting, underwritingReady, ic, icReady, basisReview, onRefresh, onSelectIcCase }: { root?: PeWorldRootRef | null; workId?: string | null; onSelectProgramWork?: (workId: string) => void; block: CanvasBlock; onInspectEntity?: (id: string) => void; onOpenReplay?: (workId: string) => void; onOpenArtifact?: (documentId: string, versionId: string, projection: Record<string, unknown>) => void; onOpenDraft?: (documentId: string, versionId: string) => void; createdDeck?: CreatedDeck | null; workDeck?: WorkDeck | null; onDeckCreated?: (deck: CreatedDeck) => void; underwriting?: UnderwritingWorkspace | null; underwritingReady?: boolean; ic?: IcWorkspace | null; icReady?: boolean; basisReview?: BasisReview; onRefresh?: () => void; onSelectIcCase?: (id: string) => void }) {
  switch (block.type) {
    case "identified_system": return workId===block.payload.workId?<Suspense fallback={<p>Opening current system identification…</p>}><IdentifiedSystemPanel key={`${block.payload.root.entityId}:${block.payload.workId}:${block.payload.threadId}`} {...block.payload}/></Suspense>:<p>Reload current Work before opening system identification.</p>
    case "enterprise_application": return workId===block.payload.workId&&root?.entityType===block.payload.root.entityType&&root.entityId===block.payload.root.entityId?<><Suspense fallback={<p>Opening maintained enterprise application…</p>}><EnterpriseApplicationPanel key={`${block.payload.root.entityId}:${block.payload.workId}:${block.payload.threadId}`} {...block.payload}/></Suspense><Suspense fallback={<p>Opening experience to policy…</p>}><LearnedPolicyPanel key={`learning:${block.payload.root.entityId}:${block.payload.workId}:${block.payload.threadId}`} {...block.payload}/></Suspense><Suspense fallback={<p>Opening uniform algorithm discovery…</p>}><UniformAlgorithmPanel key={`y5:${block.payload.root.entityId}:${block.payload.workId}:${block.payload.threadId}`} {...block.payload}/></Suspense></>:<p>Reload current Work and WORLD root before opening the enterprise application.</p>
    case "capital_formation": return workId===block.payload.workId?<Suspense fallback={<p>Opening original financing programme…</p>}><CapitalFormationPanel key={`${block.payload.workId}:${block.payload.root.entityType}:${block.payload.root.entityId}`} {...block.payload}/></Suspense>:<p>Reload current Work before opening financing.</p>
    case "capital_program": return workId===block.payload.workId?<Suspense fallback={<p>Opening economic arrangements…</p>}><CapitalProgramPanel key={`${block.payload.workId}:${block.payload.root.entityId}`} {...block.payload}/></Suspense>:<p>Reload current Work before opening economic arrangements.</p>
    case "branch_fabric": return workId===block.payload.workId?<Suspense fallback={<p>Opening branch rehearsal…</p>}><BranchRehearsalPanel key={`${block.payload.workId}:${block.payload.rootId}`} {...block.payload}/></Suspense>:<p>Reload current Work before opening branch rehearsal.</p>
    case "interface_synthesis": return <Suspense fallback={<p>Opening interface acquisition…</p>}><InterfaceSynthesisPanel key={`${block.payload.root.entityId}:${block.payload.workId}`} {...block.payload}/></Suspense>
    case "compute_search": return workId===block.payload.workId?<Suspense fallback={<p>Opening allocated computation…</p>}><ComputeSearchPanel key={`p2:${block.payload.root.entityId}:${block.payload.workId}:${block.payload.threadId}`} {...block.payload}/><ComputeSearchPanel key={`w1:${block.payload.root.entityId}:${block.payload.workId}:${block.payload.threadId}`} {...block.payload} methodOwner="W1"/></Suspense>:<p>Reload current Work before opening allocated computation.</p>
    case "deliberation_policy": return <Suspense fallback={<p>Opening current deliberation…</p>}><DeliberationPanel key={`${block.payload.root.entityId}:${block.payload.workId}`} {...block.payload}/></Suspense>
    case "program_synthesis": return <Suspense fallback={<p>Opening analytical method…</p>}><ProgramSynthesisPanel key={`${block.payload.root.entityId}:${block.payload.workId}`} {...block.payload} onSelectWork={onSelectProgramWork}/></Suspense>
    case "evidence_execution": return <Suspense fallback={<p>Opening evidence calculations…</p>}><EvidenceWorkbench key={block.payload.root.entityId} root={block.payload.root} workId={block.payload.workId}/></Suspense>
    case "primary_diligence": return <Suspense fallback={<p>Opening primary due diligence…</p>}><PrimaryDiligencePanel key={`${block.payload.root.entityId}:${block.payload.workId}`} {...block.payload} onSelectWork={onSelectProgramWork}/></Suspense>
    case "bilateral_opportunity": return <Suspense fallback={<p>Opening bilateral opportunity creation…</p>}><BilateralOpportunityPanel key={`${block.payload.root.entityId}:${block.payload.workId}`} {...block.payload} onSelectWork={onSelectProgramWork}/></Suspense>
    case "work_execution": return <><p className="ct-canvas-block__lede">{block.payload.objective}</p><ol className="ct-work-stages">{block.payload.stages.map((stage) => <li key={stage.id} data-state={stage.state}><WorkStageGlyph state={stage.state} /><div><strong>{stage.label}</strong><p>{stage.detail}</p></div></li>)}</ol>{block.payload.failure ? <p className="ct-canvas-block__warning">Failure recorded: {block.payload.failure}</p> : null}{block.payload.finalOutcome ? <p className="ct-canvas-block__outcome"><strong>Persisted outcome</strong>{block.payload.finalOutcome}</p> : null}{onOpenReplay ? <button className="ct-canvas-block__replay" type="button" onClick={() => { const workId = block.workRefs[0]?.workId; if (workId) onOpenReplay(workId) }}><Layers3 size={15} /> Why did this happen? <ArrowUpRight size={14} /></button> : null}{root && workId && block.workRefs.some(ref => ref.workId === workId && ref.recordType === "work") ? <Suspense fallback={<p role="status">Opening current Work application operations…</p>}><OwnerRecordsPanel key={workId} root={root} workId={workId} /><ApplicationSemanticsPanel workRefresh={basisReview?.workRefresh} key={`${root.entityType}:${root.entityId}:${workId}`} root={root} workId={workId} onSelectWork={onSelectProgramWork}/></Suspense> : <p>Select an accessible WORLD root and reload this exact Work to inspect application operations.</p>}</>
    case "closing_readiness": return <><div className="ct-canvas-block__metrics"><div><strong>{block.payload.conditions.length}</strong><span>recorded conditions</span></div><div><strong>{block.payload.openRisks}</strong><span>open risks or findings</span></div><div><strong>{block.payload.sourceCoverage}</strong><span>source coverage</span></div></div><RecordRows rows={block.payload.conditions} onInspect={onInspectEntity} />{block.payload.transactionId ? <Suspense fallback={<p>Reading verified transaction closing…</p>}><ClosingProgrammePanel key={block.payload.transactionId} transactionId={block.payload.transactionId} onChanged={onRefresh} /></Suspense> : null}</>
    case "risk_register": return <RecordRows rows={block.payload.risks} onInspect={onInspectEntity} />
    case "ic_readiness": return <><div className="ct-canvas-block__subhead">Questions and dissent · {block.payload.questions.length}</div><RecordRows rows={block.payload.questions} onInspect={onInspectEntity} /><div className="ct-canvas-block__subhead">Recorded decisions · {block.payload.decisions.length}</div><RecordRows rows={block.payload.decisions} onInspect={onInspectEntity} /></>
    case "evidence_matrix": return <><p className="ct-canvas-block__lede">{block.payload.conflicts ? `${block.payload.conflicts} source conflict${block.payload.conflicts === 1 ? "" : "s"} in view.` : "No source conflict is recorded in this projection."}</p><RecordRows rows={block.payload.items} onInspect={onInspectEntity} /></>
    case "decision_receipt": return <div className="ct-decision-receipt"><FileCheck2 size={24} /><div><strong>{block.payload.status}</strong><p>{block.payload.result}</p>{block.payload.failure ? <p className="ct-canvas-block__warning">{block.payload.failure}</p> : null}<small>{block.payload.finalizedAt ? `Finalized ${dateLabel(block.payload.finalizedAt)}` : "Awaiting finalization"}</small></div></div>
    case "decision_basis": return <BasisContent payload={block.payload} workspace={ic} writable={icReady && basisReview?.canVote} href={basisReview?.href} onOpenArtifact={onOpenArtifact} />
    case "underwriting_summary": return <UnderwritingContent payload={block.payload} workspace={underwriting} writable={underwritingReady && !basisReview?.historical} onRefresh={onRefresh} workId={workId} />
    case "ic_governance": {
      const stalePin = ic?.underwriting?.eligibilityBlockers.includes("ENTRY_SOURCE_SUPERSEDED")
      const readOnly = basisReview?.historical || stalePin
      const canReplace = stalePin && !basisReview?.historical && icReady && ic?.viewer.employeeId
        && !["DECIDED", "WITHDRAWN", "SUPERSEDED"].includes(ic.case.state)
      return <>
        <IcContent payload={block.payload} workspace={ic} basisReview={basisReview} writable={icReady && !readOnly} onRefresh={readOnly ? undefined : onRefresh} onSelectIcCase={readOnly ? undefined : onSelectIcCase} onInspectEntity={onInspectEntity} onOpenArtifact={onOpenArtifact} onOpenDraft={readOnly ? undefined : onOpenDraft} createdDeck={createdDeck} workDeck={workDeck} onDeckCreated={onDeckCreated} />
        {canReplace && ic && onRefresh ? <Suspense fallback={<p>Reading replacement run control…</p>}><IcReplaceUnderwritingRun key={ic.case.id} workspace={ic} onRecorded={onRefresh} /></Suspense> : null}
      </>
    }
  }
}

export interface CanvasSourceError { kind: CanvasBlock["sourceKind"]; message: string; retained: boolean }
export function displayedTruthState(block: CanvasBlock, errors: CanvasSourceError[]): CanvasBlock["truthState"] {
  return errors.some((error) => error.kind === block.sourceKind && error.retained) ? "STALE" : block.truthState
}

export function CanvasDocument({ onSelectProgramWork, document, root, sourceErrors, refreshing, onRefresh, onRefreshUnderwriting, onInspectEntity, onOpenReplay, onSelectIcCase, onFocusThread, onChooseSource, work, selectedWorkId, workReadStatus, underwriting, underwritingReady, ic, icReady, basisReview }: { onSelectProgramWork?: (workId: string) => void; document: unknown; root?: PeWorldRootRef | null; sourceErrors: CanvasSourceError[]; refreshing: boolean; onRefresh: () => void; onRefreshUnderwriting?: () => void; onInspectEntity?: (id: string) => void; onOpenReplay?: (workId: string) => void; onSelectIcCase?: (id: string) => void; onFocusThread?: () => void; onChooseSource?: () => void; work?: CanvasCut["work"]; selectedWorkId?: string | null; workReadStatus?: string; underwriting?: UnderwritingWorkspace | null; underwritingReady?: boolean; ic?: IcWorkspace | null; icReady?: boolean; basisReview?: BasisReview }) {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [pinnedArtifact, setPinnedArtifact] = useState<{ documentId: string; versionId: string; projection: Record<string, unknown>; pinned: true } | null>(null)
  const [createdDeck, setCreatedDeck] = useState<CreatedDeck | null>(null)
  const verifiedDeck = verifiedWorkDeck(work, root?.entityType === "pe_deal" ? root.entityId : null)
  const workDeck = verifiedDeck && ic?.case.id === verifiedDeck.caseId && ic.case.dealId === root?.entityId ? verifiedDeck : null
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [arranging, setArranging] = useState(false)
  const [selectedInstrument, setSelectedInstrument] = useState<{ threadId: string; workId: string | null; id: string } | null>(null)
  const draftDocumentId = searchParams.get("artifactDocumentId")
  const draftVersionId = searchParams.get("artifactVersionId")
  const draftArtifact = draftDocumentId && draftVersionId && UUID_PATTERN.test(draftDocumentId) && UUID_PATTERN.test(draftVersionId) && searchParams.get("artifactMode") === "draft" ? { documentId: draftDocumentId, versionId: draftVersionId, projection: {}, pinned: false as const } : null
  const opener = useRef<HTMLElement | null>(null)
  const pinAllowed = pinnedArtifact && ic && [ic.artifacts.memo, ic.artifacts.deck, basisReview?.historical ? null : ic.artifacts.workbook].some(item =>
    item?.documentId === pinnedArtifact.documentId && item.documentVersionId === pinnedArtifact.versionId)
  const draftWorkId = searchParams.get("artifactWorkId")
  const isWorkDraft = (documentId: string) => Boolean(work?.entityLinks?.some(link =>
    link.workId === work.work.id && link.entityType === "document" && link.entityId === documentId && link.relationship === "result"))
  const linkedDraftWork = draftArtifact && work && draftWorkId === work.work.id && isWorkDraft(draftArtifact.documentId) ? work.work : null
  const draftAvailable = !draftWorkId || linkedDraftWork !== null
  const openArtifact = pinAllowed ? pinnedArtifact : draftAvailable ? draftArtifact : null
  useLayoutEffect(() => {
    if (!pinAllowed && pinnedArtifact) setPinnedArtifact(null)
    if (!openArtifact && opener.current) {
      opener.current.focus()
      opener.current = null
    }
  }, [openArtifact, pinnedArtifact, pinAllowed])
  function setDraftUrl(documentId: string | null, versionId: string | null) {
    const params = new URLSearchParams(searchParams.toString())
    if (documentId && versionId && UUID_PATTERN.test(documentId) && UUID_PATTERN.test(versionId)) { params.set("artifactMode", "draft"); params.set("artifactDocumentId", documentId); params.set("artifactVersionId", versionId) }
    else { params.delete("artifactMode"); params.delete("artifactDocumentId"); params.delete("artifactVersionId"); params.delete("artifactWorkId") }
    router.replace(`${pathname}${params.size ? `?${params.toString()}` : ""}`, { scroll: false })
  }
  const valid = CanvasDocumentEnvelopeSchema.safeParse(document)
  const preferences = useCanvasPreferences(valid.success ? valid.data.threadId : null, valid.success ? valid.data.layout.blockIds : [])

  if (!valid.success) return <div className="ct-canvas__invalid" role="alert"><CircleAlert size={20} /><h2>Canvas cannot be verified</h2><p>The presentation contract failed validation. Canonical Work and source records remain intact.</p><button type="button" onClick={onRefresh}>Reload from sources</button></div>
  const blocks = new Map(valid.data.blocks.flatMap((block) => block && typeof block === "object" && !Array.isArray(block) && typeof (block as Record<string, unknown>).id === "string" ? [[(block as { id: string }).id, block] as const] : []))
  const sections = preferences.order.map((id) => { const parsed = CanvasBlockSchema.safeParse(blocks.get(id)); return { id, title: parsed.success ? parsed.data.title : "Unsupported instrument", type: parsed.success ? parsed.data.type : "unsupported" } })
  const empty = !refreshing && !root && !work && !sourceErrors.length && valid.data.blocks.length === 0
  function focusGovernance() {
    const section = sections.find(item => item.type === "ic_governance")
    if (!section || !valid.success) return
    setSelectedInstrument({ threadId: valid.data.threadId, workId: work?.work.id ?? null, id: section.id })
    requestAnimationFrame(() => {
      const element = window.document.getElementById(canvasSectionDomId(section.id))
      if (!element) return
      element.tabIndex = -1
      element.focus({ preventScroll: true })
      element.scrollIntoView({ block: "start" })
    })
  }
  if (draftArtifact && !draftAvailable && !pinAllowed) {
    if (selectedWorkId === draftWorkId && (workReadStatus === "idle" || workReadStatus === "loading"))
      return <p className="ct-canvas__loading" role="status">Checking the Work linked to this draft…</p>
    return <section className="ct-canvas__invalid">
      <h2>{selectedWorkId === draftWorkId ? "This draft is unavailable in the selected Work" : "Draft belongs to a different Work selection"}</h2>
      <button type="button" onClick={() => setDraftUrl(null, null)}>Back to Investigation Canvas</button>
    </section>
  }
  return <>
    {openArtifact ? <Suspense fallback={<div className="ct-canvas__invalid" role="status">Opening exact artifact…</div>}><ArtifactCanvas uploadScope={work?.read?.complete && work.inputs?.at(-1) && !refreshing && !basisReview?.historical && !openArtifact.pinned && !sourceErrors.some(error => error.kind === "work") ? {workId:work.work.id,inputId:work.inputs.at(-1)!.id} : undefined} key={`${openArtifact.documentId}:${openArtifact.versionId}`} documentId={openArtifact.documentId} initialVersionId={openArtifact.versionId} readOnly={openArtifact.pinned || basisReview?.historical} pinnedVersionId={openArtifact.pinned ? openArtifact.versionId : undefined} pinnedProjection={openArtifact.projection} linkedWork={openArtifact.pinned ? null : linkedDraftWork} ic={openArtifact.pinned ? null : ic} icReady={icReady} onIcRefresh={onRefresh} onSelectIcCase={onSelectIcCase} onClose={() => { if (openArtifact.pinned) setPinnedArtifact(null); else setDraftUrl(null, null) }} onVersionChange={openArtifact.pinned ? undefined : (versionId) => setDraftUrl(openArtifact.documentId, versionId)} /></Suspense> : null}
    <div hidden={Boolean(openArtifact)} style={openArtifact ? { display: "none" } : undefined} className="ct-canvas-document" data-canvas-cut={/^[a-f0-9]{64}$/.test(valid.data.revision.canonicalSignature) ? valid.data.revision.canonicalSignature : undefined} data-empty={empty || undefined}>
    <header className="ct-canvas-document__header"><div><span className="ct-eyebrow">INVESTIGATION CANVAS</span><h2>{valid.data.title}</h2></div><button type="button" onClick={onRefresh} aria-label="Refresh Canvas sources" disabled={refreshing}><RefreshCw size={16} /></button></header>
    <div className="ct-canvas-document__meta">{!empty ? <span><Layers3 size={15} /> {refreshing && valid.data.blocks.length === 0 ? "Loading sections" : `${valid.data.blocks.length} section${valid.data.blocks.length === 1 ? "" : "s"}`}</span> : null}{valid.data.blocks.length > 0 ? <span>Assembled {dateLabel(valid.data.revision.builtAt)}</span> : null}{refreshing ? <span>Checking sources…</span> : null}<button type="button" aria-expanded={sourcesOpen} onClick={() => setSourcesOpen((value) => !value)}>{sourcesOpen ? "Close source diagnostics" : "Inspect source diagnostics"}</button></div>
    {ic && basisReview && sections.some(section => section.type === "ic_governance")
      ? <div key={ic.case.id} id={canvasSectionDomId("review:" + ic.case.id)}>
        <DecisionReview ic={ic} work={work} underwriting={underwriting} ready={Boolean(icReady)} review={basisReview}
          onRefresh={onRefresh} onGovernance={focusGovernance} />
      </div> : null}
    {work?.canvasChoices && basisReview?.isLive && !basisReview.historical && !basisReview.gap
      ? <Suspense fallback={<p role="status">Opening the conditional terms…</p>}>
        <CommercialComparison key={work.canvasChoices.exploration.result.basis} view={work.canvasChoices} live={basisReview.isLive} />
      </Suspense> : null}
    {work?.standingSettlement?.length && basisReview?.isLive && basisReview.withdraw && !basisReview.historical
      && !sourceErrors.some(error => error.kind === "work")
      ? <Suspense fallback={<p role="status">Checking the original Work receipt…</p>}>
        <SettlementCommitments key={work.work.id} workId={work.work.id} commitments={work.standingSettlement}
          isCurrent={basisReview.isLive} onWorkUnavailable={basisReview.withdraw} />
      </Suspense> : null}
    <CanvasSectionNav sections={sections} onSelect={id => setSelectedInstrument({ threadId: valid.data.threadId, workId: work?.work.id ?? null, id })} />
    {work
      ? <Suspense fallback={<p role="status">Reading standing responsibility…</p>}><InstitutionProgramPanel key={work.work.id} workId={work.work.id} /></Suspense> : null}
    {work && !sourceErrors.some(error => error.kind === "work")
      ? <Suspense fallback={<p role="status">Reading accountable workforce…</p>}><WorkforceExecutionPanel workRefresh={basisReview?.workRefresh} key={work.work.id} workId={work.work.id} /></Suspense> : null}
    {!empty ? <div className="ct-canvas-layout">
      <button type="button" aria-pressed={arranging} onClick={() => setArranging(value => !value)}>
        {arranging ? "Finish arranging" : "Arrange sections"}
      </button>
      {arranging && preferences.status === "loading" ? <span role="status">Loading saved layout…</span> : null}
      {preferences.dirty && preferences.status === "ready" ? <button type="button" onClick={() => void preferences.save()}>Save order and focus</button> : null}
      {["unavailable", "uncertain"].includes(preferences.status) ? <button type="button" onClick={preferences.reload}>Reload saved order</button> : null}
      {preferences.message ? <p role="status">{preferences.message}</p> : null}
    </div> : null}
    {sourcesOpen ? <Suspense fallback={<p role="status">Opening source diagnostics…</p>}><SourceDiagnostics root={root ?? null} /></Suspense> : null}
    {sourceErrors.map((error) => <p className="ct-canvas__source-error" role="alert" key={error.kind}>{({ work: "Work", company_brain: "Company Brain", underwriting: "Underwriting", ic: "Investment committee" })[error.kind]} source unavailable · {error.message}. {error.retained ? "Its last loaded instruments are marked stale." : "No instrument from this source is shown."}</p>)}
    {preferences.order.length ? preferences.order.map((id, index) => {
      const parsed = CanvasBlockSchema.safeParse(blocks.get(id))
      if (!parsed.success) return <section className="ct-canvas-block" id={canvasSectionDomId(id)} key={id}><span className="ct-eyebrow">UNSUPPORTED INSTRUMENT</span><p>This block version cannot be displayed safely.</p></section>
      const block = parsed.data
      if(["capital_program","branch_fabric"].includes(block.type)&&sourceErrors.some(error=>["work","company_brain"].includes(error.kind)))
        return <section className="ct-canvas-block" id={canvasSectionDomId(block.id)} key={id}><h3>{block.title}</h3><p>Reload current Work and company sources before opening this instrument.</p></section>
      const focused = preferences.focusedId === id || Boolean(selectedInstrument?.id === id && selectedInstrument.threadId === valid.data.threadId && selectedInstrument.workId === (work?.work.id ?? null))
      // The Investigation has already selected this Work. Begin its authenticated
      // application read as soon as the restored root and matching Work are present.
      const currentWorkInstrument = block.type === "work_execution" && Boolean(root && work
        && block.workRefs.some(ref => ref.recordType === "work" && ref.workId === work.work.id))
      return <section className="ct-canvas-block" id={canvasSectionDomId(block.id)} key={id} data-type={block.type} data-focused={focused}><header><div><span className="ct-canvas-block__index">{String(index + 1).padStart(2, "0")}</span><h3>{block.title}</h3></div><div className="ct-canvas-block__controls">{arranging ? <><button type="button" title={`Move ${block.title} up`} aria-label={`Move ${block.title} up`} disabled={preferences.status !== "ready" || index === 0} onClick={() => preferences.move(id, -1)}><ArrowUp size={14} /></button><button type="button" title={`Move ${block.title} down`} aria-label={`Move ${block.title} down`} disabled={preferences.status !== "ready" || index === preferences.order.length - 1} onClick={() => preferences.move(id, 1)}><ArrowDown size={14} /></button><button type="button" title={`Focus ${block.title}`} aria-label={`Focus ${block.title}`} aria-pressed={preferences.focusedId === id} disabled={preferences.status !== "ready"} onClick={() => preferences.focus(id)}><Pin size={14} /></button></> : null}<Truth state={displayedTruthState(block, sourceErrors)} /></div></header><CanvasInstrument key={`${valid.data.threadId}:${work?.work.id ?? "none"}`} focused={focused || currentWorkInstrument}><BlockContent root={block.type !== "work_execution" && sourceErrors.some(error => error.kind === "company_brain") ? null : root} workId={block.type !== "work_execution" && sourceErrors.some(error => error.kind === "work") ? null : work?.work.id ?? null} onSelectProgramWork={onSelectProgramWork} block={block} onInspectEntity={onInspectEntity} onOpenReplay={onOpenReplay} onOpenArtifact={(documentId, versionId, projection) => {
        opener.current = window.document.activeElement as HTMLElement | null
        setPinnedArtifact({ documentId, versionId, projection, pinned: true })
      }} onOpenDraft={(documentId, versionId) => setDraftUrl(documentId, versionId)} createdDeck={createdDeck} workDeck={workDeck} onDeckCreated={setCreatedDeck} underwriting={underwriting} underwritingReady={underwritingReady} ic={ic} icReady={icReady} basisReview={basisReview} onSelectIcCase={onSelectIcCase} onRefresh={block.type === "underwriting_summary" ? onRefreshUnderwriting ?? onRefresh : onRefresh} /></CanvasInstrument><footer><SourceReferences block={block} onInspectEntity={onInspectEntity} /><time dateTime={block.asOf}>As of {dateLabel(block.asOf)}</time></footer></section>
    }) : empty ? <section className="ct-canvas-start" aria-label="Start this Canvas">
      <div className="ct-canvas-start__mark" aria-hidden><Layers3 size={29} strokeWidth={1.25} /></div>
      <h3>Start with a question or a source</h3>
      <p>Results and evidence for this Investigation will appear here.</p>
      <div className="ct-canvas-start__actions">
        {onFocusThread ? <button type="button" className="ct-workspace-action" onClick={onFocusThread}>Continue in Thread <ArrowUpRight size={14} aria-hidden /></button> : null}
        {onChooseSource ? <button type="button" className="ct-workspace-action" onClick={onChooseSource}>Browse WORLD <ArrowUpRight size={14} aria-hidden /></button> : null}
      </div>
    </section> : <div className="ct-canvas__empty-document" role="status"><Layers3 size={24} /><h3>{refreshing ? "Assembling instruments…" : "No instruments assembled yet"}</h3><p>{refreshing ? "Checking the records attached to this Investigation." : "This Investigation has no linked Work or accessible root projection to render. State an objective in the Thread to begin."}</p></div>}
    {work?.work.id ? <Suspense fallback={<p role="status">Opening research tools…</p>}><ResearchCapabilityDesk /></Suspense> : null}
  </div>
  </>
}
