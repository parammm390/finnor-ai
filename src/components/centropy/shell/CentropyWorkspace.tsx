"use client"

import Link from "next/link"
import { asksForDeals, dealQuestion, musicSearchTerm, workspaceHelp } from "../../../../finnor-os/packages/shared-types/src/workspace-questions"
import { DealPicker } from "../bots/DealPicker"
import { IcParticipantWorkspace } from "../canvas/IcParticipantWorkspace"
import { useBrowserPreferences } from "../controls/browser-preferences"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { ArrowDown, ArrowRight, Code2, FileSearch, Globe2, LockKeyhole, PanelsTopLeft, Plus } from "lucide-react"
import { useCentropyAuth } from "@/components/centropy/lib/centropy-auth"
import { usePrivateRequestScope } from "@/components/centropy/lib/use-private-request-scope"
import { centropyDownload, centropyGet, centropyPost, CentropyApiError } from "@/components/centropy/lib/api"
import { readPeOperatingContext } from "@/components/centropy/pe/context-routing"
import { isPeWorldRootRef, type CompanyBrainNode, type CompanyBrainObjectRef, type PeWorldRootRef } from "@/components/centropy/pe/contracts"
import { InstructionTraceRuntime, type InstructionTraceSnapshot } from "../runtime/instruction-events"
import { presenceFromRuntime } from "../runtime/presence-state"
import type { CanvasSourceError } from "../canvas/CanvasDocument"
import { publicSearchPreview } from "../thread/public-search-intent"
import { readResearch, WebResearchResults } from "../thread/WebResearchResults"
import { readAnswerResult } from "../canvas/answer-result"
import { composeCanvasDocument, matchesCommitteeBasis } from "../canvas/canvas-compose"
import { canReadCanvas, completedInstructionForWork, failedModelReply, confirmedDeal, currentWait, investigationProgress, isAssignmentBlock, objectiveBlockForDisplay, watchAdmission } from "../canvas/investigation-progress"
import { useCanvasSources } from "../canvas/use-canvas-sources"
import { canonicalWorldFocus, operatingSelection } from "../world/world-context"
import { createInvestigation, loadInvestigation } from "../thread/thread-api"
import { useInvestigation } from "../thread/use-investigation"
import { useInvestigationDirectory } from "../thread/use-investigation-directory"
import { useThreadViewport, type ReadingPosition } from "../thread/use-thread-viewport"
import { Composer, EMPTY_DRAFT, type ConversationDraft } from "../thread/Composer"
import type { ConversationThreadSummary } from "../thread/thread-contract"
import { readStoredModelSelection, writeStoredModelSelection, type ModelSelection } from "../thread/model-catalog"
import { ExecutionObject, inFlightStopId, readExecution } from "../thread/ExecutionObject"
import { AssistantReplyText, useReplyArrival } from "../thread/AgentMotion"
import type { PromptRunStatus } from "../thread/PromptBoxMotion"
import { ObjectiveControl } from "../thread/ObjectiveControl"
import { VerifiedIcOutcome } from "../thread/VerifiedIcOutcome"
import { VerifiedUnderwritingOutcome } from "../thread/VerifiedUnderwritingOutcome"
import { CentropyPresence } from "./CentropyPresence"
import { BotDirectory, BotShelf, botTint, useBotAppearance } from "../bots/BotDirectory"
import { BotConversationSwitcher } from "../bots/BotConversationSwitcher"
import { ThreadCanvasDivider } from "./ThreadCanvasDivider"
import { botHref, botProfiles, bots, type BotProfile } from "../bots/bot-profiles"
import { WorkspaceFrame, type WorkspaceView } from "./WorkspaceFrame"
import { userMessage } from "../lib/user-message"
import type { WorkspaceRenderers } from "./workspace-canvas-contract"
import { useWorkspaceDrafts, type SubmittedDraft } from "./workspace-drafts"
import { useWorkspaceControl, useWorkspaceInteraction, useWorkspaceTargets, useWorkspaceThread } from "./workspace-interaction"
import { selectedReplayWorkId } from "./workspace-selection"
import "./centropy.css"
import "./workspace.css"
import "./investigation.css"

const PublicSearch = lazy(() => import("../thread/PublicSearch").then(module => ({ default: module.PublicSearch })))
const BrowserDesk = lazy(() => import("../thread/ResearchTools").then(module => ({ default: module.BrowserDesk })))
const PdfDesk = lazy(() => import("../thread/ResearchTools").then(module => ({ default: module.PdfDesk })))
const ComputeDesk = lazy(() => import("../thread/ComputeDesk").then(module => ({ default: module.ComputeDesk })))
const WorkRecovery = lazy(() => import("../thread/WorkRecovery").then((module) => ({ default: module.WorkRecovery })))
const PendingEffects = lazy(() => import("../thread/PendingEffects").then((module) => ({ default: module.PendingEffects })))
const WorkforceAssignments = lazy(() => import("../thread/WorkforceAssignments").then((module) => ({ default: module.WorkforceAssignments })))
const OrganizationTransformationPanel = lazy(() => import("../canvas/OrganizationTransformationPanel").then((module) => ({ default: module.OrganizationTransformationPanel })))
const OutcomePacks = lazy(() => import("../thread/OutcomePacks").then((module) => ({ default: module.OutcomePacks })))
const LiveInstitutionalControl = lazy(() => import("../controls/LiveInstitutionalControl").then(module => ({ default: module.LiveInstitutionalControl })))
const SettingsDialog = lazy(() => import("../controls/SettingsDialog").then((module) => ({ default: module.SettingsDialog })))
const StandaloneArtifactCanvas = lazy(() => import("../canvas/ArtifactCanvas").then((module) => ({ default: module.ArtifactCanvas })))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

interface SubmissionResponse {
  instructionId: string
  threadId: string
  workId: string
  conversationOnly?: boolean
  watch?: { status: string; objectiveLoopId?: string; workId?: string }
  objective?: { objectiveLoopId: string; state: string }
  projectionWarnings?: Array<{ code: string; stage: string }>
}

interface PendingTurn { instructionId: string; threadId: string; text: string; failed: boolean }

function routeThreadId(pathname: string): string | null {
  const match = /^\/centropy\/investigations\/([^/]+)$/.exec(pathname)
  return match?.[1] && UUID.test(match[1]) ? match[1] : null
}

const subscribeHydration = () => () => {}
const hydratedSnapshot = () => true
const serverSnapshot = () => false

export function CentropyWorkspace({ renderers }: { renderers: WorkspaceRenderers }) {
  const scope = usePrivateRequestScope("centropy-workspace")
  const auth = useCentropyAuth()
  // A streamed page can hydrate after the parent has already resolved the login.
  const hydrated = useSyncExternalStore(subscribeHydration, hydratedSnapshot, serverSnapshot)
  if (!hydrated) return <div className="ct-auth-state" role="status">Restoring your private workspace…</div>
  if (auth.session && auth.role === "owner" && !scope.available)
    return <div className="ct-auth-state" data-private-workspace-state="unavailable" role="status">Offline or hidden view. Private workspace content is cleared. Reconnecting requires fresh authorized reads.</div>
  return <CentropyWorkspaceContent key={scope.key} renderers={renderers} />
}

interface DraftSend {
  scope: string
  submitted: ConversationDraft
  state: "sending" | "checking" | "failed" | "opening"
  destination?: string
}

// Only retire the exact submitted object. Even identical text typed again is
// a separate, unsent turn. Never replace a draft already held at the destination.
function acceptDraft(drafts: Map<string, ConversationDraft>, key: string, submitted: ConversationDraft, destination: string) {
  const current = drafts.get(key)
  if (!current) return drafts
  const next = new Map(drafts)
  if (current === submitted) next.delete(key)
  else if (key !== destination && !drafts.has(destination)) {
    next.set(destination, current)
    next.delete(key)
  }
  return next
}

function CentropyWorkspaceContent({ renderers }: { renderers: WorkspaceRenderers }) {
  const { drafts, setDrafts, draftOrigin, sent } = useWorkspaceDrafts()
  const { AnswerCanvas, CanvasDocument, CausalReplayPanel, HomeCanvas, WorldExplorer } = renderers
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
  const botsMode = pathname === "/centropy/bots"
  const requestedBot = bots.find(profile => profile.slug === searchParams.get("bot")) ?? null
  const draftBot = botsMode ? requestedBot : null
  const worldThreadId = worldMode && UUID.test(searchParams.get("threadId") ?? "") ? searchParams.get("threadId") : null
  const draftArtifactInUrl = searchParams.get("artifactMode") === "draft" && UUID.test(searchParams.get("artifactDocumentId") ?? "") && UUID.test(searchParams.get("artifactVersionId") ?? "")
  const requestedReplayWorkId = UUID.test(searchParams.get("replayWorkId") ?? "") ? searchParams.get("replayWorkId") : null
  const requestedBasisRunId = searchParams.get("icBasisRunId")
  const requestedBasisAsOf = searchParams.get("icBasisAsOf")
  const basisRequested = requestedBasisRunId !== null || requestedBasisAsOf !== null
  // URL identity wins during navigation. A render must never pair the previous
  // Investigation's cached Work or conversation with the next route.
  const threadId = fromRoute ?? worldThreadId
  const interaction = useWorkspaceInteraction()
  useWorkspaceThread(threadId)
  const view: WorkspaceView = worldMode ? "world" : botsMode ? "bots"
    : threadId || draftArtifactInUrl ? "investigation" : searchParams.get("view") === "work" ? "work" : "home"
  const selectionScope = threadId ?? draftBot?.packId ?? view
  const draftKey = threadId ?? (draftBot ? `bot:${draftBot.packId}` : "home")
  const [composerFocus, setComposerFocus] = useState<{ key: string; id: string } | null>(null)
  const browserSettings = useBrowserPreferences()
  const appearance = useBotAppearance(browserSettings.value.motion === "reduced",
    paused => browserSettings.update({ ...browserSettings.value, motion: paused ? "reduced" : "system" }))
  const routeQuery = searchParams.toString()
  const selectionKey = `${selectionScope}|${routeQuery}`
  const routeClearsContext = searchParams.get("context") === "none"
  const noticeScope = selectionScope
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
  const readingPositions = useRef(new Map<string, ReadingPosition>())
  const readSequence = useCallback((id: string) => {
    const position = readingPositions.current.get(id)
    return position?.kind === "turn" ? position.sequence : undefined
  }, [])
  const { key: mutationScopeKey, isCurrent: mutationIsCurrent, invalidate: invalidateSelection } =
    usePrivateRequestScope(`centropy-selection:${pathname}?${routeQuery}|${threadId ?? "home"}`)
  const [draftSend, setDraftSend] = useState<DraftSend | null>(null)
  const sending = draftSend?.scope === mutationScopeKey ? draftSend : null
  // Start the authenticated read at acceptance, in parallel with navigation.
  // The browser URL still owns visibility. Never render POST text in place of
  // a rehydrated answer or carry a read into a different thread or login.
  const threadRead = useInvestigation(threadId ?? sending?.destination ?? null, ready, refreshToken, readSequence, requestedWorkId)
  const investigation = threadId ? threadRead : { ...threadRead, loaded: null }
  const directory = useInvestigationDirectory(ready)
  const [openingThread, setOpeningThread] = useState<ConversationThreadSummary | null>(null)
  const threadSummary = investigation.loaded?.thread ?? (investigation.status === "loading"
    ? directory.threads.find(thread => thread.id === threadId) ?? (openingThread?.id === threadId ? openingThread : undefined)
    : undefined)
  const botPackId = threadSummary?.botPackId
  const threadBot = botPackId ? botProfiles[botPackId] : null
  const [answerWorkDetails, setAnswerWorkDetails] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [aiCapacityDisabled, setAiCapacityDisabled] = useState<boolean | null>(null)
  const [modelTransport, setModelTransport] = useState<string>()
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void fetch("/api/centropy/health", { cache: "no-store", signal: controller.signal })
        .then(response => response.ok ? response.json() : null)
        .then(status => {
          if (status && !controller.signal.aborted) {
            setAiCapacityDisabled(status.aiCapacity === "disabled")
            setModelTransport(status.modelTransport)
          }
        })
        .catch(() => undefined)
    })
    return () => controller.abort()
  }, [ready])
  const [stopping, setStopping] = useState(false)
  const [pending, setPending] = useState<PendingTurn | null>(null)
  const [submittedInstruction, setSubmittedInstruction] = useState<{ threadId: string; instructionId: string; notice: string | null } | null>(null)
  const [submissionError, setSubmissionError] = useState<{ scope: string; message: string } | null>(null)
  const [controlNotice, setControlNotice] = useState<{ scope: string; message: string } | null>(null)
  const pendingRedirect = useRef<{ workId: string; text: string; channel: string; id: string; revision: number } | null>(null)
  const [redirectScope, setRedirectScope] = useState<string | null>(null)
  const [voiceListening, setVoiceListening] = useState(false)
  const [openTool, setOpenTool] = useState<"search" | "python" | "browser" | "pdf" | null>(null)
  const [browserOpened, setBrowserOpened] = useState(false)
  const [pdfOpened, setPdfOpened] = useState(false)
  const [computeOpened, setComputeOpened] = useState(false)
  const [searchOpened, setSearchOpened] = useState(false)
  const [searchReview, setSearchReview] = useState<{ scope: string; text: string } | null>(null)
  const [storedModelSelection, setModelSelection] = useWorkspaceControl("modelSelection")
  const modelSelection = storedModelSelection ?? "auto"
  useEffect(() => {
    if (storedModelSelection === null) setModelSelection(readStoredModelSelection())
  }, [storedModelSelection, setModelSelection])
  function selectModel(next: ModelSelection) {
    setModelSelection(next)
    writeStoredModelSelection(next)
  }
  const [assignmentsOpen, setAssignmentsOpen] = useState(false)
  const [workDetails, setWorkDetails] = useState<{ key: string; open: boolean } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsArea, setSettingsArea] = useState("preferences")
  const [dealPickerKey, setDealPickerKey] = useState<string | null>(null)
  const [expandedThread, setExpandedThread] = useState<string | null>(null)
  function showSettings(area: string) {
    setSettingsArea(area)
    setSettingsOpen(true)
  }
  const [density, setDensity] = useState<"comfortable" | "compact">("comfortable")
  const [responseWork, setResponseWork] = useState<{ threadId: string; workId: string } | null>(null)
  const redirecting = redirectScope === mutationScopeKey
  const editingKey = sending?.destination ?? draftKey
  const storedDraft = drafts.get(editingKey) ?? EMPTY_DRAFT
  const hiddenDraft = sending && sending.state !== "failed" ? sending.submitted : null
  const draft = storedDraft === hiddenDraft ? EMPTY_DRAFT : storedDraft
  const awaitingSend = busy || sending?.state === "checking" || sending?.state === "opening"

  const acceptSend = useCallback((source: string, submitted: ConversationDraft, destination: string) => {
    setDrafts(previous => acceptDraft(previous, source, submitted, destination))
    if (destination === source) {
      setDraftSend(null)
      return
    }
    // Continue editing the destination through the router transition.
    setDraftSend({ scope: mutationScopeKey, submitted, state: "opening", destination })
    if (document.activeElement?.id === "centropy-instruction") {
      setComposerFocus({ key: destination, id: crypto.randomUUID() })
    }
  }, [mutationScopeKey, setDrafts])
  const [trace, setTrace] = useState<{ scope: string; snapshot: InstructionTraceSnapshot } | null>(null)
  const traceRuntime = useRef<InstructionTraceRuntime | null>(null)
  const stopTrace = useCallback(() => {
    const runtime = traceRuntime.current
    traceRuntime.current = null
    runtime?.stop()
  }, [])
  const [mobilePane, setMobilePane] = useState<"thread" | "canvas">(worldMode || draftArtifactInUrl || requestedReplayWorkId || basisRequested || (requestedWorkId && !reviewActionId) ? "canvas" : "thread")
  const [rootSelection, setRootSelection] = useState<{ key: string; value: PeWorldRootRef | null; explicit: boolean }>(() => ({ key: selectionKey, value: routeSelection.root, explicit: Boolean(routeSelection.root) || routeClearsContext }))
  const [objectSelection, setObjectSelection] = useState<{ key: string; value: CompanyBrainObjectRef | null }>(() => ({ key: selectionKey, value: worldMode ? routeSelection.selectedObject : null }))
  const explicitRoot = rootSelection.key === selectionKey ? rootSelection.value : routeSelection.root
  const focusedObject = objectSelection.key === selectionKey ? objectSelection.value : routeSelection.selectedObject
  const setExplicitRoot = (value: PeWorldRootRef | null) => setRootSelection({ key: selectionKey, value, explicit: true })
  const setFocusedObject = (value: CompanyBrainObjectRef | null) => setObjectSelection({ key: selectionKey, value })
  const [restoredBusinessRoot, setRestoredBusinessRoot] = useState<{ key: string; root: PeWorldRootRef | null } | null>(null)

  useEffect(() => {
    setDraftSend(null)
    setBusy(false); setStopping(false); setPending(null); setSubmissionError(null); setControlNotice(null)
    stopTrace(); setTrace(null)
  }, [mutationScopeKey, stopTrace])

  useEffect(() => {
    setMobilePane(worldMode || draftArtifactInUrl || requestedReplayWorkId || basisRequested || (requestedWorkId && !reviewActionId) ? "canvas" : "thread")
  }, [pathname, worldMode, draftArtifactInUrl, requestedReplayWorkId, basisRequested, requestedWorkId, reviewActionId])
  useEffect(() => {
    if (!ready) return
    let active = true
    void centropyGet<{ prefs: { density: string } }>("user-prefs").then((result) => {
      if (active && ["comfortable", "compact"].includes(result.prefs.density)) setDensity(result.prefs.density as "comfortable" | "compact")
    }).catch(() => undefined)
    return () => { active = false }
  }, [ready, refreshToken])

  useEffect(() => {
    setRootSelection({ key: selectionKey, value: routeSelection.root, explicit: Boolean(routeSelection.root) || routeClearsContext })
    setObjectSelection({ key: selectionKey, value: routeSelection.selectedObject })
  }, [selectionKey, routeSelection, routeClearsContext])

  useEffect(() => stopTrace, [stopTrace])

  const startTrace = useCallback((instructionId: string, awaitIntake = false) => {
    if (!mutationIsCurrent(mutationScopeKey) || traceRuntime.current?.instructionId === instructionId) return
    stopTrace()
    const runtime = new InstructionTraceRuntime(instructionId, snapshot => {
      if (mutationIsCurrent(mutationScopeKey)) setTrace({ scope: mutationScopeKey, snapshot })
    }, awaitIntake)
    traceRuntime.current = runtime
    runtime.start()
  }, [mutationIsCurrent, mutationScopeKey, stopTrace])

  const messages = useMemo(() => investigation.loaded?.messages ?? [], [investigation.loaded?.messages])
  const latestInstructionMessage = [...messages].reverse().find((message) => message.instructionId)
  const latestInstructionId = latestInstructionMessage?.instructionId ?? null
  const visiblePending = pending?.threadId === threadId ? pending : null
  const timeline = useThreadViewport({
    threadId,
    loaded: Boolean(investigation.loaded),
    firstTurn: messages[0]?.id,
    lastTurn: messages.at(-1)?.id,
    pendingId: visiblePending?.instructionId,
    positions: readingPositions,
  })
  const scopedTrace = trace?.scope === mutationScopeKey ? trace.snapshot : null
  const visibleTrace = scopedTrace && (
    (latestInstructionMessage?.workId && scopedTrace.instructionId === latestInstructionId) ||
    (responseWork?.threadId === threadId && responseWork?.workId === scopedTrace.lifecycle?.workId &&
      scopedTrace.instructionId === visiblePending?.instructionId)
  ) ? scopedTrace : null
  useEffect(() => {
    if (latestInstructionId && latestInstructionMessage?.workId && !visiblePending) startTrace(latestInstructionId)
  }, [latestInstructionId, latestInstructionMessage?.workId, visiblePending, startTrace])
  useEffect(() => {
    if (visiblePending && messages.some((message) => message.instructionId === visiblePending.instructionId && message.role === "user")) setPending(null)
  }, [messages, visiblePending])

  const failedReplyWork = failedModelReply(visibleTrace)
  const failedQuestion = failedReplyWork && latestInstructionMessage?.workId === failedReplyWork &&
    latestInstructionMessage.role === "user" && latestInstructionMessage.instructionId === visibleTrace?.instructionId
    ? latestInstructionMessage.originalText : null
  const selectedWorkId = requestedWorkId && investigation.loaded?.selectedWorkId === requestedWorkId ? requestedWorkId : null
  const activeWorkId = requestedWorkId ? selectedWorkId
    : responseWork?.threadId === threadId ? responseWork.workId
    : investigation.loaded?.thread.activeWorkId ?? (worldMode && routeSelection.workId && UUID.test(routeSelection.workId) ? routeSelection.workId : null)
  // Restored replay must belong to this Investigation's selected canonical Work.
  const replayWorkId = selectedReplayWorkId(requestedReplayWorkId, activeWorkId, threadId, replayWork)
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
  const workIdentityKnown = !threadId || responseWork?.threadId === threadId || investigation.loaded?.thread.id === threadId
  const rootIdentityKnown = rootSelection.key === selectionKey && rootSelection.explicit
    || routeClearsContext || (activeWorkId ? restoredBusinessRoot?.key === workScopeKey : workIdentityKnown)
  useWorkspaceTargets(workIdentityKnown ? activeWorkId : undefined,
    rootIdentityKnown ? canvasRoot ? `${canvasRoot.entityType}:${canvasRoot.entityId}` : null : undefined)
  const routeSelectedObject = routeSelection.selectedObject
  const selectedIcCaseId = UUID.test(searchParams.get("icCaseId") ?? "") ? searchParams.get("icCaseId") : null
  const completedWorkInstructionId = completedInstructionForWork(visibleTrace, activeWorkId)
  const basisIntent = useMemo(() => basisRequested ? {
    caseId: selectedIcCaseId,
    runId: UUID.test(requestedBasisRunId ?? "") ? requestedBasisRunId : null,
    asOf: requestedBasisAsOf && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/.test(requestedBasisAsOf) && Number.isFinite(Date.parse(requestedBasisAsOf)) ? requestedBasisAsOf : null,
  } : null, [basisRequested, selectedIcCaseId, requestedBasisRunId, requestedBasisAsOf])
  const icReadCut = basisIntent ? basisIntent.caseId && basisIntent.runId && basisIntent.asOf ? basisIntent.asOf : false : null
  const canvasReady = ready && canReadCanvas(threadId, investigation.loaded?.thread.id, Boolean(canvasRoot), worldMode)
  const canvasSources = useCanvasSources(activeWorkId, canvasRoot, canvasReady, canvasRefresh + refreshToken, underwritingRefresh, selectedIcCaseId, icReadCut, completedWorkInstructionId)
  const canvasIc = basisIntent && !matchesCommitteeBasis(canvasSources.ic.data, basisIntent) ? null : canvasSources.ic.data
  let basisHref: string | null = null
  if (canvasIc?.case.primaryUnderwritingRunId && canvasRoot?.entityType === "pe_deal" && canvasSources.ic.status === "ready") {
    const query = new URLSearchParams(routeQuery)
    query.set("root", JSON.stringify(canvasRoot))
    for (const key of ["context", "replayWorkId", "artifactMode", "artifactDocumentId", "artifactVersionId"]) query.delete(key)
    query.set("icCaseId", canvasIc.case.id)
    query.set("icBasisRunId", canvasIc.case.primaryUnderwritingRunId)
    query.set("icBasisAsOf", canvasIc.asOf)
    basisHref = `${pathname}?${query}`
  }
  // The source hook retains same-scope reads while refreshing and clears them
  // on hard refusal or identity change. Composition and instrument mounting
  // must consume the same fenced Work, including during a retryable refresh.
  const canvasWork = canvasSources.work.data?.work.id === activeWorkId ? canvasSources.work.data : null
  const waiting = currentWait(canvasWork)
  const clarifiedDeal = confirmedDeal(canvasWork)
  const activeObjectiveId = canvasSources.work.data?.work.id === activeWorkId
    ? canvasSources.work.data.objectiveLoop?.id ?? null
    : investigation.loaded?.thread.activeWorkId === activeWorkId ? investigation.loaded.thread.activeObjectiveLoopId : null
  useEffect(() => {
    const work = canvasSources.work
    if (!activeWorkId || work.status !== "ready" || work.data?.work.id !== activeWorkId || work.data.read?.complete === false) return
    const snapshot = work.data.inputs?.at(-1)?.contextSnapshot
    const candidate = snapshot && typeof snapshot === "object" && "businessRoot" in snapshot ? snapshot.businessRoot : null
    const root = isPeWorldRootRef(candidate) ? candidate : confirmedDeal(work.data) ?? selectedRootFromThread
    setRestoredBusinessRoot(previous => previous?.key === workScopeKey && previous.root?.entityType === root?.entityType && previous.root?.entityId === root?.entityId
      ? previous : { key: workScopeKey, root })
  }, [activeWorkId, canvasSources.work, selectedRootFromThread, workScopeKey])
  const directoryDeal = activeWorkId && threadId
    ? directory.threads.find(thread => thread.id === threadId && thread.activeWorkId === activeWorkId)?.activeDeal : undefined
  const contextLabel = canvasRoot ? canvasSources.projection.data?.nodes.find((item) => item.ref.type === canvasRoot.entityType && item.ref.id === canvasRoot.entityId)?.label
    ?? (canvasRoot.entityType === "pe_deal" && directoryDeal?.id === canvasRoot.entityId && !canvasSources.projection.error ? directoryDeal.label : undefined)
    ?? `${({pe_strategy:"Strategy",pe_opportunity:"Opportunity",pe_deal:"Deal",pe_fund:"Fund",pe_vehicle:"Vehicle",external_organization:"Company",pe_portfolio_holding:"Holding"})[canvasRoot.entityType]} ${canvasRoot.entityId.slice(0, 8)}` : null
  const selectIcCase = (id: string) => {
    if (!UUID.test(id)) return
    const next = new URLSearchParams(searchParams.toString())
    next.set("icCaseId", id)
    next.delete("icBasisRunId")
    next.delete("icBasisAsOf")
    router.replace(`${pathname}?${next.toString()}`, { scroll: false })
    setMobilePane("canvas")
    setCanvasRefresh((value) => value + 1)
  }
  const canvasDocument = useMemo(() => {
    if (!investigation.loaded) return null
    try { return composeCanvasDocument({ thread: investigation.loaded.thread, work: canvasWork, projection: canvasSources.projection.data, underwriting: canvasSources.underwriting.data, ic: canvasIc, basisIntent, cutSignature: canvasSources.signature, builtAt: canvasSources.checkedAt }) }
    catch { return null }
  }, [investigation.loaded, canvasWork, canvasSources.projection.data, canvasSources.underwriting.data, canvasIc, basisIntent, canvasSources.signature, canvasSources.checkedAt])
  const answerResult = canvasSources.work.status === "ready" && canvasSources.work.data?.work.id === activeWorkId ? readAnswerResult(canvasSources.work.data) : null
  const research = useMemo(() => canvasSources.work.status === "ready" && canvasWork
    ? readResearch(canvasWork) : [], [canvasSources.work.status, canvasWork])
  const canvasErrors: CanvasSourceError[] = [
    ...(canvasSources.work.error ? [{ kind: "work" as const, message: canvasSources.work.error, retained: Boolean(canvasSources.work.data) }] : []),
    ...(canvasSources.projection.error ? [{ kind: "company_brain" as const, message: canvasSources.projection.error, retained: Boolean(canvasSources.projection.data) }] : []),
    ...(canvasSources.underwriting.error ? [{ kind: "underwriting" as const, message: canvasSources.underwriting.error, retained: Boolean(canvasSources.underwriting.data) }] : []),
    ...(canvasSources.ic.error ? [{ kind: "ic" as const, message: canvasSources.ic.error, retained: Boolean(canvasSources.ic.data) }] : []),
  ]
  const canvasLoading = canvasSources.refreshing
  const traceCanonicalWorkStatus = visibleTrace?.instructionId === latestInstructionId && latestInstructionMessage?.workId === canvasSources.work.data?.work.id
    ? canvasSources.work.data?.work.status ?? null : null
  const pendingActionSignature = canvasWork?.actions.filter((action) => ["pending", "needs_human_review", "blocked_integration_unavailable"].includes(action.status)).map((action) => `${action.id}:${action.status}`).join("|") ?? ""
  const progress = !worldMode && !draftArtifactInUrl && !replayWorkId && (threadId || busy)
    ? investigationProgress({
      submitting: busy,
      trace: visibleTrace?.lifecycle?.workId && activeWorkId && visibleTrace.lifecycle.workId !== activeWorkId ? null : visibleTrace,
      workStatus: visiblePending && !visiblePending.failed && visiblePending.instructionId !== latestInstructionId && !responseWork ? null : canvasWork?.work.status ?? null,
      hasPendingReview: Boolean(pendingActionSignature),
      waiting,
      blockedReason: objectiveBlockForDisplay(canvasWork?.objectiveLoop?.reason ?? null, canvasWork?.objectiveSteps ?? []).detail,
    }) : null
  const detailsKey = `${auth.session?.user.id ?? "signed-out"}:${threadId ?? "home"}:${visiblePending?.instructionId ?? latestInstructionId ?? "none"}:${activeWorkId ?? "none"}:${selectedIcCaseId ?? "none"}`
  const pendingCommitteePreparation = !basisRequested && !canvasSources.gap && canvasIc &&
    canvasDocument?.blocks.some(block => block.type === "ic_governance") &&
    canvasWork?.actions.some(({ actionType, status, payload }) => actionType === "begin_ic_preparation" &&
      status === "pending" && payload && typeof payload === "object" && "icCaseId" in payload && payload.icCaseId === canvasIc.case.id)
  // An explicit case link must expose its governance controls even if another
  // action is pending. Opening details never grants access to a different case.
  const selectedCommittee = selectedIcCaseId && canvasIc?.case.id === selectedIcCaseId &&
    canvasSources.ic.status === "ready" && canvasDocument?.blocks.some(block => block.type === "ic_governance")
  const workDetailsOpen = workDetails?.key === detailsKey ? workDetails.open : Boolean(selectedCommittee || pendingCommitteePreparation)
  const compactWork = Boolean(progress && !answerResult && !workDetailsOpen)
  const objectiveNeedsInput = ["awaiting_approval", "blocked", "failed"].includes(canvasWork?.objectiveLoop?.state ?? "")
  const presenceState = presenceFromRuntime({ voiceListening, submitting: busy || Boolean(visiblePending), trace: threadId ? visibleTrace : null, workStatus: threadId ? traceCanonicalWorkStatus : null })

  function updateDraft(update: (previous: ConversationDraft) => ConversationDraft) {
    setDrafts(previous => {
      const stored = previous.get(editingKey)
      const current = stored === hiddenDraft ? EMPTY_DRAFT : stored ?? EMPTY_DRAFT
      const changed = update(current)
      if (changed === current) return previous
      const next = new Map(previous)
      if (changed.text) next.set(editingKey, changed)
      else next.delete(editingKey)
      return next
    })
  }

  function insertPrompt(text: string) {
    updateDraft(current => {
      if (current.text.includes(text)) return current
      return { ...current, text: [current.text.trimEnd(), text].filter(Boolean).join("\n\n") }
    })
    setComposerFocus({ key: draftKey, id: crypto.randomUUID() })
  }

  function botConversationOrigin() {
    if (!draftBot) return undefined
    const requestId = draftOrigin.current.get(draftKey) ?? crypto.randomUUID()
    draftOrigin.current.set(draftKey, requestId)
    return { packId: draftBot.packId, requestId }
  }

  const newestAssistant = messages.findLast(message => message.role === "assistant")
  const replyOnExistingThread = useReplyArrival(threadId, newestAssistant?.id ?? null, investigation.loaded?.thread.id === threadId)
  const submittedReply = newestAssistant && submittedInstruction?.threadId === threadId &&
    submittedInstruction.instructionId === newestAssistant.instructionId
  const arrivingReply = replyOnExistingThread ?? (submittedReply ? newestAssistant.id : null)
  useEffect(() => {
    if (!submittedReply || !submittedInstruction) return
    if (submittedInstruction.notice) setControlNotice({ scope: submittedInstruction.threadId, message: submittedInstruction.notice })
    setSubmittedInstruction(null)
  }, [submittedReply, submittedInstruction])
  const restoringTrace = !visiblePending && visibleTrace?.instructionId === latestInstructionId
  const execution = visibleTrace ? readExecution(visibleTrace, traceCanonicalWorkStatus, restoringTrace, traceCanonicalWorkStatus ? waiting?.title : undefined) : null
  const composerStopId = (busy ? inFlightStopId(scopedTrace, pending?.instructionId) : null)
    ?? (execution?.stopInComposer ? visibleTrace?.instructionId : null)
  const composerStop = composerStopId && !redirecting
    ? { requested: stopping, run: () => void stopInstruction(composerStopId) } : undefined
  const composerStatus: PromptRunStatus | null = stopping && execution?.status
    ? { ...execution.status, label: "Stopping instruction", tone: "active" }
    : execution?.status ?? (busy && !visibleTrace
      ? { id: "submitting", label: "Sending instruction", tone: "active" } : null)

  // A token can rotate after acceptance and before the POST returns. Reopen
  // only a matching turn read with the renewed credential. Never repeat a write
  // in an effect or move the user away from another selection.
  const [checkSend, setCheckSend] = useState(0)
  const refreshThread = threadRead.refresh
  const origin = `${pathname}?${routeQuery}`
  useEffect(() => {
    const attempt = sent.current.get(draftKey)
    if (!attempt || !ready || attempt.origin !== origin) return
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const valid = () => !closed && mutationIsCurrent(mutationScopeKey) && sent.current.get(draftKey) === attempt
    async function reconcile(saved: SubmittedDraft, count: number) {
      try {
        const latest = await loadInvestigation(saved.threadId)
        if (!valid()) return
        if (latest.messages.some(turn => turn.role === "user" && turn.instructionId === saved.instructionId && turn.originalText === saved.text)) {
          sent.current.delete(draftKey)
          setSubmissionError(null)
          setPending(null)
          draftOrigin.current.delete(draftKey)
          acceptSend(draftKey, saved.submitted, saved.threadId)
          if (threadId) {
            if (latest.thread.activeWorkId || latest.messages.some(turn => turn.instructionId === saved.instructionId && turn.workId)) {
              setRefreshToken(value => value + 1)
            } else void refreshThread()
          } else {
            const params = new URLSearchParams(routeQuery)
            params.delete("bot")
            router.replace(`/centropy/investigations/${saved.threadId}${params.size ? `?${params}` : ""}`)
          }
          return
        }
      } catch {
        // A failed recheck conveys no authority or evidence of acceptance.
      }
      if (!valid()) return
      if (count < 3) timer = setTimeout(() => void reconcile(saved, count + 1), 1000 * (count + 1))
      else {
        setDraftSend({ scope: mutationScopeKey, submitted: saved.submitted, state: "failed" })
        setSubmissionError({ scope: noticeScope, message: "I couldn’t confirm this send. Retry the unchanged question to check the same request." })
      }
    }
    setDraftSend({ scope: mutationScopeKey, submitted: attempt.submitted, state: "checking" })
    void reconcile(attempt, 0)
    return () => { closed = true; clearTimeout(timer) }
  }, [acceptSend, checkSend, draftKey, draftOrigin, mutationIsCurrent, mutationScopeKey, noticeScope, origin, ready, refreshThread, routeQuery, router, sent, setDrafts, threadId])

  async function submit(instruction: string, channel: "text" | "voice", selectedModel: ModelSelection = modelSelection, submitted = draft): Promise<boolean> {
    if (awaitingSend) return false
    if (!redirecting && dealQuestion(instruction) && canvasRoot?.entityType !== "pe_deal") {
      setDealPickerKey(selectionKey)
      return false
    }
    const current = () => mutationIsCurrent(mutationScopeKey)
    if (!current()) return false
    setBusy(true)
    setSubmissionError(null)
    setControlNotice(null)
    setDraftSend({ scope: mutationScopeKey, submitted, state: "sending" })
    const selection = operatingSelection(canvasRoot, focusedObject)
    const target = JSON.stringify([origin, selection])
    const previous = sent.current.get(draftKey)
    const retry = !redirecting && previous?.text === instruction && previous.selection === target && previous.channel === channel ? previous : null
    const instructionId = retry?.instructionId ?? crypto.randomUUID()
    let currentThreadId = retry?.threadId ?? threadId
    let createdThread = Boolean(retry && !threadId)
    try {
      if (redirecting) {
        if (!activeWorkId || !activeObjectiveId) throw new Error("No durable Objective is selected for redirection")
        const revision = canvasWork?.objectiveLoop?.revision
        if (revision === undefined) throw new Error("Refresh the current Work before redirecting.")
        const prior = pendingRedirect.current
        const attempt = prior?.workId === activeWorkId && prior.text === instruction && prior.channel === channel
          ? prior : { workId: activeWorkId, text: instruction, channel, id: instructionId, revision }
        pendingRedirect.current = attempt
        const changed = await centropyPost<{ objective: { workId: string; state: string; revision: number; reason?: string } }>(
          `works/${activeWorkId}/objective`, { command: "redirect", objective: instruction, expectedRevision: attempt.revision,
            channel, instructionId: attempt.id, idempotencyKey: attempt.id })
        if (!current()) return false
        if (changed.objective?.workId !== activeWorkId) throw new Error("Objective redirect returned a different Work")
        pendingRedirect.current = null
        const keptPaused = canvasWork?.mandateProgress && changed.objective.state === "blocked"
        if (changed.objective.state === "blocked" && !keptPaused) throw new Error(changed.objective.reason ?? "The objective is still blocked.")
        acceptSend(draftKey, submitted, draftKey)
        setRedirectScope(null)
        setControlNotice({ scope: currentThreadId ?? noticeScope, message: keptPaused ? "Instructions recorded. This Work remains paused." : `Objective redirected in Work revision ${changed.objective.revision}. Its updated state is linked to this Investigation.` })
        setRefreshToken((value) => value + 1)
        setCanvasRefresh((value) => value + 1)
        return true
      }
      if (!currentThreadId) {
        const created = await createInvestigation(undefined, botConversationOrigin())
        if (!current()) return false
        currentThreadId = created.id
        createdThread = true
      }
      setPending({ instructionId, threadId: currentThreadId, text: instruction, failed: false })
      startTrace(instructionId, true)
      const contextRoot = canvasRoot
      const submission = retry ? { ...retry, submitted } : { submitted, threadId: currentThreadId, instructionId, origin, capturedAt: new Date().toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, text: instruction, channel, selection: target, model: selectedModel }
      sent.current.set(draftKey, submission)
      const response = await centropyPost<SubmissionResponse>("actions", {
        instruction, instructionId, idempotencyKey: instructionId, threadId: currentThreadId, channel,
        ...(submission.model !== "auto" ? { modelSelection: submission.model } : {}),
        activeContext: {
          version: 1, capturedAt: submission.capturedAt, source: channel,
          ...selection,
          timeContext: { timezone: submission.timezone },
          // Preserve an explicit empty selection for unscoped questions so the
          // validated context can be frozen on the Work input before planning.
          // The configured upstream currently accepts the legacy surface enum.
          excludedEntities: [], surface: { id: contextRoot ? "deals" : activeWorkId ? "work" : "home", spatialState: "canvas" }, filters: [],
        },
      })
      if (response.threadId !== currentThreadId || response.instructionId !== instructionId) throw new Error("The persisted response did not match this Investigation and instruction.")
      if (!current()) return false
      sent.current.delete(draftKey)
      acceptSend(draftKey, submitted, currentThreadId)
      if (createdThread) draftOrigin.current.delete(draftKey)
      void directory.refresh()
      setSubmittedInstruction({ threadId: currentThreadId, instructionId, notice: response.conversationOnly ? watchAdmission(response.watch) : null })
      if (!response.conversationOnly) {
        setResponseWork({ threadId: currentThreadId, workId: response.workId })
        if (requestedWorkId && response.workId !== requestedWorkId && fromRoute === currentThreadId) {
          const next = new URLSearchParams(searchParams.toString())
          for (const key of ["selectedWorkId", "reviewActionId", "replayWorkId", "artifactMode", "artifactDocumentId", "artifactVersionId", "artifactWorkId"]) next.delete(key)
          router.replace(`${pathname}${next.size ? `?${next}` : ""}`, { scroll: false })
        }
        startTrace(response.instructionId)
        if (response.projectionWarnings?.length) setSubmissionError({ scope: currentThreadId, message: "Work was accepted, but part of its conversation projection needs a refresh." })
        setRefreshToken((value) => value + 1)
      } else {
        stopTrace()
        setTrace(null)
        if (!createdThread) void refreshThread()
        if (response.projectionWarnings?.length) setSubmissionError({ scope: currentThreadId, message: "Refresh the conversation to check your saved reply." })
      }
      if (createdThread) selectCreatedThread(currentThreadId)
      return true
    } catch (cause) {
      if (!current()) return false
      const recoverableWork = cause instanceof CentropyApiError && cause.details && typeof cause.details === "object" && "workId" in cause.details
        ? String((cause.details as { workId: unknown }).workId) : null
      if (!recoverableWork && !redirecting && cause instanceof CentropyApiError && cause.status === 503 &&
        cause.details && typeof cause.details === "object" && "code" in cause.details && cause.details.code === "private_rewrite_unavailable" &&
        "instructionId" in cause.details && cause.details.instructionId === instructionId &&
        "threadId" in cause.details && cause.details.threadId === currentThreadId) {
        stopTrace()
        setTrace(null)
        setPending(null)
        setDraftSend({ scope: mutationScopeKey, submitted, state: "failed" })
        setSubmissionError({ scope: noticeScope, message: "The text model is unavailable. Retry the unchanged message for the same private request." })
        return false
      }
      if (recoverableWork && currentThreadId) {
        setResponseWork({ threadId: currentThreadId, workId: recoverableWork })
        startTrace(instructionId)
      }
      if (recoverableWork && currentThreadId && createdThread) {
        draftOrigin.current.delete(draftKey)
        void directory.refresh()
        selectCreatedThread(currentThreadId)
      }
      const definitivelyRejected = !recoverableWork && cause instanceof CentropyApiError && [400, 401, 403, 404, 422].includes(cause.status)
      if (redirecting && definitivelyRejected) pendingRedirect.current = null
      if (!redirecting && (recoverableWork || definitivelyRejected)) sent.current.delete(draftKey)
      if (recoverableWork && currentThreadId) acceptSend(draftKey, submitted, currentThreadId)
      else if (sent.current.get(draftKey)?.instructionId === instructionId) {
        setDraftSend({ scope: mutationScopeKey, submitted, state: "checking" })
        setCheckSend(value => value + 1)
      } else setDraftSend({ scope: mutationScopeKey, submitted, state: "failed" })
      if (definitivelyRejected) {
        stopTrace()
        setTrace(null)
        setPending(null)
      } else setPending((current) => current?.instructionId === instructionId ? { ...current, failed: true } : current)
      setSubmissionError({ scope: noticeScope, message: userMessage(cause, "Instruction submission failed") })
      if (activeWorkId || recoverableWork || redirecting || definitivelyRejected) setRefreshToken((value) => value + 1)
      throw cause
    } finally { if (current()) setBusy(false) }
  }

  function selectCreatedThread(id: string) {
    // Navigate only after the accepted action (or its retained recovery Work)
    // returns in the original selection. Creating a Thread alone cannot move it.
    const carried = new URLSearchParams()
    if (canvasRoot) carried.set("root", JSON.stringify(canvasRoot))
    if (focusedObject && canvasRoot) carried.set("object", JSON.stringify(focusedObject))
    router.replace(`/centropy/investigations/${id}${carried.size ? `?${carried.toString()}` : ""}`)
  }

  async function startOutcomePack(packId: "deal_to_verified_closing_readiness" | "deal_request_resolution" | "critical_deal_dependency_resolution" | "general_operator_objective", mode: "shadow" | "approval" | "autopilot", title: string, input: Record<string, unknown>): Promise<void> {
    if (aiCapacityDisabled !== false) throw new Error("AI availability must be confirmed before starting a mission")
    if (awaitingSend) throw new Error("Another instruction is still being submitted")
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
        const created = await createInvestigation(title, botConversationOrigin())
        if (!current()) return
        currentThreadId = created.id
        createdThread = true
      }
      setPending({ instructionId, threadId: currentThreadId, text: `Start ${title} for this Deal in ${mode} mode.`, failed: false })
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
      startTrace(response.outcomePack.instructionId)
      if (response.projectionWarnings?.length) {
        if (response.projectionWarnings.some((warning) => warning.stage === "conversation turn")) setPending(null)
        setSubmissionError({ scope: currentThreadId, message: "Work started, but some Investigation links need a refresh. Inspect the Work record before continuing." })
      }
      setRefreshToken((value) => value + 1)
      setCanvasRefresh((value) => value + 1)
      if (createdThread) draftOrigin.current.delete(draftKey)
      void directory.refresh()
      if (createdThread) selectCreatedThread(currentThreadId)
    } catch (cause) {
      if (!current()) return
      const recoverableWork = cause instanceof CentropyApiError && cause.details && typeof cause.details === "object" && "workId" in cause.details
        ? String((cause.details as { workId: unknown }).workId) : null
      if (recoverableWork && currentThreadId) {
        setResponseWork({ threadId: currentThreadId, workId: recoverableWork })
        startTrace(instructionId)
      }
      if (recoverableWork && currentThreadId && createdThread) {
        draftOrigin.current.delete(draftKey)
        void directory.refresh()
        selectCreatedThread(currentThreadId)
      }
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

  async function stopInstruction(instructionId = visibleTrace?.instructionId) {
    if (!instructionId || scopedTrace?.instructionId !== instructionId || scopedTrace.terminal || stopping) return
    const current = () => mutationIsCurrent(mutationScopeKey)
    setStopping(true)
    setSubmissionError(null)
    try { await centropyPost(`instructions/${instructionId}/cancel`, {}); if (current()) setRefreshToken((value) => value + 1) }
    catch (cause) { if (current()) setSubmissionError({ scope: noticeScope, message: userMessage(cause, "The instruction could not be stopped") }) }
    finally { if (current()) setStopping(false) }
  }

  function openInvestigation(id: string, summary?: ConversationThreadSummary) {
    if (id === fromRoute && !routeQuery) {
      setMobilePane("thread")
      return
    }
    timeline.remember()
    setOpeningThread(summary?.id === id ? summary : null)
    invalidateSelection()
    stopTrace()
    setTrace(null)
    setPending(null)
    setResponseWork(null)
    setExplicitRoot(null)
    setFocusedObject(null)
    setRedirectScope(null)
    setReplayWorkId(null)
    setMobilePane("thread")
    router.push(`/centropy/investigations/${id}`)
  }

  function focusCurrentComposer() {
    setMobilePane("thread")
    setComposerFocus({ key: draftKey, id: crypto.randomUUID() })
  }

  function startInvestigation() {
    if (view === "home" && !routeQuery) {
      setComposerFocus({ key: draftKey, id: crypto.randomUUID() })
      return
    }
    invalidateSelection()
    setMobilePane("thread")
    setComposerFocus({ key: "home", id: crypto.randomUUID() })
    router.push("/centropy")
  }

  function botHrefWithRoot(profile: BotProfile) {
    if (!canvasRoot) return botHref(profile)
    const { entityType, entityId } = canvasRoot
    return `${botHref(profile)}&root=${encodeURIComponent(JSON.stringify({ entityType, entityId }))}`
  }

  function chooseDeal(root: PeWorldRootRef) {
    if (dealPickerKey !== selectionKey || root.entityType !== "pe_deal") return
    // Keep the modal in front of the composer until the router commits the
    // new selection. Otherwise an immediate Enter can start a send under
    // the previous URL, whose response must be discarded after navigation.
    invalidateSelection()
    const next = new URLSearchParams(routeQuery)
    for (const field of ["object", "context", "icCaseId", "icBasisRunId", "icBasisAsOf", "replayWorkId"]) next.delete(field)
    next.set("root", JSON.stringify(root))
    if (next.toString() === routeQuery) setDealPickerKey(null)
    else router.replace(`${pathname}?${next}`, { scroll: false })
    focusCurrentComposer()
  }

  function openWorld() {
    invalidateSelection()
    setMobilePane("canvas")
    const params = new URLSearchParams()
    if (threadId) params.set("threadId", threadId)
    if (draftBot) params.set("bot", draftBot.slug)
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
    if (requestedBot) params.set("bot", requestedBot.slug)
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
    insertPrompt(prompt ?? `Explain ${node.label} in this context. Show the sources, uncertainty, and consequences for the current objective.`)
    setMobilePane("thread")
  }

  if (auth.loading || auth.roleLoading && !auth.role) return <div className="ct-auth-state" role="status">Restoring your private workspace…</div>
  if (auth.authError || auth.roleError) return <div className="ct-auth-state"><LockKeyhole size={25} /><h1>Workspace unavailable</h1><p>{auth.authError ?? auth.roleError}</p><button type="button" onClick={auth.authError ? auth.retryAuth : auth.retryRole}>Retry</button><Link href="/centropy/login">Sign in again</Link>{auth.session ? <button type="button" onClick={() => void auth.signOut()}>Sign out</button> : null}</div>
  if (!auth.session) return <div className="ct-auth-state"><LockKeyhole size={25} /><h1>Your investment context stays private.</h1><p>Sign in to open your Investigations and verified work.</p><Link href="/centropy/login">Sign in <ArrowRight size={16} /></Link></div>
  if (auth.role !== "owner") return <IcParticipantWorkspace />

  const composeAvailable = !threadId || investigation.loaded?.thread.id === threadId
  const capacityNotice = aiCapacityDisabled ? <p className="ct-thread__notice" role="status">AI is unavailable. You can still browse your workspace and ask direct data questions.</p> : null
  const needsDeal = !redirecting && canvasRoot?.entityType !== "pe_deal" && dealQuestion(draft.text)
  const simpleThread = Boolean(threadId && !requestedWorkId && !worldMode && !draftArtifactInUrl && !basisRequested && !replayWorkId &&
    !canvasRoot && !focusedObject && !activeWorkId && !latestInstructionMessage?.workId)
  const threadOnly = simpleThread && expandedThread !== threadId && mobilePane === "thread"
  const review = searchReview?.scope === mutationScopeKey && searchReview.text === draft.text.trim() ? searchReview : null
  const composer = <div className="ct-compose-area">{capacityNotice}
    {ready && !redirecting && !replayWorkId && <div className="ct-compute">
      <div className="ct-tool-picker" role="group" aria-label="Run a tool">
        <button type="button" aria-expanded={openTool === "search"} onClick={() => {
          setSearchOpened(true)
          setOpenTool(current => current === "search" ? null : "search")
        }}><Globe2 size={14} aria-hidden="true" />Public research</button>
        <button type="button" aria-expanded={openTool === "python"} onClick={() => {
          setComputeOpened(true)
          setOpenTool(current => current === "python" ? null : "python")
        }}><Code2 size={14} aria-hidden="true" />Python sandbox</button>
        <button type="button" aria-expanded={openTool === "browser"} onClick={() => {
          setBrowserOpened(true)
          setOpenTool(current => current === "browser" ? null : "browser")
        }}><PanelsTopLeft size={14} aria-hidden="true" />Public browser</button>
        <button type="button" aria-expanded={openTool === "pdf"} onClick={() => {
          setPdfOpened(true)
          setOpenTool(current => current === "pdf" ? null : "pdf")
        }}><FileSearch size={14} aria-hidden="true" />Ask a PDF</button>
      </div>
      {browserOpened && <div hidden={openTool !== "browser"}>
        <Suspense fallback={<p role="status">Opening browser…</p>}><BrowserDesk /></Suspense>
      </div>}
      {pdfOpened && <div hidden={openTool !== "pdf"}>
        <Suspense fallback={<p role="status">Opening PDF research…</p>}><PdfDesk /></Suspense>
      </div>}
      {searchOpened && <div hidden={openTool !== "search"}>
        <Suspense fallback={<p role="status">Opening search…</p>}><PublicSearch
          review={review}
          onAccepted={text => {
            if (review?.text !== text || !mutationIsCurrent(mutationScopeKey)) return
            setSearchReview(null)
            updateDraft(current => current === draft ? EMPTY_DRAFT : current)
          }}
          onDelegate={review && !awaitingSend && !composerStop && !voiceListening ? () => {
            setSearchReview(null)
            setOpenTool(null)
            void submit(review.text, "text").catch(() => { /* The Investigation owns the failure notice. */ })
          } : undefined}
        /></Suspense>
      </div>}
      {computeOpened && <div hidden={openTool !== "python"}>
        <Suspense fallback={<p role="status">Opening sandbox…</p>}><ComputeDesk /></Suspense>
      </div>}
    </div>}
    {sending && sending.state !== "failed" && (!threadId || redirecting) ? <p className="ct-outgoing" data-pending="true">{sending.submitted.text}</p> : null}
    {sending?.state === "checking" ? <p role="status" className="ct-thread__notice">Checking whether your message arrived…</p> : null}
    {sending?.state === "failed" && sending.submitted !== draft ? <div className="ct-unsent">
      <p className="ct-outgoing">{sending.submitted.text}</p>
      <button type="button" disabled={!composeAvailable || awaitingSend || Boolean(composerStop) || voiceListening}
        onClick={() => {
          if (!draft.text) {
            updateDraft(() => sending.submitted)
            setDraftSend(null)
            setComposerFocus({ key: draftKey, id: crypto.randomUUID() })
            return
          }
          const request = sending.submitted
          void submit(request.text.trim(), request.channel, modelSelection, request).catch(() => { /* The scoped notice owns the failure. */ })
        }}>{draft.text ? "Retry earlier message" : "Restore message"}</button>
    </div> : null}
    {needsDeal ? <button type="button" className="ct-select-deal" onClick={() => setDealPickerKey(selectionKey)}>
      Choose a deal to check its records <ArrowRight size={15} /></button> : null}
    <Composer
    key={draftKey}
    draft={draft}
    onDraftChange={updateDraft}
    onSubmit={(instruction, channel, model) => {
      const preview = channel === "text" && ready && !redirecting && !replayWorkId && !canvasRoot && !focusedObject &&
        !activeWorkId && !requestedWorkId && !draftBot && !worldMode && !draftArtifactInUrl && !basisRequested &&
        publicSearchPreview(instruction)
      if (!preview) return submit(instruction, channel, model)
      setSearchReview({ scope: mutationScopeKey, text: preview })
      setSearchOpened(true)
      setOpenTool("search")
      return Promise.resolve(false)
    }}
    busy={awaitingSend}
    available={composeAvailable}
    modifiedEnter={browserSettings.value.send === "modified"}
    runStatus={composerStatus}
    stop={composeAvailable ? composerStop : undefined}
    contextLabel={focusedObject && canonicalWorldFocus(focusedObject) ? `${focusedObject.type.replaceAll("_", " ")} · ${focusedObject.id.slice(0, 8)}` : contextLabel}
    onClearContext={focusedObject || canvasRoot ? clearOperatingContext : undefined}
    redirecting={redirecting}
    onRedirectToggle={activeWorkId && activeObjectiveId ? () => setRedirectScope(redirecting ? null : mutationScopeKey) : undefined}
    focusRequest={composerFocus?.key === draftKey && mobilePane === "thread" ? composerFocus.id : undefined}
    prompt={draftBot || threadBot ? `Message ${(draftBot ?? threadBot)?.name}…` : undefined}
    onVoiceListeningChange={setVoiceListening}
    modelSelection={modelSelection}
    modelTransport={modelTransport}
    onModelSelectionChange={selectModel}
  /></div>
  const submissionNotice = submissionError?.scope === noticeScope
    ? <p className="ct-thread__notice ct-thread__notice--error" role="alert">{submissionError.message}</p> : null

  return <WorkspaceFrame preferences={browserSettings.value} view={view} density={density} mobilePane={mobilePane} onPaneChange={setMobilePane}
    directory={directory} threadId={threadId} email={auth.session.user.email} onNew={startInvestigation}
    appearance={appearance.appearance} drafts={drafts}
    onOpen={openInvestigation} onWorld={openWorld} onCanvas={openCanvas} onSettings={() => showSettings("preferences")} onSignOut={() => void auth.signOut()}>
    {view === "bots" ? <BotDirectory selected={draftBot} hrefFor={botHrefWithRoot} appearance={appearance} drafts={drafts} threads={directory.threads}
      onOpen={openInvestigation} onExample={() => { if (draftBot) insertPrompt(draftBot.example) }}
      onChooseDeal={() => setDealPickerKey(selectionKey)} hasDeal={canvasRoot?.entityType === "pe_deal"}
      composer={<>{composer}{submissionNotice}</>}
      mission={draftBot ? <Suspense fallback={<p role="status">Opening mission review…</p>}><OutcomePacks key={draftBot.packId}
        root={canvasRoot} run={null} onStart={aiCapacityDisabled === false ? startOutcomePack : undefined} preferredPack={draftBot.packId} /></Suspense> : null} />
      : view === "home" ? <main className="ct-home-stage" aria-label="Centropy Home">
        <div className="ct-home-stage__inner">
          <header className="ct-home-stage__intro"><CentropyPresence state={presenceState} size={42} animated={false} />
            <div><h1>What needs to move forward?</h1>
              <p>Ask about your workspace or give Centropy an objective.</p></div>
          </header>
          {composer}
          {submissionNotice}
          <BotShelf appearance={appearance} />
          <div className="ct-home-stage__links">
            <Link href="/centropy?view=work">Open Work and review queue <ArrowRight size={14} aria-hidden /></Link>
          </div>
        </div>
      </main>
      : <div className="ct-split" data-thread-only={threadOnly || undefined} style={threadBot ? botTint(appearance.appearance(threadBot)) : undefined} data-bot-thread={threadBot ? "true" : undefined}>
      {view !== "work" ? <section className="ct-thread" id="ct-workspace-thread" aria-label="CENTROPY conversation">
        <header className="ct-thread__header">
          <div className="ct-thread__title">
            {threadBot ? <BotConversationSwitcher profile={threadBot} appearance={appearance} activeThread={threadId}
              drafts={drafts} threads={directory.threads} hrefFor={botHrefWithRoot} onOpen={openInvestigation} />
              : <span className="ct-eyebrow">Investigation</span>}
            <h1>{threadSummary?.title || (threadId ? "Investigation" : "Start with an objective")}</h1>
          </div>
          <Link href={threadBot ? botHrefWithRoot(threadBot) : "/centropy"} aria-label={threadBot ? `New ${threadBot.name} conversation` : "New Investigation"}><Plus size={17} aria-hidden /></Link>
          {simpleThread ? <button className="ct-canvas-switch" type="button" aria-expanded={!threadOnly}
            onClick={() => setExpandedThread(threadOnly ? threadId : null)}>{threadOnly ? "Open Canvas" : "Hide Canvas"}</button> : null}
        </header>
        <div className="ct-thread__viewport">
          <div className="ct-thread__scroll" ref={timeline.viewport} onScroll={timeline.onScroll} tabIndex={-1}>
            <div className="ct-thread__body" ref={timeline.content}>
              {investigation.status === "loading" ? <div className="ct-thread-skeleton" role="status">
                <span className="ct-visually-hidden">Restoring conversation…</span>
                <div aria-hidden><i /><i /></div><div aria-hidden><i /><i /><i /></div>
              </div> : null}
              {investigation.error ? <p className="ct-thread__notice ct-thread__notice--error" role="alert">{investigation.error} <button type="button" onClick={() => void investigation.refresh()}>Retry</button></p> : null}
              {investigation.hasOlder ? <button className="ct-thread__older" type="button" onClick={() => { timeline.remember(); void investigation.loadOlder() }} disabled={investigation.olderLoading}>{investigation.olderLoading ? "Loading earlier turns…" : "Load earlier turns"}</button> : null}
              {investigation.olderError ? <p className="ct-thread__notice ct-thread__notice--error" role="alert">Earlier turns could not load: {investigation.olderError} <button type="button" onClick={() => void investigation.loadOlder()}>Retry earlier turns</button></p> : null}
              {!messages.length && !threadId ? <div className="ct-thread__welcome"><h2>What needs to move forward?</h2><p>Ask about a source or draft an objective for the selected context.</p></div> : null}
              {threadId && investigation.loaded && !messages.length && !visiblePending ? <p className="ct-thread__notice">No messages in this Investigation yet.</p> : null}
              <div key={threadId ?? "world"} className="ct-thread__history" data-ready={investigation.loaded ? "true" : undefined}>
                {messages.map((message, index) => {
                  const workId = message.role === "assistant" ? message.workId : null
                  const currentAnswer = workId && workId === activeWorkId && message.workInputId &&
                    message.workInputId === canvasWork?.inputs?.at(-1)?.id ? answerResult : null
                  const analysis = currentAnswer?.analysis
                  const previous = messages[index - 1]
                  const prompt = message.role === "assistant" && previous?.role === "user" && previous.instructionId === message.instructionId
                    ? previous.originalText : null
                  const question = prompt && !workId && workspaceHelp(prompt) === message.originalText ? prompt : null
                  const wrongDirectory = currentAnswer?.record?.intent === "party_lookup" && prompt && musicSearchTerm(prompt)
                  const music = wrongDirectory || (question && musicSearchTerm(question))
                  const blockedRead = prompt && workId && workId === activeWorkId && canvasWork?.work.status === "blocked"
                    && dealQuestion(prompt) && !redirecting && !draft.text.trim()
                  const referenceOnly = workId && message.outcomeRefs.length > 0
                    && message.originalText.startsWith(`Outcome recorded for Work ${workId} (input `)
                  const confirmed = message.role === "user" && clarifiedDeal && message.originalText === clarifiedDeal.entityId
                    && message.workInputId === canvasWork?.inputs?.at(-1)?.id
                  const reloadingDeal = message.role === "user" && message.workId === activeWorkId && !canvasWork
                    && directoryDeal && message.originalText === directoryDeal.id && !canvasSources.work.error
                  const text = reloadingDeal ? "Selected " + directoryDeal.label
                    : confirmed ? "Monitor " + (canvasRoot?.entityId === clarifiedDeal.entityId && contextLabel
                    ? contextLabel : "deal " + clarifiedDeal.entityId.slice(0, 8))
                    : analysis && answerResult
                    ? `${answerResult.title}. ${analysis.status === "checked" ? "The calculation and its inputs are ready on the Canvas." : "The missing inputs are listed on the Canvas."}`
                    : !referenceOnly ? message.originalText
                    : currentAnswer ? currentAnswer.text
                    : workId !== activeWorkId ? "Open this request to check its saved result."
                    : progress ? progress.detail
                    : canvasSources.work.error ? "I couldn’t verify this result. Retry the source read."
                    : !canvasWork ? "Checking the saved result…"
                    : canvasWork.work.status === "completed" && research.length > 0 && canvasWork.inputs?.[0]?.id === message.workInputId
                      ? "Research complete. The answer and sources are below."
                    : canvasWork.work.status === "completed" ? "Open the saved record to review this result."
                    : "Review the current status and next step."
                  return <article className="ct-turn" data-role={message.role} data-turn-id={message.id} data-turn-sequence={message.sequence} key={message.id}>
                    <div className="ct-turn__identity">
                      <span>{message.role === "user" ? "You" : threadBot?.name ?? "Centropy"}</span>
                      <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                    </div>
                    {message.role === "assistant" ? <AssistantReplyText text={text} arriving={arrivingReply === message.id} /> : <p>{text}</p>}
                    {question && asksForDeals(question) ? <button type="button" className="ct-turn__link" onClick={() => setDealPickerKey(selectionKey)}>Show available deals <ArrowRight size={13} /></button> : null}
                    {wrongDirectory && <p>This earlier search only checked the workspace directory. It did not find a recording.</p>}
                    {blockedRead && prompt && <button className="ct-turn__link" type="button" onClick={() => insertPrompt(prompt)}>
                      Ask again as a deal question <ArrowRight size={13} /></button>}
                    {music ? <a className="ct-turn__link" target="_blank" rel="noopener noreferrer" href={`https://www.youtube.com/results?search_query=${encodeURIComponent(music)}`}>Search YouTube for {music} ↗</a> : null}
                    {question && /\b(?:meet|meeting|appointment|calendar event)\??$/i.test(question.trim()) ? <button className="ct-turn__link" type="button" onClick={() => showSettings("connections")}>Review connections <ArrowRight size={13} /></button> : null}
                    {workId ? <button type="button" className="ct-turn__link" onClick={() => {
                      invalidateSelection()
                      setResponseWork(threadId ? { threadId, workId } : null)
                      setAnswerWorkDetails(null)
                      if (worldMode) openCanvas()
                      else setMobilePane("canvas")
                    }}>{compactWork && workId === activeWorkId ? "View progress" : "View result"} <ArrowRight size={13} aria-hidden /></button> : null}
                  </article>
                })}
              </div>
              {research.length > 0 && <WebResearchResults results={research} />}
              {!basisRequested && activeWorkId && canvasSources.work.data?.work.id === activeWorkId ? <VerifiedIcOutcome work={canvasSources.work.data} ic={canvasSources.ic.data} dealId={canvasRoot?.entityType === "pe_deal" ? canvasRoot.entityId : null} onOpenCanvas={() => setMobilePane("canvas")} /> : null}
              {activeWorkId && canvasSources.work.data?.work.id === activeWorkId ? <VerifiedUnderwritingOutcome work={canvasSources.work.data} underwriting={canvasSources.underwriting.data} dealId={canvasRoot?.entityType === "pe_deal" ? canvasRoot.entityId : null} onOpenCanvas={() => setMobilePane("canvas")} /> : null}
              {visiblePending && !messages.some((message) => message.instructionId === visiblePending.instructionId && message.role === "user") ? <article className="ct-turn" data-role="user" data-pending="true"><div className="ct-turn__identity"><span>YOU</span><span>{visiblePending.failed ? "Submission needs attention" : "Submitting"}</span></div><p>{visiblePending.text}</p></article> : null}
              {visibleTrace && !answerResult?.record ? <ExecutionObject trace={visibleTrace} stopping={stopping} onStop={() => void stopInstruction()} canonicalWorkStatus={traceCanonicalWorkStatus} wait={traceCanonicalWorkStatus ? waiting : null} restoringHistory={restoringTrace} stopInComposer={composeAvailable && Boolean(composerStop)} /> : null}
              {waiting?.document && activeWorkId && auth.role === "owner" ? <Link className="ct-turn__link"
                href={`/centropy/desk/work?workId=${activeWorkId}`}>Open decision brief <ArrowRight size={13} aria-hidden /></Link> : null}
              {failedQuestion && !redirecting && !awaitingSend && !voiceListening && !draft.text ? <button type="button"
                className="ct-turn__link" onClick={() => insertPrompt(failedQuestion)}>Edit question</button> : null}
              {!compactWork && !answerResult && (canvasRoot?.entityType === "pe_deal" || canvasSources.work.data?.outcomePack) ? <Suspense fallback={<p className="ct-thread__notice">Reading bounded missions…</p>}><OutcomePacks root={canvasRoot} run={canvasSources.work.data?.work.id === activeWorkId ? canvasSources.work.data.outcomePack : null} onStart={aiCapacityDisabled === false ? startOutcomePack : undefined} /></Suspense> : null}
              {activeWorkId && canvasSources.work.data?.work.id === activeWorkId && ["failed", "recovery"].includes(canvasSources.work.data.work.status) ? <Suspense fallback={<p className="ct-thread__notice">Reading Work recovery…</p>}><WorkRecovery key={activeWorkId} aggregate={canvasSources.work.data} current={canvasSources.work.status === "ready"} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /></Suspense> : null}
              {selectedWorkId && reviewActionId ? <Link className="ct-turn__link"
                href={`/centropy/desk/work?workId=${selectedWorkId}`}>Back to decision brief</Link> : null}
              {activeWorkId && canvasSources.work.data?.work.id === activeWorkId && pendingActionSignature ? <Suspense fallback={<p className="ct-thread__notice">Reading governed effects…</p>}><PendingEffects key={activeWorkId} initialReviewId={selectedWorkId ? reviewActionId : null} aggregate={canvasSources.work.data} current={canvasSources.work.status === "ready"} refreshKey={pendingActionSignature} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /></Suspense> : null}
              {activeWorkId && !answerResult ? <><button type="button" className="ct-workforce-toggle" aria-expanded={assignmentsOpen} onClick={() => setAssignmentsOpen((value) => !value)}>{assignmentsOpen ? "Close specialist assignments" : "Inspect specialist assignments"}</button>{assignmentsOpen ? <Suspense fallback={<p className="ct-thread__notice">Opening specialist assignments…</p>}><WorkforceAssignments key={activeWorkId} workId={activeWorkId} aggregate={canvasSources.work.data?.work.id === activeWorkId ? canvasSources.work.data : null} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /></Suspense> : null}</> : null}
              {activeWorkId && activeObjectiveId && (!compactWork || canvasWork?.mandateProgress || objectiveNeedsInput || redirecting) ? <ObjectiveControl key={activeWorkId} workId={activeWorkId} source={canvasSources.work} compact={compactWork} redirecting={redirecting} onRedirectToggle={() => setRedirectScope(redirecting ? null : mutationScopeKey)} onChanged={() => { setRefreshToken((value) => value + 1); setCanvasRefresh((value) => value + 1) }} /> : null}
              {controlNotice?.scope === noticeScope ? <p className="ct-thread__notice" role="status">{controlNotice.message}</p> : null}
              {submissionNotice}
            </div>
          </div>
          {timeline.showLatest ? <button type="button" className="ct-thread__latest" onClick={timeline.goToLatest}><ArrowDown size={14} aria-hidden /> Latest</button> : null}
        </div>
        {composer}
      </section> : null}

      {view !== "work" && !threadOnly ? <ThreadCanvasDivider /> : null}
      {!threadOnly ? <main className="ct-canvas" id="ct-workspace-canvas" aria-label={worldMode ? "WORLD explorer" : view === "work" ? "Work and review" : "Investigation Canvas"}>
        {worldMode && requestedBot && canvasRoot?.entityType === "pe_deal"
          ? <Link className="ct-workspace-action ct-world__bot-return" href={botHrefWithRoot(requestedBot)}>Use this deal with {requestedBot.name} <ArrowRight size={15} aria-hidden /></Link> : null}
        {requestedWorkId && !selectedWorkId ? <section className="ct-canvas__invalid">
          {investigation.status === "ready" || investigation.status === "error"
            ? <><h2>Selected Work is unavailable</h2><Link href={pathname}>Open current Investigation</Link></>
            : <p role="status">Checking the selected Work…</p>}
        </section> : answerResult && !draftArtifactInUrl && !basisRequested && !worldMode && !replayWorkId && answerWorkDetails !== activeWorkId && AnswerCanvas ? <AnswerCanvas key={activeWorkId} result={answerResult}
          sourceLink={(dealId, type, id) => worldHref({ entityType: "pe_deal", entityId: dealId }, { namespace: "private_equity", owner: "@finnor/private-equity", type, id })}
          onInspectWork={() => setAnswerWorkDetails(activeWorkId)}
          onDownloadBrief={activeWorkId ? () => centropyDownload(`works/${activeWorkId}`, "finnor-valuation-diligence-brief.md", { export: "valuation-brief" }) : undefined} /> : <>
        {answerResult && answerWorkDetails === activeWorkId && !worldMode ? <button type="button" className="ct-answer__work-link" onClick={() => setAnswerWorkDetails(null)}>Back to answer</button> : null}
        {progress && !answerResult ? <section className="ct-investigation-progress">
          <div role="status"><span className="ct-eyebrow">INVESTIGATION</span><h2>{progress.title}</h2><p>{progress.detail}</p></div>
          {threadId && canvasDocument ? <button type="button" className="ct-answer__work-link" aria-expanded={workDetailsOpen} onClick={() => setWorkDetails({ key: detailsKey, open: !workDetailsOpen })}>{workDetailsOpen ? "Hide details" : "Details"}</button> : null}
          {canvasWork?.work.status === "blocked" && isAssignmentBlock(canvasWork.objectiveLoop?.reason ?? null, canvasWork.objectiveSteps.at(-1)?.failure) ?
            <button type="button" className="ct-answer__work-link" onClick={() => showSettings("workforce")}>Review specialist access</button> : null}
        </section> : null}
        {!compactWork ? <>
        {ready && !worldMode && !auth.roleLoading && !replayWorkId && !draftArtifactInUrl && activeWorkId && !answerResult
          && (canvasSources.work.status === "ready" || canvasSources.work.status === "loading")
          && !canvasSources.work.error && canvasSources.work.data?.work.id === activeWorkId
          && canvasSources.work.data.read?.complete === true
          ? <div hidden={canvasSources.work.status !== "ready"}>
            <Suspense fallback={<p role="status">Opening organization transformation programme…</p>}>
              <OrganizationTransformationPanel key={`organization:${mutationScopeKey}:${activeWorkId}`} workId={activeWorkId}
                workRefresh={canvasSources.workRefresh}
                onChanged={() => { setRefreshToken(value => value + 1); setCanvasRefresh(value => value + 1) }} />
            </Suspense>
          </div> : null}
        {!worldMode && !draftArtifactInUrl && canvasRoot && focusedObject && canvasSources.projection.data && canvasSources.projection.status !== "error"
          ? <Suspense fallback={null}><LiveInstitutionalControl root={canvasRoot} focus={focusedObject} workId={activeWorkId} onChanged={() => setCanvasRefresh(value => value + 1)} /></Suspense> : null}
        {worldMode ? WorldExplorer ? <WorldExplorer key={`${auth.session.user.id}:${auth.session.access_token}`} root={canvasRoot} projection={canvasSources.projection.data} projectionStatus={canvasSources.projection.status} projectionError={canvasSources.projection.error} initialObject={routeSelectedObject} workId={activeWorkId} onSelectRoot={selectWorldRoot} onSelectObject={selectWorldObject} onAsk={askAboutWorldNode} onRefresh={() => setCanvasRefresh((value) => value + 1)} /> : null
          : threadId ? replayWorkId && CausalReplayPanel ? <Suspense fallback={<p role="status">Reading the durable causal projection…</p>}><CausalReplayPanel workId={replayWorkId} onClose={() => selectReplayWorkId(null)} /></Suspense> : canvasDocument && CanvasDocument ? <CanvasDocument selectedWorkId={activeWorkId} workReadStatus={canvasSources.work.status} key={JSON.stringify([threadId, basisIntent, canvasSources.scope])} basisReview={{ workRefresh: canvasSources.workRefresh, generation: canvasSources.generation, recheckVote: canvasSources.recheckVote, isLive: canvasSources.isLive, withdraw: canvasSources.withdraw, gap: canvasSources.gap, href: basisRequested ? null : basisHref, historical: basisRequested, canVote: canvasSources.underwriting.status === "ready" && canvasDocument.blocks.some(block => block.type === "decision_basis" && block.payload.nextAction === "review_vote") }} onFocusThread={focusCurrentComposer} onChooseSource={openWorld} onSelectProgramWork={(workId) => {invalidateSelection();setResponseWork({threadId,workId});setRefreshToken(value=>value+1);setCanvasRefresh(value=>value+1)}} document={canvasDocument} root={canvasRoot} sourceErrors={canvasErrors} refreshing={canvasLoading} onRefresh={() => setCanvasRefresh((value) => value + 1)} onRefreshUnderwriting={() => setUnderwritingRefresh((value) => value + 1)} work={canvasWork} underwriting={canvasSources.underwriting.data} underwritingReady={canvasSources.underwriting.status === "ready"} ic={canvasIc} icReady={!canvasSources.gap && canvasSources.ic.status === "ready"} onSelectIcCase={selectIcCase} onOpenReplay={selectReplayWorkId} onInspectEntity={(id) => { const node = canvasSources.projection.data?.nodes.find((item) => `${item.ref.type}:${item.ref.id}` === id); if (node && canvasRoot) { invalidateSelection(); setFocusedObject(node.ref); router.push(worldHref(canvasRoot, node.ref)) } }} /> : investigation.status === "loading" || canvasLoading ? <p className="ct-canvas__loading" role="status">Assembling Canvas from persisted records…</p> : <div className="ct-canvas__invalid" role="alert"><h2>Canvas unavailable</h2><p>The typed document could not be composed from the current source records.</p><button type="button" onClick={() => setCanvasRefresh((value) => value + 1)}>Retry from sources</button></div>
          : draftArtifactInUrl ? <Suspense fallback={<p role="status">Reading the exact artifact draft…</p>}><StandaloneArtifactCanvas key={`${searchParams.get("artifactDocumentId")}:${searchParams.get("artifactVersionId")}`} documentId={searchParams.get("artifactDocumentId")!} initialVersionId={searchParams.get("artifactVersionId")!} onClose={() => { invalidateSelection(); const query = new URLSearchParams(routeQuery); for (const key of ["artifactMode", "artifactDocumentId", "artifactVersionId"]) query.delete(key); router.replace(`${pathname}${query.size ? `?${query}` : ""}`, { scroll: false }) }} onVersionChange={(id) => { if (!UUID.test(id)) return; invalidateSelection(); const query = new URLSearchParams(routeQuery); query.set("artifactVersionId", id); router.replace(`${pathname}?${query}`, { scroll: false }) }} /></Suspense>
          : HomeCanvas ? <HomeCanvas onOpenInvestigation={openInvestigation} onSpecialists={() => showSettings("workforce")} /> : null}
        </> : null}
        </>}
      </main> : null}
    </div>}
    {dealPickerKey === selectionKey ? <DealPicker onClose={() => setDealPickerKey(null)} onSelect={chooseDeal} /> : null}
    {settingsOpen ? <Suspense fallback={<p role="status">Opening Settings…</p>}><SettingsDialog browser={browserSettings} initialArea={settingsArea} onClose={() => { interaction.clearRecordGroup("settings:"); setSettingsOpen(false) }} onChanged={() => { setCanvasRefresh((value) => value + 1); setRefreshToken((value) => value + 1) }} /></Suspense> : null}

  </WorkspaceFrame>
}
