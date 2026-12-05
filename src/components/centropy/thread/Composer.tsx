"use client"

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react"
import { ArrowUp, CornerDownLeft, Mic, RotateCcw, Sparkles, X } from "lucide-react"
import { useWorkspaceDraft } from "../shell/workspace-interaction"
import { createWorkspaceVoiceRuntime, IDLE_VOICE } from "../shell/workspace-voice"
import { MODEL_OPTIONS, isModelSelection, modelOptionById, type ModelSelection } from "./model-catalog"

export function Composer({ onSubmit, busy, contextLabel, onClearContext, redirecting, onRedirectToggle, suggestion, onVoiceListeningChange, modelSelection = "auto", onModelSelectionChange }: {
  onSubmit: (instruction: string, channel: "text" | "voice", modelSelection: ModelSelection) => Promise<void>
  busy: boolean
  contextLabel: string | null
  onClearContext?: () => void
  redirecting: boolean
  onRedirectToggle?: () => void
  suggestion?: { id: string; text: string } | null
  onVoiceListeningChange?: (listening: boolean) => void
  modelSelection?: ModelSelection
  onModelSelectionChange?: (selection: ModelSelection) => void
}) {
  const selectedModel = modelOptionById(modelSelection)
  const { value, setValue, channel, interaction } = useWorkspaceDraft()
  const voice = interaction.getVoiceRuntime(() => createWorkspaceVoiceRuntime(interaction))
  const { phase: voiceState, partial, error: voiceError } = useSyncExternalStore(voice.subscribe, voice.readSnapshot, () => IDLE_VOICE)
  const [voiceSupported, setVoiceSupported] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { onVoiceListeningChange?.(voiceState === "starting" || voiceState === "listening") }, [onVoiceListeningChange, voiceState])
  useEffect(() => { setVoiceSupported(voice.supported()) }, [voice])
  useEffect(() => { if (suggestion) { setValue(suggestion.text); input.current?.focus() } }, [suggestion, setValue])

  function interruptVoice() {
    voice.interrupt()
    input.current?.focus()
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault()
    if (busy || ["starting", "listening", "stopping"].includes(voice.readSnapshot().phase)) return
    const submission = interaction.beginDraftSubmission()
    if (!submission) return
    let applied = false
    try {
      await onSubmit(submission.instruction, submission.channel, modelSelection)
      applied = interaction.finishDraftSubmission(submission, "accepted", mounted.current)
    } catch {
      applied = interaction.finishDraftSubmission(submission, "failed", mounted.current)
    }
    if (applied && mounted.current) input.current?.focus()
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape" && ["starting", "listening", "stopping"].includes(voiceState)) {
      event.preventDefault()
      interruptVoice()
      return
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  return <form className="ct-composer" data-workspace-control="composer" onSubmit={(event) => void submit(event)}>
    {contextLabel ? <div className="ct-composer__context"><span>Context: {contextLabel}</span>{onClearContext ? <button type="button" onClick={onClearContext} aria-label="Clear selected context">×</button> : null}</div> : null}
    {redirecting ? <p className="ct-composer__mode">Redirecting the current Objective through its durable control route.</p> : null}
    <label className="ct-visually-hidden" htmlFor="centropy-instruction">Message CENTROPY</label>
    <textarea ref={input} id="centropy-instruction" rows={3} value={value} onChange={(event) => setValue(event.target.value)} onKeyDown={keyDown}
      placeholder={redirecting ? "What should this Objective do instead?" : "Ask a question or state an objective…"} disabled={busy} />
    {partial ? <p className="ct-composer__partial" aria-live="polite">Hearing: {partial}</p> : null}
    {voiceState === "final" ? <p className="ct-composer__partial" role="status">Voice draft ready. Review it before sending to this Investigation.</p> : null}
    {voiceError ? <p className="ct-composer__voice-error" role="alert">{voiceError}</p> : null}
    <footer>
      <div className="ct-composer__tools">
        <span className="ct-composer__hint"><CornerDownLeft size={13} aria-hidden /> Enter to send · Shift+Enter for a new line</span>
        <label className="ct-composer__model" title={selectedModel.description}>
          <Sparkles size={13} aria-hidden />
          <span className="ct-visually-hidden">Intelligence model</span>
          <select
            aria-label="Intelligence model"
            data-workspace-field="model"
            value={modelSelection}
            disabled={busy}
            onChange={(event) => {
              if (isModelSelection(event.target.value)) onModelSelectionChange?.(event.target.value)
            }}
          >
            {MODEL_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
        </label>
        {onRedirectToggle ? <button type="button" onClick={onRedirectToggle} aria-pressed={redirecting} title="Redirect active Objective"><RotateCcw size={14} aria-hidden /> Redirect</button> : null}
        <button type="button" onClick={voice.toggle} disabled={busy || !voiceSupported} aria-pressed={voiceState === "starting" || voiceState === "listening"} title={voiceSupported ? voiceState === "listening" ? "Stop listening" : "Dictate into this Thread" : "Voice recognition is unavailable in this browser"} aria-label={voiceState === "listening" ? "Stop voice input" : "Start voice input"}><Mic size={15} aria-hidden /><span>{voiceState === "listening" ? "Listening" : voiceState === "starting" ? "Starting" : voiceState === "stopping" ? "Stopping" : channel === "voice" ? "Voice draft" : "Voice"}</span></button>
        {["starting", "listening", "stopping"].includes(voiceState) ? <button type="button" onClick={interruptVoice} aria-label="Cancel voice input and restore draft" title="Cancel voice input"><X size={14} aria-hidden /> Cancel</button> : null}
      </div>
      <button className="ct-composer__send" type="submit" disabled={busy || !value.trim() || voiceState === "starting" || voiceState === "listening" || voiceState === "stopping"} aria-label="Send instruction"><ArrowUp size={17} aria-hidden /></button>
    </footer>
  </form>
}
