import { describe, expect, it } from "vitest"
import { portfolioCase, portfolioCases } from "./portfolio-cases"
import { examples, maxReviewBytes, pairResults, responseSheet, reviewHeaders, reviewResponse } from "./portfolio-review"
import { resourceFiles } from "./resource-files"

function key() {
  const rows = resourceFiles().get("Cypress-answer-key.csv")!.trim().split("\r\n").slice(1)
  return rows.map(line => {
    const [id, , status, sum, gap, , ...changes] = line.slice(1, -1).split('","')
    return [id, status, sum, gap, ...changes].join(",")
  })
}

function csv(rows = key()) {
  return [reviewHeaders.join(","), ...rows].join("\r\n") + "\r\n"
}

describe("Cypress reconciliation review", () => {
  it("can reproduce every published answer from an unordered candidate response", () => {
    const rows = key().reverse().map(row => '"' + row.replaceAll(",", '","') + '"')
    expect(reviewResponse("\uFEFF" + csv(rows))).toEqual({
      matched: 256, issues: [], missedOffsets: 0, missedPartial: 0,
    })
    const template = decodeURIComponent(responseSheet().split(",")[1])
    expect(reviewResponse(template)).toMatchObject({ matched: 0, missedOffsets: 18, missedPartial: 175 })
  })

  it("holds the score for malformed input and never displays a candidate-supplied ID", () => {
    const lines = key()
    for (const raw of [
      csv(lines.slice(1)), csv([...lines, lines[0]]), csv().replace("C004", "C003"),
      csv().replace("C004", "client"), csv().replace("Status", "State"),
      csv().replace("12000", '"12000'), csv().replace("12000", "12,000"), "x".repeat(maxReviewBytes + 1),
    ]) {
      const result = reviewResponse(raw)
      expect(result).toHaveProperty("error")
      expect(JSON.stringify(result)).not.toContain("client")
    }
  })

  it("distinguishes blank and zero and scores every reported difference", () => {
    const result = reviewResponse(csv().replace("C004,Incomplete,,,", "C004,Incomplete,0,0,")
      .replace("12000", "=12000").replace("C106,Offsetting errors,12000,400,100,", "C106,Offsetting errors,12000,400,0,"))
    expect(result).toEqual({
      matched: 253,
      missedOffsets: 1, missedPartial: 1,
      issues: [
        { id: "C001", errors: ["Reported total"] },
        { id: "C004", errors: ["Reported total", "Absolute gap sum"] },
        { id: "C106", errors: ["Aster report minus ledger"] },
      ],
    })
  })

  it("proves exactly which incorrect complete reports survive both groupings", () => {
    const all = portfolioCases()
    const bad = all.filter(r => r.total !== null && r.errors.length)
    expect(bad).toHaveLength(80)
    expect(bad.filter(r => r.total === 12000)).toHaveLength(18)
    expect(bad.filter(r => pairResults(r).slice(0, 2).every(p => p.match))).toHaveLength(8)
    expect(bad.filter(r => pairResults(r).every(p => p.match)).map(r => r.id)).toEqual(["C106", "C151"])
    for (const { id, selected } of examples) {
      const r = portfolioCase(selected)
      expect(r).toMatchObject({ id, total: 12000, absoluteGap: 400 })
      expect(r.errors).toHaveLength(4)
      expect(pairResults(r).map(p => p.reported)).toEqual([7000, 5000, 5700, 6300])
    }
    const partial = pairResults(portfolioCase(["High", "Low", "Low", "Missing"]))
    expect(partial.map(p => p.reported)).toEqual([7000, null, 5700, null])
    expect(partial.map(p => p.match)).toEqual([true, false, true, false])
  })
})
