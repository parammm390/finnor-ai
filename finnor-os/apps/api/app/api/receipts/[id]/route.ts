// GET /api/receipts/:id — the full DecisionReceipt for the Phase 7 "Why?" view
// (§7.3): objective, evidence/citations, policy id+version, risk tier, expected vs
// actual, failure + recovery path. Work-linked receipts retain their Work's
// current employee visibility; unlinked receipts keep their tenant policy.

import { withTenant, decisionReceipts, domainActions, employeeVisibleWork, users, works } from "@finnor/db";
import { and, eq, exists, inArray, isNull, or } from "drizzle-orm";
import { requireContext, errorResponse } from "../../../../lib/auth";
import { extractPredicted } from "../../../../lib/predicted-outcome";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    const employeeId = ctx.employeeId ?? ctx.userId;
    const headers = { "cache-control": "private, no-store" };
    // Visibility and both immutable receipt material and mutable predictions are
    // selected in one statement. A separate preflight can race reassignment or
    // employee suspension before returning retained private evidence.
    const [result] = await withTenant(ctx.tenantId, db => db.select({
      receipt: decisionReceipts,
      predictedReceipt: domainActions.predictedReceipt,
      predictionDiff: domainActions.predictionDiff,
    }).from(decisionReceipts).leftJoin(domainActions, and(
      eq(domainActions.id, decisionReceipts.domainActionId), eq(domainActions.tenantId, ctx.tenantId),
    )).where(and(
      eq(decisionReceipts.id, id), eq(decisionReceipts.tenantId, ctx.tenantId),
      exists(db.select({ id: users.id }).from(users).where(and(
        eq(users.tenantId, ctx.tenantId), eq(users.id, employeeId), eq(users.status, "active"),
        inArray(users.role, ["owner", "participant"]),
      ))),
      or(isNull(decisionReceipts.workId), exists(db.select({ id: works.id }).from(works).where(and(
        eq(works.tenantId, ctx.tenantId), eq(works.id, decisionReceipts.workId), employeeVisibleWork(employeeId),
      )))),
      // A legacy receipt may carry its Work only through the DomainAction.
      or(isNull(domainActions.workId), exists(db.select({ id: works.id }).from(works).where(and(
        eq(works.tenantId, ctx.tenantId), eq(works.id, domainActions.workId), employeeVisibleWork(employeeId),
      )))),
    )), employeeId);
    if (!result) return Response.json({ error: "Receipt not found" }, { status: 404, headers });
    const row = result.receipt;

    // jarvis-v3 P4.T1: predicted<->actual (§6⑦) lives one hop away from the
    // receipt itself — predictedReceipt/predictionDiff are columns on the
    // domain_action this receipt's workflow_step belongs to, not on
    // decision_receipts. Additive: a receipt with no domainActionId (a rare
    // shape today, but the column is nullable), or a domain_action with no real
    // simulate() prediction, yields predicted:null/predictionDiff:null — the
    // frontend's own "No prediction was recorded for this action." variant,
    // never a fabricated one.
    const predicted = extractPredicted(result.predictedReceipt);
    const predictionDiff = result.predictionDiff ?? null;
    return Response.json({ receipt: { ...row, predicted, predictionDiff } }, { headers });
  } catch (err) {
    return errorResponse(err);
  }
}
