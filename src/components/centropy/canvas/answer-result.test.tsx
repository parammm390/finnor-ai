import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { ReviewedFinancialDocuments } from "../../../../finnor-os/packages/shared-types/src/document-financial-review"
import { AnswerCanvas } from "./AnswerCanvas"
import { readAnswerResult } from "./answer-result"

const current: ReviewedFinancialDocuments = {
  status: "reviewed", coverage: "registered_sources", documentsReviewed: 2, comparableGroups: 1, gaps: [],
  findings: [{
    metric: "EBITDA", periodStart: "2025-01-01T00:00:00.000Z", periodEnd: "2025-12-31T00:00:00.000Z",
    currency: "USD", unit: "currency", frequency: "annual", calendar: "OWNER_RECORDED",
    consolidation: "OWNER_SUBJECT_ONLY", instrument: "UNSPECIFIED", spread: "1000000",
    assertions: [
      { value: "18000000", source: { documentId: "11111111-1111-4111-8111-111111111111", versionId: "21111111-1111-4111-8111-111111111111",
        title: "Retained diligence", sha256: "a".repeat(64), anchor: { sheet: "Financials", cell: "C2" } } },
      { value: "19000000", source: { documentId: "31111111-1111-4111-8111-111111111111", versionId: "41111111-1111-4111-8111-111111111111",
        title: "Retained reconciled", sha256: "b".repeat(64), anchor: { sheet: "Financials", cell: "C2" } } },
    ],
  }],
}
const work = { status: "completed", updatedAt: "2026-12-01T00:00:00.000Z", finalOutcome: {
  kind: "answer", answer: { kind: "answer", readOnly: true, spokenSummary: "Open the source comparison.", display: { title: "Financial source review" } },
} }

describe("current source evidence beside a historical comparison", () => {
  it("renders retained figures and exact versions while the saved comparison stays stale and cannot export", () => {
    const result = readAnswerResult({ work, documentReview: { status: "stale" }, currentDocumentReview: current })!
    expect(result.documentReview).toEqual({ status: "stale" })
    const markup = renderToStaticMarkup(createElement(AnswerCanvas, { result, onInspectWork() {}, onDownloadBrief: async () => {} }))
    expect(markup).toContain('aria-label="Current document evidence"')
    expect(markup).toContain("Current evidence available")
    expect(markup).toContain("Saved comparison: ")
    expect(markup).toContain("Retained diligence")
    expect(markup).toContain("USD 18,000,000")
    expect(markup).toContain("USD 19,000,000")
    expect(markup).toContain("21111111-1111-4111-8111-111111111111")
    expect(markup).not.toContain("Download diligence brief")
  })

  it("does not expose a supplied current review when the owner reports the saved comparison unavailable", () => {
    const result = readAnswerResult({ work, documentReview: { status: "unavailable" }, currentDocumentReview: current })!
    expect(result.currentDocumentReview).toBeNull()
    const markup = renderToStaticMarkup(createElement(AnswerCanvas, { result, onInspectWork() {} }))
    expect(markup).not.toContain("USD 18,000,000")
    expect(markup).not.toContain('aria-label="Current document evidence"')
  })
})
