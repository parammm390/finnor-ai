"use client"

import { lazy, Suspense } from "react"
import { CentropyWorkspace } from "./CentropyWorkspace"
import { HomeCanvas } from "./HomeCanvas"
import { WorkspaceFocusedControl, WorkspaceProgramme } from "./WorkspaceCanvasContext"
import type { WorkspaceCanvasProps } from "./workspace-canvas-contract"

const StandaloneArtifactCanvas = lazy(() => import("../canvas/ArtifactCanvas").then(module => ({ default: module.ArtifactCanvas })))

export function HomeWorkspace() { return <CentropyWorkspace Canvas={HomeWorkspaceCanvas} /> }

export function HomeWorkspaceCanvas(props: WorkspaceCanvasProps) {
  const { selection, recent, actions } = props
  return <>
    <WorkspaceProgramme {...props} />
    <WorkspaceFocusedControl {...props} />
    {selection.artifact ? <Suspense fallback={<p role="status">Reading the exact artifact draft…</p>}>
      <StandaloneArtifactCanvas key={`${selection.artifact.documentId}:${selection.artifact.versionId}`}
        documentId={selection.artifact.documentId} initialVersionId={selection.artifact.versionId}
        onClose={actions.closeArtifact} onVersionChange={actions.artifactVersion} />
    </Suspense> : <HomeCanvas recent={recent.threads} recentError={recent.error} recentLoading={recent.loading} onOpenInvestigation={actions.openInvestigation} />}
  </>
}
