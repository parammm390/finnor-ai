"use client"

import { lazy, Suspense, useMemo } from "react"
import { centropyDownload } from "../lib/api"
import { CanvasDocument } from "../canvas/CanvasDocument"
import { AnswerCanvas } from "../canvas/AnswerCanvas"
import { composeCanvasDocument } from "../canvas/canvas-compose"
import { CentropyWorkspace } from "./CentropyWorkspace"
import { WorkspaceFocusedControl, WorkspaceProgramme } from "./WorkspaceCanvasContext"
import type { WorkspaceCanvasProps } from "./workspace-canvas-contract"

// Opening replay resolves the existing complete panel and its validator together.
// It has no eager import path through either the shell or CanvasDocument.
const CausalReplayPanel = lazy(() => import("../canvas/CausalReplayPanel").then(module => ({ default: module.CausalReplayPanel })))
const HomeWorkspaceCanvas = lazy(() => import("./HomeWorkspace").then(module => ({ default: module.HomeWorkspaceCanvas })))

export function InvestigationWorkspace() { return <CentropyWorkspace Canvas={InvestigationCanvas} /> }

function InvestigationCanvas(props: WorkspaceCanvasProps) {
  const { selection, investigation, sources, work, errors, loading, answer, actions } = props
  const showingAnswer = Boolean(answer.result && !selection.replayWorkId && !answer.expanded)
  const canvasDocument = useMemo(() => {
    if (!investigation.loaded || selection.replayWorkId || showingAnswer) return null
    try { return composeCanvasDocument({ thread: investigation.loaded.thread, work, projection: sources.projection.data, underwriting: sources.underwriting.data, ic: sources.ic.data }) }
    catch { return null }
  }, [investigation.loaded, work, sources.projection.data, sources.underwriting.data, sources.ic.data, selection.replayWorkId, showingAnswer])

  if (answer.result && showingAnswer) return <AnswerCanvas key={selection.workId} result={answer.result}
    onInspectWork={() => actions.inspectAnswer(true)}
    onDownloadBrief={selection.workId ? () => centropyDownload(`works/${selection.workId}`, "finnor-valuation-diligence-brief.md", { export: "valuation-brief" }) : undefined} />
  if (!selection.threadId) return <Suspense fallback={<p role="status">Reading your workspace…</p>}><HomeWorkspaceCanvas {...props} /></Suspense>
  return <>
    {answer.result && answer.expanded ? <button type="button" className="ct-answer__work-link" onClick={() => actions.inspectAnswer(false)}>Back to answer</button> : null}
    <WorkspaceProgramme {...props} />
    <WorkspaceFocusedControl {...props} />
    {selection.replayWorkId ? <Suspense fallback={<p role="status">Reading the durable causal projection…</p>}>
      <CausalReplayPanel workId={selection.replayWorkId} onClose={() => actions.openReplay(null)} />
    </Suspense> : canvasDocument ? <CanvasDocument key={selection.threadId} document={canvasDocument}
      root={selection.root} sourceErrors={errors} refreshing={loading}
      onSelectProgramWork={actions.selectProgramWork} onRefresh={actions.refresh} onRefreshUnderwriting={actions.refreshUnderwriting}
      work={work} underwriting={sources.underwriting.data} underwritingReady={sources.underwriting.status === "ready"}
      ic={sources.ic.data} icReady={sources.ic.status === "ready"} onSelectIcCase={actions.selectIcCase}
      onOpenReplay={actions.openReplay} onInspectEntity={actions.inspectEntity} />
      : investigation.status === "loading" || loading ? <p className="ct-canvas__loading" role="status">Assembling Canvas from persisted records…</p>
        : <div className="ct-canvas__invalid" role="alert"><h2>Canvas unavailable</h2><p>The typed document could not be composed from the current source records.</p><button type="button" onClick={actions.refresh}>Retry from sources</button></div>}
  </>
}
