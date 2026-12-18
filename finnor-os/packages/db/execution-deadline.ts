import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";
import { cancelRequestQuery } from "./request-query-cancel";

const execution = new AsyncLocalStorage<{ deadline: number; ownerDeadline?: number; readSignal?: AbortSignal; retryReadLock?: boolean }>();
const statementSlackMs = 100;
export class DatabaseExecutionDeadlineError extends Error {
  constructor() { super("Database operation exhausted its execution deadline"); this.name = "DatabaseExecutionDeadlineError"; }
}
export class RequestReadCancelledError extends Error {
  constructor() { super("The request-owned read was cancelled"); this.name = "RequestReadCancelledError"; }
}
export class RequestReadLockBusyError extends Error {
  constructor() { super("The read snapshot could not acquire its lock"); this.name = "RequestReadLockBusyError"; }
}
export const requestReadLockBusy = new RequestReadLockBusyError();
const cancelledRead = new RequestReadCancelledError();
export function withDatabaseExecutionDeadline<T>(deadline: number, invoke: () => Promise<T>, readSignal?: AbortSignal, retryReadLock?: boolean): Promise<T> {
  const parent = execution.getStore();
  const signal = parent?.readSignal && readSignal ? AbortSignal.any([parent.readSignal, readSignal]) : readSignal ?? parent?.readSignal;
  const ownerDeadline = readSignal ? parent?.ownerDeadline : Math.min(parent?.ownerDeadline ?? deadline, deadline);
  return execution.run({ deadline: Math.min(parent?.deadline ?? deadline, deadline), ownerDeadline, readSignal: signal,
    retryReadLock: retryReadLock ?? parent?.retryReadLock }, invoke);
}

/** Once an existing durable owner starts a write, its caller's read lifetime no
 * longer owns the work. Legacy owner deadlines remain in force. */
export function outsideRequestRead<T>(invoke: () => Promise<T>): Promise<T> {
  const scope = execution.getStore();
  if (!scope?.readSignal) return invoke();
  const { ownerDeadline } = scope;
  return ownerDeadline === undefined ? execution.exit(invoke)
    : execution.run({ deadline: ownerDeadline, ownerDeadline }, invoke);
}

export function requestReadSignal(): AbortSignal | undefined {
  return execution.getStore()?.readSignal;
}

export function requestCanRetryReadLock(): boolean {
  const scope = execution.getStore();
  return Boolean(scope?.readSignal && scope.retryReadLock);
}

export function checkRequestRead(): void {
  if (requestReadSignal()) remaining();
}

export function requestReadBudget(): { signal: AbortSignal; deadlineAt: number } | undefined {
  const scope = execution.getStore();
  if (!scope?.readSignal) return undefined;
  return { signal: scope.readSignal, deadlineAt: Date.now() + (remaining() ?? 0) };
}
function remaining(): number | null {
  const scope = execution.getStore();
  if (!scope) return null;
  if (scope.readSignal?.aborted) throw cancelledRead;
  const milliseconds = Math.floor(scope.deadline - performance.now());
  if (milliseconds <= 0) throw new DatabaseExecutionDeadlineError();
  return Math.min(milliseconds, 30_000);
}
export function executionDeadlineMilliseconds(): number | null { return remaining(); }
export async function queryWithExecutionDeadline<T extends pg.QueryResultRow = any>(
  pool: pg.Pool, text: string, values?: unknown[],
): Promise<pg.QueryResult<T>> {
  if (remaining() === null) return pool.query<T>(text, values);
  const client = await connectWithExecutionDeadline(pool);
  let transaction = false;
  try {
    // A client-side query timeout alone can leave SQL waiting on the server.
    // Use the same bounded transaction path as tenant/owner operations so
    // SET LOCAL statement_timeout cancels the actual PostgreSQL statement.
    transaction = true;
    await client.query("BEGIN");
    const result = await client.query<T>(text, values);
    await client.query("COMMIT"); transaction = false;
    return result;
  } catch (error) {
    if (transaction) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
/** A spent business clock cannot strand an exact owned capacity permit. This
 * independent drain can only release fenced leases, never run caller SQL. */
export async function releaseOwnedComputeLeases(
  pool: pg.Pool, owned: string, reason: string,
): Promise<void> {
  await execution.run({ deadline: performance.now() + 1_000 }, async () => {
    await queryWithExecutionDeadline(pool, `
      UPDATE compute_resource_leases l
         SET released_at=clock_timestamp(),release_reason=$2
        FROM jsonb_to_recordset($1::jsonb) AS owned(resource_key text,token uuid,fence bigint,owner_id text)
       WHERE l.resource_key=owned.resource_key AND l.lease_token=owned.token
         AND l.fence=owned.fence AND l.owner_id=owned.owner_id AND l.released_at IS NULL`,
    [owned, reason]);
  });
}
/** Scope only trusted owner calls. A timed-out physical client is destroyed,
 * never returned to the pool with an unfinished query or transaction. */
export async function connectWithExecutionDeadline(pool: pg.Pool): Promise<pg.PoolClient> {
  const milliseconds = remaining();
  const readSignal = execution.getStore()?.readSignal;
  const pending = pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined, expired = false;
  let abortCheckout: (() => void) | undefined;
  const client = milliseconds === null ? await pending : await Promise.race([
    pending.then(client => {
      if (expired) {
        client.release();
        throw new DatabaseExecutionDeadlineError();
      }
      return client;
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(new DatabaseExecutionDeadlineError()); }, milliseconds);
      abortCheckout = () => { expired = true; reject(cancelledRead); };
      readSignal?.addEventListener("abort", abortCheckout, { once: true });
      if (readSignal?.aborted) abortCheckout();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
    if (abortCheckout) readSignal?.removeEventListener("abort", abortCheckout);
  });
  let discard = false, transaction = false, connectionError: Error | null = null;
  const onConnectionError = (error: Error) => { discard = true; connectionError = error; };
  client.on("error", onConnectionError);
  const original = client.query.bind(client);
  // statement_timeout is a duration that restarts with each statement. A value armed earlier in the
  // transaction lets a later statement outlive the deadline by the time since it was armed, so it is
  // re-armed once that slack is material, and whenever a nested scope changes the effective deadline.
  // The client-side query_timeout still fires at the deadline.
  let armed: { at: number; deadline: number } | null = null;
  let statementLimit: number | undefined;
  let queryTail: Promise<unknown> = Promise.resolve();

  const runStatement = async (query: pg.QueryConfig & { query_timeout: number }, cancelSignal?: AbortSignal) => {
    if (!cancelSignal) return original(query);
    if (cancelSignal.aborted) throw cancelledRead;
    let cancellation: Promise<boolean> | undefined;
    const abort = () => { cancellation = cancelRequestQuery(client); };
    cancelSignal.addEventListener("abort", abort, { once: true });
    try {
      return await original(query);
    } finally {
      cancelSignal.removeEventListener("abort", abort);
      // Hold the checkout until the cancel socket closes before issuing rollback.
      if (cancellation && !await cancellation) discard = true;
    }
  };
  return new Proxy(client, {
    get(target, property) {
      if (property === "release") return (destroy?: boolean) => {
        try { client.release(destroy || discard || Boolean(readSignal && transaction)); }
        finally { client.removeListener("error", onConnectionError); }
      };
      if (property !== "query" || milliseconds === null) { const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; }
      const execute = async (query: string | pg.QueryConfig, values?: unknown[]) => {
        if (connectionError) throw connectionError;
        const text = typeof query === "string" ? query : query.text;
        // Rollback is cleanup, not a new owner operation. It has its own small,
        // bounded physical drain and cannot publish anything.
        const rollback = /^\s*ROLLBACK(?:\s+WORK)?\s*;?\s*$/i.test(text);
        try {
          const left = rollback ? 200 : remaining()!;
          const now = performance.now(), setsTimeout = /^\s*SET LOCAL statement_timeout\b/i.test(text);
          const deadline = execution.getStore()?.deadline ?? 0;
          if (!rollback && transaction && !setsTimeout &&
            (armed === null || armed.deadline !== deadline || now - armed.at > Math.min(statementSlackMs, left / 8))) {
            await runStatement({ text: `SET LOCAL statement_timeout = ${Math.min(left, statementLimit ?? left)}`, query_timeout: left }, readSignal);
            armed = { at: now, deadline };
          }
          const statementMs = readSignal && setsTimeout ? /^\s*SET LOCAL statement_timeout\s*=\s*(\d+)\s*;?\s*$/i.exec(text)?.[1] : undefined;
          if (statementMs && Number(statementMs) > 0) statementLimit = Number(statementMs);
          const boundedText = setsTimeout ? `SET LOCAL statement_timeout = ${Math.min(left, statementLimit ?? left)}` : text;
          const boundedQuery: pg.QueryConfig & { query_timeout: number } = { ...(typeof query === "string" ? {} : query), text: boundedText,
            ...(values ? { values } : {}), query_timeout: left };
          const result = await runStatement(boundedQuery, rollback ? undefined : readSignal);
          if (connectionError) throw connectionError;
          if (setsTimeout) armed = { at: now, deadline };
          if (/^\s*BEGIN\b/i.test(text)) { transaction = true; armed = null; }
          if (rollback || /^\s*COMMIT\b/i.test(text)) { transaction = false; armed = null; }
          if (!rollback && readSignal?.aborted) throw cancelledRead;
          return result;
        } catch (error) {
          if (!rollback && readSignal?.aborted) throw cancelledRead;
          if (error instanceof DatabaseExecutionDeadlineError || (error as { code?: string }).code === "57014" ||
            /Query read timeout/.test((error as Error).message)) {
            discard = true; throw new DatabaseExecutionDeadlineError();
          }
          throw error;
        }
      };
      if (!readSignal) return execute;
      return (query: string | pg.QueryConfig, values?: unknown[]) => {
        const next = queryTail.then(() => execute(query, values));
        queryTail = next.catch(() => undefined);
        return next;
      };
    },
  });
}
