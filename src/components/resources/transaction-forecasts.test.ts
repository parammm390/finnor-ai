import { describe, expect, it } from "vitest"
import { changeFile, comparisons, extract, forecastExport, issuers, reviewPath } from "@/content/transaction-forecasts"
import sitemap from "@/app/sitemap"
import { resourceFiles } from "./resource-files"

describe("Published SEC projection sets", () => {
  it("exports all 118 estimates with filing and page, excluding actuals and absent figures", () => {
    const [, ...rows] = forecastExport()
    expect(new Set(rows.map(r => r.slice(0, 3).join("/"))).size).toBe(36)
    expect(rows.flatMap(row => row.slice(5, 9)).filter(Number.isInteger)).toHaveLength(118)
    expect(rows.every(r => Number.isInteger(r[9]) && String(r[11]).startsWith("https://www.sec.gov/Archives/"))).toBe(true)
    expect(rows.filter(r => r[7] === "").map(r => r[1])).toEqual(["January 2025 base", "January 2025 alternative"])
    expect(rows.some(r => r[0] === "KORE Group Holdings" && r[2] === "2025E")).toBe(false)
    expect(sitemap().filter(x => new URL(x.url).pathname === reviewPath)).toHaveLength(1)
    const raw = resourceFiles().get(extract)!
    expect(raw.trim().split("\r\n")).toHaveLength(37)
    expect(raw).toContain('"KORE Group Holdings","February 2026","2026E","USD","millions","295","63","39","","43"')
    expect(raw).toContain('"Dun & Bradstreet","January 2025 alternative","2025E","USD","millions","2482","988","","","42"')
  })

  it("matches the same year within one company and never turns an absent cash flow into a number", () => {
    const sets = issuers.map(comparisons)
    expect(sets.map(x => x.length)).toEqual([12, 6, 10])
    expect(sets[0].filter(c => c.left.name === "October 2025").map(c => c.changes.map(m => m.delta)))
      .toEqual([[0, 0, -2], [0, 0, 1], [0, 0, 0], [0, 0, 0]])
    expect(sets[1].find(c => c.year === 2025)?.changes.map(c => c.delta)).toEqual([-66, 12, 6, 19])
    const january = sets[2].filter(c => c.left.name.startsWith("January") && c.right.name === "March 2025")
    expect(january.map(c => c.changes.map(m => m.delta))).toEqual([[12, 0, null], [-6, -18, null]])
  })

  it("can reproduce all headline findings from the two downloads, including same-month alternatives", () => {
    const files = resourceFiles()
    const parse = (file: string) => files.get(file)!.trim().split("\r\n").slice(1)
      .map(line => line.slice(1, -1).split('","'))
    const estimates = parse(extract)
    const changes = parse(changeFile)
    const expected = new Map<string, string[]>()
    for (const [index, a] of estimates.entries()) {
      for (const b of estimates.slice(index + 1)) {
        if (a[0] !== b[0] || a[2] !== b[2]) continue
        const diff = [5, 6, 7].map(j => a[j] && b[j] ? String(Number(b[j]) - Number(a[j])) : "")
        expected.set([a[0], a[2], a[1], b[1]].join("|"), ["USD millions", ...diff, a[9], b[9], a[11]])
      }
    }
    expect(expected.size).toBe(28)
    for (const change of changes) {
      const key = change.slice(0, 4).join("|")
      expect(change.slice(4)).toEqual(expected.get(key))
      expected.delete(key)
    }
    expect(expected.size).toBe(0)
    const complete = changes.filter(row => row[7] !== "")
    const same = complete.filter(row => row[5] === "0" && row[6] === "0")
    expect(complete).toHaveLength(23)
    expect(same).toHaveLength(4)
    expect(same.filter(row => row[7] !== "0").map(row => [row[1], row[7]])).toEqual([["2026E", "-2"], ["2027E", "1"]])
  })
})
