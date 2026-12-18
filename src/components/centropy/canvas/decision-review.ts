import type { CanvasCut } from "./canvas-read-cut"
import type { IcWorkspace, UnderwritingRun, UnderwritingWorkspace } from "../product/contracts"

export type Citation = {
  documentId: string
  documentVersionId: string
  byteSha256: string
  comparison?: { versionId: string; byteSha256: string; anchorHash?: string }
  anchorId: string
  anchorHash: string
  historical: boolean
  context: string
}

export function decisionCitations(ic: IcWorkspace): Citation[] {
  const seen = new Map<string, Citation>()
  function include(links: unknown, context: string) {
    if (!Array.isArray(links)) return
    for (const link of links) {
      if (link?.sourceKind !== "ARTIFACT_ANCHOR") continue
      const { documentId, documentVersionId, anchorId, anchorHash } = link
      const pin = ic.canvasEvidence?.documents.find(d => d.documentId === documentId && d.pinnedVersionId === documentVersionId)
      if (!pin || !/^[a-f0-9]{64}$/.test(pin.pinnedContentHash) || typeof anchorId !== "string" || !anchorId || !/^[a-f0-9]{64}$/.test(anchorHash)) continue
      const key = JSON.stringify([documentId, documentVersionId, anchorId, anchorHash])
      const historical = pin.currentVersionId !== documentVersionId
      const comparison = historical && pin.currentVersionId && pin.currentContentHash &&
        /^[a-f0-9]{64}$/.test(pin.currentContentHash) && anchorId.startsWith("cell:")
        ? { versionId: pin.currentVersionId, byteSha256: pin.currentContentHash } : undefined
      if (!seen.has(key)) seen.set(key, { documentId, documentVersionId, anchorId, anchorHash,
        byteSha256: pin.pinnedContentHash, historical, comparison, context })
    }
  }
  include(ic.currentRecommendation?.sources, "Recommendation")
  for (const row of ic.questions) include(row.sources, row.question || "Question")
  for (const row of ic.conditions) include(row.sources, row.title || "Condition")
  for (const row of ic.dissents) include(row.sources, "Dissent")
  return [...seen.values()]
}

// A distance in changed input fields, never a dollar ranking or authority to act.
// Only compare observed, evaluated siblings with an actual failed check.
export function nearestFailure(pin: UnderwritingRun, runs: UnderwritingRun[]) {
  const left = pin.inputSnapshot.values
  return runs.flatMap(run => {
    if (run.id === pin.id || run.status !== "SUCCEEDED" || !run.result || run.modelVersionId !== pin.modelVersionId
      || run.worldAt !== pin.worldAt || run.engineVersion !== pin.engineVersion || run.modelSemanticHash !== pin.modelSemanticHash
      || run.inputSnapshot.investmentCaseId !== pin.inputSnapshot.investmentCaseId) return []
    const failures = run.result.checks.filter(check => !check.passed && check.severity === "error")
    if (!failures.length) return []
    const right = run.inputSnapshot.values
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()
    const changed = keys.filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key]))
    return [{ run, failures, changed }]
  }).sort((a, b) => a.changed.length - b.changed.length || a.failures.length - b.failures.length
    || a.run.id.localeCompare(b.run.id))[0] ?? null
}

export const words = (value: string) => value.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase()

export function reviewFacts(ic: IcWorkspace, underwriting?: (UnderwritingWorkspace & { exactPin?: UnderwritingRun }) | null,
  work?: CanvasCut["work"]) {
  const packet = ic.packetRevision
  const previous = Boolean(ic.canvasEvidence?.historical || (packet?.openedRevisionId && packet.id !== packet.openedRevisionId))
  const id = ic.case.primaryUnderwritingRunId
  const pin = underwriting?.runs.find(run => run.id === id) ?? (underwriting?.exactPin?.id === id ? underwriting?.exactPin : null)
  const constraints = [...new Set([
    ...packet?.blockedReasons ?? [], ...ic.underwriting?.eligibilityBlockers ?? [],
    ...ic.readiness.blockers,
  ].map(code => code.split(":")[0]))]
  const boundaries: { label: string; at: string }[] = []
  function deadline(label: string, value: unknown) {
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) boundaries.push({ label, at: value })
  }
  for (const item of work?.standingSettlement ?? []) if (!item.settledAt) deadline("Original settlement deadline", item.originalDeadlineAt)
  if (work?.canvasChoices) {
    deadline("Binding commitment", work.canvasChoices.exploration.result.assumptions.terms.commitBy)
    deadline("Original Work deadline", work.canvasChoices.deadlineAt)
  }
  for (const wait of work?.eventWaits ?? []) if (wait.status === "waiting") deadline(words(wait.expectedEventType), wait.deadlineAt)
  for (const member of ic.committee.members) if (member.employeeId === ic.viewer.employeeId && member.votingEligible
    && Date.parse(String(member.effectiveFrom)) <= Date.parse(ic.asOf)
    && Date.parse(String(member.effectiveUntil)) > Date.parse(ic.asOf)) deadline("Voting membership ends", member.effectiveUntil)
  if (Array.isArray(ic.currentRecommendation?.sources))
    for (const link of ic.currentRecommendation.sources) deadline("Cited source expires", link?.expiresAt)
  for (const item of ic.conditions) if (item.required && !["SATISFIED","WAIVED"].includes(item.state ?? ""))
    deadline(item.title || "Required condition", item.dueAt)
  boundaries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return { previous, pin, constraints, boundaries, citations: decisionCitations(ic),
    failure: pin && underwriting ? nearestFailure(pin, underwriting.runs) : null }
}
