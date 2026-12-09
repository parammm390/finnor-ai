import { getArtifactWithContext } from "@finnor/artifacts";
import { openArtifactInspection } from "../../../../../lib/artifact-inspection";
import { requireContext } from "../../../../../lib/auth";
import { artifactActor, artifactErrorResponse, readAuthorizedArtifact, UUID } from "../../../../../lib/artifacts";

export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    if (!UUID.test(id)) return Response.json({ error: "Invalid Document ID", code: "invalid_id" }, { status: 400 });
    const ctx = await requireContext(req);
    const query = new URL(req.url).searchParams;
    const requestedVersion = query.get("versionId") ?? undefined;
    if (requestedVersion && !UUID.test(requestedVersion)) return Response.json({ error: "Invalid DocumentVersion ID", code: "invalid_id" }, { status: 400 });
    return await readAuthorizedArtifact(ctx, id, async (db, current) => {
      const actor = artifactActor(current);
      const { artifact, context } = await getArtifactWithContext(actor, id, requestedVersion, db);
      return Response.json({
        documentId: id,
        document: artifact.document,
        version: artifact.version,
        versions: artifact.versions,
        heads: artifact.heads,
        semantic: {
          schema: artifact.ir.schema,
          kind: artifact.ir.kind,
          semanticHash: artifact.ir.semanticHash,
          nodeCount: artifact.ir.nodes.length,
          warnings: artifact.ir.warnings,
          calculationStatus: artifact.calculationStatus,
        },
        ...(query.get("view") === "inspection" ? { inspection: openArtifactInspection(current.tenantId, id, artifact, query) } : {}),
        comments: context.comments,
        reviews: context.reviews,
        bindings: context.bindings,
        lineage: context.lineage,
        publications: context.publications,
        providerCreations: context.providerCreations,
      }, { headers: { "cache-control": "private, no-store" } });
    });
  } catch (error) {
    return artifactErrorResponse(error);
  }
}
