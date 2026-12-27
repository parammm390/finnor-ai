import { dealListEntries } from "../../../../finnor-os/packages/shared-types/src/operational-query-presentation"
import { describe, expect, it } from "vitest"
import type { InstructionEvent } from "../product/instruction-event-model"
import { permissionsForReview, assignmentBlock, canReadCanvas, completedInstructionForWork, failedModelReply, investigationProgress, objectiveBlockForDisplay, objectiveReasonForDisplay, watchAdmission } from "./investigation-progress"
import { readAnswerResult, readThreadClosing } from "./answer-result"
import { LoadedConversationThreadSchema } from "../thread/thread-contract"
import { inFlightStopId, readExecution } from "../thread/ExecutionObject"

const idle = { submitting: false, trace: null, workStatus: null, hasPendingReview: false }

it("only displays the authenticated closing evidence for the exact active turn", () => {
  const workId = crypto.randomUUID(), threadId = crypto.randomUUID(), dealId = crypto.randomUUID()
  const workInputId = crypto.randomUUID(), asOf = "2026-03-21T10:00:00.000Z"
  const execution = { id: crypto.randomUUID(), workId, workInputId, status: "succeeded", executionKey: "private" }
  const evidence = {
    kind: "operational_query_result", intent: "closing_readiness", status: "ok", dealId, asOf, execution,
    source: { kind: "canonical_postgres" }, count: 1, page: { returned: 1, hasMore: false, truncated: false },
    truncated: false, eligible: false, verifiedClosing: { status: "NOT_REGISTERED", programme: "private" },
    blockingConditions: [{ id: crypto.randomUUID(), state: "pending", condition: "Get waiver" }],
    failedConditions: [], unverifiedClosingItems: [], relevantFindings: [], relevantDealRisks: [], epistemicWarnings: [],
  }
  const thread = LoadedConversationThreadSchema.parse({
    thread: { id: threadId, activeWorkId: workId, title: null, summary: null, revision: 1, activeObjectiveLoopId: null,
      lastActivityAt: asOf, createdAt: asOf, summaryThroughSequence: 0, activeReferences: [], unresolvedReferences: [], outcomeRefs: [] },
    messages: [{ id: crypto.randomUUID(), threadId, sequence: 2, role: "assistant", channel: "text", createdAt: asOf,
      originalText: "Blocked", hydratedText: "Blocked", workId, workInputId, instructionId: crypto.randomUUID(),
      resolutionSnapshot: null, resolutionProvenance: [], companyTruthSnapshot: null,
      outcomeRefs: [{ kind: "work_query", intent: evidence.intent, asOf }],
      closingSnapshot: { dealId, asOf, name: "Project", formats: [], evidence } }],
  })
  const result = readThreadClosing(thread, workId)
  expect(result?.record.blockingConditions[0].condition).toBe("Get waiver")
  expect(JSON.stringify(result)).not.toContain("private")
  expect(readThreadClosing(thread, crypto.randomUUID())).toBeNull()
  const turn = thread.messages[0]
  for (const change of [{ workInputId: crypto.randomUUID() }, { hydratedText: null }, { outcomeRefs: [] },
    { closingSnapshot: { ...turn.closingSnapshot!, dealId: crypto.randomUUID() } }]) {
    expect(readThreadClosing({ ...thread, messages: [{ ...turn, ...change }] }, workId)).toBeNull()
  }
})

it("reports separate watch admission without implying delivery or active monitoring", () => {
  expect(watchAdmission()).toBeNull()
  expect(watchAdmission({ status: "queued" })).not.toContain("queued")
  expect(watchAdmission({ status: "not_started" })).toBe("Watch not started. Check the deal and cutoff. The draft was not sent.")
  expect(watchAdmission({ status: "expired" })).toBe("Watch expired. The draft was not sent.")
  expect(watchAdmission({ status: "queued", objectiveLoopId: "loop", workId: "work" }))
    .toBe("Watch queued at submission, not confirmed running. The draft was not sent.")
})

it("waits for the selected thread even when an explicit root could open a committee-only read", () => {
  for (const world of [false, true]) {
    expect(canReadCanvas("next", undefined, true, world)).toBe(false)
    expect(canReadCanvas("next", "prior", true, world)).toBe(false)
    expect(canReadCanvas("next", "next", false, world)).toBe(true)
    expect(canReadCanvas(null, undefined, true, world)).toBe(true)
  }
  expect(canReadCanvas(null, undefined, false, false)).toBe(false)
})

function trace(phase: InstructionEvent["phase"], payload: InstructionEvent["payload"] = {}) {
  return { instructionId: "instruction", lifecycle: null, phase, sequence: 1,
    terminal: false, transport: "sse" as const, error: null,
    events: [{ phase, payload, seq: 1, createdAt: "2026-12-08T20:25:36Z" }] }
}

describe("Investigation Canvas progress", () => {
  it("explains a database access failure without printing internal schema names", () => {
    const failed = trace("failed", { error: "permission denied for schema public" })
    const detail = readExecution({ ...failed, terminal: true }).display?.detail
    expect(detail).toContain("service configuration")
    expect(detail).not.toContain("schema")
  })

  it("offers editing only for a terminal conversation failure before dispatch", () => {
    const plan = trace("planning", { route: "conversation" })
    const failed = trace("failed", { error: "LLM_CONTEXT_UNKNOWN_CAPACITY: custom:route:answer:text" })
    const reply = { ...failed, terminal: true, lifecycle: { status: "failed", workId: "work" },
      events: [...plan.events, { ...failed.events[0], seq: 2 }] }
    expect(failedModelReply(reply)).toBe("work")
    expect(readExecution(reply).display?.detail).toContain("Choose another available model")
    expect(readExecution(reply).display?.detail).not.toContain("custom:route")
    expect(investigationProgress({ ...idle, trace: reply })?.title).toBe("Couldn’t generate a reply")
    expect(failedModelReply({ ...reply, terminal: false })).toBeNull()
    expect(failedModelReply({ ...reply, lifecycle: { status: "superseded", workId: "work" } })).toBeNull()
    expect(failedModelReply({ ...reply, events: [...trace("dispatched").events, ...failed.events] })).toBeNull()
    expect(failedModelReply({ ...reply, events: [...trace("planning", { route: "objective" }).events, ...failed.events] })).toBeNull()
  })

  it("keeps the composer usable when the last event is planning but the Work is blocked", () => {
    const result = readExecution(trace("plan_ready"), "blocked")
    expect(result.status?.tone).toBe("waiting")
    expect(result.stopInComposer).toBe(false)
    expect(result.canStop).toBe(true)
  })

  it("reopens only a complete query for this Work and its current input", () => {
    const id = crypto.randomUUID(), input = crypto.randomUUID(), dealId = crypto.randomUUID(), queryId = crypto.randomUUID()
    const intent = "open_requests", asOf = "2026-12-14T11:00:00Z"
    const result = { kind: "operational_query_result", intent, asOf, count: 1, truncated: false, status: "ok",
      page: { returned: 1, hasMore: false, truncated: false }, source: { kind: "canonical_postgres", tables: ["pe_requests"] },
      execution: { id: queryId, workId: id, workInputId: input, status: "succeeded" },
      rows: [{ id: crypto.randomUUID(), dealId, requestText: "Obtain waiver", requiresAcceptedDeliverable: true, state: "open" }] }
    const finalOutcome = { kind: "operational_query", query: { request: { intent, dealId }, result, metadata: { queryId, source: "postgresql" } } }
    const saved = { work: { id, status: "completed", updatedAt: asOf, finalOutcome },
      inputs: [{ id: input, contextSnapshot: null }], read: { complete: true, truncatedTables: [], limit: 50 },
      queryExecutions: [{ id: queryId, intent, status: "succeeded", resultSummary: null }] }
    expect(readAnswerResult(saved)?.text).toContain("Obtain waiver")
    expect(readAnswerResult(saved)?.text).toContain("accepted deliverable")
    expect(readAnswerResult({ ...saved, inputs: [{ id: crypto.randomUUID(), contextSnapshot: null }] })).toBeNull()
    expect(readAnswerResult({ ...saved, work: { ...saved.work, id: crypto.randomUUID() } })).toBeNull()
    expect(readAnswerResult({ ...saved, queryExecutions: [] })).toBeNull()
    expect(readAnswerResult({ ...saved, read: { ...saved.read, complete: false } })).toBeNull()
    result.rows[0]!.dealId = crypto.randomUUID()
    expect(readAnswerResult(saved)).toBeNull()
  })

  it("preserves every saved risk, prioritizes the critical one and rejects rows from another deal", () => {
    const id = crypto.randomUUID(), input = crypto.randomUUID(), dealId = crypto.randomUUID(), queryId = crypto.randomUUID()
    const intent = "open_deal_risks", asOf = "2026-12-14T11:00:00Z"
    const rows = Array.from({ length: 8 }, (_, i) => ({
      id: crypto.randomUUID(), dealId, statement: "Exposure " + (i + 1), state: "open",
      severity: i === 7 ? "critical" : "low", response: i === 7 ? "Obtain consent" : "", epistemicWarnings: [],
    }))
    const result = { kind: "operational_query_result", intent, asOf, count: rows.length, truncated: true, status: "ok",
      page: { returned: rows.length, hasMore: true, truncated: true }, source: { kind: "canonical_postgres", tables: ["pe_deal_risks"] },
      execution: { id: queryId, workId: id, workInputId: input, status: "succeeded" }, rows }
    const finalOutcome = { kind: "operational_query", query: { request: { intent, dealId }, result, metadata: { queryId, source: "postgresql" } } }
    const saved = { work: { id, status: "completed", updatedAt: asOf, finalOutcome },
      inputs: [{ id: input, contextSnapshot: null }], read: { complete: true, truncatedTables: [], limit: 50 },
      queryExecutions: [{ id: queryId, intent, status: "succeeded", resultSummary: null }] }
    const answer = readAnswerResult(saved)
    expect(answer?.text).toMatch(/Exposure 8[\s\S]*Obtain consent[\s\S]*Exposure 1/)
    expect(answer?.text).toContain("3 more in the saved result")
    expect(answer?.text).toContain("Only part of the source")
    if (answer?.record?.intent !== "open_deal_risks") throw Error("Missing saved risks")
    expect(dealListEntries(answer.record).map(e => e.label)).toEqual([8, 1, 2, 3, 4, 5, 6, 7].map(i => "Exposure " + i))
    expect(rows[0]!.statement).toBe("Exposure 1")
    rows[6]!.dealId = crypto.randomUUID()
    expect(readAnswerResult(saved)).toBeNull()
  })

  it("separates missing verification profiles from denied grants, limits and provider failures", () => {
    const reason = "No enabled AgentProfileRevision is eligible for check:objective_success."
    const observation = { workforceStatus: "unassigned", capability: "check", ineligibility: {} }
    expect(assignmentBlock(reason, observation)?.canReviewVerifier).toBe(true)
    expect(assignmentBlock(reason, { ...observation, capability: "query:closing_readiness" })?.canReviewVerifier).toBe(false)
    expect(assignmentBlock(reason, { ...observation, workforceStatus: "human_required" })).toBeNull()
    expect(assignmentBlock(reason, { ...observation, ineligibility: { bad: "missing" } })).toBeNull()
    for (const [code, detail] of [["CAPABILITY_NOT_GRANTED", "permission"], ["MODEL_ROUTE_UNAVAILABLE", "model route"],
      ["REPEATED_WORKER_FAILURE", "failed repeatedly"], ["AUTONOMY_BUDGET_EXHAUSTED", "work limit"], ["POLICY_PROHIBITED", "policy"]]) {
      const record = { ...observation, ineligibility: { unrelated: ["CAPABILITY_NOT_GRANTED"], privateId: [code] } }
      expect(assignmentBlock(reason, record)?.canReviewVerifier).toBe(false)
      expect(objectiveReasonForDisplay(reason, null, record)).toContain(detail)
      expect(objectiveReasonForDisplay(reason, null, record)).not.toContain("privateId")
    }
  })

  it("explains a workforce blocker without exposing internal profile configuration", () => {
    const detail = "The step could not be assigned. Open the Work to review its specialist permissions and limits."
    expect(objectiveReasonForDisplay(null, { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE" })).toBe(detail)
    expect(objectiveReasonForDisplay("No configured, enabled AgentProfileRevision is eligible for the selected PlanNode.")).toBe(detail)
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
  it("offers Stop only for the pending instruction with a confirmed Work or atomic route", () => {
    const conversation = { ...trace("planning", { route: "conversation" }), lifecycle: { workId: "work", status: "planning" } }
    expect(inFlightStopId(conversation, "instruction")).toBe("instruction")
    expect(inFlightStopId(conversation, "different")).toBeNull()
    expect(inFlightStopId({ ...conversation, lifecycle: { workId: "work", status: "completed" } }, "instruction")).toBeNull()
    const atomic = trace("planning", { route: "atomic_effect" })
    expect(inFlightStopId(atomic, "instruction")).toBe("instruction")
    expect(inFlightStopId(atomic, "another")).toBeNull()
    expect(inFlightStopId({ ...atomic, terminal: true }, "instruction")).toBeNull()
    expect(inFlightStopId(trace("planning", { route: "conversation" }), "instruction")).toBeNull()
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
    expect(investigationProgress({ ...idle, workStatus: "executing", trace: failedTrace })?.title).toBe("Waiting for the next update")
    expect(investigationProgress({ ...idle, workStatus: "completed", trace: failedTrace })).toBeNull()
  })
})

it("shows every current denial without disclosing candidate IDs or suggesting a verifier-only fix", () => {
  const denied = (capability: string, planRevisionId = "current") => ({
    planRevisionId,
    failure: { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE", reason: `No enabled AgentProfileRevision is eligible for ${capability}.` },
    observation: { workforceStatus: "unassigned", capability: capability.split(":")[0], ineligibility: { privateId: ["CAPABILITY_NOT_GRANTED"] } },
  })
  const last = denied("check:objective_success")
  const steps = [denied("query:open_requests", "old"), denied("query:deal_context"), last]
  const block = objectiveBlockForDisplay(last.failure.reason, steps)
  expect(block.detail).toBe("Specialists need permission to read deal context and verify completion.")
  expect(permissionsForReview(steps)).toEqual([
    { capability: "query:deal_context", task: "read deal context" },
    { capability: "check:objective_success", task: "verify completion" },
  ])
  expect(permissionsForReview([...steps, { ...last, observation: null }])).toEqual([])
  expect(permissionsForReview([...steps, { ...last, failure: null }, last])).toHaveLength(1)
  const policy = { ...last, observation: { ...last.observation, ineligibility: { hidden: ["POLICY_PROHIBITED"] } } }
  const mixed = objectiveBlockForDisplay(null, [...steps, policy])
  expect(mixed.detail).toContain("Workspace policy blocks this step.")
  expect(mixed.detail).not.toMatch(/privateId|hidden|CAPABILITY_NOT_GRANTED/)
  expect(block.detail).toContain("verify completion")
  expect(block.detail).not.toMatch(/open requests|privateId|AgentProfile|query:/)
  expect(block.canReviewVerifier).toBe(false)
  expect(objectiveBlockForDisplay(last.failure.reason, [...steps, { ...last, failure: null }, last]).detail).not.toContain("deal context")
})

it.each([["search_web", "search the public web"], ["computer_task", "use the browser"]])(
  "names the missing permission for %s without offering an unrelated grant", (capability, task) => {
    const block = assignmentBlock(null, { workforceStatus: "unassigned", capability, ineligibility: { worker: ["CAPABILITY_NOT_GRANTED"] } })
    expect(block?.detail).toContain("permission to " + task)
    expect(block?.canReviewVerifier).toBe(false)
  })

it("reports the actual active revision without claiming that an unassigned read succeeded", async () => {
  const { objectiveActivity } = await import("./objective-activity")
  const step = { workId: "work", objectiveLoopId: "loop", objectiveRevision: 2, decisionKind: "query", phase: "finished",
    decision: { request: { intent: "closing_readiness", query: "secret" }, reason: "secret" },
    completedAt: "2026-01-01T00:00:00Z" }
  const work = { read: { complete: true }, work: { id: "work" },
    objectiveLoop: { id: "loop", workId: "work", revision: 2 },
    objectiveSteps: [
      { ...step, stepNumber: 1, id: "old", objectiveRevision: 1 },
      { ...step, stepNumber: 2, id: "wrong", workId: "another" },
      { ...step, stepNumber: 3, id: "unused", executionState: "superseded" },
      { ...step, stepNumber: 5, id: "blocked", iterationOutcome: "blocked", failure: { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE" },
        observation: { capability: "query:pe_world_state", private: "secret" } },
      { ...step, stepNumber: 4, id: "read", iterationOutcome: "continue" },
    ],
  } as unknown as import("../product/contracts").WorkAggregateView
  const activity = objectiveActivity(work)
  expect(activity.map(row => [row.title, row.detail])).toEqual([["Closing readiness", "Step finished"], ["Deal records", "Blocked"]])
  expect(JSON.stringify(activity)).not.toContain("secret")
  expect(investigationProgress({ ...idle, workStatus: "blocked", latestStep: activity.at(-1) })?.title).toBe("Work is blocked")
  expect(investigationProgress({ ...idle, workStatus: "executing", latestStep: activity[0] })?.title).toBe("Closing readiness")
  expect(objectiveActivity({ ...work, read: { ...work.read!, complete: false } })).toEqual([])
})
