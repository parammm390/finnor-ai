import { z } from "zod";
import { readCapabilityRun } from "../../../../../../../packages/orchestration/src/capabilities/repository";
import { requireCapabilityActor, capabilityError } from "../../../../../lib/capabilities";

export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const actor = await requireCapabilityActor(request), { id } = await context.params;
    const run = await readCapabilityRun(actor, z.string().uuid().parse(id));
    const feedback = run?.result?.comparison
      ? await (await import("../../../../../../../packages/orchestration/src/capabilities/prediction-feedback"))
          .readPredictionFeedback(actor, run)
      : undefined;
    return Response.json(run ? { run, feedback } : { code: "CAPABILITY_RUN_NOT_FOUND" }, { status: run ? 200 : 404, headers: { "cache-control": "no-store" } });
  } catch (error) { return capabilityError(error); }
}
