import type { WorkAggregateView } from "../product/contracts"
import { queryActivityName } from "../product/instruction-event-model"

type Step = WorkAggregateView["objectiveSteps"][number]
export type Activity = { id: string; title: string; detail: string; completedAt: string | null; tone: "waiting" | "failure" | "active" | "neutral" }

const actions = new Map([
  ["search_web", "Public web search"], ["computer_task", "Browser task"],
  ["check:objective_success", "Completion check"], ["wait:event", "Waiting for a change"],
  ["begin_ic_preparation", "Investment committee preparation"], ["create_task", "Task creation"],
  ["send_email", "Email delivery"], ["draft_email", "Email draft"],
])
function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// Use the saved decision and linked execution only for naming a step. Never
// display a planner explanation, model output, raw payload or speculative plan.
function stepTitle(step: Step, work: WorkAggregateView) {
  const capability = object(step.observation).capability
  const decision = object(step.decision)
  const query = step.queryExecutionId && work.queryExecutions.find(item => item.id === step.queryExecutionId)
  const action = step.domainActionId && work.actions.find(item => item.id === step.domainActionId)
  const intent = query ? query.intent : typeof capability === "string" && capability.startsWith("query:")
    ? capability.slice(6) : object(decision.request).intent
  if (typeof intent === "string") return queryActivityName(intent) ?? "Source check"
  const kind = action ? action.actionType : capability ?? decision.actionType
  if (typeof kind === "string" && actions.has(kind)) return actions.get(kind)!
  switch (step.decisionKind) {
    case "query": return "Source check"
    case "action": return "Workspace action"
    case "wait": return "Scheduled check"
    case "complete": return "Completion check"
    case "block": return "Checking requirements"
    case "fail": return "Execution check"
    default: return step.phase === "inspecting" ? "Workspace review" : "Next step selection"
  }
}

function stepState(step: Step): Pick<Activity, "detail" | "tone"> {
  const outcome = step.iterationOutcome
  const state = step.executionState
  if (outcome === "cancelled" || state === "cancelled") return { detail: "Cancelled", tone: "neutral" }
  if (outcome === "blocked") return { detail: "Blocked", tone: "waiting" }
  if (outcome === "awaiting_approval") return { detail: "Needs approval", tone: "waiting" }
  if (state === "reconciliation_required") return { detail: "Result needs confirmation", tone: "waiting" }
  if (step.failure || outcome === "failed" || state === "failed") return { detail: "Failed", tone: "failure" }
  if (outcome === "waiting" || state === "waiting") return { detail: "Waiting", tone: "waiting" }
  if (step.completedAt || state === "completed") return { detail: "Step finished", tone: "neutral" }
  if (state === "scheduled") return { detail: "Scheduled", tone: "neutral" }
  return { detail: step.phase === "observing" ? "Checking the result" : "In progress", tone: "active" }
}

export function objectiveActivity(work: WorkAggregateView | null): Activity[] {
  const loop = work?.objectiveLoop
  if (!work?.read?.complete || !loop || loop.workId !== work.work.id) return []
  return work.objectiveSteps.filter(step => step.workId === work.work.id && step.objectiveLoopId === loop.id
    && step.objectiveRevision === loop.revision && step.executionState !== "superseded")
    .sort((a, b) => a.stepNumber - b.stepNumber)
    .map(step => ({ id: step.id, title: stepTitle(step, work), completedAt: step.completedAt, ...stepState(step) }))
}
