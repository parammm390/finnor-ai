import { describe, expect, it } from "vitest"
import type { IcWorkspace, UnderwritingRun } from "../product/contracts"
import { affectsCanvas, decisionGap, type CanvasCut } from "./canvas-read-cut"
import { decisionCitations, nearestFailure, reviewFacts } from "./decision-review"
import { icVoteBasis } from "./ic-vote-model"

const id = (n: number) => "90000000-0000-4000-8000-" + String(n).padStart(12, "0")
const time = "2026-04-01T00:00:00.000Z"
const links = [{ sourceKind: "ARTIFACT_ANCHOR", documentId: id(2), documentVersionId: id(3),
  anchorId: "cell:terms:A1", anchorHash: "a".repeat(64), expiresAt: time }]
const committee = {
  currentRecommendation: { sources: links }, viewer: { employeeId: id(5) },
  committee: { members: [] }, case: { id: id(7), tenantId: id(8), investmentCaseId: id(9) },
  readiness: { blockers: [] }, questions: [], conditions: [], dissents: [], controls: { recordVote: false },
  packetRevision: { id: "new", openedRevisionId: "old", blockedReasons: ["SOURCE_NOT_CURRENT:" + id(1)] },
  canvasEvidence: { historical: true, documents: [{ documentId: id(2), pinnedVersionId: id(3), currentVersionId: id(4) }] },
} as unknown as IcWorkspace

describe("Signed reviewer dependencies", () => {
  it("does not follow the latest version, infer a new anchor or transfer a vote", () => {
    const facts = reviewFacts(committee)
    expect(facts.previous).toBe(true)
    expect(facts.citations).toEqual([expect.objectContaining({ historical: true, documentVersionId: id(3), anchorHash: "a".repeat(64) })])
    expect(facts.boundaries).toEqual([{ label: "Cited source expires", at: time }])
    expect(facts.constraints).toEqual(["SOURCE_NOT_CURRENT"])
    expect(decisionCitations({ ...committee, currentRecommendation: { sources: [{ ...links[0], documentVersionId: id(4) }] } })).toEqual([])
    expect(icVoteBasis(committee).basis).toBeNull()
  })

  it("keeps unrelated Work inert and requires the selected Work to support the decision", () => {
    const selection = { workId: id(1), root: null, icCaseId: id(7) }
    const cut = { ic: committee, underwriting: {}, work: { work: { id: id(1) }, read: { complete: true } },
      manifest: { selection, versions: { projection: { documents: [], visibleWorkIds: [id(1)] }, ic: { evidence: committee.canvasEvidence } } } } as unknown as CanvasCut
    expect(affectsCanvas(selection, cut, "works/" + id(6))).toBe(false)
    expect(affectsCanvas(selection, cut, "works/" + id(1))).toBe(true)
    expect(affectsCanvas(selection, cut, "documents/" + id(2))).toBe(true)
    expect(decisionGap(cut)).toMatch(/no verified link/)
    expect(decisionGap({ ...cut, work: null })).toMatch(/unavailable/)
  })

  it("compares only evaluated failures on the same model, engine and effective date", () => {
    const run = (key: number, values: number[], passed = false) => ({
      id: id(key), modelVersionId: id(2), engineVersion: "1", modelSemanticHash: "model", worldAt: time,
      status: "SUCCEEDED", inputSnapshot: { investmentCaseId: id(9), values: Object.fromEntries(values.map((value, i) => ["term"+i, { value }])) },
      result: { checks: [{ passed, severity: "error", message: "Below required reserve" }] },
    } as unknown as UnderwritingRun)
    const pin = run(20, [1,2], true)
    const hidden = { ...run(21,[1,2]), worldAt: "2026-04-02T00:00:00.000Z" }
    expect(nearestFailure(pin, [pin, hidden, run(22,[0,1]), run(23,[1,1]), run(24,[1,2],true)])?.changed).toEqual(["term1"])
    expect(nearestFailure(pin, [pin, hidden, { ...run(25,[1,2]), modelVersionId: id(4) }])).toBeNull()
  })
})

// Independent path oracle for the synthetic cash fixture. Production review
// consumes only owner results. This fixture cannot create a permission.
describe("Cash paths cannot confer a review or execution right", () => {
  for (const [version, charge, worst] of [[17, 0, [84,100,99,105]], [18, 3, [81,97,96,102]]] as const) {
    it("accounts for collection timing on revision " + version, () => {
      const balance = 180 - 36 - charge
      const paths = (now: number, fixed: boolean, contingent: boolean) => ["early", "late", "absent"].map(when => {
        const opening = balance - now
        const beforeDue = opening + (when === "early" ? 62 : 0)
        const due = beforeDue - (fixed || (contingent && when === "early") ? 6 : 0)
        const closing = due + (when === "late" ? 62 - (contingent ? 6 : 0) : 0)
        return Math.min(opening, beforeDue, due, closing)
      })
      const plans = [paths(60,false,false), paths(44,false,false), paths(39,true,false), paths(39,false,true)]
      expect(plans.map(path => Math.min(...path))).toEqual(worst)
      expect(plans[2]).toEqual([105-charge,99-charge,99-charge])
      expect(plans[3]).toEqual([105-charge,105-charge,105-charge])
      for (const minimum of worst) {
        const read = { ...committee, currentRecommendation: { ...committee.currentRecommendation, minimum, floor: 100 } }
        expect(icVoteBasis(read).basis).toBeNull()
      }
    })
  }
})
