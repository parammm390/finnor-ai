// One durable cursor reader per tenant/protocol scope on each gateway.
// Frames contain invalidations only; business values still require authenticated API reads.
import type { ServerResponse } from "node:http";
import type { OperationalDelta } from "@finnor/shared-types";
import {
  decodeOperationalCursor,
  withDatabaseExecutionDeadline,
  encodeOperationalCursor,
  OperationalCheckpointConflict,
  OperationalCursorError,
  operationalDeltaViewerKey,
  operationalWorkIds,
  readOperationalDeltaCheckpoint,
  readOperationalDeltas,
  type OperationalDeltaViewer,
  type OperationalWatchRequest,
} from "@finnor/db";

export const FANOUT_LIMITS = Object.freeze({
  sharedBytes: 1_048_576,
  sharedFrames: 2048,
  writableBytes: 65_536,
  queuedReplays: 256,
  concurrentReplays: 4,
  stalledMillis: 15_000,
  readMillis: 2_500,
  pollMillis: 1_000,
  heartbeatMillis: 2_000,
});

type Checkpoint = Awaited<ReturnType<typeof readOperationalDeltaCheckpoint>>;
type Page = Awaited<ReturnType<typeof readOperationalDeltas>>;
type Reader = {
  checkpoint: typeof readOperationalDeltaCheckpoint;
  page: typeof readOperationalDeltas;
};
type Frame = { inserted?: string | null; workIds: string[]; seq: bigint; cursor: string; wire: string; bytes: number };
export type StreamViewer = OperationalDeltaViewer & { expiresAt?: number };
type Subscriber = {
  res: ServerResponse;
  scope: string;
  rightsVersion?: string;
  membership?: ReadonlySet<string>;
  viewer?: StreamViewer;
  scanSeq: bigint;
  lastFrameSent: string | null;
  needDrain: boolean;
  pressureSince: number | null;
  replayRunning: boolean;
  replayQueued: boolean;
  closed: boolean;
};
export type AdmissionPlan = { scope: string; startSeq: bigint; resyncCursor: string | null; viewer?: StreamViewer };

class SupersededCheckpoint extends Error {}

export class StreamViewerError extends Error {
  readonly code = "stream_viewer_inactive";
  constructor() { super("Realtime access is unavailable"); }
}

function wireDelta(delta: OperationalDelta): string {
  return "id: " + delta.cursor + "\nevent: operational_delta\ndata: " + JSON.stringify(delta) + "\n\n";
}
function seqOf(cursor: string): bigint {
  return decodeOperationalCursor(cursor).seq;
}
function safeResponse(res: ServerResponse): boolean {
  return !res.destroyed && !res.writableEnded;
}
function expired(viewer?: StreamViewer, now = Date.now()): boolean {
  return viewer?.expiresAt !== undefined && viewer.expiresAt <= now;
}

function samePrimary(left: string, right: string): boolean {
  // The last element is the changing transaction cut. The first four
  // identify the database, server endpoint and postmaster generation.
  return JSON.stringify((JSON.parse(left) as unknown[]).slice(0, 4)) ===
    JSON.stringify((JSON.parse(right) as unknown[]).slice(0, 4));
}

/** The server-side scan position is deliberately not a resumable client cursor.
 * The client must reconnect using its own last observed SSE event ID. */
export class TenantDeltaFanout {
  private readonly sessions = new Set<Subscriber>();
  private readonly admissions = new Set<StreamViewer>();
  private readonly replayQueue: Subscriber[] = [];
  private readonly frames: Frame[] = [];
  private bufferedBytes = 0;
  private scope: string | null = null;
  private retentionRevision: string | null = null;
  private checkpoint: Checkpoint | null = null;
  private coverageStart = 0n;
  private covered = 0n;
  private activeReplays = 0;
  private syncPromise: Promise<void> | null = null;
  private syncWanted = false;
  private notified = false;
  private invalidation = 0;
  private lastProof = performance.now();
  private nextHeartbeat = Date.now() + FANOUT_LIMITS.heartbeatMillis;
  private disposed = false;

  constructor(
    readonly tenantId: string,
    private readonly onEmpty: () => void,
    private readonly onError: (error: unknown) => void,
    private readonly reader: Reader = { checkpoint: readOperationalDeltaCheckpoint, page: readOperationalDeltas },
  ) {}

  get subscriberCount(): number { return this.sessions.size; }
  get inUse(): boolean { return this.sessions.size > 0 || this.admissions.size > 0; }
  get replayBytes(): number { return this.bufferedBytes; }

  async prepare(lastEventId?: string, viewer?: StreamViewer): Promise<AdmissionPlan> {
    if (this.disposed) throw new Error("SSE tail already closed");
    // Multiple concurrent admissions share this exact durable synchronization.
    if (viewer) this.admissions.add(viewer);
    try {
      await this.synchronize();
      const checkpoint = this.checkpoint;
      if (!checkpoint || this.disposed) throw new Error("Missing durable operational-delta checkpoint");
      if (viewer && (expired(viewer) || !checkpoint.activeViewers.has(operationalDeltaViewerKey(viewer)))) {
        throw new StreamViewerError();
      }
      if (!lastEventId) return { scope: checkpoint.scope, startSeq: checkpoint.highWater, resyncCursor: null, viewer };
      const decoded = decodeOperationalCursor(lastEventId);
      if (decoded.scope !== checkpoint.scope) throw new OperationalCursorError("scope_mismatch");
      if (decoded.seq > checkpoint.highWater) throw new OperationalCursorError("invalid_cursor");
      return {
        scope: checkpoint.scope,
        startSeq: decoded.seq,
        resyncCursor: decoded.seq < checkpoint.minimum - 1n
          ? encodeOperationalCursor(checkpoint.scope, checkpoint.highWater)
          : null,
        viewer,
      };
    } finally {
      if (viewer) this.admissions.delete(viewer);
    }
  }

  attach(res: ServerResponse, plan: AdmissionPlan): void {
    if (this.disposed || !safeResponse(res)) return;
    const session: Subscriber = {
      res, scope: plan.scope, viewer: plan.viewer, scanSeq: plan.startSeq, lastFrameSent: null,
      membership: plan.viewer && this.checkpoint?.visibility?.get(operationalDeltaViewerKey(plan.viewer))?.membership,
      rightsVersion: plan.viewer && this.checkpoint?.visibility?.get(operationalDeltaViewerKey(plan.viewer))?.version,
      needDrain: false, pressureSince: null, replayRunning: false,
      replayQueued: false, closed: false,
    };
    this.sessions.add(session);
    res.on("close", () => this.remove(session));
    res.on("error", () => this.remove(session));
    res.on("drain", () => {
      if (session.closed) return;
      session.needDrain = false;
      session.pressureSince = null;
      this.wake();
    });
    // Replay and socket drain also pass through a fresh scoped read. A buffered
    // invalidation can outlive the grant that authorized the connection.
    void this.synchronize().catch(error => { this.onError(error); this.disconnect(session); });
  }

  /** An open TCP stream is not a successful database read. Keep this
   * watchdog independent of completion of the previous polling round. */
  checkLiveness(): void {
    if (performance.now() - this.lastProof >= 4_000) {
      for (const session of [...this.sessions]) this.disconnect(session);
    }
    this.sweep();
  }

  pollRequest(snapshot: string | null): OperationalWatchRequest | undefined {
    if (!this.sessions.size) return;
    const checkpoint = this.checkpoint;
    if (checkpoint && Date.now() >= checkpoint.validBefore) {
      this.wake();
      return;
    }
    if (snapshot && snapshot === checkpoint?.snapshot && this.covered >= checkpoint.highWater) {
      this.lastProof = performance.now();
      return;
    }
    if (this.syncPromise) return;
    if (!checkpoint || this.covered < checkpoint.highWater) {
      this.wake();
      return;
    }
    const viewers = this.watchViewers();
    if (!viewers.size || [...this.sessions].some(session => !session.viewer)) {
      this.wake();
      return;
    }
    return { tenantId: this.tenantId, checkpoint, viewers: [...viewers.values()] };
  }

  applyWatchProof(request: OperationalWatchRequest, snapshot: string | null, active: ReadonlySet<string>, unchanged: boolean): void {
    if (this.disposed || this.syncPromise || this.checkpoint !== request.checkpoint) return;
    if (!snapshot || !request.checkpoint.snapshot || !samePrimary(snapshot, request.checkpoint.snapshot)) {
      this.wake();
      return;
    }
    this.closeInactiveViewers(new Set(request.viewers.map(operationalDeltaViewerKey)), active);
    if (!this.sessions.size) return;
    if (unchanged && Date.now() < request.checkpoint.validBefore) {
      this.lastProof = performance.now();
      this.checkpoint = { ...request.checkpoint, snapshot, activeViewers: active };
    } else this.wake();
  }

  async wake(notified = false): Promise<void> {
    if (this.disposed) return;
    // A notification can also be a revocation or reassignment. A final
    // permission cut taken before that signal may not authorize a write.
    this.invalidation++;
    this.notified ||= notified;
    await this.synchronize().catch((error) => {
      this.onError(error);
      // A stale cursor must never be advanced after a failed reconciliation.
      for (const session of [...this.sessions]) this.disconnect(session);
    });
  }

  private async synchronize(): Promise<void> {
    if (this.disposed) return;
    this.syncWanted = true;
    if (this.syncPromise) return this.syncPromise;
    const task = (async () => {
      // PostgreSQL can deliver several row notices from the same commit
      // synchronously. Mark every invalidation immediately in wake(), then
      // let that callback finish before consuming its pending read. A notice
      // during the actual page/proof still fences it and queues another cut.
      if (this.notified) await Promise.resolve();
      while (this.syncWanted && !this.disposed) {
        this.syncWanted = false;
        const hinted = this.notified;
        this.notified = false;
        try {
          await withDatabaseExecutionDeadline(performance.now() + FANOUT_LIMITS.readMillis,
            () => this.fetchAndDispatch(hinted));
        } catch (error) {
          if (!(error instanceof SupersededCheckpoint)) throw error;
          this.syncWanted = true;
        }
      }
    })();
    this.syncPromise = task;
    try {
      await task;
    } finally {
      this.syncPromise = null;
      if (this.syncWanted && !this.disposed) this.wake();
    }
  }

  private watchViewers(): Map<string, StreamViewer> {
    const viewers = new Map<string, StreamViewer>();
    for (const viewer of this.admissions) viewers.set(operationalDeltaViewerKey(viewer), viewer);
    for (const { viewer } of this.sessions) if (viewer) viewers.set(operationalDeltaViewerKey(viewer), viewer);
    return viewers;
  }

  private closeInactiveViewers(checked: ReadonlyMap<string, StreamViewer> | ReadonlySet<string>, active: ReadonlySet<string>): void {
    for (const session of this.sessions) {
      if (!session.viewer) continue;
      const key = operationalDeltaViewerKey(session.viewer);
      if (expired(session.viewer) || (checked.has(key) && !active.has(key))) this.disconnect(session);
    }
  }

  // A check that was already in flight when a reader resumed cannot authorize
  // that reader. Discard delayed results, including an older successful check.
  private async freshCheckpoint(viewers: StreamViewer[], workIds: string[]): Promise<Checkpoint> {
    for (let remaining = 2; remaining >= 0; remaining--) {
      const generation = this.invalidation;
      const started = performance.now();
      try {
        const cut = await this.reader.checkpoint(this.tenantId, viewers, workIds);
        if (generation === this.invalidation && performance.now() - started < FANOUT_LIMITS.pollMillis) return cut;
      } catch (error) {
        // Legitimate consecutive commits can split every principal read.
        // Use only the remaining freshness attempts and the same outer DB
        // deadline. Never publish a partial cut or retry a database failure.
        if (!(error instanceof OperationalCheckpointConflict) || remaining === 0) throw error;
      }
    }
    throw new SupersededCheckpoint();
  }

  private async readCheckpoint(pending: readonly Frame[] = []): Promise<Checkpoint> {
    const viewers = this.watchViewers();
    const workIds = new Set<string>();
    for (const frame of this.frames) for (const id of frame.workIds) workIds.add(id);
    for (const frame of pending) for (const id of frame.workIds) workIds.add(id);
    const checkpoint = await this.freshCheckpoint([...viewers.values()], [...workIds]);
    this.lastProof = performance.now();
    this.closeInactiveViewers(viewers, checkpoint.activeViewers);
    return checkpoint;
  }

  private async fetchAndDispatch(hinted: boolean): Promise<void> {
    // A hint can start a provisional fetch directly at our last covered
    // sequence. Only the fresh post-page proof below may release the bytes.
    const fromPrior = hinted && this.scope !== null && this.checkpoint !== null
      && this.admissions.size === 0 && this.covered === this.checkpoint.highWater;
    const state = fromPrior ? this.checkpoint! : await this.readCheckpoint();
    if (this.disposed) return;
    const first = this.scope === null;
    const scopeChanged = !first && this.scope !== state.scope;
    const retentionChanged = !first && this.retentionRevision !== state.retentionRevision;
    const rewound = !!this.checkpoint && this.checkpoint.highWater > state.highWater;
    this.checkpoint = state;
    if (first || scopeChanged || retentionChanged || rewound) {
      this.scope = state.scope;
      this.retentionRevision = state.retentionRevision;
      this.frames.length = 0;
      this.bufferedBytes = 0;
      this.coverageStart = state.highWater;
      this.covered = state.highWater;
      if (scopeChanged || rewound) {
        this.publish(state, true);
        return;
      }
      // On retention deletion, any earlier frames must be hydrated again from
      // the canonical cursor path. A middle-row DELETE does not change min(seq).
      this.publish(state);
      return;
    }
    // Only newly fetched pages need a second checkpoint before publication.
    if (!fromPrior && state.highWater <= this.covered) {
      this.publish(state);
      return;
    }

    let pages = 0;
    let covered = this.covered;
    let coverageStart = this.coverageStart;
    const pending: Frame[] = [];
    let bytes = 0;
    let requiresResync = false;
    while (!this.disposed && ((fromPrior && pages === 0) || state.highWater > covered) && pages < 32) {
      pages++;
      let page: Page;
      try {
        page = await this.reader.page(this.tenantId, encodeOperationalCursor(state.scope, covered));
      } catch (error) {
        if (!(error instanceof OperationalCursorError)) throw error;
        // A concurrent rewind/rotation invalidates even the provisional cursor.
        this.syncWanted = true;
        return;
      }
      if (this.disposed) return;
      if (page.status === "resync_required") {
        requiresResync = true;
        break;
      }
      for (const delta of page.deltas) {
        const seq = seqOf(delta.cursor);
        if (seq <= covered) continue;
        const wire = wireDelta(delta);
        const size = Buffer.byteLength(wire);
        pending.push({ inserted: delta.changeType === "works.insert" ? delta.workId : null,
          workIds: operationalWorkIds(delta), seq, cursor: delta.cursor, wire, bytes: size });
        bytes += size;
        covered = seq;
      }
      // Empty pages can be legitimate after retention or transaction gaps.
      if (!page.deltas.length) covered = state.highWater;
      while (pending.length > FANOUT_LIMITS.sharedFrames || bytes > FANOUT_LIMITS.sharedBytes) {
        const removed = pending.shift()!;
        bytes -= removed.bytes;
        coverageStart = removed.seq;
      }
      if (!page.hasMore) break;
    }
    // The checkpoint/page pair used separate RLS transactions. If a retention
    // delete or scope rotation committed while we fetched rows, discard this
    // provisional window before delivering it to any authenticated subscriber.
    const verified = await this.readCheckpoint(pending);
    if (this.disposed) return;
    if (requiresResync || verified.scope !== state.scope || verified.highWater < covered ||
        verified.retentionRevision !== state.retentionRevision) {
      this.frames.length = 0;
      this.bufferedBytes = 0;
      this.scope = null;
      this.retentionRevision = null;
      this.syncWanted = true;
      // A changed scope requires resync, not replay under a new scope UUID.
      if (requiresResync || verified.scope !== state.scope || verified.highWater < covered) {
        this.publish(verified, true);
      }
      return;
    }
    this.checkpoint = verified;
    this.covered = covered;
    this.coverageStart = coverageStart;
    this.frames.push(...pending);
    this.bufferedBytes += bytes;
    while (this.frames.length && (this.frames[0]!.seq <= this.coverageStart ||
      this.frames.length > FANOUT_LIMITS.sharedFrames || this.bufferedBytes > FANOUT_LIMITS.sharedBytes)) {
      const removed = this.frames.shift()!;
      this.bufferedBytes -= removed.bytes;
      if (removed.seq > this.coverageStart) this.coverageStart = removed.seq;
    }
    this.publish(verified);
    if (this.covered < verified.highWater && !this.disposed) {
      // Keep a bounded amount of SQL work per turn.
      setImmediate(() => this.wake());
    }
  }

  private send(session: Subscriber, wire: string, cursor?: string): boolean {
    if (expired(session.viewer)) {
      this.disconnect(session);
      return false;
    }
    if (session.closed || !safeResponse(session.res)) {
      this.remove(session);
      return false;
    }
    const bytes = Buffer.byteLength(wire);
    if (bytes > FANOUT_LIMITS.writableBytes ||
        session.res.writableLength + bytes > FANOUT_LIMITS.writableBytes) {
      this.disconnect(session);
      return false;
    }
    if (session.needDrain || session.res.writableNeedDrain) return false;
    const accepted = session.res.write(wire);
    if (cursor) {
      session.scanSeq = seqOf(cursor);
      session.lastFrameSent = cursor;
    }
    if (!accepted) {
      session.needDrain = true;
      session.pressureSince = Date.now();
    }
    return accepted;
  }

  private publish(checkpoint: Checkpoint, resync = false): void {
    if (Date.now() >= checkpoint.validBefore) {
      this.syncWanted = true;
      return;
    }
    for (const session of this.sessions) {
      const key = session.viewer && operationalDeltaViewerKey(session.viewer);
      if (key && !checkpoint.activeViewers.has(key)) continue;
      const current = key ? checkpoint.visibility?.get(key) : undefined;
      // A new Work already has its own ordinary insert frame. Old schemas
      // compare the exact membership, without invalidating unrelated cards
      // on insert or mistaking eviction from the replay buffer for revocation.
      const prior = session.membership, next = current?.membership;
      const changed = prior && next && ([...prior].some(id => !next.has(id)) ||
        [...next].some(id => !prior.has(id) && !this.frames.some(f => f.seq > session.scanSeq && f.inserted === id)));
      if (current && (changed || session.rightsVersion !== current.version)) {
        // Never put a grant, principal, session id or internal version on the wire.
        // Old clients still have to pass the normal authenticated read and write.
        if (!this.send(session, 'event: invalidate\ndata: {"cause":"authority"}\n\n')) continue;
        session.rightsVersion = current.version;
      }
      if (current) session.membership = current.membership;
      if (resync || session.scope !== checkpoint.scope || session.scanSeq < checkpoint.minimum - 1n) {
        this.terminalResync(session, checkpoint.cursor);
      } else if (session.scanSeq < this.covered) {
        this.pump(session, current?.visibleWork);
      }
    }
  }

  private pump(session: Subscriber, visibleWork?: ReadonlySet<string>): void {
    if (session.closed || session.needDrain || session.replayRunning || session.replayQueued) return;
    if (session.scanSeq < this.coverageStart) {
      this.queueReplay(session);
      return;
    }
    // Find the subscriber's next durable cursor without walking its already
    // delivered prefix. Different subscribers can resume anywhere in the window.
    let start = 0;
    let end = this.frames.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (this.frames[middle]!.seq <= session.scanSeq) start = middle + 1;
      else end = middle;
    }
    for (let index = start; index < this.frames.length; index++) {
      const frame = this.frames[index]!;
      if (session.viewer && frame.workIds.some(id => !visibleWork?.has(id))) {
        // Skip privately. Do not send the Work id, entity, status or timestamp,
        // and never advance the client-owned Last-Event-ID for a filtered row.
        session.scanSeq = frame.seq;
        continue;
      }
      if (!this.send(session, frame.wire, frame.cursor)) return;
    }
  }

  private queueReplay(session: Subscriber): void {
    if (session.closed || session.replayQueued || session.replayRunning || session.needDrain) return;
    if (this.replayQueue.length >= FANOUT_LIMITS.queuedReplays) {
      // Reconnect is safe because the client owns its observed cursor.
      this.disconnect(session);
      return;
    }
    session.replayQueued = true;
    this.replayQueue.push(session);
    this.runReplayQueue();
  }

  private runReplayQueue(): void {
    while (this.activeReplays < FANOUT_LIMITS.concurrentReplays && this.replayQueue.length) {
      const session = this.replayQueue.shift()!;
      session.replayQueued = false;
      if (session.closed || session.needDrain) continue;
      session.replayRunning = true;
      this.activeReplays++;
      void withDatabaseExecutionDeadline(performance.now() + FANOUT_LIMITS.readMillis, () => this.replay(session))
        .catch((error) => {
          if (error instanceof SupersededCheckpoint) return;
          this.onError(error);
          this.disconnect(session);
        })
        .finally(() => {
          session.replayRunning = false;
          this.activeReplays--;
          if (!session.closed && !session.needDrain) {
            if (session.scanSeq < this.coverageStart) {
              setImmediate(() => this.queueReplay(session));
            } else if (session.scanSeq < this.covered) {
              this.wake();
            }
          }
          this.runReplayQueue();
        });
    }
  }

  private async replay(session: Subscriber): Promise<void> {
    for (let pages = 0; pages < 2 && !session.closed && !session.needDrain; pages++) {
      if (session.scanSeq >= this.coverageStart) return;
      const scope = this.scope;
      if (!scope) return;
      const retentionRevision = this.retentionRevision;
      const page = await this.reader.page(this.tenantId, encodeOperationalCursor(scope, session.scanSeq));
      if (session.closed) return;
      const workIds = [...new Set(page.deltas.flatMap(operationalWorkIds))];
      const checkpoint = await this.freshCheckpoint(session.viewer ? [session.viewer] : [], workIds);
      if (session.closed) return;
      if (session.viewer && !checkpoint.activeViewers.has(operationalDeltaViewerKey(session.viewer))) {
        this.disconnect(session);
        return;
      }
      const visibility = session.viewer && checkpoint.visibility?.get(operationalDeltaViewerKey(session.viewer));
      if (Date.now() >= checkpoint.validBefore || (visibility && session.rightsVersion !== visibility.version)) {
        await this.synchronize();
        return;
      }
      if (checkpoint.scope !== scope || checkpoint.highWater < seqOf(page.cursor) ||
          session.scanSeq < checkpoint.minimum - 1n) {
        this.terminalResync(session, checkpoint.cursor);
        return;
      }
      if (checkpoint.retentionRevision !== retentionRevision || this.scope !== scope || this.retentionRevision !== retentionRevision) {
        await this.synchronize();
        return;
      }
      if (page.status === "resync_required") {
        this.terminalResync(session, checkpoint.cursor);
        return;
      }
      for (const delta of page.deltas) {
        if (session.closed || session.needDrain) return;
        const seq = seqOf(delta.cursor);
        if (seq <= session.scanSeq) continue;
        // Current events will be shared from the buffer, not encoded twice.
        if (seq > this.coverageStart) {
          // Canonical ordering proves no other retained row precedes this one.
          // Switch to the shared window without re-reading the same page.
          session.scanSeq = this.coverageStart;
          return;
        }
        if (session.viewer && operationalWorkIds(delta).some(id => !visibility?.visibleWork.has(id))) {
          session.scanSeq = seq;
          continue;
        }
        if (!this.send(session, wireDelta(delta), delta.cursor)) return;
      }
      if (!page.deltas.length) {
        // Canonical reader proved no retained events before the shared window.
        session.scanSeq = this.coverageStart;
        return;
      }
      if (session.scanSeq >= this.coverageStart) return;
      if (!page.hasMore && seqOf(page.cursor) < this.coverageStart) {
        session.scanSeq = this.coverageStart;
        return;
      }
    }
  }

  private terminalResync(session: Subscriber, cursor: string): void {
    if (session.closed) return;
    const wire = "id: " + cursor + "\nevent: resync\ndata: " +
      JSON.stringify({ status: "resync_required", cursor }) + "\n\n";
    if (this.send(session, wire)) session.res.end();
    else this.disconnect(session);
  }

  private sweep(): void {
    const now = Date.now();
    for (const session of [...this.sessions]) {
      if (session.closed) continue;
      if (expired(session.viewer, now) || (session.pressureSince !== null && now - session.pressureSince >= FANOUT_LIMITS.stalledMillis)) {
        this.disconnect(session);
        continue;
      }
      // A stalled or expired check cannot renew the mounted reader's lease.
      if (now >= this.nextHeartbeat && !session.needDrain && this.checkpoint &&
          now < this.checkpoint.validBefore && performance.now() - this.lastProof < 1_500) {
        this.send(session, ": heartbeat\n\n");
      }
    }
    if (now >= this.nextHeartbeat) this.nextHeartbeat = now + FANOUT_LIMITS.heartbeatMillis;
  }

  private disconnect(session: Subscriber): void {
    if (session.closed) return;
    session.res.destroy();
    this.remove(session);
  }

  private remove(session: Subscriber): void {
    if (session.closed) return;
    session.closed = true;
    this.sessions.delete(session);
    if (session.replayQueued) {
      const index = this.replayQueue.indexOf(session);
      if (index >= 0) this.replayQueue.splice(index, 1);
      session.replayQueued = false;
    }
    if (!this.inUse) {
      this.dispose();
      this.onEmpty();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const session of [...this.sessions]) this.disconnect(session);
    this.replayQueue.length = 0;
    this.frames.length = 0;
    this.bufferedBytes = 0;
  }
}
