import { userMessage } from "../lib/user-message"

interface RecognitionResultLike { 0: { transcript: string }; isFinal: boolean }
interface RecognitionEventLike { results: ArrayLike<RecognitionResultLike> }
export interface RecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  start: () => void
  stop: () => void
  abort?: () => void
  onstart: (() => void) | null
  onresult: ((event: RecognitionEventLike) => void) | null
  onend: (() => void) | null
  onerror: ((event: { error?: string }) => void) | null
}
type RecognitionConstructor = new () => RecognitionLike
type VoicePhase = "idle" | "starting" | "listening" | "stopping" | "final" | "error"
export interface VoiceSnapshot { phase: VoicePhase; partial: string; error: string | null }
export const IDLE_VOICE: VoiceSnapshot = { phase: "idle", partial: "", error: null }
interface DraftPort {
  isCurrent: () => boolean
  readDraft: () => { value: string; channel: "text" | "voice" }
  updateDraft: (update: { value?: string; channel?: "text" | "voice" }) => void
  invalidateDraftCompletion: () => void
}

function browserRecognition(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null
  const voice = window as typeof window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor }
  return voice.SpeechRecognition ?? voice.webkitSpeechRecognition ?? null
}

/** Created by Composer, retained by the private session owner. Page subscribers
 * may come and go without stopping dictation or changing its captured draft. */
export function createWorkspaceVoiceRuntime(draft: DraftPort,
  detect: () => RecognitionConstructor | null = browserRecognition) {
  let snapshot = IDLE_VOICE
  let recognition: RecognitionLike | null = null
  let baseDraft: ReturnType<DraftPort["readDraft"]> = { value: "", channel: "text" }
  let hadError = false
  const listeners = new Set<() => void>()
  const publish = (update: Partial<VoiceSnapshot>) => {
    snapshot = { ...snapshot, ...update }
    listeners.forEach(listener => listener())
  }
  const abort = () => {
    const previous = recognition
    recognition = null
    if (!previous) return
    // Captured callbacks are fenced too; a provider may dispatch an already
    // queued result even after its handlers have been detached.
    previous.onstart = null; previous.onresult = null; previous.onerror = null; previous.onend = null
    try { if (previous.abort) previous.abort(); else previous.stop() } catch { /* Preserve the restorable draft. */ }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    readSnapshot: () => snapshot,
    supported: () => Boolean(detect()),
    toggle() {
      if (!draft.isCurrent()) return
      if (snapshot.phase === "stopping") return
      draft.invalidateDraftCompletion()
      if (snapshot.phase === "starting" || snapshot.phase === "listening") {
        publish({ phase: "stopping" })
        try { recognition?.stop() }
        catch (cause) { hadError = true; publish({ phase: "error", error: userMessage(cause, "Voice recognition could not stop."), partial: "" }) }
        return
      }
      const Constructor = detect()
      if (!Constructor) { publish({ phase: "error", error: "Voice recognition is unavailable in this browser." }); return }
      abort()
      const next = new Constructor()
      baseDraft = { ...draft.readDraft() }
      const base = baseDraft.value.trim()
      hadError = false
      next.continuous = true
      next.interimResults = true
      next.lang = typeof navigator === "undefined" ? "en-US" : navigator.language || "en-US"
      const current = () => recognition === next && draft.isCurrent()
      next.onstart = () => { if (current()) publish({ phase: "listening", error: null }) }
      next.onresult = event => {
        if (!current()) return
        const results = Array.from(event.results)
        const final = results.filter(result => result.isFinal).map(result => result[0]?.transcript?.trim() ?? "").filter(Boolean).join(" ")
        const partial = results.filter(result => !result.isFinal).map(result => result[0]?.transcript?.trim() ?? "").filter(Boolean).join(" ")
        draft.updateDraft({ value: [base, final].filter(Boolean).join(" "), ...(final ? { channel: "voice" } : {}) })
        publish({ partial })
      }
      next.onerror = event => {
        if (!current()) return
        hadError = true
        publish({ phase: "error", error: event.error ? `Voice stopped: ${event.error.replaceAll("-", " ")}.` : "Voice recognition failed.", partial: "" })
      }
      next.onend = () => {
        if (!current()) return
        recognition = null
        publish({ partial: "", ...(!hadError && ["stopping", "listening", "starting"].includes(snapshot.phase) ? { phase: "final" as const } : {}) })
      }
      recognition = next
      publish({ phase: "starting", error: null, partial: "" })
      try { next.start() }
      catch (cause) { abort(); publish({ phase: "error", error: userMessage(cause, "Microphone could not start.") }) }
    },
    interrupt() {
      if (!draft.isCurrent()) return
      draft.invalidateDraftCompletion()
      hadError = true
      abort()
      draft.updateDraft(baseDraft)
      publish({ phase: "idle", partial: "", error: null })
    },
    reset() {
      abort()
      baseDraft = { value: "", channel: "text" }
      hadError = false
      publish(IDLE_VOICE)
    },
  }
}

export type WorkspaceVoiceRuntime = ReturnType<typeof createWorkspaceVoiceRuntime>
