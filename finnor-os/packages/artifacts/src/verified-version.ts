import type { Db } from "@finnor/db";
import { appendDocumentVersion, loadDocumentVersion, type DocumentVersion } from "@finnor/data-platform";
import { ensure, sha256 } from "@finnor/ooxml";

export function checkVersionBytes(version: DocumentVersion, bytes: Buffer) {
  ensure(Number(version.size_bytes) === bytes.length && sha256(bytes) === version.byte_sha256,
    "DOCUMENT_VERSION_CONTENT_MISMATCH");
}

// Caller owns one tenant transaction. The CAS, version and its event remain
// invisible until commit. Never substitute the caller buffer or IR for a read
// from the immutable content store, including when an existing version wins.
export async function appendCheckedVersion(db: Db, input: Parameters<typeof appendDocumentVersion>[1]) {
  const expected = sha256(input.bytes);
  const version = await appendDocumentVersion(db, input);
  const stored = await loadDocumentVersion(db, input.tenantId, input.documentId, version.id);
  ensure(stored && stored.version.id === version.id && stored.version.tenant_id === input.tenantId &&
    stored.version.document_id === input.documentId && stored.version.byte_sha256 === expected &&
    version.byte_sha256 === expected && stored.version.format === input.format &&
    stored.version.media_type === input.mediaType && stored.bytes.equals(input.bytes), "ARTIFACT_SAVE_MISMATCH");
  checkVersionBytes(stored.version, stored.bytes);
  return stored;
}

export async function appendVerifiedVersion(db: Db, input: Parameters<typeof appendDocumentVersion>[1]) {
  return (await appendCheckedVersion(db, input)).version;
}
