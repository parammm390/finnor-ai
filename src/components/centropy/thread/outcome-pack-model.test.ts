import { describe, expect, it } from "vitest"
import {
  buildGeneralDealMissionInput,
  buildReviewerReceiptPayload,
  formatInstallationStage,
  isInstallationStageAccepted,
} from "./outcome-pack-model"

describe("outcome-pack-model", () => {
  it("formats installation stages and marks only first-result acceptance as accepted", () => {
    expect(formatInstallationStage("not_configured")).toBe("Not configured")
    expect(formatInstallationStage("preflight_blocked")).toBe("Preflight blocked")
    expect(formatInstallationStage("preview_ready")).toBe("Preview ready (unaccepted)")
    expect(formatInstallationStage("shadow_verified")).toBe("Shadow verified (unaccepted)")
    expect(formatInstallationStage("awaiting_reviewer_acceptance")).toBe("Awaiting reviewer acceptance")
    expect(formatInstallationStage("ready_first_result_accepted")).toBe("First result accepted")

    expect(isInstallationStageAccepted("preview_ready")).toBe(false)
    expect(isInstallationStageAccepted("shadow_verified")).toBe(false)
    expect(isInstallationStageAccepted("awaiting_reviewer_acceptance")).toBe(false)
    expect(isInstallationStageAccepted("ready_first_result_accepted")).toBe(true)
  })

  it("builds trimmed reviewer receipt payloads and rejects blank notes", () => {
    const payload = buildReviewerReceiptPayload({
      packId: "deal_to_verified_closing_readiness",
      runId: "55555555-5555-4555-8555-555555555555",
      outcome: "accepted",
      note: "  Verified closing readiness on real run  ",
      expectedTemplateFingerprint: "a".repeat(64),
    })
    expect(payload).toEqual({
      packId: "deal_to_verified_closing_readiness",
      runId: "55555555-5555-4555-8555-555555555555",
      outcome: "accepted",
      note: "Verified closing readiness on real run",
      expectedTemplateFingerprint: "a".repeat(64),
    })

    expect(() => buildReviewerReceiptPayload({
      packId: "deal_to_verified_closing_readiness",
      runId: "55555555-5555-4555-8555-555555555555",
      outcome: "accepted",
      note: "   ",
    })).toThrow(/reviewer note/)
  })

  it.each(["Collect the invoice", "Secure the renewal", "Confirm closing readiness and post the credit", "Verify no open requests remain"])("rejects a closing check for %s", objective => {
    expect(() => buildGeneralDealMissionInput({dealId:crypto.randomUUID(), mode:"approval", objective, check:"closing_readiness"})).toThrow(/selected deal condition/)
  })

  it("preserves general deal mission canonical condition builder", () => {
    const input = buildGeneralDealMissionInput({
      dealId: "11111111-1111-4111-8111-111111111111",
      mode: "shadow",
      objective: "Confirm no open requests remain",
      check: "open_requests",
    })
    expect(input.subjectRefs).toEqual([{ entityType: "pe_deal", entityId: "11111111-1111-4111-8111-111111111111" }])
    expect(input.successCondition.source).toBe("explicit")
  })
})
