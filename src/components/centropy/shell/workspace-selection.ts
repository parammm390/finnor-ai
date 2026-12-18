export interface WorkspaceWorkSelection { threadId: string; workId: string }

/** A URL replay selection is authoritative, but only for this active Work. A
 * remembered interaction cannot override an explicit incompatible deep link. */
export function selectedReplayWorkId(requested: string | null, activeWorkId: string | null,
  threadId: string | null, remembered: WorkspaceWorkSelection | null): string | null {
  if (requested) return requested === activeWorkId ? requested : null
  return remembered?.threadId === threadId && remembered.workId === activeWorkId ? remembered.workId : null
}
