import { sql } from "drizzle-orm";
import type { CanonicalEntityRef, OperationalDelta, OperationalDeltaPage, OperationalDeltaPriority } from "@finnor/shared-types";
import { employeeVisibleWork, getPool, withTenant, works } from "./index";
import { connectWithExecutionDeadline, withDatabaseExecutionDeadline } from "./execution-deadline";

export const OPERATIONAL_DELTA_RETENTION_DAYS = 7;
export const OPERATIONAL_DELTA_MAX_PAGE = 250;

export class OperationalCursorError extends Error {
  constructor(public readonly code: "invalid_cursor" | "scope_mismatch") {
    super(code === "invalid_cursor" ? "Invalid operational delta cursor" : "Operational delta cursor belongs to a different tenant scope");
  }
}

/** Distinct from a database error, invalid identity or expired read budget. */
export class OperationalCheckpointConflict extends Error {
  constructor() {
    super("Watch checkpoint changed during verification");
    this.name = "OperationalCheckpointConflict";
  }
}

export interface DecodedOperationalCursor { scope: string; seq: bigint }

export function encodeOperationalCursor(scope: string, seq: bigint): string {
  return `${scope}:${seq.toString()}`;
}

export function decodeOperationalCursor(value: string): DecodedOperationalCursor {
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):(0|[1-9][0-9]*)$/i.exec(value);
  if (!match || match[2]!.length > 19 || BigInt(match[2]!) > 9223372036854775807n) throw new OperationalCursorError("invalid_cursor");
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

/** Work references survive a nullable work_id (e.g. ON DELETE SET NULL).
 * A multi-source invalidation requires visibility of every referenced Work. */
export function operationalWorkIds(delta: OperationalDelta): string[] {
  const ids = delta.workId ? [delta.workId] : [];
  for (const ref of delta.entityRefs) {
    if (ref.entityType === "work" && !ids.includes(ref.entityId)) ids.push(ref.entityId);
  }
  return ids;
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
    // One snapshot for scope, retention and page. The LEFT JOIN keeps
    // the watermark on an empty page, without a write on every replay.
    const read = () => db.execute<DeltaRow & { scope: string; last_seq: string; minimum: string | null }>(sql`
      SELECT c.scope,c.last_seq::text,
        (SELECT min(seq)::text FROM finnor_os.operational_deltas WHERE tenant_id=c.tenant_id) AS minimum,
        d.seq::text,d.change_type,d.priority,d.entity_refs,d.work_id,d.projection_tags,d.occurred_at
      FROM finnor_os.tenant_operational_delta_cursors c
      LEFT JOIN LATERAL (
        SELECT seq,change_type,priority,entity_refs,work_id,projection_tags,occurred_at
        FROM finnor_os.operational_deltas
        WHERE tenant_id=c.tenant_id AND seq>${decoded?.seq.toString() ?? null}::bigint
        ORDER BY seq LIMIT ${limit + 1}
      ) d ON true
      WHERE c.tenant_id=${tenantId}::uuid ORDER BY d.seq
    `);
    let result = await read();
    if (!result.rows.length) {
      await db.execute(sql`SELECT finnor_os.ensure_operational_delta_cursor(${tenantId}::uuid)`);
      result = await read();
    }
    const state = result.rows[0];
    if (!state) throw new Error("Operational cursor could not be established");
    if (decoded && decoded.scope !== state.scope) throw new OperationalCursorError("scope_mismatch");
    const highWater = BigInt(state.last_seq);
    if (decoded && decoded.seq > highWater) throw new OperationalCursorError("invalid_cursor");
    const minimum = state.minimum === null ? highWater + 1n : BigInt(state.minimum);
    if (!decoded || decoded.seq < minimum - 1n) {
      return {
        status: decoded ? "resync_required" : "ok",
        cursor: encodeOperationalCursor(state.scope, highWater),
        deltas: [],
        hasMore: false,
        retentionDays: OPERATIONAL_DELTA_RETENTION_DAYS,
      };
    }
    const hasMore = result.rows.length > limit;
    const rows = state.seq === null ? [] : result.rows.slice(0, limit);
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
        // Acquiring the same relation locks matters. A transaction can block
        // the ledger before it advances the visible transaction horizon.
        // Use independent constant-false subqueries to avoid planning a join
        // across the RLS policies of all watched relations on every poll.
        `SELECT ${primarySnapshot} AS snapshot
         WHERE NOT EXISTS (SELECT FROM finnor_os.tenant_operational_delta_cursors WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.operational_deltas WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.users WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.auth_delivery_sessions WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.employee_role_assignments WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.role_authority_grants WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.domain_policies WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.authority_states WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.employee_roles WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.operational_delta_retention_revision WHERE FALSE)
           AND NOT EXISTS (SELECT FROM finnor_os.works WHERE FALSE)`,
      );
      return result.rows[0]?.snapshot ?? null;
    } finally {
      client.release();
    }
  });
}

/** Principal and tenant RLS-scoped durable checkpoint for shared SSE admission/tailing.
 * A deletion generation changes even when time-based retention removes a middle
 * row and min(seq) remains unchanged. The generation is committed in the same
 * transaction as the deleted operational rows (migration 0207). */
export interface OperationalDeltaCheckpoint {
  scope: string;
  cursor: string;
  highWater: bigint;
  minimum: bigint;
  retentionRevision: string;
  snapshot: string | null;
  activeViewers: ReadonlySet<string>;
  visibility: ReadonlyMap<string, ViewerVisibility>;
  validBefore: number;
  batchProof: boolean;
  policyVersion: string;
}

interface ViewerVisibility {
  revision: number;
  workRevision: string;
  membership?: ReadonlySet<string>;
  role: string;
  version: string;
  visibleWork: ReadonlySet<string>;
}

export interface OperationalDeltaViewer {
  userId: string;
  email: string;
  role?: string;
  session?: { id: string; subject: string };
}

export function operationalDeltaViewerKey(viewer: OperationalDeltaViewer): string {
  return JSON.stringify([viewer.userId, viewer.email, viewer.role ?? null, viewer.session?.id ?? null, viewer.session?.subject ?? null]);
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
    retention_revision: checkpoint.retentionRevision, policy_version: checkpoint.policyVersion,
  }));
  const identities = viewers.map(({ tenantId, viewer, watch }, position) => {
    const prior = requests[watch]!.checkpoint.visibility.get(operationalDeltaViewerKey(viewer));
    return { ...watchViewer(tenantId, viewer, position), role: prior?.role, revision: prior?.revision, work_revision: prior?.workRevision };
  });
  const result = await withDatabaseExecutionDeadline(deadline, async () => {
    const client = await connectWithExecutionDeadline(getPool());
    try {
      return await client.query<{ snapshot: string | null; active_positions: number[]; unchanged_positions: number[] }>(
        `SELECT ${primarySnapshot} AS snapshot, proof.active_positions, proof.unchanged_positions
         FROM finnor_os.prove_operational_watch_v2($1::jsonb, $2::jsonb) proof`,
        [JSON.stringify(identities), JSON.stringify(marks)],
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

/** Check one principal per RLS transaction. The delivery table is principal
 * scoped, so a missing row under another user's GUC is never proof of access.
 * The shared tail contains only invalidations. The employee predicate is
 * applied again to the exact Work ids before live, replay and drain egress. */
export async function readOperationalDeltaCheckpoint(
  tenantId: string,
  viewers: readonly OperationalDeltaViewer[] = [],
  workIds: readonly string[] = [],
): Promise<OperationalDeltaCheckpoint> {
  const groups = new Map<string, OperationalDeltaViewer[]>();
  for (const viewer of viewers) {
    const group = groups.get(viewer.userId) ?? [];
    group.push(viewer);
    groups.set(viewer.userId, group);
  }
  const principalCut = (group: OperationalDeltaViewer[]) => withTenant(tenantId, async db => {
    const principal = group[0]?.userId;
    // During a rolling upgrade the old database has no generation table.
    // Compare the exact visible membership instead. Do not cache availability
    // across transactions, pool changes or restoration of a different schema.
    const installed = principal && (await db.execute<{ present: boolean }>(sql`
      SELECT to_regclass('finnor_os.work_visibility_revisions') IS NOT NULL
        AND to_regprocedure('finnor_os.prove_operational_watch_v2(jsonb,jsonb)') IS NOT NULL AS present
    `)).rows[0]?.present;
    const membership = installed ? sql`coalesce(wr.revision,0)::text`
      : principal ? sql`(SELECT coalesce(string_agg(${works.id}::text,',' ORDER BY ${works.id}),'')
          FROM ${works} WHERE ${works.tenantId}=u.tenant_id AND ${employeeVisibleWork(principal)})` : sql`NULL`;
    const permissions = principal ? sql`
      LEFT JOIN LATERAL (
        SELECT u.role, coalesce(a.revision,1) AS revision, ${membership} AS work_revision,
          ARRAY(SELECT v.position FROM jsonb_to_recordset(
              ${JSON.stringify(group.map((v, i) => ({ ...watchViewer(tenantId, v, i), role: v.role })))}::jsonb
            ) v(position int,email text,session_id uuid,subject text,role text)
            JOIN LATERAL finnor_os.resolve_authenticated_identity(v.email) actor
              ON actor.user_id=u.id AND actor.tenant_id=u.tenant_id AND actor.user_role=v.role
            JOIN finnor_os.auth_delivery_sessions d ON d.tenant_id=u.tenant_id AND d.principal_id=u.id
              AND d.session_id=v.session_id AND d.subject=v.subject AND d.revoked_at IS NULL
              AND d.expires_at>statement_timestamp()) AS active,
          (SELECT min(d.expires_at) FROM finnor_os.auth_delivery_sessions d
            WHERE d.tenant_id=u.tenant_id AND d.principal_id=u.id AND d.revoked_at IS NULL
              AND d.session_id=ANY(${sql.param(group.flatMap(v => v.session ? [v.session.id] : []))}::uuid[])
              AND d.expires_at>statement_timestamp()) AS session_boundary,
          (SELECT min(t) FROM finnor_os.employee_role_assignments r
            CROSS JOIN LATERAL (VALUES (r.effective_from),(r.expires_at)) boundary(t)
            WHERE r.tenant_id=u.tenant_id AND r.employee_id=u.id AND r.active AND t>statement_timestamp()) AS boundary,
          (SELECT coalesce(string_agg(concat_ws('/',r.id,r.xmin,er.xmin,g.id,g.xmin),',' ORDER BY r.id,g.id),'')
            FROM finnor_os.employee_role_assignments r
            JOIN finnor_os.employee_roles er ON er.tenant_id=r.tenant_id AND er.id=r.role_id AND er.active
            LEFT JOIN finnor_os.role_authority_grants g ON g.tenant_id=r.tenant_id AND g.role_id=r.role_id
            WHERE r.tenant_id=u.tenant_id AND r.employee_id=u.id AND r.active
              AND r.effective_from<=statement_timestamp() AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())) AS effective,
          ${workIds.length ? sql`ARRAY(SELECT ${works.id} FROM ${works}
            WHERE ${works.tenantId}=u.tenant_id AND ${works.id}=ANY(${sql.param(workIds)}::uuid[])
              AND ${employeeVisibleWork(principal)})` : sql`ARRAY[]::uuid[]`} AS visible
        FROM finnor_os.users u LEFT JOIN finnor_os.authority_states a ON a.tenant_id=u.tenant_id
        ${installed ? sql`LEFT JOIN finnor_os.work_visibility_revisions wr ON wr.tenant_id=u.tenant_id AND wr.principal_id=u.id` : sql``}
        WHERE u.id=${principal}::uuid AND u.tenant_id=state.tenant_id AND u.status='active'
          AND u.role IN ('owner','participant')
      ) rights ON true` : sql``;
    const read = () => db.execute<{
      scope: string; high_water: string; minimum: string | null; retention_revision: string;
      snapshot: string | null; policy_version: string; batch_proof: boolean; role: string; revision: number; work_revision: string; effective: string;
      active: number[] | null; visible: string[]; until_ms: number | null;
    }>(sql`
      SELECT state.scope, state.last_seq::text AS high_water, ${sql.raw(primarySnapshot)} AS snapshot,
        (${!!installed} AND to_regprocedure('finnor_os.prove_operational_watch_v2(jsonb,jsonb)') IS NOT NULL) AS batch_proof,
        policies.version AS policy_version,
        ${principal ? sql`rights.*, floor(extract(epoch FROM least(rights.boundary,rights.session_boundary,policies.boundary))*1000)::float8 AS until_ms,` : sql``}
        (SELECT min(seq)::text FROM finnor_os.operational_deltas WHERE tenant_id=state.tenant_id) AS minimum,
        COALESCE((SELECT revision::text FROM finnor_os.operational_delta_retention_revision
          WHERE tenant_id=state.tenant_id),'0') AS retention_revision
      FROM finnor_os.tenant_operational_delta_cursors state ${permissions}
      CROSS JOIN LATERAL (
        SELECT coalesce(string_agg(concat_ws('/',p.id,p.xmin,p.version,p.effective_from<=statement_timestamp()),
          ',' ORDER BY p.id),'') AS version,
          min(p.effective_from) FILTER (WHERE p.effective_from>statement_timestamp()) AS boundary
        FROM finnor_os.domain_policies p WHERE p.tenant_id=state.tenant_id AND p.active
      ) policies
      WHERE state.tenant_id=${tenantId}::uuid
    `);
    let row = (await read()).rows[0];
    if (!row) {
      await db.execute(sql`SELECT finnor_os.ensure_operational_delta_cursor(${tenantId}::uuid)`);
      row = (await read()).rows[0];
    }
    if (!row) throw new Error("Operational delta checkpoint missing");
    return { row, group };
  }, group[0]?.userId);

  const pending = groups.size ? [...groups.values()] : [[]];
  // A reconnect can straddle a commit. Promise completion order says
  // nothing about which principal read the older ledger. Never publish a
  // mixture or disconnect a peer merely because one read won that race.
  // Keep one RLS transaction per principal and the caller's original timeout.
  type Cut = Awaited<ReturnType<typeof principalCut>>;
  const collect = async (): Promise<Cut[]> => {
    const rows: Cut[] = [];
    for (let i = 0; i < pending.length; i += 4) {
      rows.push(...await Promise.all(pending.slice(i, i + 4).map(principalCut)));
    }
    return rows;
  };
  const coherent = async () => {
    let prior: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const cuts = await collect();
      const first = cuts[0]?.row;
      if (!first) throw new Error("Missing Watch checkpoint");
      if (cuts.some(({ row }) => row.scope !== first.scope || row.high_water !== first.high_water ||
          row.minimum !== first.minimum || row.retention_revision !== first.retention_revision ||
          row.policy_version !== first.policy_version || row.batch_proof !== first.batch_proof)) {
        prior = undefined;
        continue;
      }
      if (cuts.length === 1 || (first.snapshot && cuts.every(({ row }) => row.snapshot === first.snapshot))) {
        return { cuts, first, snapshot: first.snapshot };
      }
      // A quiet reassignment may leave the cursor unchanged. If snapshots
      // differ (including unrelated commits), require two consecutive reads
      // agreeing on every scoped result. Never cache this as a quiet proof.
      const signature = JSON.stringify(cuts.map(({ row }) => ({ ...row, snapshot: null })));
      if (signature === prior) return { cuts, first, snapshot: null };
      prior = signature;
    }
    throw new OperationalCheckpointConflict();
  };
  const { cuts, first, snapshot } = await coherent();
  const visibility = new Map<string, ViewerVisibility>();
  let validBefore = Infinity;
  for (const { row, group } of cuts) {
    validBefore = Math.min(validBefore, row.until_ms ?? Infinity);
    const visibleWork = new Set(row.visible);
    const membership = row.batch_proof ? undefined : new Set(row.work_revision ? row.work_revision.split(",") : []);
    for (const index of row.active ?? []) {
      const viewer = group[index]!;
      visibility.set(operationalDeltaViewerKey(viewer), {
        role: row.role, revision: row.revision, workRevision: row.work_revision, visibleWork, membership,
        version: JSON.stringify([row.role, row.effective, row.policy_version, row.batch_proof ? row.work_revision : null]),
      });
    }
  }
  const highWater = BigInt(first.high_water);
  return {
    scope: first.scope, cursor: encodeOperationalCursor(first.scope, highWater), highWater,
    minimum: first.minimum === null ? highWater + 1n : BigInt(first.minimum),
    retentionRevision: first.retention_revision, snapshot, validBefore,
    batchProof: first.batch_proof && !workIds.length, policyVersion: first.policy_version,
    activeViewers: new Set(visibility.keys()), visibility,
  };
}
