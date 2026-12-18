import { createIcQuestion } from "../../../../../../../../../packages/private-equity/src/ic-repository";
import { handleIcPost, IcCreateQuestionSchema, IcUuidSchema } from "../../../../../../../lib/ic";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const route = await params;
  return handleIcPost(req, IcCreateQuestionSchema, async (ctx, body) => {
    const icCaseId = IcUuidSchema.parse(route.id);
    if (ctx.auth.role === "owner") return createIcQuestion(ctx, { icCaseId, ...body });
    const { question } = await createIcQuestion(ctx, { icCaseId, ...body,
      idempotencyKey: `correction:${ctx.auth.userId}:${IcUuidSchema.parse(body.idempotencyKey)}` });
    return { icCaseId, employeeId: question.raisedBy, correctionId: question.id };
  }, 201, "recipient");
}
