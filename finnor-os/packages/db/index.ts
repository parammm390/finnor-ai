// Database client factory. Two access modes:
//  - tenantDb(tenantId): sets the RLS GUC `app.tenant_id` per transaction — every query
//    in application code paths that touch tenant data goes through this. No service-role bypass.
//  - adminDb(): migrations/seed/queue only (jobs table is not tenant data; payloads carry tenant_id).

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { scopedSchemaDb } from "./scoped-schema";
import pg from "pg";
import * as schema from "./schema";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, lt, ne, notInArray, or, sql, type GetColumnData, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createHash, randomUUID } from "node:crypto";
import {checkRequestRead,connectWithExecutionDeadline,outsideRequestRead,queryWithExecutionDeadline,requestCanRetryReadLock,requestReadLockBusy} from "./execution-deadline";
import { CURRENT_MIGRATION_HEAD } from "./migration-head";
import { PRODUCTION_JOB_CONTRACTS, classifyTrustedJobInstance, isProductionJobType } from "./compute-contract";
import { pgConnectionConfig } from "./postgres-connection.mjs";
import { decodeKeysetCursor, encodeKeysetCursor, exactInstant, olderThan } from "./keyset";
export { MAX_BACKGROUND_SCAN_BATCH, MAX_HIGH_EGRESS_ROWS, MAX_INSTRUCTION_EVENT_PAGE, MAX_WORK_AGGREGATE_ROWS } from "./read-limits";
import { MAX_HIGH_EGRESS_ROWS, MAX_WORK_AGGREGATE_ROWS } from "./read-limits";
import {
  CANONICAL_ENTITY_TYPES,
  OUTCOME_PACK_IDS,
  EconomicReadReplySchema,
  EconomicReadRequestSchema,
  ObjectiveEconomicQueryOriginSchema,
  ObjectiveEconomicReadClaimSchema,
  economicReadAcceptanceRequests,
  economicReadReplyKey,
  isEconomicReadIntent,
  redactEconomicReadPayload,
  storedEconomicQuery,
  assertExecutableVertical,
  isRetiredWaterAction,
  isRetiredWaterJob,
  RetiredVerticalError,
  type AttachWorkEntityInput,
  type CanonicalEntityRef,
  type CanonicalTruthRegistration,
  type CanonicalOperationalQueryIntent,
  type DecisionContextSnapshot,
  type EmployeeConversationChannel,
  type EmployeeConversationMessage,
  type EmployeeConversationThreadSummary,
  type EmployeePersonalMemory,
  type TenantVerticalIdentity,
  type ObjectiveEconomicReadClaim,
  type ObjectiveEconomicQueryOrigin,
  type OutcomePackId,
} from "@finnor/shared-types";

export * from "./schema";
export * from "./migration-head";
export * from "./event-fabric";
export * from "./compute-contract";
export * from "./compute-control";
export * from "./compute-governor";
export * from "./identification-resources";
export { pgConnectionConfig } from "./postgres-connection.mjs";
export * from "./execution-deadline";
export * from "./governed-egress";
export * from "./conversation-memory";
export * from "./keyset";
export { schema };

export type Db = NodePgDatabase<typeof schema>;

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

/** Only disposable, direct PostgreSQL connections can rely on a stable
 * session here. Reuse the plan of a fixed read, never its parameters or rows.
 * A fresh config per invocation keeps pg's values and deadline call-local. */
export function disposableReadPlan(client: pg.PoolClient, text: string): string | pg.QueryConfig {
  if (process.env.NODE_ENV !== "test" || process.env.FINNOR_TEST_MANAGED_EXTENSIONS !== "omit" ||
      !["127.0.0.1", "localhost", "::1"].includes(client.host)) return text;
  return { name: "finnor_read_" + createHash("sha256").update(text).digest("base64url"), text };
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

export function adminDb(): Db {
  return scopedSchemaDb(getPool());
}

export type TenantTransactionIsolation = "read committed" | "repeatable read" | "serializable";

export interface TenantTransactionOptions {
  userId?: string;
  isolation?: TenantTransactionIsolation;
  readOnly?: boolean;
  retryReadLock?: "work-events" | "snapshot";
}

/**
 * The reusable authenticated transaction boundary for vertical-owned canonical
 * mutations.  It exposes the already-scoped pg client only so a vertical can use
 * its package-local schema without making Core import that implementation.
 */
export async function withTenantTransaction<T>(
  tenantId: string,
  options: TenantTransactionOptions,
  fn: (db: Db, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withTenantClientTransaction(tenantId, options, (client) => fn(transactionDb(client), client));
}

/** Real transaction-local ORM on first use, including reflection and freeze.
 * No scoped client, owner evidence or relational database instance is cached. */
const scopedOrmClients = new WeakMap<Db, pg.PoolClient>();
/** A same-transaction owner port. Never open another pooled transaction here. */
export function transactionClient(db: Db): pg.PoolClient {
  const client = scopedOrmClients.get(db);
  if (!client) throw new Error("A scoped transaction-local database is required");
  return client;
}
/** Mutation owners acquire this same-client fence before row or delta locks. */
export async function lockTenantMaterialCutTx(db: Db, tenantId: string): Promise<void> {
  await transactionClient(db).query(
    "SELECT pg_advisory_xact_lock(hashtextextended('v3-material-cut:' || $1::uuid::text,0))",
    [tenantId],
  );
}
export function transactionDb(client: pg.PoolClient): Db {
  const target = {} as Db;
  let initialized = false;
  const hydrate = () => {
    if (!initialized) {
      const db = scopedSchemaDb(client);
      Object.setPrototypeOf(target, Object.getPrototypeOf(db));
      Object.defineProperties(target, Object.getOwnPropertyDescriptors(db));
      initialized = true;
    }
    return target;
  };
  const proxy = new Proxy(target, {
    get: (_target, key, receiver) => Reflect.get(hydrate(), key, receiver),
    set: (_target, key, value, receiver) => Reflect.set(hydrate(), key, value, receiver),
    has: (_target, key) => Reflect.has(hydrate(), key),
    ownKeys: () => Reflect.ownKeys(hydrate()),
    getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(hydrate(), key),
    defineProperty: (_target, key, descriptor) => Reflect.defineProperty(hydrate(), key, descriptor),
    deleteProperty: (_target, key) => Reflect.deleteProperty(hydrate(), key),
    getPrototypeOf: () => Reflect.getPrototypeOf(hydrate()),
    setPrototypeOf: (_target, prototype) => Reflect.setPrototypeOf(hydrate(), prototype),
    isExtensible: () => Reflect.isExtensible(hydrate()),
    preventExtensions: () => Reflect.preventExtensions(hydrate()),
  });
  scopedOrmClients.set(proxy, client);
  return proxy;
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
  const retryLock = options.readOnly && options.retryReadLock && requestCanRetryReadLock();
  try {
    await client.query(begin);
    const userId = options.userId || null;
    const { rows: [context] } = await client.query<{ tenant_id: string; user_id: string | null }>(
      `SELECT pg_catalog.set_config('search_path', 'finnor_os, public', true),
              pg_catalog.set_config('statement_timeout', '10000', true),
              pg_catalog.set_config('app.tenant_id', $1, true) AS tenant_id,
              CASE WHEN $2::text IS NOT NULL THEN pg_catalog.set_config('app.user_id', $2, true) END AS user_id`,
      [tenantId, userId],
    );
    if (context?.tenant_id !== tenantId || context.user_id !== userId) {
      throw new Error("Tenant RLS context was not established on the query connection");
    }
    if (retryLock) {
      await client.query(options.retryReadLock === "work-events"
        ? "LOCK TABLE ONLY finnor_os.work_events IN ACCESS SHARE MODE NOWAIT"
        : "SET LOCAL lock_timeout = 2");
    }
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (retryLock && (isLockUnavailable(err) || err instanceof Error && isLockUnavailable(err.cause))) {
      throw requestReadLockBusy;
    }
    throw err;
  } finally {
    client.release();
  }
}

function isLockUnavailable(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "55P03";
}

/** Isolate one optional owner on a shared read snapshot. Callers serialize
 * these reads because savepoints belong to the session. */
export async function withReadSavepoint<T>(client: pg.PoolClient, read: () => Promise<T>): Promise<T> {
  await client.query("SAVEPOINT owner_read");
  try {
    const result = await read();
    await client.query("RELEASE SAVEPOINT owner_read");
    return result;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT owner_read");
    await client.query("RELEASE SAVEPOINT owner_read");
    throw error;
  }
}

/**
 * Run `fn` inside a transaction with the tenant RLS context set.
 * RLS policies (migrations/0000_init.sql) scope every tenant table to
 * current_setting('app.tenant_id') — set with set_config(..., true) so it is
 * transaction-local and cannot leak across pooled connections.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: (db: Db) => Promise<T>,
  userId?: string,
): Promise<T> {
  return withTenantTransaction(tenantId, { userId }, (db) => fn(db));
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    poolConnectionString = null;
  }
}

export const PHASE5_CUTOVER_PROTOCOL = 5 as const;

export interface ProductRuntimeAuthoritySnapshot {
  epoch: number;
  state: string;
  activeProductVertical: string;
  minimumCutoverProtocol: number;
  waterIntakeFrozenAt: string | null;
  waterRetiredAt: string | null;
}

export interface ProductRuntimeAuthority extends ProductRuntimeAuthoritySnapshot {
  state: "preparing" | "water_intake_frozen" | "water_retired";
  activeProductVertical: "private_equity";
}

/** Read the persisted authority row without treating its values as executable.
 * Readiness uses this snapshot so a wrong or transitional value remains visible
 * in deployment truth instead of being collapsed into an "unavailable" error. */
export async function readProductRuntimeAuthoritySnapshot(): Promise<ProductRuntimeAuthoritySnapshot | null> {
  const result = await queryWithExecutionDeadline<{
    epoch: number;
    state: string;
    active_product_vertical: string;
    minimum_cutover_protocol: number;
    water_intake_frozen_at: Date | null;
    water_retired_at: Date | null;
  }>(getPool(),
    `SELECT epoch,state,active_product_vertical,minimum_cutover_protocol,
            water_intake_frozen_at,water_retired_at
       FROM finnor_os.product_runtime_authority
      WHERE authority_key='product'`,
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    epoch: Number(row.epoch),
    state: row.state,
    activeProductVertical: row.active_product_vertical,
    minimumCutoverProtocol: Number(row.minimum_cutover_protocol),
    waterIntakeFrozenAt: row.water_intake_frozen_at?.toISOString() ?? null,
    waterRetiredAt: row.water_retired_at?.toISOString() ?? null,
  };
}

/** Read the one durable product authority. Every executable runtime role calls this
 * boundary; missing migration/state fails closed instead of falling back to Water. */
export async function readProductRuntimeAuthority(): Promise<ProductRuntimeAuthority> {
  const row = await readProductRuntimeAuthoritySnapshot();
  if (
    !row
    || row.epoch < PHASE5_CUTOVER_PROTOCOL
    || row.minimumCutoverProtocol < PHASE5_CUTOVER_PROTOCOL
    || row.activeProductVertical !== "private_equity"
    || !["preparing", "water_intake_frozen", "water_retired"].includes(row.state)
  ) {
    throw new Error("Product runtime authority is unavailable");
  }
  return row as ProductRuntimeAuthority;
}

export interface CutoverHeartbeatInput {
  service: "api" | "worker" | "orchestrator" | "supplier-canary" | "scheduler-owner"
    | "compute-realtime" | "compute-interactive" | "compute-background" | "compute-heavy";
  instanceId: string;
  releaseSha: string;
  buildId: string;
  version: string;
  releaseSource: string;
  coreCertificationId?: string | null;
  migrationHead?: string;
  deploymentId?: string | null;
  capabilities?: string[];
  environment: string;
}

/** Upsert a role's compatible-release proof against the current persisted epoch.
 * The activation function independently validates freshness, protocol, migration,
 * and a single shared release across every required role. */
export async function recordCutoverCompatibleHeartbeat(input: CutoverHeartbeatInput): Promise<void> {
  await recordCutoverCompatibleHeartbeats([input]);
}

/** One authority read and one batched upsert per process heartbeat, independent
 * of how many truthful runtime roles that process owns. */
export async function recordCutoverCompatibleHeartbeats(inputs: readonly CutoverHeartbeatInput[]): Promise<void> {
  if (inputs.length === 0) return;
  const authority = await readProductRuntimeAuthority();
  await getPool().query(
    `INSERT INTO finnor_os.service_release_heartbeats
       (service,instance_id,release_sha,build_id,version,release_source,core_certification_id,
        migration_head,deployment_id,capabilities,environment,cutover_protocol,product_epoch,last_beat_at)
     SELECT item.service,item.instance_id,item.release_sha,item.build_id,item.version,
            item.release_source,item.core_certification_id,item.migration_head,
            item.deployment_id,item.capabilities,item.environment,$2::int,$3::int,now()
       FROM jsonb_to_recordset($1::jsonb) AS item(
         service text,instance_id text,release_sha text,build_id text,version text,
         release_source text,core_certification_id text,migration_head text,
         deployment_id text,capabilities text[],environment text)
     ON CONFLICT (service,instance_id) DO UPDATE SET
       release_sha=EXCLUDED.release_sha,build_id=EXCLUDED.build_id,version=EXCLUDED.version,
       release_source=EXCLUDED.release_source,core_certification_id=EXCLUDED.core_certification_id,
       migration_head=EXCLUDED.migration_head,deployment_id=EXCLUDED.deployment_id,
       capabilities=EXCLUDED.capabilities,environment=EXCLUDED.environment,
       cutover_protocol=EXCLUDED.cutover_protocol,product_epoch=EXCLUDED.product_epoch,last_beat_at=now()`,
    [JSON.stringify(inputs.map((input) => ({
      service: input.service,
      instance_id: input.instanceId,
      release_sha: input.releaseSha,
      build_id: input.buildId,
      version: input.version,
      release_source: input.releaseSource,
      core_certification_id: input.coreCertificationId ?? null,
      migration_head: input.migrationHead ?? CURRENT_MIGRATION_HEAD,
      deployment_id: input.deploymentId ?? null,
      capabilities: input.capabilities ?? [],
      environment: input.environment,
    }))), PHASE5_CUTOVER_PROTOCOL, authority.epoch],
  );
}

/** Read a tenant's persisted product identity for audit/history without granting it
 * runtime authority. Most callers must use resolveTenantVertical instead. */
export async function resolveHistoricalTenantVertical(tenantId: string): Promise<TenantVerticalIdentity> {
  return withTenantTransaction(tenantId, { readOnly: true, isolation: "repeatable read" }, async (_db, client) => {
    // Preserve the canonical tenant lookup contract for callers that use the
    // vertical-aware dispatcher.  A missing tenant is different from a real
    // tenant whose vertical assignment has not been configured yet; keeping
    // those errors distinct avoids changing existing read-plane behavior while
    // still making the vertical boundary explicit.
    const tenant = await client.query<{ id: string }>(
      `SELECT id FROM finnor_os.tenants WHERE id=$1`,
      [tenantId],
    );
    if (!tenant.rows[0]) throw new Error("Tenant not found");
    const result = await client.query<{
      tenant_id: string;
      vertical_key: string;
      version: number;
      effective_from: Date;
      source_system: string;
      source_ref: string | null;
    }>(
      `SELECT tenant_id,vertical_key,version,effective_from,source_system,source_ref
         FROM finnor_os.tenant_vertical_assignments
        WHERE tenant_id=$1`,
      [tenantId],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Tenant vertical identity is missing");
    return {
      tenantId: row.tenant_id,
      verticalKey: row.vertical_key,
      version: row.version,
      effectiveFrom: row.effective_from.toISOString(),
      sourceSystem: row.source_system,
      sourceRef: row.source_ref,
    };
  });
}

/** Resolve the authenticated tenant's executable business vertical. Historical
 * Water assignments remain truthful in storage but are never executable. */
export async function resolveTenantVertical(tenantId: string): Promise<TenantVerticalIdentity> {
  await readProductRuntimeAuthority();
  const identity = await resolveHistoricalTenantVertical(tenantId);
  // The disposable integration fixture keeps the pre-Phase-5 Water contract
  // covered while the production runtime remains fail-closed.  Its assignment
  // carries a test-only provenance marker; no production/migration assignment
  // can enter this branch.
  const legacyWaterFixture = process.env.AUTH_DEV_BYPASS === "1"
    && identity.verticalKey === "water"
    && identity.sourceSystem === "test:legacy-water-compat";
  if (!legacyWaterFixture) assertExecutableVertical(identity.verticalKey);
  if (identity.verticalKey === "none" && process.env.NODE_ENV !== "test" && !identity.sourceSystem.startsWith("certification:")) {
    throw new Error("The Core-only vertical is restricted to internal certification");
  }
  return identity;
}

/**
 * Explicit vertical reassignment boundary.  The database refuses a switch while
 * canonical rows owned by the current vertical exist, so changing a label can
 * never reinterpret Water truth as PE truth (or vice versa).
 */
export async function configureTenantVertical(params: {
  tenantId: string;
  verticalKey: string;
  expectedVersion: number;
  createdBy: string;
  sourceSystem?: string;
  sourceRef?: string;
}): Promise<TenantVerticalIdentity> {
  assertExecutableVertical(params.verticalKey);
  return withTenantTransaction(params.tenantId, { isolation: "serializable" }, async (_db, client) => {
    const result = await client.query<{
      tenant_id: string;
      vertical_key: string;
      version: number;
      effective_from: Date;
      source_system: string;
      source_ref: string | null;
    }>(
      `SELECT * FROM finnor_os.configure_tenant_vertical($1,$2,$3,$4,$5,$6)`,
      [params.tenantId, params.verticalKey, params.expectedVersion, params.createdBy, params.sourceSystem ?? "finnor", params.sourceRef ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Tenant vertical update returned no canonical identity");
    return {
      tenantId: row.tenant_id,
      verticalKey: row.vertical_key,
      version: row.version,
      effectiveFrom: row.effective_from.toISOString(),
      sourceSystem: row.source_system,
      sourceRef: row.source_ref,
    };
  });
}

export async function listCanonicalTruthRegistrations(tenantId: string): Promise<CanonicalTruthRegistration[]> {
  return withTenantTransaction(tenantId, { readOnly: true, isolation: "repeatable read" }, async (_db, client) => {
    const result = await client.query<{
      entity_type: string;
      vertical_key: string | null;
      source_schema: "finnor_os";
      source_table: string;
      writable_owner: string;
      mutation_boundary: string;
      work_attachable: boolean;
    }>(
      `SELECT entity_type,vertical_key,source_schema,source_table,writable_owner,mutation_boundary,work_attachable
         FROM finnor_os.canonical_truth_registry
        WHERE active AND (vertical_key IS NULL OR vertical_key=finnor_os.active_tenant_vertical($1))
        ORDER BY entity_type`,
      [tenantId],
    );
    return result.rows.map((row) => ({
      entityType: row.entity_type,
      verticalKey: row.vertical_key,
      sourceSchema: row.source_schema,
      sourceTable: row.source_table,
      writableOwner: row.writable_owner,
      mutationBoundary: row.mutation_boundary,
      workAttachable: row.work_attachable,
    }));
  });
}

interface JobEnqueueInput {
  type: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  correlationId?: string;
  lane?: "interactive" | "batch";
  priority?: number;
}

function jobEnqueueValues({
  type, payload, idempotencyKey, correlationId, lane = "batch", priority = 0,
}: JobEnqueueInput) {
  if (isRetiredWaterJob(type) || (typeof payload.actionType === "string" && isRetiredWaterAction(payload.actionType))) {
    throw new RetiredVerticalError("water");
  }
  const classification = classifyTrustedJobInstance({ type, lane });
  const tenantId = typeof payload.tenantId === "string" ? payload.tenantId : null;
  if (classification.tenantScope === "tenant" && !tenantId) throw new Error(`${type} requires durable tenant identity`);
  if (isProductionJobType(type) && classification.tenantScope === "global" && tenantId) throw new Error(`${type} is global and cannot carry tenant identity`);
  const fullPayload = correlationId ? { ...payload, _correlationId: correlationId } : payload;
  const protocolVersion = isProductionJobType(type)
    ? PRODUCTION_JOB_CONTRACTS[type].protocolVersions[0] ?? 1 : 1;
  return { tenantId, type, payload: fullPayload, idempotencyKey: idempotencyKey ?? null, lane, priority, protocolVersion };
}

/** Enqueue alongside the authoritative writes in an already authorized tenant transaction. */
export async function enqueueTenantJobsTx(db: Db, tenantId: string, input: readonly JobEnqueueInput[]): Promise<void> {
  if (!input.length) return;
  const values = input.map(jobEnqueueValues);
  if (values.some((job) => job.tenantId !== tenantId)) throw new Error("Job enqueue crosses the transaction tenant");
  await db.insert(schema.jobs).values(values).onConflictDoNothing({ target: schema.jobs.idempotencyKey });
}

/** Idempotent job enqueue. The correlation ID is stored in the durable payload. */
export async function enqueueJob(
  type: string,
  payload: Record<string, unknown>,
  idempotencyKey?: string,
  correlationId?: string,
  lane: "interactive" | "batch" = "batch",
  priority = 0,
): Promise<void> {
  const values = jobEnqueueValues({ type, payload, idempotencyKey, correlationId, lane, priority });
  const insert = (client: Pick<pg.PoolClient, "query">) => client.query(
    `INSERT INTO jobs (tenant_id, type, payload, idempotency_key, lane, priority, protocol_version) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [values.tenantId, values.type, JSON.stringify(values.payload), values.idempotencyKey, values.lane, values.priority, values.protocolVersion],
  );
  if (values.tenantId) {
    await resolveTenantVertical(values.tenantId);
    await withTenantClientTransaction(values.tenantId, {}, insert);
  } else {
    await insert(getPool());
  }
}

/** Scheduled variant of enqueueJob. The run time is part of the durable job row,
 * so a waiting objective survives every API/worker process restart. */
export async function enqueueJobAt(
  type: string,
  payload: Record<string, unknown>,
  runAt: Date,
  idempotencyKey: string,
  correlationId?: string,
  lane: "interactive" | "batch" = "batch",
  priority = 0,
): Promise<void> {
  if (Number.isNaN(runAt.getTime())) throw new Error("Scheduled job runAt is invalid");
  if (isRetiredWaterJob(type) || (typeof payload.actionType === "string" && isRetiredWaterAction(payload.actionType))) {
    throw new RetiredVerticalError("water");
  }
  const classification = classifyTrustedJobInstance({ type, lane });
  const tenantId = typeof payload.tenantId === "string" ? payload.tenantId : null;
  if (classification.tenantScope === "tenant" && !tenantId) throw new Error(`${type} requires durable tenant identity`);
  if (isProductionJobType(type) && classification.tenantScope === "global" && tenantId) throw new Error(`${type} is global and cannot carry tenant identity`);
  if (tenantId) await resolveTenantVertical(tenantId);
  const fullPayload = correlationId ? { ...payload, _correlationId: correlationId } : payload;
  const protocolVersion = isProductionJobType(type)
    ? PRODUCTION_JOB_CONTRACTS[type].protocolVersions[0] ?? 1 : 1;
  const insert = (client: Pick<pg.PoolClient, "query">) => client.query(
    `INSERT INTO jobs (tenant_id, type, payload, run_at, idempotency_key, lane, priority, protocol_version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (idempotency_key) DO UPDATE SET run_at=LEAST(jobs.run_at, EXCLUDED.run_at)
     WHERE jobs.status='queued'`,
    [tenantId, type, JSON.stringify(fullPayload), runAt, idempotencyKey, lane, priority, protocolVersion],
  );
  if (tenantId) await withTenantTransaction(tenantId, {}, (_db, client) => insert(client));
  else await insert(getPool());
}

/** Read-only access to truthful historical Water operation evidence. Runtime
 * creation, approval, dispatch, recovery, and cancellation were retired in P5. */
export async function businessOperationAggregate(tenantId: string, operationId: string): Promise<Record<string, unknown> | null> {
  return withTenant(tenantId, async (db) => {
    const [operation] = await db.select().from(schema.businessOperations)
      .where(and(eq(schema.businessOperations.tenantId, tenantId), eq(schema.businessOperations.id, operationId))).limit(1);
    if (!operation) return null;
    const targetsPlus = await db.select().from(schema.businessOperationTargets)
      .where(and(eq(schema.businessOperationTargets.tenantId, tenantId), eq(schema.businessOperationTargets.operationId, operationId)))
      .orderBy(asc(schema.businessOperationTargets.ordinal), asc(schema.businessOperationTargets.id))
      .limit(MAX_HIGH_EGRESS_ROWS + 1);
    const eventsPlus = await db.select().from(schema.businessOperationEvents)
      .where(and(eq(schema.businessOperationEvents.tenantId, tenantId), eq(schema.businessOperationEvents.operationId, operationId)))
      .orderBy(asc(schema.businessOperationEvents.sequence), asc(schema.businessOperationEvents.id))
      .limit(MAX_HIGH_EGRESS_ROWS + 1);
    const targets = targetsPlus.slice(0, MAX_HIGH_EGRESS_ROWS);
    const events = eventsPlus.slice(0, MAX_HIGH_EGRESS_ROWS);
    const [receipt] = await db.select().from(schema.decisionReceipts)
      .where(and(eq(schema.decisionReceipts.tenantId, tenantId), eq(schema.decisionReceipts.operationId, operationId))).limit(1);
    return {
      operation,
      targets,
      events,
      receipt: receipt ?? null,
      read: {
        limit: MAX_HIGH_EGRESS_ROWS,
        complete: targetsPlus.length <= MAX_HIGH_EGRESS_ROWS && eventsPlus.length <= MAX_HIGH_EGRESS_ROWS,
        truncatedTables: [
          ...(targetsPlus.length > MAX_HIGH_EGRESS_ROWS ? ["business_operation_targets"] : []),
          ...(eventsPlus.length > MAX_HIGH_EGRESS_ROWS ? ["business_operation_events"] : []),
        ],
      },
    };
  });
}

// Upgrade 2: durable Work kernel. These primitives live beside withTenant so the
// API, orchestrator, voice intake, and workflow runtime can share one transactional
// lifecycle implementation without creating package dependency cycles.
// ---------------------------------------------------------------------------

export const WORK_STATUSES = [
  "received", "understanding", "planning", "ready", "actionable",
  "awaiting_approval", "executing", "waiting", "blocked", "completed", "failed", "cancelled", "recovery",
] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

const IMMUTABLE_WORK_STATUSES: WorkStatus[] = ["completed", "failed", "cancelled"];

export function isImmutableWorkStatus(status: WorkStatus): boolean {
  return IMMUTABLE_WORK_STATUSES.includes(status);
}

export class WorkTransitionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkTransitionConflictError";
  }
}

export interface ReceiveWorkParams {
  tenantId: string;
  instruction: string;
  modelSelection?: typeof schema.workInputModelSelections.$inferInsert.modelSelection;
  channel: "voice" | "text" | "console";
  sessionId?: string;
  instructionId?: string;
  workId?: string;
  userId?: string;
  idempotencyKey?: string;
  activeContext?: Record<string, unknown>;
  entityAttachments?: AttachWorkEntityInput[];
  authorityContext?: Record<string, unknown>;
  employeeThreadContext?: { threadId: string; expectedRevision: number };
  requireExactIntake?: boolean;
  /** Human objective redirect: do not append an input to another employee's Work. */
  requireCurrentEmployeeOwner?: boolean;
}

export class ExactWorkIntakeConflict extends Error {
  constructor() {
    super("The original Work intake claim is bound to a different principal or exact input");
    this.name = "ExactWorkIntakeConflict";
  }
}

/** HTTP Work controls must not grant authority from possession of an ID or replay key. */
export class WorkControlAuthorizationError extends Error {
  constructor() {
    super("Work control unavailable");
    this.name = "WorkControlAuthorizationError";
  }
}

/** The owner check runs in the caller's transaction, with the Work row locked.
 * This is deliberately opt-in: historical service and system-created Work may
 * not have a human owner, and those paths have separate authority contracts. */
export async function assertCurrentEmployeeWorkOwnerTx(
  db: Db, tenantId: string, workId: string, employeeId: string,
): Promise<void> {
  if (!isUuid(employeeId)) throw new WorkControlAuthorizationError();
  await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.tenantId}=${tenantId} AND ${schema.works.id}=${workId} FOR NO KEY UPDATE`);
  const [work] = await db.select({ currentOwnerId: schema.works.currentOwnerId, createdBy: schema.works.createdBy })
    .from(schema.works).where(and(eq(schema.works.tenantId, tenantId), eq(schema.works.id, workId))).limit(1);
  if (!work || (work.currentOwnerId ?? work.createdBy) !== employeeId) throw new WorkControlAuthorizationError();
  const [active] = await db.select({ id: schema.users.id }).from(schema.users).where(and(
    eq(schema.users.id, employeeId), eq(schema.users.tenantId, tenantId), eq(schema.users.status, "active"),
  )).limit(1);
  if (!active) throw new WorkControlAuthorizationError();
}

export async function assertCurrentEmployeeWorkOwner(tenantId: string, workId: string, employeeId: string): Promise<void> {
  return withTenant(tenantId, db => assertCurrentEmployeeWorkOwnerTx(db, tenantId, workId, employeeId), employeeId);
}

/** Employee-visible Work is an explicit relationship, not any row in the tenant.
 * Keep source inputs, frozen contexts, execution receipts and replay out of reach
 * until a separate, governed share grant has been defined. Created-by,
 * current-owner and assigned-to are existing canonical relationships; this
 * query deliberately does not invent a new share or administrator exemption.
 * Internal system Work without any of those human principals fails closed.
 * Every employee-facing Work read uses this one predicate.
 */
export function employeeVisibleWork(employeeId: string): SQL {
  return and(
    or(eq(schema.works.createdBy, employeeId), eq(schema.works.currentOwnerId, employeeId), eq(schema.works.assignedTo, employeeId)),
    sql`EXISTS (SELECT 1 FROM ${schema.users} visible_employee WHERE visible_employee.tenant_id=${schema.works.tenantId}
      AND visible_employee.id=${employeeId}::uuid AND visible_employee.status='active')`,
  )!;
}

export async function canReadEmployeeWork(tenantId: string, workId: string, employeeId: string, db?: Db): Promise<boolean> {
  if (!isUuid(employeeId) || !isUuid(workId)) return false;
  const read = async (db: Db) => {
    const [accessible] = await db.select({ id: schema.works.id }).from(schema.works).where(and(
      eq(schema.works.tenantId, tenantId),
      eq(schema.works.id, workId),
      employeeVisibleWork(employeeId),
    )).limit(1);
    return Boolean(accessible);
  };
  return db ? read(db) : withTenant(tenantId, read, employeeId);
}

/** Select the employee-visible subset of a bounded set of Work IDs in ONE
 * tenant-scoped SQL read. This shares canReadEmployeeWork's canonical predicate
 * and avoids one DB round trip for each Company Brain Work node. Unknown and
 * inactive humans fail closed, as do Work rows without a human relationship.
 */
export async function readableEmployeeWorkIds(
  tenantId: string, candidateWorkIds: string[], employeeId: string, db?: Db,
): Promise<string[]> {
  if (!isUuid(employeeId)) return [];
  const ids = [...new Set(candidateWorkIds)].filter(isUuid).slice(0, 100);
  if (!ids.length) return [];
  const read = async (db: Db) => {
    const rows = await db.select({ id: schema.works.id }).from(schema.works).where(and(
      eq(schema.works.tenantId, tenantId),
      inArray(schema.works.id, ids),
      employeeVisibleWork(employeeId),
    ));
    return rows.map(row => row.id);
  };
  return db ? read(db) : withTenant(tenantId, read, employeeId);
}

/** A legacy instruction is private to its author; a Work-linked instruction
 * follows existing Work participant relationships. Never treat knowledge of an
 * instruction ID, session ID or tenant as an employee share grant.
 */
export async function canReadEmployeeInstruction(tenantId: string, instructionId: string, employeeId: string): Promise<boolean> {
  if (!isUuid(employeeId) || !isUuid(instructionId)) return false;
  return withTenant(tenantId, db => canReadEmployeeInstructionTx(db, tenantId, instructionId, employeeId), employeeId);
}

export async function canReadEmployeeInstructionTx(db: Db, tenantId: string, instructionId: string, employeeId: string): Promise<boolean> {
  if (!isUuid(employeeId) || !isUuid(instructionId)) return false;
  const [visible] = await db.select({ id: schema.instructionSessions.id })
    .from(schema.instructionSessions)
    .innerJoin(schema.users, and(
      eq(schema.users.tenantId, schema.instructionSessions.tenantId),
      eq(schema.users.id, employeeId),
      eq(schema.users.status, "active"),
    ))
    .leftJoin(schema.works, and(
      eq(schema.works.tenantId, schema.instructionSessions.tenantId),
      eq(schema.works.id, schema.instructionSessions.workId),
    ))
    .where(and(
      eq(schema.instructionSessions.tenantId, tenantId),
      eq(schema.instructionSessions.id, instructionId),
      or(
        and(isNull(schema.instructionSessions.workId), eq(schema.instructionSessions.userId, employeeId)),
        employeeVisibleWork(employeeId),
      ),
    )).limit(1);
  return Boolean(visible);
}

export interface ReceivedWork {
  workId: string;
  workInputId: string;
  instructionId: string;
  created: boolean;
  duplicate: boolean;
  status: WorkStatus;
  finalOutcome: unknown;
}

/** Historical API response caches contain employee conversation data. Shared
 * Work readers expose lifecycle evidence only; exact input replay owns replies. */
export function workLifecycleOutcome(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { response: _response, ...outcome } = value as Record<string, unknown>;
  const query = jsonObject(outcome.query), request = jsonObject(query.request), result = jsonObject(query.result);
  const financial = (intent: unknown) => intent === "company_revenue" || intent === "stock_quote";
  if (financial(request.intent) || financial(result.intent) || result.economicRead !== undefined) {
    // Historical full-query convenience outcomes are not a current financial
    // disclosure grant. Shared projections get an allowlisted receipt reference.
    const metadata = jsonObject(query.metadata);
    return { kind: "operational_query",
      ...(financial(request.intent) ? { intent: request.intent } : {}),
      ...(isUuid(metadata.queryId as string | undefined) ? { queryId: metadata.queryId } : {}) };
  }
  return Object.keys(outcome).length ? outcome : null;
}

function legacyInputResponse(value: unknown, input: typeof schema.workInputs.$inferSelect): Record<string, unknown> | undefined {
  const response = jsonObject(jsonObject(value).response);
  const identity = typeof response.workInputId === "string" ? response : jsonObject(response.objective);
  return identity.workId === input.workId && identity.workInputId === input.id && identity.instructionId === input.instructionId
    ? response : undefined;
}

export interface HandoffWorkParams {
  tenantId: string;
  workId: string;
  actorId: string;
  targetEmployeeId: string;
  authorityContext: Record<string, unknown>;
  expectedOwnerId?: string;
  note?: string;
}

export interface HandoffWorkResult {
  workId: string;
  previousOwnerId: string | null;
  currentOwnerId: string;
  eventSequence: number | null;
  duplicate: boolean;
}

export const WORK_HANDOFF_EVENT_TYPE = "employee_handoff";

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isUuid(value: string | undefined): value is string {
  return Boolean(value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value));
}

const PROVENANCE_BYTE_LIMIT = 65_536;

function boundedProvenance(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > PROVENANCE_BYTE_LIMIT) {
    throw new Error(`Provenance snapshot exceeds the ${PROVENANCE_BYTE_LIMIT}-byte bound`);
  }
  return value as Record<string, unknown>;
}

function provenanceHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function provenanceCapturedAt(value: Record<string, unknown> | null, fallback = new Date()): Date {
  const candidate = typeof value?.capturedAt === "string" ? new Date(value.capturedAt) : fallback;
  return Number.isNaN(candidate.getTime()) ? fallback : candidate;
}

const canonicalEntityTypes = new Set<string>(CANONICAL_ENTITY_TYPES);

export function canonicalRefsFromContext(value: unknown): CanonicalEntityRef[] {
  const context = jsonObject(value);
  const refs: CanonicalEntityRef[] = [];
  const candidates = [
    ...(Array.isArray(context.entityRefs) ? context.entityRefs : []),
    ...(context.focusedEntity ? [context.focusedEntity] : []),
    ...(Array.isArray(context.selectedEntities) ? context.selectedEntities : []),
    ...(Array.isArray(context.excludedEntities) ? context.excludedEntities : []),
  ];
  for (const candidate of candidates) {
      const ref = jsonObject(candidate);
      if (typeof ref.entityType === "string" && canonicalEntityTypes.has(ref.entityType) && typeof ref.entityId === "string" && isUuid(ref.entityId)) {
        refs.push({ entityType: ref.entityType as CanonicalEntityRef["entityType"], entityId: ref.entityId });
      }
  }
  return [...new Map(refs.map((ref) => [`${ref.entityType}:${ref.entityId}`, ref])).values()];
}

export async function attachWorkEntityTx(
  db: Db,
  params: { tenantId: string; workId: string; entity: AttachWorkEntityInput },
): Promise<void> {
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(params.entity.entityType) || !isUuid(params.entity.entityId)) {
    throw new Error("Invalid canonical entity reference");
  }
  const available = await db.execute<{ available: boolean }>(sql`
    SELECT finnor_os.canonical_entity_work_attachable(${params.tenantId}::uuid, ${params.entity.entityType}) AS available
  `);
  if (!available.rows[0]?.available) throw new Error("Canonical entity type is not registered for the tenant's active vertical");
  await db.insert(schema.workEntityLinks).values({
    tenantId: params.tenantId,
    workId: params.workId,
    entityType: params.entity.entityType,
    entityId: params.entity.entityId,
    relationship: params.entity.relationship ?? "about",
    source: params.entity.source ?? "runtime",
  }).onConflictDoNothing({
    target: [schema.workEntityLinks.workId, schema.workEntityLinks.entityType, schema.workEntityLinks.entityId, schema.workEntityLinks.relationship],
  });
}

export async function attachWorkEntity(
  tenantId: string,
  workId: string,
  entity: AttachWorkEntityInput,
): Promise<void> {
  await withTenant(tenantId, async (db) => {
    await lockTenantMaterialCutTx(db, tenantId);
    await attachWorkEntityTx(db, { tenantId, workId, entity });
  });
}

/** The load-bearing intake claim. A Work and its first input are committed before
 * any caller may invoke the planner. Both client instruction ids and explicit
 * idempotency keys are unique claims, so a network retry cannot create a second Work. */
export async function receiveWork(params: ReceiveWorkParams): Promise<ReceivedWork> {
  // This is the canonical intake boundary shared by text, voice, objectives, and
  // system-created Work. Refuse a retired persisted identity before any row exists.
  await resolveTenantVertical(params.tenantId);
  if ((params.entityAttachments?.length ?? 0) > 64) throw new Error("Work intake attachment bound exceeded");
  const requestedWorkId = params.workId?.toLowerCase();
  const requestedInstructionId = params.instructionId?.toLowerCase();
  const requesterId = isUuid(params.userId) ? params.userId.toLowerCase() : undefined;
  const desiredWorkId = requestedWorkId ?? requestedInstructionId ?? randomUUID();
  const desiredInstructionId = requestedInstructionId ?? randomUUID();
  const contextSnapshot = boundedProvenance(params.entityAttachments?.length
    ? { ...params.activeContext, entityAttachments: params.entityAttachments } : params.activeContext);
  const contextSnapshotHash = contextSnapshot ? provenanceHash(contextSnapshot) : null;
  const contextCapturedAt = contextSnapshot ? provenanceCapturedAt(contextSnapshot) : null;
  return withTenant(params.tenantId, async (db) => {
    // Canonical intake participates in the same material cut as its readers.
    // Acquire before the input idempotency, Work row and source/delta locks.
    await lockTenantMaterialCutTx(db, params.tenantId);
    // Work cannot be created before the input's two idempotency claims are known to
    // be free. Serialize both claims so callers using different work/idempotency IDs
    // for the same instruction cannot race each other into an orphan Work.
    const claimKeys = [
      `instruction:${params.tenantId}:${desiredInstructionId}`,
      ...(params.idempotencyKey ? [`idempotency:${params.tenantId}:${params.idempotencyKey}`] : []),
    ].sort();
    for (const claimKey of claimKeys) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${claimKey}, 0))`);
    }
    // Enforce before duplicate replay, attachments, input persistence and
    // failed-Work status recovery. Keeping the lock through the transaction
    // prevents a concurrent handoff from invalidating this intake decision.
    if (params.requireCurrentEmployeeOwner) {
      if (!requestedWorkId || !requesterId) throw new WorkControlAuthorizationError();
      await assertCurrentEmployeeWorkOwnerTx(db, params.tenantId, requestedWorkId, requesterId);
    }
    let employeeThread: typeof schema.employeeConversationThreads.$inferSelect | undefined;
    if (params.employeeThreadContext) {
      if (!isUuid(params.userId) || !isUuid(params.employeeThreadContext.threadId) ||
        !Number.isSafeInteger(params.employeeThreadContext.expectedRevision) || params.employeeThreadContext.expectedRevision < 0) {
        throw new Error("WORK_THREAD_EXACT_OWNER_REQUIRED");
      }
      const [active] = await db.select({ id: schema.users.id }).from(schema.users).where(and(
        eq(schema.users.tenantId, params.tenantId), eq(schema.users.id, params.userId), eq(schema.users.status, "active"),
      )).limit(1);
      if (!active) throw new Error("WORK_THREAD_EXACT_OWNER_REQUIRED");
      await db.execute(sql`SELECT id FROM ${schema.employeeConversationThreads}
        WHERE ${schema.employeeConversationThreads.tenantId}=${params.tenantId}
        AND ${schema.employeeConversationThreads.ownerEmployeeId}=${params.userId}
        AND ${schema.employeeConversationThreads.id}=${params.employeeThreadContext.threadId} FOR UPDATE`);
      [employeeThread] = await db.select().from(schema.employeeConversationThreads).where(and(
        eq(schema.employeeConversationThreads.tenantId, params.tenantId),
        eq(schema.employeeConversationThreads.ownerEmployeeId, params.userId),
        eq(schema.employeeConversationThreads.id, params.employeeThreadContext.threadId),
      )).limit(1);
      if (!employeeThread) throw new Error("WORK_THREAD_NOT_FOUND");
    }

    const duplicateForInput = async (input: typeof schema.workInputs.$inferSelect): Promise<ReceivedWork> => {
      // Idempotency keys never confer the original employee's private reply.
      if (input.createdBy !== (requesterId ?? null)) throw new ExactWorkIntakeConflict();
      if (params.requireExactIntake && (
        input.createdBy !== requesterId || input.channel !== params.channel ||
        input.instructionText !== params.instruction ||
        await readWorkInputModelSelection(db, input) !== (params.modelSelection ?? null) ||
        (requestedInstructionId !== undefined && input.instructionId !== requestedInstructionId) ||
        input.idempotencyKey !== (params.idempotencyKey ?? null) ||
        canonicalJson(input.contextSnapshot) !== canonicalJson(contextSnapshot)
      )) throw new ExactWorkIntakeConflict();
      const [canonicalWork] = await db.select().from(schema.works).where(and(
        eq(schema.works.tenantId, params.tenantId),
        eq(schema.works.id, input.workId),
      )).limit(1);
      if (!canonicalWork) throw new Error("Durable Work input references a missing Work");
      if (employeeThread && (employeeThread.activeWorkId !== canonicalWork.id ||
        jsonObject(input.contextSnapshot).employeeThreadId !== employeeThread.id ||
        input.instructionText !== params.instruction)) throw new Error("WORK_THREAD_IDEMPOTENCY_SCOPE_CONFLICT");
      if (params.requireExactIntake && (
        canonicalWork.createdBy !== requesterId || canonicalWork.initialChannel !== params.channel ||
        canonicalWork.initialInstruction !== params.instruction ||
        (requestedWorkId !== undefined && canonicalWork.id !== requestedWorkId)
      )) throw new ExactWorkIntakeConflict();
      const [receipt] = await db.select({ response: schema.workInputResponses.response }).from(schema.workInputResponses).where(and(
        eq(schema.workInputResponses.tenantId, params.tenantId), eq(schema.workInputResponses.workInputId, input.id),
        eq(schema.workInputResponses.replyKey, "input"),
      )).limit(1);
      const response = receipt?.response ?? legacyInputResponse(canonicalWork.finalOutcome, input);
      return {
        workId: canonicalWork.id,
        workInputId: input.id,
        instructionId: input.instructionId,
        created: false,
        duplicate: true,
        status: canonicalWork.status,
        finalOutcome: response ? { response } : null,
      };
    };

    const matchingInputs = await db.select().from(schema.workInputs).where(and(
      eq(schema.workInputs.tenantId, params.tenantId),
      or(
        eq(schema.workInputs.instructionId, desiredInstructionId),
        params.idempotencyKey ? eq(schema.workInputs.idempotencyKey, params.idempotencyKey) : undefined,
      ),
    ));
    const distinctInputs = [...new Map(matchingInputs.map((input) => [input.id, input])).values()];
    if (distinctInputs.length > 1) {
      if (params.requireExactIntake) throw new ExactWorkIntakeConflict();
      throw new Error("Work input idempotency claims resolve to different canonical inputs");
    }
    if (distinctInputs[0]) return duplicateForInput(distinctInputs[0]);
    if (employeeThread && employeeThread.revision !== params.employeeThreadContext!.expectedRevision) {
      throw new Error("WORK_THREAD_REVISION_CHANGED");
    }

    const [validUser] = requesterId
      ? await db.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.tenantId, params.tenantId), eq(schema.users.id, requesterId))).limit(1)
      : [];

    let [work] = params.idempotencyKey
      ? await db.select().from(schema.works).where(and(eq(schema.works.tenantId, params.tenantId), eq(schema.works.idempotencyKey, params.idempotencyKey))).limit(1)
      : [];
    if (!work && requestedWorkId) {
      [work] = await db.select().from(schema.works).where(and(eq(schema.works.tenantId, params.tenantId), eq(schema.works.id, requestedWorkId))).limit(1);
      if (!work) {
        const [foreign] = await db.select({ id: schema.works.id }).from(schema.works).where(eq(schema.works.id, requestedWorkId)).limit(1);
        if (foreign) throw new Error("Work not found");
      }
    }

    let created = false;
    if (!work) {
      const [inserted] = await db
        .insert(schema.works)
        .values({
          id: desiredWorkId,
          tenantId: params.tenantId,
          status: "received",
          sessionId: params.sessionId ?? null,
          initialChannel: params.channel,
          initialInstruction: params.instruction,
          createdBy: validUser?.id ?? null,
          currentOwnerId: validUser?.id ?? null,
          authorityContext: params.authorityContext ?? {},
          activeContext: params.activeContext ?? {},
          idempotencyKey: params.idempotencyKey ?? null,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) {
        work = inserted;
        created = true;
        await db.insert(schema.workEvents).values({
          tenantId: params.tenantId,
          workId: inserted.id,
          seq: 1,
          eventType: "received",
          fromStatus: null,
          toStatus: "received",
          payload: { channel: params.channel, sessionId: params.sessionId ?? null, actorId: validUser?.id ?? null, authority: params.authorityContext ?? {} },
        });
      } else {
        [work] = await db.select().from(schema.works).where(and(
          eq(schema.works.tenantId, params.tenantId),
          params.idempotencyKey ? eq(schema.works.idempotencyKey, params.idempotencyKey) : eq(schema.works.id, desiredWorkId),
        )).limit(1);
      }
    }
    if (!work) throw new Error("Unable to create or resolve durable Work");
    // Exact first intake cannot adopt a legacy Work whose input claim is absent.
    // Ordinary continuation callers retain their existing behavior.
    if (params.requireExactIntake && !created) throw new ExactWorkIntakeConflict();

    const intakeEntities: Array<{ entityType: string; entityId: string }> = canonicalRefsFromContext(params.activeContext);
    // Vertical entities are dynamically registered by the canonical attachment
    // owner; the legacy core enum is not the authority for an Investigation root.
    const focused = jsonObject(params.activeContext);
    if (employeeThread && typeof focused.entityType === "string" && /^[a-z][a-z0-9_]{1,62}$/.test(focused.entityType) &&
      typeof focused.entityId === "string" && isUuid(focused.entityId) &&
      !intakeEntities.some(ref => ref.entityType === focused.entityType && ref.entityId === focused.entityId)) {
      intakeEntities.push({ entityType: focused.entityType, entityId: focused.entityId });
    }
    for (const entity of [...intakeEntities, ...(params.entityAttachments ?? [])]) {
      const attachment: AttachWorkEntityInput = entity;
      await attachWorkEntityTx(db, {
        tenantId: params.tenantId,
        workId: work.id,
        entity: { ...attachment, source: attachment.source ?? "work_intake.active_context" },
      });
    }
    if (validUser?.id) {
      await attachWorkEntityTx(db, {
        tenantId: params.tenantId,
        workId: work.id,
        entity: { entityType: "user", entityId: validUser.id, relationship: "about", source: "work_intake.employee" },
      });
    }

    const inputId = desiredInstructionId;
    const [input] = await db.insert(schema.workInputs).values({
      id: inputId,
      tenantId: params.tenantId,
      workId: work.id,
      instructionId: desiredInstructionId,
      channel: params.channel,
      sessionId: params.sessionId ?? work.sessionId,
      instructionText: params.instruction,
      createdBy: validUser?.id ?? null,
      idempotencyKey: params.idempotencyKey ?? null,
      contextSnapshot,
      contextSnapshotHash,
      contextCapturedAt,
    }).onConflictDoNothing().returning();
    if (!input) {
      const [raced] = await db.select().from(schema.workInputs).where(and(
        eq(schema.workInputs.tenantId, params.tenantId),
        or(
          eq(schema.workInputs.instructionId, desiredInstructionId),
          params.idempotencyKey ? eq(schema.workInputs.idempotencyKey, params.idempotencyKey) : undefined,
        ),
      )).limit(1);
      if (!raced) throw new Error("Unable to persist Work input");
      return duplicateForInput(raced);
    }
    if (params.modelSelection != null) {
      await db.insert(schema.workInputModelSelections).values({
        tenantId: params.tenantId, workInputId: input.id, modelSelection: params.modelSelection,
      });
    }

    // instruction_sessions remains the backward-compatible trace projection. Every
    // new voice and text input now gets one, including server-minted voice inputs.
    await db.insert(schema.instructionSessions).values({
      id: desiredInstructionId,
      tenantId: params.tenantId,
      workId: work.id,
      sessionId: params.sessionId ?? work.sessionId,
      userId: validUser?.id ?? null,
      authorityContext: params.authorityContext ?? work.authorityContext ?? {},
      instructionText: params.instruction,
      source: params.channel === "voice" ? "voice" : "typed",
    }).onConflictDoUpdate({
      target: schema.instructionSessions.id,
      set: { workId: work.id, updatedAt: new Date() },
    });

    let currentStatus = work.status;
    if (!created) {
      await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.id} = ${work.id} FOR NO KEY UPDATE`);
      const [latest] = await db.select({ maxSeq: sql<number>`coalesce(max(${schema.workEvents.seq}), 0)::int` }).from(schema.workEvents).where(eq(schema.workEvents.workId, work.id));
      const resumesFailure = work.status === "failed";
      if (resumesFailure) currentStatus = "recovery";
      await db.insert(schema.workEvents).values({
        tenantId: params.tenantId,
        workId: work.id,
        seq: (latest?.maxSeq ?? 0) + 1,
        eventType: resumesFailure ? "recovery_input_received" : "input_received",
        fromStatus: work.status,
        toStatus: resumesFailure ? "recovery" : work.status,
        payload: { workInputId: input.id, instructionId: input.instructionId, channel: params.channel },
      });
      await db.update(schema.works).set({
        ...(resumesFailure ? {
          status: "recovery" as const,
          recovery: { status: "input_received", workInputId: input.id, at: new Date().toISOString() },
        } : {}),
        ...(params.activeContext && Object.keys(params.activeContext).length > 0
          ? { activeContext: { ...jsonObject(work.activeContext), ...params.activeContext } }
          : {}),
        updatedAt: new Date(),
      }).where(eq(schema.works.id, work.id));
    }

    if (employeeThread) {
      const references = [...new Map([
        ...(Array.isArray(employeeThread.activeReferences) ? employeeThread.activeReferences as Record<string, unknown>[] : []),
        ...intakeEntities,
      ].map(ref => [JSON.stringify(ref), ref])).values()];
      await db.update(schema.employeeConversationThreads).set({
        activeWorkId: work.id,
        activeReferences: references,
        revision: sql`${schema.employeeConversationThreads.revision}+1`,
        lastActivityAt: new Date(),
        updatedAt: new Date(),
      }).where(and(eq(schema.employeeConversationThreads.id, employeeThread.id),
        eq(schema.employeeConversationThreads.ownerEmployeeId, params.userId!),
        eq(schema.employeeConversationThreads.tenantId, params.tenantId)));
    }
    return { workId: work.id, workInputId: input.id, instructionId: input.instructionId, created, duplicate: false, status: currentStatus, finalOutcome: work.finalOutcome };
  }, requesterId);
}

/** Freeze the tenant-validated interaction context on the already-claimed input.
 * Intake must claim Work before resolving references, so it cannot safely store
 * browser context in receiveWork. Once validated, this is a write-once field:
 * retries may repeat the same snapshot but may never replace its provenance. */
export async function attachValidatedWorkInputContext(params: {
  tenantId: string;
  workId: string;
  workInputId: string;
  context: unknown;
}): Promise<void> {
  const snapshot = boundedProvenance(params.context);
  if (!snapshot) throw new Error("Validated Work input context must be an object");
  const hash = provenanceHash(snapshot);
  const capturedAt = provenanceCapturedAt(snapshot);
  await withTenant(params.tenantId, async (db) => {
    const [attached] = await db.update(schema.workInputs).set({
      contextSnapshot: snapshot,
      contextSnapshotHash: hash,
      contextCapturedAt: capturedAt,
    }).where(and(
      eq(schema.workInputs.tenantId, params.tenantId),
      eq(schema.workInputs.workId, params.workId),
      eq(schema.workInputs.id, params.workInputId),
      isNull(schema.workInputs.contextSnapshot),
      isNull(schema.workInputs.contextSnapshotHash),
    )).returning({ id: schema.workInputs.id });
    if (attached) return;
    const [existing] = await db.select({
      contextSnapshot: schema.workInputs.contextSnapshot,
      contextSnapshotHash: schema.workInputs.contextSnapshotHash,
      contextCapturedAt: schema.workInputs.contextCapturedAt,
    }).from(schema.workInputs).where(and(
      eq(schema.workInputs.tenantId, params.tenantId),
      eq(schema.workInputs.workId, params.workId),
      eq(schema.workInputs.id, params.workInputId),
    )).limit(1);
    if (!existing) throw new Error("Work input not found");
    if (!existing.contextSnapshotHash || !existing.contextCapturedAt || canonicalJson(existing.contextSnapshot) !== canonicalJson(snapshot)) {
      throw new Error("Work input context is already bound to different provenance");
    }
  });
}

/** Transfer responsibility for an existing Work without replacing its objective,
 * inputs, causal history, active context, or durable children. The current owner is
 * the only employee who may hand it off; the row lock and optional expected owner
 * make two concurrent handoffs deterministic. The target's fresh authority snapshot
 * is persisted so a restarted objective worker continues as that employee. */
export async function handoffWork(params: HandoffWorkParams): Promise<HandoffWorkResult> {
  return withTenant(params.tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.id}=${params.workId} AND ${schema.works.tenantId}=${params.tenantId} FOR NO KEY UPDATE`);
    const [work] = await db.select().from(schema.works).where(and(
      eq(schema.works.tenantId, params.tenantId),
      eq(schema.works.id, params.workId),
    )).limit(1);
    if (!work) throw new Error("Work not found");

    const employeeIds = [...new Set([params.actorId, params.targetEmployeeId])];
    const employees = await db.select({ id: schema.users.id, status: schema.users.status }).from(schema.users).where(and(
      eq(schema.users.tenantId, params.tenantId),
      inArray(schema.users.id, employeeIds),
    ));
    const actor = employees.find((employee) => employee.id === params.actorId);
    const target = employees.find((employee) => employee.id === params.targetEmployeeId);
    if (!actor || actor.status !== "active") throw new Error("The current Work owner is not an active employee in this tenant");
    if (!target || target.status !== "active") throw new Error("The handoff target is not an active employee in this tenant");

    const previousOwnerId = work.currentOwnerId ?? work.createdBy;
    if (params.expectedOwnerId && previousOwnerId !== params.expectedOwnerId) {
      throw new Error("Work owner changed before the handoff could be applied");
    }
    if (previousOwnerId !== params.actorId) throw new Error("Only the current Work owner may hand off responsibility");
    if (previousOwnerId === params.targetEmployeeId) {
      return { workId: work.id, previousOwnerId, currentOwnerId: params.targetEmployeeId, eventSequence: null, duplicate: true };
    }

    const [latest] = await db.select({ maxSeq: sql<number>`coalesce(max(${schema.workEvents.seq}), 0)::int` })
      .from(schema.workEvents).where(eq(schema.workEvents.workId, work.id));
    const eventSequence = (latest?.maxSeq ?? 0) + 1;
    await db.update(schema.works).set({
      currentOwnerId: params.targetEmployeeId,
      assignedTo: params.targetEmployeeId,
      authorityContext: params.authorityContext,
      updatedAt: new Date(),
    }).where(and(eq(schema.works.tenantId, params.tenantId), eq(schema.works.id, work.id)));
    await attachWorkEntityTx(db, {
      tenantId: params.tenantId,
      workId: work.id,
      entity: { entityType: "user", entityId: params.targetEmployeeId, relationship: "target", source: "work_handoff" },
    });
    await db.insert(schema.workEvents).values({
      tenantId: params.tenantId,
      workId: work.id,
      seq: eventSequence,
      eventType: WORK_HANDOFF_EVENT_TYPE,
      fromStatus: work.status,
      toStatus: work.status,
      payload: {
        fromEmployeeId: previousOwnerId,
        toEmployeeId: params.targetEmployeeId,
        actorId: params.actorId,
        note: params.note ?? null,
        priorAuthorityRevision: jsonObject(work.authorityContext).revision ?? null,
        authorityRevision: params.authorityContext.revision ?? null,
        authorityRoles: params.authorityContext.roles ?? [],
      },
    });
    return { workId: work.id, previousOwnerId, currentOwnerId: params.targetEmployeeId, eventSequence, duplicate: false };
  });
}

export interface TransitionWorkPatch {
  finalOutcome?: unknown;
  failure?: unknown;
  recovery?: unknown;
  activeContext?: Record<string, unknown>;
  executionModel?: "query" | "atomic_effect" | "objective";
  /** Optional optimistic fence for failures that may only claim a received Work. */
  expectedStatus?: WorkStatus;
  /** Reconciliation may commit only against the lifecycle it observed. */
  expectedEventSequence?: number;
  /** Optimistic generation fence for instruction-owned transitions. */
  expectedWorkInputId?: string;
  /** Exact retry identity for instruction writes made after a recovery claim. */
  expectedRecoveryAttemptKey?: string;
  /** Standing X1 revisions are verified against actual compiler owner lineage. */
  institutionCompilerRequestId?: string;
}

/** A versioned owner adapter for a checked child of the same standing Work
 * instruction. No caller boolean, producer receipt or fresh budget authorizes it. */
export async function assertInstitutionPlanContinuationTx(db: Db, params: {
  tenantId: string; workId: string; workInputId: string; compilerRequestId: string;
  priorPlanRevisionId: string;
}): Promise<{ compilerRequestId: string; parentRequestId: string; episodeId: string; priorProgramId: string }> {
  await db.execute(sql`SELECT finnor_os.x1_lock_source_authority(${params.workId}::uuid,
    ARRAY(SELECT jsonb_array_elements_text(q.grant_ids)::uuid FROM finnor_os.x1_compiler_requests q
      WHERE q.tenant_id=${params.tenantId}::uuid AND q.work_id=${params.workId}::uuid
        AND q.id=${params.compilerRequestId}::uuid))`);
  await db.execute(sql`SELECT finnor_os.x1_assert_source_scopes(${params.workId}::uuid,
    q.input_manifest->'current'->'sourceScopes',ARRAY(SELECT jsonb_array_elements_text(q.grant_ids)::uuid))
    FROM finnor_os.x1_compiler_requests q WHERE q.tenant_id=${params.tenantId}::uuid
      AND q.work_id=${params.workId}::uuid AND q.id=${params.compilerRequestId}::uuid`);
  await db.execute(sql`SELECT finnor_os.x1_assert_responsible_principals(${params.workId}::uuid,
    q.input_manifest->'current'->'responsiblePrincipals') FROM finnor_os.x1_compiler_requests q
    WHERE q.tenant_id=${params.tenantId}::uuid AND q.work_id=${params.workId}::uuid AND q.id=${params.compilerRequestId}::uuid`);
  const result=await db.execute(sql`SELECT q.id::text compiler_request_id,parent.id::text parent_request_id,
      q.episode_id::text episode_id,p.id::text prior_program_id
    FROM finnor_os.x1_compiler_requests q
    JOIN finnor_os.x1_compiler_requests parent ON parent.tenant_id=q.tenant_id
      AND parent.principal_id=q.principal_id AND parent.id=q.parent_request_id
      AND parent.episode_id=q.episode_id AND parent.work_id=q.work_id AND parent.work_input_id=q.work_input_id
    JOIN finnor_os.x1_compiler_episodes e ON e.tenant_id=q.tenant_id AND e.principal_id=q.principal_id
      AND e.id=q.episode_id AND e.work_id=q.work_id
    JOIN finnor_os.x1_mapping_admissions a ON a.tenant_id=q.tenant_id AND a.principal_id=q.principal_id
      AND a.id=q.admission_id AND a.work_id=q.work_id
    JOIN finnor_os.x1_checked_artifacts checked ON checked.tenant_id=q.tenant_id AND checked.principal_id=q.principal_id
      AND checked.admission_id=a.id AND checked.work_id=q.work_id
      AND checked.check_result->>'inputDigest'=a.original_digest AND checked.candidate_digest=a.candidate_digest
      AND checked.check_result->>'checkerRevision'=a.checker_digest
    JOIN finnor_os.authority_states rights ON rights.tenant_id=q.tenant_id
      AND rights.revision::text=q.input_manifest->'current'->>'rightsRevision'
    JOIN finnor_os.x1_work_mandates m ON m.tenant_id=q.tenant_id AND m.principal_id=q.principal_id
      AND m.work_id=q.work_id AND m.institution_id=e.institution_id AND m.revoked_at IS NULL
      AND m.valid_from<=clock_timestamp() AND m.expires_at>clock_timestamp()
      AND m.revision=q.input_manifest->'current'->>'mandateRevision'
    JOIN finnor_os.p1_requests p ON p.tenant_id=parent.tenant_id AND p.principal_id=parent.principal_id
      AND p.id=parent.program_id AND p.work_id=q.work_id AND p.work_input_id=q.work_input_id
      AND p.request->'institution'->>'compilerRequestId'=parent.id::text
    JOIN finnor_os.works w ON w.tenant_id=q.tenant_id AND w.id=q.work_id AND w.created_by=q.principal_id
    JOIN finnor_os.users u ON u.tenant_id=q.tenant_id AND u.id=q.principal_id AND u.status='active' AND u.role='owner'
    WHERE q.tenant_id=${params.tenantId}::uuid AND q.work_id=${params.workId}::uuid
      AND q.id=${params.compilerRequestId}::uuid AND q.work_input_id=${params.workInputId}::uuid
      AND p.plan_revision_id=${params.priorPlanRevisionId}::uuid
      AND q.status IN('RUNNING','WAITING','PARTIAL') AND q.programme_digest IS NOT NULL AND q.intent_digest IS NOT NULL
      AND parent.revision+1=q.revision AND parent.status<>'CANCELLED'
      AND e.parent_reservation IS NOT NULL AND e.parent_demand IS NOT NULL
      AND e.wall_deadline>clock_timestamp() AND e.original_deadline>clock_timestamp()
      AND w.status NOT IN('cancelled','failed','blocked')
      AND q.id=(SELECT n.id FROM finnor_os.x1_compiler_requests n
        WHERE n.tenant_id=q.tenant_id AND n.principal_id=q.principal_id AND n.work_id=q.work_id ORDER BY n.revision DESC LIMIT 1)
      AND q.work_input_id=finnor_os.current_work_input_id(q.tenant_id,q.work_id)
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(q.grant_ids) AS ids(grant_id)
        WHERE NOT EXISTS(SELECT 1 FROM finnor_os.x1_source_grants g
          WHERE g.tenant_id=q.tenant_id AND g.principal_id=q.principal_id AND g.work_id=q.work_id
            AND g.id=ids.grant_id::uuid
            AND g.revision=q.input_manifest->'current'->'sourceRevisions'->>g.source_id
            AND NOT EXISTS(SELECT 1 FROM finnor_os.x1_source_grants n WHERE n.tenant_id=g.tenant_id
              AND n.principal_id=g.principal_id AND n.work_id=g.work_id AND n.source_id=g.source_id AND n.version>g.version)))
    FOR SHARE OF q,parent,e,checked,p,u,rights`);
  if(result.rows.length!==1)throw new Error('X1_NATIVE_CHECKED_COMPILER_CONTINUATION_REQUIRED');
  const row=result.rows[0]!;
  return {compilerRequestId:String(row.compiler_request_id),parentRequestId:String(row.parent_request_id),
    episodeId:String(row.episode_id),priorProgramId:String(row.prior_program_id)};
}

/** Transaction-scoped Work transition for callers that must commit lifecycle truth
 * together with another required durable write, such as the job that delivers it. */
export async function transitionWorkTx(
  db: Db,
  tenantId: string,
  workId: string,
  toStatus: WorkStatus,
  eventType: string,
  payload: Record<string, unknown> = {},
  patch: TransitionWorkPatch = {},
): Promise<void> {
  await lockTenantMaterialCutTx(db, tenantId);
  // Work identity is immutable here. Serialize status/event writers without
  // blocking foreign-key KEY SHARE locks held by concurrent evidence appends.
  // FOR UPDATE created a Work -> ObjectiveStep -> Work cycle under real workers.
  await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.id} = ${workId} AND ${schema.works.tenantId} = ${tenantId} FOR NO KEY UPDATE`);
  const [work] = await db.select().from(schema.works).where(and(eq(schema.works.id, workId), eq(schema.works.tenantId, tenantId))).limit(1);
  if (!work) throw new Error("Work not found");
  if (patch.expectedStatus && work.status !== patch.expectedStatus) {
    throw new WorkTransitionConflictError(`Work ${workId} is ${work.status}; expected ${patch.expectedStatus}`);
  }
  if (patch.expectedRecoveryAttemptKey !== undefined && jsonObject(work.recovery).attemptKey !== patch.expectedRecoveryAttemptKey) {
    throw new WorkTransitionConflictError(`Recovery ${patch.expectedRecoveryAttemptKey} no longer holds Work ${workId}`);
  }
  if (patch.expectedWorkInputId) {
    const [latestInput] = await db.select({ id: schema.workInputs.id })
      .from(schema.workInputs)
      .where(currentWorkInputMatch(tenantId, workId));
    if (latestInput?.id !== patch.expectedWorkInputId) {
      throw new WorkTransitionConflictError(`Work input ${patch.expectedWorkInputId} is no longer active`);
    }
  }
  if ((work.status === "completed" || work.status === "cancelled") && toStatus !== work.status) {
    const [latestEvent] = await db.select({ eventType: schema.workEvents.eventType, payload: schema.workEvents.payload })
      .from(schema.workEvents)
      .where(and(
        eq(schema.workEvents.tenantId, tenantId), eq(schema.workEvents.workId, workId),
        notInArray(schema.workEvents.eventType, [WORK_HANDOFF_EVENT_TYPE, "instruction_route_accepted"]),
      ))
      .orderBy(desc(schema.workEvents.seq))
      .limit(1);
    const eventInputId = jsonObject(latestEvent?.payload).workInputId;
    const explicitlyContinued = patch.expectedWorkInputId
      && (latestEvent?.eventType === "input_received" || latestEvent?.eventType === "recovery_input_received")
      && eventInputId === patch.expectedWorkInputId;
    const standingContinuation=work.status==='completed'&&toStatus==='executing'
      &&eventType==='institution_programme_continued'&&patch.expectedWorkInputId&&patch.institutionCompilerRequestId;
    if(standingContinuation){
      const [priorPlan]=await db.select({id:schema.workPlanRevisions.id}).from(schema.workPlanRevisions)
        .where(and(eq(schema.workPlanRevisions.tenantId,tenantId),eq(schema.workPlanRevisions.workId,workId)))
        .orderBy(desc(schema.workPlanRevisions.revision)).limit(1);
      if(!priorPlan)throw new WorkTransitionConflictError('Standing programme continuation has no prior native plan');
      await assertInstitutionPlanContinuationTx(db,{tenantId,workId,workInputId:patch.expectedWorkInputId!,
        compilerRequestId:patch.institutionCompilerRequestId!,priorPlanRevisionId:priorPlan.id});
    }
    if (!explicitlyContinued&&!standingContinuation) {
      throw new WorkTransitionConflictError(`Terminal Work ${workId} cannot transition from ${work.status} to ${toStatus} without a newer active input`);
    }
  }
  if (work.status === "failed" && !["failed", "recovery", "cancelled"].includes(toStatus)) {
    throw new WorkTransitionConflictError(`Failed Work ${workId} must enter explicit recovery before transitioning to ${toStatus}`);
  }
  const [latest] = await db.select({ maxSeq: sql<number>`coalesce(max(${schema.workEvents.seq}), 0)::int` }).from(schema.workEvents).where(eq(schema.workEvents.workId, workId));
  const eventSequence = latest?.maxSeq ?? 0;
  if (patch.expectedEventSequence !== undefined && patch.expectedEventSequence !== eventSequence) {
    throw new WorkTransitionConflictError(`Work ${workId} lifecycle changed after event ${patch.expectedEventSequence}`);
  }
  await db.update(schema.works).set({
    status: toStatus,
    updatedAt: new Date(),
    ...(patch.finalOutcome !== undefined ? { finalOutcome: patch.finalOutcome as object } : {}),
    ...(patch.failure !== undefined ? { failure: patch.failure as object } : {}),
    ...(patch.recovery !== undefined ? { recovery: patch.recovery as object } : {}),
    ...(patch.activeContext ? { activeContext: { ...jsonObject(work.activeContext), ...patch.activeContext } } : {}),
    ...(patch.executionModel ? { executionModel: patch.executionModel } : {}),
  }).where(eq(schema.works.id, workId));
  await db.insert(schema.workEvents).values({
    tenantId,
    workId,
    seq: eventSequence + 1,
    eventType,
    fromStatus: work.status,
    toStatus,
    payload,
  });
}

export async function transitionWork(
  tenantId: string,
  workId: string,
  toStatus: WorkStatus,
  eventType: string,
  payload: Record<string, unknown> = {},
  patch: TransitionWorkPatch = {},
): Promise<void> {
  await withTenant(tenantId, (db) => transitionWorkTx(db, tenantId, workId, toStatus, eventType, payload, patch));
}

export async function recordWorkInputRoute(params: {
  tenantId: string;
  workId: string;
  workInputId: string;
  status: WorkStatus;
  decision: Record<string, unknown>;
}): Promise<void> {
  await transitionWork(params.tenantId, params.workId, params.status, "instruction_route_accepted", {
    workInputId: params.workInputId, decision: params.decision,
  }, { expectedStatus: params.status, expectedWorkInputId: params.workInputId });
}

/** First private reply wins. HTTP presentation is not a durable financial
 * envelope replacement: compare its complete canonical query, never UPDATE. */
export async function recordWorkResponse(
  scope: { tenantId: string; workId: string; workInputId: string; userId?: string },
  response: Record<string, unknown>,
): Promise<void> {
  const userId = isUuid(scope.userId) ? scope.userId : undefined;
  // Compare the wire representation JSONB actually stores (including Date and
  // other toJSON values), not the in-memory object graph from a canonical read.
  const wireResponse = JSON.parse(JSON.stringify(response)) as Record<string, unknown>;
  await withTenant(scope.tenantId, async (db) => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`economic-input:${scope.tenantId}:${scope.workInputId}`}, 0))`);
    const [input] = await db.select().from(schema.workInputs).where(and(
      eq(schema.workInputs.tenantId, scope.tenantId), eq(schema.workInputs.workId, scope.workId), eq(schema.workInputs.id, scope.workInputId),
    )).limit(1);
    if (!input || input.createdBy !== (userId ?? null)) throw new ExactWorkIntakeConflict();
    await db.insert(schema.workInputResponses).values({ tenantId: scope.tenantId, workInputId: input.id, replyKey: "input", response: wireResponse }).onConflictDoNothing();
    const [stored] = await db.select({ response: schema.workInputResponses.response }).from(schema.workInputResponses).where(and(
      eq(schema.workInputResponses.tenantId, scope.tenantId), eq(schema.workInputResponses.workInputId, input.id),
      eq(schema.workInputResponses.replyKey, "input"),
    )).limit(1);
    if (!stored) throw new ExactWorkIntakeConflict();
    if (canonicalJson(stored.response) === canonicalJson(wireResponse)) return;
    const original = EconomicReadReplySchema.safeParse(stored.response), query = storedEconomicQuery(wireResponse);
    if (original.success && query && canonicalJson(original.data.query) === canonicalJson(query)
        && !original.data.objective && wireResponse.workId === scope.workId
        && wireResponse.workInputId === input.id && wireResponse.instructionId === input.instructionId) {
      // The identical immutable canonical query already owns the input. The
      // caller can emit its answer/headers/duplicate flag without persisting them.
      return;
    }
    throw new ExactWorkIntakeConflict();
  }, userId);
}

/** Authenticated original-input custody. Neither a Work ID nor supplied IDs are
 * permission to see a different employee's response. No shared outcome fallback. */
export async function readWorkInputResponse(scope: {
  tenantId: string; workId: string; workInputId: string; userId: string;
  objectiveStepId?: string;
  objectiveClaim?: ObjectiveEconomicReadClaim;
}) {
  if (!isUuid(scope.userId)) throw new ExactWorkIntakeConflict();
  return withTenantTransaction(scope.tenantId, { userId: scope.userId, readOnly: true }, async (db) => {
    const [input] = await db.select().from(schema.workInputs).where(and(
      eq(schema.workInputs.tenantId, scope.tenantId), eq(schema.workInputs.workId, scope.workId), eq(schema.workInputs.id, scope.workInputId),
    )).limit(1);
    if (!input || input.createdBy !== scope.userId) throw new ExactWorkIntakeConflict();
    const origin = scope.objectiveStepId
      ? await objectiveEconomicReadOriginTx(db, scope, scope.objectiveStepId, scope.objectiveClaim)
      : null;
    if (!scope.objectiveStepId && scope.objectiveClaim) throw new ExactWorkIntakeConflict();
    const [stored] = await db.select({ response: schema.workInputResponses.response }).from(schema.workInputResponses).where(and(
      eq(schema.workInputResponses.tenantId, scope.tenantId), eq(schema.workInputResponses.workInputId, input.id),
      eq(schema.workInputResponses.replyKey, economicReadReplyKey(scope.objectiveStepId)),
    )).limit(1);
    const queryExecutions = await db.select().from(schema.workQueryExecutions).where(and(
      eq(schema.workQueryExecutions.tenantId, scope.tenantId), eq(schema.workQueryExecutions.workId, scope.workId),
      eq(schema.workQueryExecutions.workInputId, input.id),
      scope.objectiveStepId ? eq(schema.workQueryExecutions.objectiveStepId, scope.objectiveStepId) : isNull(schema.workQueryExecutions.objectiveStepId),
      inArray(schema.workQueryExecutions.intent, ["company_revenue", "stock_quote"]),
    )).limit(2);
    return { input, response: stored?.response ?? null, queryExecutions, origin };
  });
}

const WORK_RECOVERY_CLAIM_TTL_MS = 15 * 60_000;

/** A recovery request must never reveal or mutate another employee's Work. */
export class WorkRecoveryAuthorizationError extends Error {
  constructor() {
    super("Work recovery is not available to this employee");
    this.name = "WorkRecoveryAuthorizationError";
  }
}

/** Atomically leases failed Work for one recovery request and returns the exact input
 * that lease owns. Distinct HTTP idempotency keys therefore cannot both reach the
 * planner. A process that dies before orchestration advances the Work can be taken
 * over only after the bounded lease expires. */
export async function claimWorkRecovery(params: {
  tenantId: string;
  workId: string;
  attemptKey: string;
  requestedBy: string;
  expectedWorkInputId?: string | null;
}): Promise<{
  claimed: boolean;
  activeAttemptKey: string;
  status: "claimed" | "planning" | "succeeded" | "failed" | "timed_out";
  input: RoutedWorkInput | null;
}> {
  return withTenant(params.tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.id}=${params.workId} AND ${schema.works.tenantId}=${params.tenantId} FOR NO KEY UPDATE`);
    const [work] = await db.select().from(schema.works).where(and(
      eq(schema.works.id, params.workId),
      eq(schema.works.tenantId, params.tenantId),
    )).limit(1);
    if (!work) throw new Error("Work not found");

    // Recheck the current Work owner under the Work row lock. A prior HTTP read,
    // possession of a Work ID, or possession of an idempotency key is not authority.
    // Fail closed for unowned Work: service recovery must use a separate governed
    // service-principal path, never an employee-facing retry endpoint.
    if ((work.currentOwnerId ?? work.createdBy) !== params.requestedBy) {
      throw new WorkRecoveryAuthorizationError();
    }
    const [requester] = await db.select({ id: schema.users.id }).from(schema.users).where(and(
      eq(schema.users.tenantId, params.tenantId),
      eq(schema.users.id, params.requestedBy),
      eq(schema.users.status, "active"),
    )).limit(1);
    if (!requester) throw new WorkRecoveryAuthorizationError();

    const [existingAttempt] = await db.select({ attemptKey: schema.workPlannerAttempts.attemptKey, status: schema.workPlannerAttempts.status })
      .from(schema.workPlannerAttempts)
      .where(and(
        eq(schema.workPlannerAttempts.workId, params.workId),
        eq(schema.workPlannerAttempts.attemptKey, params.attemptKey),
      ))
      .limit(1);
    if (existingAttempt) return { claimed: false, activeAttemptKey: existingAttempt.attemptKey, status: existingAttempt.status, input: null };

    const previousRecovery = jsonObject(work.recovery);
    const activeAttemptKey = typeof previousRecovery.attemptKey === "string" ? previousRecovery.attemptKey : "";
    const claimedAtMs = typeof previousRecovery.claimedAt === "string" ? Date.parse(previousRecovery.claimedAt) : Number.NaN;
    const stale = !Number.isFinite(claimedAtMs) || Date.now() - claimedAtMs >= WORK_RECOVERY_CLAIM_TTL_MS;
    if (work.status === "recovery" && !stale) {
      return { claimed: false, activeAttemptKey: activeAttemptKey || params.attemptKey, status: "planning", input: null };
    }
    if (work.status !== "failed" && work.status !== "recovery") {
      throw new WorkTransitionConflictError(`Work ${params.workId} is ${work.status}; only failed Work can be retried`);
    }

    const input = await readLatestRoutedWorkInput(db, params.tenantId, params.workId);
    if (!input) throw new WorkTransitionConflictError("Work has no durable input to retry");
    if (params.expectedWorkInputId !== undefined && input.id !== params.expectedWorkInputId) {
      throw new WorkTransitionConflictError("The Work input changed. Read the current Work before retrying.");
    }

    const now = new Date();
    const [latest] = await db.select({ maxSeq: sql<number>`coalesce(max(${schema.workEvents.seq}), 0)::int` })
      .from(schema.workEvents).where(eq(schema.workEvents.workId, params.workId));
    await db.update(schema.works).set({
      status: "recovery",
      recovery: {
        status: "claimed",
        requestedBy: params.requestedBy,
        attemptKey: params.attemptKey,
        claimedAt: now.toISOString(),
        ...(work.status === "recovery" ? { reclaimedFrom: activeAttemptKey || null } : {}),
      },
      updatedAt: now,
    }).where(and(eq(schema.works.id, params.workId), eq(schema.works.tenantId, params.tenantId)));
    await db.insert(schema.workEvents).values({
      tenantId: params.tenantId,
      workId: params.workId,
      seq: (latest?.maxSeq ?? 0) + 1,
      eventType: work.status === "recovery" ? "retry_claim_recovered" : "retry_requested",
      fromStatus: work.status,
      toStatus: "recovery",
      payload: { requestedBy: params.requestedBy, attemptKey: params.attemptKey, workInputId: input.id },
    });
    return { claimed: true, activeAttemptKey: params.attemptKey, status: "claimed", input };
  });
}

export async function beginWorkPlannerAttempt(params: {
  tenantId: string;
  workId: string;
  workInputId: string;
  attemptKey: string;
  /** Already assembled, tenant-scoped operating context. It is reduced to the
   * bounded immutable DecisionContextSnapshot inside this transaction. */
  decisionContext?: unknown;
}): Promise<{
  id: string;
  attempt: number;
  claimed: boolean;
  status: "planning" | "succeeded" | "failed" | "timed_out";
  decisionContextSnapshot: DecisionContextSnapshot | null;
  decisionContextHash: string | null;
}> {
  return withTenant(params.tenantId, db => beginWorkPlannerAttemptTx(db, params));
}

/** Same owner boundary on an already authenticated transaction. */
export async function beginWorkPlannerAttemptTx(db: Db, params: Parameters<typeof beginWorkPlannerAttempt>[0]): ReturnType<typeof beginWorkPlannerAttempt> {
    await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.id} = ${params.workId} AND ${schema.works.tenantId} = ${params.tenantId} FOR NO KEY UPDATE`);
    const [work] = await db.select().from(schema.works).where(and(eq(schema.works.id, params.workId), eq(schema.works.tenantId, params.tenantId))).limit(1);
    if (!work) throw new Error("Work not found");
    const [existing] = await db.select().from(schema.workPlannerAttempts).where(and(eq(schema.workPlannerAttempts.workId, params.workId), eq(schema.workPlannerAttempts.attemptKey, params.attemptKey))).limit(1);
    if (existing) return {
      id: existing.id,
      attempt: existing.attempt,
      claimed: false,
      status: existing.status,
      decisionContextSnapshot: existing.decisionContextSnapshot as DecisionContextSnapshot | null,
      decisionContextHash: existing.decisionContextHash,
    };
    if (params.attemptKey.startsWith("retry:") && jsonObject(work.recovery).attemptKey !== params.attemptKey) {
      throw new WorkTransitionConflictError(`Recovery ${params.attemptKey} no longer holds Work ${params.workId}`);
    }
    const [input] = await db.select().from(schema.workInputs).where(and(eq(schema.workInputs.id, params.workInputId), eq(schema.workInputs.workId, params.workId))).limit(1);
    const snapshot = await decisionContextSnapshot(db, work, input, params.decisionContext);
    const [latest] = await db.select({ maxAttempt: sql<number>`coalesce(max(${schema.workPlannerAttempts.attempt}), 0)::int` }).from(schema.workPlannerAttempts).where(eq(schema.workPlannerAttempts.workId, params.workId));
    const [created] = await db.insert(schema.workPlannerAttempts).values({
      tenantId: params.tenantId,
      workId: params.workId,
      workInputId: params.workInputId,
      attempt: (latest?.maxAttempt ?? 0) + 1,
      attemptKey: params.attemptKey,
      status: "planning",
      decisionContextSnapshot: snapshot,
      decisionContextHash: provenanceHash(snapshot),
      decisionContextCapturedAt: new Date(snapshot.capturedAt),
    }).returning();
    return {
      id: created!.id,
      attempt: created!.attempt,
      claimed: true,
      status: created!.status,
      decisionContextSnapshot: snapshot,
      decisionContextHash: provenanceHash(snapshot),
    };
}

export async function finishWorkPlannerAttempt(params: {
  tenantId: string;
  attemptId: string;
  status: "succeeded" | "failed" | "timed_out";
  plannerResult?: Record<string, unknown>;
  failure?: Record<string, unknown>;
}): Promise<void> {
  await withTenant(params.tenantId, db => finishWorkPlannerAttemptTx(db, params));
}

export async function finishWorkPlannerAttemptTx(db: Db, params: Parameters<typeof finishWorkPlannerAttempt>[0]): Promise<void> {
  await db.update(schema.workPlannerAttempts).set({
    status: params.status,
    plannerResult: params.plannerResult ?? null,
    failure: params.failure ?? null,
    completedAt: new Date(),
  }).where(and(eq(schema.workPlannerAttempts.id, params.attemptId), eq(schema.workPlannerAttempts.tenantId, params.tenantId)));
}

export interface PersistSelectedWorkPlanParams {
  tenantId: string;
  workId: string;
  workInputId: string;
  plannerAttemptId: string;
  objectiveLoopId?: string | null;
  parentRevisionId?: string | null;
  reason: "initial" | "observation" | "failure" | "stale" | "timeout" | "redirect";
  goalSpec: object;
  constraintSet: object;
  planningSnapshot: object;
  candidatePlans: unknown[];
  compilationResult: object;
  planGraph: object;
  score: object;
  semanticHash: string;
  compilerVersion?: string;
  institutionCompilerRequestId?: string;
}

type PlanNodeProjection = { id: string; semanticHash: string; kind: string };

function persistedPlanNodes(value: unknown): PlanNodeProjection[] {
  const nodes = jsonObject(value).nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.flatMap((value) => {
    const node = jsonObject(value);
    return typeof node.id === "string" && typeof node.semanticHash === "string" && typeof node.kind === "string"
      ? [{ id: node.id, semanticHash: node.semanticHash, kind: node.kind }]
      : [];
  }).sort((left, right) => left.semanticHash.localeCompare(right.semanticHash) || left.id.localeCompare(right.id));
}

async function planRevisionTransition(
  db: Db,
  params: PersistSelectedWorkPlanParams,
  parent: typeof schema.workPlanRevisions.$inferSelect | undefined,
): Promise<Record<string, unknown>> {
  const currentNodes = persistedPlanNodes(params.planGraph);
  if (!parent) {
    const body = {
      version: 1,
      parentRevisionId: null,
      cause: params.reason,
      worldSnapshot: { from: null, to: String(jsonObject(params.planningSnapshot).semanticHash ?? "") },
      preservedCompletedNodes: [],
      preservedNodes: [],
      invalidatedNodes: [],
      supersededPendingNodes: [],
      newNodes: currentNodes.map((node) => ({ nodeId: node.id, semanticHash: node.semanticHash, kind: node.kind })),
    };
    return { ...body, transitionHash: `sha256:${provenanceHash(body)}` };
  }
  const parentNodes = persistedPlanNodes(parent.planGraph);
  const parentBySemantic = new Map(parentNodes.map((node) => [node.semanticHash, node]));
  const currentBySemantic = new Map(currentNodes.map((node) => [node.semanticHash, node]));
  const completedSteps = await db.select({
    planNodeId: schema.workObjectiveSteps.planNodeId,
    iterationOutcome: schema.workObjectiveSteps.iterationOutcome,
    failure: schema.workObjectiveSteps.failure,
    completedAt: schema.workObjectiveSteps.completedAt,
    verificationResult: schema.workObjectiveSteps.verificationResult,
    successVerification: schema.workObjectiveSteps.successVerification,
  }).from(schema.workObjectiveSteps).where(and(
    eq(schema.workObjectiveSteps.tenantId, params.tenantId),
    eq(schema.workObjectiveSteps.workId, params.workId),
    eq(schema.workObjectiveSteps.planRevisionId, parent.id),
    sql`${schema.workObjectiveSteps.completedAt} IS NOT NULL`,
  ));
  const safelyCompleted = new Set(completedSteps.filter((step) => {
    const verification = jsonObject(step.verificationResult ?? step.successVerification);
    return verification.state === "verified"
      || (["continue", "completed"].includes(step.iterationOutcome ?? "") && Object.keys(jsonObject(step.failure)).length === 0);
  }).map((step) => step.planNodeId).filter((id): id is string => Boolean(id)));
  const preservedNodes = currentNodes.flatMap((node) => {
    const previous = parentBySemantic.get(node.semanticHash);
    return previous ? [{ parentNodeId: previous.id, nodeId: node.id, semanticHash: node.semanticHash, kind: node.kind }] : [];
  });
  const body = {
    version: 1,
    parentRevisionId: parent.id,
    cause: params.reason,
    worldSnapshot: { from: parent.worldSnapshotHash, to: String(jsonObject(params.planningSnapshot).semanticHash ?? "") },
    preservedCompletedNodes: preservedNodes.filter((node) => safelyCompleted.has(node.parentNodeId)),
    preservedNodes,
    invalidatedNodes: parentNodes.filter((node) => !currentBySemantic.has(node.semanticHash)).map((node) => ({ nodeId: node.id, semanticHash: node.semanticHash, kind: node.kind })),
    supersededPendingNodes: parentNodes.filter((node) => !safelyCompleted.has(node.id)).map((node) => ({ nodeId: node.id, semanticHash: node.semanticHash, kind: node.kind })),
    newNodes: currentNodes.filter((node) => !parentBySemantic.has(node.semanticHash)).map((node) => ({ nodeId: node.id, semanticHash: node.semanticHash, kind: node.kind })),
  };
  return { ...body, transitionHash: `sha256:${provenanceHash(body)}` };
}

/** Atomically selects one immutable graph. A competing planner may replay the same
 * semantic selection, but it cannot create a second active revision. Replanning
 * must name and supersede the exact current parent. */
export async function persistSelectedWorkPlan(params: PersistSelectedWorkPlanParams): Promise<typeof schema.workPlanRevisions.$inferSelect> {
  return withTenant(params.tenantId, db => persistSelectedWorkPlanTx(db, params));
}

/** Same owner boundary on an already authenticated transaction. */
export async function persistSelectedWorkPlanTx(db: Db, params: Parameters<typeof persistSelectedWorkPlan>[0]): ReturnType<typeof persistSelectedWorkPlan> {
    await lockTenantMaterialCutTx(db, params.tenantId);
    // The Work identity is immutable. Serialize competing plan writers while
    // permitting specialist-finalization foreign-key KEY SHARE checks. A full
    // UPDATE lock here can deadlock with the Plan's assignment fencing trigger.
    await db.execute(sql`SELECT id FROM ${schema.works} WHERE ${schema.works.id}=${params.workId} AND ${schema.works.tenantId}=${params.tenantId} FOR NO KEY UPDATE`);
    const [attempt] = await db.select().from(schema.workPlannerAttempts).where(and(
      eq(schema.workPlannerAttempts.tenantId, params.tenantId),
      eq(schema.workPlannerAttempts.id, params.plannerAttemptId),
      eq(schema.workPlannerAttempts.workId, params.workId),
    )).limit(1);
    if (!attempt || attempt.workInputId !== params.workInputId) throw new Error("Planner attempt does not belong to this exact Work/Input");
    const [semanticReplay] = await db.select().from(schema.workPlanRevisions).where(and(
      eq(schema.workPlanRevisions.tenantId, params.tenantId),
      eq(schema.workPlanRevisions.workId, params.workId),
      eq(schema.workPlanRevisions.semanticHash, params.semanticHash),
    )).limit(1);
    if (semanticReplay) {
      if (semanticReplay.status !== "active") throw new Error("A historical PlanRevision cannot be re-selected as current");
      await db.update(schema.workPlannerAttempts).set({
        goalSpec: boundedJson(params.goalSpec, 131_072) as object,
        constraintSet: boundedJson(params.constraintSet, 131_072) as object,
        planningSnapshot: boundedJson(params.planningSnapshot, 262_144) as object,
        candidatePlans: boundedJson(params.candidatePlans, 262_144) as object,
        compilationResult: boundedJson(params.compilationResult, 262_144) as object,
        selectedPlanRevisionId: semanticReplay.id,
      }).where(and(eq(schema.workPlannerAttempts.tenantId, params.tenantId), eq(schema.workPlannerAttempts.id, params.plannerAttemptId)));
      return semanticReplay;
    }
    const [active] = await db.select().from(schema.workPlanRevisions).where(and(
      eq(schema.workPlanRevisions.tenantId, params.tenantId),
      eq(schema.workPlanRevisions.workId, params.workId),
      eq(schema.workPlanRevisions.status, "active"),
    )).limit(1);
    const parentId = params.parentRevisionId ?? null;
    let transitionParent = active;
    if (active && active.id !== parentId) throw new Error("A different active PlanRevision already owns this Work");
    if (!active && parentId) {
      const [historicalParent] = await db.select().from(schema.workPlanRevisions).where(and(
        eq(schema.workPlanRevisions.tenantId, params.tenantId),
        eq(schema.workPlanRevisions.workId, params.workId),
        eq(schema.workPlanRevisions.id, parentId),
      )).limit(1);
      const [latestHistorical] = await db.select({ id: schema.workPlanRevisions.id }).from(schema.workPlanRevisions).where(and(
        eq(schema.workPlanRevisions.tenantId, params.tenantId),
        eq(schema.workPlanRevisions.workId, params.workId),
      )).orderBy(desc(schema.workPlanRevisions.revision)).limit(1);
      if (!historicalParent || latestHistorical?.id !== historicalParent.id) {
        throw new Error("Replanning parent is not the latest historical PlanRevision");
      }
      if (historicalParent.status === "completed") {
        // Completed evidence stays immutable. Only a fresh, current native intake
        // can extend it; replaying an old input cannot reactivate its authority.
        const [currentInput] = await db.select().from(schema.workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
        const [intakeEvent] = await db.select({ id: schema.workEvents.id }).from(schema.workEvents).where(and(
          eq(schema.workEvents.tenantId, params.tenantId),
          eq(schema.workEvents.workId, params.workId),
          sql`${schema.workEvents.eventType} IN ('input_received','recovery_input_received')`,
          sql`${schema.workEvents.payload}->>'workInputId' = ${params.workInputId}`,
        )).limit(1);
        if(params.institutionCompilerRequestId&&currentInput?.id===params.workInputId
          &&currentInput.id===historicalParent.workInputId){
          await assertInstitutionPlanContinuationTx(db,{tenantId:params.tenantId,workId:params.workId,
            workInputId:params.workInputId,compilerRequestId:params.institutionCompilerRequestId,
            priorPlanRevisionId:historicalParent.id});
        }else if (!currentInput || currentInput.id !== params.workInputId
          || currentInput.id === historicalParent.workInputId || !intakeEvent) {
          throw new Error("Completed PlanRevision continuation requires a new current native Work input");
        }
      } else if (!["superseded", "blocked", "failed"].includes(historicalParent.status)) {
        throw new Error("Replanning parent is not a resumable historical PlanRevision");
      }
      transitionParent = historicalParent;
    }
    if (active) {
      await db.update(schema.workPlanRevisions).set({ status: "superseded" }).where(and(
        eq(schema.workPlanRevisions.tenantId, params.tenantId),
        eq(schema.workPlanRevisions.id, active.id),
        eq(schema.workPlanRevisions.status, "active"),
      ));
      // Plan replacement fences both physical ownership (the P7 status trigger)
      // and the exact logical attempts. Historical successful/verified attempts
      // remain immutable evidence; only unfinished attempts are retired.
      await db.update(schema.workObjectiveSteps).set({
        phase: "finished",
        executionState: "superseded",
        iterationOutcome: "blocked",
        decisionReason: `Logical attempt superseded by child PlanRevision selected for ${params.reason}.`,
        failure: { code: "PLAN_SUPERSEDED", planRevisionId: active.id, cause: params.reason },
        claimOwner: null,
        claimUntil: null,
        completedAt: new Date(),
      }).where(and(
        eq(schema.workObjectiveSteps.tenantId, params.tenantId),
        eq(schema.workObjectiveSteps.workId, params.workId),
        eq(schema.workObjectiveSteps.planRevisionId, active.id),
        sql`${schema.workObjectiveSteps.completedAt} IS NULL`,
      ));
    }
    const [latest] = await db.select({ revision: sql<number>`coalesce(max(${schema.workPlanRevisions.revision}),0)::int` })
      .from(schema.workPlanRevisions).where(and(eq(schema.workPlanRevisions.tenantId, params.tenantId), eq(schema.workPlanRevisions.workId, params.workId)));
    const revision = (latest?.revision ?? 0) + 1;
    if ((revision === 1) !== (parentId === null)) throw new Error("Only the first PlanRevision may omit a parent");
    const transition = await planRevisionTransition(db, params, transitionParent);
    const [created] = await db.insert(schema.workPlanRevisions).values({
      tenantId: params.tenantId,
      workId: params.workId,
      workInputId: params.workInputId,
      plannerAttemptId: params.plannerAttemptId,
      objectiveLoopId: params.objectiveLoopId ?? null,
      revision,
      parentRevisionId: parentId,
      reason: params.reason,
      status: "active",
      goalSpec: boundedJson(params.goalSpec, 131_072) as object,
      constraintSet: boundedJson(params.constraintSet, 131_072) as object,
      planningSnapshot: boundedJson(params.planningSnapshot, 262_144) as object,
      candidateSummary: boundedJson({
        candidates: jsonObject(params.compilationResult).candidates ?? [],
        selected: jsonObject(params.compilationResult).selected ?? null,
      }, 262_144) as object,
      validation: boundedJson(params.compilationResult, 262_144) as object,
      planGraph: boundedJson(params.planGraph, 262_144) as object,
      score: boundedJson(params.score, 32_768) as object,
      goalHash: String(jsonObject(params.goalSpec).semanticHash ?? ""),
      constraintHash: String(jsonObject(params.constraintSet).semanticHash ?? ""),
      worldSnapshotHash: String(jsonObject(params.planningSnapshot).semanticHash ?? ""),
      graphHash: params.semanticHash,
      semanticHash: params.semanticHash,
      compilerVersion: params.compilerVersion ?? "unknown-legacy-compiler",
      revisionTransition: boundedJson(transition, 131_072) as object,
    }).returning();
    if (!created) throw new Error("Unable to persist selected PlanRevision");
    await db.update(schema.workPlannerAttempts).set({
      goalSpec: boundedJson(params.goalSpec, 131_072) as object,
      constraintSet: boundedJson(params.constraintSet, 131_072) as object,
      planningSnapshot: boundedJson(params.planningSnapshot, 262_144) as object,
      candidatePlans: boundedJson(params.candidatePlans, 262_144) as object,
      compilationResult: boundedJson(params.compilationResult, 262_144) as object,
      selectedPlanRevisionId: created.id,
    }).where(and(eq(schema.workPlannerAttempts.tenantId, params.tenantId), eq(schema.workPlannerAttempts.id, params.plannerAttemptId)));
    return created;
}

export async function recordRejectedWorkPlan(params: Omit<PersistSelectedWorkPlanParams, "workInputId" | "planGraph" | "score" | "semanticHash" | "parentRevisionId" | "reason">): Promise<void> {
  await withTenant(params.tenantId, (db) => db.update(schema.workPlannerAttempts).set({
    goalSpec: boundedJson(params.goalSpec, 131_072) as object,
    constraintSet: boundedJson(params.constraintSet, 131_072) as object,
    planningSnapshot: boundedJson(params.planningSnapshot, 262_144) as object,
    candidatePlans: boundedJson(params.candidatePlans, 262_144) as object,
    compilationResult: boundedJson(params.compilationResult, 262_144) as object,
  }).where(and(
    eq(schema.workPlannerAttempts.tenantId, params.tenantId),
    eq(schema.workPlannerAttempts.id, params.plannerAttemptId),
    eq(schema.workPlannerAttempts.workId, params.workId),
  )));
}

export async function activeWorkPlanRevision(tenantId: string, workId: string): Promise<typeof schema.workPlanRevisions.$inferSelect | null> {
  const [row] = await withTenant(tenantId, (db) => db.select().from(schema.workPlanRevisions).where(and(
    eq(schema.workPlanRevisions.tenantId, tenantId),
    eq(schema.workPlanRevisions.workId, workId),
    eq(schema.workPlanRevisions.status, "active"),
  )).limit(1));
  return row ?? null;
}

export async function completeWorkPlanRevision(params: { tenantId: string; planRevisionId: string; completionProof: Record<string, unknown> }): Promise<boolean> {
  return withTenant(params.tenantId, (db) => completeWorkPlanRevisionTx(db, params));
}

/** Same canonical completion verifier, usable in an existing atomic owner publication. */
export async function completeWorkPlanRevisionTx(db: Db, params: { tenantId: string; planRevisionId: string; completionProof: Record<string, unknown> }): Promise<boolean> {
  if (params.completionProof.version !== 1 || params.completionProof.verified !== true) throw new Error("A verified CompletionProof is required");
    await lockTenantMaterialCutTx(db, params.tenantId);
    await db.execute(sql`SELECT id FROM ${schema.workPlanRevisions} WHERE ${schema.workPlanRevisions.id}=${params.planRevisionId} AND ${schema.workPlanRevisions.tenantId}=${params.tenantId} FOR NO KEY UPDATE`);
    const [revision] = await db.select().from(schema.workPlanRevisions).where(and(
      eq(schema.workPlanRevisions.tenantId, params.tenantId),
      eq(schema.workPlanRevisions.id, params.planRevisionId),
    )).limit(1);
    if (!revision || revision.status !== "active") return false;
    const verification = jsonObject(params.completionProof.verification);
    if (params.completionProof.finalPlanRevisionId !== revision.id || params.completionProof.planRevisionId !== revision.id
      || params.completionProof.planSemanticHash !== revision.graphHash || params.completionProof.goalSemanticHash !== revision.goalHash
      || verification.state !== "verified" || typeof params.completionProof.verifiedAt !== "string"
      || !/^sha256:[0-9a-f]{64}$/.test(String(params.completionProof.successConditionHash ?? ""))) {
      throw new Error("CompletionProof identity does not match the active PlanRevision and verified Objective result");
    }
    const rows = await db.update(schema.workPlanRevisions).set({
      status: "completed",
      completionProof: boundedJson(params.completionProof, 262_144) as object,
      completedAt: new Date(),
    }).where(and(
      eq(schema.workPlanRevisions.tenantId, params.tenantId),
      eq(schema.workPlanRevisions.id, params.planRevisionId),
      eq(schema.workPlanRevisions.status, "active"),
    )).returning({ id: schema.workPlanRevisions.id });
    return rows.length === 1;
}

async function decisionContextSnapshot(
  db: Db,
  work: typeof schema.works.$inferSelect,
  input: typeof schema.workInputs.$inferSelect | undefined,
  suppliedContext?: unknown,
): Promise<DecisionContextSnapshot> {
  const supplied = jsonObject(suppliedContext);
  const rawContext = supplied.interactionContext ?? input?.contextSnapshot ?? work.activeContext;
  const context = boundedProvenance(rawContext);
  const refs = canonicalRefsFromContext(rawContext);
  const focused = jsonObject(context?.focusedEntity);
  const selected = Array.isArray(context?.selectedEntities) ? context.selectedEntities : [];
  const excluded = Array.isArray(context?.excludedEntities) ? context.excludedEntities : [];
  const relationshipFor = (ref: CanonicalEntityRef): DecisionContextSnapshot["entities"][number]["relationship"] => {
    if (focused.entityType === ref.entityType && focused.entityId === ref.entityId) return "focused";
    if (selected.some((candidate) => {
      const row = jsonObject(candidate);
      return row.entityType === ref.entityType && row.entityId === ref.entityId;
    })) return "selected";
    if (excluded.some((candidate) => {
      const row = jsonObject(candidate);
      return row.entityType === ref.entityType && row.entityId === ref.entityId;
    })) return "excluded";
    return "referenced";
  };
  const userIds = refs.filter((ref) => ref.entityType === "user").map((ref) => ref.entityId);
  // This function runs on one transaction-bound pg client. Query it in order;
  // concurrent client.query calls are deprecated and can interleave state.
  const userRows = userIds.length > 0
    ? await db.select({ id: schema.users.id, displayName: schema.users.displayName, email: schema.users.email, status: schema.users.status }).from(schema.users).where(inArray(schema.users.id, userIds))
    : [];
  const authorityState = await db.select({ revision: schema.authorityStates.revision }).from(schema.authorityStates).where(eq(schema.authorityStates.tenantId, work.tenantId)).limit(1);
  const userById = new Map(userRows.map((row) => [row.id, row]));
  const entities = refs.slice(0, 100).map((ref) => {
    const user = ref.entityType === "user" ? userById.get(ref.entityId) : undefined;
    return {
      entityType: ref.entityType,
      entityId: ref.entityId,
      relationship: relationshipFor(ref),
      label: user?.displayName ?? user?.email ?? null,
      status: user?.status ?? null,
      occurredAt: null,
      sourceTable: user ? "users" : null,
    };
  });
  const authority = Object.keys(jsonObject(supplied.authority)).length > 0 ? jsonObject(supplied.authority) : jsonObject(work.authorityContext);
  const revision = typeof authority.revision === "number" ? authority.revision : authorityState[0]?.revision ?? null;
  const roles = Array.isArray(authority.roles) ? authority.roles.filter((role): role is string => typeof role === "string").slice(0, 20) : [];
  const capturedAt = new Date().toISOString();
  const interactionContext = context?.version === 1 ? context : null;
  const missing = [
    ...(interactionContext ? [] : ["interaction_context"]),
    ...(entities.some((entity) => entity.label === null) ? ["entity_labels"] : []),
    ...(revision === null ? ["authority_revision"] : []),
  ];
  return {
    version: 1,
    capturedAt,
    interactionContext: interactionContext as DecisionContextSnapshot["interactionContext"],
    entities,
    cohort: jsonObject(context?.cohort).executionId && typeof jsonObject(context?.cohort).executionId === "string"
      ? {
          executionId: String(jsonObject(context?.cohort).executionId),
          intent: String(jsonObject(context?.cohort).queryIntent ?? "work_list"),
          status: "succeeded",
          rowCount: Number(jsonObject(context?.cohort).count ?? 0),
          completedAt: null,
        }
      : null,
    canonicalEvidence: refs.slice(0, 100).map((ref) => ({ kind: "entity_reference", source: "work_entity_links", ref: `${work.id}:${ref.entityType}:${ref.entityId}`, asOf: capturedAt })),
    canonicalSummaries: Array.isArray(supplied.canonicalSummaries) && supplied.canonicalSummaries.length > 0
      ? supplied.canonicalSummaries.slice(0, 40).map((summary, index) => {
          const row = jsonObject(summary);
          return {
            name: typeof row.name === "string" ? row.name : `canonical_${index + 1}`,
            source: typeof row.source === "string" ? row.source : "operating_context",
            asOf: typeof row.asOf === "string" ? row.asOf : capturedAt,
            dataHash: provenanceHash(row.data ?? row),
          };
        })
      : [{ name: "work_context", source: "works.active_context", asOf: capturedAt, dataHash: provenanceHash(rawContext ?? {}) }],
    authority: { employeeId: work.currentOwnerId ?? work.createdBy, revision, roles },
    health: { status: missing.length === 0 ? "complete" : "partial", missing },
  };
}

export function currentWorkInputMatch(tenantId: string, workId: string): SQL {
  return eq(schema.workInputs.id, sql`(SELECT finnor_os.current_work_input_id(${tenantId}::uuid, ${workId}::uuid))`);
}

async function readWorkInputModelSelection(db: Db, input: typeof schema.workInputs.$inferSelect) {
  const routing = schema.workInputModelSelections;
  const [row] = await db.select({ modelSelection: routing.modelSelection }).from(routing)
    .where(and(eq(routing.tenantId, input.tenantId), eq(routing.workInputId, input.id)));
  return row?.modelSelection ?? null;
}

type RoutedWorkInput = typeof schema.workInputs.$inferSelect & {
  modelSelection: typeof schema.workInputModelSelections.$inferSelect.modelSelection | null;
  acceptedRoute: unknown;
};

async function readLatestRoutedWorkInput(db: Db, tenantId: string, workId: string): Promise<RoutedWorkInput | null> {
  const routing = schema.workInputModelSelections;
  const events = schema.workEvents;
  const [row] = await db.select({ ...getTableColumns(schema.workInputs), modelSelection: routing.modelSelection,
    acceptedRoute: sql<unknown>`(SELECT ${events.payload}->'decision' FROM ${events}
      WHERE ${events.tenantId} = ${tenantId} AND ${events.workId} = ${workId}
        AND ${events.eventType} IN ('instruction_route_accepted', 'instruction_routed')
        AND ${events.payload}->>'workInputId' = ${schema.workInputs.id}::text
        AND ${events.payload} ? 'decision'
      ORDER BY ${events.seq} ASC LIMIT 1)`,
  })
    .from(schema.workInputs)
    .leftJoin(routing, and(eq(routing.tenantId, schema.workInputs.tenantId), eq(routing.workInputId, schema.workInputs.id)))
    .where(currentWorkInputMatch(tenantId, workId));
  return row ?? null;
}

export async function latestWorkInput(tenantId: string, workId: string): Promise<typeof schema.workInputs.$inferSelect | null> {
  const [row] = await withTenant(tenantId, db => db.select().from(schema.workInputs).where(currentWorkInputMatch(tenantId, workId)));
  return row ?? null;
}

export function latestRoutedWorkInput(tenantId: string, workId: string): Promise<RoutedWorkInput | null> {
  return withTenant(tenantId, db => readLatestRoutedWorkInput(db, tenantId, workId));
}

/** Cheap tenant-scoped existence check for routes that must reconcile before
 * materializing the full Work aggregate. */
export async function workExists(tenantId: string, workId: string): Promise<boolean> {
  const [row] = await withTenant(tenantId, (db) => db.select({ id: schema.works.id }).from(schema.works).where(and(eq(schema.works.tenantId, tenantId), eq(schema.works.id, workId))).limit(1));
  return Boolean(row);
}

type WorkStatusCount = { status: string; count: number };

function workJsonRows(query: SQL, order: SQL = sql.empty()) {
  return sql`(SELECT coalesce(json_agg(work_rows${order}), '[]'::json) FROM (${query}) AS work_rows)`;
}

/** Recomputes Work from durable child records. This is called after every existing
 * executor/workflow transition, so Work never claims completion while a real run is
 * active or an approval is still outstanding. */
export async function reconcileWorkStatus(tenantId: string, workId: string): Promise<WorkStatus> {
  const snapshot = await withTenantTransaction(tenantId, { isolation: "repeatable read", readOnly: true,
    retryReadLock: "work-events" }, async (db) => {
    // PostgreSQL takes relation locks before evaluating CASE. Check the parent
    // first so terminal reads never wait on a plan before the aggregate starts
    // its own snapshot. The active query still shares this repeatable-read cut.
    const [work] = await db.select({
      status: schema.works.status,
      eventSequence: sql<number>`(SELECT coalesce(max(${schema.workEvents.seq}), 0)::int FROM ${schema.workEvents}
        WHERE ${schema.workEvents.tenantId} = ${tenantId} AND ${schema.workEvents.workId} = ${workId})`,
    }).from(schema.works).where(and(eq(schema.works.tenantId, tenantId), eq(schema.works.id, workId))).limit(1);
    if (!work) throw new Error("Work not found");
    if (isImmutableWorkStatus(work.status)) return { kind: "terminal", status: work.status } as const;

    const currentInput = db.select({ id: schema.workInputs.id }).from(schema.workInputs)
      .where(currentWorkInputMatch(tenantId, workId));
    const currentInputId = sql`(SELECT id FROM current_input)`;
    // Plan repairs may carry the original instruction ID and a newer planner input.
    const actionInput = sql<string | null>`coalesce(${schema.workPlanRevisions.workInputId},
      ${schema.workPlannerAttempts.workInputId}, ${schema.workInputs.id})`;
    const count = sql<number>`count(*)::int`.as("count");
    const actions = db.select({ status: schema.domainActions.status, count })
      .from(schema.domainActions)
      .leftJoin(schema.workPlanRevisions, and(eq(schema.workPlanRevisions.tenantId, tenantId),
        eq(schema.workPlanRevisions.workId, workId), eq(schema.workPlanRevisions.id, schema.domainActions.planRevisionId)))
      .leftJoin(schema.workPlannerAttempts, and(eq(schema.workPlannerAttempts.tenantId, tenantId),
        eq(schema.workPlannerAttempts.workId, workId), eq(schema.workPlannerAttempts.id, schema.domainActions.plannerAttemptId)))
      .leftJoin(schema.workInputs, and(eq(schema.workInputs.tenantId, tenantId),
        eq(schema.workInputs.workId, workId), eq(schema.workInputs.instructionId, schema.domainActions.instructionId)))
      .where(and(eq(schema.domainActions.tenantId, tenantId), eq(schema.domainActions.workId, workId),
        or(isNull(currentInputId), isNull(actionInput), sql`${actionInput} = ${currentInputId}`,
          notInArray(schema.domainActions.status, ["completed", "failed", "rejected", "blocked_integration_unavailable"]))))
      .groupBy(schema.domainActions.status);
    const runs = db.select({ status: schema.workflowRuns.status, count })
      .from(schema.workflowRuns)
      .where(and(eq(schema.workflowRuns.tenantId, tenantId), eq(schema.workflowRuns.workId, workId)))
      .groupBy(schema.workflowRuns.status);
    const repairs = db.select({ status: schema.planRepairs.status, count })
      .from(schema.planRepairs)
      .where(and(eq(schema.planRepairs.tenantId, tenantId), eq(schema.planRepairs.workId, workId)))
      .groupBy(schema.planRepairs.status);
    const operations = db.select({ status: schema.businessOperations.status, count })
      .from(schema.businessOperations)
      .where(and(eq(schema.businessOperations.tenantId, tenantId), eq(schema.businessOperations.workId, workId)))
      .groupBy(schema.businessOperations.status);
    const programmes = db.select({ status: schema.workProgrammeOccupations.status, count })
      .from(schema.workProgrammeOccupations)
      .where(and(eq(schema.workProgrammeOccupations.tenantId, tenantId), eq(schema.workProgrammeOccupations.workId, workId)))
      .groupBy(schema.workProgrammeOccupations.status);
    const loop = db.select({ id: schema.workObjectiveLoops.id, state: schema.workObjectiveLoops.state })
      .from(schema.workObjectiveLoops).where(and(eq(schema.workObjectiveLoops.tenantId, tenantId), eq(schema.workObjectiveLoops.workId, workId))).limit(1);
    const { rows: [row] } = await db.execute<{
      children: {
        actions: WorkStatusCount[];
        runs: WorkStatusCount[];
        repairs: WorkStatusCount[];
        operations: WorkStatusCount[];
        programmes: WorkStatusCount[];
        objectiveLoop: Pick<typeof schema.workObjectiveLoops.$inferSelect, "id" | "state"> | null;
      };
    }>(sql`
      WITH current_input AS MATERIALIZED (${currentInput.getSQL()})
      SELECT json_build_object(
        'actions', ${workJsonRows(actions.getSQL())},
        'runs', ${workJsonRows(runs.getSQL())},
        'repairs', ${workJsonRows(repairs.getSQL())},
        'operations', ${workJsonRows(operations.getSQL())},
        'programmes', ${workJsonRows(programmes.getSQL())},
        'objectiveLoop', (SELECT row_to_json(objective_loop) FROM (${loop.getSQL()}) AS objective_loop)
      ) AS children
    `);
    if (!row?.children) throw new Error("Missing Work reconciliation counts");
    const statusGroup = (rows: WorkStatusCount[]) => ({
      counts: new Map(rows.map((row) => [row.status, row.count])),
      total: rows.reduce((total, row) => total + row.count, 0),
    });
    return {
      kind: "active",
      actions: statusGroup(row.children.actions),
      runs: statusGroup(row.children.runs),
      repairs: statusGroup(row.children.repairs),
      operations: statusGroup(row.children.operations),
      programmes: statusGroup(row.children.programmes),
      objectiveLoop: row.children.objectiveLoop,
      work,
    } as const;
  });
  if (snapshot.kind === "terminal") return snapshot.status;
  const { work } = snapshot;
  const applyReconciliation = async (
    status: WorkStatus,
    eventType: string,
    payload: Record<string, unknown>,
    patch: TransitionWorkPatch = {},
  ) => {
    if (status === work.status) return status;
    checkRequestRead();
    try {
      await outsideRequestRead(() => transitionWork(tenantId, workId, status, eventType, payload, {
        ...patch, expectedStatus: work.status, expectedEventSequence: work.eventSequence,
      }));
      return status;
    } catch (cause) {
      if (!(cause instanceof WorkTransitionConflictError)) throw cause;
      return withTenant(tenantId, async (db) => {
        const [current] = await db.select({ status: schema.works.status }).from(schema.works)
          .where(and(eq(schema.works.tenantId, tenantId), eq(schema.works.id, workId))).limit(1);
        if (!current) throw new Error("Work not found");
        return current.status;
      });
    }
  };
  // Transport completion is not programme completion. The programme owner keeps
  // this generic occupation current; Work does not interpret a V1 seller reply.
  if (snapshot.programmes.total > 0) {
    const hasProgramme = (states: string[]) => states.some(state => (snapshot.programmes.counts.get(state) ?? 0) > 0);
    const status: WorkStatus | null = hasProgramme(["RECONCILING"]) ? "recovery"
      : hasProgramme(["PROGRESS"]) ? "executing"
        : hasProgramme(["WAITING"]) ? "waiting"
          : hasProgramme(["BLOCKED"]) ? "blocked" : null;
    if (status) {
      return applyReconciliation(status, "programme_occupation_reconciled", {
        programmes: Object.fromEntries(snapshot.programmes.counts),
      });
    }
  }
  if (snapshot.objectiveLoop) {
    const status: WorkStatus = snapshot.objectiveLoop.state === "continue"
      ? "executing"
      : snapshot.objectiveLoop.state;
    const outcome = { objectiveLoopId: snapshot.objectiveLoop.id, state: snapshot.objectiveLoop.state };
    return applyReconciliation(status, "objective_loop_reconciled", {
      objectiveLoopId: snapshot.objectiveLoop.id,
      objectiveState: snapshot.objectiveLoop.state,
    }, status === "completed" ? { finalOutcome: outcome } : status === "failed" ? { failure: outcome } : {});
  }
  if (snapshot.actions.total === 0 && snapshot.runs.total === 0) return work.status;

  const has = (group: { counts: Map<string, number> }, statuses: string[]) => statuses.some((status) => (group.counts.get(status) ?? 0) > 0);
  const all = (group: { counts: Map<string, number>; total: number }, statuses: string[]) =>
    group.total === 0 || statuses.reduce((count, status) => count + (group.counts.get(status) ?? 0), 0) === group.total;
  let status: WorkStatus;
  if (has(snapshot.repairs, ["planning", "proposed"]) || has(snapshot.operations, ["needs_human_review"])) status = "recovery";
  else if (has(snapshot.operations, ["queued", "running"]) || has(snapshot.runs, ["running", "compensating"]) || has(snapshot.actions, ["approved", "executing"])) status = "executing";
  else if (has(snapshot.actions, ["pending", "needs_human_review"]) || has(snapshot.runs, ["paused", "escalated"])) status = "awaiting_approval";
  else if (has(snapshot.actions, ["draft"])) status = "actionable";
  else if (has(snapshot.actions, ["failed", "blocked_integration_unavailable"]) || has(snapshot.runs, ["failed"]) || has(snapshot.operations, ["failed"])) status = "failed";
  else if (snapshot.actions.total > 0 && all(snapshot.actions, ["rejected"]) && all(snapshot.runs, ["cancelled"]) && all(snapshot.operations, ["cancelled"])) status = "cancelled";
  else if (snapshot.actions.total > 0 && all(snapshot.actions, ["completed", "rejected"]) && all(snapshot.runs, ["completed", "compensated", "cancelled"]) && all(snapshot.operations, ["completed", "completed_with_failures", "cancelled"])) status = "completed";
  else status = work.status;

  const counts = {
    actions: Object.fromEntries(snapshot.actions.counts),
    workflows: Object.fromEntries(snapshot.runs.counts),
    operations: Object.fromEntries(snapshot.operations.counts),
  };
  return applyReconciliation(status, "children_reconciled", counts,
    status === "completed" || status === "cancelled" ? { finalOutcome: counts } : status === "failed" ? { failure: counts } : {});
}

export type WorkGraphRead = {
  work: typeof schema.works.$inferSelect;
  planRevisions: Array<typeof schema.workPlanRevisions.$inferSelect>;
  actions: Array<typeof schema.domainActions.$inferSelect>;
  businessEffects: Array<typeof schema.businessEffects.$inferSelect>;
  receipts: Array<typeof schema.decisionReceipts.$inferSelect>;
};

export type WorkAggregate = Record<string, unknown> & WorkGraphRead & {
  events: Array<typeof schema.workEvents.$inferSelect>;
  entityLinks: Array<typeof schema.workEntityLinks.$inferSelect>;
  queryExecutions: Array<typeof schema.workQueryExecutions.$inferSelect>;
  operations: Array<typeof schema.businessOperations.$inferSelect>;
  operationTargets: Array<typeof schema.businessOperationTargets.$inferSelect>;
  operationEvents: Array<typeof schema.businessOperationEvents.$inferSelect>;
  objectiveLoop: typeof schema.workObjectiveLoops.$inferSelect | null;
  objectiveSteps: Array<typeof schema.workObjectiveSteps.$inferSelect>;
  objectivePlannerAttempts: Array<typeof schema.workObjectivePlannerAttempts.$inferSelect>;
  workforceAssignments: Array<typeof schema.workforceAssignments.$inferSelect>;
  recoveryDecisions: Array<typeof schema.workRecoveryDecisions.$inferSelect>;
  eventWaits: Array<typeof schema.workEventWaits.$inferSelect>;
  wakeClaims: Array<typeof schema.workWakeClaims.$inferSelect>;
  integrationEvents: Array<typeof schema.integrationEvents.$inferSelect>;
  read: {
    limit: number;
    complete: boolean;
    truncatedTables: string[];
  };
};

function workGraphQueries(db: Pick<Db, "select">, tenantId: string, workId: string) {
  const limit = MAX_WORK_AGGREGATE_ROWS + 1;
  return {
    work: () => db.select().from(schema.works).where(and(eq(schema.works.tenantId, tenantId), eq(schema.works.id, workId))).limit(1),
    plans: () => db.select().from(schema.workPlanRevisions).where(and(eq(schema.workPlanRevisions.tenantId, tenantId), eq(schema.workPlanRevisions.workId, workId)))
      .orderBy(asc(schema.workPlanRevisions.revision), asc(schema.workPlanRevisions.id)).limit(limit),
    actions: () => db.select().from(schema.domainActions).where(eq(schema.domainActions.workId, workId))
      .orderBy(asc(schema.domainActions.createdAt), asc(schema.domainActions.id)).limit(limit),
    effects: (actionIds: string[]) => db.select().from(schema.businessEffects).where(and(
      eq(schema.businessEffects.tenantId, tenantId), inArray(schema.businessEffects.domainActionId, actionIds),
    )).orderBy(asc(schema.businessEffects.createdAt), asc(schema.businessEffects.id)).limit(limit),
    receipts: () => db.select().from(schema.decisionReceipts).where(eq(schema.decisionReceipts.workId, workId))
      .orderBy(asc(schema.decisionReceipts.createdAt), asc(schema.decisionReceipts.id)).limit(limit),
  };
}

/** The relationship graph uses the same cuts and limits as Work detail. */
export async function readWorkGraph(tenantId: string, workId: string): Promise<WorkGraphRead | null> {
  return withTenantClientTransaction(tenantId, { isolation: "repeatable read", readOnly: true }, async client => {
    const queries = workGraphQueries(transactionDb(client), tenantId, workId);
    const [work] = await queries.work();
    if (!work) return null;
    const planRevisions = (await queries.plans()).slice(0, MAX_WORK_AGGREGATE_ROWS);
    const actions = (await queries.actions()).slice(0, MAX_WORK_AGGREGATE_ROWS);
    const actionIds = actions.map(row => row.id);
    const businessEffects = actionIds.length ? (await queries.effects(actionIds)).slice(0, MAX_WORK_AGGREGATE_ROWS) : [];
    return { work: { ...work, finalOutcome: workLifecycleOutcome(work.finalOutcome) }, planRevisions, actions, businessEffects,
      receipts: (await queries.receipts()).slice(0, MAX_WORK_AGGREGATE_ROWS) };
  });
}

export async function workAggregate(tenantId: string, workId: string, db?: Db): Promise<WorkAggregate | null> {
  const read = async (db: Db): Promise<WorkAggregate | null> => {
    const graph = workGraphQueries(db, tenantId, workId);
    const [work] = await graph.work();
    if (!work) return null;
    const truncatedTables: string[] = [];
    const bounded = <T>(table: string, rows: T[]): T[] => {
      if (rows.length > MAX_WORK_AGGREGATE_ROWS) truncatedTables.push(table);
      return rows.slice(0, MAX_WORK_AGGREGATE_ROWS);
    };
    const inputs = bounded("work_inputs", await db.select().from(schema.workInputs)
      .where(and(eq(schema.workInputs.tenantId, tenantId), eq(schema.workInputs.workId, workId)))
      .orderBy(asc(currentWorkInputMatch(tenantId, workId)), asc(schema.workInputs.createdAt), asc(schema.workInputs.id))
      .limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const plannerAttempts = bounded("work_planner_attempts", await db.select().from(schema.workPlannerAttempts).where(eq(schema.workPlannerAttempts.workId, workId)).orderBy(asc(schema.workPlannerAttempts.attempt), asc(schema.workPlannerAttempts.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const planRevisions = bounded("work_plan_revisions", await graph.plans());
    const events = bounded("work_events", await db.select().from(schema.workEvents).where(eq(schema.workEvents.workId, workId)).orderBy(asc(schema.workEvents.seq), asc(schema.workEvents.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const actions = bounded("domain_actions", await graph.actions());
    const actionIds = actions.map((row) => row.id);
    const businessEffects = actionIds.length === 0 ? [] : bounded("business_effects", await graph.effects(actionIds));
    const approvals = actionIds.length === 0 ? [] : bounded("action_log", await db.select().from(schema.actionLog).where(and(inArray(schema.actionLog.domainActionId, actionIds), inArray(schema.actionLog.step, ["gate", "confirmed", "rejected", "escalated", "policy_ungated_authorized"])) ).orderBy(asc(schema.actionLog.timestamp), asc(schema.actionLog.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const workflowRuns = bounded("workflow_runs", await db.select().from(schema.workflowRuns).where(eq(schema.workflowRuns.workId, workId)).orderBy(asc(schema.workflowRuns.createdAt), asc(schema.workflowRuns.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const runIds = workflowRuns.map((row) => row.id);
    const workflowSteps = runIds.length === 0 ? [] : bounded("workflow_steps", await db.select().from(schema.workflowSteps).where(inArray(schema.workflowSteps.workflowRunId, runIds)).orderBy(asc(schema.workflowSteps.sequence), asc(schema.workflowSteps.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const receipts = bounded("decision_receipts", await graph.receipts());
    const repairs = bounded("plan_repairs", await db.select().from(schema.planRepairs).where(eq(schema.planRepairs.workId, workId)).orderBy(asc(schema.planRepairs.createdAt), asc(schema.planRepairs.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const queryExecutions = bounded("work_query_executions", await db.select().from(schema.workQueryExecutions).where(and(
      eq(schema.workQueryExecutions.tenantId, tenantId),
      eq(schema.workQueryExecutions.workId, workId),
    )).orderBy(asc(schema.workQueryExecutions.startedAt), asc(schema.workQueryExecutions.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const entityLinks = bounded("work_entity_links", await db.select().from(schema.workEntityLinks).where(and(
      eq(schema.workEntityLinks.tenantId, tenantId),
      eq(schema.workEntityLinks.workId, workId),
    )).orderBy(asc(schema.workEntityLinks.createdAt), asc(schema.workEntityLinks.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const operations = bounded("business_operations", await db.select().from(schema.businessOperations).where(and(eq(schema.businessOperations.tenantId, tenantId), eq(schema.businessOperations.workId, workId))).orderBy(asc(schema.businessOperations.createdAt), asc(schema.businessOperations.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const operationIds = operations.map((operation) => operation.id);
    const operationTargets = operationIds.length === 0 ? [] : bounded("business_operation_targets", await db.select().from(schema.businessOperationTargets).where(and(eq(schema.businessOperationTargets.tenantId, tenantId), inArray(schema.businessOperationTargets.operationId, operationIds))).orderBy(asc(schema.businessOperationTargets.ordinal), asc(schema.businessOperationTargets.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const operationEvents = operationIds.length === 0 ? [] : bounded("business_operation_events", await db.select().from(schema.businessOperationEvents).where(and(eq(schema.businessOperationEvents.tenantId, tenantId), inArray(schema.businessOperationEvents.operationId, operationIds))).orderBy(asc(schema.businessOperationEvents.sequence), asc(schema.businessOperationEvents.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const [objectiveLoop] = await db.select().from(schema.workObjectiveLoops).where(and(eq(schema.workObjectiveLoops.tenantId, tenantId), eq(schema.workObjectiveLoops.workId, workId))).limit(1);
    const objectiveSteps = objectiveLoop ? bounded("work_objective_steps", await db.select().from(schema.workObjectiveSteps).where(and(eq(schema.workObjectiveSteps.tenantId, tenantId), eq(schema.workObjectiveSteps.objectiveLoopId, objectiveLoop.id))).orderBy(asc(schema.workObjectiveSteps.stepNumber), asc(schema.workObjectiveSteps.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1)) : [];
    const objectivePlannerAttempts = objectiveLoop ? bounded("work_objective_planner_attempts", await db.select().from(schema.workObjectivePlannerAttempts).where(and(eq(schema.workObjectivePlannerAttempts.tenantId, tenantId), eq(schema.workObjectivePlannerAttempts.objectiveLoopId, objectiveLoop.id))).orderBy(asc(schema.workObjectivePlannerAttempts.startedAt), asc(schema.workObjectivePlannerAttempts.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1)) : [];
    const workforceAssignmentRows = bounded("workforce_assignments", await db.select().from(schema.workforceAssignments).where(and(eq(schema.workforceAssignments.tenantId, tenantId), eq(schema.workforceAssignments.workId, workId))).orderBy(asc(schema.workforceAssignments.createdAt), asc(schema.workforceAssignments.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const recoveryDecisions = bounded("work_recovery_decisions", await db.select().from(schema.workRecoveryDecisions).where(and(eq(schema.workRecoveryDecisions.tenantId, tenantId), eq(schema.workRecoveryDecisions.workId, workId))).orderBy(asc(schema.workRecoveryDecisions.createdAt), asc(schema.workRecoveryDecisions.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const eventWaits = bounded("work_event_waits", await db.select().from(schema.workEventWaits).where(and(eq(schema.workEventWaits.tenantId, tenantId), eq(schema.workEventWaits.workId, workId))).orderBy(asc(schema.workEventWaits.createdAt), asc(schema.workEventWaits.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const wakeClaims = bounded("work_wake_claims", await db.select().from(schema.workWakeClaims).where(and(eq(schema.workWakeClaims.tenantId, tenantId), eq(schema.workWakeClaims.workId, workId))).orderBy(asc(schema.workWakeClaims.claimedAt), asc(schema.workWakeClaims.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const wakeEventIds = wakeClaims.map((claim) => claim.integrationEventId);
    const integrationEvents = bounded("integration_events", await db.select().from(schema.integrationEvents).where(and(
      eq(schema.integrationEvents.tenantId, tenantId),
      wakeEventIds.length > 0
        ? or(eq(schema.integrationEvents.workId, workId), inArray(schema.integrationEvents.id, wakeEventIds))
        : eq(schema.integrationEvents.workId, workId),
    )).orderBy(asc(schema.integrationEvents.occurredAt), asc(schema.integrationEvents.id)).limit(MAX_WORK_AGGREGATE_ROWS + 1));
    const financialIds = new Set(queryExecutions.filter(row => isEconomicReadIntent(row.intent)).map(row => row.id));
    const sharedSteps = objectiveSteps.map(row => {
      const decision = jsonObject(row.decision), request = jsonObject(decision.request);
      const financial = isEconomicReadIntent(request.intent) || Boolean(row.queryExecutionId && financialIds.has(row.queryExecutionId));
      return { ...row, claimOwner: null,
        inspection: redactEconomicReadPayload(row.inspection),
        observation: financial ? { kind: "private_economic_query", queryExecutionId: row.queryExecutionId } : redactEconomicReadPayload(row.observation),
        decision: financial ? { kind: "query", request, reason: "Private economic query observation." } : redactEconomicReadPayload(row.decision),
        decisionReason: financial ? "Private economic query observation." : row.decisionReason,
        failure: financial && row.failure ? { code: "ECONOMIC_READ_UNAVAILABLE" } : redactEconomicReadPayload(row.failure),
        successVerification: redactEconomicReadPayload(row.successVerification),
        verificationResult: redactEconomicReadPayload(row.verificationResult),
      };
    });
    return { work: { ...work, finalOutcome: workLifecycleOutcome(work.finalOutcome) }, inputs,
      plannerAttempts: plannerAttempts.map(row => ({ ...row, decisionContextSnapshot: redactEconomicReadPayload(row.decisionContextSnapshot),
        planningSnapshot: redactEconomicReadPayload(row.planningSnapshot), plannerResult: redactEconomicReadPayload(row.plannerResult),
        compilationResult: redactEconomicReadPayload(row.compilationResult), failure: redactEconomicReadPayload(row.failure) })),
      planRevisions, actions, businessEffects, approvals, workflowRuns, workflowSteps, receipts, repairs,
      events: events.map(row => ({ ...row, payload: redactEconomicReadPayload(row.payload) })),
      queryExecutions: queryExecutions.map(row => ({ ...row, objectiveClaimOwner: null })),
      entityLinks, operations, operationTargets, operationEvents,
      objectiveLoop: objectiveLoop ? { ...objectiveLoop, leaseOwner: null, lastObservation: redactEconomicReadPayload(objectiveLoop.lastObservation),
        successVerification: redactEconomicReadPayload(objectiveLoop.successVerification) } : null,
      objectiveSteps: sharedSteps,
      objectivePlannerAttempts: objectivePlannerAttempts.map(row => ({ ...row,
        decision: redactEconomicReadPayload(row.decision), failure: redactEconomicReadPayload(row.failure) })),
      workforceAssignments: workforceAssignmentRows, recoveryDecisions, eventWaits, wakeClaims, integrationEvents,
      read: { limit: MAX_WORK_AGGREGATE_ROWS, complete: truncatedTables.length === 0, truncatedTables } };
  };
  return db ? read(db) : withTenantTransaction(tenantId, { isolation: "repeatable read", readOnly: true }, read);
}

type WorkJsonField<T> = T extends Date ? string : T;
type WorkJsonRecord<T extends Record<string, AnyPgColumn>> = { [K in keyof T]: WorkJsonField<GetColumnData<T[K]>> };

function orderedWorkJson<T extends Record<string, AnyPgColumn>>(columns: T, from: SQL, order: SQL) {
  const projection = sql.join(Object.entries(columns).map(([key, column]) => sql`${column} AS ${sql.identifier(key)}`), sql`, `);
  return workJsonRows(sql`SELECT ${projection} ${from}`, sql` ORDER BY ${order}`) as SQL<WorkJsonRecord<T>[]>;
}

/** The canonical Work prefix used by an Objective inspection. Fetch its small
 * projections together on one snapshot and keep the same evidence boundaries
 * as the public Work aggregate. */
export async function readWorkObjectiveInspection(tenantId: string, workId: string, stepId: string) {
  const { works, domainActions: actions, businessOperations: operations, decisionReceipts: receipts,
    workQueryExecutions: queries, workEntityLinks: links, workEventWaits: waits, workWakeClaims: claims,
    integrationEvents: events, workObjectiveLoops: loops, workObjectiveSteps: steps } = schema;
  const scope = (table: typeof actions | typeof operations | typeof receipts | typeof queries | typeof links | typeof waits | typeof claims | typeof loops) =>
    and(eq(table.tenantId, tenantId), eq(table.workId, workId));
  const prefixTail = (table: typeof operations | typeof receipts, size: number) => sql`
    SELECT id FROM (
      SELECT id, created_at FROM ${table} WHERE ${scope(table)}
      ORDER BY created_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}
    ) AS work_prefix ORDER BY created_at DESC, id DESC LIMIT ${size}
  `;
  const actionRows = orderedWorkJson({
    id: actions.id, actionType: actions.actionType, status: actions.status, summary: actions.summary,
    payload: actions.payload, objectiveStepId: actions.objectiveStepId, businessEffectId: actions.businessEffectId,
    createdAt: actions.createdAt,
  }, sql`FROM ${actions} WHERE ${scope(actions)} AND ${actions.id} IN (
    SELECT id FROM action_prefix ORDER BY created_at DESC, id DESC LIMIT 20
  )`, sql`"createdAt", id`);
  const operationRows = orderedWorkJson({
    id: operations.id, domainActionId: operations.domainActionId, operationType: operations.operationType, status: operations.status,
    targetCount: operations.targetCount, pendingCount: operations.pendingCount, runningCount: operations.runningCount,
    succeededCount: operations.succeededCount, failedCount: operations.failedCount, retryCount: operations.retryCount,
    finalOutcome: operations.finalOutcome, failure: operations.failure, createdAt: operations.createdAt,
  }, sql`FROM ${operations} WHERE ${scope(operations)} AND ${operations.id} IN (${prefixTail(operations, 10)})`, sql`"createdAt", id`);
  const receiptRows = orderedWorkJson({
    id: receipts.id, domainActionId: receipts.domainActionId, operationId: receipts.operationId, objective: receipts.objective,
    actualResult: receipts.actualResult, failure: receipts.failure, finalizedAt: receipts.finalizedAt, createdAt: receipts.createdAt,
  }, sql`FROM ${receipts} WHERE ${scope(receipts)} AND ${receipts.id} IN (${prefixTail(receipts, 12)})`, sql`"createdAt", id`);
  const queryRows = orderedWorkJson({ id: queries.id, intent: queries.intent, status: queries.status, startedAt: queries.startedAt },
    sql`FROM ${queries} WHERE ${scope(queries)} ORDER BY started_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}`, sql`"startedAt", id`);
  const linkRows = orderedWorkJson(getTableColumns(links),
    sql`FROM ${links} WHERE ${scope(links)} ORDER BY created_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}`, sql`"createdAt", id`);
  const waitRows = orderedWorkJson({
    id: waits.id, objectiveStepId: waits.objectiveStepId, status: waits.status, expectedEventType: waits.expectedEventType,
    matchedEventId: waits.matchedEventId, conditionSummary: waits.conditionSummary, deadlineAt: waits.deadlineAt, createdAt: waits.createdAt,
  }, sql`FROM ${waits} WHERE ${scope(waits)} ORDER BY created_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}`, sql`"createdAt", id`);
  const eventRows = orderedWorkJson({
    id: events.id, eventType: events.eventType, status: events.status, source: events.source,
    workId: events.workId, occurredAt: events.occurredAt, trustClass: events.trustClass,
  }, sql`FROM ${events} WHERE ${eq(events.tenantId, tenantId)} AND (${eq(events.workId, workId)} OR ${events.id} IN (
    SELECT integration_event_id FROM (
      SELECT integration_event_id FROM ${claims} WHERE ${scope(claims)}
      ORDER BY claimed_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}
    ) AS claim_prefix
  )) ORDER BY occurred_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}`, sql`"occurredAt", id`);
  const stepRows = orderedWorkJson({
    id: steps.id, stepNumber: steps.stepNumber, decisionKind: steps.decisionKind, decisionReason: steps.decisionReason,
    iterationOutcome: steps.iterationOutcome, observation: steps.observation, progressMade: steps.progressMade,
    decision: steps.decision, queryExecutionId: steps.queryExecutionId,
  }, sql`FROM ${steps} WHERE ${eq(steps.tenantId, tenantId)} AND ${steps.id} IN (
    SELECT id FROM (
      SELECT id, step_number FROM ${steps} WHERE ${eq(steps.tenantId, tenantId)}
        AND ${steps.objectiveLoopId} = (SELECT id FROM ${loops} WHERE ${scope(loops)} LIMIT 1)
      ORDER BY step_number, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}
    ) AS step_prefix WHERE id <> ${stepId} ORDER BY step_number DESC, id DESC LIMIT 8
  )`, sql`"stepNumber", id`);
  const row = await withTenantTransaction(tenantId, { readOnly: true }, async db => {
    const result = await db.execute<{
      status: WorkStatus;
      activeContext: typeof works.$inferSelect.activeContext;
      actionIds: string[];
      actions: typeof actionRows["_"]["type"];
      operations: typeof operationRows["_"]["type"];
      receipts: typeof receiptRows["_"]["type"];
      entityLinks: typeof linkRows["_"]["type"];
      eventWaits: typeof waitRows["_"]["type"];
      integrationEvents: typeof eventRows["_"]["type"];
      queryExecutions: typeof queryRows["_"]["type"];
      steps: typeof stepRows["_"]["type"];
    }>(sql`
      WITH action_prefix AS MATERIALIZED (
        SELECT id, created_at FROM ${actions} WHERE ${scope(actions)}
        ORDER BY created_at, id LIMIT ${MAX_WORK_AGGREGATE_ROWS}
      )
      SELECT ${works.status}, ${works.activeContext} AS "activeContext",
        ARRAY(SELECT id FROM action_prefix ORDER BY created_at, id) AS "actionIds",
        ${actionRows} AS actions, ${operationRows} AS operations, ${receiptRows} AS receipts,
        ${linkRows} AS "entityLinks", ${waitRows} AS "eventWaits", ${eventRows} AS "integrationEvents",
        ${queryRows} AS "queryExecutions", ${stepRows} AS steps
      FROM ${works} WHERE ${eq(works.tenantId, tenantId)} AND ${eq(works.id, workId)}
      LIMIT 1
    `);
    return result.rows[0];
  });
  if (!row) return null;
  const financialIds = new Set(row.queryExecutions.filter(query => isEconomicReadIntent(query.intent)).map(query => query.id));
  const priorIterations = row.steps.map(step => {
    const request = jsonObject(jsonObject(step.decision).request);
    const financial = isEconomicReadIntent(request.intent) || Boolean(step.queryExecutionId && financialIds.has(step.queryExecutionId));
    return {
      stepNumber: step.stepNumber, decisionKind: step.decisionKind,
      decisionReason: financial ? "Private economic query observation." : step.decisionReason,
      outcome: step.iterationOutcome,
      observation: financial ? { kind: "private_economic_query", queryExecutionId: step.queryExecutionId } : redactEconomicReadPayload(step.observation),
      progressMade: step.progressMade,
    };
  });
  const { status, activeContext, actionIds, actions: objectiveActions, operations: objectiveOperations, receipts: objectiveReceipts } = row;
  return { work: { status, activeContext }, actionIds, actions: objectiveActions, operations: objectiveOperations,
    receipts: objectiveReceipts, entityLinks: row.entityLinks, eventWaits: row.eventWaits, integrationEvents: row.integrationEvents,
    queryExecutions: row.queryExecutions, priorIterations };
}

// ---------------------------------------------------------------------------
// Upgrade 3: durable operational-query execution receipts. These are deliberately
// separate from beginWorkPlannerAttempt/finishWorkPlannerAttempt: a direct typed
// read is never an LLM planner attempt, even when it is attached to a Work.
// ---------------------------------------------------------------------------

export type WorkQueryIntent = CanonicalOperationalQueryIntent;

export interface BeginWorkQueryExecutionParams {
  tenantId: string;
  workId: string;
  workInputId?: string | null;
  intent: WorkQueryIntent;
  request: Record<string, unknown>;
  executionKey: string;
  /** Financial claims resolve the existing exact input, not a caller's role. */
  userId?: string;
  /** Only an existing explicit Work recovery lease may rearm an uncommitted read. */
  recoveryAttemptKey?: string;
  objectiveClaim?: ObjectiveEconomicReadClaim;
}

export interface WorkQueryExecutionClaim {
  id: string;
  workId: string;
  workInputId: string | null;
  executionKey: string;
  status: "running" | "succeeded" | "failed";
  claimed: boolean;
  resultSummary: unknown;
  rowCount: number;
}

export class WorkQueryInProgressError extends Error {
  constructor(public readonly workId: string, public readonly workInputId: string) {
    super("The exact query input is already being read; replay its committed reply or wait for explicit recovery.");
    this.name = "WorkQueryInProgressError";
  }
}

function boundedJson(value: unknown, maxBytes: number): unknown {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    if (serialized && Buffer.byteLength(serialized, "utf8") <= maxBytes) return value;
  } catch {
    // A non-serializable error/result must not prevent the durable failure receipt.
  }
  return { bounded: true, truncated: true };
}

/** Canonical JSON comparison for the request portion of an idempotency receipt.
 * Request objects are small typed values, so sorting object keys is sufficient;
 * array order remains meaningful and undefined object members are omitted just as
 * JSONB serialization omits them. */
function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function assertSameWorkQueryExecution(
  existing: { intent: string; request: unknown; workInputId: string | null; objectiveStepId?: string | null },
  params: BeginWorkQueryExecutionParams,
): void {
  if (existing.intent !== params.intent || existing.workInputId !== (params.workInputId ?? null)
      || (existing.objectiveStepId ?? null) !== (params.objectiveClaim?.stepId ?? null)
      || canonicalJson(existing.request) !== canonicalJson(params.request)) {
    throw new Error("executionKey is already bound to a different operational query");
  }
}

function validateWorkQueryExecutionKey(executionKey: string): void {
  if (!executionKey.trim() || executionKey.length > 256) throw new Error("executionKey must be non-empty and at most 256 characters");
}

/** Native provenance is read from the selected immutable owner, never supplied
 * as a caller-authored origin. A claim is additionally required to create/rearm/
 * commit a generated read. Read-only retrieval may use a completed current plan. */
async function objectiveEconomicReadOriginTx(
  db: Db,
  scope: { tenantId: string; workId: string; workInputId: string; userId: string },
  stepId: string,
  claim?: ObjectiveEconomicReadClaim,
  lock = false,
  expectedRequest?: unknown,
): Promise<ObjectiveEconomicQueryOrigin> {
  if (claim && ObjectiveEconomicReadClaimSchema.parse(claim).stepId !== stepId) throw new ExactWorkIntakeConflict();
  const [stepIdentity] = await db.select({ loopId: schema.workObjectiveSteps.objectiveLoopId }).from(schema.workObjectiveSteps)
    .where(and(eq(schema.workObjectiveSteps.tenantId, scope.tenantId), eq(schema.workObjectiveSteps.id, stepId),
      eq(schema.workObjectiveSteps.workId, scope.workId))).limit(1);
  if (!stepIdentity) throw new ExactWorkIntakeConflict();
  if (lock) {
    await db.execute(sql`SELECT id FROM ${schema.workObjectiveLoops} WHERE tenant_id=${scope.tenantId} AND id=${stepIdentity.loopId} FOR NO KEY UPDATE`);
    await db.execute(sql`SELECT id FROM ${schema.works} WHERE tenant_id=${scope.tenantId} AND id=${scope.workId} FOR NO KEY UPDATE`);
  }
  const [step] = await db.select().from(schema.workObjectiveSteps).where(and(
    eq(schema.workObjectiveSteps.tenantId, scope.tenantId), eq(schema.workObjectiveSteps.id, stepId))).limit(1);
  const [loop] = await db.select().from(schema.workObjectiveLoops).where(and(
    eq(schema.workObjectiveLoops.tenantId, scope.tenantId), eq(schema.workObjectiveLoops.id, stepIdentity.loopId),
    eq(schema.workObjectiveLoops.workId, scope.workId))).limit(1);
  const [plan] = step?.planRevisionId ? await db.select().from(schema.workPlanRevisions).where(and(
    eq(schema.workPlanRevisions.tenantId, scope.tenantId), eq(schema.workPlanRevisions.id, step.planRevisionId),
    eq(schema.workPlanRevisions.workId, scope.workId))).limit(1) : [];
  const [input] = await db.select().from(schema.workInputs).where(and(
    eq(schema.workInputs.tenantId, scope.tenantId), eq(schema.workInputs.id, scope.workInputId),
    eq(schema.workInputs.workId, scope.workId))).limit(1);
  const [latest] = await db.select({ id: schema.workInputs.id }).from(schema.workInputs).where(currentWorkInputMatch(scope.tenantId, scope.workId));
  const [principal] = await db.select({ id: schema.users.id }).from(schema.users).where(and(
    eq(schema.users.tenantId, scope.tenantId), eq(schema.users.id, scope.userId), eq(schema.users.status, "active"))).limit(1);
  const [work] = await db.select({ status: schema.works.status }).from(schema.works).where(and(
    eq(schema.works.tenantId, scope.tenantId), eq(schema.works.id, scope.workId))).limit(1);
  if (!step || !loop || !plan || !input || !principal || !work || input.createdBy !== scope.userId
      || loop.createdBy !== scope.userId || latest?.id !== input.id || plan.workInputId !== input.id
      || plan.objectiveLoopId !== loop.id || step.objectiveRevision !== loop.revision
      || step.executionRole !== "node" || !step.planNodeId || !step.budgetReservedAt || step.budgetReservationKind !== "query"
      || !["active", "completed"].includes(plan.status) || ["cancelled", "failed", "superseded"].includes(step.executionState ?? "")
      || ["cancelled", "failed"].includes(work.status)) throw new ExactWorkIntakeConflict();
  const goal = jsonObject(plan.goalSpec), graph = jsonObject(plan.planGraph), snapshot = jsonObject(plan.planningSnapshot);
  const activeObjective = jsonObject(snapshot.activeObjective), accepted = economicReadAcceptanceRequests(loop.successCondition);
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.map(jsonObject) : [];
  const node = nodes.find(item => item.id === step.planNodeId);
  const goalCriteria = Array.isArray(goal.criteria) ? goal.criteria.map(jsonObject) : [];
  const acceptedRequest = (value: unknown) => accepted?.some(request => canonicalJson(request) === canonicalJson(value)) === true;
  if (!accepted || !node || node.kind !== "query" || !EconomicReadRequestSchema.safeParse(node.request).success
      || !acceptedRequest(node.request) || !nodes.length || nodes.length > 256
      || nodes.some(item => item.kind === "query" ? !acceptedRequest(item.request)
        : item.kind !== "check" || !goalCriteria.some(criterion => criterion.id === item.criterionId))
      || goal.workId !== scope.workId || goal.workInputId !== input.id || goal.statement !== loop.objective.trim()
      || input.instructionText !== loop.objective || canonicalJson(goal.successCondition) !== canonicalJson(loop.successCondition)
      || goal.semanticHash !== plan.goalHash || graph.goalHash !== plan.goalHash || graph.semanticHash !== plan.semanticHash
      || snapshot.workInputId !== input.id || activeObjective.id !== loop.id || activeObjective.revision !== loop.revision
      || activeObjective.successConditionHash !== `sha256:${createHash("sha256").update(canonicalJson(loop.successCondition)).digest("hex")}`)
    throw new ExactWorkIntakeConflict();
  if (expectedRequest !== undefined && canonicalJson(node.request) !== canonicalJson(expectedRequest))
    throw new ExactWorkIntakeConflict();
  const [receipt] = await db.select({ id: schema.workQueryExecutions.id, request: schema.workQueryExecutions.request,
    workId: schema.workQueryExecutions.workId, inputId: schema.workQueryExecutions.workInputId })
    .from(schema.workQueryExecutions).where(and(eq(schema.workQueryExecutions.tenantId, scope.tenantId),
      eq(schema.workQueryExecutions.objectiveStepId, step.id))).limit(1);
  if (receipt && (receipt.workId !== scope.workId || receipt.inputId !== input.id
      || canonicalJson(receipt.request) !== canonicalJson(node.request))
      || step.queryExecutionId && receipt?.id !== step.queryExecutionId) throw new ExactWorkIntakeConflict();
  if (claim && (plan.status !== "active" || step.completedAt || step.claimOwner !== claim.leaseOwner
      || !step.claimUntil || step.claimUntil <= new Date() || loop.deadlineAt <= new Date()
      || !["claimed", "running"].includes(step.executionState ?? "") || loop.state !== "continue" || loop.leaseOwner !== claim.leaseOwner
      || !["received", "understanding", "actionable", "awaiting_approval", "executing", "recovery"].includes(work.status)
      || loop.queryCount > loop.maxQueries || loop.nodeAttemptCount > loop.maxNodeAttempts))
    throw new ExactWorkIntakeConflict();
  return ObjectiveEconomicQueryOriginSchema.parse({
    kind: "objective_query", objectiveLoopId: loop.id, objectiveRevision: loop.revision,
    planRevisionId: plan.id, planNodeId: step.planNodeId, objectiveStepId: step.id, attemptNumber: step.attemptNumber ?? 1,
    originalPrincipalId: scope.userId, originalWorkInputId: input.id, originalInstructionId: input.instructionId,
    originalInputSha256: createHash("sha256").update(input.instructionText, "utf8").digest("hex"),
    planSemanticHash: plan.semanticHash, nodeSemanticHash: node.semanticHash, goalSemanticHash: plan.goalHash,
    acceptanceHash: activeObjective.successConditionHash,
  });
}

/** Claims one idempotent query execution under a tenant Work. The Work/Input
 * ownership checks are explicit even though RLS also protects these tables. */
export async function beginWorkQueryExecution(params: BeginWorkQueryExecutionParams): Promise<WorkQueryExecutionClaim> {
  validateWorkQueryExecutionKey(params.executionKey);
  const financial = params.intent === "company_revenue" || params.intent === "stock_quote";
  if (financial && (!params.workInputId || !isUuid(params.userId))) throw new ExactWorkIntakeConflict();
  if (params.objectiveClaim && (!financial || params.executionKey !== `objective-economic:${params.objectiveClaim.stepId}`))
    throw new ExactWorkIntakeConflict();
  return withTenant(params.tenantId, async (db) => {
    if (financial) await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`economic-input:${params.tenantId}:${params.workInputId}`}, 0))`);
    const [work] = await db.select().from(schema.works).where(and(
      eq(schema.works.id, params.workId),
      eq(schema.works.tenantId, params.tenantId),
    )).limit(1);
    if (!work) throw new Error("Work not found");
    if (params.objectiveClaim) {
      // Take the tenant material fence BEFORE the claim path's
      // ObjectiveLoop/Work row locks and the rearm update, matching the
      // fence-first order of transitionWorkTx/persistSelectedWorkPlanTx/
      // completeWorkPlanRevisionTx/finishIteration. Row-locks-first here
      // deadlocked against those owners under concurrent control (R2).
      await lockTenantMaterialCutTx(db, params.tenantId);
      await objectiveEconomicReadOriginTx(db,
      { tenantId: params.tenantId, workId: params.workId, workInputId: params.workInputId!, userId: params.userId! },
      params.objectiveClaim.stepId, params.objectiveClaim, true, params.request);
    }

    if (params.workInputId) {
      const [input] = await db.select().from(schema.workInputs).where(and(
        eq(schema.workInputs.id, params.workInputId),
        eq(schema.workInputs.workId, params.workId),
        eq(schema.workInputs.tenantId, params.tenantId),
      )).limit(1);
      if (!input) throw new Error("Work input not found");
      if (financial && input.createdBy !== params.userId) throw new ExactWorkIntakeConflict();
    }

    const matches = await db.select().from(schema.workQueryExecutions).where(and(
      eq(schema.workQueryExecutions.tenantId, params.tenantId),
      eq(schema.workQueryExecutions.workId, params.workId),
      // Input identity survives a no-key intake and the real retry route. It is
      // never replaced by a fresh execution key on recovery.
      financial ? or(and(eq(schema.workQueryExecutions.workInputId, params.workInputId!),
        params.objectiveClaim ? eq(schema.workQueryExecutions.objectiveStepId, params.objectiveClaim.stepId) : isNull(schema.workQueryExecutions.objectiveStepId)),
        eq(schema.workQueryExecutions.executionKey, params.executionKey))
        : eq(schema.workQueryExecutions.executionKey, params.executionKey),
    )).limit(financial ? 2 : 1);
    if (matches.length > 1) throw new ExactWorkIntakeConflict();
    const existing = matches[0];
    if (existing) {
      assertSameWorkQueryExecution(existing, params);
      if (financial && existing.status !== "succeeded" && (params.recoveryAttemptKey || params.objectiveClaim)) {
        const [stored] = await db.select({ id: schema.workInputResponses.workInputId }).from(schema.workInputResponses).where(and(
          eq(schema.workInputResponses.tenantId, params.tenantId), eq(schema.workInputResponses.workInputId, params.workInputId!),
          eq(schema.workInputResponses.replyKey, economicReadReplyKey(params.objectiveClaim?.stepId)),
        )).limit(1);
        if (!stored && params.objectiveClaim && existing.objectiveClaimOwner !== params.objectiveClaim.leaseOwner) {
          // An expired native owner may be replaced only by the current claim.
          // Each rearm spends additional canonical query/attempt budget.
          const [spent] = await db.update(schema.workObjectiveLoops).set({
            queryCount: sql`${schema.workObjectiveLoops.queryCount}+1`,
            nodeAttemptCount: sql`${schema.workObjectiveLoops.nodeAttemptCount}+1`, updatedAt: new Date(),
          }).where(and(eq(schema.workObjectiveLoops.tenantId, params.tenantId),
            eq(schema.workObjectiveLoops.id, (await db.select({ id: schema.workObjectiveSteps.objectiveLoopId })
              .from(schema.workObjectiveSteps).where(eq(schema.workObjectiveSteps.id, params.objectiveClaim.stepId)).limit(1))[0]!.id),
            lt(schema.workObjectiveLoops.queryCount, schema.workObjectiveLoops.maxQueries),
            lt(schema.workObjectiveLoops.nodeAttemptCount, schema.workObjectiveLoops.maxNodeAttempts))).returning({ id: schema.workObjectiveLoops.id });
          if (!spent) throw new ExactWorkIntakeConflict();
          await db.update(schema.workQueryExecutions).set({ status: "running", failure: null, completedAt: null,
            resultSummary: null, rowCount: 0, objectiveClaimOwner: params.objectiveClaim.leaseOwner })
            .where(eq(schema.workQueryExecutions.id, existing.id));
          return { id: existing.id, workId: existing.workId, workInputId: existing.workInputId, executionKey: existing.executionKey,
            status: "running", claimed: true, resultSummary: null, rowCount: 0 };
        }
        const recovery = jsonObject(work.recovery);
        const claimedAt = typeof recovery.claimedAt === "string" ? Date.parse(recovery.claimedAt) : Number.NaN;
        const [latest] = await db.select({ id: schema.workInputs.id }).from(schema.workInputs).where(currentWorkInputMatch(params.tenantId, params.workId));
        if (!params.objectiveClaim && !stored && latest?.id === params.workInputId && recovery.status === "claimed"
            && recovery.attemptKey === params.recoveryAttemptKey && recovery.requestedBy === params.userId
            && Number.isFinite(claimedAt) && Date.now() >= claimedAt && Date.now() - claimedAt < WORK_RECOVERY_CLAIM_TTL_MS
            && !["completed", "cancelled", "failed"].includes(work.status)) {
          await db.update(schema.workQueryExecutions).set({ status: "running", failure: null, completedAt: null,
            resultSummary: null, rowCount: 0 }).where(eq(schema.workQueryExecutions.id, existing.id));
          return { id: existing.id, workId: existing.workId, workInputId: existing.workInputId, executionKey: existing.executionKey,
            status: "running", claimed: true, resultSummary: null, rowCount: 0 };
        }
      }
      return {
        id: existing.id,
        workId: existing.workId,
        workInputId: existing.workInputId,
        executionKey: existing.executionKey,
        status: existing.status,
        claimed: false,
        resultSummary: existing.resultSummary,
        rowCount: existing.rowCount,
      };
    }

    const [created] = await db.insert(schema.workQueryExecutions).values({
      tenantId: params.tenantId,
      workId: params.workId,
      workInputId: params.workInputId ?? null,
      objectiveStepId: params.objectiveClaim?.stepId ?? null,
      objectiveClaimOwner: params.objectiveClaim?.leaseOwner ?? null,
      intent: params.intent,
      request: params.request,
      executionKey: params.executionKey,
      status: "running",
      rowCount: 0,
    }).onConflictDoNothing().returning();
    if (created) {
      return {
        id: created.id,
        workId: created.workId,
        workInputId: created.workInputId,
        executionKey: created.executionKey,
        status: created.status,
        claimed: true,
        resultSummary: created.resultSummary,
        rowCount: created.rowCount,
      };
    }

    // A concurrent claimant won the unique (work_id, execution_key) race. Resolve
    // the winner within the same tenant transaction rather than creating a second
    // durable row or treating the race as a query failure.
    const [raced] = await db.select().from(schema.workQueryExecutions).where(and(
      eq(schema.workQueryExecutions.tenantId, params.tenantId),
      eq(schema.workQueryExecutions.workId, params.workId),
      eq(schema.workQueryExecutions.executionKey, params.executionKey),
    )).limit(1);
    if (!raced) throw new Error("Unable to resolve work query execution claim");
    assertSameWorkQueryExecution(raced, params);
    return {
      id: raced.id,
      workId: raced.workId,
      workInputId: raced.workInputId,
      executionKey: raced.executionKey,
      status: raced.status,
      claimed: false,
      resultSummary: raced.resultSummary,
      rowCount: raced.rowCount,
    };
  }, params.userId);
}

export interface FinishWorkQueryExecutionParams {
  tenantId: string;
  executionId: string;
  status: "succeeded" | "failed";
  rowCount: number;
  durationMs: number;
  resultSummary?: unknown;
  failure?: unknown;
  objectiveClaim?: ObjectiveEconomicReadClaim;
}

/** Completes a query execution with a bounded summary and no raw result payload. */
export async function finishWorkQueryExecution(params: FinishWorkQueryExecutionParams): Promise<void> {
  if (!Number.isInteger(params.rowCount) || params.rowCount < 0) throw new Error("rowCount must be a non-negative integer");
  if (!Number.isFinite(params.durationMs) || params.durationMs < 0) throw new Error("durationMs must be non-negative");
  await withTenant(params.tenantId, async (db) => {
    await db.update(schema.workQueryExecutions).set({
      status: params.status,
      resultSummary: params.status === "succeeded" ? boundedJson(params.resultSummary, 16_000) as object : null,
      rowCount: params.rowCount,
      durationMs: Math.round(params.durationMs),
      failure: params.status === "failed" ? boundedJson(params.failure, 8_000) as object : null,
      completedAt: new Date(),
    }).where(and(
      eq(schema.workQueryExecutions.id, params.executionId),
      eq(schema.workQueryExecutions.tenantId, params.tenantId),
      params.objectiveClaim ? and(eq(schema.workQueryExecutions.objectiveStepId, params.objectiveClaim.stepId),
        eq(schema.workQueryExecutions.objectiveClaimOwner, params.objectiveClaim.leaseOwner))
        : isNull(schema.workQueryExecutions.objectiveStepId),
      // A later exception cannot turn a committed original reply into failure.
      or(sql`${schema.workQueryExecutions.intent} NOT IN ('company_revenue','stock_quote')`, eq(schema.workQueryExecutions.status, "running")),
    ));
  });
}

/** One existing-owner transaction commits both original private reply and
 * succeeded query receipt. Ancillary trace/HTTP projection cannot split custody. */
export async function recordWorkQueryResponse(
  scope: { tenantId: string; workId: string; workInputId: string; userId: string; objectiveClaim?: ObjectiveEconomicReadClaim },
  response: unknown,
) {
  const proposed = EconomicReadReplySchema.parse(response);
  if (proposed.workId !== scope.workId || proposed.workInputId !== scope.workInputId || !isUuid(scope.userId))
    throw new ExactWorkIntakeConflict();
  return withTenant(scope.tenantId, async (db) => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`economic-input:${scope.tenantId}:${scope.workInputId}`}, 0))`);
    const [input] = await db.select().from(schema.workInputs).where(and(
      eq(schema.workInputs.tenantId, scope.tenantId), eq(schema.workInputs.workId, scope.workId), eq(schema.workInputs.id, scope.workInputId),
    )).limit(1);
    if (!input || input.createdBy !== scope.userId || input.instructionId !== proposed.instructionId) throw new ExactWorkIntakeConflict();
    const origin = scope.objectiveClaim
      ? await objectiveEconomicReadOriginTx(db, scope, scope.objectiveClaim.stepId, scope.objectiveClaim, true, proposed.query.request) : null;
    if (canonicalJson(origin) !== canonicalJson(proposed.objective ?? null)) throw new ExactWorkIntakeConflict();
    const replyKey = economicReadReplyKey(scope.objectiveClaim?.stepId);
    const [execution] = await db.select().from(schema.workQueryExecutions).where(and(
      eq(schema.workQueryExecutions.tenantId, scope.tenantId), eq(schema.workQueryExecutions.workId, scope.workId),
      eq(schema.workQueryExecutions.workInputId, scope.workInputId), eq(schema.workQueryExecutions.id, proposed.query.result.execution.id),
    )).limit(1);
    if (!execution || execution.executionKey !== proposed.query.result.execution.executionKey
        || execution.objectiveStepId !== (scope.objectiveClaim?.stepId ?? null)
        || scope.objectiveClaim && execution.objectiveClaimOwner !== scope.objectiveClaim.leaseOwner
        || execution.intent !== proposed.query.request.intent || canonicalJson(execution.request) !== canonicalJson(proposed.query.request))
      throw new ExactWorkIntakeConflict();
    const [stored] = await db.select({ response: schema.workInputResponses.response }).from(schema.workInputResponses).where(and(
      eq(schema.workInputResponses.tenantId, scope.tenantId), eq(schema.workInputResponses.workInputId, input.id),
      eq(schema.workInputResponses.replyKey, replyKey),
    )).limit(1);
    // A late/recovery reader can only return the committed winner. It may not
    // overwrite that reply, reround its amounts or invent a new observedAt.
    if (stored) {
      const body = jsonObject(stored.response), query = storedEconomicQuery(body);
      const original = EconomicReadReplySchema.parse(origin ? body
        : { query, workId: body.workId, workInputId: body.workInputId, instructionId: body.instructionId });
      if (execution.status !== "succeeded" || original.workId !== scope.workId || original.workInputId !== scope.workInputId
          || original.instructionId !== input.instructionId || original.query.result.execution.id !== execution.id
          || original.query.result.execution.executionKey !== execution.executionKey
          || canonicalJson(original.query.request) !== canonicalJson(execution.request)
          || canonicalJson(original.objective ?? null) !== canonicalJson(origin)) throw new ExactWorkIntakeConflict();
      return original;
    }
    if (execution.status !== "running") throw new ExactWorkIntakeConflict();
    await db.insert(schema.workInputResponses).values({ tenantId: scope.tenantId, workInputId: input.id, replyKey, response: proposed });
    const [finished] = await db.update(schema.workQueryExecutions).set({ status: "succeeded", rowCount: proposed.query.result.count,
      durationMs: Math.round(proposed.query.metadata.durationMs), failure: null, completedAt: new Date(proposed.query.metadata.completedAt),
      resultSummary: { availability: proposed.query.result.economicRead.availability,
        originalSourceVersions: proposed.query.result.economicRead.witnesses.map(ref => ref.versionId) },
    }).where(and(eq(schema.workQueryExecutions.tenantId, scope.tenantId), eq(schema.workQueryExecutions.id, execution.id),
      eq(schema.workQueryExecutions.status, "running"))).returning({ id: schema.workQueryExecutions.id });
    // A concurrent failure/late attempt cannot commit a reply beside a receipt
    // it no longer owns. Throwing rolls this existing transaction back in full.
    if (!finished) throw new ExactWorkIntakeConflict();
    return proposed;
  }, scope.userId);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireEmployeeOwner(ownerEmployeeId: string): void {
  if (!UUID_PATTERN.test(ownerEmployeeId)) throw new Error("canonical_human_principal_required");
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function conversationMessage(row: typeof schema.employeeConversationMessages.$inferSelect): EmployeeConversationMessage {
  return {
    id: row.id,
    threadId: row.threadId,
    sequence: row.sequence,
    role: row.role,
    channel: row.channel,
    originalText: row.originalText,
    instructionId: row.instructionId,
    workId: row.workId,
    workInputId: row.workInputId,
    resolutionSnapshot: row.resolutionSnapshot && typeof row.resolutionSnapshot === "object" ? row.resolutionSnapshot as Record<string, unknown> : null,
    resolutionProvenance: Array.isArray(row.resolutionProvenance) ? row.resolutionProvenance as Array<Record<string, unknown>> : [],
    companyTruthSnapshot: row.companyTruthSnapshot && typeof row.companyTruthSnapshot === "object" ? row.companyTruthSnapshot as Record<string, unknown> : null,
    outcomeRefs: Array.isArray(row.outcomeRefs) ? row.outcomeRefs as Array<Record<string, unknown>> : [],
    hydratedText: (row as typeof row & { hydratedText?: string | null }).hydratedText ?? null,
    createdAt: iso(row.createdAt),
  };
}

function conversationThread(row: typeof schema.employeeConversationThreads.$inferSelect): EmployeeConversationThreadSummary {
  const botPackId = OUTCOME_PACK_IDS.find(packId => {
    const prefix = botConversationPrefix(packId);
    return row.originTransportKey?.startsWith(prefix) && isUuid(row.originTransportKey.slice(prefix.length));
  });
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    revision: row.revision,
    activeWorkId: row.activeWorkId,
    activeObjectiveLoopId: row.activeObjectiveLoopId,
    lastActivityAt: iso(row.lastActivityAt),
    createdAt: iso(row.createdAt),
    ...(botPackId ? { botPackId } : {}),
  };
}

function botConversationPrefix(packId: OutcomePackId): string {
  return `centropy:bot:${packId}:`;
}

function personalMemory(row: typeof schema.employeePersonalMemories.$inferSelect): EmployeePersonalMemory {
  return {
    id: row.id,
    memoryType: row.memoryType,
    subjectKey: row.subjectKey,
    proposition: row.proposition,
    structuredValue: row.structuredValue as Record<string, unknown>,
    sourceThreadId: row.sourceThreadId,
    sourceMessageId: row.sourceMessageId,
    provenance: row.provenance as Record<string, unknown>,
    validFrom: iso(row.validFrom),
    supersededAt: row.supersededAt ? iso(row.supersededAt) : null,
    supersededById: row.supersededById,
  };
}

export interface CreateEmployeeConversationThreadParams {
  tenantId: string;
  ownerEmployeeId: string;
  title?: string;
  originTransportKey?: string;
  workId?: string;
  bot?: { packId: OutcomePackId; requestId: string };
}

export async function createEmployeeConversationThread(params: CreateEmployeeConversationThreadParams): Promise<EmployeeConversationThreadSummary> {
  requireEmployeeOwner(params.ownerEmployeeId);
  return withTenant(params.tenantId, async (db) => {
    const [principal] = await db.select({ id: schema.users.id }).from(schema.users).where(and(
      eq(schema.users.tenantId, params.tenantId),
      eq(schema.users.id, params.ownerEmployeeId),
      eq(schema.users.status, "active"),
    )).limit(1);
    if (!principal) throw new Error("canonical_human_principal_not_active");

    const [work] = params.workId ? await db.select({ id: schema.works.id, instruction: schema.works.initialInstruction }).from(schema.works).where(and(
      eq(schema.works.tenantId, params.tenantId), eq(schema.works.id, params.workId),
    )).limit(1) : [];
    if (params.workId && !work) throw new Error("conversation_work_not_found");
    const [objective] = work ? await db.select({ id: schema.workObjectiveLoops.id }).from(schema.workObjectiveLoops).where(and(
      eq(schema.workObjectiveLoops.tenantId, params.tenantId), eq(schema.workObjectiveLoops.workId, work.id),
    )).limit(1) : [];
    const originTransportKey = work ? `work-inspection:${work.id}`
      : params.bot ? botConversationPrefix(params.bot.packId) + params.bot.requestId
      : params.originTransportKey;
    let [existing] = work ? await db.select().from(schema.employeeConversationThreads).where(and(
      eq(schema.employeeConversationThreads.tenantId, params.tenantId),
      eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId),
      eq(schema.employeeConversationThreads.activeWorkId, work.id),
    )).orderBy(desc(schema.employeeConversationThreads.lastActivityAt), desc(schema.employeeConversationThreads.id)).limit(1) : [];

    if (!existing && originTransportKey) {
      [existing] = await db.select().from(schema.employeeConversationThreads).where(and(
        eq(schema.employeeConversationThreads.tenantId, params.tenantId),
        eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId),
        eq(schema.employeeConversationThreads.originTransportKey, originTransportKey),
      )).limit(1);
    }

    let activeReferences: Array<{ entityType: string; entityId: string }> = [];
    if (work && (!existing || existing.activeWorkId !== work.id || existing.activeObjectiveLoopId !== (objective?.id ?? null))) {
      const [input] = await db.select({ context: schema.workInputs.contextSnapshot }).from(schema.workInputs).where(currentWorkInputMatch(params.tenantId, work.id));
      const context = jsonObject(input?.context);
      const registered = await db.select({ type: schema.canonicalTruthRegistry.entityType }).from(schema.canonicalTruthRegistry)
        .where(sql`finnor_os.canonical_entity_work_attachable(${params.tenantId}::uuid, ${schema.canonicalTruthRegistry.entityType})`);
      const allowedTypes = new Set(registered.map(row => row.type));
      const excluded = new Set((Array.isArray(context.excludedEntities) ? context.excludedEntities : [])
        .map(value => { const ref = jsonObject(value); return `${ref.entityType}:${ref.entityId}`; }));
      const references = [context.businessRoot, context.focusedEntity, ...(Array.isArray(context.selectedEntities) ? context.selectedEntities : [])]
        .flatMap(value => {
          const ref = jsonObject(value);
          return typeof ref.entityType === "string" && allowedTypes.has(ref.entityType)
            && typeof ref.entityId === "string" && isUuid(ref.entityId) && !excluded.has(`${ref.entityType}:${ref.entityId}`)
            ? [{ entityType: ref.entityType, entityId: ref.entityId }] : [];
        });
      activeReferences = [...new Map(references.map(ref => [`${ref.entityType}:${ref.entityId}`, ref])).values()];
    }

    if (!existing) {
      const [created] = await db.insert(schema.employeeConversationThreads).values({
        tenantId: params.tenantId,
        ownerEmployeeId: params.ownerEmployeeId,
        title: params.title?.trim().slice(0, 500) || work?.instruction.slice(0, 120) || null,
        originTransportKey: originTransportKey?.slice(0, 500) || null,
        activeWorkId: work?.id ?? null,
        activeObjectiveLoopId: objective?.id ?? null,
        activeReferences,
      }).onConflictDoNothing().returning();
      if (created) return conversationThread(created);

      [existing] = await db.select().from(schema.employeeConversationThreads).where(and(
        eq(schema.employeeConversationThreads.tenantId, params.tenantId),
        eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId),
        eq(schema.employeeConversationThreads.originTransportKey, originTransportKey!),
      )).limit(1);
    }
    if (!existing) throw new Error("Unable to create conversation thread");
    if (work && (existing.activeWorkId !== work.id || existing.activeObjectiveLoopId !== (objective?.id ?? null))) {
      [existing] = await db.update(schema.employeeConversationThreads).set({
        activeWorkId: work.id, activeObjectiveLoopId: objective?.id ?? null,
        activeReferences, unresolvedReferences: [],
        revision: sql`${schema.employeeConversationThreads.revision}+1`, lastActivityAt: new Date(), updatedAt: new Date(),
      }).where(and(eq(schema.employeeConversationThreads.tenantId, params.tenantId), eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId), eq(schema.employeeConversationThreads.id, existing.id))).returning();
      if (!existing) throw new Error("conversation_thread_not_found");
    }
    return conversationThread(existing);
  }, params.ownerEmployeeId);
}

export async function listEmployeeConversationThreads(
  tenantId: string,
  ownerEmployeeId: string,
  limit = 30,
): Promise<EmployeeConversationThreadSummary[]> {
  requireEmployeeOwner(ownerEmployeeId);
  const boundedLimit = Math.max(1, Math.min(limit, 100));
  return withTenant(tenantId, async (db) => {
    const rows = await db.select().from(schema.employeeConversationThreads).where(and(
      eq(schema.employeeConversationThreads.tenantId, tenantId),
      eq(schema.employeeConversationThreads.ownerEmployeeId, ownerEmployeeId),
    )).orderBy(desc(schema.employeeConversationThreads.lastActivityAt), desc(schema.employeeConversationThreads.id)).limit(boundedLimit);
    return rows.map(conversationThread);
  }, ownerEmployeeId);
}

/** Employee-scoped keyset pagination, ordered by (activity timestamp, ID).
 * A cursor is only a position, never an authorization grant. All reads retain
 * the canonical tenant + exact employee-owner predicates.
 */
export interface EmployeeConversationThreadsPage {
  threads: EmployeeConversationThreadSummary[];
  nextCursor: string | null;
}

export async function pageEmployeeConversationThreads(params: {
  tenantId: string;
  ownerEmployeeId: string;
  limit?: number;
  cursor?: string;
  botPackId?: OutcomePackId;
}): Promise<EmployeeConversationThreadsPage> {
  requireEmployeeOwner(params.ownerEmployeeId);
  const limit = Math.max(1, Math.min(params.limit ?? 30, 100));
  const cursor = params.cursor === undefined ? null : decodeKeysetCursor(params.cursor);
  const threads = schema.employeeConversationThreads;
  return withTenant(params.tenantId, async db => {
    const rows = await db.select({ thread: threads, at: exactInstant(threads.lastActivityAt) }).from(threads).where(and(
      eq(threads.tenantId, params.tenantId),
      eq(threads.ownerEmployeeId, params.ownerEmployeeId),
      params.botPackId ? sql`starts_with(${threads.originTransportKey}, ${botConversationPrefix(params.botPackId)})` : undefined,
      cursor ? olderThan(threads.lastActivityAt, threads.id, cursor) : undefined,
    )).orderBy(desc(threads.lastActivityAt), desc(threads.id)).limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      threads: page.map(({ thread }) => conversationThread(thread)),
      nextCursor: rows.length > limit && last ? encodeKeysetCursor({ at: last.at, id: last.thread.id }) : null,
    };
  }, params.ownerEmployeeId);
}

export interface LoadedEmployeeConversationThread {
  thread: EmployeeConversationThreadSummary & {
    summaryThroughSequence: number;
    activeReferences: Array<Record<string, unknown>>;
    unresolvedReferences: Array<Record<string, unknown>>;
    outcomeRefs: Array<Record<string, unknown>>;
  };
  messages: EmployeeConversationMessage[];
}

/** Look up one private submission without creating a thread or truncating long histories. */
export async function readPrivateSubmission(params: {
  tenantId: string; ownerEmployeeId: string; threadId?: string | null; key: string;
}) {
  requireEmployeeOwner(params.ownerEmployeeId);
  const threads = schema.employeeConversationThreads, messages = schema.employeeConversationMessages;
  return withTenant(params.tenantId, async db => {
    const [user] = await db.select({ row: messages }).from(threads).innerJoin(messages,
      eq(messages.threadId, threads.id)).where(and(
      eq(threads.tenantId, params.tenantId), eq(threads.ownerEmployeeId, params.ownerEmployeeId),
      params.threadId ? eq(threads.id, params.threadId) : eq(threads.originTransportKey, `private-turn:${params.key}`),
      eq(messages.tenantId, params.tenantId), eq(messages.ownerEmployeeId, params.ownerEmployeeId),
      eq(messages.role, "user"), eq(messages.idempotencyKey, `user:${params.key}`),
    )).limit(1);
    if (!user?.row.instructionId || user.row.workId) return null;
    const { threadId, instructionId } = user.row;
    const replies = await db.select().from(messages).where(and(
      eq(messages.tenantId, params.tenantId), eq(messages.ownerEmployeeId, params.ownerEmployeeId),
      eq(messages.threadId, threadId), eq(messages.instructionId, instructionId),
      eq(messages.role, "assistant"), isNull(messages.workId),
      inArray(messages.idempotencyKey, [`assistant:${instructionId}`, `watch:${instructionId}`]),
    ));
    const reply = replies.find(row => row.idempotencyKey === `assistant:${instructionId}`);
    return { threadId, user: conversationMessage(user.row), reply: reply && conversationMessage(reply),
      hasWatch: replies.some(row => row.idempotencyKey === `watch:${instructionId}`) };
  }, params.ownerEmployeeId);
}

export async function loadEmployeeConversationThread(params: {
  tenantId: string;
  ownerEmployeeId: string;
  threadId: string;
  messageLimit?: number;
  beforeSequence?: number;
  throughSequence?: number;
}): Promise<LoadedEmployeeConversationThread | null> {
  requireEmployeeOwner(params.ownerEmployeeId);
  const messageLimit = Math.max(1, Math.min(params.messageLimit ?? 50, 200));
  return withTenant(params.tenantId, async (db) => {
    const [thread] = await db.select().from(schema.employeeConversationThreads).where(and(
      eq(schema.employeeConversationThreads.tenantId, params.tenantId),
      eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId),
      eq(schema.employeeConversationThreads.id, params.threadId),
    )).limit(1);
    if (!thread) return null;
    const before = params.beforeSequence && params.beforeSequence > 0
      ? sql`${schema.employeeConversationMessages.sequence} < ${Math.floor(params.beforeSequence)}`
      : sql`true`;
    const rows = await db.select().from(schema.employeeConversationMessages).where(and(
      eq(schema.employeeConversationMessages.tenantId, params.tenantId),
      eq(schema.employeeConversationMessages.ownerEmployeeId, params.ownerEmployeeId),
      eq(schema.employeeConversationMessages.threadId, params.threadId),
      before,
      params.throughSequence !== undefined ? sql`${schema.employeeConversationMessages.sequence} <= ${params.throughSequence}` : sql`true`,
    )).orderBy(desc(schema.employeeConversationMessages.sequence)).limit(messageLimit);
    // Stored conversation/memory is reference-only. The authenticated read owner
    // may project an exact answer after its current input/source/rights checks;
    // tenant membership alone cannot hydrate a historical Work outcome.
    return {
      thread: {
        ...conversationThread(thread),
        summaryThroughSequence: thread.summaryThroughSequence,
        activeReferences: Array.isArray(thread.activeReferences) ? thread.activeReferences as Array<Record<string, unknown>> : [],
        unresolvedReferences: Array.isArray(thread.unresolvedReferences) ? thread.unresolvedReferences as Array<Record<string, unknown>> : [],
        outcomeRefs: Array.isArray(thread.outcomeRefs) ? thread.outcomeRefs as Array<Record<string, unknown>> : [],
      },
      messages: rows.reverse().map(conversationMessage),
    };
  }, params.ownerEmployeeId);
}

function conversationObjectiveForWork(
  tenantId: string,
  workId: string | null | typeof schema.employeeConversationThreads.activeWorkId,
  objectiveLoopId?: string,
) {
  const objectiveFilter = objectiveLoopId === undefined ? sql`` : sql`AND ${schema.workObjectiveLoops.id} = ${objectiveLoopId}`;
  return sql<string | null>`(
    SELECT ${schema.workObjectiveLoops.id}
    FROM ${schema.workObjectiveLoops}
    WHERE ${schema.workObjectiveLoops.tenantId} = ${tenantId}
      AND ${schema.workObjectiveLoops.workId} = ${workId}
      ${objectiveFilter}
  )`;
}

export interface AppendEmployeeConversationMessageParams {
  tenantId: string;
  ownerEmployeeId: string;
  threadId: string;
  role: "user" | "assistant";
  channel: EmployeeConversationChannel;
  originalText: string;
  idempotencyKey: string;
  instructionId?: string;
  workId?: string;
  workInputId?: string;
  transportSessionId?: string;
  transportProvenance?: Record<string, unknown>;
  resolutionSnapshot?: Record<string, unknown>;
  resolutionProvenance?: Array<Record<string, unknown>>;
  companyTruthSnapshot?: Record<string, unknown>;
  outcomeRefs?: Array<Record<string, unknown>>;
}

export async function appendEmployeeConversationMessage(
  params: AppendEmployeeConversationMessageParams,
): Promise<{ message: EmployeeConversationMessage; duplicate: boolean }> {
  requireEmployeeOwner(params.ownerEmployeeId);
  const text = params.originalText;
  if (!text.trim() || Buffer.byteLength(text, "utf8") > 65_536) throw new Error("conversation_message_invalid");
  return withTenant(params.tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${schema.employeeConversationThreads} WHERE ${schema.employeeConversationThreads.id}=${params.threadId} AND ${schema.employeeConversationThreads.tenantId}=${params.tenantId} AND ${schema.employeeConversationThreads.ownerEmployeeId}=${params.ownerEmployeeId} FOR UPDATE`);
    const [thread] = await db.select({
      id: schema.employeeConversationThreads.id,
      title: schema.employeeConversationThreads.title,
    }).from(schema.employeeConversationThreads).where(and(
      eq(schema.employeeConversationThreads.id, params.threadId),
      eq(schema.employeeConversationThreads.tenantId, params.tenantId),
      eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId),
    )).limit(1);
    if (!thread) throw new Error("conversation_thread_not_found");
    const [existing] = await db.select().from(schema.employeeConversationMessages).where(and(
      eq(schema.employeeConversationMessages.threadId, params.threadId),
      eq(schema.employeeConversationMessages.idempotencyKey, params.idempotencyKey),
    )).limit(1);
    if (existing) return { message: conversationMessage(existing), duplicate: true };
    const [last] = await db.select({ sequence: schema.employeeConversationMessages.sequence }).from(schema.employeeConversationMessages).where(
      eq(schema.employeeConversationMessages.threadId, params.threadId),
    ).orderBy(desc(schema.employeeConversationMessages.sequence)).limit(1);
    const sequence = (last?.sequence ?? 0) + 1;
    const [created] = await db.insert(schema.employeeConversationMessages).values({
      tenantId: params.tenantId,
      ownerEmployeeId: params.ownerEmployeeId,
      threadId: params.threadId,
      sequence,
      role: params.role,
      channel: params.channel,
      authorEmployeeId: params.role === "user" ? params.ownerEmployeeId : null,
      originalText: text,
      instructionId: params.instructionId ?? null,
      workId: params.workId ?? null,
      workInputId: params.workInputId ?? null,
      idempotencyKey: params.idempotencyKey.slice(0, 500),
      transportSessionId: params.transportSessionId?.slice(0, 500) ?? null,
      transportProvenance: boundedJson(params.transportProvenance ?? {}, 16_000) as object,
      resolutionSnapshot: params.resolutionSnapshot ? boundedJson(params.resolutionSnapshot, 32_000) as object : null,
      resolutionProvenance: boundedJson(params.resolutionProvenance ?? [], 32_000) as object[],
      companyTruthSnapshot: params.companyTruthSnapshot ? boundedJson(params.companyTruthSnapshot, 32_000) as object : null,
      outcomeRefs: boundedJson(params.outcomeRefs ?? [], 32_000) as object[],
    }).returning();
    if (!created) throw new Error("Unable to append conversation message");
    const selectedWork = created.role === "user" ? created.workId : null;
    const now = new Date();
    await db.update(schema.employeeConversationThreads).set({
      ...(sequence === 1 && params.role === "user" && thread.title === null ? { title: text.replace(/\s+/g, " ").trim().slice(0, 120) } : {}),
      ...(selectedWork ? { activeWorkId: selectedWork, activeObjectiveLoopId: conversationObjectiveForWork(params.tenantId, selectedWork) } : {}),
      revision: sql`${schema.employeeConversationThreads.revision}+1`,
      lastActivityAt: now,
      updatedAt: now,
    }).where(eq(schema.employeeConversationThreads.id, params.threadId));
    return { message: conversationMessage(created), duplicate: false };
  }, params.ownerEmployeeId);
}

export async function updateEmployeeConversationThreadContext(params: {
  tenantId: string;
  ownerEmployeeId: string;
  threadId: string;
  activeReferences?: Array<Record<string, unknown>>;
  unresolvedReferences?: Array<Record<string, unknown>>;
  activeWorkId?: string | null;
  activeObjectiveLoopId?: string | null;
  outcomeRefs?: Array<Record<string, unknown>>;
  summary?: string | null;
  summaryThroughSequence?: number;
  throughSequence?: number;
  sourceUserMessage?: { id: string } | { instructionId: string };
}): Promise<void> {
  requireEmployeeOwner(params.ownerEmployeeId);
  await withTenant(params.tenantId, async (db) => {
    const source = params.sourceUserMessage;
    if (params.throughSequence !== undefined || source) {
      const locked = await db.execute(sql`SELECT id FROM ${schema.employeeConversationThreads} WHERE id=${params.threadId}
        AND tenant_id=${params.tenantId} AND owner_employee_id=${params.ownerEmployeeId} FOR UPDATE`);
      if (!locked.rows.length) throw new Error("conversation_thread_not_found");
      const [latest] = await db.select({
        id: schema.employeeConversationMessages.id,
        sequence: schema.employeeConversationMessages.sequence,
        instructionId: schema.employeeConversationMessages.instructionId,
      }).from(schema.employeeConversationMessages).where(and(
        eq(schema.employeeConversationMessages.threadId, params.threadId),
        eq(schema.employeeConversationMessages.role, "user"),
      )).orderBy(desc(schema.employeeConversationMessages.sequence)).limit(1);
      if (params.throughSequence !== undefined && latest && latest.sequence > params.throughSequence) return;
      if (source && (!latest || ("id" in source ? latest.id !== source.id : latest.instructionId !== source.instructionId))) return;
    }
    const changesSelection = params.activeWorkId !== undefined || params.activeObjectiveLoopId !== undefined;
    const selectedWork = params.activeWorkId === undefined ? schema.employeeConversationThreads.activeWorkId : params.activeWorkId;
    const selectedObjective = params.activeObjectiveLoopId === null ? null
      : conversationObjectiveForWork(params.tenantId, selectedWork, params.activeObjectiveLoopId);
    const now = new Date();
    const rows = await db.update(schema.employeeConversationThreads).set({
      ...(params.activeReferences ? { activeReferences: boundedJson(params.activeReferences, 64_000) as object[] } : {}),
      ...(params.unresolvedReferences ? { unresolvedReferences: boundedJson(params.unresolvedReferences, 32_000) as object[] } : {}),
      ...(params.activeWorkId !== undefined ? { activeWorkId: params.activeWorkId } : {}),
      ...(changesSelection ? { activeObjectiveLoopId: selectedObjective } : {}),
      ...(params.outcomeRefs ? { outcomeRefs: boundedJson(params.outcomeRefs, 64_000) as object[] } : {}),
      ...(params.summary !== undefined ? { summary: params.summary?.slice(0, 65_536) ?? null } : {}),
      ...(params.summaryThroughSequence !== undefined ? { summaryThroughSequence: Math.max(0, Math.floor(params.summaryThroughSequence)) } : {}),
      revision: sql`${schema.employeeConversationThreads.revision}+1`,
      lastActivityAt: now,
      updatedAt: now,
    }).where(and(
      eq(schema.employeeConversationThreads.tenantId, params.tenantId),
      eq(schema.employeeConversationThreads.ownerEmployeeId, params.ownerEmployeeId),
      eq(schema.employeeConversationThreads.id, params.threadId),
    )).returning({ id: schema.employeeConversationThreads.id });
    if (!rows.length) throw new Error("conversation_thread_not_found");
  }, params.ownerEmployeeId);
}

export async function updateEmployeeConversationMessageContext(params: {
  tenantId: string;
  ownerEmployeeId: string;
  threadId: string;
  messageId: string;
  workId?: string | null;
  workInputId?: string | null;
  resolutionSnapshot?: Record<string, unknown> | null;
  resolutionProvenance?: Array<Record<string, unknown>>;
  companyTruthSnapshot?: Record<string, unknown> | null;
  outcomeRefs?: Array<Record<string, unknown>>;
}): Promise<void> {
  requireEmployeeOwner(params.ownerEmployeeId);
  await withTenant(params.tenantId, async (db) => {
    const rows = await db.update(schema.employeeConversationMessages).set({
      ...(params.workId !== undefined ? { workId: params.workId } : {}),
      ...(params.workInputId !== undefined ? { workInputId: params.workInputId } : {}),
      ...(params.resolutionSnapshot !== undefined ? { resolutionSnapshot: params.resolutionSnapshot ? boundedJson(params.resolutionSnapshot, 32_000) as object : null } : {}),
      ...(params.resolutionProvenance ? { resolutionProvenance: boundedJson(params.resolutionProvenance, 32_000) as object[] } : {}),
      ...(params.companyTruthSnapshot !== undefined ? { companyTruthSnapshot: params.companyTruthSnapshot ? boundedJson(params.companyTruthSnapshot, 32_000) as object : null } : {}),
      ...(params.outcomeRefs ? { outcomeRefs: boundedJson(params.outcomeRefs, 32_000) as object[] } : {}),
    }).where(and(
      eq(schema.employeeConversationMessages.tenantId, params.tenantId),
      eq(schema.employeeConversationMessages.ownerEmployeeId, params.ownerEmployeeId),
      eq(schema.employeeConversationMessages.threadId, params.threadId),
      eq(schema.employeeConversationMessages.id, params.messageId),
    )).returning({ id: schema.employeeConversationMessages.id });
    if (!rows.length) throw new Error("conversation_message_not_found");
  }, params.ownerEmployeeId);
}

export async function searchEmployeeConversationMessages(params: {
  tenantId: string;
  ownerEmployeeId: string;
  query: string;
  threadId?: string;
  limit?: number;
  throughSequence?: number;
}): Promise<EmployeeConversationMessage[]> {
  requireEmployeeOwner(params.ownerEmployeeId);
  const terms = params.query.replace(/[^\p{L}\p{N}@._ -]+/gu, " ").trim().slice(0, 500);
  if (!terms) return [];
  const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
  return withTenant(params.tenantId, async (db) => {
    const rows = await db.select().from(schema.employeeConversationMessages).where(and(
      eq(schema.employeeConversationMessages.tenantId, params.tenantId),
      eq(schema.employeeConversationMessages.ownerEmployeeId, params.ownerEmployeeId),
      params.threadId ? eq(schema.employeeConversationMessages.threadId, params.threadId) : sql`true`,
      params.throughSequence !== undefined ? sql`${schema.employeeConversationMessages.sequence} <= ${params.throughSequence}` : sql`true`,
      sql`to_tsvector('simple',${schema.employeeConversationMessages.originalText}) @@ plainto_tsquery('simple',${terms})`,
    )).orderBy(desc(schema.employeeConversationMessages.createdAt)).limit(limit);
    return rows.map(conversationMessage);
  }, params.ownerEmployeeId);
}

export async function listEmployeePersonalMemories(params: {
  tenantId: string;
  ownerEmployeeId: string;
  subjectKey?: string;
  includeSuperseded?: boolean;
  limit?: number;
}): Promise<EmployeePersonalMemory[]> {
  requireEmployeeOwner(params.ownerEmployeeId);
  const limit = Math.max(1, Math.min(params.limit ?? 50, 200));
  return withTenant(params.tenantId, async (db) => {
    const rows = await db.select().from(schema.employeePersonalMemories).where(and(
      eq(schema.employeePersonalMemories.tenantId, params.tenantId),
      eq(schema.employeePersonalMemories.ownerEmployeeId, params.ownerEmployeeId),
      params.subjectKey ? eq(schema.employeePersonalMemories.subjectKey, params.subjectKey) : sql`true`,
      params.includeSuperseded ? sql`true` : isNull(schema.employeePersonalMemories.supersededAt),
    )).orderBy(desc(schema.employeePersonalMemories.validFrom)).limit(limit);
    return rows.map(personalMemory);
  }, params.ownerEmployeeId);
}

export async function rememberExplicitEmployeeMemory(params: {
  tenantId: string;
  ownerEmployeeId: string;
  sourceThreadId: string;
  sourceMessageId: string;
  role: "user" | "assistant";
  memoryType: "preference" | "proposition";
  subjectKey: string;
  proposition: string;
  structuredValue: Record<string, unknown>;
  provenance: Record<string, unknown>;
}): Promise<EmployeePersonalMemory | null> {
  requireEmployeeOwner(params.ownerEmployeeId);
  if (params.role !== "user") return null;
  if (!params.subjectKey.trim() || !params.proposition.trim()) throw new Error("personal_memory_invalid");
  return withTenant(params.tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${schema.employeeConversationThreads} WHERE ${schema.employeeConversationThreads.id}=${params.sourceThreadId} AND ${schema.employeeConversationThreads.ownerEmployeeId}=${params.ownerEmployeeId} FOR UPDATE`);
    const [current] = await db.select().from(schema.employeePersonalMemories).where(and(
      eq(schema.employeePersonalMemories.tenantId, params.tenantId),
      eq(schema.employeePersonalMemories.ownerEmployeeId, params.ownerEmployeeId),
      eq(schema.employeePersonalMemories.subjectKey, params.subjectKey),
      isNull(schema.employeePersonalMemories.supersededAt),
    )).limit(1);
    const structuredValue = boundedJson(params.structuredValue, 16_000) as object;
    if (current && current.proposition === params.proposition && JSON.stringify(current.structuredValue) === JSON.stringify(structuredValue)) {
      return personalMemory(current);
    }
    const id = randomUUID();
    const now = new Date();
    if (current) {
      await db.update(schema.employeePersonalMemories).set({ supersededAt: now, supersededById: id }).where(eq(schema.employeePersonalMemories.id, current.id));
    }
    const [created] = await db.insert(schema.employeePersonalMemories).values({
      id,
      tenantId: params.tenantId,
      ownerEmployeeId: params.ownerEmployeeId,
      sourceThreadId: params.sourceThreadId,
      sourceMessageId: params.sourceMessageId,
      memoryType: params.memoryType,
      subjectKey: params.subjectKey.slice(0, 500),
      proposition: params.proposition.slice(0, 10_000),
      structuredValue,
      provenance: boundedJson(params.provenance, 16_000) as object,
      validFrom: now,
    }).returning();
    if (!created) throw new Error("Unable to persist personal memory");
    return personalMemory(created);
  }, params.ownerEmployeeId);
}

export * from "./operational-deltas";
