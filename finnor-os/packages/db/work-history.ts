import { sql, type SQL } from "drizzle-orm";
import { exactInstant, newerThan, type ExactInstant, type KeysetPosition } from "./keyset";
import type { Db } from "./index";
import type { workEvents } from "./schema";

type WorkEvent = typeof workEvents.$inferSelect;
type RawWorkEvent = Omit<WorkEvent, "createdAt"> & { createdAt: string };

function mapWorkEvent(row: RawWorkEvent): WorkEvent {
  return { ...row, createdAt: new Date(row.createdAt) };
}

const eventColumns = sql`e.id, e.tenant_id AS "tenantId", e.work_id AS "workId", e.seq,
  e.event_type AS "eventType", e.from_status AS "fromStatus", e.to_status AS "toStatus",
  e.payload, e.created_at AS "createdAt"`;

function uuidArray(ids: string[]) {
  return sql`ARRAY[${sql.join(ids.map(id => sql`${id}::uuid`), sql`,`)}]::uuid[]`;
}

/** Use only after the caller has established its existing Work visibility. */
interface WorkHistoryOptions {
  limit?: number;
  newest?: boolean;
  types?: string[];
  excludeType?: string;
  workInputId?: string;
}

export function workHistoryRows(tenantId: string, workIds: string[], options: WorkHistoryOptions = {}) {
  const { types, limit, newest, excludeType, workInputId } = options;
  const typeArray = types ? sql`ARRAY[${sql.join(types.map(type => sql`${type}`), sql`,`)}]::text[]` : sql`NULL::text[]`;
  return sql`finnor_os.work_history_rows(${tenantId}::uuid, ${uuidArray(workIds)}, ${typeArray},
    ${limit ?? null}::int, ${newest ?? false}::boolean, ${excludeType ?? null}::text, ${workInputId ?? null}::uuid)`;
}

export function workEventSequence(tenantId: string, workId: string): SQL<number> {
  return sql<number>`finnor_os.work_event_sequence(${tenantId}::uuid, ${workId}::uuid)`;
}

/** Work mutation owners hold the existing Work row fence when using this expression. */
export function nextWorkEventSequence(tenantId: string, workId: string): SQL<number> {
  return sql<number>`${workEventSequence(tenantId, workId)} + 1`;
}

export async function readWorkHistory(db: Db, tenantId: string, workIds: string[], options: WorkHistoryOptions & { limit: number }): Promise<WorkEvent[]> {
  if (workIds.length === 0) return [];
  const order = options.newest ? sql`DESC` : sql`ASC`;
  const { rows } = await db.execute<RawWorkEvent>(sql`
    SELECT ${eventColumns}
    FROM ${workHistoryRows(tenantId, workIds, options)} e
    ORDER BY e.seq ${order}, e.id ${order} LIMIT ${options.limit}
  `);
  return rows.map(mapWorkEvent);
}

export async function readWorkActivity(db: Db, tenantId: string, cursor: KeysetPosition | null, limit: number) {
  const { rows } = await db.execute<RawWorkEvent & { at: ExactInstant }>(sql`
    WITH hot AS MATERIALIZED (
      SELECT * FROM finnor_os.work_events
      WHERE tenant_id = ${tenantId}::uuid
        ${cursor ? sql`AND ${newerThan(sql`created_at`, sql`id`, cursor)}` : sql``}
      ORDER BY created_at, id LIMIT ${limit}
    ), upper_bound AS (
      SELECT created_at, id FROM hot ORDER BY created_at, id OFFSET ${limit - 1}
    ), merged AS (
      SELECT * FROM hot
      UNION ALL
      SELECT * FROM finnor_os.archived_work_activity(
        ${tenantId}::uuid, ${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid,
        (SELECT created_at FROM upper_bound), (SELECT id FROM upper_bound), ${limit}
      )
    )
    SELECT ${eventColumns}, ${exactInstant(sql`e.created_at`)} AS at
    FROM merged e ORDER BY e.created_at, e.id LIMIT ${limit}
  `);
  return rows.map(({ at, ...row }) => ({ row: mapWorkEvent(row), at }));
}
