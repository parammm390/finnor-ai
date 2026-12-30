import { describe, expect, it } from "vitest"
import { arrange, follow, satellite, step, type Point } from "../bots/choreography"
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
  it("preserves the leader's corners and spacing with sparse or frequent pointer updates", () => {
    const track = (every: number) => {
      const path: Point[] = []
      for (let x = 0; x <= 90; x += every) follow(path, { x, y: 0 }, 14)
      for (let y = 0; y <= 90; y += every) follow(path, { x: 90, y }, 14)
      return path
    }
    track(1).forEach(({ x, y }, i) => {
      expect(x).toBeCloseTo(track(90)[i].x, 6)
      expect(y).toBeCloseTo(track(90)[i].y, 6)
    })
    expect(track(90)).toHaveLength(14)
    expect(track(90)[10]).toEqual({ x: 90, y: 0 })
    expect(track(90)[13]).toEqual({ x: 63, y: 0 })
  })
  it("keeps the leader in reach in a long fleet and assignments clear of labels", () => {
    for (const n of [3, 6, 20, 30]) {
      const { seats, hub } = arrange(n, 354, 427, false)
      expect(hub.y + hub.size / 2).toBeLessThan(427)
      const seat = seats[0]
      for (let i = 0; i < 6; i++) {
        const point = satellite(seat, seat.size, i, 6)
        expect(point.y + point.size / 2).toBeLessThan(seat.y + seat.size / 2 + 8)
      }
    }
    expect(arrange(0, 354, 427, true).hub.y).toBeGreaterThan(100)
  })
  it("fits all thirty labels without clipping at laptop widths", () => {
    for (const [width, height] of [[1250, 496], [1310, 588]]) {
      const layout = arrange(30, width, height, false)
      expect(layout.height).toBe(height)
      expect(layout.seats.every(s => s.y + s.size * 1.15 / 2 + 38 < height)).toBe(true)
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
