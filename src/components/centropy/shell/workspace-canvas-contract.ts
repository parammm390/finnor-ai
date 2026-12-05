import type { CompanyBrainNode, CompanyBrainObjectRef, PeWorldRootRef } from "../pe/contracts"
import type { WorkAggregateView } from "../product/contracts"
import type { AnswerResult } from "../canvas/answer-result"
import type { CanvasSourceError } from "../canvas/CanvasDocument"
import type { useCanvasSources } from "../canvas/use-canvas-sources"
import type { ConversationThreadSummary } from "../thread/thread-contract"
import type { useInvestigation } from "../thread/use-investigation"

/** Data and callbacks supplied by the authenticated controller. This module has
 * no runtime imports: selecting a renderer cannot pull its siblings into a route. */
export interface WorkspaceCanvasProps {
  selection: {
    scopeKey: string
    threadId: string | null
    workId: string | null
    replayWorkId: string | null
    root: PeWorldRootRef | null
    focusedObject: CompanyBrainObjectRef | null
    routeObject: CompanyBrainObjectRef | null
    artifact: { documentId: string; versionId: string } | null
  }
  ready: boolean
  investigation: ReturnType<typeof useInvestigation>
  sources: ReturnType<typeof useCanvasSources>
  work: WorkAggregateView | null
  errors: CanvasSourceError[]
  loading: boolean
  answer: { result: AnswerResult | null; expanded: boolean }
  recent: { threads: ConversationThreadSummary[]; error: string | null; loading: boolean }
  actions: {
    refresh: () => void
    changed: () => void
    refreshUnderwriting: () => void
    inspectAnswer: (expanded: boolean) => void
    selectProgramWork: (workId: string) => void
    selectIcCase: (caseId: string) => void
    openReplay: (workId: string | null) => void
    inspectEntity: (id: string) => void
    selectRoot: (root: PeWorldRootRef) => void
    selectObject: (object: CompanyBrainObjectRef) => void
    ask: (node: CompanyBrainNode, prompt?: string) => void
    openInvestigation: (threadId: string) => void
    closeArtifact: () => void
    artifactVersion: (versionId: string) => void
  }
}
