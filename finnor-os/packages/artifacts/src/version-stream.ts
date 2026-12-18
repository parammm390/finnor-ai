import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { withDatabaseExecutionDeadline, withTenant } from "@finnor/db";
import { ARTIFACT_LIMITS, ArtifactError, ensure } from "@finnor/ooxml";
import type { ArtifactActor } from "./service";

const WINDOW = 64 * 1024;
type ReadGrant = {
  documentId: string;
  versionId: string;
  deadline: number;
  byteBudget: number;
  signal: AbortSignal;
};
type Manifest = {
  title: string; media: string; format: string; size: number; digest: string;
  present: boolean; available: boolean; verified: boolean;
};

// A fresh request must recover its own permission. No cursor, pooled connection
// or capability is left with the client between pulls. Verify the whole digest
// before sending a prefix and the concatenated bytes before closing the body.
export async function openVersionStream(actor: ArtifactActor, request: ReadGrant,
  authorize: (owner: Readonly<ArtifactActor>, id: string) => Promise<boolean>) {
  const principal = Object.freeze({ ...actor });
  const { documentId, versionId, deadline, byteBudget, signal } = request;
  const { tenantId } = principal;
  const end = performance.now() + (deadline - Date.now());
  let cancelled = false;
  function check() {
    signal.throwIfAborted();
    ensure(!cancelled && Number.isSafeInteger(deadline) && Date.now() < deadline &&
      performance.now() < end, "DOWNLOAD_EXPIRED");
  }
  async function current() {
    check();
    const remaining = Math.min(deadline - Date.now(), end - performance.now());
    ensure(remaining > 0 && remaining <= 2_147_483_647, "DOWNLOAD_EXPIRED");
    let interrupt: () => void;
    const stopped = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new ArtifactError("DOWNLOAD_EXPIRED")), remaining);
      const aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
      interrupt = () => { clearTimeout(timer); signal.removeEventListener("abort", aborted); };
    });
    try {
      const allowed = withDatabaseExecutionDeadline(end, () => authorize(principal, documentId));
      ensure(await Promise.race([allowed, stopped]), "DOCUMENT_NOT_FOUND");
    }
    finally { interrupt!(); }
    check();
  }
  await current();
  const manifest = await withDatabaseExecutionDeadline(end, () => withTenant(tenantId, async db => {
    const result = await db.execute(sql`
      SELECT d.title, v.media_type AS media, v.format, v.size_bytes::int AS size, v.byte_sha256 AS digest,
        c.version_id IS NOT NULL AS present, c.storage_backend='postgres' AND c.bytes IS NOT NULL AS available,
        c.size_bytes=v.size_bytes AND v.size_bytes=octet_length(c.bytes) AND c.media_type=v.media_type
          AND c.sha256=v.byte_sha256 AND encode(sha256(c.bytes),'hex')=v.byte_sha256 AS verified
      FROM finnor_os.document_versions v
      JOIN finnor_os.documents d ON d.tenant_id=v.tenant_id AND d.id=v.document_id
      LEFT JOIN finnor_os.document_version_contents c ON c.tenant_id=v.tenant_id AND c.version_id=v.id
      WHERE v.tenant_id=${tenantId}::uuid AND v.document_id=${documentId}::uuid AND v.id=${versionId}::uuid`);
    return result.rows[0] as Manifest | undefined;
  }, principal.employeeId ?? principal.userId));
  check();
  if (!manifest) return null;
  if (!manifest.present) throw new Error("DOCUMENT_VERSION_CONTENT_MISSING");
  if (!manifest.available) throw new Error("DOCUMENT_VERSION_CONTENT_BACKEND_UNAVAILABLE");
  const { title, media, format, size, digest } = manifest;
  ensure(manifest.verified && Number.isSafeInteger(size) && size >= 0 && size <= ARTIFACT_LIMITS.bytes,
    "DOCUMENT_VERSION_CONTENT_MISMATCH");
  ensure(Number.isSafeInteger(byteBudget) && byteBudget >= size, "DOWNLOAD_BYTE_LIMIT");
  await current();
  const hash = createHash("sha256");
  let offset = 0;
  // Only a live owner can pause between verified pulls. A disconnected
  // transport can replace its sink, never the grant, hash state or clock.
  // Abort of the owner signal, cancellation and failed reads are terminal.
  let active: ReadableStreamDefaultController<Uint8Array> | undefined;
  let reading = false;
  let lease: string | undefined;
  const stream = () => new ReadableStream<Uint8Array>({
    start(controller) { active = controller; },
    async pull(controller) {
      ensure(controller === active && !reading, "DOWNLOAD_OWNER_MISMATCH");
      reading = true;
      try {
        check();
        const count = Math.min(WINDOW, size - offset);
        const bytes = await withDatabaseExecutionDeadline(end, () => withTenant(tenantId, async db => {
          const result = await db.execute(sql`
            SELECT substring(c.bytes FROM ${offset + 1}::int FOR ${count}::int) AS chunk
            FROM finnor_os.document_version_contents c
            JOIN finnor_os.document_versions v ON c.tenant_id=v.tenant_id AND c.version_id=v.id
            WHERE v.tenant_id=${tenantId}::uuid AND v.document_id=${documentId}::uuid AND v.id=${versionId}::uuid
              AND c.storage_backend='postgres' AND c.sha256=${digest} AND c.size_bytes=${size}
              AND v.byte_sha256=c.sha256 AND v.size_bytes=c.size_bytes`);
          return result.rows[0]?.chunk;
        }, principal.employeeId ?? principal.userId));
        await current();
        ensure(Buffer.isBuffer(bytes) && bytes.length === count, "DOCUMENT_VERSION_CONTENT_MISMATCH");
        hash.update(bytes);
        offset += count;
        if (offset === size) ensure(hash.digest("hex") === digest, "DOCUMENT_VERSION_CONTENT_MISMATCH");
        if (count) controller.enqueue(new Uint8Array(bytes));
        if (offset === size) { controller.close(); active = undefined; }
      } catch (error) {
        cancelled = true;
        active = undefined;
        throw error;
      } finally { reading = false; }
    },
    cancel() { cancelled = true; active = undefined; },
  }, { highWaterMark: 0 });
  function pause() {
    check();
    ensure(active && !reading && offset > 0 && offset < size, "DOWNLOAD_NOT_PAUSABLE");
    active.error(new ArtifactError("DOWNLOAD_PAUSED"));
    active = undefined;
    lease = randomUUID();
    return Object.freeze({ lease, offset, prefix: hash.copy().digest("hex") });
  }
  async function resume(caller: ArtifactActor, cursor: ReturnType<typeof pause>) {
    check();
    ensure(!active && lease && cursor.lease === lease && cursor.offset === offset &&
      cursor.prefix === hash.copy().digest("hex") && caller.tenantId === tenantId &&
      caller.userId === principal.userId && caller.employeeId === principal.employeeId &&
      caller.role === principal.role, "DOWNLOAD_OWNER_MISMATCH");
    lease = undefined;
    await current();
    return stream();
  }
  return { title, media, format, size, digest, body: stream(), pause, resume };
}
