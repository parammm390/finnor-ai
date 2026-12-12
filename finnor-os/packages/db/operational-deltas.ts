import { sql } from "drizzle-orm";
import type { CanonicalEntityRef, OperationalDelta, OperationalDeltaPage, OperationalDeltaPriority } from "@finnor/shared-types";
import { getPool, withTenant } from "./index";
import { connectWithExecutionDeadline, withDatabaseExecutionDeadline } from "./execution-deadline";

export const OPERATIONAL_DELTA_RETENTION_DAYS = 7;
export const OPERATIONAL_DELTA_MAX_PAGE = 250;

export class OperationalCursorError extends Error {
  constructor(public readonly code: "invalid_cursor" | "scope_mismatch") {
    super(code === "invalid_cursor" ? "Invalid operational delta cursor" : "Operational delta cursor belongs to a different tenant scope");
  }
}

export interface DecodedOperationalCursor { scope: string; seq: bigint }

export function encodeOperationalCursor(scope: string, seq: bigint): string {
  return `${scope}:${seq.toString()}`;
}

export function decodeOperationalCursor(value: string): DecodedOperationalCursor {
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):(0|[1-9][0-9]*)$/i.exec(value);
  if (!match) throw new OperationalCursorError("invalid_cursor");
  return { scope: match[1]!, seq: BigInt(match[2]!) };
}

interface DeltaRow extends Record<string, unknown> {
  seq: string;
  change_type: string;
  priority: OperationalDeltaPriority;
  entity_refs: unknown;
  work_id: string | null;
  projection_tags: string[];
  occurred_at: Date | string;
}

function safeRefs(value: unknown): CanonicalEntityRef[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    return typeof row.entityType === "string" && typeof row.entityId === "string"
      ? [{ entityType: row.entityType, entityId: row.entityId } as CanonicalEntityRef]
      : [];
  });
}

/** Reads one RLS-scoped replay page. A missing cursor deliberately establishes at
 * the current high-water mark rather than replaying a tenant's full retained past. */
export async function readOperationalDeltas(
  tenantId: string,
  cursorValue?: string | null,
  requestedLimit = OPERATIONAL_DELTA_MAX_PAGE,
): Promise<OperationalDeltaPage> {
  const limit = Math.max(1, Math.min(Math.trunc(requestedLimit) || OPERATIONAL_DELTA_MAX_PAGE, OPERATIONAL_DELTA_MAX_PAGE));
  const decoded = cursorValue ? decodeOperationalCursor(cursorValue) : null;
  return withTenant(tenantId, async (db) => {
    const cursorResult = await db.execute<{ scope: string; last_seq: string }>(sql`
      SELECT scope,last_seq::text FROM finnor_os.ensure_operational_delta_cursor(${tenantId}::uuid)
    `);
    const state = cursorResult.rows[0];
    if (!state) throw new Error("Operational cursor could not be established");
    if (decoded && decoded.scope !== state.scope) throw new OperationalCursorError("scope_mismatch");
    const highWater = BigInt(state.last_seq);
    if (!decoded) {
      return {
        status: "ok",
        cursor: encodeOperationalCursor(state.scope, highWater),
        deltas: [],
        hasMore: false,
        retentionDays: OPERATIONAL_DELTA_RETENTION_DAYS,
      };
    }

    const minimumResult = await db.execute<{ minimum: string | null }>(sql`
      SELECT min(seq)::text AS minimum FROM finnor_os.operational_deltas WHERE tenant_id=${tenantId}::uuid
    `);
    const minimum = minimumResult.rows[0]?.minimum ? BigInt(minimumResult.rows[0]!.minimum!) : highWater + 1n;
    if (decoded.seq < minimum - 1n) {
      return {
        status: "resync_required",
        cursor: encodeOperationalCursor(state.scope, highWater),
        deltas: [],
        hasMore: false,
        retentionDays: OPERATIONAL_DELTA_RETENTION_DAYS,
      };
    }

    const result = await db.execute<DeltaRow>(sql`
      SELECT d.seq::text,d.change_type,d.priority,d.entity_refs,d.work_id,d.projection_tags,d.occurred_at
      FROM finnor_os.operational_deltas AS d
      WHERE d.tenant_id=${tenantId}::uuid AND d.seq>${decoded.seq.toString()}::bigint
      ORDER BY d.seq ASC LIMIT ${limit + 1}
    `);
    const hasMore = result.rows.length > limit;
    const rows = result.rows.slice(0, limit);
    const deltas: OperationalDelta[] = rows.map((row) => ({
      cursor: encodeOperationalCursor(state.scope, BigInt(row.seq)),
      changeType: row.change_type,
      priority: row.priority,
      entityRefs: safeRefs(row.entity_refs),
      workId: row.work_id,
      projectionTags: row.projection_tags.slice(0, 16),
      occurredAt: row.occurred_at instanceof Date ? row.occurred_at.toISOString() : new Date(row.occurred_at).toISOString(),
    }));
    return {
      status: "ok",
      cursor: deltas.at(-1)?.cursor ?? encodeOperationalCursor(state.scope, decoded.seq),
      deltas,
      hasMore,
      retentionDays: OPERATIONAL_DELTA_RETENTION_DAYS,
    };
  });
}


// Only compare PostgreSQL visibility cuts from the same running primary and
// database. Standbys and connections without a TCP server identity take the
// canonical scoped read. This value stays inside the gateway.
const primarySnapshot = `CASE
  WHEN pg_catalog.pg_is_in_recovery() OR pg_catalog.inet_server_addr() IS NULL THEN NULL
  ELSE pg_catalog.json_build_array(
    pg_catalog.current_database(), pg_catalog.inet_server_addr(), pg_catalog.inet_server_port(),
    extract(epoch FROM pg_catalog.pg_postmaster_start_time()), pg_catalog.pg_current_snapshot()::text
  )::text END`;

/** Cheap negative proof for periodic reconciliation. Equality can only skip a
 * checkpoint that already observed the same committed transaction visibility.
 * This query reads no tenant data and runs on the existing read pool. */
export async function readOperationalDeltaSnapshot(deadline: number): Promise<string | null> {
  return withDatabaseExecutionDeadline(deadline, async () => {
    const client = await connectWithExecutionDeadline(getPool());
    try {
      const result = await client.query<{ snapshot: string | null }>(
        `SELECT ${primarySnapshot} AS snapshot`,
      );
      return result.rows[0]?.snapshot ?? null;
    } finally {
      client.release();
    }
  });
}

/** One-statement, RLS-scoped durable checkpoint for shared SSE admission/tailing.
 * A deletion generation changes even when time-based retention removes a middle
 * row and min(seq) remains unchanged. The generation is committed in the same
 * transaction as the deleted operational rows (migration 0217). */
export interface OperationalDeltaCheckpoint {
  scope: string;
  cursor: string;
  highWater: bigint;
  minimum: bigint;
  retentionRevision: string;
  snapshot: string | null;
  activeViewers: ReadonlySet<string>;
}

export interface OperationalDeltaViewer {
  userId: string;
  email: string;
  session?: { id: string; subject: string };
}

export function operationalDeltaViewerKey(viewer: OperationalDeltaViewer): string {
  return JSON.stringify([viewer.userId, viewer.email, viewer.session?.id ?? null, viewer.session?.subject ?? null]);
}

function watchViewer(tenantId: string, viewer: OperationalDeltaViewer, position: number) {
  return { position, tenant_id: tenantId, principal_id: viewer.userId, email: viewer.email,
    session_id: viewer.session?.id ?? null, subject: viewer.session?.subject ?? null };
}

export interface OperationalWatchRequest {
  tenantId: string;
  checkpoint: OperationalDeltaCheckpoint;
  viewers: readonly OperationalDeltaViewer[];
}

/** Check known watermarks and exact session bindings without reading payloads or
 * opening a transaction per tenant. Positions are local to this request. */
export async function readOperationalWatchProof(requests: readonly OperationalWatchRequest[], deadline: number) {
  const viewers = requests.flatMap(({ tenantId, viewers }, watch) => viewers.map(viewer => ({ tenantId, viewer, watch })));
  const marks = requests.map(({ tenantId, checkpoint }, position) => ({
    position, tenant_id: tenantId, scope: checkpoint.scope, high_water: checkpoint.highWater.toString(),
    retention_revision: checkpoint.retentionRevision,
  }));
  const result = await withDatabaseExecutionDeadline(deadline, async () => {
    const client = await connectWithExecutionDeadline(getPool());
    try {
      return await client.query<{ snapshot: string | null; active_positions: number[]; unchanged_positions: number[] }>(
        `SELECT ${primarySnapshot} AS snapshot, proof.*
         FROM finnor_os.prove_operational_watch($1::jsonb, $2::jsonb) proof`,
        [JSON.stringify(viewers.map(({ tenantId, viewer }, position) => watchViewer(tenantId, viewer, position))), JSON.stringify(marks)],
      );
    } finally {
      client.release();
    }
  });
  const row = result.rows[0];
  if (!row) throw new Error("Missing operational watch proof");
  const active = requests.map(() => new Set<string>());
  for (const position of row.active_positions) {
    const { viewer, watch } = viewers[position]!;
    active[watch]!.add(operationalDeltaViewerKey(viewer));
  }
  return { snapshot: row.snapshot, active, unchanged: new Set(row.unchanged_positions) };
}

export async function readOperationalDeltaCheckpoint(
  tenantId: string,
  viewers: readonly OperationalDeltaViewer[] = [],
): Promise<OperationalDeltaCheckpoint> {
  return withTenant(tenantId, async (db) => {
    // The STABLE identity and session lookup shares the cursor read's snapshot.
    const activeViewers = viewers.length ? sql`(
      SELECT active_positions FROM finnor_os.prove_operational_watch(
        ${JSON.stringify(viewers.map((viewer, position) => watchViewer(tenantId, viewer, position)))}::jsonb,'[]'::jsonb)
    )` : sql`ARRAY[]::int[]`;
    const read = () => db.execute<{
      scope: string;
      high_water: string;
      minimum: string | null;
      retention_revision: string;
      snapshot: string | null;
      active_viewers: number[];
    }>(sql`
      SELECT state.scope, state.last_seq::text AS high_water, ${sql.raw(primarySnapshot)} AS snapshot,
        (SELECT min(seq)::text FROM finnor_os.operational_deltas WHERE tenant_id=${tenantId}::uuid) AS minimum,
        COALESCE(
          (SELECT revision::text FROM finnor_os.operational_delta_retention_revision
             WHERE tenant_id=${tenantId}::uuid),
          '0'
        ) AS retention_revision, ${activeViewers} AS active_viewers
      FROM finnor_os.tenant_operational_delta_cursors AS state
      WHERE state.tenant_id=${tenantId}::uuid
    `);
    let row = (await read()).rows[0];
    if (!row) {
      await db.execute(sql`SELECT finnor_os.ensure_operational_delta_cursor(${tenantId}::uuid)`);
      row = (await read()).rows[0];
    }
    if (!row) throw new Error("Operational delta checkpoint missing");
    const highWater = BigInt(row.high_water);
    return {
      scope: row.scope,
      cursor: encodeOperationalCursor(row.scope, highWater),
      highWater,
      minimum: row.minimum === null ? highWater + 1n : BigInt(row.minimum),
      retentionRevision: row.retention_revision,
      snapshot: row.snapshot,
      activeViewers: new Set(row.active_viewers.map(position => operationalDeltaViewerKey(viewers[position]!))),
    };
  });
}
