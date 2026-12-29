"use client"

import { RunTrack } from "./RunTrack"
import { ChevronDown, Square } from "lucide-react"
import { useEffect, useState } from "react"
import { instructionEventDisplay } from "@/components/centropy/product/instruction-event-model"
import type { InstructionTraceSnapshot } from "../runtime/instruction-events"
import type { Activity } from "../canvas/objective-activity"
import type { PromptRunStatus } from "./PromptBoxMotion"

export function readExecution(trace: InstructionTraceSnapshot, canonicalWorkStatus?: string | null, restoringHistory = false, waitTitle?: string, latestStep?: Activity) {
  const event = trace.events.at(-1)
  const display = event ? instructionEventDisplay(event) : null
  const observed = trace.lifecycle?.status
  const workStatus = observed === "superseded" || observed === "completed" || observed === "failed" || observed === "cancelled"
    ? observed : canonicalWorkStatus ?? observed
  const pause = workStatus === "blocked" ? "Work is blocked" : workStatus === "awaiting_approval" ? "Needs your review"
    : workStatus === "waiting" ? waitTitle ?? "Work is waiting" : workStatus === "recovery" ? "Recovery needed" : null
  const canonicalTerminal = workStatus === "completed" || workStatus === "failed" || workStatus === "cancelled"
  const superseded = workStatus === "superseded"
  const awaitingHistory = (canonicalTerminal || restoringHistory) && !trace.terminal && trace.events.length === 0
  const waiting = Boolean(pause) || display?.tone === "waiting"
  const canStop = !trace.terminal && !canonicalTerminal && !superseded && !awaitingHistory
  const stopInComposer = canStop && Boolean(event) && !waiting
  const label = superseded ? "Instruction superseded" : canonicalTerminal
    ? workStatus === "completed" ? "Work complete" : workStatus === "failed" ? "Work failed" : "Work cancelled"
    : pause ?? latestStep?.title ?? display?.title ?? (trace.terminal ? "Instruction finished" : "Waiting for work to start")
  const status: PromptRunStatus | null = awaitingHistory || superseded ? null : {
    id: trace.instructionId,
    label,
    tone: pause ? "waiting" : trace.terminal || canonicalTerminal
      ? workStatus === "failed" || workStatus === "cancelled" || display?.tone === "failure" ? "failed" : "done"
      : waiting ? "waiting" : "active",
  }
  return { display, workStatus, pause, canonicalTerminal, superseded, awaitingHistory, canStop, stopInComposer, status }
}

export function inFlightStopId(trace: InstructionTraceSnapshot | null, submittedId?: string): string | null {
  if (!trace || trace.instructionId !== submittedId || !readExecution(trace).canStop) return null
  if (trace.lifecycle?.workId && readExecution(trace).stopInComposer) return trace.instructionId
  return trace.events.some(event => event.phase === "planning" && event.payload.route === "atomic_effect") ? trace.instructionId : null
}

// Measure silence, never an estimate of completion. Before intake there is
// no receipt time, so only count time actually spent on this instruction.
function UpdateAge({ stamp, received }: { stamp?: string; received: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const time = stamp ? Date.parse(stamp) : NaN
    const since = Number.isFinite(time) ? time : Date.now()
    const tick = () => setSeconds(Math.max(0, Math.floor((Date.now() - since) / 1000)))
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [stamp])
  if (seconds < 5) return null
  const elapsed = seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + (seconds % 60) + "s"
  return <p className="ct-update-age" aria-live="off">
    {received ? "Last update " + elapsed + " ago" : "Waiting for confirmation · " + elapsed}
    {seconds >= 20 && !received && " · Checking the original request. No need to resend."}
  </p>
}

export function ExecutionObject({ trace, activity = [], stopping, onStop, canonicalWorkStatus, wait, restoringHistory = false, stopInComposer = false }: {
  trace: InstructionTraceSnapshot
  activity?: Activity[]
  stopping: boolean
  onStop: () => void
  canonicalWorkStatus?: string | null
  wait?: { title: string; detail: string } | null
  restoringHistory?: boolean
  stopInComposer?: boolean
}) {
  const latestStep = activity.at(-1)
  const { display, workStatus, pause, canonicalTerminal, superseded, awaitingHistory, canStop } = readExecution(trace, canonicalWorkStatus, restoringHistory, wait?.title, latestStep)
  const finished = canonicalTerminal || trace.terminal || superseded
  const completed = (canonicalTerminal && workStatus === "completed") || (!workStatus && trace.terminal && trace.phase === "completed")
  const title = superseded ? "Instruction superseded" : canonicalTerminal ? `Work ${workStatus}` : awaitingHistory ? "Restoring activity"
    : pause ?? latestStep?.title ?? display?.title ?? (trace.terminal ? `Instruction ${trace.phase}` : "Connecting to live activity")
  const eventDetail = latestStep?.detail ?? display?.detail ?? (trace.events.length ? `Event ${trace.sequence}`
    : trace.terminal ? "No instruction events were recorded." : "Waiting for the first recorded step.")
  const count = trace.events.length + activity.length
  const lastEvent = trace.events.at(-1)
  const stamp = latestStep?.completedAt && (!lastEvent || Date.parse(latestStep.completedAt) > Date.parse(lastEvent.createdAt))
    ? latestStep.completedAt : lastEvent?.createdAt
  if (completed && !count) return null
  return <section className="ct-execution" data-finished={completed || undefined} aria-label="Persisted instruction execution">
    {!completed && <div className="ct-execution__summary" role="status">
      <div>
        <strong>{title}</strong>
        <span>{superseded ? "A newer instruction advanced this Work." : awaitingHistory ? "Reading the saved events for this instruction." : canonicalTerminal && !trace.terminal ? "Restoring the activity for this request." : workStatus === "waiting" && wait ? wait.detail : pause ? "You can ask a new question while this work is paused." : eventDetail}</span>
      </div>
      {canStop && !stopInComposer && !pause ? <button type="button" onClick={onStop} disabled={stopping} aria-label="Stop this instruction"><Square size={13} aria-hidden /> {stopping ? "Stopping" : "Stop"}</button> : null}
    </div>}
    {!finished && !pause && !awaitingHistory && trace.transport !== "stopped" &&
      <UpdateAge key={trace.instructionId + ":" + count} stamp={stamp} received={count > 0} />}
    {trace.error && !trace.terminal && !superseded ? <p className="ct-execution__error">{trace.transport === "poll" ? "Checking for saved steps." : "Reconnecting to activity."} {trace.error}</p> : null}
    {count ? <details className="ct-execution__details" key={finished ? "recorded" : "active"} open={!finished}>
      <summary><ChevronDown size={14} aria-hidden /> {finished ? "View activity" : "Activity"} · {count} step{count === 1 ? "" : "s"}</summary>
      {trace.events.length > 1 && <RunTrack key={trace.instructionId} events={trace.events} finished={finished} />}
      <ol>{trace.events.map((event) => {
        const row = instructionEventDisplay(event)
        return <li key={event.seq} data-tone={row.tone}><span>{event.seq}</span><div><strong>{row.title}</strong>{row.detail ? <p>{row.detail}</p> : null}</div><time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></li>
      })}{activity.map((step, index) => <li key={step.id} data-tone={step.tone}>
        <span>{trace.events.length + index + 1}</span>
        <div><strong>{step.title}</strong><p>{step.detail}</p></div>
        {step.completedAt && <time dateTime={step.completedAt}>{new Date(step.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
      </li>)}</ol>
      {pause && canStop && !stopInComposer ? <button type="button" disabled={stopping} onClick={onStop}>Stop this instruction</button> : null}
    </details> : null}
  </section>
}
