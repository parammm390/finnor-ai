import { causalReplayProjection } from "@finnor/read-models";
import { errorResponse, requireContext } from "../../../../../lib/auth";
import {
  readReplayInspection, replayInspectionWindow, replayViews, REPLAY_WINDOW_SIZE, type ReplayView,
} from "../../../../../lib/replay-inspection";
import { requireVisibleWork } from "../../../../../lib/work-access";

/**
 * Reconstruct historical causality from tenant-scoped durable facts. This GET has
 * no reconciliation, planner, provider, queue, or lifecycle side effects.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    await requireVisibleWork(ctx, id);
    const viewer = { userId: ctx.userId, role: ctx.role };
    const query = new URL(req.url).searchParams;
    const view = query.get("view");
    const headers = { "cache-control": "private, no-store" };
    if (!view) {
      const replay = await causalReplayProjection(ctx.tenantId, id, viewer);
      if (!replay) return Response.json({ error: "Work not found" }, { status: 404, headers });
      return Response.json({ replay }, { headers });
    }
    const revision = query.get("revision") ?? undefined;
    const offset = Number(query.get("offset") ?? "0");
    const section = (view === "plan" ? query.get("section") ?? "path" : view) as ReplayView;
    if (!replayViews.includes(section) ||
        (revision !== undefined && !/^[a-f0-9]{64}$/.test(revision)) ||
        (view !== "plan" && !revision) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset % REPLAY_WINDOW_SIZE !== 0) {
      return Response.json({ error: "Invalid replay window." }, { status: 400, headers });
    }
    const inspection = await readReplayInspection(ctx.tenantId, id, viewer, revision);
    if (!inspection) return Response.json({ error: "Work not found" }, { status: 404, headers });
    if (revision && inspection.plan.revision !== revision) {
      return Response.json({ error: "This replay snapshot has changed. Refresh to inspect the current history.", code: "REPLAY_REVISION_CHANGED" }, { status: 409, headers });
    }
    if (offset > 0 && offset >= inspection.plan.totals[section]) {
      return Response.json({ error: "Replay window is outside the recorded history." }, { status: 400, headers });
    }
    const page = replayInspectionWindow(inspection, section, offset);
    return Response.json(view === "plan" ? { plan: inspection.plan, first: page } : page, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
