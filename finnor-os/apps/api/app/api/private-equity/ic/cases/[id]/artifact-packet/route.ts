import { ArtifactError } from "@finnor/artifacts";
import { IcArtifactPacketRequestSchema, prepareIcArtifactPacket, readIcArtifactPacketQueue } from "../../../../../../../../../packages/private-equity/src/ic-artifact-packet";
import { artifactErrorResponse, requireReadableArtifact } from "../../../../../../../lib/artifacts";
import { icErrorResponse, icJson, IcUuidSchema, parseIcBody, requireIcContext } from "../../../../../../../lib/ic";
import { z } from "zod";

export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const [ctx, { id }] = await Promise.all([requireIcContext(req), params]);
    const query = new URL(req.url).searchParams;
    const caseVersion = z.coerce.number().int().positive().parse(query.get("caseVersion"));
    const deck = { documentId: IcUuidSchema.parse(query.get("deckDocumentId")), versionId: IcUuidSchema.parse(query.get("deckVersionId")) };
    await requireReadableArtifact(ctx.auth, deck.documentId);
    const queue = await readIcArtifactPacketQueue(ctx, IcUuidSchema.parse(id), caseVersion, deck);
    for (const { basis } of queue) await requireReadableArtifact(ctx.auth, basis.workbook.documentId);
    return icJson(queue);
  } catch (error) {
    if (error instanceof ArtifactError) return artifactErrorResponse(error);
    return icErrorResponse(error);
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const [ctx, request, { id }] = await Promise.all([
      requireIcContext(req), parseIcBody(req, IcArtifactPacketRequestSchema), params,
    ]);
    const caseId = IcUuidSchema.parse(id);
    await requireReadableArtifact(ctx.auth, request.basis.workbook.documentId);
    await requireReadableArtifact(ctx.auth, request.basis.deck.documentId);
    return icJson(await prepareIcArtifactPacket(ctx, caseId, request));
  } catch (error) {
    if (error instanceof ArtifactError) return artifactErrorResponse(error);
    return icErrorResponse(error);
  }
}
