import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { OwnerResult } from "./OwnerResult"

const render = (route: string, value: unknown) =>
  renderToStaticMarkup(<OwnerResult route={route} value={value} readOnly={route !== "actions/:id/revert"} />)

it("distinguishes an unclaimed approval from a cancellation requiring reconciliation", () => {
  const pending = render("actions/:id/revert", { status: "pending", reverted: true })
  expect(pending).toContain("Approval withdrawn")
  expect(pending).toContain("pending")
  const unknown = render("actions/:id/revert", { status: "reconciliation_required", reverted: false, reconciliationRequired: true })
  expect(unknown).toContain("Reconciliation required")
  expect(unknown).not.toContain("Approval withdrawn")
  expect(unknown).not.toContain("cancelled")
})

it("keeps a prepared obligation and a commitment distinct from execution or settlement", () => {
  const prepared = render("obligations/read", { status: "PREPARED_UNADMITTED", executionAuthorityGranted: false, nested: { id: "deep-reference" } })
  expect(prepared).toContain("Prepared")
  expect(prepared).toContain("No execution authority")
  expect(prepared).not.toContain("deep-reference")
  expect(prepared).toContain("View full record")
  const committed = render("obligations/read-commitment", { settlementEstablished: false, executionAuthorityGranted: false, commitmentReceipt: { kind: "REFERENCE" } })
  expect(committed).toContain("Settlement remains unconfirmed")
  expect(committed).toContain("No execution authority")
})

it("preserves unknown costs, exact resource units and the difference between empty and missing data", () => {
  const budgets = render("obligations/budget-status", { budgets: [
    { resourceId: "quota", remaining: "9007199254740993", unit: "request" }
  ], costs: { money: null, status: "UNMETERED" } })
  expect(budgets).toContain("9007199254740993 request")
  expect(budgets).toContain("Cost is unmetered")
  expect(render("allocations/resources", { resources: [], outstanding: [] })).toContain("No resources recorded")
  expect(render("allocations/resources", {})).not.toContain("No resources recorded")
})

it("puts stale input and the next check ahead of source detail", () => {
  expect(render("allocations/validate", { status: "STALE_INPUT" })).toContain("Refresh the source")
  expect(render("allocations/validate", { status: "OTHER" })).not.toContain("Refresh the source")
})
