import { listUnderwritingWorkspace } from "../../../../../../../packages/private-equity/src/underwriting-repository";
import { requireContext } from "../../../../../lib/auth";
import { UnderwritingUuidSchema, underwritingContext, underwritingErrorResponse, underwritingJson } from "../../../../../lib/underwriting";

export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const [auth, route] = await Promise.all([requireContext(req), params]);
    const view = new URL(req.url).searchParams.get("view") === "canvas" ? "canvas" : "all";
    return underwritingJson(await listUnderwritingWorkspace(underwritingContext(auth), UnderwritingUuidSchema.parse(route.id), view));
  } catch (error) {
    return underwritingErrorResponse(error);
  }
}
