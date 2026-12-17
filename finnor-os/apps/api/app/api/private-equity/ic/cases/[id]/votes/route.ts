import { canDeliverArtifact } from "../../../../../../../lib/artifacts";
import { recordIcVote, reviewParticipantPacket } from "../../../../../../../../../packages/private-equity/src/ic-repository";
import { handleIcPost, IcUuidSchema, IcVoteSchema } from "../../../../../../../lib/ic";

export const runtime = "nodejs";

// Human-only endpoint: the service derives employeeId from the verified session.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const route = await params;
  return handleIcPost(req, IcVoteSchema, async (ctx, body) => {
    const icCaseId = IcUuidSchema.parse(route.id);
    if (ctx.auth.role === "owner") return recordIcVote(ctx, { icCaseId, ...body });
    if (body.reviewedWork) throw new Error("IC_ASSIGNMENT_UNAVAILABLE");
    await reviewParticipantPacket(ctx, icCaseId, body.expectedPacketRevision, doc => canDeliverArtifact(ctx.auth, doc));
    const { vote } = await recordIcVote(ctx, { icCaseId, ...body,
      idempotencyKey: `ballot:${ctx.auth.userId}:${IcUuidSchema.parse(body.idempotencyKey)}` });
    return { icCaseId, employeeId: vote.employeeId, packetRevisionId: vote.packetRevisionId, choice: vote.choice };
  }, 201, "recipient");
}
