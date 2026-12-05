"use client"

import { WorldExplorer } from "../world/WorldExplorer"
import { CentropyWorkspace } from "./CentropyWorkspace"
import { WorkspaceProgramme } from "./WorkspaceCanvasContext"
import type { WorkspaceCanvasProps } from "./workspace-canvas-contract"

export function WorldWorkspace() { return <CentropyWorkspace Canvas={WorldWorkspaceCanvas} /> }

function WorldWorkspaceCanvas(props: WorkspaceCanvasProps) {
  const { selection, sources, actions } = props
  return <>
    <WorkspaceProgramme {...props} />
    <WorldExplorer root={selection.root} projection={sources.projection.data}
      projectionStatus={sources.projection.status} projectionError={sources.projection.error}
      initialObject={selection.routeObject} workId={selection.workId}
      onSelectRoot={actions.selectRoot} onSelectObject={actions.selectObject} onAsk={actions.ask} onRefresh={actions.refresh} />
  </>
}
