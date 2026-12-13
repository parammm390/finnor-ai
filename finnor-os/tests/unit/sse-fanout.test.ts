import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type { OperationalDelta } from "@finnor/shared-types";
import { OperationalCheckpointConflict, operationalDeltaViewerKey, type OperationalDeltaViewer } from "@finnor/db";
import { TenantDeltaFanout } from "../../apps/worker/src/sse/fanout";

const SCOPE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

class WritableSse extends EventEmitter {
  frames: string[] = [];
  writableLength = 0;
  writableNeedDrain = false;
  writableEnded = false;
  destroyed = false;
  write(frame: string): boolean {
    if (this.destroyed) return false;
    this.frames.push(frame);
    return true;
  }
  end(): void { this.writableEnded = true; this.emit("close"); }
  destroy(): this { this.destroyed = true; this.emit("close"); return this; }
  response(): ServerResponse { return this as unknown as ServerResponse; }
  get text(): string { return this.frames.join(""); }
}
type Datum = { seq: bigint; delta: OperationalDelta };
function fixture() {
  const rows: Datum[] = [];
  let highWater = 0n;
  let minimum = 1n;
  let revision = "0";
  let checkpointCalls = 0;
  let pageCalls = 0;
  let afterPage: (() => Promise<void>) | undefined;
  let delayProof = false;
  let beforeCheckpoint: (() => Promise<void>) | undefined;
  const activeViewers = new Set<string>();
  const record = (seq: bigint): OperationalDelta => ({
    cursor: SCOPE + ":" + seq,
    changeType: "domain_actions.insert",
    priority: "normal",
    entityRefs: [{ entityType: "domain_action", entityId: "event-" + seq }] as OperationalDelta["entityRefs"],
    workId: null,
    projectionTags: [],
    occurredAt: "2026-12-05T00:00:00.000Z",
  });
  const reader = {
    checkpoint: async (_tenantId: string, viewers: readonly OperationalDeltaViewer[] = []) => {
      checkpointCalls++;
      const pause = beforeCheckpoint;
      beforeCheckpoint = undefined;
      if (pause && !delayProof) await pause();
      const proof = {
        scope: SCOPE, cursor: SCOPE + ":" + highWater,
        highWater, minimum, retentionRevision: revision, snapshot: null,
        activeViewers: new Set(viewers.map(operationalDeltaViewerKey).filter(key => activeViewers.has(key))),
      };
      if (pause && delayProof) await pause();
      return proof;
    },
    page: async (_tenantId: string, cursor?: string | null) => {
      pageCalls++;
      if (afterPage) {
        beforeCheckpoint = afterPage;
        afterPage = undefined;
      }
      const from = BigInt((cursor ?? SCOPE + ":0").split(":")[1]!);
      const visible = rows.filter((row) => row.seq > from).slice(0, 250);
      return {
        status: "ok" as const,
        cursor: visible.at(-1)?.delta.cursor ?? SCOPE + ":" + from,
        deltas: visible.map((row) => row.delta),
        hasMore: rows.some((row) => row.seq > (visible.at(-1)?.seq ?? from)),
        retentionDays: 7,
      };
    },
  };
  const tail = new TenantDeltaFanout("test-tenant", () => undefined, () => undefined, reader as never);
  return {
    tail, rows, record,
    add(seq: bigint) { rows.push({ seq, delta: record(seq) }); highWater = seq; },
    purgeMiddle(seq: bigint) {
      const index = rows.findIndex((row) => row.seq === seq);
      if (index >= 0) rows.splice(index, 1);
      revision = String(Number(revision) + 1);
    },
    expire(min: bigint) { minimum = min; },
    allow(viewer: OperationalDeltaViewer) { activeViewers.add(operationalDeltaViewerKey(viewer)); },
    revoke(viewer: OperationalDeltaViewer) { activeViewers.delete(operationalDeltaViewerKey(viewer)); },
    pauseVerification(afterRead = false) {
      delayProof = afterRead;
      let reached!: () => void;
      let release!: () => void;
      const paused = new Promise<void>(resolve => { reached = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      afterPage = () => {
        reached();
        return released;
      };
      return { paused, release };
    },
    counters() { return { checkpointCalls, pageCalls }; },
  };
}
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 80 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

describe("shared durable SSE tail", () => {
  it("refuses persistent disagreement and propagates other failures immediately", async () => {
    for (const err of [new OperationalCheckpointConflict(), new Error("unavailable")]) {
      let reads = 0;
      const tail = new TenantDeltaFanout("test-tenant", () => undefined, () => undefined, {
        checkpoint: async () => { reads++; throw err; },
        page: async () => { throw new Error("Unverified read"); },
      });
      try {
        await expect(tail.prepare()).rejects.toBe(err);
        expect(reads).toBe(err instanceof OperationalCheckpointConflict ? 3 : 1);
        expect(tail.inUse).toBe(false);
      } finally {
        tail.dispose();
      }
    }
  });

  it("reads one page and one fresh proof for a synchronous burst from a single commit", async () => {
    const f = fixture();
    const viewer = { userId: "employee-a", email: "a@example.test" };
    f.allow(viewer);
    const socket = new WritableSse();
    f.tail.attach(socket.response(), await f.tail.prepare(SCOPE + ":0", viewer));
    try {
      // Complete post-admission verification before sending this transaction.
      await f.tail.wake();
      const before = f.counters();
      for (let i = 1; i <= 100; i++) f.add(BigInt(i));
      await Promise.all(Array.from({ length: 100 }, () => f.tail.wake(true)));
      const ids = socket.text.split("\n").filter(line => line.startsWith("id: "));
      expect(ids).toEqual(Array.from({ length: 100 }, (_, i) => "id: " + SCOPE + ":" + (i + 1)));
      expect(f.counters().pageCalls - before.pageCalls).toBe(1);
      expect(f.counters().checkpointCalls - before.checkpointCalls).toBe(1);
    } finally {
      f.tail.dispose();
    }
  });

  it("fans out one committed frame to 32 subscribers with one shared page and exact cursor order", async () => {
    const f = fixture();
    const admitted = await Promise.all(Array.from({ length: 32 }, () => f.tail.prepare(SCOPE + ":0")));
    const sockets = admitted.map((plan) => {
      const socket = new WritableSse();
      f.tail.attach(socket.response(), plan);
      return socket;
    });
    f.add(1n);
    f.tail.wake();
    await until(() => sockets.every((socket) => socket.text.includes("id: " + SCOPE + ":1")));
    expect(sockets.every((socket) => socket.text.match(/event: operational_delta/g)?.length === 1)).toBe(true);
    expect(f.counters().pageCalls).toBeLessThan(8);
    expect(f.tail.subscriberCount).toBe(32);
    f.tail.dispose();
  });

  it("rejects another scope and marks an expired cursor for resync before writing 200", async () => {
    const f = fixture();
    f.add(2n);
    f.expire(2n);
    await expect(f.tail.prepare(OTHER + ":0")).rejects.toMatchObject({ code: "scope_mismatch" });
    const plan = await f.tail.prepare(SCOPE + ":0");
    expect(plan.resyncCursor).toBe(SCOPE + ":2");
    const socket = new WritableSse();
    f.tail.attach(socket.response(), plan);
    await until(() => socket.text.includes("event: resync"));
    expect(socket.text).not.toContain("event: operational_delta");
    f.tail.dispose();
  });

  it("invalidates buffered middle-row deletions before accepting an older replay", async () => {
    const f = fixture();
    await f.tail.prepare();
    const live = new WritableSse();
    f.tail.attach(live.response(), await f.tail.prepare(SCOPE + ":0"));
    f.add(1n); f.add(2n); f.add(3n);
    f.tail.wake();
    await until(() => live.text.includes("id: " + SCOPE + ":3"));
    f.purgeMiddle(2n); // min(seq) remains 1, high water remains 3.
    const resumed = new WritableSse();
    f.tail.attach(resumed.response(), await f.tail.prepare(SCOPE + ":0"));
    await until(() => resumed.text.includes("id: " + SCOPE + ":3"));
    expect(resumed.text).toContain("id: " + SCOPE + ":1");
    expect(resumed.text).not.toContain("id: " + SCOPE + ":2");
    expect(resumed.text.match(/event: operational_delta/g)).toHaveLength(2);
    f.tail.dispose();
  });

  it("disconnects an overfull writer without advancing the client-owned resume cursor", async () => {
    const f = fixture();
    const plan = await f.tail.prepare(SCOPE + ":0");
    const blocked = new WritableSse();
    blocked.writableLength = 65530;
    f.tail.attach(blocked.response(), plan);
    f.add(1n);
    f.tail.wake();
    await until(() => blocked.destroyed);
    expect(blocked.text).not.toContain("event: operational_delta");
    expect(f.tail.subscriberCount).toBe(0);
  });

  it("holds newly read frames during drain until the retention generation is checked", async () => {
    const f = fixture();
    const socket = new WritableSse();
    f.tail.attach(socket.response(), await f.tail.prepare(SCOPE + ":0"));
    const gate = f.pauseVerification();
    try {
      f.add(1n);
      f.tail.wake();
      await gate.paused;
      socket.emit("drain");
      expect(socket.text).not.toContain("id: " + SCOPE + ":1");
      f.purgeMiddle(1n);
      f.add(2n);
      gate.release();
      await until(() => socket.text.includes("id: " + SCOPE + ":2"));
      expect(socket.text).not.toContain("id: " + SCOPE + ":1");
    } finally {
      gate.release();
      f.tail.dispose();
    }
  });

  it.each(["before", "after", "notify"])("disconnects a revoked viewer before releasing a provisional frame to its authorized peer (%s)", async edge => {
    const f = fixture();
    const revoked = { userId: "employee-a", email: "a@example.test" };
    const peer = { userId: "employee-b", email: "b@example.test" };
    f.allow(revoked);
    f.allow(peer);
    const oldSocket = new WritableSse();
    const currentSocket = new WritableSse();
    const [old, current] = await Promise.all([
      f.tail.prepare(SCOPE + ":0", revoked),
      f.tail.prepare(SCOPE + ":0", peer),
    ]);
    f.tail.attach(oldSocket.response(), old);
    f.tail.attach(currentSocket.response(), current);
    const gate = f.pauseVerification(edge !== "before");
    try {
      f.add(1n);
      f.tail.wake();
      await gate.paused;
      f.revoke(revoked);
      if (edge === "notify") void f.tail.wake(true);
      else oldSocket.emit("drain");
      gate.release();
      await until(() => oldSocket.destroyed && currentSocket.text.includes("id: " + SCOPE + ":1"));
      expect(oldSocket.text).not.toContain("id: " + SCOPE + ":1");
      expect(currentSocket.text.match(/event: operational_delta/g)).toHaveLength(1);
    } finally {
      gate.release();
      f.tail.dispose();
    }
  });
});
