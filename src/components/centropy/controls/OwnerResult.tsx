"use client"

import Link from "next/link"
import { useLayoutEffect, useRef, useState } from "react"
import { RecordedFields } from "./StructuredFields"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function outcome(route: string, data: Record<string, unknown>, readOnly: boolean) {
  if (data.reconciliationRequired === true || data.status === "reconciliation_required")
    return "Reconciliation required. Check the latest external result before retrying."
  if (route === "actions/:id/revert" && data.reverted === true) {
    if (data.status === "pending") return "Approval withdrawn. The action is pending review."
    if (data.status === "cancelled" && data.reconciliationRequired === false) return "Workflow cancelled."
  }
  if (data.status === "STALE_INPUT") return "Inputs have changed. Refresh the source and validate again before proceeding."
  if (data.status === "PREPARED_UNADMITTED") return "Prepared. Execution still requires authorization."
  if (route === "obligations/read-commitment" && data.commitmentReceipt) return "Commitment receipt returned."
  if (typeof data.status === "string" && data.status.trim()) return data.status.replaceAll("_", " ")
  return readOnly ? "Record returned" : "Request received. Check the record for the outcome."
}

function Budget({ value }: { value: Record<string, unknown> }) {
  return <>
    {Array.isArray(value.budgets) && (value.budgets.length
      ? <ul>{value.budgets.map((entry, index) => {
        const { resourceId, remaining, unit } = record(entry)
        return <li key={index}>{typeof resourceId === "string" && typeof remaining === "string" && typeof unit === "string"
          ? `${resourceId} ${remaining} ${unit} remaining` : "Check the full budget record."}</li>
      })}</ul>
      : <p>No compute or attention budgets were returned.</p>)}
    {record(value.costs).status === "UNMETERED" && <p>Cost is unmetered. The amount is unknown.</p>}
  </>
}

export function OwnerResult({ route, value, readOnly }: { route: string; value: unknown; readOnly: boolean }) {
  const data = record(value)
  const [expanded, setExpanded] = useState(false)
  const heading = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    const target = heading.current
    if (!target || target.closest("details:not([open])")) return
    if (document.activeElement !== document.body && !target.closest(".ct-record-form")?.contains(document.activeElement)) return
    target.focus({ preventScroll: true })
    target.closest(".ct-record-result")?.scrollIntoView({ block: "nearest" })
  }, [])
  return <>
    <p ref={heading} tabIndex={-1}><strong>{outcome(route, data, readOnly)}</strong></p>
    {data.executionAuthorityGranted === false && <p>No execution authority was granted.</p>}
    {data.settlementEstablished === false && <p>Settlement remains unconfirmed.</p>}
    {route === "allocations/resources" && Array.isArray(data.resources) && Array.isArray(data.outstanding) &&
      <p><span className="ct-facts"><span>{data.resources.length ? `Resources recorded ${data.resources.length}` : "No resources recorded"}</span><span>Outstanding commitments</span><span>{data.outstanding.length}</span></span></p>}
    {route === "obligations/budget-status" && <Budget value={data} />}
    {typeof data.threadId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.threadId) &&
      <p><Link href={`/centropy/investigations/${data.threadId}`}>Open this decision in its Investigation</Link></p>}
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>View full record</summary>
      {expanded && <RecordedFields value={value} />}
    </details>
  </>
}
