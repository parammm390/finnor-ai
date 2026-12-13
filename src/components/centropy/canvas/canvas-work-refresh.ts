import type { BusinessInvalidationSignal } from "../lib/business-invalidation"

// Only ordinary observations can share a refresh boundary. A mutation, an
// authority change or a reconnect must reach each owner immediately.
function observation(signal: BusinessInvalidationSignal) {
  return signal.source !== "resync" && signal.source !== "mutation"
    && /^\/?works\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(signal.path ?? "")
    && signal.tags.includes("work") && signal.tags.every(tag => tag === "work" || tag === "company-brain" || tag === "semantic-activity")
}

// Local to one mounted Canvas selection. The first notification goes through
// immediately. Coalesce only overlapping reads, never data or permissions.
// Each affected panel retires its own pending result and reads its own owner.
export function createCanvasWorkRefresh(maxWaitMs: number) {
  let first: BusinessInvalidationSignal | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const waiting = new Set<() => void>()

  function clear() {
    first = undefined
    clearTimeout(timer)
    timer = undefined
    waiting.clear()
  }

  function finish() {
    const listeners = Array.from(waiting)
    clear()
    for (const read of listeners) read()
  }

  return {
    begin(signal: BusinessInvalidationSignal) {
      if (!first && observation(signal)) first = signal
    },
    defer(signal: BusinessInvalidationSignal, read: () => void) {
      if (!first || first === signal || !observation(signal)) return false
      waiting.add(read)
      timer ??= setTimeout(finish, maxWaitMs)
      return true
    },
    cancel(read: () => void) { waiting.delete(read) },
    finish,
    clear,
  }
}

export type CanvasWorkRefresh = ReturnType<typeof createCanvasWorkRefresh>
