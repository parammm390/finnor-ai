import { markIcReadyForReview } from "../../../../../../../../../packages/private-equity/src/ic-repository";
import { handleIcPost, IcPacketTransitionSchema, IcUuidSchema } from "../../../../../../../lib/ic";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const route = await params;
  return handleIcPost(req, IcPacketTransitionSchema, (ctx, body) => markIcReadyForReview(ctx, { icCaseId: IcUuidSchema.parse(route.id), ...body }));
}
