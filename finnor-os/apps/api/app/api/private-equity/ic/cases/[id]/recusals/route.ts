import { recordIcCaseRecusal } from "../../../../../../../../../packages/private-equity/src/ic-repository";
import { handleIcPost, IcRecusalSchema, IcUuidSchema } from "../../../../../../../lib/ic";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const route = await params;
  return handleIcPost(req, IcRecusalSchema, async (ctx, body) => {
    const icCaseId = IcUuidSchema.parse(route.id);
    const row = await recordIcCaseRecusal(ctx, { icCaseId, ...body });
    return { icCaseId, employeeId: body.employeeId, recused: body.recused, revision: row?.revision ?? null };
  });
}
