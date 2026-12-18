import { ArtifactError, createBlankArtifact } from "@finnor/artifacts";
import { createRetentionArtifact } from "@finnor/private-equity/src/document-financial-review";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { assertCurrentWorkResponse, readWorkResponseVersion } from "../../../lib/work-access";
import { requireContext } from "../../../lib/auth";
import { artifactActor, artifactErrorResponse, boundedJson, requiredString, requiredUuid } from "../../../lib/artifacts";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const actor = artifactActor(ctx);
    const body = await boundedJson(req, 16_384);
    const kind = requiredString(body.kind, "INVALID_ARTIFACT_KIND", 9);
    if (kind === "retention") {
      const workId = requiredUuid(body.workId);
      const medium = body.medium ?? "workbook";
      if (!["workbook","memo","deck","meeting","seller"].includes(medium as string) ||
        Object.keys(body).some(key => !["kind","workId","medium"].includes(key))) throw new ArtifactError("INVALID_RETENTION_REQUEST");
      const gate = await readWorkResponseVersion(ctx, workId, "financial-evidence");
      const result = await createRetentionArtifact({ auth:ctx }, workId, req.signal, medium as string);
      await assertCurrentWorkResponse(ctx, gate, "financial-evidence");
      if (Date.now() >= result.expires) throw new ArtifactError("DOCUMENT_NOT_FOUND");
      return Response.json(result, {status:201, headers:{"cache-control":"private, no-store"}});
    }
    if (!["xlsx", "docx", "pptx"].includes(kind)) throw new ArtifactError("INVALID_ARTIFACT_KIND");
    const result = await createBlankArtifact(actor, { kind: kind as "xlsx" | "docx" | "pptx", title: requiredString(body.title, "INVALID_ARTIFACT_TITLE", 500) });
    return Response.json({ documentId: result.documentId, version: result.version, semanticHash: result.ir.semanticHash }, { status: 201 });
  } catch (error) {
    if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND")
      return artifactErrorResponse(new ArtifactError("DOCUMENT_NOT_FOUND"));
    return artifactErrorResponse(error);
  }
}
