import type { InstructionTraceSnapshot } from "./instruction-events"

export type PresenceState = "IDLE" | "LISTENING" | "UNDERSTANDING" | "PLANNING" | "WORKING" | "DELEGATING" | "WAITING" | "APPROVAL_REQUIRED" | "VERIFYING" | "COMPLETED" | "BLOCKED" | "FAILED"

const PHASE_STATE: Record<string, PresenceState> = {
  received: "UNDERSTANDING", context_retrieved: "UNDERSTANDING",
  planning: "PLANNING", plan_ready: "PLANNING",
  clarification_required: "WAITING", action_created: "WORKING", action_gated: "APPROVAL_REQUIRED",
  dispatched: "DELEGATING", executing: "WORKING", step_progress: "WORKING",
  verifying: "VERIFYING", verified: "VERIFYING", completed: "COMPLETED", failed: "FAILED", cancelled: "BLOCKED",
}

/** Presence reflects recorded runtime state, never an invented thinking timer. */
export function presenceFromRuntime(input: { voiceListening: boolean; submitting: boolean; trace: InstructionTraceSnapshot | null; workStatus: string | null }): PresenceState {
  if (input.voiceListening) return "LISTENING"
  const workStatus = input.trace?.lifecycle ? input.trace.lifecycle.status : input.workStatus
  if (workStatus === "superseded") return "IDLE"
  if (workStatus === "failed") return "FAILED"
  if (workStatus === "cancelled") return "BLOCKED"
  if (workStatus === "completed") return "COMPLETED"
  if (input.trace?.phase && ["completed", "failed", "cancelled"].includes(input.trace.phase) && !input.trace.terminal) return workStatus === "awaiting_approval" ? "APPROVAL_REQUIRED" : workStatus === "waiting" ? "WAITING" : workStatus === "blocked" ? "BLOCKED" : "WORKING"
  if (input.trace?.phase) return PHASE_STATE[input.trace.phase] ?? "WAITING"
  return input.submitting ? "UNDERSTANDING" : "IDLE"
}
