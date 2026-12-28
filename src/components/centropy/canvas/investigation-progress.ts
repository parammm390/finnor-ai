import { isPeWorldRootRef } from "../pe/contracts"
import type { WorkAggregateView } from "../product/contracts"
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

export function assignmentBlock(reason: string | null, observation: unknown) {
  if (!observation || typeof observation !== "object" || !("workforceStatus" in observation)
    || observation.workforceStatus !== "unassigned" || !("ineligibility" in observation)) return null
  const evidence = observation.ineligibility
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return null
  const rows: unknown[] = Object.values(evidence)
  if (!rows.every(row => Array.isArray(row) && row.length && row.every(code => typeof code === "string"))) return null
  // Older steps stored only the node kind. Only accept an exact single-capability reason.
  const legacy = /^No enabled AgentProfileRevision is eligible for ([a-z0-9_:.-]+)\.$/.exec(reason ?? "")?.[1]
  const value = "capability" in observation ? observation.capability : null
  const capability = typeof value === "string" && !["query", "check", "wait"].includes(value) ? value : legacy
  const check = capability === "check:objective_success"
  const task = check ? "verify completion"
    : capability === "wait:event" ? "schedule the next check or watch for changes"
    : capability === "search_web" ? "search the public web"
    : capability === "query:pe_world_state" ? "read the selected deal’s records"
    : capability === "computer_task" ? "use the browser"
    : typeof capability === "string" && /^query:[a-z0-9_]{1,90}$/.test(capability)
    ? "read " + capability.slice(6).replaceAll("_", " ") : "perform this step"
  if (!rows.length) return {
    task, capability, missingPermission: false,
    canReviewVerifier: check && (!reason || legacy === capability),
    detail: `No active specialist was available to ${task}. Review specialist access before continuing this Work.`,
  }
  const matching = (rows as string[][]).filter(row => !row.includes("CAPABILITY_NOT_GRANTED"))
  const causes = new Set(matching.flat())
  const detail = !matching.length ? `No active specialist has permission to ${task}. Review the required permissions before continuing.`
    : causes.has("POLICY_PROHIBITED") ? "Workspace policy blocks this step. Review the policy with an authorized owner."
    : causes.has("REPEATED_WORKER_FAILURE") ? "A specialist failed repeatedly on this step. Review its previous attempts before continuing."
    : causes.has("AUTONOMY_BUDGET_EXHAUSTED") ? "A specialist reached a work limit. Review the remaining budget and deadline before continuing."
    : causes.has("MODEL_ROUTE_UNAVAILABLE") ? "The required model route was unavailable. Check the specialist’s model connection."
    : "The step could not be assigned. Review the current plan and specialist access."
  return { canReviewVerifier: false, detail, task, capability, missingPermission: !matching.length }
}

export function objectiveReasonForDisplay(reason: string | null, failure?: unknown, observation?: unknown): string | null {
  if (isAssignmentBlock(reason, failure)) {
    return assignmentBlock(reason, observation)?.detail ?? "The step could not be assigned. Open the Work to review its specialist permissions and limits."
  }
  return reason
}

type AssignmentStep = Pick<WorkAggregateView["objectiveSteps"][number], "failure" | "observation" | "planRevisionId">

export function objectiveBlockForDisplay(reason: string | null, steps: readonly AssignmentStep[]) {
  const last = steps.at(-1)
  const fallback = {
    detail: objectiveReasonForDisplay(reason, last?.failure, last?.observation),
    canReviewVerifier: assignmentBlock(reason, last?.observation)?.canReviewVerifier === true,
  }
  if (!last?.planRevisionId || !isAssignmentBlock(reason, last.failure)) return fallback

  const records = recentAssignmentBlocks(steps)
  if (!records.length) return { ...fallback, canReviewVerifier: false }
  const details = new Set(records.map(block => block.detail))
  if (details.size < 2) return fallback
  const missing = new Set(records.filter(block => block.missingPermission).map(block => block.task))
  if (missing.size > 1) {
    const tasks = new Intl.ListFormat("en", { type: "conjunction" }).format(missing)
    const other = new Set(records.filter(block => !block.missingPermission).map(block => block.detail))
    return { detail: ["Specialists need permission to " + tasks + ".", ...other].join(" "), canReviewVerifier: false }
  }
  return { detail: [...details].join(" "), canReviewVerifier: false }
}

// Evidence is valid only for the uninterrupted failure sequence on this plan.
// A replan, a successful retry or malformed evidence ends the comparison.
function recentAssignmentBlocks(steps: readonly AssignmentStep[]) {
  const revision = steps.at(-1)?.planRevisionId
  const blocks: NonNullable<ReturnType<typeof assignmentBlock>>[] = []
  if (!revision) return blocks
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]
    if (step?.planRevisionId !== revision || !isAssignmentBlock(null, step.failure)) break
    const failure = step.failure
    const reason = failure && typeof failure === "object" && "reason" in failure && typeof failure.reason === "string"
      ? failure.reason : null
    const block = assignmentBlock(reason, step.observation)
    if (!block) return []
    blocks.push(block)
  }
  return blocks.reverse()
}

export function permissionsForReview(steps: readonly AssignmentStep[]) {
  const tasks = new Map<string, string>()
  for (const block of recentAssignmentBlocks(steps)) {
    if (block.capability && block.task !== "perform this step") tasks.set(block.capability, block.task)
  }
  return [...tasks].map(([capability, task]) => ({ capability, task }))
}

// A clarified scope can be newer than the input's original selection. Only
// the current active plan may bind that response to a particular deal.
export function confirmedDeal(work: WorkAggregateView | null) {
  const input = work?.inputs?.at(-1)
  if (!input || !work?.read?.complete || work.objectiveLoop?.workId !== work.work.id) return null
  const plans = work.planRevisions.filter(p => p.status === "active")
  const snapshot = plans.length === 1 ? plans[0].planningSnapshot : null
  if (!snapshot || typeof snapshot !== "object" || !("workId" in snapshot) || snapshot.workId !== work.work.id ||
    !("workInputId" in snapshot) || snapshot.workInputId !== input.id || !("businessRoot" in snapshot)) return null
  const root = snapshot.businessRoot
  if (!isPeWorldRootRef(root) || root.entityType !== "pe_deal" ||
    !work.objectiveLoop.objective.endsWith("\nDeal: " + root.entityId)) return null
  return root
}

export function currentWait(work: WorkAggregateView | null) {
  const loop = work?.objectiveLoop
  if (!work?.read?.complete || work.work.status !== "waiting" || !loop || loop.state !== "waiting" || loop.workId !== work.work.id) return null
  const pending = work.eventWaits.filter(wait => wait.status === "waiting")
  if (pending.length !== 1) return null
  const [wait] = pending
  if (wait.workId !== loop.workId || wait.objectiveLoopId !== loop.id || wait.objectiveRevision !== loop.revision ||
    !work.planRevisions.some(plan => plan.status === "active" && plan.id === wait.planRevisionId)) return null
  if (wait.expectedEventType === "document.source_revision") {
    return { title: "Watching for revisions", detail: "The next check starts when the selected document changes.", document: true }
  }
  if (wait.expectedEventType !== "deadline.reached" || !wait.deadlineAt || !Number.isFinite(Date.parse(wait.deadlineAt))) return null
  const when = new Date(wait.deadlineAt).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  })
  return { title: "Check scheduled", detail: "Scheduled for " + when + ". You can keep working in this thread.", document: false }
}

export function investigationProgress({ submitting, trace, workStatus, hasPendingReview, blockedReason, waiting, latestStep }: {
  submitting: boolean
  trace: InstructionTraceSnapshot | null
  workStatus: string | null
  hasPendingReview: boolean
  blockedReason?: string | null
  waiting?: ReturnType<typeof currentWait>
  latestStep?: { title: string; detail: string }
}): { title: string; detail: string } | null {
  if (submitting && !trace?.events.length) return { title: "Sending your request", detail: "Waiting for the workspace to confirm receipt." }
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
  if (status === "waiting" && waiting) return { title: waiting.title, detail: waiting.detail }
  const latest = trace?.terminal ? undefined : trace?.events.at(-1)
  if (latest?.phase === "clarification_required")
    return { title: "Needs your input", detail: instructionEventDisplay(latest).detail ?? "Open the Thread to see what’s needed." }
  if (status === "waiting") return { title: "Work is waiting", detail: "Check the Thread or open work details to see what’s needed." }
  if (latestStep) return { title: latestStep.title, detail: latestStep.detail }
  if (latest) {
    const step = instructionEventDisplay(latest)
    return { title: step.title, detail: step.detail ?? "Last update at " + new Date(latest.createdAt).toLocaleTimeString() }
  }
  if (status === "executing")
    return { title: "Waiting for the next update", detail: "The current run is active. No new step has been recorded yet." }
  if (preparing.includes(status ?? ""))
    return { title: status === "planning" ? "Planning the next step" : "Request received", detail: "Waiting for the first recorded step." }
  return null
}

export function missingSearchPermission(observation: unknown): boolean {
  if (!observation || typeof observation !== "object" || !("capability" in observation)
    || observation.capability !== "search_web" || !assignmentBlock(null, observation)
    || !("ineligibility" in observation) || !observation.ineligibility || typeof observation.ineligibility !== "object") return false
  return Object.values(observation.ineligibility).every(row => Array.isArray(row) && row.length === 1 && row[0] === "CAPABILITY_NOT_GRANTED")
}
