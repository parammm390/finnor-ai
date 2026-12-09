import { RecordInstallationReviewerReceiptSchema } from "@finnor/policy-schema";
import { InstallationTemplateError, recordInstallationReviewerReceipt } from "@finnor/orchestration";
import { errorResponse, requireContext } from "../../../../../lib/auth";

/** Records an independent reviewer's acceptance or rejection receipt on a real run. */
export async function POST(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const parsed = RecordInstallationReviewerReceiptSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues.map((issue) => issue.message).join("; ") },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    const receipt = await recordInstallationReviewerReceipt({
      ctx,
      packId: parsed.data.packId,
      runId: parsed.data.runId,
      outcome: parsed.data.outcome,
      note: parsed.data.note,
      expectedTemplateFingerprint: parsed.data.expectedTemplateFingerprint,
      kickoffAt: parsed.data.kickoffAt,
    });
    return Response.json({ receipt }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof InstallationTemplateError) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status, headers: { "cache-control": "no-store" } },
      );
    }
    return errorResponse(error);
  }
}
