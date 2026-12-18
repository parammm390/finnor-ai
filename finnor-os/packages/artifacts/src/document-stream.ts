import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_LIMITS, ArtifactError, ensure } from "@finnor/ooxml";
import { withDatabaseExecutionDeadline, type Db } from "@finnor/db";
import { ingestArtifact, type ArtifactActor } from "./service";

const WINDOW = 64 * 1024;
type Scope = Readonly<{
  workId: string; documentId: string; expectedHead: string; title: string;
  attempt: string; rightsRevision: number; deadline: number; ioBudget: number;
  size: number; sha256: string; sourceRef?: string;
}>;
type Owner = (actor: Readonly<ArtifactActor>, scope: Scope, db?: Db) => Promise<boolean>;

// Owner-local only. An open, unlinked inode is the lease. Neither a path nor
// a caller-provided byte offset can resurrect a lost, closed or expired owner.
// The transaction callback must check effective write rights under owner locks.
export function beginDocumentUpload(actor: ArtifactActor, input: Scope, authorize: Owner) {
  const scope = Object.freeze({ ...input });
  const principal = Object.freeze({ ...actor });
  const remaining = scope.deadline - Date.now();
  ensure(Number.isSafeInteger(scope.deadline) && remaining > 0 && remaining <= 2_147_483_647, "INVALID_UPLOAD_DEADLINE");
  ensure(Number.isSafeInteger(scope.size) && scope.size > 0 && scope.size <= ARTIFACT_LIMITS.bytes &&
    Number.isSafeInteger(scope.ioBudget) && scope.ioBudget >= scope.size * 2 &&
    Number.isSafeInteger(scope.rightsRevision) && scope.rightsRevision >= 0 &&
    scope.workId && scope.attempt && scope.documentId && scope.expectedHead &&
    /^[a-f0-9]{64}$/.test(scope.sha256), "INVALID_UPLOAD_SCOPE");
  const expires = performance.now() + remaining;
  const digest = createHash("sha256");
  let fd: number | undefined, closed = false, busy = false;
  let offset = 0, read = 0, written = 0, resumes = 0, denied = 0, interruptions = 0;
  let lease = randomUUID();
  const stop = new AbortController();
  const timer = setTimeout(() => close("UPLOAD_EXPIRED"), remaining);
  timer.unref();
  function close(reason = "UPLOAD_CLOSED") {
    if (closed) return;
    clearTimeout(timer);
    closed = true;
    stop.abort(new ArtifactError(reason));
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
  }
  function check() {
    if (Date.now() >= scope.deadline || performance.now() >= expires) {
      close("UPLOAD_EXPIRED");
      throw new ArtifactError("UPLOAD_EXPIRED");
    }
    stop.signal.throwIfAborted();
  }
  function charge(amount: number) {
    check();
    ensure(read + written + amount <= scope.ioBudget, "UPLOAD_IO_LIMIT");
  }
  // A stalled producer must not keep a worker or an authorization wait alive.
  async function bounded<T>(operation: Promise<T>): Promise<T> {
    const { signal } = stop;
    let cancel: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    });
    try { return await Promise.race([operation, stopped]); }
    finally { signal.removeEventListener("abort", cancel!); }
  }
  async function current(db?: Db) {
    check();
    const allowed = await bounded(withDatabaseExecutionDeadline(expires, () => authorize(principal, scope, db)));
    check();
    if (!allowed) { denied++; throw new ArtifactError("UPLOAD_DENIED"); }
  }
  function checkpoint() {
    return { lease, offset, prefix: digest.copy().digest("hex") };
  }
  function reopen(final: boolean) {
    ensure(fd !== undefined && fstatSync(fd).size === offset, "UPLOAD_SIZE_MISMATCH");
    const bytes = Buffer.allocUnsafe(final ? offset : WINDOW);
    const hash = createHash("sha256");
    for (let at = 0; at < offset;) {
      const n = Math.min(WINDOW, offset - at), pos = final ? at : 0;
      charge(n);
      const got = readSync(fd, bytes, pos, n, at);
      read += got;
      ensure(got === n, "UPLOAD_TRUNCATED");
      hash.update(bytes.subarray(pos, pos+n));
      at += n;
    }
    const actual = hash.digest("hex");
    ensure(actual === checkpoint().prefix && (!final || actual === scope.sha256), "UPLOAD_DIGEST_MISMATCH");
    return bytes;
  }
  function claim(caller: ArtifactActor, prior: ReturnType<typeof checkpoint>) {
    check();
    const expected = checkpoint();
    if (caller.tenantId !== principal.tenantId || caller.userId !== principal.userId ||
        caller.employeeId !== principal.employeeId || caller.role !== principal.role ||
        prior.lease !== lease || prior.offset !== offset || prior.prefix !== expected.prefix) {
      denied++;
      throw new ArtifactError("UPLOAD_OWNER_MISMATCH");
    }
    ensure(!busy, "UPLOAD_BUSY");
    busy = true;
    lease = randomUUID();
  }
  return {
    initial: checkpoint(),
    stats: () => ({ read, written, resumes, interruptions, denied, closed, retainedBytes: closed ? 0 : offset }),
    close: () => close(),
    async receive(caller: ArtifactActor, prior: ReturnType<typeof checkpoint>, stream: AsyncIterable<Uint8Array>) {
      claim(caller, prior);
      let iterator: AsyncIterator<Uint8Array> | undefined;
      try {
        await current();
        if (fd === undefined) {
          const path = join(tmpdir(), "finnor-upload-" + randomUUID());
          fd = openSync(path, "wx+", 0o600);
          unlinkSync(path);
        } else { resumes++; reopen(false); }
        iterator = stream[Symbol.asyncIterator]();
        for (;;) {
          let item: IteratorResult<Uint8Array>;
          try {
            item = await bounded(iterator.next());
          } catch {
            // Only a transport interruption is resumable. Failed custody,
            // validation and I/O checks are terminal.
            await current();
            interruptions++;
            return { ...checkpoint(), interrupted: true };
          }
          if (item.done) { iterator = undefined; break; }
          check();
          ensure(item.value instanceof Uint8Array && item.value.length > 0 &&
            item.value.length <= WINDOW && offset + item.value.length <= scope.size, "UPLOAD_RANGE_LIMIT");
          const bytes = Buffer.from(item.value);
          await current();
          charge(bytes.length);
          const count = writeSync(fd, bytes, 0, bytes.length, offset);
          written += count;
          ensure(count === bytes.length, "UPLOAD_SHORT_WRITE");
          digest.update(bytes);
          offset += count;
        }
        await current();
        return { ...checkpoint(), interrupted: false };
      } catch (error) { close(); throw error; }
      finally {
        busy = false;
        if (iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {});
      }
    },
    async publish(caller: ArtifactActor, prior: ReturnType<typeof checkpoint>) {
      claim(caller, prior);
      try {
        await current();
        ensure(offset === scope.size, "UPLOAD_INCOMPLETE");
        const bytes = reopen(true);
        check();
        return await withDatabaseExecutionDeadline(expires, () => ingestArtifact(principal, {
          documentId: scope.documentId, parentVersionId: scope.expectedHead, expectedHead: scope.expectedHead,
          origin: "manual_upload", title: scope.title, bytes, sourceRef: scope.sourceRef,
        }, current));
      } finally { close(); busy = false; }
    },
  };
}
