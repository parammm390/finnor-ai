"use client"

import { Activity, ChevronDown, Square } from "lucide-react"
import { instructionEventDisplay } from "@/components/centropy/product/instruction-event-model"
import type { InstructionTraceSnapshot } from "../runtime/instruction-events"
import { RecentInstructionSteps } from "./AgentMotion"
import type { PromptRunStatus } from "./PromptBoxMotion"

export function readExecution(trace: InstructionTraceSnapshot, canonicalWorkStatus?: string | null, restoringHistory = false) {
  const event = trace.events.at(-1)
  const display = event ? instructionEventDisplay(event) : null
  const workStatus = trace.lifecycle?.status ?? canonicalWorkStatus
  const canonicalTerminal = workStatus === "completed" || workStatus === "failed" || workStatus === "cancelled"
  const superseded = workStatus === "superseded"
  const awaitingHistory = (canonicalTerminal || restoringHistory) && !trace.terminal && trace.events.length === 0
  const waiting = display?.tone === "waiting"
  const canStop = !trace.terminal && !canonicalTerminal && !superseded && !awaitingHistory
  const stopInComposer = canStop && Boolean(event) && !waiting
  const label = superseded ? "Instruction superseded" : canonicalTerminal
    ? workStatus === "completed" ? "Work complete" : workStatus === "failed" ? "Work failed" : "Work cancelled"
    : display?.title ?? (trace.terminal ? "Instruction finished" : "Waiting for work to start")
  const status: PromptRunStatus | null = awaitingHistory || superseded ? null : {
    id: trace.instructionId,
    label,
    tone: trace.terminal || canonicalTerminal
      ? workStatus === "failed" || workStatus === "cancelled" || display?.tone === "failure" ? "failed" : "done"
      : waiting ? "waiting" : "active",
  }
  return { display, workStatus, canonicalTerminal, superseded, awaitingHistory, canStop, stopInComposer, status }
}

export function inFlightAtomicStopId(trace: InstructionTraceSnapshot | null, submittedId?: string): string | null {
  if (!trace || trace.instructionId !== submittedId || !readExecution(trace).canStop) return null
  return trace.events.some(event => event.phase === "planning" && event.payload.route === "atomic_effect") ? trace.instructionId : null
}

export function ExecutionObject({ trace, stopping, onStop, canonicalWorkStatus, restoringHistory = false, stopInComposer = false }: {
  trace: InstructionTraceSnapshot
  stopping: boolean
  onStop: () => void
  canonicalWorkStatus?: string | null
  restoringHistory?: boolean
  stopInComposer?: boolean
}) {
  const { display, workStatus, canonicalTerminal, superseded, awaitingHistory, canStop } = readExecution(trace, canonicalWorkStatus, restoringHistory)
  const title = superseded ? "Instruction superseded" : canonicalTerminal ? `Work ${workStatus}` : awaitingHistory ? "Checking persisted instruction history"
    : display?.title ?? (trace.terminal ? `Instruction ${trace.phase}` : "Waiting for the first persisted event")
  const eventDetail = display?.detail ?? (trace.events.length ? `Event ${trace.sequence}`
    : trace.terminal ? "No instruction events were recorded." : "The instruction trace is connecting")
  return <section className="ct-execution" aria-label="Persisted instruction execution">
    <div className="ct-execution__summary">
      <span className="ct-execution__pulse" data-terminal={trace.terminal || canonicalTerminal || superseded || undefined}><Activity size={15} aria-hidden /></span>
      <div>
        <strong>{title}</strong>
        <span>{superseded ? "A newer instruction advanced this Work." : awaitingHistory ? "Reading the saved events for this instruction." : canonicalTerminal && !trace.terminal ? `Canonical Work is terminal; ${trace.events.length} instruction event${trace.events.length === 1 ? "" : "s"} are recorded.` : eventDetail}</span>
      </div>
      {canStop && !stopInComposer ? <button type="button" onClick={onStop} disabled={stopping} aria-label="Stop this instruction"><Square size={13} aria-hidden /> {stopping ? "Stopping" : "Stop"}</button> : null}
    </div>
    {trace.error && !trace.terminal && !superseded ? <p className="ct-execution__error">Trace connection: {trace.error}. {trace.transport === "poll" ? "Reading persisted events by polling." : "Reconnecting."}</p> : null}
    {canStop && trace.events.length > 1 ? <RecentInstructionSteps rows={trace.events.slice(-3, -1).map(event => ({
      seq: event.seq, ...instructionEventDisplay(event),
    }))} /> : null}
    {trace.events.length ? <details className="ct-execution__details">
      <summary><ChevronDown size={14} aria-hidden /> Inspect {trace.events.length} recorded event{trace.events.length === 1 ? "" : "s"}</summary>
      <ol>{trace.events.map((event) => {
        const row = instructionEventDisplay(event)
        return <li key={event.seq} data-tone={row.tone}><span>{String(event.seq).padStart(2, "0")}</span><div><strong>{row.title}</strong>{row.detail ? <p>{row.detail}</p> : null}</div><time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></li>
      })}</ol>
    </details> : null}
  </section>
}
