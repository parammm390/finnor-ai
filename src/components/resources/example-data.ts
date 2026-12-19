// Only fixed editorial fields and validated, nonnegative shipment counts enter these files.
export function csvLink(rows: readonly (readonly (string | number)[])[]) {
  const csv = rows.map((row) => row.map((cell) => {
    const value = String(cell)
    const safe = /^\s*[=+@-]/.test(value) ? "'" + value : value
    return '"' + safe.replace(/"/g, '""') + '"'
  }).join(",")).join("\r\n")
  return "data:text/csv;charset=utf-8," + encodeURIComponent("\uFEFF" + csv + "\r\n")
}

export const approved = [30, 30, 30, 30] as const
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
