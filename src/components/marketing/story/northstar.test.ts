import { expect, test } from "vitest"
import { comparison, draftMemo, downside, growth, chapters, duration, frame } from "./northstar.mjs"

test("customer attribution reconciles to revenue and the unresolved totals use the same base", () => {
  expect(growth.start + growth.existing + growth.fresh).toBe(growth.end)
  expect(growth.rate).toBe("18.1%")
  expect(comparison.delta).toBe(1446000)
  expect(comparison.points).toBe(3)
})
test("the two accounts drive the regional case and the draft carries the exact risk", () => {
  for (const n of [0, 1, 19, 37, 100]) {
    const x = downside(n)
    expect(x.lost).toBe(n * 100300)
    expect(x.remaining + x.lost).toBe(32410000)
  }
  const text = draftMemo(37)
  for (const part of ["37%", "$3,711,100", "$28,698,900", "regional", "S7", "vote", "consent"])
    expect(text).toContain(part)
  expect(() => downside(102)).toThrow()
})
test("the chapter clock can scrub at every boundary and finish on the memo", () => {
  expect(frame(-1).time).toBe(0)
  for (const [i, chapter] of chapters.entries()) {
    expect(frame(chapter.start).index).toBe(i)
    if (i) expect(frame(chapter.start - 1).index).toBe(i - 1)
  }
  expect(frame(duration + 50)).toEqual({ time: 32000, index: 3, elapsed: 8500 })
})
