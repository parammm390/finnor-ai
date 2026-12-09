import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { ClaimEvidence } from "../../../../finnor-os/packages/private-equity/src/evidence-execution/claim-projection"
import { EvidenceClaimSummary } from "./EvidenceWorkbench"

const blocked: ClaimEvidence = {
  claimId: "adjustedRevenue",
  presence: "MISSING",
  freshness: "CURRENT",
  checkOutcome: "PASSED",
  sufficiency: "BLOCKED",
  reason: "MISSING_SOURCE",
  verifiedThen: false,
  recheckRequired: true,
  pinnedAt: null,
  output: null,
  checkerReceipt: null,
  inputs: [],
  transformations: [],
}

describe("EvidenceWorkbench claim states", () => {
  it("labels a missing source and blocks use even with a passing check", () => {
    const markup = renderToStaticMarkup(<EvidenceClaimSummary claim={blocked} onInspect={() => {}} />)
    expect(markup).toContain("<dt>Source presence</dt><dd>missing</dd>")
    expect(markup).toContain("<dt>Independent check</dt><dd>passed</dd>")
    expect(markup).toContain("<dt>Use for this calculation</dt><dd>Blocked</dd>")
    expect(markup).toContain("No matching records were found")
    expect(markup).not.toContain("Inspect evidence for")
  })

  it("distinguishes prior verification from current evidence eligibility", () => {
    const markup = renderToStaticMarkup(<EvidenceClaimSummary claim={{
      ...blocked, presence: "UNKNOWN", freshness: "STALE", checkOutcome: "NOT_AVAILABLE",
      reason: "SOURCE_RIGHTS_MEMBERSHIP_OR_WORK_CHANGED", verifiedThen: true,
    }} onInspect={() => {}} />)
    expect(markup).toContain("Verified at the earlier source cut; cannot be verified now.")
    expect(markup).toContain("This claim needs rechecking.")
    expect(markup).not.toContain("Inspect evidence for")
  })
})
