import { getArtifactWithContext, getArtifact, semanticHash } from "@finnor/artifacts";
import { openArtifactInspection } from "../../../../../lib/artifact-inspection";
import { requireContext } from "../../../../../lib/auth";
import { artifactActor, artifactErrorResponse, canDeliverArtifact, requireReadableArtifact, UUID } from "../../../../../lib/artifacts";

export const runtime = "nodejs";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    if (!UUID.test(id)) return Response.json({ error: "Invalid Document ID", code: "invalid_id" }, { status: 400 });
    const ctx = await requireContext(req);
    const actor = artifactActor(ctx);
    const query = new URL(req.url).searchParams;
    const requestedVersion = query.get("versionId") ?? undefined;
    const citation = query.get("view") === "citation";
    const anchor = query.get("anchorId");
    if (query.getAll("view").length > 1 || query.getAll("versionId").length > 1 ||
        (citation && (!requestedVersion || !anchor?.trim() || query.getAll("anchorId").length !== 1))) {
      return Response.json({ error: "A citation needs one version and one anchor" }, { status: 400 });
    }
    if (requestedVersion && !UUID.test(requestedVersion)) return Response.json({ error: "Invalid DocumentVersion ID", code: "invalid_id" }, { status: 400 });
    const restricted = await requireReadableArtifact(ctx, id);
    if (citation) {
      const artifact = await getArtifact(actor, id, requestedVersion);
      // One immutable read supplies the title, byte digest and exact semantic node.
      // Do not fetch collaboration history or resolve a missing pin to the head.
      const headers = { "cache-control": "private, no-store" };
      const matches = artifact.ir.nodes.filter(node => node.id === anchor);
      const node = matches[0];
      if (matches.length !== 1 || !node || semanticHash(node.data) !== node.hash ||
          artifact.document.id !== id || artifact.version.document_id !== id ||
          artifact.version.id !== requestedVersion || req.signal.aborted || !await canDeliverArtifact(ctx, id)) {
        return Response.json({ error: "Citation unavailable" }, { status: 404, headers });
      }
      return Response.json({
        documentId: artifact.document.id, versionId: artifact.version.id,
        title: artifact.document.title, byteSha256: artifact.version.byte_sha256,
        kind: artifact.ir.kind, semanticHash: artifact.ir.semanticHash, node,
      }, { headers });
    }
    const { artifact, context } = await getArtifactWithContext(actor, id, requestedVersion);
    if (query.get("view") === "inspection") {
      if (req.signal.aborted || !await canDeliverArtifact(ctx, id)) {
        return Response.json({ error: "Document unavailable" }, { status: 404, headers: { "cache-control": "private, no-store" } });
      }
    } else if (restricted) await requireReadableArtifact(ctx, id);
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
      ...(query.get("view") === "inspection" ? { inspection: openArtifactInspection(ctx.tenantId, id, artifact, query) } : {}),
      comments: context.comments,
      reviews: context.reviews,
      bindings: context.bindings,
      lineage: context.lineage,
      publications: context.publications,
      providerCreations: context.providerCreations,
    }, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    return artifactErrorResponse(error);
  }
}
