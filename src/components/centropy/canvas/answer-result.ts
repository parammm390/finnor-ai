import { z } from "zod"
import type { OperationalQueryResult } from "../../../../finnor-os/packages/shared-types/src/operational-queries"
import { operationalQueryPresentation, queryTitle } from "../../../../finnor-os/packages/shared-types/src/operational-query-presentation"
import { FinancialExplanationSchema } from "../../../../finnor-os/packages/shared-types/src/financial-explanation"
import { FinancialDocumentReviewSchema } from "../../../../finnor-os/packages/shared-types/src/document-financial-review"
import type { WorkAggregateView } from "../product/contracts"
import type { LoadedConversationThread } from "../thread/thread-contract"

const Answer = z.object({ kind: z.literal("answer"), readOnly: z.literal(true), spokenSummary: z.string().min(1),
  display: z.object({ title: z.string() }), analysis: z.unknown().optional() })
const Outcome = z.union([
  z.object({ kind: z.literal("answer"), spokenSummary: z.string().optional(), answer: Answer.optional() }),
  z.object({ kind: z.literal("objective"), spokenSummary: z.string().min(1),
    successVerification: z.object({ state: z.literal("verified") }) }),
])

type AnswerWork = Partial<Pick<WorkAggregateView, "read" | "inputs" | "queryExecutions" | "documentReview">> & {
  work: Pick<WorkAggregateView["work"], "status" | "finalOutcome" | "updatedAt"> & { id?: string }
}

// A lifecycle marker, a financial receipt ID or a previous input cannot
// stand in for an authorized result. Use only the selected Work's saved read.
const Ref = z.object({ entityId: z.string().uuid(), entityType: z.string() })
const Dependencies = z.array(z.object({
  dependencyId: z.string().uuid(), blocker: Ref, blocked: Ref, resolved: z.boolean(),
  ownerRefs: z.array(z.object({ partyType: z.string(), partyId: z.string() })),
  blockerLabel: z.string().nullish(), blockedLabel: z.string().nullish(),
  blockerState: z.string().nullable(), blockedState: z.string().nullable(),
  blockerDueAt: z.string().nullish(), blockedDueAt: z.string().nullish(),
}))
const Query = z.object({
  kind: z.literal("operational_query"),
  query: z.object({
    request: z.object({ intent: z.string(), dealId: z.string().uuid().optional() }),
    metadata: z.object({ queryId: z.string().uuid(), source: z.literal("postgresql") }),
    result: z.object({
      kind: z.literal("operational_query_result"),
      intent: z.enum(["open_requests", "open_findings", "open_deal_risks", "deal_workstreams", "deal_context", "critical_dependencies",
        "closing_readiness", "party_lookup", "party_context", "team_roster", "company_context", "work_list", "attention_queue", "workforce_status", "agent_activity", "pe_world_state"]),
      status: z.enum(["ok", "partial", "unavailable", "ambiguous", "inactive", "not_found"]),
      execution: z.object({ id: z.string().uuid(), workId: z.string().uuid(), workInputId: z.string().uuid(), status: z.literal("succeeded") }),
      source: z.object({ kind: z.literal("canonical_postgres"), tables: z.array(z.string()) }),
      count: z.number().int().nonnegative(), asOf: z.string().datetime({ offset: true }), truncated: z.boolean(),
      page: z.object({ returned: z.number().int().nonnegative(), hasMore: z.boolean(), truncated: z.boolean() }),
    }).passthrough(),
  }),
})

function readQuery(work: AnswerWork) {
  const saved = Query.safeParse(work.work.finalOutcome)
  if (!saved.success || !work.read?.complete) return null
  const { request, metadata, result } = saved.data.query
  const { execution, intent } = result
  if (execution.workId !== work.work.id || execution.workInputId !== work.inputs?.at(-1)?.id ||
      execution.id !== metadata.queryId || request.intent !== intent || result.page.returned !== result.count ||
      !work.queryExecutions?.some(item => item.status === "succeeded" && item.id === execution.id && item.intent === intent)) return null
  if (["open_requests", "critical_dependencies", "open_findings", "open_deal_risks", "deal_workstreams", "party_lookup"].includes(intent)
    && (!Array.isArray(result.rows) || result.rows.length !== result.count)) return null
  if (intent === "open_findings" || intent === "open_deal_risks" || intent === "deal_workstreams") {
    if (!request.dealId || !Array.isArray(result.rows) || !result.rows.every(row =>
      row?.dealId === request.dealId && z.string().uuid().safeParse(row.id).success &&
      typeof (intent === "deal_workstreams" ? row.name : row.statement) === "string")) return null
  }
  if (intent === "critical_dependencies" && (!request.dealId || !Dependencies.safeParse(result.rows).success)) return null
  if (intent === "closing_readiness" && (typeof result.eligible !== "boolean" || result.dealId !== request.dealId)) return null
  if (intent === "open_requests" && (!request.dealId || !Array.isArray(result.rows) || !result.rows.every(row =>
    row?.dealId === request.dealId && typeof row.requestText === "string" && z.string().uuid().safeParse(row.id).success &&
    ["open", "acknowledged"].includes(row.state) && typeof row.requiresAcceptedDeliverable === "boolean"))) return null
  try {
    const record = result as unknown as OperationalQueryResult
    const { summary } = operationalQueryPresentation(record)
    return { title: queryTitle(intent), text: summary, asOf: result.asOf, analysis: null, documentReview: null, record, dealId: request.dealId }
  } catch {
    // Incomplete older projections remain available for inspection only.
    return null
  }
}

export function readAnswerResult(work: AnswerWork | null) {
  if (!work || work.work.status !== "completed") return null
  const parsed = Outcome.safeParse(work.work.finalOutcome)
  if (!parsed.success) return readQuery(work)
  const answer = parsed.data.kind === "answer" ? parsed.data.answer : undefined
  const text = answer?.spokenSummary ?? parsed.data.spokenSummary
  if (!text) return null
  const analysis = FinancialExplanationSchema.safeParse(answer?.analysis)
  const documentReview = FinancialDocumentReviewSchema.safeParse(work.documentReview)
  return { title: answer?.display.title ?? (parsed.data.kind === "objective" ? "Verified result" : "Answer"), text, analysis: analysis.success ? analysis.data : null,
    documentReview: documentReview.success ? documentReview.data : null, asOf: work.work.updatedAt, record: null, dealId: undefined }
}

// Never promote a live POST, a previous turn, or a matching deal name to a
// verified answer. Only consume a fresh projection bound to this transcript.
export function readThreadClosing(thread: LoadedConversationThread | null, workId: string | null) {
  const message = thread?.messages.at(-1)
  const snapshot = message?.closingSnapshot
  const record = snapshot?.evidence
  if (!workId || !thread || !message || !snapshot || !record ||
      thread.thread.activeWorkId !== workId || message.threadId !== thread.thread.id ||
      message.role !== "assistant" || !message.instructionId || message.workId !== workId ||
      !message.hydratedText || message.hydratedText !== message.originalText ||
      record.execution.workId !== workId || record.execution.workInputId !== message.workInputId ||
      record.asOf !== snapshot.asOf || record.dealId !== snapshot.dealId ||
      !message.outcomeRefs.some(ref => ref.kind === "work_query" && ref.intent === record.intent && ref.asOf === record.asOf))
    return null
  return { title: queryTitle(record.intent), text: message.hydratedText, asOf: record.asOf,
    analysis: null, documentReview: null, record, dealId: record.dealId }
}

export type AnswerResult = NonNullable<ReturnType<typeof readAnswerResult | typeof readThreadClosing>>
