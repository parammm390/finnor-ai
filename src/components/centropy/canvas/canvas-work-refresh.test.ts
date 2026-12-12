import { afterEach, describe, expect, it, vi } from "vitest"
import type { BusinessInvalidationSignal } from "../lib/business-invalidation"
import { createCanvasWorkRefresh } from "./canvas-work-refresh"

const event = (fields: Partial<BusinessInvalidationSignal> = {}): BusinessInvalidationSignal => ({
  source: "realtime", tags: ["work", "company-brain"], at: 1,
  path: "works/5819dcb3-fdf3-4598-820c-6788e88980c1", ...fields,
})

describe("pending Canvas owner reads", () => {
  afterEach(() => { vi.useRealTimers() })

  it("keeps the leading read and rechecks each affected owner once at completion", () => {
    const batch = createCanvasWorkRefresh(5000)
    const other = createCanvasWorkRefresh(5000)
    const first = event()
    const listing = vi.fn(), projection = vi.fn()
    batch.begin(first)
    expect(batch.defer(first, listing)).toBe(false)
    expect(other.defer(event(), listing)).toBe(false)
    for (let i = 0; i < 200; i++) {
      const next = event()
      batch.begin(next)
      expect(batch.defer(next, listing)).toBe(true)
      expect(batch.defer(next, projection)).toBe(true)
    }
    expect(batch.defer(event({ tags: ["work", "company-brain", "semantic-activity"], source: "business-event" }), listing)).toBe(true)
    expect(listing).not.toHaveBeenCalled()
    batch.finish()
    batch.finish()
    expect(listing).toHaveBeenCalledTimes(1)
    expect(projection).toHaveBeenCalledTimes(1)
    expect(batch.defer(event(), listing)).toBe(false)
  })

  it("keeps authority, mutations, unrecognized paths and recovery synchronous", () => {
    const batch = createCanvasWorkRefresh(5000)
    batch.begin(event())
    for (const s of [
      event({ tags: ["authority", "work"] }), event({ tags: ["work", "source"] }),
      event({ source: "resync" }), event({ source: "mutation" }), event({ path: undefined }),
      event({ path: event().path + "/actions" }), event({ tags: ["receipt"] }),
    ]) expect(batch.defer(s, vi.fn())).toBe(false)
  })

  it("does not slide the deadline or carry pending reads across a withdrawal", () => {
    vi.useFakeTimers()
    const batch = createCanvasWorkRefresh(5000)
    const gone = vi.fn(), current = vi.fn()
    batch.begin(event())
    batch.defer(event(), gone)
    batch.defer(event(), current)
    batch.cancel(gone)
    vi.advanceTimersByTime(4999)
    expect(current).not.toHaveBeenCalled()
    batch.defer(event(), current)
    vi.advanceTimersByTime(1)
    expect(current).toHaveBeenCalledTimes(1)
    batch.begin(event())
    batch.defer(event(), gone)
    batch.clear()
    vi.advanceTimersByTime(5000)
    expect(gone).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
