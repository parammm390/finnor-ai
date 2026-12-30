import { eligibleApproversForActions } from "@finnor/authority";
import { executionActionTypes, executionProjection } from "@finnor/read-models";
import { canApproveReadOnly, errorResponse, requireContext } from "../../../../../lib/auth";
import { assertCurrentWorkResponse, readWorkResponseVersion, requireVisibleWork } from "../../../../../lib/work-access";

/**
 * One authenticated, tenant-scoped reconstruction of a Work's execution. This is a
 * read model only: approval and run controls continue to call their existing routes,
 * which re-authorize and perform the real guarded transitions.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    const access = ctx.deliverySession ? await readWorkResponseVersion(ctx, id, "work") : undefined;
    if (!access) await requireVisibleWork(ctx, id);
    const actions = await executionActionTypes(ctx.tenantId, id);
    const candidates = actions
      .filter((action) => action.status === "pending" || action.status === "needs_human_review")
      .map((action) => action.id);
    const eligible = await eligibleApproversForActions(ctx.tenantId, candidates);
    const [canControlRuns, canCancelComputer] = await Promise.all([
      canApproveReadOnly(ctx, "*"),
      canApproveReadOnly(ctx, "computer_task"),
    ]);
    const projection = await executionProjection(ctx.tenantId, id, {
      userId: ctx.userId,
      role: ctx.role,
      approvableActionIds: candidates.filter((id) => eligible[id]?.includes(ctx.userId)),
      canControlRuns,
      canCancelComputer,
    });
    if (!projection) return Response.json({ error: "Work not found" }, { status: 404 });
    // The projection spans multiple reads. A transfer or sign-out can invalidate
    // the original delivery while the execution evidence is being assembled.
    if (access) await assertCurrentWorkResponse(ctx, access, "work");
    return Response.json({ execution: projection }, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
