import { describe, expect, it } from "vitest"
import type { IcWorkspace, UnderwritingRun } from "../product/contracts"
import { affectsCanvas, decisionGap, decisionVersion, type CanvasCut } from "./canvas-read-cut"
import { decisionCitations, nearestFailure, reviewFacts } from "./decision-review"
import { bindCanvasChoices } from "../../../../finnor-os/apps/api/lib/canvas-choices"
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
  canvasEvidence: { historical: true, documents: [{ documentId: id(2), pinnedVersionId: id(3), currentVersionId: id(4),
    pinnedContentHash: "b".repeat(64), currentContentHash: "c".repeat(64) }] },
} as unknown as IcWorkspace

describe("Signed reviewer dependencies", () => {
  it("labels the deadline of a waiting IC preparation approval from its Work event", () => {
    const work = {
      eventWaits: [{ id: id(10), status: "waiting", expectedEventType: "action.state_changed",
        deadlineAt: "2026-04-02T00:00:00.000Z", matchedEventId: null }],
    } as unknown as CanvasCut["work"]
    expect(reviewFacts(committee, undefined, work).boundaries).toContainEqual({
      label: "action.state changed", at: "2026-04-02T00:00:00.000Z",
    })
  })

  it("does not follow the latest version, infer a new anchor or transfer a vote", () => {
    const facts = reviewFacts(committee)
    expect(facts.previous).toBe(true)
    expect(facts.citations).toEqual([expect.objectContaining({ historical: true, documentVersionId: id(3), byteSha256: "b".repeat(64),
      comparison: { versionId: id(4), byteSha256: "c".repeat(64) }, anchorHash: "a".repeat(64) })])
    expect(facts.boundaries).toEqual([{ label: "Cited source expires", at: time }])
    expect(facts.constraints).toEqual(["SOURCE_NOT_CURRENT"])
    expect(decisionCitations({ ...committee, currentRecommendation: { sources: [{ ...links[0], documentVersionId: id(4) }] } })).toEqual([])
    expect(icVoteBasis(committee).basis).toBeNull()
  })

  it("keeps a valid older citation readable when a replacement cannot be identified", () => {
    const evidence = committee.canvasEvidence!
    const cutWith = (patch: Record<string, unknown>) => ({ ...committee, canvasEvidence: {
      ...evidence, documents: [{ ...evidence.documents[0], ...patch }],
    } })
    expect(decisionCitations(cutWith({ currentContentHash: null }))[0]).toMatchObject({
      documentVersionId: id(3), historical: true, comparison: undefined,
    })
    expect(decisionCitations(cutWith({ currentVersionId: id(3), currentContentHash: "b".repeat(64) }))[0])
      .toMatchObject({ historical: false, comparison: undefined })
    expect(decisionCitations(cutWith({ pinnedContentHash: "missing" }))).toEqual([])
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
    const unfenced = { ...cut.ic!, controls: { ...cut.ic!.controls, recordVote: true } }
    expect(decisionGap({ ...cut, ic: unfenced })).toMatch(/not verified the selected Work revision/)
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


describe("Rechecking a reviewed decision", () => {
  it("holds confirmation across repeated reads only if all owner versions still agree", () => {
    const version = (eventSequence = 4, authorityRevision = 2, planRevision = 1, current = id(9), signature = "a") =>
      decisionVersion({ signature, manifest: { selection: { workId: id(1) }, unavailable: [],
        versions: {
          work: { id: id(1), eventSequence, planRevision, payloadHash: signature },
          projection: { authorityRevision, documents: [{ documentId: id(2), versionId: current }] },
          underwriting: { runs: [{ id: id(3), inputHash: "original" }] },
          ic: { evidence: { revision: "packet" } },
        } } } as unknown as CanvasCut)
    expect(version()).toBe(version(4, 2, 1, id(9), "reread"))
    for (const moved of [version(5), version(4, 3), version(4, 2, 2), version(4, 2, 1, id(10))])
      expect(moved).not.toBe(version())
  })

  it("keeps a vote confirmable when only the comparison observation time advances", () => {
    const version = (asOf: number, dueNow = "39") => decisionVersion({
      manifest: { selection: { workId: id(1) }, unavailable: [], versions: { ic: { packetRevisionId: id(2) } } },
      work: { canvasChoices: { decisionDigest: "decision", exploration: { conditionalOnly: true,
        result: { asOf, proposal: "shared", alternatives: [{ key: "shared", dueNow }] } } } },
    } as unknown as CanvasCut)
    expect(version(Date.parse(time) + 1000)).toBe(version(Date.parse(time)))
    expect(version(Date.parse(time) + 1000, "40")).not.toBe(version(Date.parse(time)))
  })

  it("admits a conditional comparison only on its exact active decision, viewer, bytes and time", () => {
    const end = "2026-04-01T00:01:00.000Z"
    const digest = "sha256:" + "1".repeat(64)
    const wake = { workId: id(1), tenantId: id(2), principalId: id(3), workInputId: id(4), objectiveLoopId: id(5),
      documentId: id(6), versionId: id(7), previousVersionId: id(8), decisionAt: time, digest,
      sourceByteSha256: "a".repeat(64), previousByteSha256: "b".repeat(64) }
    const scope = { tenantId: id(2), principalId: id(3), workId: id(1), decisionId: digest }
    const binding = { workId: id(1), tenantId: id(2), employeeId: id(3), checkedAt: time, authorityRevision: 5,
      plans: [{ id: id(9), status: "active", planningSnapshot: { sourcingDecision: wake } }],
      documents: [{ documentId: id(6), versionId: id(7), contentHash: "a".repeat(64) }] }
    const minimum = { at: "entry", balance: "102" }
    const option = { key: digest, offer: "shared", kind: "partnership", method: "routing", latest: Date.parse(end),
      trigger: "on-collection", triggerRef: "invoice", dueNow: "39", deferred: "6", displaced: "0", reserved: "0",
      reserve: 0, fee: "0", reasons: [], missingRights: ["binding-supplier-term", "verified-answer"],
      histories: ["early", "late", "absent"].map(collection => ({ collection, minimum, breach: null,
        outstanding: collection === "absent" ? "6" : "0" })),
      worst: { ...minimum, collection: "absent" }, onRefusalOrSilence: { move: "decline", cost: "0", retainPriorHold: "36" } }
    const result = { status: "proposal", authorityGranted: false, basis: digest, deadline: end, currency: "USD", unit: "mandate",
      asOf: Date.parse(time), assumptions: { purpose: "sourcing", rightsRevision: "5", scope,
        terms: { unit: "mandate", currency: "USD", commitBy: end, floor: "100", held: "36", dueNow: "3", fixedDue: end,
          collection: { id: "invoice", amount: "62", irrevocable: true } } },
      proposal: digest, alternatives: [option] }
    const read = { ...wake, employeeId: id(3), planRevisionId: id(9), plannerAttemptId: id(10), authorityRevision: 5,
      accessDecisionId: id(11), decisionDigest: digest, deadlineAt: end, latestExclusive: end, authorityGranted: false,
      priorVoteAppliesToProposal: false, remaining: { steps: 1, actions: 0, queries: 0, estimatedCostMicros: "0" },
      exploration: { conditionalOnly: true, anchor: { sheet: "Terms", address: "A1", id: "cell", hash: "c".repeat(64) }, result } }
    expect(bindCanvasChoices(read, binding)?.exploration.result.alternatives[0].histories[2].outstanding).toBe("6")
    const points = [minimum, { at: "2026-04-01T00:00:30.000Z", balance: "102" },
      { at: end, balance: "102" }, { at: "2026-04-01T00:02:00.000Z", balance: "102" }]
    const series = (changes: object) => bindCanvasChoices({ ...read, exploration: { ...read.exploration,
      result: { ...result, alternatives: [{ ...option, histories: option.histories.map(h =>
        h.collection === "absent" ? { ...h, points, ...changes } : h) }] } } }, binding)
    expect(series({})?.exploration.result.alternatives[0].histories[2].points).toEqual(points)
    expect(series({ points: points.slice(1) })).toBeNull()
    expect(series({ breach: minimum })).toBeNull()
    const dip = { ...points[2], balance: "99" }
    expect(series({ points: [points[0], points[1], dip, points[3]], minimum: dip, breach: dip })).toBeNull()
    for (const change of [{ checkedAt: end }, { employeeId: id(7) }, { authorityRevision: 6 }, { workId: id(4) },
      { documents: [{ ...binding.documents[0], contentHash: "d".repeat(64) }] }, { plans: [] }])
      expect(bindCanvasChoices(read, { ...binding, ...change })).toBeNull()
    for (const change of [{ authorityGranted: true }, { priorVoteAppliesToProposal: true },
      { exploration: { ...read.exploration, result: { ...result, alternatives: [option, option] } } }])
      expect(bindCanvasChoices({ ...read, ...change }, binding)).toBeNull()
  })
})
