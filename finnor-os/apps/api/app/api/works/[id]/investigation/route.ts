import { isDeepStrictEqual } from "node:util";
import { assess, requestSchema } from "@finnor/private-equity/src/investigation/index";
import { requireContext } from "../../../../../lib/auth";
import { boundedJson, artifactErrorResponse } from "../../../../../lib/artifacts";
import { readInvestigationExhibits } from "../../../../../lib/employee-desk";
import { withRequestOwnedRead } from "../../../../../lib/request-owned-read";
import { assertCurrentWorkResponse, readWorkResponseVersion } from "../../../../../lib/work-access";

/** A POST read keeps assumptions out of URLs and does not mint a decision,
 * modify Work, authorize spend, or confer any new source access. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return withRequestOwnedRead(req, async signal => {
    const headers = { "cache-control": "private, no-store" };
    const missing = () => Response.json({ error: "Work not found" }, { status: 404, headers });
    try {
      const { id } = await params;
      const ctx = await requireContext(req, "recipient");
      const gate = await readWorkResponseVersion(ctx, id, "investigation");
      const input = requestSchema.safeParse(await boundedJson(req, 32768));
      if (new URL(req.url).search || !input.success)
        return Response.json({ error: "Check annual USD amounts, dates and scenario assumptions.",
          fields: input.success ? [] : input.error.issues.slice(0, 6).map(issue => issue.path.join(".")) }, { status: 400, headers });
      const fromWork = input.data.mode === "exhibits";
      if (fromWork && ctx.role !== "owner") return missing();
      const cut = fromWork ? await readInvestigationExhibits(ctx, id) : null;
      if (fromWork && !cut) return missing();
      signal.throwIfAborted();
      const report = assess(input.data, cut?.exhibits ?? [], new Date().toISOString(), signal);
      if (cut && !isDeepStrictEqual(cut, await readInvestigationExhibits(ctx, id))) return missing();
      await assertCurrentWorkResponse(ctx, gate, "investigation");
      signal.throwIfAborted();
      return Response.json({ workId: id, report }, { headers });
    } catch (error) {
      if (signal.aborted) throw error;
      const response = artifactErrorResponse(error);
      response.headers.set("cache-control", headers["cache-control"]);
      return response;
    }
  });
}
