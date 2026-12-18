// One signed local upload into an employee's own blank Office file or
// its manual successor. Work identifies the request. It grants no write.
import { canExerciseAuthorityTx, employeeAuthoritySnapshotTx } from "@finnor/authority";
import { readableEmployeeWorkIds, transactionClient, withTenant, type Db } from "@finnor/db";
import { ARTIFACT_LIMITS, ArtifactError, ensure, semanticHash, sha256 } from "@finnor/ooxml";
import { assertDeliverySessionTx, AuthVerificationError } from "@finnor/security";
import type { TenantContext } from "@finnor/shared-types";
import { createBlankArtifactBytes } from "./creation";
import { beginDocumentUpload } from "./document-stream";

type Target = {
  workId: string; inputId: string; documentId: string; expectedHead: string;
  deadline: number; size: number; sha256: string;
};

export async function uploadWorkDocument(context: TenantContext, target: Target,
  stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const ctx = structuredClone(context);
  const { tenantId, userId, employeeId, deliverySession, authorityRevision } = ctx;
  const { workId, inputId, documentId, expectedHead, deadline, size, sha256: digest } = target;
  ensure(ctx.role === "owner" && employeeId === userId && deliverySession &&
    authorityRevision !== undefined, "UPLOAD_DENIED");
  ensure(Number.isSafeInteger(size) && size > 0 && size <= ARTIFACT_LIMITS.bytes, "UPLOAD_SIZE_LIMIT");
  ensure(/^[0-9a-f]{64}$/.test(digest), "INVALID_UPLOAD_DIGEST");
  const end = Math.min(deadline, Date.parse(deliverySession.expiresAt));
  ensure(Number.isSafeInteger(end) && Date.now() < end && end <= Date.now() + 20_000, "UPLOAD_EXPIRED");
  const attempt = semanticHash({ tenantId, userId, workId, inputId, documentId, expectedHead, digest, size,
    purpose: "artifact:upload", authorityRevision });
  const sourceRef = semanticHash({ purpose: "work-document", tenantId, userId, workId, documentId });
  const guard = async (db: Db, phase: "admit" | "receive" | "publish") => {
    signal.throwIfAborted();
    ensure(Date.now() < end, "UPLOAD_EXPIRED");
    const client = transactionClient(db);
    try { await assertDeliverySessionTx(ctx, client, phase === "admit"); }
    catch (error) {
      if (error instanceof AuthVerificationError) throw new ArtifactError("UPLOAD_DENIED");
      throw error;
    }
    const authority = await employeeAuthoritySnapshotTx(ctx, client);
    ensure(authority.revision === authorityRevision && await canExerciseAuthorityTx(ctx, {
      operation: "action", capability: "artifact:upload", risk: "medium", resource: { type: "document", id: documentId }, workId,
    }, client), "UPLOAD_DENIED");
    ensure((await readableEmployeeWorkIds(tenantId, [workId], userId, db)).length === 1, "UPLOAD_DENIED");
    // Lock the actual Work and check its latest input again at publication.
    const work = await client.query(`SELECT id FROM finnor_os.works
      WHERE tenant_id=$1 AND id=$2 AND created_by=$3 AND status NOT IN ('failed','cancelled')
      AND (current_owner_id IS NULL OR current_owner_id=$3) AND (assigned_to IS NULL OR assigned_to=$3)
      FOR SHARE`, [tenantId, workId, userId]);
    ensure(work.rowCount === 1, "UPLOAD_DENIED");
    const input = await client.query(`SELECT id,created_by FROM finnor_os.work_inputs
      WHERE tenant_id=$1 AND work_id=$2 AND id=finnor_os.current_work_input_id($1,$2)`, [tenantId, workId]);
    ensure(input.rows[0]?.id === inputId && input.rows[0].created_by === userId, "UPLOAD_DENIED");
    const result = await client.query<{ title: string; format: "xlsx" | "docx" | "pptx"; origin: string;
      byte_sha256: string; head: string; parent_version_id: string | null; source_ref: string | null }>(`
      SELECT d.title,v.format,v.origin,v.byte_sha256,v.id AS head,v.parent_version_id,v.source_ref
      FROM finnor_os.documents d JOIN finnor_os.document_version_heads h
        ON h.tenant_id=d.tenant_id AND h.document_id=d.id AND h.kind='current' AND h.head_key='default'
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.id=h.version_id AND v.document_id=d.id
      WHERE d.tenant_id=$1 AND d.id=$2 AND d.created_by=$3 AND d.archived_at IS NULL
        AND d.kind=v.format AND v.format IN ('xlsx','docx','pptx') AND v.created_by=$3
        AND d.source_system IN ('finnor_generated','manual_upload')`, [tenantId, documentId, userId]);
    const source = result.rows[0];
    ensure(source, "DOCUMENT_NOT_FOUND");
    if (phase === "publish") {
      ensure(source.parent_version_id === expectedHead && source.byte_sha256 === digest &&
        source.origin === "manual_upload" && source.source_ref === sourceRef, "UPLOAD_VERSION_MISMATCH");
    } else {
      ensure(source.head === expectedHead, "STALE_BRANCH_HEAD");
      ensure((source.origin === "manual_upload" && source.source_ref === sourceRef) || (source.origin === "finnor_generated" &&
        !source.parent_version_id && source.byte_sha256 === sha256(createBlankArtifactBytes(source.format))), "UPLOAD_DENIED");
    }
    ensure(!authority.validUntil || Date.parse(authority.validUntil) > Date.now(), "UPLOAD_DENIED");
    signal.throwIfAborted();
    return { title: source.title, validUntil: authority.validUntil };
  };
  const initial = await withTenant(tenantId, db => guard(db, "admit"), userId);
  const scope = { workId, documentId, expectedHead, title: initial.title, attempt, rightsRevision: authorityRevision,
    deadline: Math.min(end, initial.validUntil ? Date.parse(initial.validUntil) : end), ioBudget: 2 * size,
    size, sha256: digest, sourceRef };
  const stage = beginDocumentUpload(ctx, scope, async (_, __, db) => {
    const current = db ? await guard(db, "publish") : await withTenant(tenantId, tx => guard(tx, "receive"), userId);
    return current.title === initial.title && current.validUntil === initial.validUntil;
  });
  const reader = stream.getReader();
  const cancel = () => { stage.close(); void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  async function* windows() {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      for (let at = 0; at < value.byteLength; at += 65536) yield value.subarray(at, at + 65536);
    }
  }
  try {
    signal.throwIfAborted();
    const cursor = await stage.receive(ctx, stage.initial, windows());
    ensure(!cursor.interrupted && cursor.offset === size, "UPLOAD_INCOMPLETE");
    const saved = await stage.publish(ctx, cursor);
    return { documentId, version: saved.version, semanticHash: saved.ir.semanticHash,
      opaqueParts: saved.ir.opaqueParts, attempt, workId, inputId };
  } catch (err) {
    if (err instanceof Error && err.message === "STALE_BRANCH_HEAD") throw new ArtifactError("STALE_BRANCH_HEAD");
    throw err;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
