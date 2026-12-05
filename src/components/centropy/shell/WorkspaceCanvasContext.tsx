"use client"

import { lazy, Suspense } from "react"
import type { WorkspaceCanvasProps } from "./workspace-canvas-contract"

const OrganizationTransformationPanel = lazy(() => import("../canvas/OrganizationTransformationPanel").then(module => ({ default: module.OrganizationTransformationPanel })))
const LiveInstitutionalControl = lazy(() => import("../controls/LiveInstitutionalControl").then(module => ({ default: module.LiveInstitutionalControl })))

export function WorkspaceProgramme({ selection, ready, sources, actions }: WorkspaceCanvasProps) {
  return ready && !selection.replayWorkId && selection.workId && sources.work.status === "ready"
    && !sources.work.error && sources.work.data?.work.id === selection.workId
    && sources.work.data.read?.complete === true
    ? <Suspense fallback={<p role="status">Opening organization transformation programme…</p>}>
      <OrganizationTransformationPanel key={`organization:${selection.scopeKey}:${selection.workId}`}
        workId={selection.workId} onChanged={actions.changed} />
    </Suspense> : null
}

export function WorkspaceFocusedControl({ selection, sources, actions }: WorkspaceCanvasProps) {
  return selection.root && selection.focusedObject && sources.projection.data && sources.projection.status !== "error"
    ? <Suspense fallback={<p role="status">Reading the selected context…</p>}>
      <LiveInstitutionalControl root={selection.root} focus={selection.focusedObject} workId={selection.workId} onChanged={actions.refresh} />
    </Suspense> : null
}
