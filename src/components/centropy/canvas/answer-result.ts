import { z } from "zod"
import { FinancialExplanationSchema } from "../../../../finnor-os/packages/shared-types/src/financial-explanation"
import { FinancialDocumentReviewSchema } from "../../../../finnor-os/packages/shared-types/src/document-financial-review"
import type { WorkAggregateView } from "../product/contracts"

const Answer = z.object({ kind: z.literal("answer"), readOnly: z.literal(true), spokenSummary: z.string().min(1),
  display: z.object({ title: z.string() }), analysis: z.unknown().optional() })
const Outcome = z.union([
  z.object({ kind: z.literal("answer"), spokenSummary: z.string().optional(), answer: Answer.optional() }),
  z.object({ kind: z.literal("objective"), spokenSummary: z.string().min(1),
    successVerification: z.object({ state: z.literal("verified") }) }),
])

const ScopedQuery = z.object({ kind: z.literal("operational_query"),
  presentation: z.object({ title: z.string(), text: z.string().min(1) }),
  query: z.object({
    request: z.object({ intent: z.string(), compareWindow: z.string().optional(),
      root: z.object({ entityType: z.string(), entityId: z.uuid() }).optional() }),
    result: z.object({ committeeBasis: z.object({ status: z.string(), caseId: z.uuid().optional() }).optional() }),
  }) })

type AnswerWork = { work: Pick<WorkAggregateView["work"], "status" | "finalOutcome" | "updatedAt">; documentReview?: unknown }

export function readScopedQueryResult(work: AnswerWork | null) {
  if (work?.work.status !== "completed") return null
  const parsed = ScopedQuery.safeParse(work.work.finalOutcome)
  if (!parsed.success) return null
  const { request: { intent, compareWindow, root }, result: { committeeBasis } } = parsed.data.query
  return { ...parsed.data.presentation, committee: intent === "pe_world_state" && compareWindow === "since_committee_approval",
    dealId: root?.entityType === "pe_deal" ? root.entityId : null,
    caseId: committeeBasis?.status === "available" ? committeeBasis.caseId ?? null : null,
    asOf: work.work.updatedAt, analysis: null, documentReview: null }
}

export function readAnswerResult(work: AnswerWork | null) {
  if (!work || work.work.status !== "completed") return null
  const parsed = Outcome.safeParse(work.work.finalOutcome)
  if (!parsed.success) return null
  const answer = parsed.data.kind === "answer" ? parsed.data.answer : undefined
  const text = answer?.spokenSummary ?? parsed.data.spokenSummary
  if (!text) return null
  const analysis = FinancialExplanationSchema.safeParse(answer?.analysis)
  const documentReview = FinancialDocumentReviewSchema.safeParse(work.documentReview)
  return { title: answer?.display.title ?? (parsed.data.kind === "objective" ? "Verified result" : "Answer"), text, analysis: analysis.success ? analysis.data : null,
    documentReview: documentReview.success ? documentReview.data : null, asOf: work.work.updatedAt }
}

export type AnswerResult = NonNullable<ReturnType<typeof readAnswerResult>>
