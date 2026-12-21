// Only editorial fixtures and validated scenario values enter these files.
export function csvLink(rows: readonly (readonly (string | number)[])[]) {
  const csv = rows.map((row) => row.map((cell) => {
    const value = String(cell)
    const safe = typeof cell === "string" && /^\s*[=+@-]/.test(value) ? "'" + value : value
    return '"' + safe.replace(/"/g, '""') + '"'
  }).join(",")).join("\r\n")
  return "data:text/csv;charset=utf-8," + encodeURIComponent("\uFEFF" + csv + "\r\n")
}

export const filePath = (name: string) => "/resources/files/v1/" + name

export const approved = [30, 30, 30, 30] as const

// Juniper is a separate, fully resolved exercise. Its map cannot settle Northstar's dispute.
const sales = [
  2_100_000, 1_900_000, 1_800_000, 1_700_000, 1_600_000, 1_450_000, 1_350_000, 1_250_000,
  1_200_000, 1_074_000, 723_000, 723_000, ...Array<number>(40).fill(783_250),
]

export function juniperFiles() {
  return {
    ledger: csvLink([
      ["Synthetic company", "Account ID", "FY2025 net revenue USD"],
      ...sales.map((amount, i) => ["Juniper", "A" + String(i + 1).padStart(2, "0"), amount]),
    ]),
    mapping: csvLink([
      ["Synthetic company", "Account ID", "Parent account ID"],
      ["Juniper", "A11", "A01"],
      ["Juniper", "A12", "A02"],
    ]),
  }
}

export function earningsCase(input: string) {
  if (!/^[0-9]{1,6}$/.test(input) || Number(input) > 200_000) return null
  const setup = Number(input)
  const total = 7_600_000 + 250_000 + setup
  return { setup, total, gap: 8_000_000 - total }
}
export const revision = [27, 27, 24, 30] as const

export function compareForecast(inputs: readonly string[]) {
  if (inputs.length !== 4 || !inputs.every((cell) => /^[0-9]{1,6}$/.test(cell))) return null
  const values = inputs.map(Number)
  const total = values.reduce((sum, n) => sum + n, 0)
  const baseline = approved.reduce((sum, n) => sum + n, 0)
  const difference = total - baseline
  const changed = approved.some((count, i) => count !== values[i])
  return { values, total, difference, percent: difference * 100 / baseline, changed }
}

export function shipmentSheet(version: "7" | "8" | "Scenario", counts: readonly number[]) {
  return csvLink([
    ["Case", "Source", "Field", "Value"],
    ["Harbor", "Example", "Data", "Synthetic"],
    ["Harbor", "Forecast", "Version", version],
    ["Harbor", "Forecast", "Fiscal year", "FY2027"],
    ["Harbor", "Forecast", "Case", "Base"],
    ["Harbor", "Forecast", "Measure", "Shipment units"],
    ["Harbor", "Forecast", "Disposition", version === "7" ? "Vote 04 applies" : "Pending review"],
    ["Harbor", "Forecast", "Source period", "Annual"],
    ["Harbor", "Forecast", "Calculation", "Sum D10 through D13"],
    ...counts.map((n, i) => ["Harbor", "Forecast", "Q" + (i + 1), n]),
    ["Harbor", "Forecast", "Annual units", counts.reduce((sum, n) => sum + n, 0)],
  ])
}
