// One durable cursor reader per tenant/protocol scope on each gateway.
// Frames contain invalidations only; business values still require authenticated API reads.
import type { ServerResponse } from "node:http";
import type { OperationalDelta } from "@finnor/shared-types";
import {
  decodeOperationalCursor,
  encodeOperationalCursor,
  OperationalCursorError,
  readOperationalDeltaCheckpoint,
  readOperationalDeltas,
} from "@finnor/db";

export const FANOUT_LIMITS = Object.freeze({
  sharedBytes: 1_048_576,
  sharedFrames: 2048,
  writableBytes: 65_536,
  queuedReplays: 256,
  concurrentReplays: 4,
  stalledMillis: 15_000,
  pollMillis: 1_000,
  heartbeatMillis: 15_000,
});

type Checkpoint = Awaited<ReturnType<typeof readOperationalDeltaCheckpoint>>;
type Page = Awaited<ReturnType<typeof readOperationalDeltas>>;
type Reader = {
  checkpoint: typeof readOperationalDeltaCheckpoint;
  page: typeof readOperationalDeltas;
};
type Frame = { seq: bigint; cursor: string; wire: string; bytes: number };
type Subscriber = {
  res: ServerResponse;
  scanSeq: bigint;
  lastFrameSent: string | null;
  needDrain: boolean;
  pressureSince: number | null;
  replayRunning: boolean;
  replayQueued: boolean;
  closed: boolean;
};
export type AdmissionPlan = { scope: string; startSeq: bigint; resyncCursor: string | null };

function wireDelta(delta: OperationalDelta): string {
  return "id: " + delta.cursor + "\nevent: operational_delta\ndata: " + JSON.stringify(delta) + "\n\n";
}
function seqOf(cursor: string): bigint {
  return decodeOperationalCursor(cursor).seq;
}
function safeResponse(res: ServerResponse): boolean {
  return !res.destroyed && !res.writableEnded;
}

/** The server-side scan position is deliberately not a resumable client cursor.
 * The client must reconnect using its own last observed SSE event ID. */
export class TenantDeltaFanout {
  private readonly sessions = new Set<Subscriber>();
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
  private pollTimer: NodeJS.Timeout | null = null;
  private nextHeartbeat = Date.now() + FANOUT_LIMITS.heartbeatMillis;
  private disposed = false;

  constructor(
    readonly tenantId: string,
    private readonly onEmpty: () => void,
    private readonly onError: (error: unknown) => void,
    private readonly reader: Reader = { checkpoint: readOperationalDeltaCheckpoint, page: readOperationalDeltas },
  ) {}

  get subscriberCount(): number { return this.sessions.size; }
  get replayBytes(): number { return this.bufferedBytes; }

  async prepare(lastEventId?: string): Promise<AdmissionPlan> {
    if (this.disposed) throw new Error("SSE tail already closed");
    // Multiple concurrent admissions share this exact durable synchronization.
    await this.synchronize();
    const checkpoint = this.checkpoint;
    if (!checkpoint) throw new Error("Missing durable operational-delta checkpoint");
    if (!lastEventId) return { scope: checkpoint.scope, startSeq: checkpoint.highWater, resyncCursor: null };
    const decoded = decodeOperationalCursor(lastEventId);
    if (decoded.scope !== checkpoint.scope) throw new OperationalCursorError("scope_mismatch");
    return {
      scope: checkpoint.scope,
      startSeq: decoded.seq,
      resyncCursor: decoded.seq < checkpoint.minimum - 1n
        ? encodeOperationalCursor(checkpoint.scope, checkpoint.highWater)
        : null,
    };
  }

  attach(res: ServerResponse, plan: AdmissionPlan): void {
    if (this.disposed || !safeResponse(res)) return;
    const session: Subscriber = {
      res, scanSeq: plan.startSeq, lastFrameSent: null,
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
      this.pump(session);
    });
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this.sweep();
        this.wake();
      }, FANOUT_LIMITS.pollMillis);
      this.pollTimer.unref?.();
    }
    if (plan.resyncCursor || plan.scope !== this.scope) {
      this.terminalResync(session, plan.resyncCursor ?? this.checkpoint?.cursor ?? "");
      return;
    }
    this.pump(session);
    // Subscribe first, then read the durable log again. NOTIFY is just a hint.
    this.wake();
  }

  wake(): void {
    if (this.disposed) return;
    void this.synchronize().catch((error) => {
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
      while (this.syncWanted && !this.disposed) {
        this.syncWanted = false;
        await this.fetchAndDispatch();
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

  private async fetchAndDispatch(): Promise<void> {
    const state = await this.reader.checkpoint(this.tenantId);
    if (this.disposed) return;
    const first = this.scope === null;
    const scopeChanged = !first && this.scope !== state.scope;
    const retentionChanged = !first && this.retentionRevision !== state.retentionRevision;
    this.checkpoint = state;
    if (first || scopeChanged || retentionChanged) {
      this.scope = state.scope;
      this.retentionRevision = state.retentionRevision;
      this.frames.length = 0;
      this.bufferedBytes = 0;
      this.coverageStart = state.highWater;
      this.covered = state.highWater;
      if (scopeChanged) {
        for (const session of [...this.sessions]) this.terminalResync(session, state.cursor);
      }
      // On retention deletion, any earlier frames must be hydrated again from
      // the canonical cursor path. A middle-row DELETE does not change min(seq).
      for (const session of [...this.sessions]) this.pump(session);
      return;
    }

    let pages = 0;
    while (!this.disposed && state.highWater > this.covered && pages < 32) {
      pages++;
      const page: Page = await this.reader.page(this.tenantId, encodeOperationalCursor(state.scope, this.covered));
      if (this.disposed) return;
      if (page.status === "resync_required") {
        this.frames.length = 0;
        this.bufferedBytes = 0;
        this.coverageStart = seqOf(page.cursor);
        this.covered = this.coverageStart;
        for (const session of [...this.sessions]) this.terminalResync(session, page.cursor);
        break;
      }
      for (const delta of page.deltas) {
        const seq = seqOf(delta.cursor);
        if (seq <= this.covered) continue;
        const wire = wireDelta(delta);
        this.frames.push({ seq, cursor: delta.cursor, wire, bytes: Buffer.byteLength(wire) });
        this.bufferedBytes += Buffer.byteLength(wire);
        this.covered = seq;
      }
      // Empty pages can be legitimate after retention or transaction gaps.
      if (!page.deltas.length) this.covered = state.highWater;
      while (this.frames.length > FANOUT_LIMITS.sharedFrames || this.bufferedBytes > FANOUT_LIMITS.sharedBytes) {
        const removed = this.frames.shift()!;
        this.bufferedBytes -= removed.bytes;
        this.coverageStart = removed.seq;
      }
      if (!page.hasMore) break;
    }
    // The checkpoint/page pair used separate RLS transactions. If a retention
    // delete or scope rotation committed while we fetched rows, discard this
    // provisional window before delivering it to any authenticated subscriber.
    const verified = await this.reader.checkpoint(this.tenantId);
    if (this.disposed) return;
    if (verified.scope !== state.scope ||
        verified.retentionRevision !== state.retentionRevision) {
      this.frames.length = 0;
      this.bufferedBytes = 0;
      this.scope = null;
      this.retentionRevision = null;
      this.syncWanted = true;
      // A changed scope requires resync, not replay under a new scope UUID.
      if (verified.scope !== state.scope) {
        for (const session of [...this.sessions]) this.terminalResync(session, verified.cursor);
      }
      return;
    }
    this.checkpoint = verified;
    for (const session of [...this.sessions]) this.pump(session);
    if (this.covered < state.highWater && !this.disposed) {
      // Keep a bounded amount of SQL work per turn.
      setImmediate(() => this.wake());
    }
  }

  private send(session: Subscriber, wire: string, cursor?: string): boolean {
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

  private pump(session: Subscriber): void {
    if (session.closed || session.needDrain || session.replayRunning || session.replayQueued) return;
    if (session.scanSeq < this.coverageStart) {
      this.queueReplay(session);
      return;
    }
    // Compare by durable cursor, not buffer index. A subscriber may connect with
    // a newer cursor than another subscriber or resume from an older one.
    for (const frame of this.frames) {
      if (frame.seq <= session.scanSeq) continue;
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
      void this.replay(session)
        .catch((error) => {
          this.onError(error);
          if (!session.closed) this.terminalResync(session, this.checkpoint?.cursor ?? "");
        })
        .finally(() => {
          session.replayRunning = false;
          this.activeReplays--;
          if (!session.closed && !session.needDrain) {
            if (session.scanSeq < this.coverageStart) {
              setImmediate(() => this.queueReplay(session));
            } else {
              this.pump(session);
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
      const page = await this.reader.page(this.tenantId, encodeOperationalCursor(scope, session.scanSeq));
      if (session.closed) return;
      if (page.status === "resync_required") {
        this.terminalResync(session, page.cursor);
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
      if (session.pressureSince !== null && now - session.pressureSince >= FANOUT_LIMITS.stalledMillis) {
        this.disconnect(session);
        continue;
      }
      if (now >= this.nextHeartbeat && !session.needDrain) this.send(session, ": heartbeat\n\n");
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
    if (!this.sessions.size) {
      this.dispose();
      this.onEmpty();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const session of [...this.sessions]) this.disconnect(session);
    this.replayQueue.length = 0;
    this.frames.length = 0;
    this.bufferedBytes = 0;
  }
}
