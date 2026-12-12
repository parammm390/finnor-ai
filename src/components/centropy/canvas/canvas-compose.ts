import type { IcWorkspace, UnderwritingValue, UnderwritingWorkspace, WorkAggregateView } from "@/components/centropy/product/contracts"
import type { CompanyBrainNode, CompanyBrainProjection } from "@/components/centropy/pe/contracts"
import type { LoadedConversationThread } from "../thread/thread-contract"
import type { BeliefView } from "../../../../finnor-os/packages/shared-types/src/enterprise-beliefs"
import { CanvasDocumentSchema, type CanvasBlock, type CanvasDocument, type CanvasEntityRef, type CanvasSourceRef, type CanvasTruthState } from "./canvas-contract"
import { icVoteBasis } from "./ic-vote-model"

const stateOf = (value: string): "verified" | "active" | "waiting" | "blocked" => /fail|block|reject|cancel/i.test(value) ? "blocked" : /complete|final|succeed|verif|pass/i.test(value) ? "verified" : /active|running|progress|pending|queued/i.test(value) ? "active" : "waiting"
const oneLine = (value: unknown): string | null => {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 300)
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  for (const key of ["summary", "reason", "message", "outcome", "result", "status", "state"]) {
    if (typeof record[key] === "string" && record[key].trim()) return record[key].trim().slice(0, 300)
  }
  return null
}
const sourceRefs = (nodes: CompanyBrainNode[]): CanvasSourceRef[] => [...new Map(nodes.flatMap((node) => node.provenanceRefs).map((source) => [`${source.owner}:${source.table}:${source.id}:${source.fieldPath ?? ""}`, { owner: source.owner, table: source.table, id: source.id, ...(source.fieldPath ? { fieldPath: source.fieldPath } : {}) }])).values()]
const entityRefs = (nodes: CompanyBrainNode[]): CanvasEntityRef[] => nodes.map((node) => ({ namespace: node.ref.namespace, owner: node.ref.owner, type: node.ref.type, id: node.ref.id }))
const projectionTruth = (projection: CompanyBrainProjection, nodes: CompanyBrainNode[]): CanvasTruthState => nodes.some((node) => node.epistemicState === "CONFLICTING") ? "CONFLICTING" : projection.bounds.truncated || projection.sourceStatus.some((source) => source.status !== "complete") || projection.temporal.completeness !== "complete" ? "PARTIAL" : nodes.length ? "KNOWN" : "KNOWN_EMPTY"
const rows = (nodes: CompanyBrainNode[]) => nodes.map((node) => ({ id: `${node.ref.type}:${node.ref.id}`, label: node.label, state: node.state ?? node.epistemicState, ...(node.epistemicWarnings.length ? { detail: node.epistemicWarnings[0]?.reason ?? "Coverage caveat" } : {}) }))
const nodeLabel = (value: string) => value.replace(/^output[._]/i, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[._]/g, " ").toLowerCase()
const financialValue = (value: UnderwritingValue) => typeof value === "object" ? Object.entries(value).map(([key, item]) => `${key}: ${item}`).join(" · ").slice(0, 300) : String(value)
type Run = UnderwritingWorkspace["runs"][number]
const outputsOf = (run: Run | null) => run?.result ? Object.entries(run.result.outputs).map(([nodeId, output]) => ({ nodeId, label: nodeLabel(nodeId), value: financialValue(output.value), unit: output.currency ? `${output.currency} · ${output.unit}` : output.unit, truthClass: output.truthClass })) : []

export type CommitteeBasisIntent = { caseId: string | null; runId: string | null; asOf: string | null }

export function matchesCommitteeBasis(ic: IcWorkspace | null | undefined, intent: CommitteeBasisIntent) {
  return Boolean(intent.caseId && intent.runId && intent.asOf && ic?.case.id === intent.caseId && ic.case.primaryUnderwritingRunId === intent.runId && ic.asOf === intent.asOf)
}

function decisionBasis(underwriting: (UnderwritingWorkspace & { exactPin?: Run }) | null | undefined, ic: IcWorkspace | null | undefined, intent: CommitteeBasisIntent | null | undefined): Extract<CanvasBlock, { type: "decision_basis" }>["payload"] {
  const runId = intent?.runId ?? ic?.case.primaryUnderwritingRunId ?? null
  const result = { runId, modelVersionId: null, votingBasisVersion: null, status: null, validity: null, outputs: [], nextAction: null }
  if (intent && !matchesCommitteeBasis(ic, intent)) return { ...result, state: "blocked", reason: "The exact linked committee revision is not available. No other revision has been substituted." }
  if (!ic) return { ...result, state: "blocked", reason: "The committee record is unavailable. Underwriting candidates cannot establish the committee basis." }
  const pin = ic.underwriting?.run
  const ref = { ...result, modelVersionId: pin?.id === runId ? pin?.modelVersionId ?? null : null, votingBasisVersion: ic.case.votingBasisVersion ?? null }
  if (!runId) return { ...ref, state: "blocked", reason: "This committee case has no pinned underwriting run." }
  if (underwriting && (ic.case.investmentCaseId !== underwriting.investmentCase.id || ic.case.dealId !== underwriting.investmentCase.dealId)) return { ...ref, state: "blocked", reason: "The committee and underwriting reads refer to different investment cases or deals." }
  if (pin?.id === runId && ic.underwriting?.eligibilityBlockers.includes("ENTRY_SOURCE_SUPERSEDED")) return { ...ref, state: "stale", reason: "A cited exhibit for the pinned run was superseded. Its outputs cannot be used for this decision." }
  if (!underwriting) return { ...ref, state: "blocked", reason: "The underwriting read needed to verify this pin is unavailable." }
  const run = underwriting.runs.find((item) => item.id === runId) ?? (underwriting.exactPin?.id === runId ? underwriting.exactPin : null)
  const invalidated = underwriting.invalidatedRuns?.find((item) => item.id === runId)
  if (!run && invalidated && pin?.id === runId && invalidated.modelVersionId === pin.modelVersionId) return { ...ref, state: "stale", reason: "The pinned run’s evidence no longer qualifies for the underwriting read." }
  if (!run || !pin || pin.id !== runId) return { ...ref, state: "blocked", reason: "The pinned run is missing from the authorized reads." }
  if (run.modelVersionId !== pin.modelVersionId || !pin.resultHash || run.resultHash !== pin.resultHash || run.status !== pin.status || run.validity !== pin.validity || run.inputSnapshot.investmentCaseId !== ic.case.investmentCaseId) return { ...ref, state: "blocked", reason: "The committee and underwriting reads disagree on the exact pinned run or version." }
  const observed = { ...ref, status: run.status, validity: run.validity, outputs: outputsOf(run) }
  const memo = ic.artifacts.memo
  const canInspectMemo = Boolean(ic.case.currentMemoId && ic.memo?.id === ic.case.currentMemoId && typeof memo?.documentId === "string" && typeof memo.documentVersionId === "string")
  if (!ic.underwriting?.eligibleUnderPinnedPolicy) return { ...observed, state: "blocked", reason: "The pinned run is not eligible under the committee’s pinned policy.", nextAction: canInspectMemo ? "inspect_memo" : null }
  if (!intent && (ic.canvasEvidence?.historical || (ic.case.state === "VOTING" && ic.packetRevision?.openedRevisionId && ic.packetRevision.id !== ic.packetRevision.openedRevisionId)))
    return { ...observed, state: "historical", reason: "The reviewed packet changed. Previous votes remain on their original basis." }
  const canReviewVote = !intent && ic.case.state === "VOTING" && Boolean(icVoteBasis(ic).basis)
  return { ...observed, state: intent ? "historical" : "current", reason: null, nextAction: canReviewVote ? "review_vote" : canInspectMemo ? "inspect_memo" : null }
}
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
type WorkEffect = WorkAggregateView["businessEffects"][number]
const verifiedEffect = (effect: WorkEffect): boolean => {
  const verification = record(effect.verification)
  return effect.status === "verified" && verification?.state === "verified"
    && typeof verification.basis === "string" && Boolean(verification.basis.trim())
    && typeof verification.checkedAt === "string" && Number.isFinite(Date.parse(verification.checkedAt))
    && effect.observedResult !== null && effect.observedResult !== undefined
}
const effectStage = (effect: WorkEffect, index: number) => {
  const verification = record(effect.verification), verified = verifiedEffect(effect)
  const state: "verified" | "active" | "waiting" | "blocked" = verified ? "verified"
    : ["failed", "divergent", "reconciliation_required"].includes(effect.status) ? "blocked"
      : effect.status === "executing" ? "active" : "waiting"
  const disposition = verified ? "Independent postcondition verified"
    : effect.status === "prepared" ? "Prepared intent; execution not established"
      : ["executing", "unknown", "reconciliation_required"].includes(effect.status) ? "Outcome UNKNOWN; reconcile before retry"
        : "No independently verified postcondition"
  return { id: `business-effect:${effect.id}`, label: `Business effect ${index + 1}`, state,
    detail: [`Recorded: ${effect.status}`, `Verification: ${typeof verification?.state === "string" ? verification.state : "UNKNOWN"}`,
      disposition, effect.observedResult !== null && effect.observedResult !== undefined
        ? `Owner observation: ${oneLine(effect.observedResult) ?? "Structured owner observation recorded"}` : "No owner observation recorded",
      typeof verification?.basis === "string" ? `Verification basis: ${verification.basis}` : "Verification basis unavailable",
      typeof verification?.checkedAt === "string" ? `Checked: ${verification.checkedAt}` : "Verification time unavailable"].join(" · ") }
}

/** Compose presentation from canonical records. No business fact is persisted in browser state. */
export function composeCanvasDocument(params: { thread: LoadedConversationThread["thread"]; work: WorkAggregateView | null; projection: CompanyBrainProjection | null; underwriting?: (UnderwritingWorkspace & { exactPin?: Run }) | null; ic?: IcWorkspace | null; basisIntent?: CommitteeBasisIntent | null; cutSignature?: string | null; builtAt?: string }): CanvasDocument {
  const { thread, work, projection, underwriting, basisIntent } = params
  const ic = basisIntent && !matchesCommitteeBasis(params.ic, basisIntent) ? null : params.ic
  const builtAt = params.builtAt ?? new Date().toISOString()
  const blocks: CanvasBlock[] = []
  if (work) {
    const asOf = work.work.updatedAt
    // workAggregate orders revisions and receipts oldest-first. An older verified
    // plan or finalized action receipt must never certify a newer unresolved Work.
    const latestPlan = work.planRevisions.at(-1)
    const receipt = work.receipts.at(-1)
    const completeCoverage = work.read?.complete !== false
    const completedReads = work.queryExecutions.filter((query) => query.status === "succeeded")
    const failedReads = work.queryExecutions.filter((query) => query.status === "failed")
    const verifiedEffects = work.businessEffects.filter(verifiedEffect).length
    const planVerified = completeCoverage && latestPlan?.status === "completed"
      && Boolean(latestPlan.completionProof && typeof latestPlan.completionProof === "object" && !Array.isArray(latestPlan.completionProof)
        && (latestPlan.completionProof as Record<string, unknown>).verified === true)
    const workVerified = planVerified && work.work.status === "completed"
    blocks.push({
      id: `work:${work.work.id}`, type: "work_execution", schemaVersion: 1, sourceKind: "work", title: "Work and verification", payload: {
        objective: work.work.initialInstruction, status: work.work.status,
        stages: [
          { id: "objective", label: work.work.executionModel === "objective" ? "Objective" : "Instruction", state: "verified", detail: work.work.executionModel === "objective" ? "Captured as durable Work" : "Linked to durable Work" },
          { id: "plan", label: "Work Plan", state: latestPlan
            ? ["blocked", "failed"].includes(latestPlan.status) ? "blocked" : planVerified ? "verified" : latestPlan.status === "active" ? "active" : "waiting"
            : "waiting", detail: latestPlan ? `Revision ${latestPlan.revision} · ${latestPlan.reason} · ${latestPlan.status}` : "No selected Work Plan revision" },
          { id: "execution", label: "Work execution",
            state: work.actions.some((item) => stateOf(item.status) === "blocked") || failedReads.length ? "blocked"
              : workVerified && (work.actions.length || completedReads.length) ? "verified"
                : work.work.status === "completed" ? "waiting"
                  : work.actions.length || completedReads.length ? "active" : "waiting",
            detail: `${work.actions.length} recorded Work action${work.actions.length === 1 ? "" : "s"} · ${completedReads.length} completed canonical read${completedReads.length === 1 ? "" : "s"}${completedReads.length ? ` (${[...new Set(completedReads.map((query) => query.intent.replaceAll("_", " ")))].join(", ")})` : ""} · ${work.businessEffects.length} recorded business effect${work.businessEffects.length === 1 ? "" : "s"} · ${verifiedEffects} independently verified outcome${verifiedEffects === 1 ? "" : "s"}` },
          ...work.businessEffects.map(effectStage),
          { id: "verification", label: "Verification", state: workVerified ? "verified" : receipt?.failure ? "blocked" : receipt && !receipt.finalizedAt ? "active" : "waiting",
            detail: !completeCoverage ? `Work read incomplete: ${work.read?.truncatedTables.join(", ") ?? "unknown tables"}` : workVerified ? "Current plan completion proof verified"
              : receipt?.finalizedAt ? "Action receipt finalized; current Work completion not independently verified" : receipt ? "Action receipt pending finalization" : "No current completion proof" },
          { id: "outcome", label: "Outcome",
            state: work.work.failure || ["failed", "cancelled"].includes(work.work.status) ? "blocked"
              : workVerified && work.work.finalOutcome ? "verified" : "waiting",
            detail: work.work.failure ? "Failure outcome recorded"
              : work.work.status === "completed" && work.work.finalOutcome
                ? workVerified ? oneLine(work.work.finalOutcome) ?? "Verified structured outcome persisted" : "Outcome persisted; current completion proof not established"
                : "Final outcome pending", },
        ],
        finalOutcome: oneLine(work.work.finalOutcome), failure: oneLine(work.work.failure),
      },
      entityRefs: [], sourceRefs: [...work.queryExecutions.map((query) => ({ owner: "Work", table: "work_query_executions", id: query.id })), ...work.businessEffects.map((effect) => ({ owner: "Work", table: "business_effects", id: effect.id }))],
      workRefs: [{ workId: work.work.id, recordType: "work" }, ...work.queryExecutions.map((query) => ({ workId: work.work.id, recordType: "work_query_execution", recordId: query.id })), ...work.businessEffects.map((effect) => ({ workId: work.work.id, recordType: "business_effect", recordId: effect.id }))],
      truthState: completeCoverage ? "KNOWN" : "PARTIAL", asOf, createdAt: work.work.createdAt, updatedAt: asOf,
    })
    if (receipt) blocks.push({ id: `receipt:${receipt.id}`, type: "decision_receipt", schemaVersion: 1, sourceKind: "work", title: "Latest action receipt (not Work completion)", payload: { status: receipt.failure ? "Failed" : receipt.finalizedAt ? "Finalized" : "Pending", result: oneLine(receipt.actualResult) ?? (receipt.actualResult ? "Structured result recorded" : "No actual result recorded"), finalizedAt: receipt.finalizedAt, failure: oneLine(receipt.failure) }, entityRefs: [], sourceRefs: [], workRefs: [{ workId: work.work.id, recordType: "decision_receipt", recordId: receipt.id }], truthState: receipt.finalizedAt ? "KNOWN" : "PARTIAL", asOf: receipt.finalizedAt ?? asOf, createdAt: asOf, updatedAt: receipt.finalizedAt ?? asOf })
  }
  if (projection) {
    const nodes = projection.nodes
    if(work&&projection.root.entityType==="pe_deal"){
      blocks.push({id:"identified-system:"+projection.root.entityId,type:"identified_system",schemaVersion:1,sourceKind:"company_brain",title:"Autonomous system identification",
        payload:{root:{entityType:"pe_deal",entityId:projection.root.entityId},workId:work.work.id,threadId:thread.id},
        entityRefs:[],sourceRefs:[],workRefs:[{workId:work.work.id,recordType:"work"}],truthState:"UNKNOWN",
        asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})
    }
    if(["external_organization","pe_strategy","pe_fund","pe_vehicle"].includes(projection.root.entityType)){
      blocks.push({id:"bilateral-opportunity:"+projection.root.entityId,type:"bilateral_opportunity",schemaVersion:1,sourceKind:"company_brain",title:"Private market opportunity creation",
        payload:{root:projection.root,workId:work?.work.id??thread.activeWorkId??null,investigation:{threadId:thread.id,expectedRevision:thread.revision}},entityRefs:[],sourceRefs:[],workRefs:work?[{workId:work.work.id,recordType:"bilateral_opportunity"}]:[],
        truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})
    }
    if(["pe_opportunity","pe_deal"].includes(projection.root.entityType)){
      blocks.push({id:"primary-diligence:"+projection.root.entityId,type:"primary_diligence",schemaVersion:1,sourceKind:"company_brain",title:"Primary reality due diligence",
        payload:{root:projection.root,workId:work?.work.id??thread.activeWorkId??null,investigation:{threadId:thread.id,expectedRevision:thread.revision}},entityRefs:[],sourceRefs:[],workRefs:work?[{workId:work.work.id,recordType:"primary_diligence"}]:[],
        truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})
    }
    const companyEdge=projection.edges.find(edge=>edge.fromRef.id===projection.root.entityId&&["deal_company","opportunity_company"].includes(edge.relationship))
    const programRoot=companyEdge&&/^[0-9a-f-]{36}$/i.test(companyEdge.toRef.id)?{entityType:"external_organization",entityId:companyEdge.toRef.id}:projection.root
    // The bounded graph omits edges when their company node is absent. S1's
    // same-root canonical assertion still carries the exact owner relationship.
    const belief = (projection as CompanyBrainProjection & { beliefView?: BeliefView }).beliefView
    const claims = belief?.schema === "finnor.belief-view.v1" && belief.semanticOwner === "S1"
      && belief.root.entityType === projection.root.entityType && belief.root.entityId === projection.root.entityId
      && ["pe_opportunity", "pe_deal"].includes(projection.root.entityType)
      ? belief.claims.filter(claim => claim.kind === "CANONICAL_ASSERTION" && claim.ownerRef.owner === "@finnor/private-equity"
        && claim.ownerRef.entityType === projection.root.entityType && claim.ownerRef.id === projection.root.entityId) : []
    const claim = claims.length === 1 ? claims[0] : undefined
    const value = claim?.value && typeof claim.value === "object" && !Array.isArray(claim.value) ? claim.value as Record<string, unknown> : null
    const companyId = typeof value?.targetOrganizationId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.targetOrganizationId) ? value.targetOrganizationId : null
    const financingRoot = companyId ? { entityType: "external_organization", entityId: companyId } : programRoot
    const financingSources: CanvasSourceRef[] = claim && companyId
      ? [{ owner: claim.ownerRef.owner, table: projection.root.entityType === "pe_deal" ? "pe_deals" : "pe_opportunities", id: claim.ownerRef.id, fieldPath: "targetOrganizationId" }]
      : companyEdge ? [{ owner: companyEdge.sourceRef.owner, table: companyEdge.sourceRef.table, id: companyEdge.sourceRef.id }] : []
    if(work){
      blocks.push({id:"capital-formation:"+financingRoot.entityId,type:"capital_formation",schemaVersion:1,sourceKind:"company_brain",
        title:"Autonomous capital formation",payload:{root:financingRoot,workId:work.work.id},
        entityRefs:[],sourceRefs:financingSources,
        workRefs:[{workId:work.work.id,recordType:"work"}],truthState:"UNKNOWN",
        asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})
    }
    if(work&&programRoot.entityType==="external_organization"){
      const ownerBasis={schemaVersion:1 as const,sourceKind:"company_brain" as const,
        entityRefs:[],sourceRefs:companyEdge?[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}]:[],
        workRefs:[{workId:work.work.id,recordType:"work"}],truthState:"UNKNOWN" as const,
        asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf}
      blocks.push({...ownerBasis,id:"capital-program:"+programRoot.entityId,type:"capital_program",title:"Economic arrangements",
        payload:{root:{entityType:"external_organization",entityId:programRoot.entityId},workId:work.work.id}})
      blocks.push({...ownerBasis,id:"branch-fabric:"+programRoot.entityId,type:"branch_fabric",title:"Branch rehearsal",
        payload:{rootId:programRoot.entityId,workId:work.work.id}})
    }
    if(programRoot.entityType==="external_organization"){blocks.push({id:"enterprise-application:"+programRoot.entityId,type:"enterprise_application",schemaVersion:1,sourceKind:"company_brain",title:"Enterprise application",payload:{root:programRoot,workId:work?.work.id??thread.activeWorkId??null,threadId:thread.id},entityRefs:[],sourceRefs:companyEdge?[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}]:[],workRefs:work?[{workId:work.work.id,recordType:"enterprise_application"}]:[],truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})}
    if(programRoot.entityType==="external_organization"){blocks.push({id:"interface-synthesis:"+programRoot.entityId,type:"interface_synthesis",schemaVersion:1,sourceKind:"company_brain",title:"Interface acquisition",payload:{root:programRoot,workId:work?.work.id??thread.activeWorkId??null,threadId:thread.id},entityRefs:[],sourceRefs:companyEdge?[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}]:[],workRefs:work?[{workId:work.work.id,recordType:"interface_capability"}]:[],truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})}
    if(programRoot.entityType==="external_organization"){blocks.push({id:"program-synthesis:"+programRoot.entityId,type:"program_synthesis",schemaVersion:1,sourceKind:"company_brain",title:"Analytical method",payload:{root:programRoot,workId:work?.work.id??thread.activeWorkId??null,threadId:thread.id},entityRefs:[],sourceRefs:companyEdge?[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}]:[],workRefs:work?[{workId:work.work.id,recordType:"harness_program"}]:[],truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})}
    if(programRoot.entityType==="external_organization"){blocks.push({id:"compute-search:"+programRoot.entityId,type:"compute_search",schemaVersion:1,sourceKind:"company_brain",title:"Allocated computation",payload:{root:programRoot,workId:work?.work.id??thread.activeWorkId??null,threadId:thread.id},entityRefs:[],sourceRefs:companyEdge?[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}]:[],workRefs:work?[{workId:work.work.id,recordType:"compute_search"}]:[],truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})}
    if(programRoot.entityType==="external_organization"){blocks.push({id:"deliberation:"+programRoot.entityId,type:"deliberation_policy",schemaVersion:1,sourceKind:"company_brain",title:"Deliberation",payload:{root:programRoot,workId:work?.work.id??thread.activeWorkId??null,threadId:thread.id},entityRefs:[],sourceRefs:companyEdge?[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}]:[],workRefs:work?[{workId:work.work.id,recordType:"deliberation_policy"}]:[],truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})}
    if(companyEdge&&/^[0-9a-f-]{36}$/i.test(companyEdge.toRef.id)){blocks.push({id:"evidence-execution:"+companyEdge.toRef.id,type:"evidence_execution",schemaVersion:1,sourceKind:"company_brain",title:"Evidence calculations",payload:{root:{entityType:"external_organization",entityId:companyEdge.toRef.id},workId:work?.work.id??null},entityRefs:[],sourceRefs:[{owner:companyEdge.sourceRef.owner,table:companyEdge.sourceRef.table,id:companyEdge.sourceRef.id}],workRefs:[],truthState:"UNKNOWN",asOf:projection.asOf,createdAt:projection.asOf,updatedAt:projection.asOf})}
    const select = (...types: string[]) => nodes.filter((node) => types.includes(node.type))
    const conditions = select("pe_closing_condition", "pe_closing_item")
    const risks = select("pe_deal_risk", "pe_finding")
    const questions = select("pe_ic_question", "pe_ic_dissent")
    const decisions = select("pe_ic_decision_proposal", "pe_ic_decision", "pe_decision")
    const evidence = select("pe_evidence_link", "evidence_source", "source_coverage", "source_conflict")
    const isClosing = projection.root.entityType === "pe_deal" || /clos|readiness|terminal/i.test(thread.title ?? "") || conditions.length > 0
    const makeBlock = (id: string, type: CanvasBlock["type"], title: string, group: CompanyBrainNode[], payload: CanvasBlock["payload"]): CanvasBlock => ({ id, type, schemaVersion: 1, sourceKind: "company_brain", title, payload, entityRefs: entityRefs(group), sourceRefs: sourceRefs(group), workRefs: group.flatMap((node) => node.workRefs.map((ref) => ({ workId: ref.workId, recordType: "company_brain" }))), truthState: projectionTruth(projection, group), asOf: projection.asOf, createdAt: projection.asOf, updatedAt: projection.asOf } as CanvasBlock)
    if (isClosing) blocks.push(makeBlock("closing", "closing_readiness", "Closing conditions and verified transaction", conditions, { ...(projection.root.entityType === "pe_deal" ? { transactionId: projection.root.entityId } : {}), conditions: rows(conditions), openRisks: risks.filter((node) => !/clos|resolv|complete|final/i.test(node.state ?? "")).length, sourceCoverage: projection.sourceStatus.every((source) => source.status === "complete") ? "Complete for supported sources" : "Partial source coverage" }))
    if (risks.length) blocks.push(makeBlock("risks", "risk_register", "Risks and findings", risks, { risks: rows(risks) }))
    if (questions.length || decisions.length) blocks.push(makeBlock("ic", "ic_readiness", "Investment committee", [...questions, ...decisions], { questions: rows(questions), decisions: rows(decisions) }))
    if (evidence.length) blocks.push(makeBlock("evidence", "evidence_matrix", "Evidence and source coverage", evidence, { items: rows(evidence), conflicts: evidence.filter((node) => node.type === "source_conflict").length }))
  }
  const basis = decisionBasis(underwriting, ic, basisIntent)
  if (underwriting || ic || basisIntent) {
    const asOf = ic?.asOf ?? underwriting?.investmentCase.updatedAt ?? builtAt
    const basisNodes = basis.outputs.length ? projection?.nodes.filter((node) => node.ref.id === basis.runId) ?? [] : []
    blocks.unshift({
      id: `decision-basis:${ic?.case.id ?? basisIntent?.caseId ?? underwriting?.investmentCase.id ?? "unavailable"}`, type: "decision_basis", schemaVersion: 1, sourceKind: "ic", title: "Committee basis", payload: basis,
      entityRefs: entityRefs(basisNodes), sourceRefs: sourceRefs(basisNodes), workRefs: [],
      truthState: basis.state === "stale" ? "STALE" : basis.status ? "KNOWN" : ic && !basis.runId ? "KNOWN_EMPTY" : "UNAVAILABLE",
      asOf, createdAt: asOf, updatedAt: asOf,
    })
  }
  const candidate = [...(underwriting?.runs ?? []), ...(underwriting?.invalidatedRuns ?? [])]
    .filter((item) => item.sensitivityCell === false || (!item.sensitivityCell && item.status !== "INVALIDATED"))
    .filter((item) => item.computedAt && Number.isFinite(Date.parse(item.computedAt)))
    .sort((left, right) => Date.parse(right.computedAt!) - Date.parse(left.computedAt!) || left.id.localeCompare(right.id))[0] ?? null
  if (underwriting) {
    const sameCase = ic?.case.investmentCaseId === underwriting.investmentCase.id && ic.case.dealId === underwriting.investmentCase.dealId
    const candidateStale = candidate?.status === "INVALIDATED" || Boolean(candidate && sameCase && candidate.id === basis.runId && basis.state === "stale")
    const run = candidateStale ? null : candidate
    const version = underwriting.modelVersions.find((item) => item.id === candidate?.modelVersionId) ?? null
    const model = underwriting.models.find((item) => item.id === version?.modelId) ?? null
    const scenario = underwriting.scenarios.find((item) => item.id === run?.scenarioId) ?? null
    const caseNodes = projection?.nodes.filter((node) => node.ref.id === underwriting.investmentCase.id || node.ref.id === run?.id) ?? []
    const asOf = candidate?.computedAt ?? underwriting.investmentCase.updatedAt
    blocks.push({
      id: `underwriting:${underwriting.investmentCase.id}`, type: "underwriting_summary", schemaVersion: 1, sourceKind: "underwriting", title: "Latest underwriting candidate", payload: {
        investmentCaseTitle: underwriting.investmentCase.title,
        modelName: model?.name ?? "Model name unavailable", modelVersion: version?.versionKey ?? null,
        modelVersionId: candidate?.modelVersionId ?? null,
        scenarioName: scenario?.name ?? (run ? run.scenarioId ? "Scenario name unavailable" : "Base case" : "Scenario unavailable"),
        runId: candidate?.id ?? null,
        basisRelation: sameCase && candidate ? candidate.id === basis.runId ? "pinned" : "not_pinned" : "unverified",
        evidenceFreshness: candidateStale ? "stale" : run ? "current" : "unknown",
        status: candidate?.status ?? "NO RUN", validity: candidate?.validity ?? "UNKNOWN",
        outputs: outputsOf(run),
        failedChecks: run?.result?.checks.filter((check) => !check.passed).map((check) => ({ nodeId: check.nodeId, code: check.code, message: check.message, severity: check.severity })) ?? [],
      },
      entityRefs: entityRefs(caseNodes), sourceRefs: sourceRefs(caseNodes), workRefs: run?.workId ? [{ workId: run.workId, recordType: "underwriting_run", recordId: run.id }] : [],
      truthState: candidateStale ? "STALE" : run ? "KNOWN" : underwriting.invalidatedRuns?.length ? "PARTIAL" : "KNOWN_EMPTY", asOf, createdAt: underwriting.investmentCase.createdAt, updatedAt: asOf,
    })
  }
  if (ic) {
    const icRecordIds = new Set([ic.case.id, ...ic.questions.map((row) => row.id), ...ic.votes.map((row) => row.id), ...ic.dissents.map((row) => row.id), ...ic.conditions.map((row) => row.id)])
    const icNodes = projection?.nodes.filter((node) => icRecordIds.has(node.ref.id)) ?? []
    const quorum = ic.readiness.aggregation?.quorum ?? null
    blocks.push({
      id: `ic-governance:${ic.case.id}`, type: "ic_governance", schemaVersion: 1, sourceKind: "ic", title: "Committee governance", payload: {
        caseTitle: ic.investmentCase.title ?? "Investment committee case", caseState: ic.case.state,
        terminalDecision: Boolean(ic.decision) || ["DECIDED", "CLOSED"].includes(ic.case.state.toUpperCase()),
        votingEligible: ic.readiness.votingEligible, decisionEligible: ic.readiness.decisionEligible,
        blockers: ic.readiness.blockers,
        quorum: quorum ? { status: quorum.status, actual: quorum.actual, required: quorum.required } : null,
        questions: ic.questions.map((question) => ({ id: `pe_ic_question:${question.id}`, label: question.question ?? "Recorded question", state: question.state ?? "UNKNOWN", ...(question.answer ? { detail: question.answer } : {}) })),
        votes: ic.votes.length, dissents: ic.dissents.length, conditions: ic.conditions.length,
        decision: ic.decision ? [ic.decision.decision, ic.decision.state].filter(Boolean).join(" · ") || "Recorded Decision" : null,
      },
      entityRefs: entityRefs(icNodes), sourceRefs: sourceRefs(icNodes), workRefs: [], truthState: "KNOWN", asOf: ic.asOf, createdAt: ic.asOf, updatedAt: ic.asOf,
    })
  }
  const canonicalSignature = params.cutSignature ?? `${thread.revision}:${work?.work.id ?? "none"}:${work?.work.updatedAt ?? "none"}:${projection?.root.entityId ?? "none"}:${projection?.asOf ?? "none"}:${candidate?.id ?? "none"}:${candidate?.status ?? "none"}:${candidate && "resultHash" in candidate ? candidate.resultHash : underwriting?.investmentCase.updatedAt ?? "none"}:${basis.runId ?? "none"}:${basis.state}:${ic?.case.version ?? "none"}:${ic?.case.voteSetVersion ?? "none"}`
  return CanvasDocumentSchema.parse({ schemaVersion: 1, threadId: thread.id, title: thread.title ?? "Investigation", revision: { uiRevision: thread.revision, canonicalSignature, builtAt }, layout: { mode: "document", blockIds: blocks.map((block) => block.id) }, blocks })
}
