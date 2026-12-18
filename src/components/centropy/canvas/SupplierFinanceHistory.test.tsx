import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { bindExitReview, bindFinanceHistory, ExitReadback } from "./SupplierFinanceHistory"

const record = (hex: string) => ({
  owner: "S7", id: "economic-record:" + hex.repeat(64), version: "v1", contentDigest: hex.repeat(64),
})
const original = record("a"), correction = record("b")
const asOf = "2026-05-01T00:00:00.000Z"
const history = {
  schema: "finnor.supplier-economic-history.v1" as const, originalWorkId: "work", effectId: "effect",
  originalDeadlineAt: asOf, postingRecordRef: original, mandateRef: record("c"), unitId: "line",
  receiptDigest: "sha256:" + "d".repeat(64), asOf, status: "RECONCILIATION_REQUIRED" as const,
  corrections: [correction], reason: "SUPPLIER_POSTING_RECONCILIATION_REQUIRED", gross: null,
  recognizedNetProfit: null, incrementalCash: null, executionAuthorityGranted: false as const,
}
const review = {
  asOf, postingId: original.id, correctionId: correction.id, entityId: "portfolio", qualification: "GENERATED_CHALLENGE",
  projectedMinor: "5500", matchedUnits: "30", bankMinor: "0", journalMinor: "0", originalChoice: "HOLD", choice: "SELL",
  sellMinor: "8000", requiredProceedsMinor: "9500", originalHoldMinor: "10000", holdMinor: "9000",
  interests: [{ vehicleId: "core", kind: "FUND", holdMinor: "6400", feeMinor: "350", sellMinor: "6000" },
    { vehicleId: "side", kind: "CO_INVEST", holdMinor: "2150", feeMinor: "100", sellMinor: "2000" }],
  recognizedProfitMinor: null, service: null, collections: null, executionAuthorityGranted: false, additionalOperatingCreditMinor: "0",
}
const bind = (patch = {}) => bindExitReview({ financeReview: { ...review, ...patch } }, history, "portfolio", "1000")
describe("Work exit readback", () => {
  it("shows the fee and correction without adding a second operating benefit", () => {
    const view = renderToStaticMarkup(<ExitReadback review={bind()!} />)
    for (const phrase of ["Synthetic", "HOLD to SELL", "55.00 USD", "90.00 USD", "100.00 USD", "3.50 USD",
      "Fund core", "Co-investor side", "net bank movement 0.00 USD", "No authority"]) expect(view).toContain(phrase)
  })
  it.each([{ entityId: "other" }, { correctionId: null }, { postingId: correction.id }, { holdMinor: "8000" },
    { bankMinor: "1000" }, { matchedUnits: "0" }, { recognizedProfitMinor: "1" }, { additionalOperatingCreditMinor: "1000" },
    { interests: review.interests.map(i => ({ ...i, vehicleId: "core" })) }, { asOf: "2026-04-30T23:59:59Z" }])(
    "withholds a mismatched review %o", patch => expect(bind(patch)).toBeNull())

  const file = process.env.FINNOR_S7_EXIT_DISPLAY
  if (file) it("binds all three real signed responses to the retained desk witness", () => {
    const { witness, snapshots } = JSON.parse(readFileSync(file, "utf8"))
    expect(snapshots).toHaveLength(3)
    for (const snapshot of snapshots) {
      const h = bindFinanceHistory(snapshot, witness, witness.tenantId)
      expect(h).not.toBeNull()
      const r = bindExitReview(snapshot, h!, witness.operatingEntityId, witness.postedCreditMinor)
      expect(r).not.toBeNull()
      expect(renderToStaticMarkup(<ExitReadback review={r!} />)).toContain(snapshot.financeReview.choice)
    }
  })
})
