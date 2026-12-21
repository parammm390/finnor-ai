import { guides } from "@/content/deal-guides"

export const companies = guides.monitoring.rows.map(([id, ledger, example]) => ({
  id, ledger: Number(ledger), example: Number(example),
}))

// The four choices are ordered. CSV case IDs and the interactive view share this order.
export const choices = ["Match", "High", "Low", "Missing"] as const
export type Choice = (typeof choices)[number]

const amounts = { Match: 0, High: 100, Low: -100 } as const
export const initialReport = companies.map(({ ledger, example }) =>
  choices.find(choice => choice !== "Missing" && ledger + amounts[choice] === example)!,
)

export function portfolioCase(selected: readonly Choice[]) {
  if (selected.length !== companies.length || !companies.every((_, i) => choices.includes(selected[i]))) {
    throw new Error("Expected one reporting state per company")
  }
  const code = selected.reduce((value, choice) => choices.length * value + choices.indexOf(choice), 0)
  const rows = companies.map(({ id, ledger }, index) => {
    const state = selected[index]
    const value = state === "Missing" ? null : ledger + amounts[state]
    return { id, ledger, value, gap: value === null ? null : value - ledger }
  })
  const missing = rows.filter(row => row.value === null)
  const errors = rows.filter(row => row.gap !== null && row.gap !== 0)
  const total = missing.length ? null : rows.reduce((sum, row) => sum + row.value!, 0)
  const absoluteGap = missing.length ? null : errors.reduce((sum, row) => sum + Math.abs(row.gap!), 0)
  const benchmark = companies.reduce((sum, row) => sum + row.ledger, 0)
  const outcome = missing.length ? "Incomplete" : !errors.length ? "Exact match"
    : total === benchmark ? "Offsetting errors" : "Total differs"
  return { id: "C" + String(code + 1).padStart(3, "0"), rows, total, absoluteGap, outcome, missing, errors }
}

export function portfolioCases() {
  let cases: Choice[][] = [[]]
  for (const _company of companies) cases = cases.flatMap(prefix => choices.map(value => [...prefix, value]))
  return cases.map(portfolioCase)
}
