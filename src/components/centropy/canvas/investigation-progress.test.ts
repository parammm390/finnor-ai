import { describe, expect, it } from "vitest"
import type { InstructionEvent } from "../product/instruction-event-model"
import { investigationProgress } from "./investigation-progress"
import { inFlightAtomicStopId } from "../thread/ExecutionObject"

const idle = { submitting: false, trace: null, workStatus: null, hasPendingReview: false }

function trace(phase: InstructionEvent["phase"], payload: InstructionEvent["payload"] = {}) {
  return { instructionId: "instruction", lifecycle: null, phase, sequence: 1,
    terminal: false, transport: "sse" as const, error: null,
    events: [{ phase, payload, seq: 1, createdAt: "2026-12-08T20:25:36Z" }] }
}

describe("Investigation Canvas progress", () => {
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
