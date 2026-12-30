import { assertCurrentWorkPage } from "../../../lib/work-access";
import { employeeVisibleWork, works, withTenant, workLifecycleOutcome } from "@finnor/db";
import { and, desc, eq, getTableColumns, notInArray } from "drizzle-orm";
import { errorResponse, requireContext } from "../../../lib/auth";

const EMPLOYEE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Polling queues and recipient discovery never need the frozen context or outcome.
const summaryColumns = {
  id: works.id,
  initialInstruction: works.initialInstruction,
  status: works.status,
  executionModel: works.executionModel,
  updatedAt: works.updatedAt,
};

/** Employee-scoped discovery. A session ID or tenant membership is never a share grant. */
export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req, "recipient");
    const url = new URL(req.url);
    const sessionId = url.searchParams.get("sessionId");
    const activeOnly = url.searchParams.get("active") === "true";
    const full = ctx.role === "owner" && url.searchParams.get("view") !== "summary";
    const actorId = ctx.employeeId ?? ctx.userId;
    if (!EMPLOYEE_UUID.test(actorId)) return Response.json({ error: "Canonical employee required" }, { status: 403 });
    const rows = await withTenant(ctx.tenantId, (db) => db
      .select(full ? getTableColumns(works) : summaryColumns)
      .from(works)
      .where(and(
        eq(works.tenantId, ctx.tenantId),
        employeeVisibleWork(actorId),
        ...(sessionId ? [eq(works.sessionId, sessionId)] : []),
        ...(activeOnly ? [notInArray(works.status, ["completed", "failed", "cancelled"])] : []),
      ))
      .orderBy(desc(works.updatedAt))
      .limit(100), actorId);
    await assertCurrentWorkPage(ctx, rows.map((work) => work.id));
    return Response.json({ works: rows.map((work) => full && "finalOutcome" in work
      ? { ...work, finalOutcome: workLifecycleOutcome(work.finalOutcome) }
      : work) },
      { headers: { "cache-control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
