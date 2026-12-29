import { describe, expect, it } from "vitest"
import { arrange, step } from "../bots/choreography"
import { computeVisual } from "./ComputeDesk"
import { projectTrack } from "./RunTrack"

describe("interactive surfaces", () => {
  it("fits independent identities on mobile and large screens with a scrollable overflow", () => {
    for (const width of [282, 390, 544, 910, 1250]) for (const count of [1, 2, 3, 4, 6, 8, 20, 30, 111]) {
      for (const rows of [true, false]) {
        const { seats, height } = arrange(count, width, 460, rows)
        expect(new Set(seats.map(s => [s.x, s.y].join(","))).size).toBe(count)
        expect(seats.every(s => s.x >= s.width / 2 && s.x + s.width / 2 <= width &&
          s.y > s.size / 2 && s.y + s.size / 2 + 40 < height)).toBe(true)
      }
    }
  })
  it("settles after a dropped frame and instantly respects paused motion", () => {
    const body = { x: 1, y: 2, vx: 1, vy: 0, delay: .1 }
    const target = { x: 500, y: 90 }
    step(body, target, .7, false)
    expect(Math.abs(body.x - target.x)).toBeLessThan(1)
    step(body, target, .01, true)
    expect(body).toMatchObject({ ...target, vx: 0, vy: 0 })
  })
  it("keeps overlapping actions distinct, respecting explicit instruction scope", () => {
    const track = projectTrack(["a", "b", "a", "a"].map((actionId, i) => ({
      seq: i + 1, phase: "completed", payload: { actionId, scope: i === 3 ? "instruction" : "action" },
      createdAt: "2026-01-01T00:00:00Z",
    })))
    expect(track.map(p => p.lane)).toEqual([1, 2, 1, 0])
  })
  it("requires verified success and plain structured data for Python visuals", () => {
    const page = { mode: "deck", tone: "sky", title: "Clouds", items: [{ label: "A", detail: "Rain" }, { label: "B", detail: "Snow" }] }
    const output = { ok: true, stdout: JSON.stringify({ version: 1, pages: [page] }), stderr: "", exit: 0 }
    expect(computeVisual(output)).toMatchObject({ pages: [page] })
    expect(computeVisual({ ...output, ok: false })).toBeUndefined()
    expect(computeVisual({ ...output, stdout: "<script>throw new Error()</script>" })).toBeUndefined()
  })
})
