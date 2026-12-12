import { CanvasCutEnvelopeSchema, type CanvasCutManifest, type CanvasOwner } from "../../../../finnor-os/packages/shared-types/src/canvas-cut"
import type { CompanyBrainProjection, PeWorldRootRef } from "../pe/contracts"
import type { IcWorkspace, UnderwritingRun, UnderwritingWorkspace, WorkAggregateView } from "../product/contracts"

export type CanvasSelection = { workId: string | null; root: PeWorldRootRef | null; icCaseId: string | null; icAsOf?: string | null | false }
export type CanvasCut = {
  signature: string
  manifest: CanvasCutManifest
  work: WorkAggregateView | null
  projection: CompanyBrainProjection | null
  underwriting: (UnderwritingWorkspace & { exactPin?: UnderwritingRun }) | null
  ic: IcWorkspace | null
}

const owners = ["work", "projection", "underwriting", "ic"] as const
function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Canvas source versions could not be verified")
}
async function digest(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

export async function stageCanvasCut(raw: unknown, selection: CanvasSelection): Promise<CanvasCut> {
  const { signature, manifest, sources } = CanvasCutEnvelopeSchema.parse(raw)
  const { versions } = manifest
  if (manifest.selection.workId !== selection.workId || manifest.selection.icCaseId !== selection.icCaseId
    || (manifest.selection.icAsOf ?? null) !== (selection.icAsOf ?? null)
    || manifest.selection.root?.entityType !== selection.root?.entityType
    || manifest.selection.root?.entityId !== selection.root?.entityId) throw new Error("Canvas selection changed")
  const [manifestHash, ...readbacks] = await Promise.all([
    digest(manifest),
    ...owners.map(owner => sources[owner] === null ? Promise.resolve(null) : digest(sources[owner])),
  ])
  check(manifestHash === signature)
  owners.forEach((owner, i) => check(readbacks[i] === (versions[owner]?.payloadHash ?? null)
    && !(manifest.unavailable.includes(owner) && versions[owner])))
  // Business values and all mounted controls use the same verified envelope.
  const work = sources.work as CanvasCut["work"]
  const projection = sources.projection as CanvasCut["projection"]
  const underwriting = sources.underwriting as CanvasCut["underwriting"]
  const ic = sources.ic as CanvasCut["ic"]
  if (work) check(work.work.id === selection.workId && work.work.id === versions.work?.id
    && Array.isArray(work.actions) && Array.isArray(work.planRevisions))
  if (projection) check(projection.root.entityType === selection.root?.entityType
    && projection.root.entityId === selection.root?.entityId && Array.isArray(projection.nodes))
  if (underwriting) check(projection && underwriting.complete === true && Array.isArray(underwriting.runs)
    && underwriting.investmentCase.id === versions.underwriting?.investmentCaseId
    && underwriting.investmentCase.version === versions.underwriting.investmentCaseVersion
    && underwriting.runs.length === versions.underwriting.runs.length
    && underwriting.runs.every((run, i) => matchesRun(versions.underwriting!.runs[i], run)))
  if (ic) check(projection && ic.case.id === versions.ic?.caseId && ic.case.version === versions.ic.caseVersion
    && (ic.packetRevision?.id ?? null) === versions.ic.packetRevisionId
    && (typeof selection.icAsOf !== "string" || (ic.asOf === selection.icAsOf && !ic.packetRevision && !Object.values(ic.controls).some(Boolean)))
    && ic.case.voteSetVersion === versions.ic.voteSetVersion && ic.investmentCase.id === versions.ic.investmentCaseId
    && ic.investmentCase.version === versions.ic.investmentCaseVersion && Array.isArray(ic.questions)
    && ic.case.votingBasisVersion === versions.ic.votingBasisVersion && ic.committee.config.id === versions.ic.configId
    && ic.case.currentMemoId === versions.ic.memoId && ic.case.currentRecommendationId === versions.ic.recommendationId
    && (ic.decision?.id ?? null) === versions.ic.decisionId
    && (!versions.ic.pinnedRun || (ic.case.primaryUnderwritingRunId === versions.ic.pinnedRun.id
      && ic.underwriting && matchesRun(versions.ic.pinnedRun, ic.underwriting.run)))
    && (selection.root?.entityType !== "pe_deal" || ic.case.dealId === selection.root.entityId)
    && (selection.root?.entityType !== "pe_deal" || !selection.icCaseId || ic.case.id === selection.icCaseId)
    && (!underwriting || (underwriting.investmentCase.id === ic.investmentCase.id
      && (typeof selection.icAsOf === "string" || underwriting.investmentCase.version === ic.investmentCase.version))))
  const documents = new Map(versions.projection?.documents.map(ref => [ref.documentId, ref]))
  const matchesHead = (id: string, version: string | null, contentHash: string | null) => {
    const head = documents.get(id)
    return !head || (head.versionId === version && head.contentHash === contentHash)
  }
  check((versions.work?.reviewDocuments ?? []).every(ref => matchesHead(ref.documentId, ref.versionId, ref.contentHash))
    && (versions.ic?.evidence?.documents ?? []).every(ref => matchesHead(ref.documentId, ref.currentVersionId, ref.currentContentHash)))
  return { signature, manifest, work, projection, underwriting, ic: ic ? { ...ic, canvasEvidence: versions.ic?.evidence ?? null } : null }
}

function matchesRun(ref: NonNullable<CanvasCutManifest["versions"]["ic"]>["pinnedRun"] | undefined,
  run: { id?: unknown; modelVersionId?: unknown; inputHash?: unknown; resultHash?: unknown }) {
  return ref && ref.id === run.id && ref.modelVersionId === run.modelVersionId
    && ref.inputHash === run.inputHash && ref.resultHash === run.resultHash
}

const scopedPath = /^(works|deals|investment-cases|private-equity\/ic\/cases|documents)\/([0-9a-f-]{36})(?:\/|$)/i

/** Ignore invalidations that have a concrete owner outside the displayed cut.
 * Unknown routes and pre-cut changes still request one replacement cut. */
export function affectsCanvas(selection: CanvasSelection, cut: CanvasCut | null, path?: string): boolean {
  const match = path?.replace(/^\/+/, "").match(scopedPath)
  const graph = cut?.manifest.versions.projection
  if (!match || !cut || !graph || cut.projection?.bounds.truncated) return true
  const [, resource, id] = match
  if (!resource || !id) return true
  const types: Record<string, string> = {
    deals: "pe_deal", "investment-cases": "pe_investment_case", "private-equity/ic/cases": "pe_ic_case",
  }
  if (resource === "works") return id === selection.workId || graph.visibleWorkIds.includes(id)
  if (resource === "documents") return graph.documents.some(ref => ref.documentId === id)
    || Boolean(cut.manifest.versions.work?.reviewDocuments?.some(ref => ref.documentId === id))
    || Boolean(cut.manifest.versions.ic?.evidence?.documents.some(ref => ref.documentId === id))
    || Boolean(cut.underwriting?.artifactBindings?.some(ref => ref.documentId === id))
    || Boolean(cut.underwriting?.modelInputBindings?.some(ref => ref.documentId === id))
  return id === selection.root?.entityId || id === selection.icCaseId
    || id === cut.manifest.versions.underwriting?.investmentCaseId || id === cut.manifest.versions.ic?.caseId
    || graph.records.some(record => record.entityType === types[resource] && record.entityId === id)
}

export const canvasOwnerNames: Record<CanvasOwner, string> = {
  work: "Work", projection: "Company Brain", underwriting: "Underwriting", ic: "Investment Committee",
}
