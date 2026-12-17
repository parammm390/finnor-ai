import { listIcAssignments } from "../../../../../../../packages/private-equity/src/ic-repository";
import { requireContext } from "../../../../../lib/auth";
import { icContext, icErrorResponse, icJson, icUnavailable } from "../../../../../lib/ic";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const ctx = icContext(await requireContext(req, "recipient"));
    if (ctx.auth.role !== "participant") return icUnavailable();
    try { return icJson(await listIcAssignments(ctx)); }
    catch { return icUnavailable(); }
  } catch (error) {
    return icErrorResponse(error);
  }
}
