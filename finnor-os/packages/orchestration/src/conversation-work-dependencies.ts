import type { LoadedEmployeeConversationThread } from "@finnor/db";

/** Inspect stored references before projecting a reply. Stripping a private
 * answer's links for presentation must not strip its access dependencies.
 * Prose and user-supplied UUID-looking text are not trusted references. */
export function conversationWorkDependencies(loaded: LoadedEmployeeConversationThread): string[] {
  const result = new Set<string>();
  const pending: unknown[] = [loaded.thread, ...loaded.messages];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    for (const key of ["workId", "work_id", "activeWorkId", "sourceWorkId"]) {
      if (typeof row[key] === "string") result.add(row[key]);
    }
    if (row.entityType === "work" && typeof row.entityId === "string") result.add(row.entityId);
    if ((row.type === "work" || row.kind === "work") && typeof row.id === "string") result.add(row.id);
    for (const child of Object.values(row)) if (child && typeof child === "object") pending.push(child);
  }
  return [...result];
}
