import type { CheckedDocumentValuation } from "../../../../finnor-os/packages/shared-types/src/document-financial-review"

// Local, non-binding sensitivity only. Values stay in units of the named
// currency. Leave conversion, rounding, structured financing and any
// investment decision to the applicable valuation and approvals processes.
export interface Terms {
  currency: string
  asking: string
  debt: string
  fees: string
  budget: string
  base: string
  loss: string
  multiple: string
  sponsorOnly: boolean
}
export const blankTerms: Terms = {
  currency: "", asking: "", debt: "", fees: "", budget: "", base: "", loss: "", multiple: "", sponsorOnly: false,
}

const zero = BigInt(0)
const factor = BigInt(10) ** BigInt(16)
function amount(value: string, digits = 4) {
  if (!/^-?\d{1,32}(?:\.\d{1,16})?$/.test(value)) return null
  const [whole, fraction = ""] = value.replace("-", "").split(".")
  if (fraction.length > digits) return null
  return BigInt(whole! + fraction.padEnd(16, "0")) * (value.startsWith("-") ? BigInt(-1) : BigInt(1))
}
function print(value: bigint) {
  const digits = (value < zero ? -value : value).toString().padStart(17, "0")
  const fraction = digits.slice(-16).replace(/0+$/, "")
  return (value < zero ? "-" : "") + digits.slice(0, -16) + (fraction ? "." + fraction : "")
}
const min = (a: bigint, b: bigint) => a < b ? a : b
const max = (a: bigint, b: bigint) => a > b ? a : b
const missing = (reason: string) => ({ status: "incomplete" as const, reason })

export function priceSensitivity(input: Terms, reviewed?: CheckedDocumentValuation) {
  const currency = reviewed?.currency ?? input.currency.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) return missing("Enter one three-letter currency code for all amounts.")
  if (!input.sponsorOnly) return missing("Confirm the funding structure. Rollover or new financing needs a separate funds flow.")
  const asking = amount(input.asking), budget = amount(input.budget)
  if (asking === null || asking <= zero || budget === null || budget < zero)
    return missing("Enter a positive enterprise price and a nonnegative cash limit.")
  const funding = reviewed?.funding.status === "calculated" ? reviewed.funding : null
  const debt = amount(funding?.netDebt ?? input.debt), fees = amount(funding?.fees ?? input.fees)
  if (debt === null || fees === null || fees < zero) return missing("Enter net debt and nonnegative fees. Use a negative amount for net cash.")
  const multiple = amount(reviewed?.entryMultiple ?? input.multiple)
  if (multiple === null || multiple <= zero || multiple > BigInt(100) * factor)
    return missing("Enter a positive entry multiple of up to 100×.")
  let low: bigint, high: bigint
  if (reviewed) {
    const inconsistent = missing("The saved cases do not reconcile. Check the sources and refresh the valuation.")
    const values: bigint[] = []
    for (const row of reviewed.cases) {
      const ev = amount(row.enterpriseValue, 16), ebitda = amount(row.ebitda, 12)
      if (ebitda === null || ebitda <= zero || ev === null || ev * factor !== ebitda * multiple) return inconsistent
      if (funding
        ? ev < debt || !row.funding || amount(row.funding.equityPrice, 16) !== ev - debt ||
          amount(row.funding.sponsorCash, 16) !== ev - debt + fees
        : row.funding !== null) return inconsistent
      values.push(ev)
    }
    if (values.length < 2) return inconsistent
    low = values.reduce(min)
    high = values.reduce(max)
    if (amount(reviewed.enterpriseValueSpread, 16) !== high - low) return inconsistent
  } else {
    const base = amount(input.base), loss = amount(input.loss)
    if (base === null || base <= zero || loss === null || loss < zero || loss >= base)
      return missing("Enter positive annual EBITDA and a loss from zero to less than EBITDA. A nonpositive downside needs another valuation method.")
    high = base * multiple / factor
    low = (base - loss) * multiple / factor
  }

  const equity = asking - debt
  const cash = equity + fees
  const fundingLimit = budget + debt - fees
  const ceiling = min(low, fundingLimit)
  const range = { currency, low: print(low), high: print(high), spread: print(high - low) }
  if (equity < zero || ceiling < max(debt, zero) || ceiling === zero)
    return { ...range, status: "infeasible" as const, reason: equity < zero
      ? "The ask implies negative equity. Reconcile debt and the transaction structure."
      : "No positive enterprise price covers debt, fees and the downside within this cash limit. Revisit the structure." }
  const gap = max(asking - ceiling, zero)
  // Solve for the full ask separately. Lifting the first constraint only
  // buys room up to the second. Round each earnings requirement *up* at
  // input precision so the stated amount never leaves the ask unsupported.
  const precision = BigInt(10_000)
  const requiredEarnings = (value: bigint) =>
    ((value * precision + multiple - BigInt(1)) / multiple) * (factor / precision)
  const downsideGap = max(asking - low, zero)
  const priceWithMoreCash = min(asking, low)
  const usefulCashIncrease = max(priceWithMoreCash - fundingLimit, zero)
  return {
    ...range, status: "calculated" as const,
    equity: print(equity), cash: print(cash), fundingLimit: print(fundingLimit),
    headroom: print(budget - cash), downsideGap: print(downsideGap),
    minimumEbitda: print(requiredEarnings(asking)), earningsShortfall: print(requiredEarnings(downsideGap)),
    cashShortfall: print(max(cash - budget, zero)), aboveHigh: asking > high,
    usefulCashIncrease: print(usefulCashIncrease), priceWithMoreCash: print(priceWithMoreCash),
    cashAtSupportedPrice: print(priceWithMoreCash - debt + fees),
    binding: low === fundingLimit ? "Both constraints" : low < fundingLimit ? "Lower valuation" : "Sponsor cash",
    ceiling: print(ceiling), reduction: print(gap), cashAtCeiling: print(ceiling - debt + fees),
  }
}
