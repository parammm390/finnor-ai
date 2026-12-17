import { modelConfigurationMessage } from "../lib/user-message"
import { instructionEventDisplay, instructionTerminalPhase } from "../product/instruction-event-model"
import type { InstructionTraceSnapshot } from "../runtime/instruction-events"

const preparing = ["received", "understanding", "planning", "ready", "actionable"]

export function watchAdmission(watch?: { status: string; objectiveLoopId?: string; workId?: string }) {
  if (!watch) return null
  if (watch.status === "not_started") return "Watch not started. Check the deal and cutoff. The draft was not sent."
  if (watch.status === "expired") return "Watch expired. The draft was not sent."
  if (watch.status === "queued" && watch.objectiveLoopId && watch.workId) {
    return "Watch queued at submission, not confirmed running. The draft was not sent."
  }
  return "Check the saved watch status. The draft was not sent."
}

// A route root alone cannot tell us whether a Work fence is required.
export function canReadCanvas(threadId: string | null, loadedId: string | undefined, hasRoot: boolean, worldMode: boolean) {
  return threadId ? loadedId === threadId : hasRoot || worldMode
}

export function completedInstructionForWork(trace: InstructionTraceSnapshot | null, workId: string | null): string | null {
  return workId && trace?.lifecycle?.workId === workId && trace.lifecycle.status === "completed" ? trace.instructionId : null
}

// Only offer a copy of the question for a failed reply. Never turn an
// instruction that may have dispatched an action into a new send.
export function failedModelReply(trace: InstructionTraceSnapshot | null) {
  if (!trace?.terminal || trace.phase !== "failed" || trace.lifecycle?.status !== "failed") return null
  const failure = trace.events.at(-1)
  const planning = trace.events.at(-2)
  if (failure?.phase !== "failed" || failure.payload.actionId || planning?.phase !== "planning" ||
    planning.payload.route !== "conversation" || !modelConfigurationMessage(failure.payload.error)) return null
  return trace.lifecycle.workId
}

export function isAssignmentBlock(reason: string | null, failure?: unknown) {
  return Boolean(failure && typeof failure === "object" && "code" in failure && failure.code === "WORKFORCE_ASSIGNMENT_UNAVAILABLE")
    || /No (?:configured,? )?enabled AgentProfileRevision is eligible/i.test(reason ?? "")
}

export function objectiveReasonForDisplay(reason: string | null, failure?: unknown): string | null {
  if (isAssignmentBlock(reason, failure)) {
    return "No available AI worker can take the next step. Ask your workspace admin to check worker availability and limits."
  }
  return reason
}

export function investigationProgress({ submitting, trace, workStatus, hasPendingReview, blockedReason }: {
  submitting: boolean
  trace: InstructionTraceSnapshot | null
  workStatus: string | null
  hasPendingReview: boolean
  blockedReason?: string | null
}): { title: string; detail: string } | null {
  if (submitting) return { title: "Sending your request", detail: "Progress will appear here once your request is received." }
  const status = workStatus ?? trace?.lifecycle?.status
  const terminal = instructionTerminalPhase(status)
  if (terminal && terminal !== "failed") return null
  if (hasPendingReview || status === "awaiting_approval")
    return { title: "Needs your review", detail: "Open the Thread to review the pending action." }
  if (status === "blocked") return { title: "Work is blocked", detail: blockedReason ?? "Check the Thread or open work details to see what’s blocking it." }
  if (status === "failed" && failedModelReply(trace))
    return { title: "Couldn’t generate a reply", detail: "Your question is saved in the thread. You can edit it and choose another available model." }
  if (status === "recovery" || status === "failed" || (!workStatus && trace?.terminal && trace.phase === "failed"))
    return { title: "Work needs attention", detail: "Open the Thread to see the available recovery options." }
  if (!workStatus && trace?.terminal) return null
  const latest = trace?.terminal ? undefined : trace?.events.at(-1)
  if (latest?.phase === "clarification_required")
    return { title: "Needs your input", detail: instructionEventDisplay(latest).detail ?? "Open the Thread to see what’s needed." }
  if (status === "waiting") return { title: "Work is waiting", detail: "Check the Thread or open work details to see what’s needed." }
  if (latest?.phase === "verifying") return { title: "Checking the result", detail: "CENTROPY is verifying the work before reporting back." }
  if (status === "executing" || (latest && ["dispatched", "executing", "step_progress"].includes(latest.phase)))
    return { title: "Working on your request", detail: latest?.phase === "step_progress" ? instructionEventDisplay(latest).detail ?? "Results will appear when they’re available." : "Results will appear when they’re available." }
  if (preparing.includes(status ?? "") || latest)
    return { title: "Preparing your request", detail: "CENTROPY is determining the next step." }
  return null
}
