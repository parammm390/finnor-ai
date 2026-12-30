import { z } from "zod";
import { handleIcGet } from "../../../../../lib/ic";
import { inspectBasis } from "../../../../../../../packages/private-equity/src/capital-learning/ledger";
import { readReview } from "../../../../../../../packages/private-equity/src/capital-learning/review";

export const runtime = "nodejs";

const instant = z.string().datetime({ precision: 6 });
const query = z.union([
  z.object({ view: z.literal("fund") }).strict(),
  z.object({ asOf: instant.optional() }).strict(),
  z.object({ asOf: instant, decision: z.string().uuid() }).strict(),
]);
export async function GET(req: Request) {
  return handleIcGet(req, async ctx => {
    const options = query.parse(Object.fromEntries(new URL(req.url).searchParams));
    if ("view" in options) {
      const { readFund } = await import("../../../../../../../packages/private-equity/src/capital-learning/fund");
      return readFund(ctx);
    }
    return "decision" in options ? inspectBasis(ctx, options.decision, options.asOf) : readReview(ctx, options.asOf);
  });
}
