import { createElement, type ReactNode } from "react"
import { renderToReadableStream } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { CanvasDocument } from "./CanvasDocument"
import { composeCanvasDocument } from "./canvas-compose"
import { readScopedQueryResult } from "./answer-result"
import type { IcWorkspace, UnderwritingRun, UnderwritingWorkspace, WorkAggregateView } from "../product/contracts"
import { replacementRunBlocker } from "../controls/IcHumanControls"

vi.mock("next/navigation", () => ({
  usePathname: () => "/centropy/investigations",
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("./CanvasInstrument", () => ({ CanvasInstrument: ({ children }: { children: ReactNode }) => children }))

const AT = "2026-11-14T00:00:00.000Z"
const WORK_ID = "10000000-0000-4000-8000-000000000001"

it("uses the exact committee case from the completed scoped read", () => {
  const dealId = "10000000-0000-4000-8000-000000000072"
  const caseId = "10000000-0000-4000-8000-000000000073"
  const finalOutcome = {
    kind: "operational_query",
    presentation: { title: "Committee basis", text: "Pinned committee basis." },
    query: {
      request: { intent: "pe_world_state", compareWindow: "since_committee_approval", root: { entityType: "pe_deal", entityId: dealId } },
      result: { committeeBasis: { status: "available", caseId } },
    },
  }
  expect(readScopedQueryResult({ work: { status: "completed", updatedAt: AT, finalOutcome } }))
    .toMatchObject({ committee: true, dealId, caseId })
})
const THREAD = {
  id: "10000000-0000-4000-8000-000000000002",
  title: "Original Work",
  summary: null,
  revision: 3,
  activeWorkId: WORK_ID,
  activeObjectiveLoopId: null,
  lastActivityAt: AT,
  createdAt: AT,
  summaryThroughSequence: 0,
  activeReferences: [],
  unresolvedReferences: [],
  outcomeRefs: [],
} satisfies Parameters<typeof composeCanvasDocument>[0]["thread"]

const INVESTMENT_CASE_ID = "10000000-0000-4000-8000-000000000003"
const DEAL_ID = "10000000-0000-4000-8000-000000000004"
const IC_CASE_ID = "10000000-0000-4000-8000-000000000005"
const PIN_ID = "10000000-0000-4000-8000-000000000006"
const CANDIDATE_ID = "10000000-0000-4000-8000-000000000007"
const MODEL_VERSION_ID = "10000000-0000-4000-8000-000000000008"
const CANDIDATE_AT = "2026-11-15T00:00:00.000Z"
const REVIEW_AT = "2026-11-15T12:00:00.012345Z"

const pin: UnderwritingRun = {
  id: PIN_ID, modelVersionId: MODEL_VERSION_ID, scenarioId: null, sensitivityCell: false, workId: null,
  status: "SUCCEEDED", validity: "VALID", computedAt: AT, worldAt: AT, engineVersion: "test",
  modelSemanticHash: "model", inputHash: "pin-input", resultHash: "pin-result", failureCode: null,
  inputSnapshot: { schemaVersion: "1", investmentCaseId: INVESTMENT_CASE_ID, worldAt: AT, semanticHash: "pin-input", values: {} },
  result: { status: "SUCCEEDED", validity: "VALID", engineVersion: "test", modelSemanticHash: "model", inputSemanticHash: "pin-input", resultSemanticHash: "pin-result", values: {}, outputs: {}, checks: [], solverDiagnostics: [] },
}
const newer: UnderwritingRun = { ...pin, id: CANDIDATE_ID, computedAt: CANDIDATE_AT, resultHash: "candidate-result" }
const ic: IcWorkspace = {
  viewer: { employeeId: null },
  case: { id: IC_CASE_ID, dealId: DEAL_ID, investmentCaseId: INVESTMENT_CASE_ID, state: "PREPARING", version: 3, voteSetVersion: 0, votingBasisVersion: 2, currentRecommendationId: null, currentMemoId: null, primaryUnderwritingRunId: PIN_ID },
  investmentCase: { id: INVESTMENT_CASE_ID, title: "Investment case" },
  committee: { config: {}, members: [] },
  memo: null, deck: null, artifacts: { memo: null, deck: null },
  underwriting: { run: { id: pin.id, modelVersionId: pin.modelVersionId, resultHash: pin.resultHash, status: pin.status, validity: pin.validity }, checks: [], eligibleUnderPinnedPolicy: true, eligibilityBlockers: [] },
  questions: [], recommendations: [], currentRecommendation: null, votes: [], dissents: [], conditions: [],
  decisionProposal: null, decision: null, decisionProof: null, readiness: { votingEligible: false, decisionEligible: false, blockers: [], aggregation: null },
  controls: {}, controlBlockers: {}, asOf: REVIEW_AT,
  packetRevision: null,
}

function review(runs: UnderwritingRun[], overrides: Partial<Parameters<typeof composeCanvasDocument>[0]> = {}, invalidatedRuns?: UnderwritingWorkspace["invalidatedRuns"], exactPin?: UnderwritingRun) {
  const underwriting: NonNullable<Parameters<typeof composeCanvasDocument>[0]["underwriting"]> = {
    investmentCase: { id: INVESTMENT_CASE_ID, dealId: DEAL_ID, title: "Investment case", summary: null, state: "DRAFT", version: 1, createdAt: AT, updatedAt: AT },
    models: [], modelVersions: [], modelInputBindings: [], scenarios: [], runs, invalidatedRuns, exactPin, sensitivities: [], artifactBindings: [], artifactProjections: [], complete: true,
  }
  const { blocks } = composeCanvasDocument({ thread: THREAD, work: null, projection: null, builtAt: REVIEW_AT, ic, underwriting, ...overrides })
  return { basis: blocks.find(block => block.type === "decision_basis"), candidate: blocks.find(block => block.type === "underwriting_summary"), governance: blocks.find(block => block.type === "ic_governance") }
}

describe("Canvas committee basis", () => {
  it("excludes the stale run itself as a replacement, even with different UUID casing", () => {
    const stalePin = "10000000-0000-4000-8000-00000000000a"
    expect(replacementRunBlocker(stalePin, stalePin)).toMatch(/Choose a different run/)
    expect(replacementRunBlocker(stalePin, stalePin.toUpperCase())).toMatch(/Choose a different run/)
    expect(replacementRunBlocker(stalePin, CANDIDATE_ID)).toBeNull()
  })

  it("renders only the exact replacement-run form for a live, fresh read of a stale voting case", async () => {
    const staleIc: IcWorkspace = {
      ...ic, viewer: { employeeId: IC_CASE_ID }, case: { ...ic.case, state: "VOTING" },
      underwriting: { ...ic.underwriting!, eligibleUnderPinnedPolicy: false, eligibilityBlockers: ["ENTRY_SOURCE_SUPERSEDED"] },
    }
    async function render(historical: boolean, icReady: boolean, workspace = staleIc) {
      const document = composeCanvasDocument({ thread: THREAD, work: null, projection: null, builtAt: REVIEW_AT, ic: workspace })
      const stream = await renderToReadableStream(createElement(CanvasDocument, {
        document, ic: workspace, icReady, sourceErrors: [], refreshing: false, onRefresh: () => {},
        basisReview: { historical, canVote: false, href: null },
      }))
      await stream.allReady
      return new Response(stream).text()
    }
    const live = await render(false, true)
    expect(live).toContain('aria-label="Replace stale underwriting run"')
    expect(live).toContain('aria-label="Cases underwriting run"')
    expect(live).toContain(`value="${IC_CASE_ID}"`)
    expect(live).toMatch(/<button class="ct-record-primary" type="submit">Review record change/)
    expect(live).not.toContain("Review committee record changes")
    expect(live).not.toContain("Review official vote")
    for (const html of [
      await render(true, true),
      await render(false, false),
      await render(false, true, { ...staleIc, case: { ...staleIc.case, state: "DECIDED" } }),
    ]) expect(html).not.toContain('aria-label="Cases underwriting run"')
  })

  it("keeps the superseded exhibit pin visible without offering an action or exposing outputs", () => {
    const staleIc: IcWorkspace = { ...ic, underwriting: { ...ic.underwriting!, eligibleUnderPinnedPolicy: false, eligibilityBlockers: ["ENTRY_SOURCE_SUPERSEDED"] } }
    const { basis, candidate } = review([pin], { ic: staleIc })
    expect(basis).toMatchObject({ truthState: "STALE", payload: { runId: PIN_ID, modelVersionId: pin.modelVersionId, state: "stale", reason: expect.stringContaining("cited exhibit"), outputs: [], nextAction: null } })
    expect(candidate?.payload).toMatchObject({ runId: PIN_ID, evidenceFreshness: "stale", outputs: [] })
    expect(review([], { ic: staleIc, underwriting: null }).basis?.payload).toMatchObject({ runId: PIN_ID, state: "stale" })
  })

  it("keeps the older IC pin separate from a known failed, invalid candidate", () => {
    const failed: UnderwritingRun = { ...newer, status: "FAILED", validity: "INVALID", result: { ...newer.result, status: "FAILED", validity: "INVALID" } }
    const { basis, candidate } = review([failed, pin])
    expect(basis?.payload).toMatchObject({ runId: PIN_ID, modelVersionId: MODEL_VERSION_ID, votingBasisVersion: 2, state: "current", status: "SUCCEEDED", validity: "VALID" })
    expect(candidate).toMatchObject({ truthState: "KNOWN", payload: { runId: CANDIDATE_ID, status: "FAILED", validity: "INVALID", basisRelation: "not_pinned" } })
  })

  it("does not establish a basis when IC has no pin", () => {
    const { basis, candidate } = review([newer], { ic: { ...ic, case: { ...ic.case, primaryUnderwritingRunId: null }, underwriting: null } })
    expect(basis?.payload).toMatchObject({ runId: null, state: "blocked", reason: expect.stringContaining("no pinned") })
    expect(candidate?.payload).toMatchObject({ runId: CANDIDATE_ID, basisRelation: "not_pinned" })
  })

  it("does not substitute any candidate for a missing or mixed pin", () => {
    expect(review([newer]).basis?.payload).toMatchObject({ runId: PIN_ID, state: "blocked", outputs: [], reason: expect.stringContaining("missing from") })
    expect(review([{ ...pin, resultHash: "different version" }, newer]).basis?.payload).toMatchObject({ runId: PIN_ID, state: "blocked", outputs: [], reason: expect.stringContaining("disagree") })
  })

  it("keeps a newer valid unpinned run separate and excludes sensitivity runs", () => {
    const sensitivity = { ...newer, id: WORK_ID, computedAt: REVIEW_AT, sensitivityCell: true }
    const { basis, candidate } = review([pin, sensitivity, newer])
    expect(basis?.payload).toMatchObject({ runId: PIN_ID, state: "current" })
    expect(candidate?.payload).toMatchObject({ runId: CANDIDATE_ID, validity: "VALID", basisRelation: "not_pinned" })
  })

  it("uses the exact authorized read for a pin outside the recent-run window without turning it into a candidate", () => {
    const sensitivityRuns = Array.from({ length: 200 }, (_, index) => ({ ...newer, id: `10000000-0000-4000-8000-${String(100 + index).padStart(12, "0")}`, sensitivityCell: true }))
    const { basis, candidate } = review(sensitivityRuns, {}, undefined, pin)
    expect(basis?.payload).toMatchObject({ runId: PIN_ID, state: "current" })
    expect(candidate?.payload).toMatchObject({ runId: null })
  })

  it("does not hide a newer invalidated run behind an older readable run", () => {
    const stale = { id: CANDIDATE_ID, modelVersionId: MODEL_VERSION_ID, computedAt: CANDIDATE_AT, sensitivityCell: false, status: "INVALIDATED", validity: "INVALID", result: null, inputSnapshot: null, reason: "EVIDENCE_DERIVATION_NOT_CURRENT" } as const
    const { basis, candidate } = review([pin], {}, [stale])
    expect(basis?.payload).toMatchObject({ runId: PIN_ID, state: "current" })
    expect(candidate).toMatchObject({ truthState: "STALE", payload: { runId: CANDIDATE_ID, basisRelation: "not_pinned", evidenceFreshness: "stale", outputs: [] } })
    expect(review([newer], {}, [{ ...stale, id: PIN_ID, computedAt: AT }]).basis?.payload).toMatchObject({ runId: PIN_ID, state: "stale", outputs: [] })
  })

  it("reopens an exact historical cut, never falling back to a different IC revision", () => {
    const basisIntent = { caseId: IC_CASE_ID, runId: PIN_ID, asOf: REVIEW_AT }
    expect(review([newer, pin], { basisIntent }).basis?.payload).toMatchObject({ runId: PIN_ID, state: "historical" })
    const wrongCut = review([newer, pin], { basisIntent, ic: { ...ic, asOf: CANDIDATE_AT, case: { ...ic.case, primaryUnderwritingRunId: CANDIDATE_ID } } })
    expect(wrongCut.basis?.payload).toMatchObject({ runId: PIN_ID, state: "blocked", outputs: [], reason: expect.stringContaining("No other revision") })
    expect(wrongCut.governance).toBeUndefined()
  })
})

function plan(revision: number, status: string, verified: boolean): WorkAggregateView["planRevisions"][number] {
  return {
    id: `10000000-0000-4000-8000-${String(revision + 10).padStart(12, "0")}`,
    revision,
    parentRevisionId: revision === 1 ? null : "10000000-0000-4000-8000-000000000011",
    reason: revision === 1 ? "initial" : "redirect",
    status,
    goalSpec: {},
    constraintSet: {},
    planningSnapshot: {},
    validation: {},
    planGraph: {},
    score: {},
    graphHash: `graph-${revision}`,
    semanticHash: `plan-${revision}`,
    completionProof: verified ? { verified: true, basis: "current canonical result" } : null,
    selectedAt: AT,
    completedAt: status === "completed" ? AT : null,
  }
}

function receipt(index: number, finalizedAt: string | null): WorkAggregateView["receipts"][number] {
  return {
    id: `10000000-0000-4000-8000-${String(index + 20).padStart(12, "0")}`,
    domainActionId: null,
    actualResult: { status: "recorded" },
    failure: null,
    finalizedAt,
  }
}

function work(input: {
  revisions: WorkAggregateView["planRevisions"],
  receipts?: WorkAggregateView["receipts"],
  complete?: boolean,
}): WorkAggregateView {
  return {
    work: {
      id: WORK_ID,
      status: "completed",
      initialInstruction: "Verify the current decision, not a previous action",
      executionModel: "objective",
      currentOwnerId: null,
      assignedTo: null,
      createdAt: AT,
      updatedAt: AT,
      failure: null,
      recovery: null,
      finalOutcome: { summary: "Persisted outcome, subject to verification" },
    },
    read: { limit: 100, complete: input.complete !== false, truncatedTables: input.complete === false ? ["work_plan_revisions"] : [] },
    planRevisions: input.revisions,
    receipts: input.receipts ?? [],
    actions: [],
    businessEffects: [],
    objectiveSteps: [],
    queryExecutions: [],
    eventWaits: [],
  }
}

function canvas(value: WorkAggregateView) {
  return composeCanvasDocument({ thread: THREAD, work: value, projection: null, builtAt: AT })
}

function workBlock(value: ReturnType<typeof canvas>) {
  const block = value.blocks.find((candidate) => candidate.type === "work_execution")
  if (!block || block.type !== "work_execution") throw new Error("Work Canvas block missing")
  return block
}

function stage(value: ReturnType<typeof canvas>, id: string) {
  const item = workBlock(value).payload.stages.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`Work stage missing: ${id}`)
  return item
}

describe("Work Canvas currentness and proof", () => {
  it("does not use revision 1 proof to verify a newer unresolved plan", () => {
    const document = canvas(work({ revisions: [plan(1, "completed", true), plan(2, "active", false)] }))
    expect(stage(document, "plan").detail).toContain("Revision 2")
    expect(stage(document, "plan").state).toBe("active")
    for (const id of ["execution", "verification", "outcome"]) expect(stage(document, id).state).not.toBe("verified")
  })

  it("does not turn a finalized older action receipt into current Work verification", () => {
    const document = canvas(work({
      revisions: [plan(1, "completed", true), plan(2, "active", false)],
      receipts: [receipt(1, AT)],
    }))
    expect(stage(document, "verification").state).toBe("waiting")
    expect(stage(document, "verification").detail).toContain("current Work completion not independently verified")
  })

  it("shows the latest pending receipt rather than hiding it behind an older finalization", () => {
    const document = canvas(work({
      revisions: [plan(1, "completed", true), plan(2, "active", false)],
      receipts: [receipt(1, AT), receipt(2, null)],
    }))
    const latestReceipt = document.blocks.find((block) => block.type === "decision_receipt")
    expect(latestReceipt?.id).toBe(`receipt:${receipt(2, null).id}`)
    if (latestReceipt?.type !== "decision_receipt") throw new Error("Action receipt block missing")
    expect(latestReceipt.payload.status).toBe("Pending")
  })

  it("only verifies the current completed plan with its explicit proof", () => {
    const document = canvas(work({ revisions: [plan(1, "completed", true), plan(2, "completed", true)] }))
    for (const id of ["plan", "verification", "outcome"]) expect(stage(document, id).state).toBe("verified")
    expect(workBlock(document).truthState).toBe("KNOWN")
  })

  it("refuses green completion when the Work aggregate is truncated", () => {
    const document = canvas(work({
      revisions: [plan(1, "completed", true), plan(2, "completed", true)],
      complete: false,
    }))
    expect(workBlock(document).truthState).toBe("PARTIAL")
    expect(stage(document, "verification").detail).toContain("work_plan_revisions")
    for (const id of ["plan", "verification", "outcome"]) expect(stage(document, id).state).not.toBe("verified")
  })

  it("does not mistake a completed Work lifecycle alone for observed execution", () => {
    const value = work({ revisions: [plan(1, "active", false)] })
    value.actions = [{
      id: "10000000-0000-4000-8000-000000000050",
      actionType: "integration_effect",
      status: "completed",
      planRevisionId: null,
      planNodeId: null,
      groundedPayload: {},
      predictedReceipt: null,
      createdAt: AT,
    }]
    const document = canvas(value)
    expect(stage(document, "execution").state).not.toBe("verified")
    expect(stage(document, "outcome").state).not.toBe("verified")
  })
})
