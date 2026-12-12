import { readStandingSettlement } from "../../../../../../packages/db/standing-settlement";
import { reconcileWorkStatus, withTenant, workAggregate } from "@finnor/db";
import { authorizeWorkAnswer, readWorkDocumentReview, readWorkOutcomePack } from "../../../../lib/work-presentation";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { errorResponse, requireContext } from "../../../../lib/auth";
import { readEmployeeDesk } from "../../../../lib/employee-desk";
import { requestEmployee, requireVisibleWork } from "../../../../lib/work-access";

/** Canonical Work read: one tenant-scoped aggregate with every durable causal edge. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const searchParams = new URL(req.url).searchParams;
  const deskView = searchParams.get("view") === "desk";
  const privateHeaders = { "cache-control": "private, no-store" };
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    await requireVisibleWork(ctx, id);
    if (deskView) {
      const [work] = await readEmployeeDesk(ctx, id);
      if (!work) return Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
      const standingSettlement = await readStandingSettlement(ctx.tenantId, id, requestEmployee(ctx));
      await requireVisibleWork(ctx, id);
      return Response.json({ work: standingSettlement.length ? { ...work, standingSettlement } : work }, { headers: privateHeaders });
    }
    await reconcileWorkStatus(ctx.tenantId, id);
    const work = await workAggregate(ctx.tenantId, id);
    if (!work) return Response.json({ error: "Work not found" }, { status: 404 });
    await authorizeWorkAnswer(ctx, id, work);
    const exportBrief = searchParams.get("export") === "valuation-brief";
    const { documentReview, brief } = await readWorkDocumentReview(ctx, work, req.signal, exportBrief);
    await requireVisibleWork(ctx, id);
    if (brief !== undefined) return new Response(brief, { headers: {
      ...privateHeaders,
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": 'attachment; filename="finnor-valuation-diligence-brief.md"',
      "x-content-type-options": "nosniff",
    } });
    if (exportBrief) {
      return documentReview?.status === "stale"
        ? Response.json({ error: "The source versions or coverage changed. Run the valuation again before exporting." }, { status: 409, headers: privateHeaders })
        : Response.json({ error: "No current valuation brief is available for this Work." }, { status: 404, headers: privateHeaders });
    }
    const outcomePack = await withTenant(ctx.tenantId, db => readWorkOutcomePack(db, ctx.tenantId, id));
    const standingSettlement = await readStandingSettlement(ctx.tenantId, id, requestEmployee(ctx));
    await requireVisibleWork(ctx, id);
    return Response.json({ work: { ...work, outcomePack, standingSettlement, ...(documentReview ? { documentReview } : {}) } },
      { headers: privateHeaders });
  } catch (err) {
    if (err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND")
      return Response.json({ error: "Work not found" }, { status: 404, headers: { "cache-control": "private, no-store" } });
    const response = errorResponse(err);
    if (deskView) response.headers.set("cache-control", privateHeaders["cache-control"]);
    return response;
  }
}
