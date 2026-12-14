import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { StandingSettlementView } from "../product/contracts"
import { SettlementCommitments } from "./SettlementCommitments"

const id = (n: number) => "50000000-0000-4000-8000-" + String(n).padStart(12, "0")
const hash = (n: number) => String(n).repeat(64)
const time = "2026-04-01T00:00:01.000000Z"
const deadline = "2026-04-01T00:00:02.000001Z"
const reservation = { owner: "S5", id: "reservation:1", version: "v1", contentDigest: hash(3) }
const receipt = {
  schema: "finnor.supplier-credit-readback.v1", tenantId: id(1), workId: id(2), effectId: id(3), effectHash: hash(4),
  originalDeadlineAt: deadline, settledAt: time, approvedAt: "2026-04-01T00:00:00.000000Z",
  documentId: id(4), sourceVersionId: id(5), sourceByteSha256: hash(5), operationId: id(6),
  receiptDigest: "sha256:" + hash(6), readbackDigest: "sha256:" + hash(7), decisionDigest: "sha256:" + hash(8),
  postedCreditMinor: "20200", currency: "USD", classification: "present", creditPostedOn: "2026-04-01",
  operatingEntityId: "unit-5", allocation: reservation, materialEventId: id(8),
}
const commitment: StandingSettlementView = {
  effectId: id(3), effectHash: receipt.effectHash, materialEventId: id(8), materialEventAt: null,
  originalOwnerId: id(7), currentOwnerId: id(7), originalDeadlineAt: deadline, approvedAt: receipt.approvedAt,
  settledAt: time, currency: "USD", exposureMinor: "20200", outstandingMinor: "0", verifiedReceipt: receipt,
  outstandingAtDeadlineMinor: null, disposition: "settled_on_time", stepFailure: null, attempts: [], readbacks: [],
}
describe("Original supplier Work", () => {
  it("offers finance checks on the historical receipt without exposing a current amount or an unrelated receipt", () => {
    const mount = (workId: string) => renderToStaticMarkup(<SettlementCommitments workId={workId}
      commitments={[commitment]} isCurrent={() => true} onWorkUnavailable={() => {}} />)
    const view = mount(id(2))
    expect(view).toContain("Download cited workbook")
    expect(view).toContain("Finance history and corrections")
    expect(view).not.toContain("Matched gross posting")
    expect(mount(id(1))).not.toContain("Download cited workbook")
    expect(mount(id(1))).not.toContain("Finance history and corrections")
  })
})
