import type { domainActions } from "@finnor/db";
import { sql, type SQLWrapper } from "drizzle-orm";

// Compiled plans, grounded payloads and repair diffs can dwarf the displayed action.
export function workActionColumns(actions: typeof domainActions) {
  return {
    id: actions.id,
    actionType: actions.actionType,
    status: actions.status,
    summary: actions.summary,
    planId: actions.planId,
    dependsOn: actions.dependsOn,
    payload: actions.payload,
    createdAt: actions.createdAt,
    executionStartedAt: actions.executionStartedAt,
  };
}

// Preserve an identical statement shape for small and full pages. These
// keys must come from a UUID column or have passed a UUID format check.
export function anyUuid(column: SQLWrapper, ids: string[]) {
  return sql`${column} = ANY(${sql.param(ids)}::uuid[])`;
}

// Preserve the SQL ordering within each group, including the newest-first histories.
export function byParent<T>(rows: readonly T[], key: (row: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (id === null) continue;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}
