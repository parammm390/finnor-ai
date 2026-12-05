"use client"

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type SetStateAction } from "react"
import type { WorkspaceWorkSelection } from "./workspace-selection"
import type { WorkspaceVoiceRuntime } from "./workspace-voice"
import type { ModelSelection } from "../thread/model-catalog"

type Pane = "thread" | "canvas"
type Draft = { value: string; channel: "text" | "voice" }
type DraftSubmission = Readonly<{ instruction: string; channel: Draft["channel"] }>
type Focus = ({ target: "composer" | "mode" | "investigations" | "brand" }
  | { target: "control"; control: string; field: string }) & { start?: number; end?: number }
export type WorkspaceDraftOwner = { kind: "session" } | { kind: "thread" | "work" | "root"; target: string | null }
type DraftRecord = Readonly<{ identity: string; owner: WorkspaceDraftOwner; value: unknown }>
type RecordCompletion = Readonly<{ slot: string; record: DraftRecord }>
type PendingOperation = Readonly<{ key: string; slot: string; detail: string | null }>
const sameDraftOwner = (left: WorkspaceDraftOwner, right: WorkspaceDraftOwner) => left.kind === right.kind
  && (left.kind === "session" || right.kind !== "session" && left.target === right.target)
const EMPTY_DRAFT: Draft = { value: "", channel: "text" }
/** Input snapshots contain plain values only, never renderers or canonical reads. */
function immutableDraft<T>(value: T): T {
  if (!value || typeof value !== "object") return value
  const copy = Array.isArray(value) ? value.map(immutableDraft)
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutableDraft(item)]))
  return Object.freeze(copy) as T
}
interface Controls {
  responseWork: WorkspaceWorkSelection | null
  replayWork: WorkspaceWorkSelection | null
  answerWorkDetails: string | null
  redirect: (WorkspaceWorkSelection & { objectiveId: string }) | null
  assignmentsOpen: boolean
  settingsOpen: boolean
  drawerOpen: boolean
  accountOpen: boolean
  density: "comfortable" | "compact"
  modelSelection: ModelSelection | null
}
const EMPTY_CONTROLS: Controls = { responseWork: null, replayWork: null, answerWorkDetails: null, redirect: null,
  assignmentsOpen: false, settingsOpen: false, drawerOpen: false, accountOpen: false, density: "comfortable", modelSelection: null }

/** Only unsubmitted interaction state crosses page boundaries. Canonical reads,
 * Work, authority, and selected entity identities remain with their owners. */
export function createWorkspaceInteractionStore(isCurrent: () => boolean) {
  let draft = EMPTY_DRAFT
  let draftRevision = 0
  let controls = EMPTY_CONTROLS
  let thread: string | null | undefined
  let threadGeneration = 0
  let pendingSubmission: { token: DraftSubmission; draftRevision: number; threadGeneration: number; adoptedThread: string | null } | null = null
  let voice: WorkspaceVoiceRuntime | null = null
  const records = new Map<string, DraftRecord>()
  const operations = new Map<string, PendingOperation>()
  const settlements = new Map<string, number>()
  const targets: { work?: string | null; root?: string | null } = {}
  let pane: Pane | null = null
  let focus: Focus | null = null
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach(listener => listener())
  const owns = (owner: WorkspaceDraftOwner) => {
    if (!isCurrent()) return false
    if (owner.kind === "session") return true
    if (owner.kind === "thread") return thread === undefined || thread === owner.target
    return targets[owner.kind] === undefined || targets[owner.kind] === owner.target
  }
  const record = (identity: string, owner: WorkspaceDraftOwner, value: unknown): DraftRecord =>
    Object.freeze({ identity, owner: Object.freeze({ ...owner }), value: immutableDraft(value) })
  const operationKey = (slot: string, identity: string, owner: WorkspaceDraftOwner) => JSON.stringify([slot, identity, owner.kind, owner.kind === "session" ? null : owner.target])
  return {
    isCurrent,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    readDraft: () => draft,
    readPane: () => pane,
    readThread: () => thread,
    enterThread(next: string | null) {
      if (!isCurrent() || thread === next) return
      thread = next
      threadGeneration++
      controls = { ...controls, responseWork: null, replayWork: null }
      for (const [slot, value] of records) if (value.owner.kind !== "session") records.delete(slot)
      targets.work = undefined; targets.root = undefined
      changed()
    },
    adoptCreatedThread(next: string) {
      if (!isCurrent() || controls.responseWork?.threadId !== next) return
      thread = next
      threadGeneration++
      if (pendingSubmission) {
        pendingSubmission.threadGeneration = threadGeneration
        pendingSubmission.adoptedThread = next
      }
      changed()
    },
    readControl: <K extends keyof Controls>(key: K) => controls[key],
    enterTargets(next: { work?: string | null; root?: string | null }) {
      if (!isCurrent()) return
      let updated = false
      for (const kind of ["work", "root"] as const) {
        if (next[kind] === undefined || next[kind] === targets[kind]) continue
        targets[kind] = next[kind]
        for (const [slot, value] of records) {
          if (value.owner.kind === kind && value.owner.target !== next[kind]) records.delete(slot)
        }
        updated = true
      }
      if (updated) changed()
    },
    readRecord: (slot: string) => isCurrent() ? records.get(slot) : undefined,
    ownsRecord: owns,
    activateRecord(slot: string, identity: string, owner: WorkspaceDraftOwner, initial: unknown) {
      if (!owns(owner)) return
      const previous = records.get(slot)
      if (previous?.identity === identity && sameDraftOwner(previous.owner, owner)) return
      records.set(slot, record(identity, owner, initial))
      changed()
    },
    updateRecord<T>(slot: string, identity: string, owner: WorkspaceDraftOwner, initial: T, update: SetStateAction<T>) {
      if (!owns(owner)) return false
      const previous = records.get(slot)
      const matching = previous?.identity === identity && sameDraftOwner(previous.owner, owner)
      const value = matching ? previous.value as T : initial
      const next = typeof update === "function" ? (update as (value: T) => T)(value) : update
      if (Object.is(value, next) && matching) return true
      records.set(slot, record(identity, owner, next))
      changed()
      return true
    },
    captureRecord(slot: string, identity: string, owner: WorkspaceDraftOwner): RecordCompletion | null {
      const current = records.get(slot)
      return owns(owner) && current?.identity === identity
        && sameDraftOwner(current.owner, owner) ? Object.freeze({ slot, record: current }) : null
    },
    completeRecord<T>(completion: RecordCompletion | null, update: SetStateAction<T>) {
      if (!completion || !owns(completion.record.owner) || records.get(completion.slot) !== completion.record) return false
      const previous = completion.record
      const next = typeof update === "function" ? (update as (value: T) => T)(previous.value as T) : update
      records.set(completion.slot, record(previous.identity, previous.owner, next))
      changed()
      return true
    },
    clearRecordGroup(prefix: string) {
      if (!isCurrent()) return
      let updated = false
      for (const slot of records.keys()) if (slot.startsWith(prefix)) { records.delete(slot); updated = true }
      if (updated) changed()
    },
    readOperation(slot: string, identity: string, owner: WorkspaceDraftOwner) {
      return isCurrent() ? operations.get(operationKey(slot, identity, owner)) : undefined
    },
    beginOperation(slot: string, identity: string, owner: WorkspaceDraftOwner, detail: string | null = null): PendingOperation | null {
      if (!owns(owner)) return null
      const key = operationKey(slot, identity, owner)
      if (operations.has(key)) return null
      const operation = Object.freeze({ key, slot, detail })
      operations.set(key, operation)
      changed()
      return operation
    },
    finishOperation(operation: PendingOperation | null) {
      // Unlike draft selections, an unresolved request survives A→B→back A.
      // Settlement removes only its own lock; it never restores inputs or reads.
      if (!operation || operations.get(operation.key) !== operation) return false
      operations.delete(operation.key)
      const previous = settlements.get(operation.slot)
      settlements.set(operation.slot, previous === undefined ? 1 : previous + 1)
      changed()
      return true
    },
    // This local counter starts at a known zero; it is not a business metric.
    readSettlements: (slot: string) => settlements.has(slot) ? settlements.get(slot)! : 0,
    updateControl<K extends keyof Controls>(key: K, update: SetStateAction<Controls[K]>) {
      if (!isCurrent()) return
      const value = typeof update === "function" ? (update as (previous: Controls[K]) => Controls[K])(controls[key]) : update
      if (Object.is(value, controls[key])) return
      controls = { ...controls, [key]: value }
      changed()
    },
    updateDraft(update: Partial<Draft>) {
      if (!isCurrent()) return
      const next = { ...draft, ...update }
      if (next.value === draft.value && next.channel === draft.channel) return
      draft = next
      draftRevision++
      changed()
    },
    invalidateDraftCompletion() { if (isCurrent()) draftRevision++ },
    beginDraftSubmission(): DraftSubmission | null {
      if (!isCurrent() || !draft.value.trim()) return null
      const token: DraftSubmission = Object.freeze({ instruction: draft.value.trim(), channel: draft.channel })
      draft = { ...draft, value: "" }
      draftRevision++
      pendingSubmission = { token, draftRevision, threadGeneration, adoptedThread: null }
      changed()
      return token
    },
    finishDraftSubmission(token: DraftSubmission, outcome: "accepted" | "failed", ownerMounted: boolean): boolean {
      if (pendingSubmission?.token !== token) return false
      const pending = pendingSubmission
      pendingSubmission = null
      // Returning to the same thread later is a different generation. Only the
      // controller's verified new-thread adoption can outlive its old page.
      if (!isCurrent() || pending.draftRevision !== draftRevision || pending.threadGeneration !== threadGeneration
        || (!ownerMounted && (!pending.adoptedThread || pending.adoptedThread !== thread))) return false
      draft = outcome === "accepted" ? { value: "", channel: "text" } : { value: token.instruction, channel: token.channel }
      draftRevision++
      if (outcome === "accepted") voice?.reset()
      changed()
      return true
    },
    getVoiceRuntime(create: () => WorkspaceVoiceRuntime): WorkspaceVoiceRuntime {
      if (!voice) voice = create()
      return voice
    },
    setPane(next: Pane) {
      if (!isCurrent() || pane === next) return
      pane = next
      changed()
    },
    requestFocus(next: Focus) { if (isCurrent()) focus = next },
    captureFocus(element: HTMLElement | null) {
      if (!isCurrent() || !element?.contains(document.activeElement)) return
      const active = document.activeElement as HTMLElement
      if (active.id === "centropy-instruction" && active instanceof HTMLTextAreaElement)
        focus = { target: "composer", start: active.selectionStart, end: active.selectionEnd }
      else {
        const control = active.closest<HTMLElement>("[data-workspace-control]")?.dataset.workspaceControl
        const field = active.dataset.workspaceField
        if (control && field) {
          const input = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : null
          focus = { target: "control", control, field, ...(typeof input?.selectionStart === "number"
            ? { start: input.selectionStart, end: input.selectionEnd ?? input.selectionStart } : {}) }
          return
        }
        const target = active.dataset.workspaceFocus
        if (target === "mode" || target === "investigations" || target === "brand") focus = { target }
      }
    },
    restoreFocus(element: HTMLElement | null) {
      if (!isCurrent() || !focus || !element) return
      const requested = focus
      const control = requested.target === "control" ? [element, ...element.querySelectorAll<HTMLElement>("[data-workspace-control]")]
        .find(item => item.dataset.workspaceControl === requested.control) : null
      const target = requested.target === "control" ? [...(control?.querySelectorAll<HTMLElement>("[data-workspace-field]") ?? [])]
        .find(item => item.dataset.workspaceField === requested.field)
        : requested.target === "composer" ? element.querySelector<HTMLTextAreaElement>("#centropy-instruction")
          : element.querySelector<HTMLElement>(`[data-workspace-focus="${requested.target}"]`)
      if (!target) return
      target.focus({ preventScroll: true })
      if (document.activeElement !== target) return
      if ((target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) && requested.start !== undefined)
        target.setSelectionRange(requested.start, requested.end ?? requested.start)
      focus = null
    },
    clear() {
      draft = EMPTY_DRAFT; draftRevision++; pendingSubmission = null
      controls = EMPTY_CONTROLS; thread = undefined; threadGeneration++; pane = null; focus = null
      records.clear(); operations.clear(); settlements.clear(); targets.work = undefined; targets.root = undefined
      voice?.reset()
      listeners.clear()
    },
  }
}

/** One current record per control. Changing its exact target discards the old
 * draft; revisiting an earlier target never revives an abandoned review. */
export function useWorkspaceRecord<T>(slot: string, identity: string, owner: WorkspaceDraftOwner, initialize: () => T, retained = true) {
  const store = useWorkspaceInteraction(!retained)
  const kind = owner.kind
  const target = owner.kind === "session" ? null : owner.target
  // A new identity is a new form. Initialization must stay stable between input updates.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const initial = useMemo(() => immutableDraft(initialize()), [slot, identity, kind, target])
  const boundary = useMemo(() => ({ active: false, slot, identity, kind, target }), [slot, identity, kind, target])
  const stored = useSyncExternalStore(store.subscribe, () => store.readRecord(slot), () => undefined)
  const sameOwner = stored?.owner.kind === kind && (kind === "session" || stored.owner.kind !== "session" && stored.owner.target === target)
  const value = store.ownsRecord(owner) && stored?.identity === identity && sameOwner ? stored.value as T : initial
  useLayoutEffect(() => { boundary.active = true; return () => { boundary.active = false } }, [boundary])
  useLayoutEffect(() => { store.activateRecord(slot, identity, owner, initial) }, [store, slot, identity, kind, target, initial, stored]) // eslint-disable-line react-hooks/exhaustive-deps
  const update = useCallback((next: SetStateAction<T>) => {
    if (boundary.active) store.updateRecord(slot, identity, owner, initial, next)
  }, [store, slot, identity, kind, target, initial, boundary]) // eslint-disable-line react-hooks/exhaustive-deps
  const capture = () => store.captureRecord(slot, identity, owner)
  const complete = (completion: RecordCompletion | null, next: SetStateAction<T>) => store.completeRecord(completion, next)
  useEffect(() => { store.restoreFocus(document.querySelector<HTMLElement>(".ct-app")) })
  return [value, update, { capture, complete }] as const
}

/** Unknown source identities during a route read cannot erase an existing draft. */
export function useWorkspaceTargets(work: string | null | undefined, root: string | null | undefined) {
  const store = useWorkspaceInteraction()
  useLayoutEffect(() => { store.enterTargets({ work, root }) }, [store, work, root])
}

export function useWorkspaceOperation(slot: string, identity: string, owner: WorkspaceDraftOwner, retained = true) {
  const store = useWorkspaceInteraction(!retained)
  const pending = useSyncExternalStore(store.subscribe, () => store.readOperation(slot, identity, owner), () => undefined)
  return { pending, begin: (detail?: string | null) => store.beginOperation(slot, identity, owner, detail), finish: store.finishOperation }
}

/** A new route refetches its own canonical values after an earlier route's write
 * settles. Only the invalidation counter crosses routes, never the response. */
export function useWorkspaceSettlements(slot: string, onSettled?: () => void) {
  const store = useWorkspaceInteraction()
  const count = useSyncExternalStore(store.subscribe, () => store.readSettlements(slot), () => 0)
  const observed = useRef(count)
  useEffect(() => {
    if (observed.current === count) return
    observed.current = count
    onSettled?.()
  }, [count, onSettled])
  return count
}

type InteractionStore = ReturnType<typeof createWorkspaceInteractionStore>
const InteractionContext = createContext<InteractionStore | null>(null)

export function WorkspaceInteractionProvider({ children, isCurrent }: { children: ReactNode; isCurrent: () => boolean }) {
  const store = useRef<InteractionStore | null>(null)
  if (!store.current) store.current = createWorkspaceInteractionStore(isCurrent)
  const current = store.current
  useEffect(() => () => current.clear(), [current])
  return <InteractionContext.Provider value={current}>{children}</InteractionContext.Provider>
}

export function useWorkspaceInteraction(isolated = false) {
  const context = useContext(InteractionContext)
  const shared = isolated ? null : context
  // Isolated component fixtures keep their original local state behavior.
  const local = useRef<InteractionStore | null>(null)
  if (!shared && !local.current) local.current = createWorkspaceInteractionStore(() => true)
  useEffect(() => {
    if (shared) return
    const current = local.current
    return () => current?.clear()
  }, [shared])
  return shared ?? local.current!
}

export function useWorkspaceDraft() {
  const store = useWorkspaceInteraction()
  const draft = useSyncExternalStore(store.subscribe, store.readDraft, () => EMPTY_DRAFT)
  const setValue = useCallback((value: string) => store.updateDraft({ value }), [store])
  const setChannel = useCallback((channel: Draft["channel"]) => store.updateDraft({ channel }), [store])
  return { ...draft, setValue, setChannel, interaction: store }
}

export function useWorkspacePane(initial: Pane): [Pane, (pane: Pane) => void] {
  const store = useWorkspaceInteraction()
  const pane = useSyncExternalStore(store.subscribe, store.readPane, () => null)
  useEffect(() => { if (store.readPane() === null) store.setPane(initial) }, [initial, store])
  return [pane ?? initial, store.setPane]
}

export function useWorkspaceControl<K extends keyof Controls>(key: K): [Controls[K], (update: SetStateAction<Controls[K]>) => void] {
  const store = useWorkspaceInteraction()
  const value = useSyncExternalStore(store.subscribe, () => store.readControl(key), () => EMPTY_CONTROLS[key])
  const update = useCallback((update: SetStateAction<Controls[K]>) => store.updateControl(key, update), [store, key])
  return [value, update]
}

/** Mask the prior route during render; commit its identity only once navigation
 * commits. Abandoned concurrent renders cannot erase the active selection. */
export function useWorkspaceThread(threadId: string | null): boolean {
  const store = useWorkspaceInteraction()
  const previous = useSyncExternalStore(store.subscribe, store.readThread, () => undefined)
  useLayoutEffect(() => { store.enterThread(threadId) }, [store, threadId])
  return previous === threadId
}
