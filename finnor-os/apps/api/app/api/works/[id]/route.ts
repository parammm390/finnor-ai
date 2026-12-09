import { autonomyEvaluations, outcomePackRuns, reconcileWorkStatus, withTenant, workAggregate } from "@finnor/db";
import { FinancialDocumentReviewReceiptSchema, type FinancialDocumentReview, type ReviewedFinancialDocuments } from "@finnor/shared-types";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { assertPrivateAnswerReadAccess } from "../../../../../../packages/orchestration/src/conversation-answer-read";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { errorResponse, requireContext } from "../../../../lib/auth";
import { readEmployeeDesk } from "../../../../lib/employee-desk";
import { requireVisibleWork, requireVisibleWorkDispositionCut } from "../../../../lib/work-access";

const ReviewWork = z.object({
  status: z.literal("completed"),
  createdBy: z.string().uuid(),
  updatedAt: z.coerce.date(),
  finalOutcome: z.object({
    kind: z.literal("answer"),
    answer: z.object({ documentReviewReceipt: FinancialDocumentReviewReceiptSchema }),
  }),
});

/** Canonical Work read: one tenant-scoped aggregate with every durable causal edge. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const searchParams = new URL(req.url).searchParams;
  const deskView = searchParams.get("view") === "desk";
  const privateHeaders = { "cache-control": "private, no-store" };
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    await requireVisibleWork(ctx, id);
    // Reconciliation may write. Each response attempt below is read-only and
    // uses its existing owner transactions, including the aggregate snapshot.
    if (!deskView) await reconcileWorkStatus(ctx.tenantId, id);
    for (let attempt = 0; attempt < 3; attempt++) {
      req.signal.throwIfAborted();
      const before = await requireVisibleWorkDispositionCut(ctx, id);
      const response = await (async () => {
        if (deskView) {
          const [work] = await readEmployeeDesk(ctx, id);
          return work ? Response.json({ work }, { headers: privateHeaders })
            : Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
        }
        const work = await workAggregate(ctx.tenantId, id);
        if (!work) return Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
        const parsedOutcome = z.object({ finalOutcome: z.unknown() }).safeParse(work.work);
        const outcome = parsedOutcome.success ? parsedOutcome.data.finalOutcome : undefined;
        await assertPrivateAnswerReadAccess(ctx,
          outcome && typeof outcome === "object" && !Array.isArray(outcome) ? (outcome as Record<string, unknown>).answer : undefined,
          { workId: id });
        const exportBrief = searchParams.get("export") === "valuation-brief";
        let documentReview: FinancialDocumentReview | undefined;
        let currentDocumentReview: ReviewedFinancialDocuments | undefined;
        const saved = ReviewWork.safeParse(work.work);
        if (saved.success && saved.data.createdBy === (ctx.employeeId ?? ctx.userId)) {
          const receipt = saved.data.finalOutcome.answer.documentReviewReceipt;
          try {
            const { reviewFinancialDocuments } = await import("@finnor/private-equity/src/document-financial-review");
            const current = await reviewFinancialDocuments({ auth: ctx }, receipt.root, req.signal, null, receipt.valuation?.forecast);
            if (current.digest !== receipt.digest) {
              documentReview = { status: "stale" };
              // The historical receipt is still stale. Independently read current
              // source assertions remain useful without inheriting its valuation or
              // authorizing an export under the old receipt's digest.
              currentDocumentReview = current.review;
            } else {
              documentReview = current.review;
              if (receipt.valuation) {
                const { assessDocumentValuation, renderValuationDiligenceBrief } = await import("@finnor/private-equity/src/document-valuation");
                const valuation = assessDocumentValuation(current.review, receipt.valuation, current.scopeName);
                documentReview = { ...current.review, valuation };
                if (exportBrief && valuation.status === "calculated") {
                  const brief = renderValuationDiligenceBrief({ valuation, review: current.review, asOf: saved.data.updatedAt.toISOString() });
                  return new Response(brief, { headers: {
                    ...privateHeaders,
                    "content-type": "text/markdown; charset=utf-8",
                    "content-disposition": 'attachment; filename="finnor-valuation-diligence-brief.md"',
                    "x-content-type-options": "nosniff",
                  } });
                }
              }
            }
          } catch {
            documentReview = { status: "unavailable" };
          }
        }
        if (exportBrief) {
          return documentReview?.status === "stale"
            ? Response.json({ error: "The source versions or coverage changed. Run the valuation again before exporting." }, { status: 409, headers: privateHeaders })
            : Response.json({ error: "No current valuation brief is available for this Work." }, { status: 404, headers: privateHeaders });
        }
        const outcomePack = await withTenant(ctx.tenantId, async (db) => {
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
          }).from(outcomePackRuns).where(and(eq(outcomePackRuns.tenantId, ctx.tenantId), eq(outcomePackRuns.workId, id))).limit(1);
          if (!run) return null;
          const [evaluation] = await db.select({
            outcome: autonomyEvaluations.outcome,
            eligible: autonomyEvaluations.eligible,
            reasonCodes: autonomyEvaluations.reasonCodes,
            evaluatedAt: autonomyEvaluations.evaluatedAt,
          }).from(autonomyEvaluations).where(and(eq(autonomyEvaluations.tenantId, ctx.tenantId), eq(autonomyEvaluations.outcomePackRunId, run.id))).orderBy(desc(autonomyEvaluations.evaluatedAt), desc(autonomyEvaluations.id)).limit(1);
          return { ...run, latestAutonomyDecision: evaluation ?? null };
        });
        return Response.json({ work: { ...work, outcomePack, ...(documentReview ? { documentReview } : {}),
          ...(currentDocumentReview ? { currentDocumentReview } : {}) } },
          { headers: privateHeaders });
      })();
      req.signal.throwIfAborted();
      // A pooled read may span several owner transactions. Recheck current
      // visibility and both monotonic epochs before publishing any response,
      // including downloads. Do not retain a connection around nested reads.
      const current = await requireVisibleWorkDispositionCut(ctx, id);
      if (before.sourceRevision === current.sourceRevision && before.rightsRevision === current.rightsRevision) return response;
    }
    return Response.json({ error: "Work sources or permissions changed during the read. Retry the request." },
      { status: 409, headers: privateHeaders });
  } catch (err) {
    if (err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND")
      return Response.json({ error: "Work not found" }, { status: 404, headers: { "cache-control": "private, no-store" } });
    const response = errorResponse(err);
    response.headers.set("cache-control", privateHeaders["cache-control"]);
    return response;
  }
}
