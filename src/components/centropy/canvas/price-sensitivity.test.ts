import { execFileSync } from "node:child_process"
import { describe, expect, it } from "vitest"
import type { CheckedDocumentValuation } from "../../../../finnor-os/packages/shared-types/src/document-financial-review"
import { priceSensitivity, type Terms } from "./price-sensitivity"

const sample: Terms = { currency: "USD", base: "12", loss: "3.25", multiple: "8", debt: "24",
  fees: "2", budget: "53", asking: "86", sponsorOnly: true }

describe("price and funding constraints", () => {
  it("separates the part of a price gap that cash can cover from the part requiring new earnings evidence", () => {
    for (const [asking, budget, usefulCashIncrease, downsideGap, priceWithMoreCash, cashAtSupportedPrice] of [
      ["86", "44", "4", "16", "70", "48"],
      ["86", "48", "0", "16", "70", "48"],
      ["86", "53", "0", "16", "70", "48"],
      ["69", "44", "3", "0", "69", "47"],
      ["66", "44", "0", "0", "66", "44"],
      ["70.0001", "47.9999", "0.0001", "0.0001", "70", "48"],
    ] as const) {
      expect(priceSensitivity({ ...sample, asking, budget })).toMatchObject({
        status: "calculated", usefulCashIncrease, downsideGap, priceWithMoreCash, cashAtSupportedPrice,
      })
    }
  })
  it("separates the two requirements to meet the full ask even after the first constraint switches", () => {
    for (const [budget, cashShortfall] of [["44", "20"], ["48", "16"], ["53", "11"], ["64", "0"]] as const) {
      expect(priceSensitivity({ ...sample, budget })).toMatchObject({
        status: "calculated", minimumEbitda: "10.75", earningsShortfall: "2", aboveHigh: false, cashShortfall,
      })
    }
    // No loss recovery alone supports the premium over the higher case.
    expect(priceSensitivity({ ...sample, asking: "96.0001", budget: "90" })).toMatchObject({
      minimumEbitda: "12.0001", earningsShortfall: "3.2501", aboveHigh: true, cashShortfall: "0",
    })
    // Rounding to nearest would incorrectly let 8.3333 × 3 support 25.
    expect(priceSensitivity({ ...sample, multiple: "3", asking: "25", loss: "4" })).toMatchObject({
      minimumEbitda: "8.3334", earningsShortfall: "0.3334", aboveHigh: false,
    })
  })
  it("recomputes both limits with independent decimal arithmetic and preserves sub-cent differences", () => {
    const cases = [
      sample, { ...sample, budget: "44" }, { ...sample, debt: "-3", fees: "0", budget: "73" },
      { ...sample, multiple: "9.9833", base: "10.2719", loss: "0.2223", debt: "1.0027", budget: "100" },
      { ...sample, budget: "55", asking: "70" }, { ...sample, asking: "69.9999" },
      { ...sample, base: "2500000000000000", loss: "0.0001", budget: "19000000000000000.0012", asking: "19000000000000022.0013" },
    ]
    const expected = JSON.parse(execFileSync("python3", ["-c", `
from decimal import Decimal as D, getcontext, ROUND_CEILING
import json, sys
getcontext().prec = 100
def clean(x):
    return format(x.normalize(), 'f')
rows = []
for d in json.load(sys.stdin):
    price, debt, limit, fees, base, loss, ratio = (D(d[k]) for k in ('asking','debt','budget','fees','base','loss','multiple'))
    low = base * ratio - loss * ratio
    available = limit - fees + debt
    maximum = min(available, low)
    supported = min(price, low)
    required = supported - debt + fees
    minimum = (price / ratio).quantize(D('0.0001'), rounding=ROUND_CEILING)
    rows.append({k:clean(v) for k,v in dict(minimumEbitda=minimum, earningsShortfall=max(D(0),minimum-base+loss),
      cashShortfall=max(D(0),price-debt+fees-limit),low=low, high=base*ratio, ceiling=maximum, spread=loss*ratio,
      cash=price-debt+fees, equity=price-debt, fundingLimit=available, headroom=available-price,
      usefulCashIncrease=max(D(0),required-limit), downsideGap=price-supported,
      priceWithMoreCash=supported, cashAtSupportedPrice=required,
      reduction=max(D(0),price-maximum), cashAtCeiling=maximum-debt+fees).items()})
print(json.dumps(rows))
`], { input: JSON.stringify(cases), encoding: "utf8" }))
    cases.forEach((data, i) => expect(priceSensitivity(data)).toMatchObject({ status: "calculated", ...expected[i] }))
  })

  it("does not invent missing terms or treat a negative equity price as sponsor capacity", () => {
    for (const change of [{ sponsorOnly: false }, { fees: "" }, { budget: "1e6" }, { multiple: "100.0001" },
      { loss: "12" }, { loss: "-1" }, { base: "1,000" }, { debt: "" }, { currency: "USD/EUR" }, { fees: "0.00001" }])
      expect(priceSensitivity({ ...sample, ...change }).status).toBe("incomplete")
    for (const change of [{ debt: "90" }, { debt: "75" }, { budget: "1" }, { debt: "-55" }])
      expect(priceSensitivity({ ...sample, ...change }).status).toBe("infeasible")
  })

  it("takes the least supported price across all reviewed cases and stops on inconsistent source calculations", () => {
    const reviewed: CheckedDocumentValuation = {
      status: "calculated", scopeName: "Harbour", currency: "GBP", entryMultiple: "8",
      periodStart: "2025-01-01T00:00:00Z", periodEnd: "2025-12-31T00:00:00Z",
      consolidation: "GROUP", instrument: "UNSPECIFIED", calendar: "FY",
      enterpriseValueSpread: "48", funding: { status: "calculated", netDebt: "19", fees: "3" },
      cases: [14, 8, 12].map(n => ({ source: { documentId: crypto.randomUUID(), versionId: crypto.randomUUID(),
        sha256: "f".repeat(64), title: "Accounts " + n, anchor: { sheet: "Summary", cell: "A3" } },
        ebitda: String(n), enterpriseValue: String(n * 8),
        funding: { equityPrice: String(n * 8 - 19), sponsorCash: String(n * 8 - 16) } })),
    }
    expect(priceSensitivity(sample, reviewed)).toMatchObject({ currency: "GBP", low: "64", ceiling: "64", cash: "70", reduction: "22",
      minimumEbitda: "10.75", earningsShortfall: "2.75", cashShortfall: "17", aboveHigh: false })
    for (const field of ["enterpriseValue", "ebitda"] as const) {
      const changed = structuredClone(reviewed)
      changed.cases[1]![field] = "100"
      expect(priceSensitivity(sample, changed).status).toBe("incomplete")
    }
    expect(priceSensitivity(sample, { ...reviewed, enterpriseValueSpread: "0" }).status).toBe("incomplete")
    reviewed.cases[1]!.funding!.sponsorCash = "0"
    expect(priceSensitivity(sample, reviewed).status).toBe("incomplete")
  })
})
