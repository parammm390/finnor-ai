import { describe, expect, it } from "vitest"
import type { InstructionEvent } from "../product/instruction-event-model"
import { completedInstructionForWork, investigationProgress, objectiveReasonForDisplay } from "./investigation-progress"
import { readAnswerResult } from "./answer-result"
import { inFlightAtomicStopId } from "../thread/ExecutionObject"

const idle = { submitting: false, trace: null, workStatus: null, hasPendingReview: false }

function trace(phase: InstructionEvent["phase"], payload: InstructionEvent["payload"] = {}) {
  return { instructionId: "instruction", lifecycle: null, phase, sequence: 1,
    terminal: false, transport: "sse" as const, error: null,
    events: [{ phase, payload, seq: 1, createdAt: "2026-12-08T20:25:36Z" }] }
}

describe("Investigation Canvas progress", () => {
  it("explains a workforce blocker without exposing internal profile configuration", () => {
    const detail = "No available AI worker can take the next step. Ask your workspace admin to check worker availability and limits."
    expect(objectiveReasonForDisplay(null, { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE" })).toBe(detail)
    expect(investigationProgress({ ...idle, workStatus: "blocked", blockedReason:
      objectiveReasonForDisplay("No enabled AgentProfileRevision is eligible for query:closing_readiness.") })).toEqual({
      title: "Work is blocked", detail,
    })
  })

  it("shows a verified Objective summary as the result, not an unverified claim", () => {
    const finalOutcome = { kind: "objective", spokenSummary: "Obtain signed lender consent", successVerification: { state: "verified" } }
    const work = { status: "completed", finalOutcome, updatedAt: "2026-12-08T20:25:36Z" }
    expect(readAnswerResult({ work })).toMatchObject({ title: "Verified result", text: finalOutcome.spokenSummary })
    expect(readAnswerResult({ work: { ...work, finalOutcome: { ...finalOutcome, successVerification: { state: "unverified" } } } })).toBeNull()
  })
  it("offers Stop before submit returns only for the matching routed atomic instruction", () => {
    const atomic = trace("planning", { route: "atomic_effect" })
    expect(inFlightAtomicStopId(atomic, "instruction")).toBe("instruction")
    expect(inFlightAtomicStopId(atomic, "another")).toBeNull()
    expect(inFlightAtomicStopId({ ...atomic, terminal: true }, "instruction")).toBeNull()
    expect(inFlightAtomicStopId(trace("planning", { route: "conversation" }), "instruction")).toBeNull()
  })

  it("uses the latest observed active phase rather than inventing a progress percentage", () => {
    expect(investigationProgress({ ...idle, submitting: true })?.title).toBe("Sending your request")
    expect(investigationProgress({ ...idle, workStatus: "executing", trace: trace("verifying") })?.title).toBe("Checking the result")
  })

  it("puts real review and clarification above background activity", () => {
    expect(investigationProgress({ ...idle, workStatus: "executing", hasPendingReview: true, trace: trace("step_progress") })?.title).toBe("Needs your review")
    expect(investigationProgress({ ...idle, workStatus: "waiting", trace: trace("clarification_required", { question: "Which deal?" }) })).toEqual({
      title: "Needs your input", detail: "Which deal?",
    })
  })

  it("does not cover a completed result with progress from earlier events", () => {
    expect(investigationProgress({ ...idle, workStatus: "completed", trace: trace("verifying") })).toBeNull()
    expect(investigationProgress(idle)).toBeNull()
  })

  it("refreshes the selected Work when its trace reports completion, not when history or another Work does", () => {
    const active = { ...trace("verifying"), lifecycle: { workId: "work", status: "executing", terminalPhase: null } } as const
    const completed = { ...active, lifecycle: { ...active.lifecycle, status: "completed", terminalPhase: "completed" } } as const
    expect(completedInstructionForWork(active, "work")).toBeNull()
    expect(completedInstructionForWork({ ...active, phase: "completed", terminal: true }, "work")).toBeNull()
    expect(completedInstructionForWork(completed, "other")).toBeNull()
    expect(completedInstructionForWork(completed, "work")).toBe("instruction")
  })

  it("keeps a canonical blocker visible after the instruction ends", () => {
    expect(investigationProgress({ ...idle, workStatus: "blocked", trace: { ...trace("failed"), terminal: true } })?.title).toBe("Work is blocked")
  })

  it("uses canonical Work state when a retry leaves the terminal instruction trace unchanged", () => {
    const failedTrace = { ...trace("failed"), terminal: true }
    expect(investigationProgress({ ...idle, trace: failedTrace })?.title).toBe("Work needs attention")
    expect(investigationProgress({ ...idle, workStatus: "executing", trace: failedTrace })?.title).toBe("Working on your request")
    expect(investigationProgress({ ...idle, workStatus: "completed", trace: failedTrace })).toBeNull()
  })
})
