import type { UnderwritingInput, UnderwritingValue } from "./contracts"
import { parseScenarioValue } from "./scenario-branch-model"

/** Exact decimal equality without expanding an exponent or rounding its coefficient. */
function decimalCoordinate(value: string): string {
  const [mantissa, rawExponent = "0"] = value.toLowerCase().split("e")
  const negative = mantissa.startsWith("-")
  const unsigned = mantissa.replace(/^[+-]/, "")
  const [whole, fraction = ""] = unsigned.split(".")
  const digits = `${whole}${fraction}`.replace(/^0+/, "")
  if (!digits) return "0"
  const coefficient = digits.replace(/0+$/, "")
  const exponent = BigInt(rawExponent) - BigInt(fraction.length) + BigInt(digits.length - coefficient.length)
  return `${negative ? "-" : ""}${coefficient}e${exponent}`
}

export function parseSensitivityAxis(input: UnderwritingInput, raw: string): UnderwritingValue[] {
  if (input.shape !== "scalar" || input.valueType !== "decimal") throw new Error("Choose a scalar decimal input for this sweep.")
  if (raw.length > 2_000) throw new Error("Enter at most 2,000 characters of sweep values.")
  const tokens = raw.split(",").map((value) => value.trim())
  if (!tokens.length || tokens.length > 20 || tokens.some((value) => !value)) throw new Error("Enter 1–20 comma-separated decimal values.")
  const values = tokens.map((value) => parseScenarioValue(input, value))
  if (new Set(tokens.map(decimalCoordinate)).size !== values.length) throw new Error("Each sweep value must be distinct.")
  return values
}

type SensitivityCell = {
  rowIndex: number
  columnIndex: number
  runId: string
  runStatus: string
  runValidity: string
  result: {
    outputs: Record<string, { value: UnderwritingValue; unit?: string; currency?: string }>
    failure?: { code: string }
  }
}

export function checkSensitivityGrid(grid: {
  definition: { rowAxis: { values: unknown[] }; columnAxis?: { values: unknown[] }; outputNodeIds: string[] }
  cellCount: number
  complete: boolean
  cells: SensitivityCell[]
}) {
  const rows = grid.definition.rowAxis.values.length
  const columns = grid.definition.columnAxis?.values.length ?? 1
  const coordinates = new Set<string>()
  const runs = new Set<string>()
  if (!rows || !columns || !grid.definition.outputNodeIds.length || rows * columns !== grid.cellCount ||
    grid.complete !== (grid.cells.length === grid.cellCount)) throw new Error("The saved sweep and its reported coverage disagree.")
  for (const cell of grid.cells) {
    const key = cell.rowIndex + ":" + cell.columnIndex
    if (cell.rowIndex < 0 || cell.rowIndex >= rows || cell.columnIndex < 0 || cell.columnIndex >= columns ||
      coordinates.has(key) || runs.has(cell.runId)) throw new Error("The saved sweep has conflicting cell or run references.")
    coordinates.add(key)
    runs.add(cell.runId)
  }
}

export function sensitivityOutput(cell: SensitivityCell, outputId: string) {
  if (cell.runStatus !== "SUCCEEDED" || cell.runValidity !== "VALID" || cell.result.failure) return null
  return cell.result.outputs[outputId] ?? null
}

/** Convert only the final pixel proportions to numbers. Source decimals and the
 * comparison between two close values never pass through binary floats. */
export function sensitivityScale(cells: SensitivityCell[], outputId: string, unit?: string, currency?: string) {
  const entries: Array<{ runId: string; raw: string; places: number }> = []
  const units = new Set<string>()
  for (const cell of cells) {
    const output = sensitivityOutput(cell, outputId)
    if (!output) continue
    const raw = output.value
    if (typeof raw !== "string" || raw.length > 256 || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null
    units.add([output.unit ?? unit, output.currency ?? currency].join("/"))
    const [, fractional = ""] = raw.split(".")
    entries.push({ runId: cell.runId, raw, places: fractional.length })
  }
  if (entries.length < 2 || units.size !== 1) return null
  const places = Math.max(...entries.map(entry => entry.places))
  const values = entries.map(entry => BigInt(entry.raw.replace(".", "") + "0".repeat(places - entry.places)))
  const zero = BigInt(0)
  const low = values.reduce((left, right) => left < right ? left : right, zero)
  const high = values.reduce((left, right) => left > right ? left : right, zero)
  if (low === high) return null
  const percent = (value: bigint) => Number((value - low) * BigInt(10000) / (high - low)) / 100
  const origin = percent(zero)
  const bars = new Map(entries.map(({ runId }, index) => {
    const end = percent(values[index])
    return [runId, { start: Math.min(origin, end), width: Math.abs(origin - end), negative: values[index] < zero }]
  }))
  // The axis includes the origin even when every observed value is on one side.
  const endpoint = (limit: bigint) => limit === zero ? "0" : entries[values.indexOf(limit)].raw
  return { bars, origin, count: entries.length, low: endpoint(low), high: endpoint(high) }
}
