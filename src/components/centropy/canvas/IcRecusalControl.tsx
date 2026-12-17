"use client"

import { useRef, useState } from "react"
import { z } from "zod"
import type { IcWorkspace } from "../product/contracts"
import { centropyPost } from "../lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"

export function IcRecusalControl({ workspace, onRefresh, isLive }: {
  workspace: IcWorkspace; onRefresh: () => void; isLive?: () => boolean
}) {
  const { id, version } = workspace.case
  const scope = usePrivateRequestScope("recusal:" + id + ":" + version)
  const [selected, select] = useState("")
  const [notice, setNotice] = useState("")
  const sent = useRef(false)
  const members = workspace.committee.members.filter(row => z.uuid().safeParse(row.employeeId).success && typeof row.recused === "boolean")
  const member = members.find(row => row.employeeId === selected)
  if (!scope.allowed || !members.length) return null
  async function submit() {
    if (!member || sent.current || !scope.isCurrent(scope.key) || (isLive && !isLive())) return
    sent.current = true
    const recused = !member.recused
    setNotice("Recording…")
    try {
      const receipt = await centropyPost(`private-equity/ic/cases/${id}/recusals`, {
        employeeId: selected, recused, expectedCaseVersion: version,
        expectedRecusalRevision: member.recusalRevision ?? null,
      })
      z.object({ icCaseId: z.literal(id), employeeId: z.literal(selected), recused: z.literal(recused) }).parse(receipt)
      if (scope.isCurrent(scope.key)) setNotice("Recorded. Review the refreshed committee before acting.")
    } catch {
      if (scope.isCurrent(scope.key)) setNotice("Change unconfirmed. Refresh and check the committee before retrying.")
    }
    if (scope.isCurrent(scope.key)) onRefresh()
  }
  return <details className="ct-ic-vote">
    <summary>Committee recusals</summary>
    <p>Changing eligibility keeps historical votes and requires a fresh packet review.</p>
    <label>Committee member <select value={selected} disabled={!!notice} onChange={event => select(event.target.value)}>
      <option value="">Choose a member</option>
      {members.map(row => <option key={String(row.employeeId)} value={String(row.employeeId)}>
        {String(row.memberRole)} · {String(row.employeeId)} · {row.recused ? "Recused" : "Not recused"}
      </option>)}
    </select></label>
    {member && <button type="button" disabled={!!notice} onClick={() => void submit()}>
      {member.recused ? "Confirm lifting recusal" : "Confirm recusal"} for this case
    </button>}
    {notice && <p role="status">{notice}</p>}
  </details>
}
