import { requireDealResultAccess } from "../../../packages/orchestration/src/deal-result-access";
import { workAggregate, autonomyEvaluations, outcomePackRuns, type Db, type WorkAggregate } from "@finnor/db";
import { FinancialDocumentReviewReceiptSchema, type FinancialDocumentReview, type TenantContext } from "@finnor/shared-types";
import { and, desc, eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import { z } from "zod";
import { assertPrivateAnswerReadAccess } from "../../../packages/orchestration/src/conversation-answer-read";

const ReviewWork = z.object({
  status: z.literal("completed"),
  createdBy: z.string().uuid(),
  updatedAt: z.coerce.date(),
  finalOutcome: z.object({
    kind: z.literal("answer"),
    answer: z.object({ documentReviewReceipt: FinancialDocumentReviewReceiptSchema }),
  }),
});

export async function authorizedAggregate(ctx: TenantContext, id: string) {
  const work = await workAggregate(ctx.tenantId, id);
  if (work) await authorizeWorkAnswer(ctx, id, work);
  return work;
}

export async function authorizeWorkAnswer(ctx: TenantContext, id: string, work: WorkAggregate, client?: PoolClient) {
  const outcome = work.work.finalOutcome;
  const reviewed = work.queryExecutions.find(q => q.intent === "reviewed_analysis_v1" && q.status === "succeeded" &&
    q.resultSummary && Object.hasOwn(q.resultSummary, "presentationDigest"));
  if (reviewed && work.work.status === "completed") {
    const { requireReviewedAccess } = await import("../../../packages/orchestration/src/capabilities/analysis-readback");
    await requireReviewedAccess(ctx, id, reviewed.workInputId, client);
  }
  const deal = await requireDealResultAccess(ctx, { workId: id, workInputId: work.inputs?.at(-1)?.id ?? "",
    query: (outcome as { query?: unknown } | null)?.query }, client);
  await assertPrivateAnswerReadAccess(ctx,
    outcome && typeof outcome === "object" && !Array.isArray(outcome) ? (outcome as Record<string, unknown>).answer : undefined,
    { workId: id }, client);
  return deal;
}

export async function readWorkOutcomePack(db: Db, tenantId: string, id: string) {
  const [run] = await db.select({
    id: outcomePackRuns.id,
    workId: outcomePackRuns.workId,
    objectiveLoopId: outcomePackRuns.objectiveLoopId,
    packId: outcomePackRuns.packId,
    packVersion: outcomePackRuns.packVersion,
    mode: outcomePackRuns.mode,
    status: outcomePackRuns.status,
    objective: outcomePackRuns.objective,
    subjectRefs: outcomePackRuns.subjectRefs,
    blockedReason: outcomePackRuns.blockedReason,
    finalVerification: outcomePackRuns.finalVerification,
    updatedAt: outcomePackRuns.updatedAt,
    completedAt: outcomePackRuns.completedAt,
  }).from(outcomePackRuns).where(and(eq(outcomePackRuns.tenantId, tenantId), eq(outcomePackRuns.workId, id))).limit(1);
  if (!run) return null;
  const [evaluation] = await db.select({
    outcome: autonomyEvaluations.outcome,
    eligible: autonomyEvaluations.eligible,
    reasonCodes: autonomyEvaluations.reasonCodes,
    evaluatedAt: autonomyEvaluations.evaluatedAt,
  }).from(autonomyEvaluations).where(and(eq(autonomyEvaluations.tenantId, tenantId), eq(autonomyEvaluations.outcomePackRunId, run.id))).orderBy(desc(autonomyEvaluations.evaluatedAt), desc(autonomyEvaluations.id)).limit(1);
  return { ...run, latestAutonomyDecision: evaluation ?? null };
}

export async function readWorkDocumentReview(ctx: TenantContext, work: WorkAggregate, signal: AbortSignal, exportBrief = false, snapshot?: { db: Db; client: PoolClient }): Promise<{
  documentReview?: FinancialDocumentReview;
  documents?: Array<{ documentId: string; versionId: string | null; contentHash: string | null }>;
  verifyAccess?: (client: PoolClient) => Promise<void>;
  brief?: string;
}> {
  let documentReview: FinancialDocumentReview | undefined;
  const saved = ReviewWork.safeParse(work.work);
  if (saved.success && saved.data.createdBy === (ctx.employeeId ?? ctx.userId)) {
    const receipt = saved.data.finalOutcome.answer.documentReviewReceipt;
    try {
      const { reviewFinancialDocuments } = await import("@finnor/private-equity/src/document-financial-review");
      const current = await reviewFinancialDocuments({ auth: ctx }, receipt.root, signal, null, receipt.valuation?.forecast, snapshot);
      if (current.digest !== receipt.digest) {
        documentReview = { status: "stale" };
      } else {
        documentReview = current.review;
        if (receipt.valuation) {
          const { assessDocumentValuation, renderValuationDiligenceBrief } = await import("@finnor/private-equity/src/document-valuation");
          const valuation = assessDocumentValuation(current.review, receipt.valuation, current.scopeName);
          documentReview = { ...current.review, valuation };
          if (exportBrief && valuation.status === "calculated") {
            const brief = renderValuationDiligenceBrief({ valuation, review: current.review, asOf: saved.data.updatedAt.toISOString() });
            return { documentReview, brief };
          }
        }
      }
      return { documentReview, documents: current.documents, verifyAccess: current.verifyAccess };
    } catch (error) {
      if (snapshot) throw error;
      documentReview = { status: "unavailable" };
    }
  }
  return { documentReview };
}
