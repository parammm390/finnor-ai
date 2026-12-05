import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

export type QueryTrace = { pid: number; startMs: number; endMs: number; wallStartMs: number; wallEndMs: number; sql: string; rows: number; parameters?: unknown[]; failure?: string };
export type OperationTrace = { id: string; phase: string; query: QueryTrace[] };
export const operations = new AsyncLocalStorage<OperationTrace>();
const original = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client & { processID: number }, ...args: any[]) {
  const operation = operations.getStore();
  if (!operation || args.some((arg) => typeof arg === "function")) return original.apply(this, args as any);
  const sql = String(typeof args[0] === "string" ? args[0] : args[0]?.text ?? "unknown");
  const started = performance.now();
  const wallStartMs = Date.now();
  const parameters = /^select\s/i.test(sql) && /from "finnor_os"\."(?:integration_events|work_event_waits)"/i.test(sql)
    ? args[1] ?? args[0]?.values : undefined;
  const request = original.apply(this, args as any) as unknown as Promise<pg.QueryResult>;
  return request.then((value) => {
    operation.query.push({ pid: this.processID, startMs: started, endMs: performance.now(), wallStartMs, wallEndMs: Date.now(), sql, parameters, rows: value?.rowCount ?? 0 });
    return value;
  }, (error: any) => {
    operation.query.push({ pid: this.processID, startMs: started, endMs: performance.now(), wallStartMs, wallEndMs: Date.now(), sql, parameters, rows: 0, failure: error?.code ?? error?.name });
    throw error;
  });
} as typeof pg.Client.prototype.query;

export function lockIntervals(trace: OperationTrace) {
  const locks: Array<{ pid: number; kind: string; dispatchMs: number; acquiredMs: number; releasedMs: number; roundTripMs: number; holdUpperMs: number }> = [];
  const open = new Map<string, QueryTrace>();
  for (const query of trace.query) {
    const advisory = query.sql.includes("pg_advisory_xact_lock");
    const kind = query.sql.includes("v3-material-cut:") ? "material-cut"
      : query.sql.includes(", 904)") ? "tenant-event" : advisory ? "other-advisory" : undefined;
    if (advisory && kind && !query.failure) {
      const name = `${query.pid}:${kind}`;
      if (!open.has(name)) open.set(name, query);
    }
    if (!/^(COMMIT|ROLLBACK)$/i.test(query.sql.trim())) continue;
    for (const [name, acquisition] of open) {
      if (acquisition.pid !== query.pid) continue;
      open.delete(name);
      locks.push({ pid: query.pid, kind: name.slice(name.indexOf(":") + 1), dispatchMs: acquisition.startMs,
        acquiredMs: acquisition.endMs, releasedMs: query.endMs, roundTripMs: acquisition.endMs - acquisition.startMs,
        holdUpperMs: query.endMs - acquisition.endMs });
    }
  }
  return locks;
}
