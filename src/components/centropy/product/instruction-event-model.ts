import { z } from "zod"
import { modelConfigurationMessage } from "../lib/user-message"

export const MAX_INSTRUCTION_SEQUENCE = 2_147_483_647
export const InstructionTerminalPhaseSchema = z.enum(["completed", "failed", "cancelled", "superseded"])
export type InstructionTerminalPhase = z.infer<typeof InstructionTerminalPhaseSchema>

export const InstructionLifecycleSchema = z.union([
  z.object({ workId: z.string().uuid(), status: z.string().min(1) }),
  z.object({ workId: z.null(), status: z.null() }),
]).and(z.object({ terminalPhase: InstructionTerminalPhaseSchema.nullish() }))
export type InstructionLifecycle = z.infer<typeof InstructionLifecycleSchema>

export interface InstructionEventPage {
  events: InstructionEvent[]
  hasMore: boolean
  nextAfter: number | null
  lifecycle?: InstructionLifecycle
}

export interface InstructionEventDisplay {
  title: string
  detail: string | null
  tone: "neutral" | "active" | "waiting" | "success" | "failure"
}

const PHASES = [
  "received", "context_retrieved", "planning", "plan_ready", "clarification_required",
  "action_created", "action_gated", "dispatched", "executing", "step_progress",
  "verifying", "verified", "completed", "failed", "cancelled",
] as const

export const InstructionEventSchema = z.object({
  seq: z.number().int().positive().max(MAX_INSTRUCTION_SEQUENCE),
  phase: z.enum(PHASES),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().datetime(),
})
export type InstructionEvent = z.infer<typeof InstructionEventSchema>

const InstructionEventPageSchema = z.object({
  events: z.array(InstructionEventSchema),
  page: z.object({ hasMore: z.boolean(), nextAfter: z.number().int().nonnegative().max(MAX_INSTRUCTION_SEQUENCE).nullish() }),
  lifecycle: InstructionLifecycleSchema.optional(),
})

export function instructionTerminalPhase(value: string | null | undefined): InstructionTerminalPhase | null {
  return value === "completed" || value === "failed" || value === "cancelled" || value === "superseded" ? value : null
}

export function terminalEventPhase(event: Pick<InstructionEvent, "phase" | "payload">): InstructionTerminalPhase | null {
  if (event.payload.scope === "action") return null
  return event.payload.scope === "instruction" || typeof event.payload.actionId !== "string"
    ? instructionTerminalPhase(event.phase) : null
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function small(value: unknown): string | null {
  const text = string(value)
  return text ? text.slice(0, 160) : null
}

function humanize(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase())
}

export function parseInstructionEventPage(value: unknown, after?: number): InstructionEventPage | null {
  const parsed = InstructionEventPageSchema.safeParse(value)
  if (!parsed.success || (after !== undefined && (!Number.isInteger(after) || after < 0 || after > MAX_INSTRUCTION_SEQUENCE))) return null
  const { events, page, lifecycle } = parsed.data
  let previous = after
  for (const event of events) {
    if (previous !== undefined && event.seq !== previous + 1) return null
    previous = event.seq
  }
  const nextAfter = page.nextAfter ?? null
  if (page.hasMore && (!events.length || nextAfter !== events.at(-1)?.seq || (after !== undefined && nextAfter <= after))) return null
  return { events, hasMore: page.hasMore, nextAfter, ...(lifecycle ? { lifecycle } : {}) }
}

export function mergeInstructionEvents(current: InstructionEvent[], incoming: InstructionEvent[], limit = 500): { events: InstructionEvent[]; omitted: boolean } {
  const bySequence = new Map(current.map((event) => [event.seq, event]))
  for (const event of incoming) if (!bySequence.has(event.seq)) bySequence.set(event.seq, event)
  const ordered = [...bySequence.values()].sort((a, b) => a.seq - b.seq)
  return { events: ordered.slice(-limit), omitted: ordered.length > limit }
}

// Progress uses emitted stages only. Keep arbitrary tool input, model output,
// source content and internal identifiers out of the activity summary.
const stages = new Map([
  ["resolving_context", "Checking the conversation and selected records"],
  ["rechecking_source_access", "Rechecking permission to read the sources"],
  ["preparing_analysis", "Preparing the evidence for analysis"],
  ["analysing_evidence", "Analyzing the evidence"],
  ["reviewing_grounded_answer", "Checking the answer against its sources"],
  ["researching_verified_external_sources", "Researching public sources"],
  ["querying_grounded_sources", "Reading source records"],
  ["awaiting_input", "Waiting for your input"],
  ["input_may_have_left", "Checking whether the request reached the service"],
])
const querySteps = new Map([
  ["closing_readiness", ["Closing readiness", "Checking required conditions, dependencies and waivers"]],
  ["critical_dependencies", ["Critical dependencies", "Tracing what blocks each item"]],
  ["open_requests", ["Diligence requests", "Checking open requests and due dates"]],
  ["open_deal_risks", ["Deal risks", "Reading unresolved risks and responses"]],
  ["open_findings", ["Diligence findings", "Reading unresolved findings"]],
  ["deal_context", ["Deal overview", "Reading the deal record"]],
  ["deal_workstreams", ["Workstreams", "Checking workstream status"]],
  ["party_lookup", ["Directory", "Looking up matching names"]],
  ["pe_world_state", ["Deal records", "Reading the selected deal"]],
])

export function queryActivityName(intent: string) {
  return querySteps.get(intent)?.[0]
}

export function instructionEventDisplay(event: InstructionEvent): InstructionEventDisplay {
  const action = small(event.payload.actionType)
  const actionId = small(event.payload.actionId)
  const route = small(event.payload.route)
  const stage = small(event.payload.stage)
  const rawError = small(event.payload.error)
  const error = rawError && /permission denied for schema\b/i.test(rawError)
    ? "FINNOR couldn’t access the records it needed. This is a service configuration issue."
    : modelConfigurationMessage(event.payload.error) ?? rawError
  const result = object(event.payload.result)
  const answer = result?.kind === "answer"
  const answerTitle = small(object(result?.display)?.title)
  const count = typeof event.payload.count === "number" && Number.isFinite(event.payload.count) ? event.payload.count : null
  const actionDetail = action ? humanize(action) : actionId ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actionId) ? `Action ${actionId.slice(0, 8)}` : humanize(actionId) : null
  const query = querySteps.get(string(event.payload.intent) ?? "")
  const rows = event.payload.rowCount
  const checked = typeof rows === "number" && Number.isSafeInteger(rows) && rows >= 0
    ? rows + (rows === 1 ? " record returned" : " records returned") : null
  switch (event.phase) {
    case "received": return { title: "Instruction received", detail: null, tone: "neutral" }
    case "context_retrieved": return { title: "Source context selected", detail: null, tone: "neutral" }
    case "planning": return stage === "objective_accepted"
      ? { title: "Objective queued", detail: "Waiting for the first recorded step.", tone: "active" }
      : { title: "Planning", detail: route ? humanize(route) : null, tone: "active" }
    case "plan_ready": return { title: "Plan recorded", detail: count !== null ? `${count} action${count === 1 ? "" : "s"}` : route ? humanize(route) : null, tone: "active" }
    case "clarification_required": return { title: "Clarification required", detail: small(event.payload.question), tone: "waiting" }
    case "action_created": return { title: "Action drafted", detail: actionDetail, tone: "neutral" }
    case "action_gated": return { title: "Human approval required", detail: actionDetail, tone: "waiting" }
    case "dispatched": return { title: "Action dispatched", detail: actionDetail, tone: "active" }
    case "executing": return { title: query?.[1] ?? (action ? "Running " + humanize(action) : "Running the selected step"), detail: null, tone: "active" }
    case "step_progress": return stage === "querying_business"
      ? { title: "Reading workspace records", detail: query?.[0] ?? null, tone: "active" }
      : { title: stages.get(stage ?? "") ?? "Checking the current step", detail: actionDetail, tone: "active" }
    case "verifying": return { title: "Checking the result", detail: query?.[0] ?? actionDetail, tone: "active" }
    case "verified": return { title: "Result checked", detail: checked ?? actionDetail, tone: "success" }
    case "completed": return query ? { title: "Answer saved", detail: query[0] ?? null, tone: "success" } : answer
      ? { title: "Answer recorded", detail: answerTitle, tone: "success" }
      : { title: actionId ? "Action completed" : "Instruction completed", detail: actionDetail, tone: "success" }
    case "failed": return { title: actionId ? "Action failed" : "Instruction failed", detail: error ?? actionDetail, tone: "failure" }
    case "cancelled": return { title: "Instruction cancelled", detail: null, tone: "failure" }
    default: return { title: humanize(event.phase), detail: null, tone: "neutral" }
  }
}
