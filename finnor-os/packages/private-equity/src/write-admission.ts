import { AsyncLocalStorage } from "node:async_hooks";

// Performance hint only. PostgreSQL still arbitrates all concurrent writers,
// including other processes, nested calls, long waits and overload.
export function createWriteAdmission(maxWaitMs: number, maxQueued: number) {
  const nested = new AsyncLocalStorage<boolean>();
  const lanes = new Map<string, Set<(admit: boolean) => void>>();
  return async function schedule<T>(tenantId: string, run: () => Promise<T>): Promise<T> {
    if (nested.getStore()) return run();
    let lane = lanes.get(tenantId);
    if (!lane) {
      lane = new Set();
      lanes.set(tenantId, lane);
    } else {
      if (lane.size >= maxQueued) return run();
      const queue = lane;
      const granted = await new Promise<boolean>(resolve => {
        const finish = (ok: boolean) => {
          if (!queue.delete(finish)) return;
          clearTimeout(timer);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), maxWaitMs);
        queue.add(finish);
      });
      // Fall back to the original transaction path on a long wait. The
      // timeout releases a waiter, never a transaction or a running writer.
      if (!granted) return run();
    }
    try {
      return await nested.run(true, run);
    } finally {
      const next = lane.values().next().value;
      if (next) next(true);
      else lanes.delete(tenantId);
    }
  };
}
