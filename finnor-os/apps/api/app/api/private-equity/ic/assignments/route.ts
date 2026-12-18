import { canDeliverArtifact } from "../../../../../lib/artifacts";
import { listIcAssignments, reviewParticipantPacket } from "../../../../../../../packages/private-equity/src/ic-repository";
import { requireContext } from "../../../../../lib/auth";
import { icContext, icErrorResponse, icJson, icUnavailable } from "../../../../../lib/ic";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const ctx = icContext(await requireContext(req, "recipient"));
    if (ctx.auth.role !== "participant") return icUnavailable();
    try {
      const params = new URL(req.url).searchParams;
      if (!params.size) return icJson(await listIcAssignments(ctx));
      const id = params.get("caseId"), revision = params.get("revision");
      if (params.size !== 2 || !id || !revision || !/^sha256:[a-f0-9]{64}$/.test(revision)) return icUnavailable();
      return icJson(await reviewParticipantPacket(ctx, id, revision, doc => canDeliverArtifact(ctx.auth, doc)));
    }
    catch { return icUnavailable(); }
  } catch (error) {
    return icErrorResponse(error);
  }
}
