import { describe, expect, it } from "vitest"
import { softwareSources, trialVerdict } from "@/content/software-selection"
import { initialReport, portfolioCase } from "./portfolio-cases"
import { resourceFiles } from "./resource-files"

describe("Cypress public reporting trial", () => {
  it("grades every exported case from the files alone, including blanks and offsetting errors", () => {
    const files = resourceFiles()
    // Only the three Cypress fixtures use simple, quoted numeric fields and IDs.
    const rows = (key: string) => files.get("Cypress-" + key + ".csv")!.trim().split("\r\n")
      .slice(1).map(line => line.slice(1, -1).split('","'))
    const ledger = rows("ledgers").map(row => Number(row[2]))
    expect(ledger).toEqual([4200, 2800, 1500, 3500])
    const reports = rows("reports")
    const answers = new Map(rows("answer-key").map(([id, , ...fields]) => [id, fields]))
    expect(answers.size).toBe(256)
    expect(reports).toHaveLength(256)
    expect(new Set(reports.map(row => row.slice(2).join("|"))).size).toBe(256)
    const counts: Record<string, number> = {}
    for (const [id, , ...values] of reports) {
      const gaps = values.map((v, i) => v === "" ? "" : String(Number(v) - ledger[i]))
      expect(gaps.every(v => ["", "100", "-100", "0"].includes(v))).toBe(true)
      const missing = ["Aster", "Birch", "Clover", "Dune"].filter((_, i) => values[i] === "")
      const sum = values.reduce((n, value) => n + Number(value), 0)
      const abs = gaps.reduce((n, value) => n + Math.abs(Number(value)), 0)
      const status = missing.length ? "Incomplete" : sum !== 12000 ? "Total differs" : abs ? "Offsetting errors" : "Exact match"
      counts[status] = (counts[status] ?? 0) + 1
      expect(answers.get(id)).toEqual([status, missing.length ? "" : String(sum), missing.length ? "" : String(abs),
        missing.join(" | "), ...gaps])
      answers.delete(id)
    }
    expect(answers.size).toBe(0)
    expect(counts).toEqual({ Incomplete: 175, "Total differs": 62, "Offsetting errors": 18, "Exact match": 1 })
  })

  it("keeps a partial report open even when available differences cancel", () => {
    expect(portfolioCase(initialReport)).toMatchObject({ id: "C097", total: 12000, absoluteGap: 200 })
    expect(portfolioCase(["High", "Low", "Match", "Missing"])).toMatchObject({
      outcome: "Incomplete", total: null, absoluteGap: null, missing: [{ id: "Dune" }],
    })
    expect(() => portfolioCase(["Low"])).toThrow()
  })

  it("keeps vendor evidence separate from a buyer's verdict", () => {
    const sources = softwareSources.flatMap(group => group.rows.map(row => row[1]))
    expect(new Set(sources).size).toEqual(11)
    expect(sources.filter(url => new URL(url).hostname === "finnorai.com")).toHaveLength(1)
    expect(trialVerdict(["Pass", "Pass", "Pass", "Untested"])).toBe("Trial incomplete")
    expect(trialVerdict(["Pass", "Pass", "Pass"])).toBe("Trial incomplete")
    expect(trialVerdict(["Untested", "Pass", "Fail", "Pass"])).toContain("Blocked")
    expect(trialVerdict(["Pass", "Pass", "Pass", "Pass"])).toContain("passed")
  })
})
