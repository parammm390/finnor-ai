import { and, asc, eq, getTableColumns, sql, type SQLWrapper } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Db } from "./index";
import { MAX_WORK_AGGREGATE_ROWS } from "./read-limits";
import { workEntityLinks, workEventWaits, workforceAssignments, workRecoveryDecisions, workWakeClaims } from "./schema";

type JsonRow = Record<string, unknown>;

function timelineArray(query: SQLWrapper, time: string) {
  return sql`coalesce((SELECT jsonb_agg(r ORDER BY r.${sql.identifier(time)}, r.id) FROM (${query}) r), '[]'::jsonb)`;
}

/** These timeline projections use UUIDs, text, booleans, integers, JSONB and timestamptz. */
function timelineRows<T extends PgTable>(table: T, rows: JsonRow[]): T["$inferSelect"][] {
  const columns = Object.entries(getTableColumns(table));
  return rows.map(row => Object.fromEntries(columns.map(([key, column]) => {
    const value = row[column.name];
    return [key, column.dataType === "date" && typeof value === "string" ? column.mapFromDriverValue(value) : value];
  })) as T["$inferSelect"]);
}

/** Read causal children from the aggregate's existing Work snapshot in one round trip. */
export async function readWorkHistoryTimeline(db: Db, tenantId: string, workId: string) {
  const limit = MAX_WORK_AGGREGATE_ROWS + 1;
  const links = db.select().from(workEntityLinks)
    .where(and(eq(workEntityLinks.tenantId, tenantId), eq(workEntityLinks.workId, workId)))
    .orderBy(asc(workEntityLinks.createdAt), asc(workEntityLinks.id)).limit(limit);
  const assignments = db.select().from(workforceAssignments)
    .where(and(eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.workId, workId)))
    .orderBy(asc(workforceAssignments.createdAt), asc(workforceAssignments.id)).limit(limit);
  const recovery = db.select().from(workRecoveryDecisions)
    .where(and(eq(workRecoveryDecisions.tenantId, tenantId), eq(workRecoveryDecisions.workId, workId)))
    .orderBy(asc(workRecoveryDecisions.createdAt), asc(workRecoveryDecisions.id)).limit(limit);
  const waits = db.select().from(workEventWaits)
    .where(and(eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.workId, workId)))
    .orderBy(asc(workEventWaits.createdAt), asc(workEventWaits.id)).limit(limit);
  const claims = db.select().from(workWakeClaims)
    .where(and(eq(workWakeClaims.tenantId, tenantId), eq(workWakeClaims.workId, workId)))
    .orderBy(asc(workWakeClaims.claimedAt), asc(workWakeClaims.id)).limit(limit);
  const { rows: [row] } = await db.execute<{
    links: JsonRow[]; assignments: JsonRow[]; recovery: JsonRow[]; waits: JsonRow[]; claims: JsonRow[];
  }>(sql`
    SELECT ${timelineArray(links, "created_at")} AS links,
      ${timelineArray(assignments, "created_at")} AS assignments,
      ${timelineArray(recovery, "created_at")} AS recovery,
      ${timelineArray(waits, "created_at")} AS waits,
      ${timelineArray(claims, "claimed_at")} AS claims
  `);
  return {
    entityLinks: timelineRows(workEntityLinks, row!.links),
    workforceAssignments: timelineRows(workforceAssignments, row!.assignments),
    recoveryDecisions: timelineRows(workRecoveryDecisions, row!.recovery),
    eventWaits: timelineRows(workEventWaits, row!.waits),
    wakeClaims: timelineRows(workWakeClaims, row!.claims),
  };
}
