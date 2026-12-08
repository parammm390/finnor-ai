import { manageUnderwritingResponsibility, UnderwritingResponsibilityCommand, UnderwritingResponsibilityError } from "@finnor/orchestration";
import { errorResponse, requireContext } from "../../../../lib/auth";

export async function POST(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const parsed = UnderwritingResponsibilityCommand.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: "Invalid underwriting responsibility command" }, { status: 400 });
    const result = await manageUnderwritingResponsibility(ctx, parsed.data);
    return Response.json(result, {
      status: result.kind === "trigger" && result.status === "submitted" ? 202 : 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof UnderwritingResponsibilityError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(error);
  }
}
