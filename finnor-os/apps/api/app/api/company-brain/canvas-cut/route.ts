import { z } from "zod";
import { requireContext } from "../../../../lib/auth";
import { readCanvasCut } from "../../../../lib/canvas-cut";
import { RootSchema, companyBrainError, companyBrainResponse, readCompanyBrainJson } from "../../../../lib/company-brain-request";

const Selection = z.object({
  root: RootSchema.nullable(),
  workId: z.string().uuid().nullable(),
  icCaseId: z.string().uuid().nullable(),
  icAsOf: z.union([z.string().datetime({ offset: true }), z.literal(false)]).nullable().optional(),
}).strict();

// Compile the snapshot reader without the unrelated mutation handlers. The
// reader still authenticates each owner and rechecks access before release.
export async function POST(req: Request): Promise<Response> {
  try {
    const [auth, body] = await Promise.allSettled([requireContext(req), readCompanyBrainJson(req)]);
    if (auth.status === "rejected") throw auth.reason;
    if (body.status === "rejected") throw body.reason;
    const input = Selection.parse(body.value);
    return companyBrainResponse(await readCanvasCut({ auth: auth.value }, input, req.signal, {
      workVoteFence: true,
      commercialReview: async (owner, workId, signal) => {
        const { readSignedCommercialReview } = await import("../../../../../../packages/orchestration/src/commercial-financing-review");
        return readSignedCommercialReview(owner, workId, signal);
      },
    }));
  } catch (error) {
    return companyBrainError(error);
  }
}
