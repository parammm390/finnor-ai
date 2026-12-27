import type { CanvasChoices } from "../../../../finnor-os/apps/api/lib/canvas-choices"
import { CanvasCutEnvelopeSchema, type CanvasCutManifest, type CanvasOwner } from "../../../../finnor-os/packages/shared-types/src/canvas-cut"
import type { BeliefView } from "../../../../finnor-os/packages/shared-types/src/enterprise-beliefs"
import { standingSettlementView } from "../product/contracts"
import { verifiedWorkDeck, verifiedWorkIcCase } from "./work-deck-model"
import type { CompanyBrainProjection, PeWorldRootRef } from "../pe/contracts"
import type { IcWorkspace, UnderwritingRun, UnderwritingWorkspace, WorkAggregateView } from "../product/contracts"

export type CanvasSelection = { workId: string | null; root: PeWorldRootRef | null; icCaseId: string | null; icAsOf?: string | null | false }
export type ReviewedWorkspace = IcWorkspace & {
  reviewedWork?: { workId: string; eventSequence: number | null; planRevision: number | null; authorityRevision: number }
}
export type CanvasCut = {
  signature: string
  manifest: CanvasCutManifest
  work: (WorkAggregateView & { canvasChoices?: CanvasChoices }) | null
  projection: CompanyBrainProjection | null
  underwriting: (UnderwritingWorkspace & { exactPin?: UnderwritingRun }) | null
  ic: ReviewedWorkspace | null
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

function unique(keys: string[]) {
  check(keys.every(Boolean) && new Set(keys).size === keys.length)
}

type Viewer = { tenantId?: unknown; employeeId?: unknown; userId?: unknown }
export async function stageCanvasCut(raw: unknown, selection: CanvasSelection, viewer?: Viewer): Promise<CanvasCut> {
  const { signature, manifest, sources } = CanvasCutEnvelopeSchema.parse(raw)
  const { versions } = manifest
  if (manifest.selection.workId !== selection.workId || manifest.selection.icCaseId !== selection.icCaseId
    || (manifest.selection.icAsOf ?? null) !== (selection.icAsOf ?? null)
    || manifest.selection.root?.entityType !== selection.root?.entityType
    || manifest.selection.root?.entityId !== selection.root?.entityId) throw new Error("Canvas selection changed")
  check(Number.isFinite(Date.parse(manifest.checkedAt)))
  unique(manifest.unavailable)
  check(owners.every(owner => sources[owner] !== undefined))
  if (selection.workId && !versions.work) check(manifest.unavailable.includes("work"))
  if (selection.root && !versions.projection) check(manifest.unavailable.includes("projection"))
  if (selection.root?.entityType === "pe_deal" && selection.icCaseId && selection.icAsOf !== false && !versions.ic) {
    check(manifest.unavailable.includes("ic"))
  }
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
  // Hash equality alone cannot establish that independently derived rows
  // describe the same decision. Resolve each edge against its owner.
  const graph = versions.projection
  const evidence = versions.ic?.evidence
  const past = typeof selection.icAsOf === "string"
  const belief = (projection as (CompanyBrainProjection & { beliefView?: BeliefView }) | null)?.beliefView
  const workRow = work?.work as { tenantId?: string } | undefined
  const tenant = viewer?.tenantId ?? belief?.tenantId ?? workRow?.tenantId
  const employee = viewer?.employeeId ?? viewer?.userId ?? belief?.principalId
  if (work?.canvasChoices !== undefined) {
    check(!past && Boolean(graph) && work.read?.complete && typeof tenant === "string" && typeof employee === "string")
    const { bindCanvasChoices } = await import("../../../../finnor-os/apps/api/lib/canvas-choices")
    const choices = bindCanvasChoices(work.canvasChoices, {
      tenantId: tenant, employeeId: employee, workId: work.work.id, plans: work.planRevisions,
      documents: selection.root?.entityType === "pe_fund" && versions.work?.commercialDocument
        ? [versions.work.commercialDocument] : graph!.documents, authorityRevision: graph!.authorityRevision, checkedAt: manifest.checkedAt,
    })
    check(choices)
    work.canvasChoices = choices
  }
  if (workRow?.tenantId) check(workRow.tenantId === tenant)
  if (work?.entityLinks !== undefined) {
    check(Array.isArray(work.entityLinks) && work.entityLinks.every(link =>
      link.workId === work.work.id && typeof tenant === "string" && link.tenantId === tenant))
  }
  if (work) {
    if (work.mandateProgress !== undefined) {
      const { MissionRevision } = await import("../../../../finnor-os/packages/shared-types/src/mission-ports")
      const result = MissionRevision.safeParse(work.mandateProgress)
      check(!past && result.success && result.data.mandate.tenantId === tenant &&
        result.data.ownerId === employee && result.data.mandate.workId === work.work.id &&
        result.data.mandate.loopId === work.objectiveLoop?.id && result.data.generation === work.objectiveLoop?.revision)
    }
    if (work.standingSettlement !== undefined) {
      check(Array.isArray(work.standingSettlement) && work.standingSettlement.every(item => standingSettlementView.safeParse(item).success))
      unique(work.standingSettlement.map(item => item.effectId))
    }
    const events = (work as { events?: { workId: string; seq: number }[] }).events
    check((work.planRevisions.at(-1)?.revision ?? null) === versions.work?.planRevision)
    if (events && work.read?.complete) check((events.at(-1)?.seq ?? null) === versions.work?.eventSequence
      && events.every(event => event.workId === work.work.id))
    const deal = selection.root?.entityType === "pe_deal" ? selection.root.entityId : null
    if (graph) check(versions.work?.committeeCaseId === (verifiedWorkIcCase(work, deal) ?? verifiedWorkDeck(work, deal)?.caseId ?? null))
  }
  if (graph && projection) {
    unique(graph.records.map(ref => ref.entityType + ":" + ref.entityId))
    unique(graph.documents.map(doc => doc.documentId))
    unique(graph.visibleWorkIds)
    if (belief) {
      const pin = belief.pin
      check(belief.schema === "finnor.belief-view.v1" && belief.semanticOwner === "S1"
        && belief.tenantId === tenant && belief.principalId === employee
        && pin.tenantId === tenant && pin.principalId === employee
        && pin.root.entityType === projection.root.entityType && pin.root.entityId === projection.root.entityId
        && belief.root.entityType === pin.root.entityType && belief.root.entityId === pin.root.entityId
        && pin.validAt === belief.validAt && pin.knowledgeAt === belief.knowledgeAt
        && pin.validAt === projection.asOf && pin.knowledgeAt === projection.asOf
        && Number.isFinite(Date.parse(projection.asOf)) && Number.isFinite(Date.parse(belief.rights.evaluatedAt))
        && pin.dependencyDigest === belief.dependencyDigest && pin.interpretationVersion === belief.interpretationVersion
        && belief.rights.scope === "CURRENT_AUTHORIZED_RESOURCES"
        && pin.rightsRevision === graph.authorityRevision && belief.rights.revision === graph.authorityRevision)
    }
  }
  const record = (kind: string, id: string) => graph?.records.find(ref => ref.entityType === kind && ref.entityId === id)
  if (underwriting) {
    const investment = underwriting.investmentCase
    const version = record("pe_investment_case", investment.id)
    check((!version || version.entityVersion === investment.version)
      && (selection.root?.entityType !== "pe_deal" || investment.dealId === selection.root.entityId))
    const runs = underwriting.exactPin ? [...underwriting.runs, underwriting.exactPin] : underwriting.runs
    unique([...runs, ...underwriting.invalidatedRuns ?? []].map(run => run.id))
    for (const run of runs) {
      check(run.inputSnapshot.investmentCaseId === investment.id && run.worldAt === run.inputSnapshot.worldAt
        && run.inputHash === run.inputSnapshot.semanticHash && run.inputHash === run.result.inputSemanticHash
        && run.resultHash === run.result.resultSemanticHash && run.status === run.result.status && run.validity === run.result.validity)
    }
  }
  if (ic && versions.ic) {
    if (ic.reviewedWork !== undefined) {
      const guard = ic.reviewedWork
      check(!past && versions.work && graph && guard && guard.workId === versions.work.id
        && guard.eventSequence === versions.work.eventSequence && guard.planRevision === versions.work.planRevision
        && guard.authorityRevision === graph.authorityRevision)
    }
    const selected = versions.ic
    const revision = (ic as IcWorkspace & { canvasRevision?: { entityVersion: number; snapshotHash: string } }).canvasRevision
    const canonical = record("pe_ic_case", ic.case.id)
    check(selection.icAsOf !== false && belief && evidence && ic.case.tenantId === tenant
      && ic.viewer.employeeId === (viewer ? viewer.employeeId : employee)
      && ic.case.investmentCaseId === ic.investmentCase.id && ic.case.committeeConfigVersionId === ic.committee.config.id
      && ic.committee.config.tenantId === tenant && ic.investmentCase.tenantId === tenant
      && revision?.entityVersion === selected.caseRecordVersion && revision.snapshotHash === selected.caseRecordHash
      && (past || (ic.packetRevision && (!canonical || (canonical.entityVersion === revision.entityVersion
        && canonical.snapshotHash === revision.snapshotHash))))
      && (ic.case.primaryUnderwritingRunId ?? null) === (selected.pinnedRun?.id ?? null)
      && (ic.currentRecommendation?.id ?? null) === selected.recommendationId
      && (ic.memo?.id ?? null) === selected.memoId && Number.isFinite(Date.parse(ic.asOf)))
    if (ic.currentRecommendation) check(ic.currentRecommendation.icCaseId === ic.case.id
      && ic.currentRecommendation.investmentCaseId === ic.investmentCase.id)
    if (selected.pinnedRun) {
      const run = underwriting?.runs.find(item => item.id === selected.pinnedRun?.id) ?? underwriting?.exactPin
      if (run) check(matchesRun(selected.pinnedRun, run) && run.status === ic.underwriting?.run.status
        && run.validity === ic.underwriting.run.validity && run.worldAt === ic.underwriting.run.worldAt)
    }
    unique(evidence.documents.map(ref => ref.pinnedVersionId))
    unique(evidence.evidence.map(ref => ref.pinnedVersionId))
    const links = ic.currentRecommendation?.sources
    if (links !== undefined) {
      check(Array.isArray(links))
      for (const link of links) {
        check(link && (!link.expiresAt || Number.isFinite(Date.parse(link.expiresAt))))
        if (link.sourceKind === "ARTIFACT_ANCHOR") {
          check(typeof link.anchorId === "string" && link.anchorId.length && /^[0-9a-f]{64}$/.test(link.anchorHash)
            && evidence.documents.some(ref => ref.documentId === link.documentId && ref.pinnedVersionId === link.documentVersionId))
        }
        if (link.evidenceVersionId) check(evidence.evidence.some(ref => ref.pinnedVersionId === link.evidenceVersionId))
        if (ic.controls.recordVote && link.expiresAt) check(Date.parse(link.expiresAt) > Date.parse(ic.asOf))
      }
    }
    const pins = [...evidence.documents, ...evidence.evidence]
    check(pins.every(ref => ref.pinnedVersionId !== ref.currentVersionId || ref.currentContentHash === ref.pinnedContentHash))
    check(evidence.historical === pins.some(ref => ref.currentVersionId !== null && ref.currentVersionId !== ref.pinnedVersionId))
    for (const artifact of [ic.artifacts.memo, ic.artifacts.deck]) {
      if (artifact) check(evidence.documents.some(ref => ref.documentId === artifact.documentId
        && ref.pinnedVersionId === artifact.documentVersionId && ref.pinnedContentHash === artifact.byteSha256))
    }
    unique(ic.votes.map(vote => vote.id))
    check(ic.votes.every(vote => vote.icCaseId === ic.case.id && vote.tenantId === tenant))
    unique(ic.dissents.map(dissent => dissent.id))
    const votes = new Map(ic.votes.map(vote => [vote.id, vote]))
    for (const dissent of ic.dissents) {
      const vote = typeof dissent.voteId === "string" && votes.get(dissent.voteId)
      check(vote && dissent.tenantId === tenant && dissent.icCaseId === ic.case.id
        && dissent.employeeId === vote.employeeId && dissent.recommendationId === vote.recommendationId)
    }
    if (ic.controls.recordVote) {
      check(!past && !evidence.historical && ic.packetRevision && ic.packetRevision.id === ic.packetRevision.openedRevisionId
        && !ic.packetRevision.blockedReasons.length && ic.viewer.employeeId && ic.case.state === "VOTING"
        && ic.committee.members.some(member => member.employeeId === ic.viewer.employeeId && member.votingEligible === true
          && Date.parse(String(member.effectiveFrom)) <= Date.parse(ic.asOf)
          && (!member.effectiveUntil || Date.parse(ic.asOf) < Date.parse(String(member.effectiveUntil))))
        && !ic.votes.some(vote => vote.employeeId === ic.viewer.employeeId && vote.packetRevisionId === ic.packetRevision?.id
          && vote.votingBasisVersion === ic.case.votingBasisVersion && vote.recommendationId === selected.recommendationId))
    }
  }
  const heads = new Map<string, [string | null, string | null]>()
  function admitHead(id: string, version: string | null, hash: string | null) {
    const previous = heads.get(id)
    check(!previous || (previous[0] === version && previous[1] === hash))
    heads.set(id, [version, hash])
  }
  for (const doc of [...graph?.documents ?? [], ...versions.work?.reviewDocuments ?? []]) admitHead(doc.documentId, doc.versionId, doc.contentHash)
  for (const doc of evidence?.documents ?? []) admitHead(doc.documentId, doc.currentVersionId, doc.currentContentHash)
  return { signature, manifest, work, projection, underwriting, ic: ic ? { ...ic, canvasEvidence: versions.ic?.evidence ?? null } : null }
}

/** Checksums include the time of the read. Compare the actual owner versions
 * instead, so an unchanged read neither consumes nor cancels confirmation.
 * Use the full projection dependency list, including the selected employee's
 * visible links. A Work revision alone does not move the IC packet. */
export function decisionVersion(cut: CanvasCut) {
  const { work, projection, underwriting, ic } = cut.manifest.versions
  const exploration = cut.work?.canvasChoices?.exploration
  return JSON.stringify([
    cut.manifest.selection, cut.manifest.unavailable,
    work && [work.id, work.eventSequence, work.planRevision, work.committeeCaseId, work.reviewDocuments],
    projection && [projection.authorityRevision, projection.records, projection.documents, projection.visibleWorkIds],
    underwriting && [underwriting.investmentCaseId, underwriting.investmentCaseVersion, underwriting.runs],
    ic && [ic.caseId, ic.caseVersion, ic.caseRecordVersion, ic.caseRecordHash, ic.voteSetVersion, ic.votingBasisVersion,
      ic.configId, ic.packetRevisionId, ic.memoId, ic.recommendationId, ic.pinnedRun, ic.decisionId, ic.evidence?.revision],
    cut.ic?.viewer.employeeId, cut.ic?.controls.recordVote, Boolean(cut.ic?.reviewedWork),
    cut.work?.canvasChoices?.quotes, cut.work?.canvasChoices?.decisionDigest, cut.work?.canvasChoices?.financing && { ...cut.work.canvasChoices.financing, asOf:undefined },
    exploration && { ...exploration, result: { ...exploration.result, asOf: undefined } },
    cut.work?.canvasChoices?.remaining, cut.work?.canvasChoices?.latestExclusive, cut.work?.canvasChoices?.deadlineAt,
  ])
}

/** Keep lawful partial reads independently inspectable. Never let a
 * selected Work borrow another case's eligible controls. */
export function decisionGap(cut: CanvasCut): string | null {
  const { manifest, ic, underwriting, work } = cut
  const { versions, selection } = manifest
  if (selection.workId && !work?.read?.complete) return "The selected Work is unavailable or incomplete."
  if (!ic || !underwriting || !versions.projection) return "The committee and underwriting reads are incomplete."
  if (work && ic.controls?.recordVote && !ic.reviewedWork)
    return "The committee has not verified the selected Work revision. Voting is paused."
  if (work && !versions.projection.visibleWorkIds.includes(work.work.id) && versions.work?.committeeCaseId !== ic.case.id)
    return "The selected Work is not linked to this decision."
  if (work && !versions.work?.committeeCaseId && ic.underwriting?.run.workId !== work.work.id) {
    const links = work.entityLinks ?? []
    if (!links.some(link => link.workId === work.work.id && link.tenantId === ic.case.tenantId
      && (link.entityType === "pe_ic_case" && link.entityId === ic.case.id
        || link.entityType === "pe_investment_case" && link.entityId === ic.case.investmentCaseId)))
      return "This Work has no verified link to the selected investment or committee case."
  }
  if (versions.work?.committeeCaseId && versions.work.committeeCaseId !== ic.case.id)
    return "The selected Work links to a different committee case."
  if (typeof selection.icAsOf === "string") return "Historical committee revision. Current records are shown separately."
  return null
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
  const [, resource, rawId] = match
  const id = rawId?.toLowerCase()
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
