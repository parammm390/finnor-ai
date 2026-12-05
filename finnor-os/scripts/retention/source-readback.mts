/** Independent fresh-process readback of the ordinary source consumers. */
import { createHash } from "node:crypto";
import { closePool, withTenant } from "@finnor/db";
import { loadDocumentVersion } from "@finnor/data-platform";
import { DeterministicLocalEmbedder, querySemantic, querySemanticDocumentVersion } from "@finnor/memory";

const [tenantId, documentId, versionId] = process.argv.slice(2);
if (![tenantId, documentId, versionId].every(value => /^[0-9a-f-]{36}$/i.test(value ?? ""))) {
  throw new Error("Expected exact tenant, document and version UUIDs");
}
if (process.env.NODE_ENV !== "test") throw new Error("Disposable source readback requires NODE_ENV=test");
try {
  const embedder = new DeterministicLocalEmbedder();
  const current = await querySemantic(tenantId!, "document paragraph", 100, embedder);
  const historical = await querySemanticDocumentVersion(tenantId!, documentId!, versionId!, "document paragraph", 100, embedder);
  const loaded = await withTenant(tenantId!, db => loadDocumentVersion(db, tenantId!, documentId!, versionId!));
  console.log(JSON.stringify({
    pid: process.pid,
    current: current.filter(hit => hit.documentId === documentId).map(hit => ({ id: hit.id, contentHash: hit.contentHash, versionId: hit.documentVersionId })),
    historical: historical.map(hit => ({ id: hit.id, contentHash: hit.contentHash, versionId: hit.documentVersionId })),
    bytesSha256: loaded ? createHash("sha256").update(loaded.bytes).digest("hex") : null,
  }));
} finally { await closePool(); }
