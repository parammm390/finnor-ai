"use client"

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react"
import { CornerDownLeft, Globe2, Mic, RotateCcw, Sparkles, X } from "lucide-react"
import { userMessage } from "../lib/user-message"
import { isModelSelection, MODEL_OPTIONS_WITH_USAGE_OFF, modelOptionById, modelOptions, type ModelSelection } from "./model-catalog"
import { PromptField, PromptSendButton, PromptStatusLine, PromptVoiceSignal, type PromptRunStatus } from "./PromptBoxMotion"

interface RecognitionResultLike { 0: { transcript: string }; isFinal: boolean }
interface RecognitionEventLike { results: ArrayLike<RecognitionResultLike> }
interface RecognitionLike {
  continuous: boolean; interimResults: boolean; lang: string
  start: () => void; stop: () => void; abort?: () => void
  onspeechstart?: (() => void) | null; onspeechend?: (() => void) | null
  onstart: (() => void) | null; onresult: ((event: RecognitionEventLike) => void) | null
  onend: (() => void) | null; onerror: ((event: { error?: string }) => void) | null
}
type RecognitionConstructor = new () => RecognitionLike
function browserRecognition(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null
  const voice = window as typeof window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor }
  return voice.SpeechRecognition ?? voice.webkitSpeechRecognition ?? null
}

export type ConversationDraft = { text: string; channel: "text" | "voice" }
export const EMPTY_DRAFT: ConversationDraft = { text: "", channel: "text" }

export function Composer({ modifiedEnter = false, onSubmit, draft, onDraftChange, busy, available = true, contextLabel, onClearContext, redirecting, onRedirectToggle, focusRequest, prompt, onVoiceListeningChange, modelSelection = "auto", modelTransport, onModelSelectionChange, runStatus = null, stop }: {
  modifiedEnter?: boolean
  onSubmit: (instruction: string, channel: "text" | "voice", modelSelection: ModelSelection) => Promise<boolean>
  draft: ConversationDraft
  onDraftChange: (update: (current: ConversationDraft) => ConversationDraft) => void
  busy: boolean
  runStatus?: PromptRunStatus | null
  stop?: { requested: boolean; run: () => void }
  available?: boolean
  contextLabel: string | null
  onClearContext?: () => void
  redirecting: boolean
  onRedirectToggle?: () => void
  focusRequest?: string
  prompt?: string
  onVoiceListeningChange?: (listening: boolean) => void
  modelSelection?: ModelSelection
  modelTransport?: string
  onModelSelectionChange?: (selection: ModelSelection) => void
}) {
  const selectedModel = modelOptionById(modelSelection, modelTransport)
  const { text: value, channel } = draft
  const [voiceSupported, setVoiceSupported] = useState(false)
  const [voiceState, setVoiceState] = useState<"idle" | "starting" | "listening" | "stopping" | "final" | "error">("idle")
  const recording = voiceState === "starting" || voiceState === "listening" || voiceState === "stopping"
  const hasDraft = Boolean(value.trim())
  const [partial, setPartial] = useState("")
  const [speaking, setSpeaking] = useState(false)
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const submitting = useRef(false)
  const recognition = useRef<RecognitionLike | null>(null)
  const voiceHadError = useRef(false)
  const voiceBase = useRef("")
  const voiceBaseChannel = useRef<"text" | "voice">("text")
  useEffect(() => { onVoiceListeningChange?.(voiceState === "starting" || voiceState === "listening") }, [onVoiceListeningChange, voiceState])
  useEffect(() => { setVoiceSupported(Boolean(browserRecognition())) }, [])
  useEffect(() => () => {
    const current = recognition.current
    recognition.current = null
    if (current?.abort) current.abort()
    else current?.stop()
    onVoiceListeningChange?.(false)
  }, [onVoiceListeningChange])
  const lastFocusRequest = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!focusRequest || lastFocusRequest.current === focusRequest) return
    lastFocusRequest.current = focusRequest
    input.current?.focus()
  }, [focusRequest])

  function toggleVoice() {
    if (voiceState === "starting" || voiceState === "listening") {
      setVoiceState("stopping")
      setSpeaking(false)
      recognition.current?.stop()
      return
    }
    if (voiceState === "stopping") return
    const Constructor = browserRecognition()
    if (!Constructor) { setVoiceState("error"); setVoiceError("Voice recognition is unavailable in this browser."); return }
    recognition.current?.abort?.()
    const next = new Constructor()
    const base = value.trim()
    voiceBase.current = value
    voiceBaseChannel.current = channel
    voiceHadError.current = false
    next.continuous = true
    next.interimResults = true
    next.lang = navigator.language || "en-US"
    next.onstart = () => { if (recognition.current !== next) return; setVoiceState("listening"); setVoiceError(null) }
    next.onspeechstart = () => { if (recognition.current === next) setSpeaking(true) }
    next.onspeechend = () => { if (recognition.current === next) setSpeaking(false) }
    next.onresult = (event) => {
      if (recognition.current !== next) return
      const results = Array.from(event.results)
      const final = results.filter((result) => result.isFinal).map((result) => result[0]?.transcript?.trim() ?? "").filter(Boolean).join(" ")
      const interim = results.filter((result) => !result.isFinal).map((result) => result[0]?.transcript?.trim() ?? "").filter(Boolean).join(" ")
      onDraftChange(previous => ({
        text: [base, final].filter(Boolean).join(" "),
        channel: final ? "voice" : previous.channel,
      }))
      setPartial(interim)
    }
    next.onerror = (event) => { if (recognition.current !== next) return; voiceHadError.current = true; setSpeaking(false); setVoiceState("error"); setVoiceError(event.error ? `Voice stopped: ${event.error.replaceAll("-", " ")}.` : "Voice recognition failed."); setPartial("") }
    next.onend = () => { if (recognition.current !== next) return; recognition.current = null; setPartial(""); setSpeaking(false); if (!voiceHadError.current) setVoiceState((current) => current === "stopping" || current === "listening" || current === "starting" ? "final" : current) }
    recognition.current = next
    setVoiceError(null)
    setPartial("")
    setSpeaking(false)
    setVoiceState("starting")
    try { next.start() } catch (cause) { recognition.current = null; setVoiceState("error"); setVoiceError(userMessage(cause, "Microphone could not start.")) }
  }

  function interruptVoice() {
    const current = recognition.current
    recognition.current = null
    voiceHadError.current = true
    setSpeaking(false)
    try { if (current?.abort) current.abort(); else current?.stop() } catch { /* The captured draft remains restorable. */ }
    onDraftChange(() => ({ text: voiceBase.current, channel: voiceBaseChannel.current }))
    setPartial("")
    setVoiceError(null)
    setVoiceState("idle")
    input.current?.focus()
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    if (stop) return
    const instruction = value.trim()
    if (!available || !instruction || busy || submitting.current || recording) return
    submitting.current = true
    input.current?.focus()
    try {
      if (await onSubmit(instruction, channel, modelSelection)) {
        setVoiceState("idle")
        setVoiceError(null)
      }
    } catch { /* Submission notices are shown by the Investigation. */ }
    finally { submitting.current = false }
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape" && recording) {
      event.preventDefault()
      interruptVoice()
      return
    }
    if (event.key === "Enter" && !event.shiftKey && (!modifiedEnter || event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  return <form className="ct-composer" data-workspace-control="composer" onSubmit={(event) => void submit(event)} aria-busy={busy || !available}
    data-compose={busy ? "sending" : !available ? "restoring" : recording ? "recording" : hasDraft ? "draft" : "empty"}>
    <div className="ct-composer__well">
    {redirecting ? <p className="ct-composer__mode">Redirecting the current Objective through its durable control route.</p> : null}
    <PromptStatusLine status={runStatus} />
    <label className="ct-visually-hidden" htmlFor="centropy-instruction">Message CENTROPY</label>
    <PromptField fieldRef={input} id="centropy-instruction" value={value} onChange={(event) => {
      const text = event.target.value
      onDraftChange(previous => ({ ...previous, text }))
    }} onKeyDown={keyDown}
      placeholder={busy ? "Draft a follow-up…" : redirecting ? "What should this Objective do instead?" : prompt ?? "Ask a question or state an objective…"} />
    {partial ? <p className="ct-composer__partial" aria-live="polite">Hearing: {partial}</p> : null}
    {voiceState === "final" ? <p className="ct-composer__partial" role="status">Voice draft ready. Review it before sending to this Investigation.</p> : null}
    {voiceError ? <p className="ct-composer__voice-error" role="alert">{voiceError}</p> : null}
    <footer>
      <div className="ct-composer__tools">
        <label className="ct-composer__model" title={selectedModel?.description}>
          <Sparkles size={13} aria-hidden />
          <span className="ct-visually-hidden">Intelligence model</span>
          <select
            data-workspace-field="model" aria-label="Intelligence model"
            value={selectedModel ? modelSelection : ""}
            disabled={busy || !available}
            onChange={(event) => {
              if (isModelSelection(event.target.value)) onModelSelectionChange?.(event.target.value)
            }}
          >
            {!selectedModel ? <option value="" disabled>Choose another model</option> : null}
            {modelOptions(modelTransport).map((option) => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
            <optgroup label="Usage off">
              {MODEL_OPTIONS_WITH_USAGE_OFF.map((option) => (
                <option key={option.id} value={option.id} disabled>{option.label}</option>
              ))}
            </optgroup>
          </select>
        </label>
        {onRedirectToggle ? <button type="button" onClick={onRedirectToggle} aria-pressed={redirecting} title="Redirect active Objective"><RotateCcw size={14} aria-hidden /> Redirect</button> : null}
        <button type="button" onClick={toggleVoice} disabled={busy || !available || !voiceSupported} aria-pressed={voiceState === "starting" || voiceState === "listening"} title={voiceSupported ? voiceState === "listening" ? "Stop listening" : "Dictate into this Thread" : "Voice recognition is unavailable in this browser"} aria-label={voiceState === "listening" ? "Stop voice input" : "Start voice input"}>{voiceState === "listening" ? <PromptVoiceSignal speaking={speaking} /> : <Mic size={15} aria-hidden />}<span>{voiceState === "listening" ? "Listening" : voiceState === "starting" ? "Starting" : voiceState === "stopping" ? "Stopping" : channel === "voice" ? "Voice draft" : "Voice"}</span></button>
        {recording ? <button type="button" onClick={interruptVoice} aria-label="Cancel voice input and restore draft" title="Cancel voice input"><X size={14} aria-hidden /> Cancel</button> : null}
      </div>
      <PromptSendButton disabled={busy || !available || !hasDraft || recording} stop={stop} />
    </footer>
    </div>
    <div className="ct-composer__band">
      <div className="ct-composer__context" data-bound={contextLabel ? "true" : undefined}><Globe2 size={14} aria-hidden /><span>{contextLabel ?? "Workspace context"}</span>{contextLabel && onClearContext ? <button type="button" onClick={onClearContext} aria-label="Clear selected context"><X size={13} aria-hidden /></button> : null}</div>
      <span className="ct-composer__draft">{busy ? hasDraft ? "Private draft · Send after reply" : "Sending…" : !available ? "Restoring…" : hasDraft ? <><i aria-hidden /> Private draft</> : stop ? null : <><CornerDownLeft size={12} aria-hidden /> {modifiedEnter ? "⌘ / Ctrl + Enter" : "Enter"} to send</>}</span>
    </div>
  </form>
}
