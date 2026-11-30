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
