import { listUnderwritingWorkspace } from "../../../../../../../packages/private-equity/src/underwriting-repository";
import { requireContext } from "../../../../../lib/auth";
import { UnderwritingUuidSchema, underwritingContext, underwritingErrorResponse, underwritingJson } from "../../../../../lib/underwriting";

export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const [auth, route] = await Promise.all([requireContext(req), params]);
    const query = new URL(req.url).searchParams;
    if (query.get("view") === "responsibilities") {
      const caseId = UnderwritingUuidSchema.parse(route.id), modelId = UnderwritingUuidSchema.parse(query.get("modelId"));
      const workspace = await listUnderwritingWorkspace(underwritingContext(auth), caseId, "canvas");
      if (!Array.isArray(workspace.models) || !workspace.models.some(model => model.id === modelId)) return underwritingJson({ error: "Model unavailable" }, 404);
      const { readUnderwritingResponsibilities, UnderwritingResponsibilityError } = await import("@finnor/orchestration");
      try { return underwritingJson(await readUnderwritingResponsibilities(auth, caseId, modelId)); }
      catch (error) {
        if (error instanceof UnderwritingResponsibilityError) return underwritingJson({ error: error.message }, error.status);
        throw error;
      }
    }
    const view = query.get("view") === "canvas" ? "canvas" : "all";
    return underwritingJson(await listUnderwritingWorkspace(underwritingContext(auth), UnderwritingUuidSchema.parse(route.id), view));
  } catch (error) {
    return underwritingErrorResponse(error);
  }
}
