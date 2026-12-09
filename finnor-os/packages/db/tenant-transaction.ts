import pg from "pg";
import { connectWithExecutionDeadline } from "./execution-deadline";
import { pgConnectionConfig } from "./postgres-connection.mjs";

/**
 * "Skip SSL" and "safe to hold many connections per invocation" are NOT the same
 * question, and treating them as one was a real bug found running the Task 6.4 load
 * test at scale, 2026-07-20. `localhost`/`127.0.0.1` is the only genuinely unshared,
 * unpooled target (local dev, CI's own ephemeral single-tenant container) — every
 * other target in this system, including private and public managed poolers, is a shared
 * pooled resource, exactly like Supabase's Supavisor pooler already was. A generous
 * per-invocation `max` against a shared pool multiplies with every concurrent
 * serverless invocation — under real load this starved PgBouncer's own pool far faster
 * than raising PgBouncer's pool size alone could fix.
 */
function isUnpooledLocal(url: string): boolean {
  return url.includes("localhost") || url.includes("127.0.0.1");
}

let pool: pg.Pool | null = null;
let poolConnectionString: string | null = null;

export function getPool(): pg.Pool {
  const url =
    process.env.DATABASE_URL ??
    process.env.POSTGRES_URL_NON_POOLING ??
    process.env.POSTGRES_URL;
  if (!url) throw new Error("DATABASE_URL is not set");

  // Managed-secret boot can replace DATABASE_URL after an import-time helper has
  // already touched the pool. Never keep the pre-secret connection alive: it may be
  // a migration/owner URL rather than the restricted application role. New callers
  // get a pool for the current environment while the old pool drains safely.
  if (pool && poolConnectionString !== url) {
    const stalePool = pool;
    pool = null;
    poolConnectionString = null;
    void stalePool.end().catch(() => undefined);
  }
  if (!pool) {
    // Cloud (Vercel + Supabase store): POSTGRES_URL_NON_POOLING is a direct session-mode
    // connection — required because we set search_path per session, which a transaction-
    // mode pooler would reset between clients. We run our own small pg.Pool regardless.
    const cfg = pgConnectionConfig(url);
    // Every session-mode pooler this app talks to caps total concurrent backend connections
    // low relative to how many serverless invocations can run at once. A generous
    // per-invocation max against a shared pool multiplies with concurrency and starves
    // it fast — only a genuinely unshared localhost/127.0.0.1 target gets to be
    // generous. See isUnpooledLocal()'s own comment for the real bug this fixed.
    const unpooledLocal = isUnpooledLocal(url);
    // The REAL root cause found running Task 6.4's load test at scale, 2026-07-20 --
    // not pool size, a missing timeout. Neither `connectionTimeoutMillis` nor a
    // statement_timeout was ever set, so node-postgres's default is "wait forever" for
    // both "get a client from the pool" and "how long can one query run." Under real
    // overload this doesn't degrade gracefully — it queues WITHOUT BOUND: a client
    // that's already given up (k6's own 60s HTTP timeout) doesn't stop the server-side
    // handler from still running and still holding its spot in a pooled connection's
    // queue, so the backlog only grows, never drains, confirmed directly against
    // PgBouncer's own admin console (`SHOW POOLS`) staying pinned at cl_active=sv_
    // active=pool_size with a 100+ second maxwait, unchanged 20+ seconds after the
    // load generator had already stopped sending new requests. avg_query_time was a
    // healthy 87ms the whole time — the database was never actually the bottleneck.
    // Fail fast under saturation instead: a real, bounded error the app already
    // handles gracefully (degraded/SAMPLE DATA badges) beats an unbounded queue that
    // makes every other request wait behind requests nobody is listening for anymore.
    const idleTimeoutOverride = Number(process.env.FINNOR_DB_IDLE_TIMEOUT_MS);
    const idleTimeoutMillis = Number.isFinite(idleTimeoutOverride) && idleTimeoutOverride > 0
      ? Math.min(idleTimeoutOverride, 60_000)
      : unpooledLocal
        ? undefined
        : 1_000;
    // One session per process is right for serverless, where many instances run at
    // once. A single long-running host is the opposite: every parallel request of a
    // page queues behind that one session, and with a distant database the queue
    // outlasts the 5 second connection timeout below. Such a host states how many
    // sessions it may hold; the default stays one and the ceiling stays well under
    // the session pooler's own limit.
    const poolMaxOverride = Number(process.env.FINNOR_DB_POOL_MAX);
    const poolMax = Number.isInteger(poolMaxOverride) && poolMaxOverride >= 1
      ? Math.min(poolMaxOverride, 10)
      : 1;
    pool = new pg.Pool({
      ...cfg,
      // Vercel can run enough API instances concurrently that even two sessions per
      // instance exhaust Supavisor's 40-session production pool (observed as
      // EMAXCONNSESSION under Bridge polling). Production functions therefore use
      // one short-lived session each; localhost/CI remains intentionally generous.
      max: unpooledLocal ? 10 : poolMax,
      idleTimeoutMillis,
      // CI and local test runners must fail with a real connection error when their
      // disposable database is unavailable. Leaving localhost unbounded made Vitest
      // stall before collection forever after a stopped dev database.
      connectionTimeoutMillis: 5_000,
    });
    // Do not issue client.query() from the pool's connect event: node-postgres does
    // not await it, so a first caller can race that setup query. Restricted runtime
    // roles receive their default search_path when provisioned; tenant paths set their
    // own search_path and timeout synchronously inside the transaction below.
    // node-postgres's own docs: an idle client's background 'error' event (e.g. the
    // pooler or network dropping a connection that's just sitting in the pool, not
    // mid-query) has no other listener and crashes the ENTIRE process if unhandled --
    // found running this for real (a real staging chaos test crashed outright on
    // exactly this, `Connection terminated unexpectedly`, an idle-pool background
    // error, not a query failure). More likely now that pooled connections carry a
    // real idleTimeoutMillis instead of living forever. Every in-flight query already
    // gets its own real error from its own call site (withTenant's try/catch etc.) --
    // this handler exists solely so a background idle-connection drop degrades
    // (that one connection gets recycled) instead of taking the whole process down.
    pool.on("error", (err) => {
      console.error("[db] idle pooled connection error (non-fatal, connection recycled):", err.message);
    });
    poolConnectionString = url;
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    poolConnectionString = null;
  }
}

export type TenantTransactionIsolation = "read committed" | "repeatable read" | "serializable";

export interface TenantTransactionOptions {
  userId?: string;
  isolation?: TenantTransactionIsolation;
  readOnly?: boolean;
}

/** Same authenticated boundary for owners that need only the scoped SQL client.
 * No relational schema is rebuilt when the caller does not use an ORM. */
export async function withTenantClientTransaction<T>(
  tenantId: string,
  options: TenantTransactionOptions,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await connectWithExecutionDeadline(getPool());
  const isolation = options.isolation ?? "read committed";
  const begin = `BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}${options.readOnly ? " READ ONLY" : ""}`;
  try {
    await client.query(begin);
    await client.query("SET LOCAL search_path = finnor_os, public");
    await client.query("SET LOCAL statement_timeout = 10000");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    if (options.userId) await client.query("SELECT set_config('app.user_id', $1, true)", [options.userId]);
    const context = await client.query<{ tenant_id: string | null }>("SELECT current_setting('app.tenant_id', true) AS tenant_id");
    if (context.rows[0]?.tenant_id !== tenantId) {
      throw new Error("Tenant RLS context was not established on the query connection");
    }
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
