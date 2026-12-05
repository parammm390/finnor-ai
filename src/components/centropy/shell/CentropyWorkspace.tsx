"use client"

import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowLeft, ArrowRight, Globe2, History, LockKeyhole, LogOut, PanelsTopLeft, Plus, Settings } from "lucide-react"
import { useCentropyAuth } from "@/components/centropy/lib/centropy-auth"
import { usePrivateRequestScope } from "@/components/centropy/lib/use-private-request-scope"
import { centropyDownload, centropyGet, centropyPost, CentropyApiError } from "@/components/centropy/lib/api"
import { readPeOperatingContext } from "@/components/centropy/pe/context-routing"
import { isPeWorldRootRef, type CompanyBrainNode, type CompanyBrainObjectRef, type PeWorldRootRef } from "@/components/centropy/pe/contracts"
import { InstructionTraceRuntime, type InstructionTraceSnapshot } from "../runtime/instruction-events"
import { presenceFromRuntime } from "../runtime/presence-state"
import { CanvasDocument, type CanvasSourceError } from "../canvas/CanvasDocument"
import { AnswerCanvas } from "../canvas/AnswerCanvas"
import { readAnswerResult } from "../canvas/answer-result"
import { CausalReplayPanel } from "../canvas/CausalReplayPanel"
import { composeCanvasDocument } from "../canvas/canvas-compose"
import { useCanvasSources } from "../canvas/use-canvas-sources"
import { WorldExplorer } from "../world/WorldExplorer"
import { LiveInstitutionalControl } from "../controls/LiveInstitutionalControl"
import { canonicalWorldFocus, operatingSelection } from "../world/world-context"
import { createInvestigation, listInvestigationPage } from "../thread/thread-api"
import type { ConversationThreadSummary } from "../thread/thread-contract"
import { useInvestigation } from "../thread/use-investigation"
import { Composer } from "../thread/Composer"
import { readStoredModelSelection, writeStoredModelSelection, type ModelSelection } from "../thread/model-catalog"
import { ExecutionObject } from "../thread/ExecutionObject"
import { ObjectiveControl } from "../thread/ObjectiveControl"
import { VerifiedIcOutcome } from "../thread/VerifiedIcOutcome"
import { VerifiedUnderwritingOutcome } from "../thread/VerifiedUnderwritingOutcome"
import { HomeCanvas } from "./HomeCanvas"
import { CentropyPresence } from "./CentropyPresence"
import { userMessage } from "../lib/user-message"
import "./centropy.css"

const WorkRecovery = lazy(() => import("../thread/WorkRecovery").then((module) => ({ default: module.WorkRecovery })))
const PendingEffects = lazy(() => import("../thread/PendingEffects").then((module) => ({ default: module.PendingEffects })))
const WorkforceAssignments = lazy(() => import("../thread/WorkforceAssignments").then((module) => ({ default: module.WorkforceAssignments })))
const OrganizationTransformationPanel = lazy(() => import("../canvas/OrganizationTransformationPanel").then((module) => ({ default: module.OrganizationTransformationPanel })))
const OutcomePacks = lazy(() => import("../thread/OutcomePacks").then((module) => ({ default: module.OutcomePacks })))
const SettingsDialog = lazy(() => import("../controls/SettingsDialog").then((module) => ({ default: module.SettingsDialog })))
const StandaloneArtifactCanvas = lazy(() => import("../canvas/ArtifactCanvas").then((module) => ({ default: module.ArtifactCanvas })))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

interface SubmissionResponse {
  instructionId: string
  threadId: string
  workId: string
  objective?: { objectiveLoopId: string; state: string }
  projectionWarnings?: Array<{ code: string; stage: string }>
}

interface PendingTurn { instructionId: string; threadId: string; text: string; failed: boolean }
interface SubmittedAction {
  selection: string
  instructionId: string
  threadId: string
  createdThread: boolean
  capturedAt: string
  surface: "deals" | "work" | "home"
}

function routeThreadId(pathname: string): string | null {
  const match = /^\/centropy\/investigations\/([^/]+)$/.exec(pathname)
  return match?.[1] && UUID.test(match[1]) ? match[1] : null
}

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString([], { month: "short", day: "numeric" })
}

export function CentropyWorkspace() {
  const scope = usePrivateRequestScope("centropy-workspace")
  const auth = useCentropyAuth()
  if (auth.session && auth.role === "owner" && !scope.available)
    return <div className="ct-auth-state" data-private-workspace-state="unavailable" role="status">Offline or hidden view. Private workspace content is cleared. Reconnecting requires fresh authorized reads.</div>
  return <CentropyWorkspaceContent key={scope.key} />
}

function CentropyWorkspaceContent() {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const auth = useCentropyAuth()
  const ready = Boolean(auth.session && auth.role === "owner" && !auth.loading && !auth.roleLoading && !auth.authError && !auth.roleError)
  const fromRoute = routeThreadId(pathname)
  const selectedWorkParam = searchParams.get("selectedWorkId")
  const requestedWorkId = fromRoute && selectedWorkParam && UUID.test(selectedWorkParam) ? selectedWorkParam : null
  const reviewParam = searchParams.get("reviewActionId")
  const reviewActionId = requestedWorkId && reviewParam && UUID.test(reviewParam) ? reviewParam : null
  const worldMode = pathname === "/centropy/world"
  const worldThreadId = worldMode && UUID.test(searchParams.get("threadId") ?? "") ? searchParams.get("threadId") : null
  const draftArtifactInUrl = searchParams.get("artifactMode") === "draft" && UUID.test(searchParams.get("artifactDocumentId") ?? "") && UUID.test(searchParams.get("artifactVersionId") ?? "")
  const requestedReplayWorkId = UUID.test(searchParams.get("replayWorkId") ?? "") ? searchParams.get("replayWorkId") : null
  const [localThreadId, setThreadId] = useState<string | null>(fromRoute ?? worldThreadId)
  // URL identity wins during navigation. A render must never pair the previous
  // Investigation's cached Work or conversation with the next route.
  const threadId = fromRoute ?? (worldMode ? worldThreadId : pathname === "/centropy" ? null : localThreadId)
  const selectionScope = threadId ?? (worldMode ? "world" : "home")
  const routeQuery = searchParams.toString()
  const selectionKey = `${selectionScope}|${routeQuery}`
  const routeClearsContext = searchParams.get("context") === "none"
  const noticeScope = threadId ?? (worldMode ? "world" : "home")
  const routeSelection = useMemo(() => readPeOperatingContext(new URLSearchParams(routeQuery)), [routeQuery])
  const [refreshToken, setRefreshToken] = useState(0)
  const [canvasRefresh, setCanvasRefresh] = useState(0)
  const [underwritingRefresh, setUnderwritingRefresh] = useState(0)
  const [replayWork, setReplayWork] = useState<{ threadId: string; workId: string } | null>(null)
  const setReplayWorkId = (workId: string | null) => setReplayWork(workId && threadId ? { threadId, workId } : null)
  const selectReplayWorkId = (workId: string | null) => {
    if (!threadId || (workId && !UUID.test(workId))) return
    invalidateSelection()
    setReplayWorkId(workId)
    const query = new URLSearchParams(routeQuery)
    if (workId) query.set("replayWorkId", workId)
    else query.delete("replayWorkId")
    router.replace(`${pathname}${query.size ? `?${query}` : ""}`, { scroll: false })
  }
  const investigation = useInvestigation(threadId, ready, refreshToken, requestedWorkId)
  const [recent, setRecent] = useState<ConversationThreadSummary[]>([])
  const [recentError, setRecentError] = useState<string | null>(null)
  const [recentLoading, setRecentLoading] = useState(true)
  const [recentNextCursor, setRecentNextCursor] = useState<string | null>(null)
  const [recentOlderLoading, setRecentOlderLoading] = useState(false)
  const [recentOlderError, setRecentOlderError] = useState<string | null>(null)
  const [recentOwnerId, setRecentOwnerId] = useState<string | null>(null)
  // Never display one employee's cached thread titles under another session.
  const recentVisible = recentOwnerId && recentOwnerId === auth.session?.user.id ? recent : []
  const [answerWorkDetails, setAnswerWorkDetails] = useState<string | null>(null)
  const recentGeneration = useRef(0)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [pending, setPending] = useState<PendingTurn | null>(null)
  const submittedAction = useRef<SubmittedAction | null>(null)
  const [submissionError, setSubmissionError] = useState<{ scope: string; message: string } | null>(null)
  const [controlNotice, setControlNotice] = useState<{ scope: string; message: string } | null>(null)
  const [redirecting, setRedirecting] = useState(false)
  const [voiceListening, setVoiceListening] = useState(false)
  const [modelSelection, setModelSelection] = useState<ModelSelection>("auto")
  useEffect(() => { setModelSelection(readStoredModelSelection()) }, [])
  function selectModel(next: ModelSelection) {
    setModelSelection(next)
    writeStoredModelSelection(next)
  }
  const [assignmentsOpen, setAssignmentsOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [density, setDensity] = useState<"comfortable" | "compact">("comfortable")
  const [responseWork, setResponseWork] = useState<{ threadId: string; workId: string } | null>(null)
  const { key: mutationScopeKey, isCurrent: mutationIsCurrent, invalidate: invalidateSelection } =
    usePrivateRequestScope(`centropy-selection:${pathname}?${routeQuery}|${threadId ?? "home"}`)
  const [trace, setTrace] = useState<{ scope: string; snapshot: InstructionTraceSnapshot } | null>(null)
  const traceRuntime = useRef<InstructionTraceRuntime | null>(null)
  const stopTrace = useCallback(() => {
    const runtime = traceRuntime.current
    traceRuntime.current = null
    runtime?.stop()
  }, [])
  const drawer = useRef<HTMLDialogElement>(null)
  const messagesEnd = useRef<HTMLDivElement>(null)
  const [mobilePane, setMobilePane] = useState<"thread" | "canvas">(worldMode || draftArtifactInUrl || requestedReplayWorkId || (requestedWorkId && !reviewActionId) ? "canvas" : "thread")
  const [rootSelection, setRootSelection] = useState<{ key: string; value: PeWorldRootRef | null; explicit: boolean }>(() => ({ key: selectionKey, value: routeSelection.root, explicit: Boolean(routeSelection.root) || routeClearsContext }))
  const [objectSelection, setObjectSelection] = useState<{ key: string; value: CompanyBrainObjectRef | null }>(() => ({ key: selectionKey, value: worldMode ? routeSelection.selectedObject : null }))
  const explicitRoot = rootSelection.key === selectionKey ? rootSelection.value : routeSelection.root
  const focusedObject = objectSelection.key === selectionKey ? objectSelection.value : routeSelection.selectedObject
  const setExplicitRoot = (value: PeWorldRootRef | null) => setRootSelection({ key: selectionKey, value, explicit: true })
  const setFocusedObject = (value: CompanyBrainObjectRef | null) => setObjectSelection({ key: selectionKey, value })
  const [composerSuggestion, setComposerSuggestion] = useState<{ id: string; text: string } | null>(null)
  const [restoredBusinessRoot, setRestoredBusinessRoot] = useState<{ key: string; root: PeWorldRootRef | null } | null>(null)

  useEffect(() => {
    submittedAction.current = null
    setBusy(false); setStopping(false); setPending(null); setSubmissionError(null); setControlNotice(null)
    stopTrace(); setTrace(null)
  }, [mutationScopeKey, stopTrace])

  useEffect(() => {
    if (reviewActionId) setMobilePane("thread")
    else if (draftArtifactInUrl || requestedWorkId) setMobilePane("canvas")
  }, [draftArtifactInUrl, requestedWorkId, reviewActionId])
  useEffect(() => {
    if (!ready) return
    let active = true
    void centropyGet<{ prefs: { density: string } }>("user-prefs").then((result) => {
      if (active && ["comfortable", "compact"].includes(result.prefs.density)) setDensity(result.prefs.density as "comfortable" | "compact")
    }).catch(() => undefined)
    return () => { active = false }
  }, [ready, refreshToken])

  useEffect(() => {
    if (fromRoute) {
      if (localThreadId !== fromRoute) { stopTrace(); setResponseWork(null); setTrace(null); setReplayWorkId(null) }
      setThreadId(fromRoute)
    } else if (worldMode && worldThreadId) setThreadId(worldThreadId)
    else if (pathname === "/centropy") setThreadId(null)
    // Route identity, not a later local selection, determines when this reset runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromRoute, pathname, worldMode, worldThreadId])

  useEffect(() => {
    setRootSelection({ key: selectionKey, value: routeSelection.root, explicit: Boolean(routeSelection.root) || routeClearsContext })
    setObjectSelection({ key: selectionKey, value: routeSelection.selectedObject })
  }, [selectionKey, routeSelection, routeClearsContext])

  const refreshRecent = useCallback(async () => {
    const key = mutationScopeKey
    if (!mutationIsCurrent(key)) return
    const generation = ++recentGeneration.current
    setRecent([])
    setRecentOwnerId(null)
    setRecentNextCursor(null)
    setRecentOlderError(null)
    setRecentOlderLoading(false)
    setRecentError(null)
    setRecentLoading(true)
    if (!ready || !auth.session) return
    const ownerId = auth.session.user.id
    try {
      const next = await listInvestigationPage()
      if (mutationIsCurrent(key) && recentGeneration.current === generation) {
        setRecent(next.threads); setRecentNextCursor(next.nextCursor)
        setRecentOwnerId(ownerId); setRecentError(null); setRecentLoading(false)
      }
    } catch (cause) {
      if (mutationIsCurrent(key) && recentGeneration.current === generation) {
        setRecent([]); setRecentNextCursor(null); setRecentError(userMessage(cause, "Investigations are unavailable")); setRecentLoading(false)
      }
    }
  }, [ready, auth.session?.user.id, mutationScopeKey, mutationIsCurrent])

  const loadOlderRecent = useCallback(async () => {
    if (!ready || !auth.session || recentLoading || recentOlderLoading || !recentNextCursor ||
        recentOwnerId !== auth.session.user.id) return
    const ownerId = auth.session.user.id
    const generation = recentGeneration.current
    const key = mutationScopeKey
    setRecentOlderLoading(true)
    setRecentOlderError(null)
    try {
      const page = await listInvestigationPage(30, recentNextCursor)
      if (!mutationIsCurrent(key) || recentGeneration.current !== generation || ownerId !== auth.session?.user.id) return
      setRecent(previous => {
        const ids = new Set(previous.map(thread => thread.id))
        return [...previous, ...page.threads.filter(thread => !ids.has(thread.id))]
      })
      setRecentNextCursor(page.nextCursor)
    } catch (cause) {
      if (mutationIsCurrent(key) && recentGeneration.current === generation)
        setRecentOlderError(userMessage(cause, "Older Investigations unavailable"))
    } finally {
      if (mutationIsCurrent(key) && recentGeneration.current === generation) setRecentOlderLoading(false)
    }
  }, [ready, auth.session?.user.id, recentLoading, recentOlderLoading, recentNextCursor, recentOwnerId, mutationScopeKey, mutationIsCurrent])

  useEffect(() => { void refreshRecent() }, [refreshRecent])
  useEffect(() => stopTrace, [stopTrace])

  const startTrace = useCallback((instructionId: string) => {
    if (!mutationIsCurrent(mutationScopeKey) || traceRuntime.current?.instructionId === instructionId) return
    stopTrace()
    const runtime = new InstructionTraceRuntime(instructionId, snapshot => {
      if (mutationIsCurrent(mutationScopeKey)) setTrace({ scope: mutationScopeKey, snapshot })
    })
    traceRuntime.current = runtime
    runtime.start()
  }, [mutationIsCurrent, mutationScopeKey, stopTrace])

  const messages = useMemo(() => investigation.loaded?.messages ?? [], [investigation.loaded?.messages])
  const latestInstructionMessage = [...messages].reverse().find((message) => message.instructionId)
  const latestInstructionId = latestInstructionMessage?.instructionId ?? null
  const visiblePending = pending?.threadId === threadId ? pending : null
  const scopedTrace = trace?.scope === mutationScopeKey ? trace.snapshot : null
  const visibleTrace = scopedTrace && (scopedTrace.instructionId === latestInstructionId || scopedTrace.instructionId === visiblePending?.instructionId) ? scopedTrace : null
  useEffect(() => {
    if (latestInstructionId && !visiblePending) startTrace(latestInstructionId)
  }, [latestInstructionId, visiblePending, startTrace])
  useEffect(() => {
    if (visiblePending && messages.some((message) => message.instructionId === visiblePending.instructionId && message.role === "user")) setPending(null)
  }, [messages, visiblePending])
  const latestMessageId = messages.at(-1)?.id
  useEffect(() => { messagesEnd.current?.scrollIntoView({ block: "end" }) }, [latestMessageId, visiblePending?.instructionId])

  const loadedThread = investigation.loaded
  const workLinkedInThread = loadedThread && (loadedThread.selectedWorkId === requestedWorkId ||
    (loadedThread.selectedWorkId === undefined && (loadedThread.thread.activeWorkId === requestedWorkId
      || loadedThread.messages.some(message => message.workId === requestedWorkId))))
  const restoredWorkId = requestedWorkId && workLinkedInThread ? requestedWorkId : null
  const confirmedReviewId = restoredWorkId ? reviewActionId : null
  const selectionUnavailable = Boolean(requestedWorkId && !restoredWorkId && investigation.status === "ready" && !investigation.refreshing)
  const activeWorkId = responseWork?.threadId === threadId ? responseWork.workId
    : requestedWorkId ? restoredWorkId
      : investigation.loaded?.thread.activeWorkId ?? (worldMode && routeSelection.workId && UUID.test(routeSelection.workId) ? routeSelection.workId : null)
  function selectThreadWork(workId: string | null, pane: "thread" | "canvas") {
    if (!fromRoute || (workId && !UUID.test(workId))) return
    const next = new URLSearchParams(window.location.search)
    for (const key of ["selectedWorkId", "reviewActionId", "replayWorkId", "artifactMode", "artifactDocumentId", "artifactVersionId", "artifactWorkId"]) next.delete(key)
    if (workId) next.set("selectedWorkId", workId)
    invalidateSelection()
    setResponseWork(null)
    setReplayWorkId(null)
    setAnswerWorkDetails(null)
    setMobilePane(pane)
    window.history.pushState(null, "", `${pathname}${next.size ? `?${next}` : ""}`)
  }
  // Restored replay must belong to this Investigation's selected canonical Work.
  const replayWorkId = requestedReplayWorkId === activeWorkId ? requestedReplayWorkId : replayWork?.threadId === threadId ? replayWork.workId : null
  const selectedRootFromThread = useMemo(() => {
    const ref = investigation.loaded?.thread.activeReferences.find(isPeWorldRootRef)
    return ref && isPeWorldRootRef(ref) ? ref : null
  }, [investigation.loaded?.thread.activeReferences])
  const workScopeKey = `${auth.session?.user.id ?? "signed-out"}:${threadId ?? "none"}:${activeWorkId ?? "none"}`
  const persistedRoot = activeWorkId
    ? restoredBusinessRoot?.key === workScopeKey ? restoredBusinessRoot.root : null
    : selectedRootFromThread
  const canvasRoot = rootSelection.key === selectionKey && rootSelection.explicit
    ? rootSelection.value : routeClearsContext ? null : explicitRoot ?? persistedRoot
  const routeSelectedObject = routeSelection.selectedObject
  const selectedIcCaseId = UUID.test(searchParams.get("icCaseId") ?? "") ? searchParams.get("icCaseId") : null
  const canvasSources = useCanvasSources(activeWorkId, canvasRoot, ready && Boolean(threadId || worldMode || canvasRoot), canvasRefresh + refreshToken, underwritingRefresh, selectedIcCaseId)
  // The source hook retains same-scope reads while refreshing and clears them
  // on hard refusal or identity change. Composition and instrument mounting
  // must consume the same fenced Work, including during a retryable refresh.
  const canvasWork = canvasSources.work.data?.work.id === activeWorkId ? canvasSources.work.data : null
  const activeObjectiveId = canvasSources.work.data?.work.id === activeWorkId
    ? canvasSources.work.data.objectiveLoop?.id ?? null
    : investigation.loaded?.thread.activeWorkId === activeWorkId ? investigation.loaded.thread.activeObjectiveLoopId : null
  useEffect(() => {
    const work = canvasSources.work
    if (!activeWorkId || work.status !== "ready" || work.data?.work.id !== activeWorkId || work.data.read?.complete === false) return
    const snapshot = work.data.inputs?.at(-1)?.contextSnapshot
    const candidate = snapshot && typeof snapshot === "object" && "businessRoot" in snapshot ? snapshot.businessRoot : null
    const root = isPeWorldRootRef(candidate) ? candidate : selectedRootFromThread
    setRestoredBusinessRoot(previous => previous?.key === workScopeKey && previous.root?.entityType === root?.entityType && previous.root?.entityId === root?.entityId
      ? previous : { key: workScopeKey, root })
  }, [activeWorkId, canvasSources.work, selectedRootFromThread, workScopeKey])
  const contextLabel = canvasRoot ? canvasSources.projection.data?.nodes.find((item) => item.ref.type === canvasRoot.entityType && item.ref.id === canvasRoot.entityId)?.label
    ?? `${({pe_strategy:"Strategy",pe_opportunity:"Opportunity",pe_deal:"Deal",pe_fund:"Fund",pe_vehicle:"Vehicle",external_organization:"Company",pe_portfolio_holding:"Holding"})[canvasRoot.entityType]} ${canvasRoot.entityId.slice(0, 8)}` : null
  const selectIcCase = (id: string) => {
    if (!UUID.test(id)) return
    const next = new URLSearchParams(searchParams.toString())
    next.set("icCaseId", id)
    router.replace(`${pathname}?${next.toString()}`, { scroll: false })
    setMobilePane("canvas")
    setCanvasRefresh((value) => value + 1)
  }
  const canvasDocument = useMemo(() => {
    if (!investigation.loaded) return null
    try { return composeCanvasDocument({ thread: investigation.loaded.thread, work: canvasWork, projection: canvasSources.projection.data, underwriting: canvasSources.underwriting.data, ic: canvasSources.ic.data }) }
    catch { return null }
  }, [investigation.loaded, canvasWork, canvasSources.projection.data, canvasSources.underwriting.data, canvasSources.ic.data])
  const answerResult = canvasSources.work.status === "ready" && canvasSources.work.data?.work.id === activeWorkId ? readAnswerResult(canvasSources.work.data) : null
  const canvasErrors: CanvasSourceError[] = [
    ...(canvasSources.work.error ? [{ kind: "work" as const, message: canvasSources.work.error, retained: Boolean(canvasSources.work.data) }] : []),
    ...(canvasSources.projection.error ? [{ kind: "company_brain" as const, message: canvasSources.projection.error, retained: Boolean(canvasSources.projection.data) }] : []),
    ...(canvasSources.underwriting.error ? [{ kind: "underwriting" as const, message: canvasSources.underwriting.error, retained: Boolean(canvasSources.underwriting.data) }] : []),
    ...(canvasSources.ic.error ? [{ kind: "ic" as const, message: canvasSources.ic.error, retained: Boolean(canvasSources.ic.data) }] : []),
  ]
  const canvasLoading = canvasSources.work.status === "loading" || canvasSources.projection.status === "loading" || canvasSources.underwriting.status === "loading" || canvasSources.ic.status === "loading"
  const traceCanonicalWorkStatus = visibleTrace?.instructionId === latestInstructionId && latestInstructionMessage?.workId === canvasSources.work.data?.work.id
    ? canvasSources.work.data?.work.status ?? null : null
  const pendingActionSignature = canvasSources.work.data?.actions.filter((action) => ["pending", "needs_human_review", "blocked_integration_unavailable"].includes(action.status)).map((action) => `${action.id}:${action.status}`).join("|") ?? ""
  const presenceState = presenceFromRuntime({ voiceListening, submitting: busy || Boolean(visiblePending), trace: threadId ? visibleTrace : null, workStatus: threadId ? traceCanonicalWorkStatus : null })

  async function submit(instruction: string, channel: "text" | "voice", selectedModel: ModelSelection = modelSelection): Promise<void> {
    if (busy) return
    const current = () => mutationIsCurrent(mutationScopeKey)
    if (!current()) return
    setBusy(true)
    setSubmissionError(null)
    setControlNotice(null)
    const contextRoot = canvasRoot
    const selection = operatingSelection(contextRoot, focusedObject)
    const actionScope = JSON.stringify([mutationScopeKey, instruction, channel, selectedModel, selection])
    const previous = !redirecting && submittedAction.current?.selection === actionScope ? submittedAction.current : null
    const instructionId = previous?.instructionId ?? crypto.randomUUID()
    let currentThreadId = previous?.threadId ?? threadId
    let createdThread = previous?.createdThread ?? false
    try {
      if (redirecting) {
        if (!activeWorkId || !activeObjectiveId) throw new Error("No durable Objective is selected for redirection")
        const changed = await centropyPost<{ objective: { workId: string; state: string; revision: number } }>(`works/${activeWorkId}/objective`, { command: "redirect", objective: instruction, channel, instructionId, idempotencyKey: instructionId })
        if (!current()) return
        if (changed.objective?.workId !== activeWorkId) throw new Error("Objective redirect returned a different Work")
        setRedirecting(false)
        setControlNotice({ scope: currentThreadId ?? noticeScope, message: `Objective redirected in Work revision ${changed.objective.revision}. Its updated state is linked to this Investigation.` })
        setRefreshToken((value) => value + 1)
        setCanvasRefresh((value) => value + 1)
        return
      }
      if (!currentThreadId) {
        const created = await createInvestigation()
        if (!current()) return
        currentThreadId = created.id
        createdThread = true
      }
      setPending({ instructionId, threadId: currentThreadId, text: instruction, failed: false })
      startTrace(instructionId)
      const capturedAt = previous?.capturedAt ?? new Date().toISOString()
      const surface = previous?.surface ?? (contextRoot ? "deals" : activeWorkId ? "work" : "home")
      submittedAction.current = { selection: actionScope, instructionId, threadId: currentThreadId, createdThread, capturedAt, surface }
      const response = await centropyPost<SubmissionResponse>("actions", {
        instruction, instructionId, idempotencyKey: instructionId, threadId: currentThreadId, channel,
        ...(selectedModel !== "auto" ? { modelSelection: selectedModel } : {}),
        activeContext: {
          version: 1, capturedAt, source: channel,
          ...selection,
          // Preserve an explicit empty selection for unscoped questions so the
          // validated context can be frozen on the Work input before planning.
          // The configured upstream currently accepts the legacy surface enum.
          excludedEntities: [], surface: { id: surface, spatialState: "canvas" }, filters: [],
        },
      })
      if (!current()) return
      if (response.threadId !== currentThreadId || response.instructionId !== instructionId) throw new Error("The persisted response did not match this Investigation and instruction.")
      submittedAction.current = null
      setResponseWork({ threadId: currentThreadId, workId: response.workId })
      if (requestedWorkId && fromRoute === currentThreadId && response.workId !== requestedWorkId) {
        const next = new URLSearchParams(window.location.search)
        for (const key of ["selectedWorkId", "reviewActionId", "replayWorkId", "artifactMode", "artifactDocumentId", "artifactVersionId", "artifactWorkId"]) next.delete(key)
        window.history.replaceState(null, "", `${pathname}${next.size ? `?${next}` : ""}`)
      }
      if (response.projectionWarnings?.length) setSubmissionError({ scope: currentThreadId, message: "Work was accepted, but part of its conversation projection needs a refresh." })
      setRefreshToken((value) => value + 1)
      void refreshRecent()
      if (createdThread) selectCreatedThread(currentThreadId)
    } catch (cause) {
      if (!current()) return
      const recoverableWork = cause instanceof CentropyApiError && cause.details && typeof cause.details === "object" && "workId" in cause.details
        ? String((cause.details as { workId: unknown }).workId) : null
      if (recoverableWork && currentThreadId) setResponseWork({ threadId: currentThreadId, workId: recoverableWork })
      if (recoverableWork && currentThreadId && createdThread) selectCreatedThread(currentThreadId)
      const definitivelyRejected = !recoverableWork && cause instanceof CentropyApiError && [400, 401, 403, 404, 422].includes(cause.status)
      if (definitivelyRejected) {
        if (submittedAction.current?.instructionId === instructionId) submittedAction.current = null
        stopTrace()
        setTrace(null)
        setPending(null)
      } else setPending((current) => current?.instructionId === instructionId ? { ...current, failed: true } : current)
      setSubmissionError({ scope: currentThreadId ?? noticeScope, message: userMessage(cause, "Instruction submission failed") })
      setRefreshToken((value) => value + 1)
      throw cause
    } finally { if (current()) setBusy(false) }
  }

  function selectCreatedThread(id: string) {
    // Navigate only after the accepted action (or its retained recovery Work)
    // returns in the original selection. Creating a Thread alone cannot move it.
    const carried = new URLSearchParams()
    if (canvasRoot) carried.set("root", JSON.stringify(canvasRoot))
    if (focusedObject && canvasRoot) carried.set("object", JSON.stringify(focusedObject))
    setThreadId(id)
    router.replace(`/centropy/investigations/${id}${carried.size ? `?${carried.toString()}` : ""}`)
  }

  async function startOutcomePack(packId: "deal_to_verified_closing_readiness" | "deal_request_resolution" | "critical_deal_dependency_resolution" | "general_operator_objective", mode: "shadow" | "approval" | "autopilot", title: string, input: Record<string, unknown>): Promise<void> {
    if (busy) throw new Error("Another instruction is still being submitted")
    const current = () => mutationIsCurrent(mutationScopeKey)
    if (!current()) return
    if (!canvasRoot || canvasRoot.entityType !== "pe_deal") throw new Error("Select one exact Deal before starting a mission")
    setBusy(true)
    setSubmissionError(null)
    const instructionId = crypto.randomUUID()
    let currentThreadId = threadId
    let createdThread = false
    try {
      if (!currentThreadId) {
        const created = await createInvestigation(title)
        if (!current()) return
        currentThreadId = created.id
        createdThread = true
      }
      setPending({ instructionId, threadId: currentThreadId, text: `Start ${title} for this Deal in ${mode} mode.`, failed: false })
      startTrace(instructionId)
      const response = await centropyPost<{ outcomePack?: { workId?: string; instructionId?: string }; threadId?: string; projectionWarnings?: Array<{ stage: string; code: string }> }>("outcome-packs", {
        packId,
        input,
        channel: "console",
        threadId: currentThreadId,
        instructionId,
        idempotencyKey: instructionId,
        activeContext: {
          version: 1,
          capturedAt: new Date().toISOString(),
          source: "console",
          selectedEntities: [{ entityType: "pe_deal", entityId: canvasRoot.entityId }],
          excludedEntities: [],
          surface: { id: "deals", spatialState: "canvas" },
          filters: [],
        },
      })
      if (!current()) return
      if (response.threadId !== currentThreadId || response.outcomePack?.instructionId !== instructionId || !response.outcomePack.workId) throw new Error("Outcome Pack response did not confirm the selected Investigation and Work")
      setResponseWork({ threadId: currentThreadId, workId: response.outcomePack.workId })
      if (response.projectionWarnings?.length) {
        if (response.projectionWarnings.some((warning) => warning.stage === "conversation turn")) setPending(null)
        setSubmissionError({ scope: currentThreadId, message: "Work started, but some Investigation links need a refresh. Inspect the Work record before continuing." })
      }
      setRefreshToken((value) => value + 1)
      setCanvasRefresh((value) => value + 1)
      void refreshRecent()
      if (createdThread) selectCreatedThread(currentThreadId)
    } catch (cause) {
      if (!current()) return
      const recoverableWork = cause instanceof CentropyApiError && cause.details && typeof cause.details === "object" && "workId" in cause.details
        ? String((cause.details as { workId: unknown }).workId) : null
      if (recoverableWork && currentThreadId) setResponseWork({ threadId: currentThreadId, workId: recoverableWork })
      if (recoverableWork && currentThreadId && createdThread) selectCreatedThread(currentThreadId)
      const definitivelyRejected = !recoverableWork && cause instanceof CentropyApiError && [400, 401, 403, 404, 409, 422].includes(cause.status)
      if (definitivelyRejected) {
        stopTrace()
        setTrace(null)
        setPending(null)
      } else setPending((current) => current?.instructionId === instructionId ? { ...current, failed: true } : current)
      setSubmissionError({ scope: currentThreadId ?? noticeScope, message: userMessage(cause, "Outcome Pack submission failed") })
      throw cause
    } finally { if (current()) setBusy(false) }
  }

  async function stopInstruction() {
    if (!visibleTrace || visibleTrace.terminal || stopping) return
    const current = () => mutationIsCurrent(mutationScopeKey)
    setStopping(true)
    setSubmissionError(null)
    try { await centropyPost(`instructions/${visibleTrace.instructionId}/cancel`, {}); if (current()) setRefreshToken((value) => value + 1) }
    catch (cause) { if (current()) setSubmissionError({ scope: noticeScope, message: userMessage(cause, "The instruction could not be stopped") }) }
    finally { if (current()) setStopping(false) }
  }

  function openInvestigation(id: string) {
    invalidateSelection()
    drawer.current?.close()
    stopTrace()
    setTrace(null)
    setPending(null)
    setResponseWork(null)
    setExplicitRoot(null)
    setFocusedObject(null)
    setRedirecting(false)
    setReplayWorkId(null)
    setThreadId(id)
    setMobilePane("thread")
    router.push(`/centropy/investigations/${id}`)
  }

  function openWorld() {
    invalidateSelection()
    setMobilePane("canvas")
    const params = new URLSearchParams()
    if (threadId) params.set("threadId", threadId)
    if (canvasRoot) params.set("root", JSON.stringify(canvasRoot))
    if (focusedObject && canvasRoot) params.set("object", JSON.stringify(focusedObject))
    if (!canvasRoot && routeClearsContext) params.set("context", "none")
    router.push(`/centropy/world${params.size ? `?${params.toString()}` : ""}`)
  }

  function openCanvas() {
    invalidateSelection()
    setMobilePane("canvas")
    setReplayWorkId(null)
    if (!threadId) { router.push("/centropy"); return }
    const params = new URLSearchParams()
    if (canvasRoot) params.set("root", JSON.stringify({ entityType: canvasRoot.entityType, entityId: canvasRoot.entityId }))
    if (focusedObject && canvasRoot) params.set("object", JSON.stringify(focusedObject))
    if (!canvasRoot && routeClearsContext) params.set("context", "none")
    router.push(`/centropy/investigations/${threadId}${params.size ? `?${params.toString()}` : ""}`)
  }

  function worldHref(root: PeWorldRootRef, object?: CompanyBrainObjectRef) {
    const params = new URLSearchParams()
    if (threadId) params.set("threadId", threadId)
    params.set("root", JSON.stringify({ entityType: root.entityType, entityId: root.entityId }))
    if (object) params.set("object", JSON.stringify(object))
    return `/centropy/world?${params.toString()}`
  }

  function clearOperatingContext() {
    invalidateSelection()
    setFocusedObject(null)
    setExplicitRoot(null)
    const params = new URLSearchParams(routeQuery)
    params.delete("root")
    params.delete("object")
    params.set("context", "none")
    router.replace(`${pathname}?${params.toString()}`, { scroll: false })
  }

  function selectWorldRoot(root: PeWorldRootRef) {
    invalidateSelection()
    setExplicitRoot(root)
    setFocusedObject(null)
    router.replace(worldHref(root))
  }

  function selectWorldObject(ref: CompanyBrainObjectRef) {
    if (!canvasRoot) return
    invalidateSelection()
    setFocusedObject(ref)
    router.replace(worldHref(canvasRoot, ref))
  }

  function askAboutWorldNode(node: CompanyBrainNode, prompt?: string) {
    invalidateSelection()
    setFocusedObject(node.ref)
    setComposerSuggestion({ id: crypto.randomUUID(), text: prompt ?? `Explain ${node.label} in this context. Show the sources, uncertainty, and consequences for the current objective.` })
    setMobilePane("thread")
  }

  if (auth.loading || auth.roleLoading && !auth.role) return <div className="ct-auth-state" role="status">Restoring your private workspace…</div>
  if (auth.authError || auth.roleError) return <div className="ct-auth-state"><LockKeyhole size={25} /><h1>Workspace unavailable</h1><p>{auth.authError ?? auth.roleError}</p><button type="button" onClick={auth.authError ? auth.retryAuth : auth.retryRole}>Retry</button><Link href="/centropy/login">Sign in again</Link>{auth.session ? <button type="button" onClick={() => void auth.signOut()}>Sign out</button> : null}</div>
  if (!auth.session) return <div className="ct-auth-state"><LockKeyhole size={25} /><h1>Your investment context stays private.</h1><p>Sign in to open your Investigations and verified work.</p><Link href="/centropy/login">Sign in <ArrowRight size={16} /></Link></div>
  if (auth.role !== "owner") return <div className="ct-auth-state"><h1>Participant workspace</h1><p>The institutional workspace is owner-only. Your assignments require their own current authority.</p><Link href="/centropy/desk">Open your desk</Link><Link href="/centropy/workforce">Open your workforce contracts</Link><button type="button" onClick={() => void auth.signOut()}>Sign out</button></div>

  return <div className="ct-app" data-mobile-pane={mobilePane} data-density={density}>
    <header className="ct-topbar">
      <Link className="ct-brand" href="/centropy" onClick={() => { invalidateSelection(); stopTrace(); setTrace(null); setPending(null); setThreadId(null); setResponseWork(null); setReplayWorkId(null); setExplicitRoot(null); setFocusedObject(null); setMobilePane("thread") }} aria-label="CENTROPY new Investigation"><CentropyPresence state={presenceState} size={26} animated={false} /><strong>CENTROPY</strong></Link>
      <div className="ct-topbar__actions">
        <Link href="/centropy/desk">Your desk</Link>
        <button type="button" aria-label="Investigations" onClick={() => drawer.current?.showModal()}><History size={16} aria-hidden /><span>Investigations</span></button>
        {worldMode ? <button type="button" aria-label="Open Canvas" onClick={openCanvas}><PanelsTopLeft size={16} aria-hidden /><span>Canvas</span></button>
          : <button type="button" aria-label="Open WORLD" onClick={openWorld}><Globe2 size={16} aria-hidden /><span>WORLD</span></button>}
        <details className="ct-account"><summary aria-label="Account menu">{auth.session.user.email?.slice(0, 1).toUpperCase() ?? "•"}</summary><div><span>{auth.session.user.email}</span><button type="button" onClick={() => setSettingsOpen(true)}><Settings size={15} aria-hidden /> Settings</button><button type="button" onClick={() => void auth.signOut()}><LogOut size={15} aria-hidden /> Sign out</button></div></details>
      </div>
    </header>

    <div className="ct-mobile-switch" role="group" aria-label="Workspace view"><button type="button" aria-pressed={mobilePane === "thread"} onClick={() => setMobilePane("thread")}>Thread</button><button type="button" aria-pressed={mobilePane === "canvas"} onClick={() => setMobilePane("canvas")}>{worldMode ? "WORLD" : "Canvas"}</button></div>

    <div className="ct-split">
      <section className="ct-thread" aria-label="CENTROPY conversation">
        <header className="ct-thread__header"><div><span className="ct-eyebrow">INVESTIGATION</span><h1>{investigation.loaded?.thread.title || (threadId ? "Investigation" : "Start with an objective")}</h1></div><Link href="/centropy" aria-label="New Investigation" onClick={() => { invalidateSelection(); stopTrace(); setTrace(null); setPending(null); setThreadId(null); setResponseWork(null); setReplayWorkId(null); setExplicitRoot(null); setFocusedObject(null) }}><Plus size={18} /></Link></header>
        <div className="ct-thread__scroll">
          {investigation.status === "loading" ? <p className="ct-thread__notice" role="status">Restoring persisted conversation…</p> : null}
          {investigation.refreshing ? <p className="ct-thread__notice" role="status">Checking the Investigation for updates…</p> : null}
          {investigation.error ? <p className="ct-thread__notice ct-thread__notice--error" role="alert">{investigation.error} <button type="button" onClick={() => void investigation.refresh()}>Retry</button></p> : null}
          {investigation.hasOlder ? <button className="ct-thread__older" type="button" onClick={() => void investigation.loadOlder()} disabled={investigation.olderLoading || investigation.refreshing}>{investigation.olderLoading ? "Loading earlier turns…" : "Load earlier turns"}</button> : null}
          {investigation.olderError ? <p className="ct-thread__notice ct-thread__notice--error" role="alert">Earlier turns could not load: {investigation.olderError} <button type="button" onClick={() => void investigation.loadOlder()}>Retry earlier turns</button></p> : null}
          {!messages.length && !threadId ? <div className="ct-thread__welcome"><span className="ct-thread__presence"><CentropyPresence state={presenceState} size={98} /></span><span className="ct-eyebrow">CENTROPY</span><h2>What needs to move forward?</h2><p>Ask about institutional context or give CENTROPY a bounded objective. The work and its evidence stay here.</p></div> : null}
          {messages.map((message) => <article className="ct-turn" data-role={message.role} key={message.id}><div className="ct-turn__identity"><span>{message.role === "user" ? "YOU" : "CENTROPY"}</span><time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></div><p>{message.role === "assistant" && message.workId === activeWorkId && answerResult?.analysis ? `${answerResult.title}. ${answerResult.analysis.status === "checked" ? "The calculation and its inputs are ready on the Canvas." : "The missing inputs are listed on the Canvas."}` : message.originalText}</p>{message.workId && message.role === "assistant" ? <button type="button" className="ct-turn__link" onClick={() => {
            if (fromRoute) selectThreadWork(message.workId, "canvas")
            else { invalidateSelection(); setResponseWork(threadId && message.workId ? { threadId, workId: message.workId } : null); setAnswerWorkDetails(null); setMobilePane("canvas") }
          }}>View result <ArrowRight size={13} /></button> : null}</article>)}
          {activeWorkId && canvasSources.work.data?.work.id === activeWorkId ? <VerifiedIcOutcome work={canvasSources.work.data} ic={canvasSources.ic.data} dealId={canvasRoot?.entityType === "pe_deal" ? canvasRoot.entityId : null} onOpenCanvas={() => setMobilePane("canvas")} /> : null}
          {activeWorkId && canvasSources.work.data?.work.id === activeWorkId ? <VerifiedUnderwritingOutcome work={canvasSources.work.data} underwriting={canvasSources.underwriting.data} dealId={canvasRoot?.entityType === "pe_deal" ? canvasRoot.entityId : null} onOpenCanvas={() => setMobilePane("canvas")} /> : null}
          {visiblePending && !messages.some((message) => message.instructionId === visiblePending.instructionId && message.role === "user") ? <article className="ct-turn" data-role="user" data-pending="true"><div className="ct-turn__identity"><span>YOU</span><span>{visiblePending.failed ? "Submission needs attention" : "Submitting"}</span></div><p>{visiblePending.text}</p></article> : null}
          {visibleTrace ? <ExecutionObject trace={visibleTrace} stopping={stopping} onStop={() => void stopInstruction()} canonicalWorkStatus={traceCanonicalWorkStatus} restoringHistory={!visiblePending && visibleTrace.instructionId === latestInstructionId} /> : null}
          {!answerResult && (canvasRoot?.entityType === "pe_deal" || canvasSources.work.data?.outcomePack) ? <Suspense fallback={<p className="ct-thread__notice">Reading bounded missions…</p>}><OutcomePacks root={canvasRoot} run={canvasSources.work.data?.work.id === activeWorkId ? canvasSources.work.data.outcomePack : null} onStart={startOutcomePack} /></Suspense> : null}
          {activeWorkId && canvasSources.work.data?.work.id === activeWorkId && ["failed", "recovery"].includes(canvasSources.work.data.work.status) ? <Suspense fallback={<p className="ct-thread__notice">Reading Work recovery…</p>}><WorkRecovery key={activeWorkId} aggregate={canvasSources.work.data} current={canvasSources.work.status === "ready"} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /></Suspense> : null}
          {activeWorkId && canvasSources.work.data?.work.id === activeWorkId && pendingActionSignature ? <Suspense fallback={<p className="ct-thread__notice">Reading governed effects…</p>}><PendingEffects key={`${activeWorkId}:${confirmedReviewId ?? ""}`} initialReviewId={confirmedReviewId} aggregate={canvasSources.work.data} current={canvasSources.work.status === "ready" && !investigation.refreshing && !investigation.error} refreshKey={pendingActionSignature} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /></Suspense> : null}
          {confirmedReviewId && canvasWork && canvasSources.work.status === "ready" && !pendingActionSignature
            ? <p className="ct-thread__notice" role="status">This approval is no longer pending in this Work.</p> : null}
          {confirmedReviewId && canvasWork ? <Link className="ct-turn__link" href={`/centropy/desk/work?workId=${canvasWork.work.id}`} prefetch={false}><ArrowLeft size={14} aria-hidden="true" /> Back to decision brief</Link> : null}
          {activeWorkId && !answerResult ? <><button type="button" className="ct-workforce-toggle" aria-expanded={assignmentsOpen} onClick={() => setAssignmentsOpen((value) => !value)}>{assignmentsOpen ? "Close specialist assignments" : "Inspect specialist assignments"}</button>{assignmentsOpen ? <Suspense fallback={<p className="ct-thread__notice">Opening specialist assignments…</p>}><WorkforceAssignments key={activeWorkId} workId={activeWorkId} aggregate={canvasSources.work.data?.work.id === activeWorkId ? canvasSources.work.data : null} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /></Suspense> : null}</> : null}
          {activeWorkId && activeObjectiveId ? <ObjectiveControl key={activeWorkId} workId={activeWorkId} source={canvasSources.work} redirecting={redirecting} onRedirectToggle={() => setRedirecting((value) => !value)} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /> : null}
          {controlNotice?.scope === noticeScope ? <p className="ct-thread__notice" role="status">{controlNotice.message}</p> : null}
          {submissionError?.scope === noticeScope ? <p className="ct-thread__notice ct-thread__notice--error" role="alert">{submissionError.message}</p> : null}
          <div ref={messagesEnd} />
        </div>
        <Composer onSubmit={submit} busy={busy} contextLabel={focusedObject && canonicalWorldFocus(focusedObject) ? `${focusedObject.type.replaceAll("_", " ")} · ${focusedObject.id.slice(0, 8)}` : contextLabel} onClearContext={focusedObject || canvasRoot ? clearOperatingContext : undefined} redirecting={redirecting} onRedirectToggle={activeWorkId && activeObjectiveId ? () => setRedirecting((value) => !value) : undefined} suggestion={composerSuggestion} onVoiceListeningChange={setVoiceListening} modelSelection={modelSelection} onModelSelectionChange={selectModel} />
      </section>

      <main className="ct-canvas" aria-label={worldMode ? "WORLD explorer" : "Investigation Canvas"}>
        {requestedWorkId && !activeWorkId ? <section className="ct-canvas__invalid">
          {selectionUnavailable || investigation.status === "error"
            ? <><h2>Selected Work is unavailable</h2><button type="button" onClick={() => selectThreadWork(null, "canvas")}>Open current Investigation</button></>
            : <p role="status">Checking the selected Work…</p>}
        </section> : answerResult && !draftArtifactInUrl && !worldMode && !replayWorkId && answerWorkDetails !== activeWorkId ? <AnswerCanvas key={activeWorkId} result={answerResult}
          onInspectWork={() => setAnswerWorkDetails(activeWorkId)}
          onDownloadBrief={activeWorkId ? () => centropyDownload(`works/${activeWorkId}`, "finnor-valuation-diligence-brief.md", { export: "valuation-brief" }) : undefined} /> : <>
        {answerResult && !draftArtifactInUrl && answerWorkDetails === activeWorkId && !worldMode ? <button type="button" className="ct-answer__work-link" onClick={() => setAnswerWorkDetails(null)}>Back to answer</button> : null}
        {ready && !auth.roleLoading && !draftArtifactInUrl && !replayWorkId && activeWorkId && canvasSources.work.status === "ready"
          && !canvasSources.work.error && canvasSources.work.data?.work.id === activeWorkId
          && canvasSources.work.data.read?.complete === true
          ? <Suspense fallback={<p role="status">Opening organization transformation programme…</p>}>
            <OrganizationTransformationPanel key={`organization:${mutationScopeKey}:${activeWorkId}`} workId={activeWorkId}
              onChanged={() => { setRefreshToken(value => value + 1); setCanvasRefresh(value => value + 1) }} />
          </Suspense> : null}
        {!worldMode && !draftArtifactInUrl && canvasRoot && focusedObject && canvasSources.projection.data && canvasSources.projection.status !== "error"
          ? <LiveInstitutionalControl root={canvasRoot} focus={focusedObject} workId={activeWorkId} onChanged={() => setCanvasRefresh(value => value + 1)} /> : null}
        {worldMode ? <WorldExplorer key={`${auth.session.user.id}:${auth.session.access_token}`} root={canvasRoot} projection={canvasSources.projection.data} projectionStatus={canvasSources.projection.status} projectionError={canvasSources.projection.error} initialObject={routeSelectedObject} workId={activeWorkId} onSelectRoot={selectWorldRoot} onSelectObject={selectWorldObject} onAsk={askAboutWorldNode} onRefresh={() => setCanvasRefresh((value) => value + 1)} />
          : threadId ? replayWorkId ? <CausalReplayPanel workId={replayWorkId} onClose={() => selectReplayWorkId(null)} /> : canvasDocument ? <CanvasDocument key={threadId} onSelectProgramWork={(workId) => {invalidateSelection();setResponseWork({threadId,workId});setRefreshToken(value=>value+1);setCanvasRefresh(value=>value+1)}} document={canvasDocument} root={canvasRoot} sourceErrors={canvasErrors} refreshing={canvasLoading} onRefresh={() => setCanvasRefresh((value) => value + 1)} onRefreshUnderwriting={() => setUnderwritingRefresh((value) => value + 1)} work={canvasWork} selectedWorkId={activeWorkId} workReadStatus={canvasSources.work.status} underwriting={canvasSources.underwriting.data} underwritingReady={canvasSources.underwriting.status === "ready"} ic={canvasSources.ic.data} icReady={canvasSources.ic.status === "ready"} onSelectIcCase={selectIcCase} onOpenReplay={selectReplayWorkId} onInspectEntity={(id) => { const node = canvasSources.projection.data?.nodes.find((item) => `${item.ref.type}:${item.ref.id}` === id); if (node && canvasRoot) { invalidateSelection(); setFocusedObject(node.ref); router.push(worldHref(canvasRoot, node.ref)) } }} /> : investigation.status === "loading" || canvasLoading ? <p className="ct-canvas__loading" role="status">Assembling Canvas from persisted records…</p> : <div className="ct-canvas__invalid" role="alert"><h2>Canvas unavailable</h2><p>The typed document could not be composed from the current source records.</p><button type="button" onClick={() => setCanvasRefresh((value) => value + 1)}>Retry from sources</button></div>
          : draftArtifactInUrl ? <Suspense fallback={<p role="status">Reading the exact artifact draft…</p>}><StandaloneArtifactCanvas key={`${searchParams.get("artifactDocumentId")}:${searchParams.get("artifactVersionId")}`} documentId={searchParams.get("artifactDocumentId")!} initialVersionId={searchParams.get("artifactVersionId")!} onClose={() => { invalidateSelection(); const query = new URLSearchParams(routeQuery); for (const key of ["artifactMode", "artifactDocumentId", "artifactVersionId", "artifactWorkId"]) query.delete(key); router.replace(`${pathname}${query.size ? `?${query}` : ""}`, { scroll: false }) }} onVersionChange={(id) => { if (!UUID.test(id)) return; invalidateSelection(); const query = new URLSearchParams(routeQuery); query.set("artifactVersionId", id); router.replace(`${pathname}?${query}`, { scroll: false }) }} /></Suspense>
          : <HomeCanvas recent={recentVisible} recentError={recentError} recentLoading={recentLoading} onOpenInvestigation={openInvestigation} />}
        </>}
      </main>
    </div>
    {settingsOpen ? <Suspense fallback={<p role="status">Opening Settings…</p>}><SettingsDialog onClose={() => setSettingsOpen(false)} onChanged={() => { setCanvasRefresh((value) => value + 1); setRefreshToken((value) => value + 1) }} /></Suspense> : null}

    <dialog className="ct-investigations" ref={drawer} aria-label="Recent Investigations"><header><div><span className="ct-eyebrow">CONTINUE WORK</span><h2>Investigations</h2></div><button type="button" onClick={() => drawer.current?.close()} aria-label="Close Investigations">×</button></header><button type="button" className="ct-investigations__new" onClick={() => { invalidateSelection(); drawer.current?.close(); setThreadId(null); router.push("/centropy") }}><Plus size={17} aria-hidden /> New Investigation</button>{recentLoading ? <p role="status">Loading your Investigations…</p> : recentError ? <p role="alert">{recentError}</p> : null}<ol>{recentVisible.map((item) => <li key={item.id}><button type="button" onClick={() => openInvestigation(item.id)}><strong>{item.title || "Untitled Investigation"}</strong><span>{item.activeWorkId ? "Active Work · " : ""}{formatDate(item.lastActivityAt)}</span></button></li>)}</ol>{recentNextCursor && recentOwnerId === auth.session.user.id ? <button type="button" className="ct-investigations__more" onClick={() => void loadOlderRecent()} disabled={recentOlderLoading}>{recentOlderLoading ? "Loading older Investigations…" : "Load older Investigations"}</button> : null}{recentOlderError ? <p role="alert">{recentOlderError} <button type="button" onClick={() => void loadOlderRecent()}>Retry</button></p> : null}</dialog>
  </div>
}
