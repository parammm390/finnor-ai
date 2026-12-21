import { companies, portfolioCases, type Choice } from "./portfolio-cases"
import { csvLink } from "./example-data"

export const examples: { id: string, selected: Choice[] }[] = [
  { id: "C106", selected: ["High", "Low", "Low", "High"] },
  { id: "C151", selected: ["Low", "High", "High", "Low"] },
]
export const pairs = [[0, 1], [2, 3], [0, 2], [1, 3]] as const
export const maxReviewBytes = 256 * 1024
export const reviewHeaders = [
  "Case", "Status", "Reported total", "Absolute gap sum",
  ...companies.map(({ id }) => id + " report minus ledger"),
]

type Report = ReturnType<typeof portfolioCases>[number]

export function pairResults(r: Report) {
  return pairs.map(([a, b]) => {
    const left = r.rows[a], right = r.rows[b]
    const ledger = left.ledger + right.ledger
    const reported = left.value === null || right.value === null ? null : left.value + right.value
    return { label: left.id + " + " + right.id, ledger, reported, match: reported !== null && reported === ledger }
  })
}

export function responseSheet() {
  return csvLink([reviewHeaders, ...portfolioCases().map(({ id }) =>
    [id, ...reviewHeaders.slice(1).map(() => "")],
  )])
}

export type Review = { error: string } | {
  matched: number
  issues: { id: string, errors: string[] }[]
  missedOffsets: number
  missedPartial: number
}

// The template contains no free text. Quoted and unquoted cells are allowed.
// Reject extra delimiters, broken quotes and unexpected rows before assigning a score.
// Neither source bytes nor candidate-provided strings are returned for rendering.
export function reviewResponse(text: string): Review {
  if (text.length > maxReviewBytes) return { error: "Use a response of at most 256 KiB." }
  const reports = portfolioCases()
  const byId = new Map(reports.map(r => [r.id, r]))
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n")
  if (lines.length !== reports.length + 1) return { error: "Expected a header and 256 case rows." }
  const seen = new Set<string>()
  const issues: { id: string, errors: string[] }[] = []
  let missedOffsets = 0, missedPartial = 0
  for (const [index, line] of lines.entries()) {
    const fields = line.split(",").map(field => field.replace(/^"([^"]*)"$/, "$1"))
    if (fields.length !== reviewHeaders.length || fields.some(v => v.includes('"'))) {
      return { error: "Expected eight fields with simple CSV quoting on line " + (index + 1) + "." }
    }
    if (index === 0) {
      if (fields.some((v, i) => v !== reviewHeaders[i])) return { error: "Keep the original response headings." }
      continue
    }
    const row = byId.get(fields[0])
    if (!row) return { error: "Unknown case ID on line " + (index + 1) + "." }
    if (seen.has(row.id)) return { error: "Duplicate case " + row.id + ". Include each case exactly once." }
    seen.add(row.id)
    const expected = [row.id, row.outcome, row.total, row.absoluteGap, ...row.rows.map(r => r.gap)]
    const errors = reviewHeaders.filter((_, i) => {
      if (i < 2 || expected[i] === null) return fields[i] !== String(expected[i] ?? "")
      return !/^-?(0|[1-9][0-9]*)$/.test(fields[i]) || Number(fields[i]) !== expected[i]
    })
    if (errors.length) {
      issues.push({ id: row.id, errors })
      if (row.outcome === "Offsetting errors") missedOffsets++
      if (row.outcome === "Incomplete") missedPartial++
    }
  }
  return { matched: reports.length - issues.length, issues, missedOffsets, missedPartial }
}
