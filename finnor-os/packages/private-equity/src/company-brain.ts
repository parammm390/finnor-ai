import { readableEmployeeWorkIds, workAggregate, type WorkAggregate } from "@finnor/db";
import { executeAttentionQueueQuery, workforceStatus } from "@finnor/read-models";
import type { AttentionItem, AttentionQueueResult, WorkforceStatusResult } from "@finnor/shared-types";
import { getIcWorkspace, listIcCases } from "./ic-repository";
import { peTransaction, shapePeRow, type SqlRow } from "./repository";
import { listUnderwritingWorkspace } from "./underwriting-repository";
import { loadPrivateEquityWorldState } from "./world-state";
import {
  authorizeBeliefResources,
  authorizeBeliefSourceScopes,
} from "./enterprise-beliefs";
import {
  CORE_BRAIN_OBJECT_TYPES,
  EPISTEMIC_BRAIN_OBJECT_TYPES,
  PLANNING_BRAIN_OBJECT_TYPES,
  UNDERWRITING_BRAIN_OBJECT_TYPES,
  WORKFORCE_BRAIN_OBJECT_TYPES,
  type CandidateCompanyBrainAction,
  type CompanyBrainEdge,
  type CompanyBrainEpistemicState,
  type CompanyBrainEpistemicWarning,
  type CompanyBrainFact,
  type CompanyBrainHistoryEntry,
  type CompanyBrainInspectionTarget,
  type CompanyBrainNode,
  type CompanyBrainObjectRef,
  type CompanyBrainProjection,
  type CompanyBrainSearchResult,
  type CompanyBrainSourceBundle,
  type CompanyBrainSourceRef,
  type CompanyBrainTemporalTruth,
  type CompanyBrainTraverseResult,
  type CoreBrainObjectType,
  type EpistemicBrainObjectType,
  type PlanningBrainObjectType,
  type PeOperatingContext,
  type UnderwritingBrainObjectType,
  type WorkforceBrainObjectType,
} from "./company-brain-types";
import { createCompanyBrainEdge } from "./company-brain-relationships";
import { createBeliefView } from "../../epistemic-runtime/src/belief-view";
import { canUseCurrentDealCut, readCurrentDealCut, type CompanyBrainHeader, type CurrentDealRead, type CurrentDealSeed } from "./company-brain-current-cut";
import {
  graphFingerprint, maintainCompanyBrainRevision, observeCompanyBrainSnapshot,
  type CompanyBrainGraph, type GraphAuthorizationInputs, type GraphPart,
} from "./company-brain-revisions";
import {
  PE_ENTITY_TYPES,
  PeDomainError,
  type PeEntityType,
  type PeMutationContext,
  type PeWorldRootRef,
  type PeWorldState,
} from "./types";

const DEFAULT_MAX_NODES = 2_000;
const DEFAULT_MAX_EDGES = 5_000;
const MAX_SEARCH_ROOTS = 10;
const MAX_SEARCH_RESULTS = 100;
const MAX_TRAVERSE_DEPTH = 4;
const MAX_TRAVERSE_ROWS = 250;

const PE_TYPE_SET = new Set<string>(PE_ENTITY_TYPES);
const CORE_TYPE_SET = new Set<string>(CORE_BRAIN_OBJECT_TYPES);
const EPISTEMIC_TYPE_SET = new Set<string>(EPISTEMIC_BRAIN_OBJECT_TYPES);
const UNDERWRITING_TYPE_SET = new Set<string>(UNDERWRITING_BRAIN_OBJECT_TYPES);
const PLANNING_TYPE_SET = new Set<string>(PLANNING_BRAIN_OBJECT_TYPES);
const WORKFORCE_TYPE_SET = new Set<string>(WORKFORCE_BRAIN_OBJECT_TYPES);

const PE_TABLES: Record<PeEntityType, string> = {
  pe_strategy: "pe_strategies",
  pe_opportunity: "pe_opportunities",
  pe_deal: "pe_deals",
  pe_investment_case: "pe_investment_cases",
  pe_thesis: "pe_theses",
  pe_assumption: "pe_assumptions",
  pe_decision: "pe_decisions",
  pe_deal_party: "pe_deal_parties",
  pe_workstream: "pe_workstreams",
  pe_request: "pe_requests",
  pe_deliverable: "pe_deliverables",
  pe_finding: "pe_findings",
  pe_deal_risk: "pe_deal_risks",
  pe_dependency: "pe_dependencies",
  pe_milestone: "pe_milestones",
  pe_closing_condition: "pe_closing_conditions",
  pe_closing_item: "pe_closing_items",
  pe_document_link: "pe_document_links",
  pe_evidence_link: "pe_evidence_links",
  pe_finding_risk_link: "pe_finding_risk_links",
  pe_ic_case: "pe_ic_cases",
  pe_ic_memo: "pe_ic_memos",
  pe_ic_question: "pe_ic_questions",
  pe_ic_recommendation: "pe_ic_recommendations",
  pe_ic_vote: "pe_ic_votes",
  pe_ic_dissent: "pe_ic_dissents",
  pe_ic_condition: "pe_ic_conditions",
  pe_ic_decision_proposal: "pe_ic_decision_proposals",
  pe_fund: "pe_funds",
  pe_vehicle: "pe_vehicles",
  pe_fund_vehicle_link: "pe_fund_vehicle_links",
  pe_strategy_mandate: "pe_strategy_mandates",
  pe_portfolio_holding: "pe_portfolio_holdings",
  pe_company_hierarchy: "pe_company_hierarchy_relationships",
  pe_company_party_role: "pe_company_party_roles",
  pe_security: "pe_securities",
  pe_debt_facility: "pe_debt_facilities",
  pe_debt_facility_lender: "pe_debt_facility_lenders",
  pe_ownership_interest: "pe_ownership_interests",
  pe_metric_series: "pe_metric_series",
  pe_metric_observation: "pe_metric_observations",
  pe_benchmark: "pe_benchmarks",
  pe_benchmark_observation: "pe_benchmark_observations",
  pe_outcome: "pe_outcomes",
  pe_exit: "pe_exits",
  pe_fact_coverage: "pe_fact_coverage",
};

const WORLD_COLLECTIONS: Array<[PeEntityType, keyof PeWorldState]> = [
  ["pe_opportunity", "opportunities"],
  ["pe_deal", "deals"],
  ["pe_investment_case", "investmentCases"],
  ["pe_thesis", "theses"],
  ["pe_assumption", "assumptions"],
  ["pe_decision", "decisions"],
  ["pe_deal_party", "dealParties"],
  ["pe_workstream", "workstreams"],
  ["pe_request", "requests"],
  ["pe_deliverable", "deliverables"],
  ["pe_finding", "findings"],
  ["pe_deal_risk", "dealRisks"],
  ["pe_finding_risk_link", "findingRiskLinks"],
  ["pe_dependency", "dependencies"],
  ["pe_milestone", "milestones"],
  ["pe_closing_condition", "closingConditions"],
  ["pe_closing_item", "closingItems"],
  ["pe_document_link", "documentLinks"],
  ["pe_evidence_link", "evidenceLinks"],
  ["pe_fund", "funds"],
  ["pe_vehicle", "vehicles"],
  ["pe_fund_vehicle_link", "fundVehicleLinks"],
  ["pe_strategy_mandate", "strategyMandates"],
  ["pe_portfolio_holding", "portfolioHoldings"],
  ["pe_company_hierarchy", "companyHierarchyRelationships"],
  ["pe_company_party_role", "companyPartyRoles"],
  ["pe_security", "securities"],
  ["pe_debt_facility", "debtFacilities"],
  ["pe_debt_facility_lender", "debtFacilityLenders"],
  ["pe_ownership_interest", "ownershipInterests"],
  ["pe_metric_series", "metricSeries"],
  ["pe_metric_observation", "metricObservations"],
  ["pe_benchmark", "benchmarks"],
  ["pe_benchmark_observation", "benchmarkObservations"],
  ["pe_outcome", "outcomes"],
  ["pe_exit", "exits"],
  ["pe_fact_coverage", "factCoverage"],
];

const FACT_KEYS = [
  "state", "status", "version", "revision", "graphVersion", "summary", "description", "rationale", "question", "answer", "outcome", "decision", "initialInstruction", "requestText", "conditionText", "itemText", "codeName",
  "targetClosingAt", "actualCloseAt", "signedLoiAt", "kind", "role", "priority", "severity", "materiality",
  "dueAt", "targetAt", "required", "requiredForClose", "late", "overdue", "validity", "resultHash", "scenarioId",
  "ownerPartyType", "ownerPartyId", "responsibleDealPartyId", "verifiedByEmployeeId",
  "semanticHash", "contentHash", "versionNumber", "sourceType", "sourceSystem", "observedAt", "retrievedAt",
  "computedAt", "finalizedAt", "completedAt", "runtimeStatus", "profileStatus", "currentLoad", "attempt",
  "capability", "nodeKind", "reason", "relationship", "truthStatus", "mappingStatus", "conflictState",
  "legalName", "vintageYear", "baseCurrency", "vehicleType", "jurisdiction", "relationshipKind",
  "principalType", "holdingStatus", "entryDate", "exitDate", "companyId", "originDealId",
  "roleDetail", "securityKey", "securityType", "currencyCode", "seniority", "facilityKey", "facilityType",
  "committedAmount", "maturityDate", "lenderRole", "commitmentAmount", "economicPercentage",
  "votingPercentage", "amount", "ownershipClass", "metricKey", "unit", "frequency", "periodStart",
  "periodEnd", "valueType", "valueNumeric", "valueText", "valueBoolean", "benchmarkKey", "cohortDefinition",
  "outcomeType", "observedValue", "exitType", "grossProceeds", "coverageStatus", "proposition",
  "validFrom", "validTo", "completeness",
] as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)) : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function iso(value: unknown, fallback: string): string {
  if (value instanceof Date && Number.isFinite(value.valueOf())) return value.toISOString();
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return fallback;
}

function safeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(safeValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safeValue(item)]));
  return value;
}

function idOf(row: Record<string, unknown>): string | null {
  return text(row.id);
}

function humanize(value: string): string {
  return value.replace(/^pe_/, "").replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function labelOf(type: CompanyBrainObjectRef["type"], row: Record<string, unknown>, id: string): string {
  if (type === "pe_ic_dissent") {
    const rationale = text(row.rationale);
    if (rationale) return rationale.length > 180 ? `${rationale.slice(0, 177)}…` : rationale;
  }
  if (type === "work") {
    const instruction = text(row.initialInstruction);
    if (instruction) return instruction.length > 180 ? `${instruction.slice(0, 177)}…` : instruction;
  }
  for (const key of ["name", "title", "question", "conditionText", "condition", "statement", "itemText", "item", "requestText", "description", "objective", "key", "assumptionKey", "decision", "actionType", "kind"]) {
    const value = text(row[key]);
    if (value) return value;
  }
  return `${humanize(type)} ${id.slice(0, 8)}`;
}

function stateOf(row: Record<string, unknown>): string | null {
  return text(row.state) ?? text(row.status) ?? text(row.runtimeStatus) ?? text(row.profileStatus);
}

export function companyBrainRefKey(ref: CompanyBrainObjectRef): string {
  return `${ref.namespace}:${ref.type}:${ref.id}:${ref.revisionId ?? ""}`;
}

function peRef(type: PeEntityType, id: string): CompanyBrainObjectRef {
  return { namespace: "private_equity", owner: "@finnor/private-equity", type, id };
}

function coreRef(type: CoreBrainObjectType, id: string, revisionId?: string): CompanyBrainObjectRef {
  return { namespace: "core", owner: type === "attention" ? "@finnor/read-models" : "@finnor/db", type, id, ...(revisionId ? { revisionId } : {}) };
}

function worldRootObjectRef(root: PeWorldRootRef): CompanyBrainObjectRef {
  return root.entityType === "external_organization"
    ? coreRef("external_organization", root.entityId)
    : peRef(root.entityType, root.entityId);
}

function epistemicRef(type: EpistemicBrainObjectType, id: string): CompanyBrainObjectRef {
  return { namespace: "epistemic", owner: "@finnor/epistemic-runtime", type, id };
}

function underwritingRef(type: UnderwritingBrainObjectType, id: string): CompanyBrainObjectRef {
  return { namespace: "underwriting", owner: "@finnor/private-equity", type, id };
}

function planningRef(type: PlanningBrainObjectType, id: string, revisionId?: string): CompanyBrainObjectRef {
  return { namespace: "planning", owner: "@finnor/db", type, id, ...(revisionId ? { revisionId } : {}) };
}

function workforceRef(type: WorkforceBrainObjectType, id: string): CompanyBrainObjectRef {
  return { namespace: "workforce", owner: "@finnor/db", type, id };
}

export function parseCompanyBrainObjectRef(value: unknown): CompanyBrainObjectRef | null {
  const candidate = record(value);
  const namespace = text(candidate.namespace);
  const type = text(candidate.type);
  const id = text(candidate.id);
  const revisionId = text(candidate.revisionId) ?? undefined;
  if (!namespace || !type || !id) return null;
  if (namespace === "private_equity" && PE_TYPE_SET.has(type) && candidate.owner === "@finnor/private-equity") return peRef(type as PeEntityType, id);
  if (namespace === "core" && CORE_TYPE_SET.has(type) && (candidate.owner === "@finnor/db" || candidate.owner === "@finnor/read-models")) {
    return { namespace, owner: candidate.owner, type: type as CoreBrainObjectType, id, ...(revisionId ? { revisionId } : {}) };
  }
  if (namespace === "epistemic" && EPISTEMIC_TYPE_SET.has(type) && candidate.owner === "@finnor/epistemic-runtime") return epistemicRef(type as EpistemicBrainObjectType, id);
  if (namespace === "underwriting" && UNDERWRITING_TYPE_SET.has(type) && candidate.owner === "@finnor/private-equity") return underwritingRef(type as UnderwritingBrainObjectType, id);
  if (namespace === "planning" && PLANNING_TYPE_SET.has(type) && candidate.owner === "@finnor/db") return planningRef(type as PlanningBrainObjectType, id, revisionId);
  if (namespace === "workforce" && WORKFORCE_TYPE_SET.has(type) && (candidate.owner === "@finnor/db" || candidate.owner === "@finnor/read-models")) return workforceRef(type as WorkforceBrainObjectType, id);
  return null;
}

export function mapCompanyBrainEpistemicWarning(warning: PeWorldState["epistemicWarnings"][number]): CompanyBrainEpistemicWarning {
  const mappedState: CompanyBrainEpistemicState = warning.status === "STALE"
    ? "STALE"
    : warning.status === "CONFLICTING" || warning.status === "CONTRADICTED"
      ? "CONFLICTING"
      : "UNKNOWN";
  return {
    propositionId: warning.propositionId,
    predicate: warning.predicate,
    sourceStatus: warning.status,
    mappedState,
    reason: warning.reason,
    evidenceRefs: [...warning.evidenceRefs],
  };
}

function epistemicState(warnings: CompanyBrainEpistemicWarning[]): CompanyBrainEpistemicState {
  if (warnings.some((warning) => warning.mappedState === "CONFLICTING")) return "CONFLICTING";
  if (warnings.some((warning) => warning.mappedState === "STALE")) return "STALE";
  if (warnings.some((warning) => warning.mappedState === "UNKNOWN")) return "UNKNOWN";
  return "KNOWN";
}

function sourceRef(owner: CompanyBrainSourceRef["owner"], table: string, id: string, extras: Partial<Pick<CompanyBrainSourceRef, "revisionId" | "fieldPath">> = {}): CompanyBrainSourceRef {
  return { owner, table, id, ...extras };
}

function currentTemporal(reason = "The canonical owner exposes this object as a current projection only"): CompanyBrainTemporalTruth {
  return { support: "current_only", completeness: "unsupported", baseline: null, reasons: [reason] };
}

function immutableTemporal(): CompanyBrainTemporalTruth {
  return { support: "immutable_version", completeness: "complete", baseline: null, reasons: [] };
}

type TwinCompleteness = "complete" | "partial" | "unknown" | "conflicting" | "unavailable_before_history_baseline";

function exactDecimalSum(values: string[]): string | null {
  const scale = 18;
  let total = 0n;
  for (const value of values) {
    const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value);
    if (!match) return null;
    const fractional = (match[3] ?? "").padEnd(scale, "0").slice(0, scale);
    const scaled = BigInt(match[2]!) * 10n ** BigInt(scale) + BigInt(fractional || "0");
    total += match[1] === "-" ? -scaled : scaled;
  }
  const negative = total < 0n; const absolute = negative ? -total : total;
  const whole = absolute / 10n ** BigInt(scale);
  const fractional = (absolute % 10n ** BigInt(scale)).toString().padStart(scale, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fractional ? `.${fractional}` : ""}`;
}

function capitalStructureProjection(world: PeWorldState, asOf: string): CompanyBrainProjection["capitalStructures"] {
  const completenessFor = (companyId: string, propositions: string[]): TwinCompleteness => {
    const coverage = world.factCoverage.find((row) => row.subjectType === "external_organization"
      && row.subjectId === companyId && propositions.includes(String(row.proposition)));
    const value = coverage?.coverageStatus;
    return value === "complete" || value === "partial" || value === "unknown" || value === "conflicting" || value === "unavailable_before_history_baseline"
      ? value : "unknown";
  };
  return world.companies.flatMap((company) => {
    const companyId = idOf(company); if (!companyId) return [];
    const securities = world.securities.filter((row) => row.issuerCompanyId === companyId);
    const securityIds = new Set(securities.map(idOf).filter((id): id is string => Boolean(id)));
    const facilities = world.debtFacilities.filter((row) => row.borrowerCompanyId === companyId);
    const interests = world.ownershipInterests.filter((row) => row.subjectType === "external_organization"
      ? row.subjectId === companyId : securityIds.has(String(row.subjectId)));
    const ownershipCompleteness = completenessFor(companyId, ["ownership_total", "company_ownership"]);
    const debtCompleteness = completenessFor(companyId, ["company_debt"]);
    const percentages = interests.map((row) => row.economicPercentage)
      .map((value) => typeof value === "string" || typeof value === "number" ? String(value) : null)
      .filter((value): value is string => value !== null);
    const observedEconomicPercentageTotal = ownershipCompleteness === "complete"
      && percentages.length === interests.length
      && interests.every((row) => row.completeness === "complete")
      ? exactDecimalSum(percentages) : null;
    return [{
      companyId,
      asOf,
      securityIds: [...securityIds].sort(),
      debtFacilityIds: facilities.map(idOf).filter((id): id is string => Boolean(id)).sort(),
      ownershipInterestIds: interests.map(idOf).filter((id): id is string => Boolean(id)).sort(),
      ownershipCompleteness,
      debtCompleteness,
      observedEconomicPercentageTotal,
    }];
  });
}

function p1Temporal(world: PeWorldState): CompanyBrainTemporalTruth {
  return {
    support: "canonical_history",
    completeness: world.temporalCompleteness.status,
    baseline: world.temporalCompleteness.baselineAt,
    reasons: [...world.temporalCompleteness.reasons],
  };
}

function factsFor(
  row: Record<string, unknown>,
  at: string,
  source: CompanyBrainSourceRef,
  state: CompanyBrainEpistemicState,
): CompanyBrainFact[] {
  const factAt = iso(row.updatedAt ?? row.observedAt ?? row.computedAt ?? row.recordedAt ?? row.createdAt, at);
  return FACT_KEYS.flatMap((key) => Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined
    ? [{ key, value: safeValue(row[key]), asOf: factAt, sourceRefs: [source], epistemicState: state }]
    : []);
}

function candidateActions(ref: CompanyBrainObjectRef): CandidateCompanyBrainAction[] {
  const registry: Partial<Record<CompanyBrainObjectRef["type"], Array<[string, string]>>> = {
    pe_deal: [["pe.update_deal", "Update deal"], ["pe.declare_deal_closed", "Evaluate close"]],
    pe_request: [["pe.transition_request", "Advance request"]],
    pe_deliverable: [["pe.receive_deliverable", "Receive deliverable"], ["pe.accept_deliverable", "Accept deliverable"]],
    pe_finding: [["pe.resolve_finding", "Resolve finding"]],
    pe_deal_risk: [["pe.transition_risk", "Update risk"]],
    pe_closing_condition: [["pe.satisfy_closing_condition", "Satisfy condition"]],
    pe_closing_item: [["pe.verify_closing_item", "Verify closing item"]],
    pe_ic_case: [["pe.ic.advance_case", "Advance IC case"]],
    work: [["work.resume", "Resume work"], ["work.cancel", "Cancel work"]],
    agent_profile: [["workforce.configure_agent", "Configure agent"]],
    agent_assignment: [["workforce.reassign_agent", "Reassign work"]],
    learning_revision: [],
  };
  return (registry[ref.type] ?? []).map(([actionType, label]) => ({
    actionType,
    label,
    status: "candidate" as const,
    resourceRef: ref,
    authorityEvaluation: "required_at_execution" as const,
  }));
}

function targetFor(ref: CompanyBrainObjectRef, context: {
  root: PeWorldRootRef;
  workId?: string;
  planRevisionId?: string;
  planNodeId?: string;
  investmentCaseId?: string;
  icCaseId?: string;
  evidenceSourceId?: string;
  documentId?: string;
  attentionId?: string;
}): CompanyBrainInspectionTarget {
  if (ref.namespace === "private_equity") {
    if (ref.type.startsWith("pe_ic_") && context.icCaseId) return { kind: "ic", icCaseId: context.icCaseId, objectRef: ref };
    return { kind: "pe_context", root: context.root, objectRef: ref };
  }
  if (ref.type === "work" && context.workId) return { kind: "work", workId: context.workId };
  if (ref.type === "plan_revision" && context.workId) return { kind: "plan_revision", workId: context.workId, planRevisionId: ref.id };
  if (ref.type === "plan_node" && context.workId && context.planRevisionId) return { kind: "plan_node", workId: context.workId, planRevisionId: context.planRevisionId, planNodeId: ref.id };
  if (ref.type === "domain_action" && context.workId) return { kind: "domain_action", workId: context.workId, domainActionId: ref.id };
  if (ref.type === "business_effect" && context.workId) return { kind: "business_effect", workId: context.workId, businessEffectId: ref.id };
  if (ref.type === "decision_receipt" && context.workId) return { kind: "decision_receipt", workId: context.workId, decisionReceiptId: ref.id };
  if (ref.type === "completion_proof" && context.workId && context.planRevisionId) return { kind: "completion_proof", workId: context.workId, planRevisionId: context.planRevisionId };
  if ((ref.type === "evidence_source" || ref.type === "evidence_version") && context.evidenceSourceId) {
    return { kind: "evidence", evidenceSourceId: context.evidenceSourceId, ...(ref.type === "evidence_version" ? { evidenceVersionId: ref.id } : {}) };
  }
  if ((ref.type === "document" || ref.type === "document_version") && context.documentId) {
    return { kind: "document", documentId: context.documentId, ...(ref.type === "document_version" ? { documentVersionId: ref.id } : {}) };
  }
  if (ref.namespace === "underwriting" && context.investmentCaseId) {
    return { kind: "underwriting", investmentCaseId: context.investmentCaseId, ...(ref.type === "underwriting_run" ? { runId: ref.id } : {}), ...(ref.type === "underwriting_model" ? { modelId: ref.id } : {}) };
  }
  if (ref.type === "agent_profile") return { kind: "agent", agentProfileId: ref.id };
  if (ref.type === "agent_revision") return { kind: "agent", agentProfileId: context.workId ?? ref.id, agentRevisionId: ref.id };
  if (ref.type === "agent_assignment" && context.workId) return { kind: "assignment", assignmentId: ref.id, workId: context.workId };
  if (ref.type === "attention" && context.workId && context.attentionId) return { kind: "attention", attentionId: context.attentionId, workId: context.workId };
  return { kind: "brain_object", ref };
}

function rootRefsFromAttention(item: AttentionItem, fallback: PeWorldRootRef): PeWorldRootRef[] {
  const roots: PeWorldRootRef[] = [];
  for (const ref of item.rootRefs) {
    if ((ref.entityType === "pe_strategy" || ref.entityType === "pe_opportunity" || ref.entityType === "pe_deal") && text(ref.entityId)) {
      roots.push({ entityType: ref.entityType, entityId: ref.entityId });
    }
  }
  return roots.length ? roots : [fallback];
}

function attentionPersistedSource(item: AttentionItem): CompanyBrainSourceRef | null {
  const parts = item.id.split(":");
  const persistedId = parts[1];
  if (!persistedId) return null;
  const tableByKind: Partial<Record<AttentionItem["kind"], [CompanyBrainSourceRef["owner"], string]>> = {
    work_recovery: ["@finnor/db", "works"],
    work_failure: ["@finnor/db", "works"],
    work_assigned: ["@finnor/db", "works"],
    approval_required: ["@finnor/db", "authority_approval_requests"],
    clarification_required: ["@finnor/db", "domain_actions"],
    manual_verification_required: ["@finnor/db", "domain_actions"],
    wait_timed_out: ["@finnor/db", "work_event_waits"],
    ai_assignment_failed: ["@finnor/db", "workforce_assignments"],
    no_eligible_ai_worker: ["@finnor/db", "workforce_assignments"],
    worker_budget_exhausted: ["@finnor/db", "workforce_assignments"],
    learning_proposal_review: ["@finnor/db", "learning_proposals"],
    p5_question_blocking: ["@finnor/private-equity", "pe_ic_questions"],
    p5_vote_required: ["@finnor/private-equity", "pe_ic_cases"],
    p5_decision_required: ["@finnor/private-equity", "pe_ic_cases"],
    p5_condition_active: ["@finnor/private-equity", "pe_ic_conditions"],
  };
  const source = tableByKind[item.kind];
  return source ? sourceRef(source[0], source[1], persistedId) : null;
}

function attentionGraphInput(item: AttentionItem) {
  // The Attention owner keeps computing eligibility and ranking at the
  // request cut. Its rank score and time-to-deadline are absent from Brain.
  const { rankVector, rankReason, slackMs, ...input } = item;
  return input;
}

interface NodeInput {
  ref: CompanyBrainObjectRef;
  row: Record<string, unknown>;
  source: CompanyBrainSourceRef;
  rootRefs: PeWorldRootRef[];
  temporal: CompanyBrainTemporalTruth;
  asOf: string;
  warnings?: CompanyBrainEpistemicWarning[];
  target: CompanyBrainInspectionTarget;
  workRefs?: CompanyBrainNode["workRefs"];
  label?: string;
  state?: string | null;
  version?: number | string | null;
  revision?: number | string | null;
}

function createNode(input: NodeInput): CompanyBrainNode {
  const warnings = input.warnings ?? [];
  const epistemic = epistemicState(warnings);
  return {
    ref: input.ref,
    type: input.ref.type,
    label: input.label ?? labelOf(input.ref.type, input.row, input.ref.id),
    state: input.state === undefined ? stateOf(input.row) : input.state,
    rootRefs: input.rootRefs,
    version: input.version === undefined ? integer(input.row.version) : input.version,
    revision: input.revision === undefined ? integer(input.row.revision) : input.revision,
    facts: factsFor(input.row, input.asOf, input.source, epistemic),
    asOf: input.asOf,
    temporal: input.temporal,
    epistemicState: epistemic,
    epistemicWarnings: warnings,
    provenanceRefs: [input.source],
    workRefs: input.workRefs ?? [],
    inspectionTarget: input.target,
    availableActions: candidateActions(input.ref),
  };
}

function documentNode(root: PeWorldRootRef, row: Record<string, unknown>, asOf: string): CompanyBrainNode | null {
  const id = idOf(row);
  if (!id) return null;
  const ref = coreRef("document", id);
  const source = sourceRef("@finnor/db", "documents", id);
  const versionId = text(row.currentVersionId);
  const node = createNode({
    ref, row, source, rootRefs: [root],
    temporal: currentTemporal("Document metadata is current-only; version payloads remain separately addressable"),
    asOf, target: targetFor(ref, { root, documentId: id }),
  });
  if (versionId) {
    const head = sourceRef("@finnor/db", "document_version_heads", id, { fieldPath: "current.default", revisionId: versionId });
    const version = sourceRef("@finnor/db", "document_versions", versionId);
    node.provenanceRefs.push(head, version);
    node.facts.push(...factsFor({
      versionNumber: row.currentVersionNumber, contentHash: row.currentContentHash, createdAt: row.currentVersionCreatedAt,
    }, asOf, version, node.epistemicState));
    node.inspectionTarget = { kind: "document", documentId: id, documentVersionId: versionId };
  }
  return node;
}

type GraphBounds = { maxNodes?: number; maxEdges?: number };
const GRAPH_CUT_CLOCK = "@company-brain/current-cut";

function sortGraph(nodes: CompanyBrainNode[], edges: CompanyBrainEdge[]): CompanyBrainGraph {
  return {
    nodes: nodes.sort((left, right) => companyBrainRefKey(left.ref).localeCompare(companyBrainRefKey(right.ref))),
    edges: edges.sort((left, right) => edgeOrder(left).localeCompare(edgeOrder(right))),
  };
}

function edgeOrder(edge: CompanyBrainEdge): string {
  return `${edge.relationship}:${companyBrainRefKey(edge.fromRef)}:${companyBrainRefKey(edge.toRef)}:${edge.sourceRef.id}`;
}

function edgeKey(edge: CompanyBrainEdge): string {
  return `${edge.relationship}:${companyBrainRefKey(edge.fromRef)}:${companyBrainRefKey(edge.toRef)}:${edge.sourceRef.table}:${edge.sourceRef.id}:${edge.sourceRef.fieldPath ?? ""}`;
}

function documentLinkEndpoints(row: Record<string, unknown>) {
  const entityType = text(row.entityType);
  const entityId = text(row.entityId);
  const documentId = text(row.documentId);
  return !row.archivedAt && entityType && entityId && documentId && PE_TYPE_SET.has(entityType)
    ? { from: peRef(entityType as PeEntityType, entityId), to: coreRef("document", documentId) } : null;
}

function sourceStatusFor(bundle: CompanyBrainSourceBundle): CompanyBrainProjection["sourceStatus"] {
  if (bundle.sourceStatus) return bundle.sourceStatus;
  return [
    { owner: "P1 Private Equity world", status: "complete" },
    { owner: "P4 underwriting", status: "complete" },
    { owner: "P5 IC", status: "complete" },
    { owner: "P6 Work", status: "complete" },
    { owner: "P7 workforce", status: bundle.workforce ? "complete" : "partial", ...(!bundle.workforce ? { reason: "Source projection unavailable" } : {}) },
  ];
}

export function projectCompanyBrain(
  bundle: CompanyBrainSourceBundle,
  options: GraphBounds = {},
): CompanyBrainProjection {
  return boundCompanyBrain(bundle, buildCompanyBrainGraph(bundle), options);
}

function buildCompanyBrainGraph(bundle: CompanyBrainSourceBundle, asOf = bundle.world.stateAt): CompanyBrainGraph {
  const world = bundle.world;
  const rootRefs = [world.root];
  const nodes = new Map<string, CompanyBrainNode>();
  const edges = new Map<string, CompanyBrainEdge>();
  const peTemporal = p1Temporal(world);
  const mappedWarnings = world.epistemicWarnings.map(mapCompanyBrainEpistemicWarning);
  const warningFor = (type: string, id: string) => mappedWarnings.filter((warning) => warning.propositionId.includes(`:${type}:${id}:`));
  const addNode = (node: CompanyBrainNode) => { if (!nodes.has(companyBrainRefKey(node.ref))) nodes.set(companyBrainRefKey(node.ref), node); };
  const findNode = (ref: CompanyBrainObjectRef) => nodes.get(companyBrainRefKey(ref));
  const addEdge = (kind: Parameters<typeof createCompanyBrainEdge>[0]["kind"], fromRef: CompanyBrainObjectRef, toRef: CompanyBrainObjectRef, source: CompanyBrainSourceRef, edgeAt = asOf) => {
    if (!findNode(fromRef) || !findNode(toRef)) return;
    const edge = createCompanyBrainEdge({ kind, fromRef, toRef, sourceRef: source, asOf: edgeAt });
    const key = edgeKey(edge);
    if (!edges.has(key)) edges.set(key, edge);
  };

  const addPe = (type: PeEntityType, row: Record<string, unknown>) => {
    const id = idOf(row);
    if (!id) return;
    const ref = peRef(type, id);
    const source = sourceRef("@finnor/private-equity", PE_TABLES[type], id, { revisionId: integer(row.version)?.toString() });
    addNode(createNode({ ref, row, source, rootRefs, temporal: peTemporal, asOf, warnings: warningFor(type, id), target: targetFor(ref, { root: world.root }) }));
  };

  if (world.strategy) addPe("pe_strategy", world.strategy);
  if (world.opportunity) addPe("pe_opportunity", world.opportunity);
  if (world.deal) addPe("pe_deal", world.deal);
  for (const [type, key] of WORLD_COLLECTIONS) for (const row of rows(world[key])) addPe(type, row);

  for (const row of world.companies) {
    const id = idOf(row); if (!id) continue;
    const ref = coreRef("external_organization", id);
    const source = sourceRef("@finnor/db", "external_organizations", id);
    addNode(createNode({ ref, row, source, rootRefs, temporal: peTemporal, asOf, target: targetFor(ref, { root: world.root }) }));
  }
  for (const row of world.people) {
    const id = idOf(row); if (!id) continue;
    const ref = coreRef("external_contact", id);
    const source = sourceRef("@finnor/db", "external_contacts", id);
    addNode(createNode({ ref, row, source, rootRefs, temporal: peTemporal, asOf, target: targetFor(ref, { root: world.root }) }));
  }
  for (const row of world.claims) {
    const id = text(row.id); if (!id) continue;
    const ref = epistemicRef("claim", id);
    const source = sourceRef("@finnor/epistemic-runtime", "epistemic_state_projection", id);
    addNode(createNode({ ref, row, source, rootRefs, temporal: currentTemporal("Claim state is recomputed by the Epistemic Runtime from exact evidence and canonical facts"), asOf, target: targetFor(ref, { root: world.root }), state: text(row.status) }));
  }

  for (const row of world.documents) {
    const node = documentNode(world.root, row, asOf);
    if (node) addNode(node);
  }
  for (const row of world.evidence) {
    const sourceId = text(row.sourceId);
    const versionId = text(row.versionId);
    if (!sourceId || !versionId) continue;
    const sourceObject = coreRef("evidence_source", sourceId);
    const versionObject = coreRef("evidence_version", versionId);
    const source = sourceRef("@finnor/db", "evidence_sources", sourceId);
    const versionSource = sourceRef("@finnor/db", "evidence_source_versions", versionId, { revisionId: integer(row.versionNumber)?.toString() });
    addNode(createNode({ ref: sourceObject, row, source, rootRefs, temporal: currentTemporal("EvidenceSource metadata is current-only; versions are immutable"), asOf, target: targetFor(sourceObject, { root: world.root, evidenceSourceId: sourceId }) }));
    addNode(createNode({ ref: versionObject, row, source: versionSource, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(versionObject, { root: world.root, evidenceSourceId: sourceId }) }));
    addEdge("evidence_version", sourceObject, versionObject, versionSource, iso(row.asOf, asOf));
  }
  for (const row of world.observedEvidence) {
    const observationId = text(row.observationId) ?? idOf(row);
    if (!observationId) continue;
    const ref = coreRef("source_observation", observationId);
    const source = sourceRef("@finnor/db", "external_ref_observations", observationId);
    addNode(createNode({ ref, row, source, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(ref, { root: world.root }) }));
    const versionId = text(row.evidenceVersionId);
    if (versionId) addEdge("source_observation_evidence", ref, coreRef("evidence_version", versionId), source, iso(row.receivedAt, asOf));
    const entityType = text(row.canonicalEntityType);
    const entityId = text(row.canonicalEntityId);
    if (entityType && entityId && PE_TYPE_SET.has(entityType)) addEdge("source_observation_object", ref, peRef(entityType as PeEntityType, entityId), source, iso(row.receivedAt, asOf));
    else if (entityType === "external_organization" && entityId) addEdge("source_observation_object", ref, coreRef("external_organization", entityId), source, iso(row.receivedAt, asOf));
    else if (entityType === "external_contact" && entityId) addEdge("source_observation_object", ref, coreRef("external_contact", entityId), source, iso(row.receivedAt, asOf));
  }
  for (const row of world.sourceCoverage) {
    const id = text(row.coverageHistoryId) ?? text(row.sourceScopeId);
    if (!id) continue;
    const coverageRevision = integer(record(row.coverage).revision);
    const ref = coreRef("source_coverage", id, coverageRevision?.toString());
    const source = sourceRef(
      "@finnor/db",
      text(row.coverageHistoryId) ? "integration_source_coverage_history" : "integration_source_scopes",
      id,
      { revisionId: coverageRevision?.toString() },
    );
    addNode(createNode({ ref, row, source, rootRefs, temporal: currentTemporal("Coverage facts expose an effective interval but no Company Brain history endpoint"), asOf, target: targetFor(ref, { root: world.root }) }));
  }
  for (const row of world.conflicts) {
    const id = idOf(row);
    if (!id) continue;
    const ref = coreRef("source_conflict", id);
    const source = sourceRef("@finnor/db", "external_ref_observations", id);
    addNode(createNode({ ref, row, source, rootRefs, temporal: immutableTemporal(), asOf, state: text(row.conflictState) ?? text(row.materializationStatus), target: targetFor(ref, { root: world.root }) }));
  }
  for (const row of world.decisionReceipts) {
    const id = idOf(row);
    if (!id) continue;
    const workId = text(row.workId);
    const ref = coreRef("decision_receipt", id);
    const source = sourceRef("@finnor/db", "decision_receipts", id);
    addNode(createNode({ ref, row, source, rootRefs, temporal: currentTemporal(), asOf, state: row.finalizedAt ? "finalized" : "open", target: targetFor(ref, { root: world.root, ...(workId ? { workId } : {}) }) }));
  }

  const peNode = (type: PeEntityType, id: unknown) => text(id) ? peRef(type, String(id)) : null;
  for (const row of world.opportunities) {
    const child = peNode("pe_opportunity", row.id); const parent = peNode("pe_strategy", row.strategyId);
    if (child && parent) addEdge("strategy_opportunity", parent, child, sourceRef("@finnor/private-equity", "pe_opportunities", child.id), iso(row.updatedAt, asOf));
  }
  for (const row of world.deals) {
    const child = peNode("pe_deal", row.id); const parent = peNode("pe_opportunity", row.opportunityId);
    if (child && parent) addEdge("opportunity_deal", parent, child, sourceRef("@finnor/private-equity", "pe_deals", child.id), iso(row.updatedAt, asOf));
  }
  const dealChildren = WORLD_COLLECTIONS.filter(([type]) => !["pe_opportunity", "pe_deal", "pe_investment_case", "pe_thesis", "pe_assumption", "pe_decision"].includes(type));
  for (const [type, key] of dealChildren) for (const row of rows(world[key])) {
    const child = peNode(type, row.id); const deal = peNode("pe_deal", row.dealId);
    if (child && deal) addEdge("deal_child", deal, child, sourceRef("@finnor/private-equity", PE_TABLES[type], child.id), iso(row.updatedAt ?? row.createdAt, asOf));
  }
  for (const row of world.investmentCases) {
    const child = peNode("pe_investment_case", row.id); const deal = peNode("pe_deal", row.dealId);
    if (child && deal) addEdge("deal_investment_case", deal, child, sourceRef("@finnor/private-equity", "pe_investment_cases", child.id), iso(row.updatedAt, asOf));
    const opportunity=peNode("pe_opportunity",row.opportunityId);
    if(child&&opportunity)addEdge("opportunity_investment_case",opportunity,child,sourceRef("@finnor/private-equity","pe_investment_cases",child.id),iso(row.updatedAt,asOf));
  }
  for (const [kind, type, collection, table] of [
    ["investment_case_thesis", "pe_thesis", world.theses, "pe_theses"],
    ["investment_case_assumption", "pe_assumption", world.assumptions, "pe_assumptions"],
    ["investment_case_decision", "pe_decision", world.decisions, "pe_decisions"],
  ] as const) for (const row of collection) {
    const child = peNode(type, row.id); const investment = peNode("pe_investment_case", row.investmentCaseId);
    if (child && investment) addEdge(kind, investment, child, sourceRef("@finnor/private-equity", table, child.id), iso(row.updatedAt, asOf));
  }
  for (const row of world.findingRiskLinks) {
    const id = idOf(row); const finding = peNode("pe_finding", row.findingId); const risk = peNode("pe_deal_risk", row.dealRiskId);
    if (id && finding && risk && !row.archivedAt) addEdge("finding_risk", finding, risk, sourceRef("@finnor/private-equity", "pe_finding_risk_links", id), iso(row.createdAt, asOf));
  }
  for (const row of world.dependencies) {
    const id = idOf(row); const blockerType = text(row.blockerType); const blockedType = text(row.blockedType);
    if (!id || row.removedAt || !blockerType || !blockedType || !PE_TYPE_SET.has(blockerType) || !PE_TYPE_SET.has(blockedType)) continue;
    const blocker = peNode(blockerType as PeEntityType, row.blockerId); const blocked = peNode(blockedType as PeEntityType, row.blockedId);
    if (blocker && blocked) addEdge("dependency_blocks", blocker, blocked, sourceRef("@finnor/private-equity", "pe_dependencies", id), iso(row.createdAt, asOf));
  }
  for (const row of world.documentLinks) {
    const id = idOf(row);
    const endpoints = documentLinkEndpoints(row);
    if (id && endpoints) addEdge("document_link", endpoints.from, endpoints.to, sourceRef("@finnor/private-equity", "pe_document_links", id), iso(row.createdAt, asOf));
  }
  for (const row of world.evidenceLinks) {
    const id = idOf(row); const entityType = text(row.entityType); const entityId = text(row.entityId); const evidenceSourceId = text(row.evidenceSourceId); const evidenceVersionId = text(row.evidenceVersionId);
    if (!id || row.archivedAt || !entityType || !entityId || !evidenceSourceId || !PE_TYPE_SET.has(entityType)) continue;
    const evidenceRef = evidenceVersionId ? coreRef("evidence_version", evidenceVersionId) : coreRef("evidence_source", evidenceSourceId);
    addEdge("evidence_link", peRef(entityType as PeEntityType, entityId), evidenceRef, sourceRef("@finnor/private-equity", "pe_evidence_links", id), iso(row.createdAt, asOf));
  }

  for (const row of world.fundVehicleLinks) {
    const id = idOf(row); const fundId = text(row.fundId); const vehicleId = text(row.vehicleId);
    if (id && fundId && vehicleId) addEdge("fund_vehicle", peRef("pe_fund", fundId), peRef("pe_vehicle", vehicleId), sourceRef("@finnor/private-equity", "pe_fund_vehicle_links", id), iso(row.validFrom, asOf));
  }
  for (const row of world.strategyMandates) {
    const id = idOf(row); const principalId = text(row.principalId); const strategyId = text(row.strategyId);
    if (!id || !principalId || !strategyId) continue;
    if (row.principalType === "pe_fund") addEdge("fund_strategy", peRef("pe_fund", principalId), peRef("pe_strategy", strategyId), sourceRef("@finnor/private-equity", "pe_strategy_mandates", id), iso(row.validFrom, asOf));
    if (row.principalType === "pe_vehicle") addEdge("vehicle_strategy", peRef("pe_vehicle", principalId), peRef("pe_strategy", strategyId), sourceRef("@finnor/private-equity", "pe_strategy_mandates", id), iso(row.validFrom, asOf));
  }
  for (const row of world.opportunities) {
    const id = idOf(row); const companyId = text(row.targetOrganizationId);
    if (id && companyId) addEdge("opportunity_company", peRef("pe_opportunity", id), coreRef("external_organization", companyId), sourceRef("@finnor/private-equity", "pe_opportunities", id), iso(row.updatedAt, asOf));
  }
  for (const row of world.deals) {
    const id = idOf(row); const companyId = text(row.targetOrganizationId);
    if (id && companyId) addEdge("deal_company", peRef("pe_deal", id), coreRef("external_organization", companyId), sourceRef("@finnor/private-equity", "pe_deals", id), iso(row.updatedAt, asOf));
  }
  for (const row of world.portfolioHoldings) {
    const id = idOf(row); if (!id) continue;
    const holding = peRef("pe_portfolio_holding", id); const source = sourceRef("@finnor/private-equity", "pe_portfolio_holdings", id);
    const fundId = text(row.fundId); const vehicleId = text(row.vehicleId); const companyId = text(row.companyId); const dealId = text(row.originDealId);
    if (fundId) addEdge("holding_fund", holding, peRef("pe_fund", fundId), source, iso(row.entryDate, asOf));
    if (vehicleId) addEdge("holding_vehicle", holding, peRef("pe_vehicle", vehicleId), source, iso(row.entryDate, asOf));
    if (companyId) addEdge("holding_company", holding, coreRef("external_organization", companyId), source, iso(row.entryDate, asOf));
    if (dealId) addEdge("holding_origin_deal", holding, peRef("pe_deal", dealId), source, iso(row.entryDate, asOf));
  }
  for (const row of world.companyHierarchyRelationships) {
    const id = idOf(row); const parentId = text(row.parentCompanyId); const childId = text(row.childCompanyId);
    if (id && parentId && childId) addEdge("company_parent", coreRef("external_organization", childId), coreRef("external_organization", parentId), sourceRef("@finnor/private-equity", "pe_company_hierarchy_relationships", id), iso(row.validFrom, asOf));
  }
  for (const row of world.companyPartyRoles) {
    const id = idOf(row); const companyId = text(row.companyId); const partyId = text(row.partyId);
    if (!id || !companyId || !partyId) continue;
    const party = row.partyType === "external_contact" ? coreRef("external_contact", partyId) : coreRef("external_organization", partyId);
    const kind = row.role === "sponsor" ? "company_sponsor" : row.role === "advisor" ? "company_advisor" : null;
    if (kind) addEdge(kind, coreRef("external_organization", companyId), party, sourceRef("@finnor/private-equity", "pe_company_party_roles", id), iso(row.validFrom, asOf));
  }
  for (const row of world.securities) {
    const id = idOf(row); const companyId = text(row.issuerCompanyId);
    if (id && companyId) addEdge("company_security", coreRef("external_organization", companyId), peRef("pe_security", id), sourceRef("@finnor/private-equity", "pe_securities", id), iso(row.validFrom, asOf));
  }
  for (const row of world.debtFacilities) {
    const id = idOf(row); const companyId = text(row.borrowerCompanyId);
    if (id && companyId) addEdge("company_debt_facility", coreRef("external_organization", companyId), peRef("pe_debt_facility", id), sourceRef("@finnor/private-equity", "pe_debt_facilities", id), iso(row.validFrom, asOf));
  }
  for (const row of world.debtFacilityLenders) {
    const id = idOf(row); const facilityId = text(row.debtFacilityId); const partyId = text(row.lenderPartyId);
    if (!id || !facilityId || !partyId) continue;
    const party = row.lenderPartyType === "external_contact" ? coreRef("external_contact", partyId) : coreRef("external_organization", partyId);
    addEdge("facility_lender", peRef("pe_debt_facility", facilityId), party, sourceRef("@finnor/private-equity", "pe_debt_facility_lenders", id), iso(row.validFrom, asOf));
  }
  for (const row of world.ownershipInterests) {
    const id = idOf(row); const ownerId = text(row.ownerId); const subjectId = text(row.subjectId);
    if (!id || !ownerId || !subjectId) continue;
    const interest = peRef("pe_ownership_interest", id); const source = sourceRef("@finnor/private-equity", "pe_ownership_interests", id);
    const owner = row.ownerType === "pe_fund" ? peRef("pe_fund", ownerId) : row.ownerType === "pe_vehicle" ? peRef("pe_vehicle", ownerId) : coreRef("external_organization", ownerId);
    const subject = row.subjectType === "pe_security" ? peRef("pe_security", subjectId) : coreRef("external_organization", subjectId);
    addEdge("ownership_owner", owner, interest, source, iso(row.validFrom, asOf));
    addEdge("ownership_subject", interest, subject, source, iso(row.validFrom, asOf));
  }
  for (const row of world.metricSeries) {
    const id = idOf(row); const subjectId = text(row.subjectId); if (!id || !subjectId) continue;
    const seriesRef = peRef("pe_metric_series", id); const source = sourceRef("@finnor/private-equity", "pe_metric_series", id);
    const subject = row.subjectType === "pe_portfolio_holding" ? peRef("pe_portfolio_holding", subjectId) : coreRef("external_organization", subjectId);
    addEdge("metric_subject", subject, seriesRef, source, iso(row.createdAt, asOf));
    const benchmarkId = text(row.benchmarkId);
    if (benchmarkId) addEdge("metric_benchmark", seriesRef, peRef("pe_benchmark", benchmarkId), source, iso(row.createdAt, asOf));
  }
  for (const row of world.metricObservations) {
    const id = idOf(row); const seriesId = text(row.metricSeriesId);
    if (id && seriesId) addEdge("metric_observation", peRef("pe_metric_series", seriesId), peRef("pe_metric_observation", id), sourceRef("@finnor/private-equity", "pe_metric_observations", id), iso(row.periodEnd, asOf));
  }
  for (const row of world.benchmarkObservations) {
    const id = idOf(row); const benchmarkId = text(row.benchmarkId);
    if (id && benchmarkId) addEdge("benchmark_observation", peRef("pe_benchmark", benchmarkId), peRef("pe_benchmark_observation", id), sourceRef("@finnor/private-equity", "pe_benchmark_observations", id), iso(row.periodEnd, asOf));
  }
  for (const row of world.claims) {
    const id = text(row.id); const subject = record(row.subject); const subjectType = text(subject.type); const subjectId = text(subject.id);
    if (!id || !subjectType || !subjectId) continue;
    const subjectRef = subjectType === "external_organization" ? coreRef("external_organization", subjectId)
      : PE_TYPE_SET.has(subjectType) ? peRef(subjectType as PeEntityType, subjectId) : null;
    if (subjectRef) addEdge("claim_subject", epistemicRef("claim", id), subjectRef, sourceRef("@finnor/epistemic-runtime", "epistemic_state_projection", id, { fieldPath: "subject" }), asOf);
  }
  for (const row of world.outcomes) {
    const id = idOf(row); const subjectId = text(row.subjectId); if (!id || !subjectId) continue;
    const outcome = peRef("pe_outcome", id); const source = sourceRef("@finnor/private-equity", "pe_outcomes", id);
    const decisionId = text(row.decisionId); if (decisionId) addEdge("decision_outcome", peRef("pe_decision", decisionId), outcome, source, iso(row.observedAt, asOf));
    if (row.subjectType === "pe_portfolio_holding") addEdge("holding_outcome", peRef("pe_portfolio_holding", subjectId), outcome, source, iso(row.validFrom, asOf));
    else addEdge("company_outcome", coreRef("external_organization", subjectId), outcome, source, iso(row.validFrom, asOf));
  }
  for (const row of world.exits) {
    const id = idOf(row); const holdingId = text(row.portfolioHoldingId); if (!id || !holdingId) continue;
    const exit = peRef("pe_exit", id); const source = sourceRef("@finnor/private-equity", "pe_exits", id);
    addEdge("holding_exit", peRef("pe_portfolio_holding", holdingId), exit, source, iso(row.closedAt ?? row.signedAt ?? row.announcedAt, asOf));
    const buyerId = text(row.buyerCompanyId); if (buyerId) addEdge("exit_buyer", exit, coreRef("external_organization", buyerId), source, iso(row.closedAt ?? row.signedAt ?? row.announcedAt, asOf));
  }

  for (const entry of bundle.underwriting) {
    const investmentRef = peRef("pe_investment_case", entry.investmentCaseId);
    const workspace = record(entry.workspace);
    for (const row of rows(workspace.models)) {
      const id = idOf(row); if (!id) continue;
      const ref = underwritingRef("underwriting_model", id); const source = sourceRef("@finnor/private-equity", "underwriting_models", id);
      addNode(createNode({ ref, row, source, rootRefs, temporal: currentTemporal(), asOf, target: targetFor(ref, { root: world.root, investmentCaseId: entry.investmentCaseId }) }));
      addEdge("underwriting_model", investmentRef, ref, source, iso(row.createdAt, asOf));
    }
    for (const row of rows(workspace.modelVersions)) {
      const id = idOf(row); const modelId = text(row.modelId); if (!id || !modelId) continue;
      const ref = underwritingRef("underwriting_model_version", id); const source = sourceRef("@finnor/private-equity", "underwriting_model_versions", id);
      addNode(createNode({ ref, row, source, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(ref, { root: world.root, investmentCaseId: entry.investmentCaseId }) }));
      addEdge("underwriting_model_version", underwritingRef("underwriting_model", modelId), ref, source, iso(row.createdAt, asOf));
    }
    for (const row of rows(workspace.scenarios)) {
      const id = idOf(row); if (!id) continue;
      const ref = underwritingRef("underwriting_scenario", id); const source = sourceRef("@finnor/private-equity", "underwriting_scenarios", id);
      addNode(createNode({ ref, row, source, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(ref, { root: world.root, investmentCaseId: entry.investmentCaseId }) }));
      addEdge("underwriting_scenario", investmentRef, ref, source, iso(row.createdAt, asOf));
    }
    for (const row of rows(workspace.runs)) {
      const id = idOf(row); const modelVersionId = text(row.modelVersionId); if (!id || !modelVersionId) continue;
      const ref = underwritingRef("underwriting_run", id); const source = sourceRef("@finnor/private-equity", "underwriting_runs", id);
      addNode(createNode({ ref, row, source, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(ref, { root: world.root, investmentCaseId: entry.investmentCaseId }) }));
      addEdge("underwriting_run", underwritingRef("underwriting_model_version", modelVersionId), ref, source, iso(row.computedAt ?? row.createdAt, asOf));
    }
    for (const row of rows(workspace.sensitivities)) {
      const id = idOf(row); if (!id) continue;
      const ref = underwritingRef("underwriting_sensitivity", id); const source = sourceRef("@finnor/private-equity", "underwriting_sensitivities", id);
      addNode(createNode({ ref, row, source, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(ref, { root: world.root, investmentCaseId: entry.investmentCaseId }) }));
      const modelVersionId = text(row.modelVersionId);
      addEdge("underwriting_sensitivity", modelVersionId ? underwritingRef("underwriting_model_version", modelVersionId) : investmentRef, ref, source, iso(row.createdAt, asOf));
    }
  }

  const addIcChild = (caseRef: CompanyBrainObjectRef, caseId: string, type: PeEntityType, table: string, row: Record<string, unknown>) => {
    const id = idOf(row); if (!id) return;
    const ref = peRef(type, id); const source = sourceRef("@finnor/private-equity", table, id, { revisionId: integer(row.version)?.toString() });
    addNode(createNode({ ref, row, source, rootRefs, temporal: peTemporal, asOf, warnings: warningFor(type, id), target: targetFor(ref, { root: world.root, icCaseId: caseId }) }));
    addEdge("ic_case_child", caseRef, ref, source, iso(row.createdAt ?? row.recordedAt, asOf));
    for (const link of rows(row.sources)) {
      const linkId = idOf(link); if (!linkId) continue;
      let target: CompanyBrainObjectRef | null = null;
      const sourceKind = text(link.sourceKind);
      if (sourceKind === "EVIDENCE_VERSION" && text(link.evidenceVersionId)) target = coreRef("evidence_version", String(link.evidenceVersionId));
      else if (sourceKind === "ARTIFACT_ANCHOR" && text(link.documentVersionId)) target = coreRef("document_version", String(link.documentVersionId));
      else if (sourceKind === "UNDERWRITING_RUN" && text(link.underwritingRunId)) target = underwritingRef("underwriting_run", String(link.underwritingRunId));
      else if (sourceKind === "P1_WORLD" && text(link.worldEntityType) && text(link.worldEntityId) && PE_TYPE_SET.has(String(link.worldEntityType))) target = peRef(String(link.worldEntityType) as PeEntityType, String(link.worldEntityId));
      else if (sourceKind === "IC_QUESTION" && text(link.questionId)) target = peRef("pe_ic_question", String(link.questionId));
      else if (sourceKind === "PE_RISK" && text(link.peRiskId)) target = peRef("pe_deal_risk", String(link.peRiskId));
      else if (sourceKind === "IC_CONDITION" && text(link.conditionId)) target = peRef("pe_ic_condition", String(link.conditionId));
      if (target) addEdge("ic_source_link", ref, target, sourceRef("@finnor/private-equity", "pe_ic_source_links", linkId), iso(link.createdAt, asOf));
    }
  };

  for (const workspace of bundle.ic) {
    const process = record(workspace.case); const caseId = idOf(process); const investmentCaseId = text(process.investmentCaseId);
    if (!caseId || !investmentCaseId) continue;
    const caseRef = peRef("pe_ic_case", caseId); const source = sourceRef("@finnor/private-equity", "pe_ic_cases", caseId, { revisionId: integer(process.version)?.toString() });
    addNode(createNode({ ref: caseRef, row: process, source, rootRefs, temporal: peTemporal, asOf, warnings: warningFor("pe_ic_case", caseId), target: targetFor(caseRef, { root: world.root, icCaseId: caseId }) }));
    addEdge("ic_case_investment_case", caseRef, peRef("pe_investment_case", investmentCaseId), source, iso(process.updatedAt ?? process.createdAt, asOf));
    if (workspace.memo) addIcChild(caseRef, caseId, "pe_ic_memo", "pe_ic_memos", workspace.memo);
    if (workspace.deck && workspace.deck.id !== workspace.memo?.id) addIcChild(caseRef, caseId, "pe_ic_memo", "pe_ic_memos", workspace.deck);
    for (const row of workspace.questions) addIcChild(caseRef, caseId, "pe_ic_question", "pe_ic_questions", row);
    for (const row of workspace.recommendations) addIcChild(caseRef, caseId, "pe_ic_recommendation", "pe_ic_recommendations", row);
    for (const row of workspace.votes) addIcChild(caseRef, caseId, "pe_ic_vote", "pe_ic_votes", row);
    for (const row of workspace.dissents) addIcChild(caseRef, caseId, "pe_ic_dissent", "pe_ic_dissents", row);
    for (const row of workspace.conditions) addIcChild(caseRef, caseId, "pe_ic_condition", "pe_ic_conditions", row);
    if (workspace.decisionProposal) addIcChild(caseRef, caseId, "pe_ic_decision_proposal", "pe_ic_decision_proposals", workspace.decisionProposal);
    const proof = record(workspace.decisionProof);
    const proofId = idOf(proof); const decisionId = text(proof.decisionId) ?? text(process.finalDecisionId);
    if (proofId && decisionId) addEdge("ic_final_decision", caseRef, peRef("pe_decision", decisionId), sourceRef("@finnor/private-equity", "pe_ic_decision_links", proofId), iso(proof.finalizedAt, asOf));
    for (const artifact of [workspace.artifacts.memo, workspace.artifacts.deck]) {
      const artifactRow = record(artifact); const documentId = text(artifactRow.documentId); const documentVersionId = text(artifactRow.documentVersionId);
      if (!documentId || !documentVersionId) continue;
      const documentObject = coreRef("document", documentId); const versionObject = coreRef("document_version", documentVersionId);
      const documentSource = sourceRef("@finnor/db", "documents", documentId);
      const versionSource = sourceRef("@finnor/db", "document_versions", documentVersionId);
      addNode(createNode({ ref: documentObject, row: artifactRow, source: documentSource, rootRefs, temporal: currentTemporal(), asOf, target: targetFor(documentObject, { root: world.root, documentId }) }));
      addNode(createNode({ ref: versionObject, row: artifactRow, source: versionSource, rootRefs, temporal: immutableTemporal(), asOf, target: targetFor(versionObject, { root: world.root, documentId }) }));
      addEdge("document_version", documentObject, versionObject, versionSource, iso(artifactRow.createdAt, asOf));
    }
  }

  const workRootRefs = new Map<string, PeWorldRootRef[]>();
  const visibleWorkIds = new Set(bundle.works.map(aggregate => idOf(record(aggregate.work))).filter((id): id is string => Boolean(id)));
  for (const link of world.workLinks) {
    const workId = text(link.workId);
    // Link existence must not reveal a private Work ID through an otherwise
    // readable Deal node's workRefs or the workforce/attention graph.
    if (workId && visibleWorkIds.has(workId)) workRootRefs.set(workId, rootRefs);
  }
  for (const aggregate of bundle.works) {
    const work = record(aggregate.work); const workId = idOf(work); if (!workId) continue;
    const scopedRoots = workRootRefs.get(workId) ?? rootRefs;
    const workRef = coreRef("work", workId); const source = sourceRef("@finnor/db", "works", workId);
    addNode(createNode({ ref: workRef, row: work, source, rootRefs: scopedRoots, temporal: currentTemporal(), asOf, target: targetFor(workRef, { root: world.root, workId }) }));
    for (const plan of rows(aggregate.planRevisions)) {
      const planId = idOf(plan); if (!planId) continue;
      const planRef = planningRef("plan_revision", planId); const planSource = sourceRef("@finnor/db", "work_plan_revisions", planId, { revisionId: integer(plan.revision)?.toString() });
      addNode(createNode({ ref: planRef, row: plan, source: planSource, rootRefs: scopedRoots, temporal: immutableTemporal(), asOf, target: targetFor(planRef, { root: world.root, workId }) }));
      addEdge("work_plan_revision", workRef, planRef, planSource, iso(plan.selectedAt, asOf));
      const goalHash = text(plan.goalHash);
      if (goalHash) {
        const goalRef = planningRef("goal", goalHash, planId); const goalSource = sourceRef("@finnor/db", "work_plan_revisions", planId, { fieldPath: "goal_spec" });
        const goalRow: Record<string, unknown> = { ...record(plan.goalSpec), semanticHash: goalHash };
        addNode(createNode({ ref: goalRef, row: goalRow, source: goalSource, rootRefs: scopedRoots, temporal: immutableTemporal(), asOf, label: text(goalRow["objective"]) ?? `Goal ${goalHash.slice(0, 8)}`, target: targetFor(goalRef, { root: world.root, workId, planRevisionId: planId }) }));
        addEdge("plan_revision_goal", planRef, goalRef, goalSource, iso(plan.selectedAt, asOf));
      }
      const graph = record(plan.planGraph);
      for (const [index, nodeRow] of rows(graph.nodes).entries()) {
        const nodeId = idOf(nodeRow); if (!nodeId) continue;
        const nodeRef = planningRef("plan_node", nodeId, planId); const nodeSource = sourceRef("@finnor/db", "work_plan_revisions", planId, { fieldPath: `plan_graph.nodes[${index}]` });
        addNode(createNode({ ref: nodeRef, row: nodeRow, source: nodeSource, rootRefs: scopedRoots, temporal: immutableTemporal(), asOf, target: targetFor(nodeRef, { root: world.root, workId, planRevisionId: planId, planNodeId: nodeId }) }));
        addEdge("plan_revision_node", planRef, nodeRef, nodeSource, iso(plan.selectedAt, asOf));
      }
      for (const [index, edgeRow] of rows(graph.edges).entries()) {
        const from = text(edgeRow.from); const to = text(edgeRow.to); if (!from || !to) continue;
        addEdge("plan_dependency", planningRef("plan_node", from, planId), planningRef("plan_node", to, planId), sourceRef("@finnor/db", "work_plan_revisions", planId, { fieldPath: `plan_graph.edges[${index}]` }), iso(plan.selectedAt, asOf));
      }
      if (plan.completionProof && Object.keys(record(plan.completionProof)).length) {
        const proofRef = planningRef("completion_proof", planId); const proofSource = sourceRef("@finnor/db", "work_plan_revisions", planId, { fieldPath: "completion_proof" });
        addNode(createNode({ ref: proofRef, row: record(plan.completionProof), source: proofSource, rootRefs: scopedRoots, temporal: immutableTemporal(), asOf, state: record(plan.completionProof).verified === true ? "verified" : "unverified", target: targetFor(proofRef, { root: world.root, workId, planRevisionId: planId }) }));
        addEdge("plan_completion_proof", planRef, proofRef, proofSource, iso(plan.completedAt, asOf));
      }
    }
    for (const action of rows(aggregate.actions)) {
      const id = idOf(action); if (!id) continue;
      const ref = coreRef("domain_action", id); const actionSource = sourceRef("@finnor/db", "domain_actions", id);
      addNode(createNode({ ref, row: action, source: actionSource, rootRefs: scopedRoots, temporal: currentTemporal(), asOf, target: targetFor(ref, { root: world.root, workId }) }));
    }
    for (const effect of rows(aggregate.businessEffects)) {
      const id = idOf(effect); const actionId = text(effect.domainActionId); if (!id) continue;
      const ref = coreRef("business_effect", id); const effectSource = sourceRef("@finnor/db", "business_effects", id);
      addNode(createNode({ ref, row: effect, source: effectSource, rootRefs: scopedRoots, temporal: currentTemporal(), asOf, target: targetFor(ref, { root: world.root, workId }) }));
      if (actionId) addEdge("action_effect", coreRef("domain_action", actionId), ref, effectSource, iso(effect.createdAt, asOf));
    }
    for (const receipt of rows(aggregate.receipts)) {
      const id = idOf(receipt); const effectId = text(receipt.businessEffectId); if (!id) continue;
      const ref = coreRef("decision_receipt", id); const receiptSource = sourceRef("@finnor/db", "decision_receipts", id);
      addNode(createNode({ ref, row: receipt, source: receiptSource, rootRefs: scopedRoots, temporal: currentTemporal(), asOf, state: receipt.finalizedAt ? "finalized" : "open", target: targetFor(ref, { root: world.root, workId }) }));
      if (effectId) addEdge("effect_receipt", coreRef("business_effect", effectId), ref, receiptSource, iso(receipt.createdAt, asOf));
    }
  }
  for (const link of world.workLinks) {
    const id = idOf(link); const entityType = text(link.entityType); const entityId = text(link.entityId); const workId = text(link.workId);
    if (!id || !entityType || !entityId || !workId || !visibleWorkIds.has(workId) || !PE_TYPE_SET.has(entityType)) continue;
    const entityRef = peRef(entityType as PeEntityType, entityId); const workRef = coreRef("work", workId); const linkSource = sourceRef("@finnor/db", "work_entity_links", id);
    addEdge("work_entity_link", entityRef, workRef, linkSource, iso(link.createdAt, asOf));
    const entityNode = findNode(entityRef);
    if (entityNode && !entityNode.workRefs.some((item) => item.workId === workId)) entityNode.workRefs.push({ workId, sourceRef: linkSource });
  }
  for (const link of world.decisionEffectLinks) {
    const id = idOf(link); const decisionId = text(link.decisionId); const effectType = text(link.effectType); const effectId = text(link.effectId);
    if (!id || !decisionId || !effectType || !effectId) continue;
    const effectRef = effectType === "work" ? coreRef("work", effectId) : effectType === "domain_action" ? coreRef("domain_action", effectId) : effectType === "decision_receipt" ? coreRef("decision_receipt", effectId) : null;
    if (effectRef) addEdge("decision_effect", peRef("pe_decision", decisionId), effectRef, sourceRef("@finnor/private-equity", "pe_decision_effect_links", id), iso(link.createdAt, asOf));
  }

  if (bundle.workforce) {
    const linkedWorkIds = visibleWorkIds;
    const relevantAssignments = bundle.workforce.assignments.filter((assignment) => linkedWorkIds.has(assignment.workId));
    const relevantAgentIds = new Set(relevantAssignments.map((assignment) => assignment.agentProfileId));
    for (const worker of bundle.workforce.workers.filter((candidate) => relevantAgentIds.has(candidate.id))) {
      const profileRef = workforceRef("agent_profile", worker.id); const profileSource = sourceRef("@finnor/db", "agent_profiles", worker.id);
      addNode(createNode({ ref: profileRef, row: record(worker), source: profileSource, rootRefs, temporal: currentTemporal(), asOf, target: targetFor(profileRef, { root: world.root }) }));
      if (worker.activeRevision) {
        const revisionRef = workforceRef("agent_revision", worker.activeRevision.id); const revisionSource = sourceRef("@finnor/db", "agent_profile_revisions", worker.activeRevision.id, { revisionId: String(worker.activeRevision.revision) });
        addNode(createNode({ ref: revisionRef, row: record(worker.activeRevision), source: revisionSource, rootRefs, temporal: immutableTemporal(), asOf, target: { kind: "agent", agentProfileId: worker.id, agentRevisionId: worker.activeRevision.id } }));
        addEdge("agent_revision", profileRef, revisionRef, revisionSource, worker.activeRevision.createdAt);
      }
    }
    for (const assignment of relevantAssignments) {
      const ref = workforceRef("agent_assignment", assignment.id); const assignmentSource = sourceRef("@finnor/db", "workforce_assignments", assignment.id);
      addNode(createNode({ ref, row: record(assignment), source: assignmentSource, rootRefs: workRootRefs.get(assignment.workId)!, temporal: currentTemporal(), asOf, target: targetFor(ref, { root: world.root, workId: assignment.workId }) }));
      addEdge("assignment_agent", ref, workforceRef("agent_profile", assignment.agentProfileId), assignmentSource, assignment.createdAt);
      addEdge("assignment_work", ref, coreRef("work", assignment.workId), assignmentSource, assignment.createdAt);
      addEdge("assignment_plan_node", ref, planningRef("plan_node", assignment.planNodeId, assignment.planRevisionId), assignmentSource, assignment.createdAt);
      const previousAssignmentId = text(assignment.previousAssignmentId);
      if (previousAssignmentId) addEdge("reassignment_previous", ref, workforceRef("agent_assignment", previousAssignmentId), assignmentSource, assignment.createdAt);
    }
    for (const revision of bundle.workforce.learningRevisions.filter((candidate) => relevantAgentIds.has(candidate.targetAgentProfileId))) {
      const ref = workforceRef("learning_revision", revision.id); const revisionSource = sourceRef("@finnor/db", "learning_revisions", revision.id, { revisionId: String(revision.revision) });
      addNode(createNode({ ref, row: record(revision), source: revisionSource, rootRefs, temporal: immutableTemporal(), asOf, target: { kind: "agent", agentProfileId: revision.targetAgentProfileId } }));
      addEdge("learning_revision_agent", ref, workforceRef("agent_profile", revision.targetAgentProfileId), revisionSource, revision.createdAt);
    }
  }

  if (bundle.attention) for (const item of bundle.attention.items) {
    const exactRoot = item.rootRefs.some((ref) => (
      Boolean(findNode(worldRootObjectRef(ref as PeWorldRootRef)))
    ));
    const linkedWork = workRootRefs.has(item.workId);
    // A tenant-visible Deal attention item is not a disclosure grant for a
    // private Work referenced by that item.
    if (item.workId && !visibleWorkIds.has(item.workId)) continue;
    if (!exactRoot && !linkedWork) continue;
    const persistedSource = attentionPersistedSource(item);
    if (!persistedSource) continue;
    const ref = coreRef("attention", persistedSource.id, item.id);
    addNode(createNode({
      ref,
      row: attentionGraphInput(item),
      source: persistedSource,
      rootRefs: rootRefsFromAttention(item, world.root),
      temporal: currentTemporal("Attention is an authenticated current read projection over canonical sources"),
      asOf,
      label: item.reason,
      state: "needs_attention",
      target: targetFor(ref, { root: world.root, workId: item.workId, attentionId: item.id }),
    }));
  }

  return sortGraph([...nodes.values()], [...edges.values()]);
}

function boundCompanyBrain(bundle: CompanyBrainSourceBundle, graph: CompanyBrainGraph, options: GraphBounds): CompanyBrainProjection {
  return boundCompanyBrainGraph(companyBrainHeader(bundle), graph, options);
}

function companyBrainHeader(bundle: CompanyBrainSourceBundle): CompanyBrainHeader {
  const world = bundle.world;
  return {
    root: world.root,
    ...(world.beliefView ? { beliefView: world.beliefView } : {}),
    asOf: world.stateAt,
    temporal: p1Temporal(world),
    sourceStatus: sourceStatusFor(bundle),
    capitalStructures: capitalStructureProjection(world, world.validAt),
  };
}

function boundCompanyBrainGraph(header: CompanyBrainHeader, graph: CompanyBrainGraph, options: GraphBounds): CompanyBrainProjection {
  const maxNodes = Math.min(DEFAULT_MAX_NODES, Math.max(1, Math.floor(options.maxNodes ?? DEFAULT_MAX_NODES)));
  const maxEdges = Math.min(DEFAULT_MAX_EDGES, Math.max(1, Math.floor(options.maxEdges ?? DEFAULT_MAX_EDGES)));
  const boundedNodes = graph.nodes.slice(0, maxNodes);
  const included = new Set(boundedNodes.map((node) => companyBrainRefKey(node.ref)));
  const eligibleEdges = graph.edges.filter((edge) => included.has(companyBrainRefKey(edge.fromRef)) && included.has(companyBrainRefKey(edge.toRef)));
  const boundedEdges = eligibleEdges.slice(0, maxEdges);
  return {
    ...header,
    nodes: boundedNodes.map(node => node.asOf === GRAPH_CUT_CLOCK ? {
      ...node, asOf: header.asOf,
      facts: node.facts.map(fact => fact.asOf === GRAPH_CUT_CLOCK ? { ...fact, asOf: header.asOf } : fact),
    } : node),
    edges: boundedEdges.map(edge => edge.asOf === GRAPH_CUT_CLOCK ? { ...edge, asOf: header.asOf } : edge),
    bounds: {
      nodes: boundedNodes.length,
      edges: boundedEdges.length,
      truncated: graph.nodes.length > maxNodes || eligibleEdges.length > maxEdges,
      maxNodes,
      maxEdges,
    },
  };
}

async function settledMany<T>(
  owner: string,
  inputs: Array<Promise<T>>,
  statuses: NonNullable<CompanyBrainSourceBundle["sourceStatus"]>,
): Promise<T[]> {
  const results = await Promise.allSettled(inputs);
  const values = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
  const failures = results.length - values.length;
  statuses.push({ owner, status: failures ? "partial" : "complete", ...(failures ? { reason: `${failures} bounded source reads were unavailable` } : {}) });
  return values;
}

async function assembleCompanyBrainSourceBundle(
  ctx: PeMutationContext,
  input: { root: PeWorldRootRef; asOf?: string; validAt?: string; knowledgeAt?: string },
): Promise<CompanyBrainSourceBundle> {
  const world = await loadPrivateEquityWorldState(ctx, input.root,
    input.validAt || input.knowledgeAt
      ? { validAt: input.validAt, knowledgeAt: input.knowledgeAt ?? input.asOf }
      : input.asOf ?? {
        includeCurrentDocumentHeads: true,
        indexedCurrentCandidates: input.root.entityType === "pe_deal" && process.env.FINNOR_COMPANY_BRAIN_REVISION_STORE !== "off",
      });
  const statuses: NonNullable<CompanyBrainSourceBundle["sourceStatus"]> = [{ owner: "P1 Private Equity world", status: world.temporalCompleteness.status === "complete" ? "complete" : "partial", ...(world.temporalCompleteness.reasons.length ? { reason: world.temporalCompleteness.reasons.join("; ") } : {}) }];
  const investmentCaseIds = [...new Set(world.investmentCases.map((row) => text(row.id)).filter((id): id is string => Boolean(id)))].slice(0, 50);
  const historical = input.asOf !== undefined || input.validAt !== undefined || input.knowledgeAt !== undefined;
  let underwriting: CompanyBrainSourceBundle["underwriting"] = [];
  let works: WorkAggregate[] = [];
  let workforce: WorkforceStatusResult | null = null;
  let attention: AttentionQueueResult | null = null;

  if (historical) {
    statuses.push(
      { owner: "P4 underwriting", status: "unsupported", reason: "Current workspace owner has no asOf list contract" },
      { owner: "P6 Work", status: "unsupported", reason: "Work aggregate owner has no historical payload contract" },
      { owner: "P7 workforce", status: "unsupported", reason: "Workforce status is a current projection" },
      { owner: "Attention", status: "unsupported", reason: "Attention is a current projection" },
    );
  } else {
    const underwritingRows = await settledMany("P4 underwriting", investmentCaseIds.map(async (investmentCaseId) => ({ investmentCaseId, workspace: await listUnderwritingWorkspace(ctx, investmentCaseId) })), statuses);
    underwriting = underwritingRows;
    const workIds = [...new Set(world.workLinks.map((row) => text(row.workId)).filter((id): id is string => Boolean(id)))].slice(0, 100);
    // A PE root is not a grant to view another employee's private Work.
    // The generic graph projects initial instructions, plans, receipts and
    // evidence, so fence BEFORE aggregating or adding those graph nodes.
    // Internal service principals retain their existing governed authority
    // contract; authenticated humans use the same active/participant predicate
    // as /api/works, in one bounded SQL read.
    const actorId = ctx.auth.employeeId ?? ctx.auth.userId;
    const employeeRead = Boolean(ctx.auth.employeeId) || !ctx.auth.userId.startsWith("system:");
    const visibleWorkIds = employeeRead
      ? await readableEmployeeWorkIds(ctx.auth.tenantId, workIds, actorId)
      : workIds;
    works = (await settledMany("P6 Work", visibleWorkIds.map((workId) => workAggregate(ctx.auth.tenantId, workId)), statuses)).filter((value): value is WorkAggregate => value !== null);
    const [workforceResult, attentionResult] = await Promise.allSettled([
      workforceStatus(ctx.auth.tenantId, { page: { limit: 100 } }),
      executeAttentionQueueQuery(ctx.auth.tenantId, { intent: "attention_queue", page: { limit: 100 } }, { employeeId: ctx.auth.employeeId, userId: ctx.auth.userId, verticalKey: "private_equity", maxRows: 100 }, new Date(world.stateAt)),
    ]);
    workforce = workforceResult.status === "fulfilled" ? workforceResult.value : null;
    attention = attentionResult.status === "fulfilled" ? attentionResult.value : null;
    statuses.push({ owner: "P7 workforce", status: workforce ? (workforce.status === "partial" ? "partial" : "complete") : "partial", ...(!workforce ? { reason: "Workforce source unavailable" } : {}) });
    statuses.push({ owner: "Attention", status: attention ? (attention.status === "partial" || attention.status === "unavailable" ? "partial" : "complete") : "partial", ...(!attention ? { reason: "Attention source unavailable" } : {}) });
  }

  let ic: CompanyBrainSourceBundle["ic"] = [];
  try {
    const listed = await listIcCases(ctx, { limit: 100 });
    const relevant = listed.cases.filter((row) => investmentCaseIds.includes(String(row.investmentCaseId))).slice(0, 50);
    const icAsOf = input.knowledgeAt ?? input.asOf;
    ic = await settledMany("P5 IC", relevant.map((row) => getIcWorkspace(ctx, { icCaseId: String(row.id), ...(icAsOf ? { asOf: icAsOf } : {}) })), statuses);
  } catch (error) {
    statuses.push({ owner: "P5 IC", status: "partial", reason: "IC source unavailable" });
  }
  return { world, underwriting, ic, works, workforce, attention, sourceStatus: statuses };
}

function graphAuthorizationInputs(bundle: CompanyBrainSourceBundle, graph: CompanyBrainGraph): GraphAuthorizationInputs {
  const world = bundle.world;
  const resources = new Map<string, { type: string; id: string }>();
  const add = (type: string, id: string) => resources.set(`${type}:${id}`, { type, id });
  const addSource = (source: CompanyBrainSourceRef) => add(source.table, source.id);
  const evidence = new Set(world.evidenceSourceIds);
  for (const row of [...world.evidence, ...world.evidenceLinks, ...world.observedEvidence]) {
    const id = text(row.sourceId) ?? text(row.evidenceSourceId);
    if (id) evidence.add(id);
  }
  for (const id of evidence) add("evidence_source", id);
  for (const ref of world.provenance) add(ref.entityType, ref.entityId);
  for (const row of world.documents) if (idOf(row)) add("document", idOf(row)!);
  for (const row of world.sourceCoverage) if (text(row.sourceScopeId)) add("integration_source_scope", String(row.sourceScopeId));
  for (const node of graph.nodes) {
    add(node.ref.type, node.ref.id);
    if (node.inspectionTarget.kind === "document" && node.inspectionTarget.documentVersionId) {
      add("document_version", node.inspectionTarget.documentVersionId);
    }
    for (const source of node.provenanceRefs) addSource(source);
    for (const fact of node.facts) for (const source of fact.sourceRefs) addSource(source);
    for (const work of node.workRefs) addSource(work.sourceRef);
  }
  for (const edge of graph.edges) addSource(edge.sourceRef);
  return {
    resources: [...resources.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, resource]) => resource),
    evidenceSourceIds: [...evidence].sort(),
  };
}

function canMaintainDealDocuments(bundle: CompanyBrainSourceBundle): boolean {
  const world = bundle.world;
  const linkType = "pe_document_link";
  // IC artifacts can share a Document node; generic endpoints can address a
  // DocumentLink itself. Their cross-fragment lifecycle remains canonical.
  return world.root.entityType === "pe_deal" && bundle.ic.length === 0
    && !world.dependencies.some(row => row.blockerType === linkType || row.blockedType === linkType)
    && !world.observedEvidence.some(row => row.canonicalEntityType === linkType)
    && !world.claims.some(row => record(row.subject).type === linkType)
    && !bundle.attention?.items.some(item => item.rootRefs.some(ref => ref.entityType === linkType))
    && ![...world.documentLinks, ...world.evidenceLinks, ...world.workLinks].some(row => row.entityType === linkType);
}

type CanonicalRevision = PeWorldState["provenance"][number];

function canonicalGraphSources(world: PeWorldState) {
  return new Map(world.provenance.flatMap(row => {
    const table = row.entityType === "external_organization" ? "external_organizations"
      : row.entityType === "external_contact" ? "external_contacts"
      : row.entityType === "work_entity_link" ? "work_entity_links" : PE_TABLES[row.entityType as PeEntityType];
    return table ? [[`${table}:${row.entityId}`, row] as const] : [];
  }));
}

function makeGraphPart(
  input: string, graph: CompanyBrainGraph, canonical: ReadonlyMap<string, CanonicalRevision>, pending: [string, string][] = [],
): GraphPart {
  const reverse = new Map<string, Set<string>>();
  const reference = (source: string, derived: string) => {
    const keys = reverse.get(source) ?? new Set<string>();
    keys.add(derived);
    reverse.set(source, keys);
  };
  const referenceSource = (source: CompanyBrainSourceRef, key: string) => {
    const dependency = `source:${source.table}:${source.id}`;
    reference(dependency, key);
    if (source.revisionId) reference(`${dependency}@${source.revisionId}`, key);
    const record = canonical.get(`${source.table}:${source.id}`);
    if (record) {
      reference(`canonical:${record.entityType}:${record.entityId}`, key);
      reference(`canonical:${record.entityType}:${record.entityId}@${record.entityVersion}`, key);
    }
  };
  for (const node of graph.nodes) {
    const key = `node:${companyBrainRefKey(node.ref)}`;
    reference(`canonical:${node.ref.type}:${node.ref.id}`, key);
    for (const source of node.provenanceRefs) referenceSource(source, key);
    for (const fact of node.facts) for (const source of fact.sourceRefs) referenceSource(source, key);
    for (const work of node.workRefs) referenceSource(work.sourceRef, key);
  }
  for (const edge of graph.edges) {
    const key = `edge:${edgeKey(edge)}`;
    referenceSource(edge.sourceRef, key);
    for (const ref of [edge.fromRef, edge.toRef]) reference(`canonical:${ref.type}:${ref.id}`, key);
  }
  for (const [source, key] of pending) reference(source, key);
  return { input, graph, reverse: Object.fromEntries([...reverse].map(([key, values]) => [key, [...values].sort()])) };
}

function baseGraphInput(bundle: CompanyBrainSourceBundle): string {
  const { world, underwriting, works, workforce, attention } = bundle;
  // The compiler uses stateAt exclusively as a presentation timestamp or
  // date fallback. The live owner still resolves validity, freshness, evidence
  // and the belief view at their original clocks for every request.
  const { documents, documentLinks, stateAt, validAt, knowledgeAt, beliefView, provenance, evidenceSourceIds,
    // Semantic activity consumes the event list independently of this graph.
    businessEvents, deal, deals, ...source } = world;
  // The Link owner advances graph revision metadata on its Deal in the same
  // transaction. Its identity and other fields still fence the base graph.
  const dealDependencies = (row: Record<string, unknown>) => {
    const { graphVersion, updatedAt, version, ...rest } = row;
    return rest;
  };
  const baseProvenance = provenance.filter(ref => ref.entityType !== "pe_deal" && ref.entityType !== "pe_document_link");
  return graphFingerprint([source, baseProvenance, deal && dealDependencies(deal), deals.map(dealDependencies), underwriting, works, workforce && {
    workers: workforce.workers, assignments: workforce.assignments, learningRevisions: workforce.learningRevisions,
  }, attention?.items.map(attentionGraphInput)]);
}

function dealDocumentParts(
  bundle: CompanyBrainSourceBundle, base: CompanyBrainGraph, canonical: ReadonlyMap<string, CanonicalRevision>,
  old: ReadonlyMap<string, GraphPart>,
): Map<string, GraphPart> {
  const world = bundle.world;
  const parts = new Map<string, GraphPart>();
  const documentKeys = new Set<string>();
  for (const row of world.documents) {
    const id = idOf(row);
    if (!id) continue;
    const key = `document:${id}`;
    documentKeys.add(key);
    const input = graphFingerprint(row);
    const prior = old.get(key);
    parts.set(key, prior?.input === input ? prior : makeGraphPart(input, { nodes: [documentNode(world.root, row, GRAPH_CUT_CLOCK)!], edges: [] }, canonical));
  }
  const changedMembership = new Set<string>();
  for (const key of documentKeys) if (!old.has(key)) changedMembership.add(`canonical:${key}`);
  for (const key of old.keys()) if (key.startsWith("document:") && !documentKeys.has(key)) changedMembership.add(`canonical:${key}`);

  const nodes = new Set(base.nodes.map(node => companyBrainRefKey(node.ref)));
  const baseNodes = new Set(nodes);
  const warnings = world.epistemicWarnings.map(mapCompanyBrainEpistemicWarning);
  const temporal = p1Temporal(world);
  const visibleWorks = new Set(bundle.works.map(aggregate => idOf(record(aggregate.work))));
  const workRefs = new Map<string, CompanyBrainNode["workRefs"]>();
  const dealRows = new Map(world.deals.flatMap(row => {
    const id = idOf(row);
    return id ? [[id, row] as const] : [];
  }));
  for (const link of world.workLinks) {
    const workId = text(link.workId);
    const dealId = text(link.entityId);
    const id = idOf(link);
    if (link.entityType !== "pe_deal" || !dealId || !id || !workId || !visibleWorks.has(workId)) continue;
    const refs = workRefs.get(dealId) ?? [];
    if (!refs.some(item => item.workId === workId)) refs.push({ workId, sourceRef: sourceRef("@finnor/db", "work_entity_links", id) });
    workRefs.set(dealId, refs);
  }
  for (const row of [...(world.deal ? [world.deal] : []), ...world.deals]) {
    const id = idOf(row);
    if (!id) continue;
    const ref = peRef("pe_deal", id);
    const key = `deal:${id}`;
    if (parts.has(key)) continue;
    nodes.add(companyBrainRefKey(ref));
    const related = dealRows.get(id);
    const input = graphFingerprint([row, related, canonical.get(`pe_deals:${id}`)]);
    const prior = old.get(key);
    if (prior?.input === input) {
      parts.set(key, prior);
      continue;
    }
    const source = sourceRef("@finnor/private-equity", "pe_deals", id);
    const node = createNode({
      ref, row, source: { ...source, revisionId: integer(row.version)?.toString() },
      rootRefs: [world.root], temporal, asOf: GRAPH_CUT_CLOCK, target: targetFor(ref, { root: world.root }),
      warnings: warnings.filter(warning => warning.propositionId.includes(`:pe_deal:${id}:`)), workRefs: workRefs.get(id),
    });
    const edges: CompanyBrainEdge[] = [];
    // As in the canonical compiler, relation fields are read from the Deal
    // collection. Its first row may also have supplied the Deal node above.
    if (related) {
      const opportunityId = text(related.opportunityId);
      const companyId = text(related.targetOrganizationId);
      const asOf = iso(related.updatedAt, GRAPH_CUT_CLOCK);
      const opportunity = opportunityId && peRef("pe_opportunity", opportunityId);
      const company = companyId && coreRef("external_organization", companyId);
      if (opportunity && baseNodes.has(companyBrainRefKey(opportunity))) {
        edges.push(createCompanyBrainEdge({ kind: "opportunity_deal", fromRef: opportunity, toRef: ref, sourceRef: source, asOf }));
      }
      if (company && baseNodes.has(companyBrainRefKey(company))) {
        edges.push(createCompanyBrainEdge({ kind: "deal_company", fromRef: ref, toRef: company, sourceRef: source, asOf }));
      }
    }
    parts.set(key, makeGraphPart(input, { nodes: [node], edges }, canonical));
  }
  for (const row of world.documentLinks) {
    const id = idOf(row);
    if (!id) continue;
    const key = `link:${id}`;
    const prior = old.get(key);
    const input = graphFingerprint([row, canonical.get(`pe_document_links:${id}`)]);
    if (prior?.input === input && !Object.keys(prior.reverse).some(source => changedMembership.has(source))) {
      parts.set(key, prior);
      continue;
    }
    const ref = peRef("pe_document_link", id);
    const source = sourceRef("@finnor/private-equity", "pe_document_links", id);
    const node = createNode({
      ref, row, source: { ...source, revisionId: integer(row.version)?.toString() },
      rootRefs: [world.root], temporal, asOf: GRAPH_CUT_CLOCK, target: targetFor(ref, { root: world.root }),
      warnings: warnings.filter(warning => warning.propositionId.includes(`:pe_document_link:${id}:`)),
    });
    const edges: CompanyBrainEdge[] = [];
    const pending: [string, string][] = [];
    const endpoints = documentLinkEndpoints(row);
    const dealId = text(row.dealId);
    if (dealId && nodes.has(companyBrainRefKey(peRef("pe_deal", dealId)))) {
      edges.push(createCompanyBrainEdge({ kind: "deal_child", fromRef: peRef("pe_deal", dealId), toRef: ref, sourceRef: source, asOf: iso(row.updatedAt ?? row.createdAt, GRAPH_CUT_CLOCK) }));
    }
    if (endpoints) {
      const edge = createCompanyBrainEdge({ kind: "document_link", fromRef: endpoints.from, toRef: endpoints.to, sourceRef: source, asOf: iso(row.createdAt, GRAPH_CUT_CLOCK) });
      if (nodes.has(companyBrainRefKey(endpoints.from)) && documentKeys.has(`document:${endpoints.to.id}`)) edges.push(edge);
      else pending.push([`canonical:document:${endpoints.to.id}`, `edge:${edgeKey(edge)}`]);
    }
    parts.set(key, makeGraphPart(input, { nodes: [node], edges }, canonical, pending));
  }
  return parts;
}

function combineGraphParts(parts: ReadonlyMap<string, GraphPart>): CompanyBrainGraph {
  const nodes: CompanyBrainNode[] = [];
  const edges: CompanyBrainEdge[] = [];
  for (const part of parts.values()) {
    for (const node of part.graph.nodes) nodes.push(node);
    for (const edge of part.graph.edges) edges.push(edge);
  }
  return sortGraph(nodes, edges);
}

function maintainDealDocuments(bundle: CompanyBrainSourceBundle, previous: ReadonlyMap<string, GraphPart> | undefined) {
  const input = baseGraphInput(bundle);
  const canonicalSources = canonicalGraphSources(bundle.world);
  const priorBase = previous?.get("base");
  if (previous && priorBase?.input === input) {
    const parts = dealDocumentParts(bundle, priorBase.graph, canonicalSources, previous);
    parts.set("base", priorBase);
    const reused = parts.size === previous.size && [...parts].every(([key, part]) => previous.get(key) === part);
    return { path: reused ? "reused" as const : "incremental" as const, parts, graph: combineGraphParts(parts) };
  }

  // Independently verify the decomposition every time the rest of the input
  // changes, including compiler misses or unsupported cross-fragment edges.
  const canonical = buildCompanyBrainGraph(bundle, GRAPH_CUT_CLOCK);
  const base = {
    nodes: canonical.nodes.filter(node => node.ref.type !== "document" && node.ref.type !== "pe_document_link" && node.ref.type !== "pe_deal"),
    edges: canonical.edges.filter(edge => edge.sourceRef.table !== "pe_document_links" && edge.sourceRef.table !== "pe_deals"),
  };
  if (base.edges.some(edge => [edge.fromRef, edge.toRef].some(ref => ref.type === "document" || ref.type === "pe_document_link"))) {
    throw new Error("Unverified cross-fragment Company Brain dependency");
  }
  const parts = dealDocumentParts(bundle, base, canonicalSources, new Map());
  parts.set("base", makeGraphPart(input, base, canonicalSources));
  if (graphFingerprint(canonical) !== graphFingerprint(combineGraphParts(parts))) {
    throw new Error("Company Brain fragments disagree with canonical projection");
  }
  return { path: "seed" as const, parts, graph: canonical };
}

async function authorizeCompanyBrainSources(
  ctx: PeMutationContext, root: PeWorldRootRef, bundle: CompanyBrainSourceBundle, authorization: GraphAuthorizationInputs,
) {
  await peTransaction(ctx, async (db, client) => {
    const current = await authorizeBeliefResources(ctx, [
      { type: "tenant", id: ctx.auth.tenantId }, { type: root.entityType, id: root.entityId }, ...authorization.resources,
    ], client);
    await authorizeBeliefSourceScopes(ctx, root, authorization.evidenceSourceIds, client);
    const workIds = authorization.resources.filter(resource => resource.type === "work").map(resource => resource.id);
    const employee = ctx.auth.employeeId ?? ctx.auth.userId;
    const currentWorkIds = ctx.auth.employeeId || !ctx.auth.userId.startsWith("system:")
      ? await readableEmployeeWorkIds(ctx.auth.tenantId, workIds, employee, db) : workIds;
    if (current.revision !== bundle.world.beliefView?.rights.revision || currentWorkIds.length !== workIds.length) {
      throw new PeDomainError("PE_ENTITY_NOT_FOUND", "PE world root was not found in the authenticated tenant");
    }
  }, { readOnly: true });
}

export async function loadCompanyBrainSourceBundle(
  ctx: PeMutationContext,
  input: { root: PeWorldRootRef; asOf?: string; validAt?: string; knowledgeAt?: string },
): Promise<CompanyBrainSourceBundle> {
  const bundle = await assembleCompanyBrainSourceBundle(ctx, input);
  await authorizeCompanyBrainSources(ctx, input.root, bundle, graphAuthorizationInputs(bundle, buildCompanyBrainGraph(bundle)));
  return bundle;
}

function currentDealSeed(
  bundle: CompanyBrainSourceBundle, graph: CompanyBrainGraph, authorization: GraphAuthorizationInputs,
): CurrentDealSeed | undefined {
  const { world, attention } = bundle;
  const belief = world.beliefView;
  if (!belief || belief.coverage.truncated || world.claims.length || world.sourceCoverage.length || authorization.evidenceSourceIds.length
    || world.investmentCases.length || world.evidence.length || bundle.underwriting.length
    || !attention || attention.status !== "ok" || attention.truncated || !attention.page.totalCountExact
    || world.temporalCompleteness.unavailableEntityTypes.length
    || world.temporalCompleteness.reasons.some(reason => ![
      "EMPLOYEE_PRIVATE_WORK_LINKS_OMITTED",
      "Core Document metadata has no temporal version; historical payload is an explicitly marked current projection",
    ].includes(reason))
    || bundle.sourceStatus?.some(source => source.owner !== "P1 Private Equity world" && source.status !== "complete")) return;
  const documentIds = world.documents.flatMap(document => typeof document.id === "string" && typeof document.currentVersionId === "string" ? [document.id] : []);
  if (!documentIds.length || documentIds.length !== world.documents.length) return;
  return {
    body: { header: companyBrainHeader(bundle), graph, documents: world.documents },
    documentIds,
    workIds: authorization.resources.filter(resource => resource.type === "work").map(resource => resource.id),
    rightsRevision: belief.rights.revision,
    claimRevisionIds: belief.claims.map(claim => claim.ownerRef.revisionId),
  };
}

function renderCurrentDealCut(
  cut: CurrentDealRead, options: GraphBounds, includeBeliefView: boolean,
): CompanyBrainProjection {
  const { graph, header, documents } = cut.body;
  const headById = new Map(cut.heads.map(row => [row.id, row]));
  const replacements = new Map<string, CompanyBrainNode>();
  for (const document of documents) {
    const id = String(document.id);
    const head = headById.get(id)!;
    if (head.currentVersionId !== document.currentVersionId || head.currentContentHash !== document.currentContentHash) {
      replacements.set(id, documentNode(header.root, { ...document, ...head }, GRAPH_CUT_CLOCK)!);
    }
  }
  const view = header.beliefView!;
  const beliefView = !includeBeliefView ? undefined : cut.beliefClock?.(cut.asOf) ?? createBeliefView({
    tenantId: view.tenantId, principalId: view.principalId, root: view.root, validAt: cut.asOf, knowledgeAt: cut.asOf,
    rightsRevision: view.rights.revision, rightsEvaluatedAt: cut.asOf, claims: view.claims, coverage: view.coverage,
    sourceCuts: view.sourceCuts.map(source => ({ ...source, knownThrough: cut.asOf })),
    dependencyRefs: view.experience.event.dependencyRefs,
  });
  return boundCompanyBrainGraph({
    ...header, asOf: cut.asOf, beliefView,
    capitalStructures: header.capitalStructures.map(structure => ({ ...structure, asOf: cut.asOf })),
  }, {
    nodes: graph.nodes.map(node => node.type === "document" ? replacements.get(node.ref.id) ?? node : node), edges: graph.edges,
  }, options);
}

export async function loadCompanyBrainProjection(
  ctx: PeMutationContext,
  input: { root: PeWorldRootRef; asOf?: string; validAt?: string; knowledgeAt?: string; maxNodes?: number; maxEdges?: number },
  options?: { preparedCut?: CurrentDealRead | null; graphOnly?: boolean },
): Promise<CompanyBrainProjection> {
  const currentDeal = input.root.entityType === "pe_deal"
    && input.asOf === undefined && input.validAt === undefined && input.knowledgeAt === undefined;
  if (currentDeal && canUseCurrentDealCut(ctx)) {
    const cut = options?.preparedCut === undefined ? await readCurrentDealCut(ctx, input.root) : options.preparedCut;
    if (cut) return renderCurrentDealCut(cut, input, !options?.graphOnly);
  }
  const snapshot = currentDeal ? await observeCompanyBrainSnapshot(ctx) : null;
  const bundle = await assembleCompanyBrainSourceBundle(ctx, input);
  const maintained = snapshot && canMaintainDealDocuments(bundle) ? await maintainCompanyBrainRevision(ctx, input.root, {
    snapshot, validAt: bundle.world.validAt, knowledgeAt: bundle.world.knowledgeAt,
  }, previous => {
    const { path, parts, graph } = maintainDealDocuments(bundle, previous?.parts);
    const authorization = graphAuthorizationInputs(bundle, graph);
    return { path, graph, revision: { parts, authorization }, currentDeal: canUseCurrentDealCut(ctx) ? currentDealSeed(bundle, graph, authorization) : undefined };
  }) : null;
  const graph = maintained?.graph ?? buildCompanyBrainGraph(bundle);
  await authorizeCompanyBrainSources(ctx, input.root, bundle, maintained?.authorization ?? graphAuthorizationInputs(bundle, graph));
  return boundCompanyBrain(bundle, graph, input);
}

export async function listCompanyBrainRoots(
  ctx: PeMutationContext,
  input: { query?: string; limit?: number } = {},
): Promise<CompanyBrainSearchResult[]> {
  const authorization = await authorizeBeliefResources(ctx, [{ type: "tenant", id: ctx.auth.tenantId }]);
  const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(input.limit ?? 50)));
  const query = input.query?.trim() ?? "";
  const rows = await peTransaction(ctx, async (_db, client) => {
    const result = await client.query<SqlRow>(
      `SELECT * FROM (
         SELECT 'pe_strategy'::text entity_type,id::text,name label,state,updated_at FROM finnor_os.pe_strategies WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_opportunity'::text entity_type,id::text,name label,state,updated_at FROM finnor_os.pe_opportunities WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_deal'::text entity_type,id::text,name label,status state,updated_at FROM finnor_os.pe_deals WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_fund'::text entity_type,id::text,name label,status state,updated_at FROM finnor_os.pe_funds WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_vehicle'::text entity_type,id::text,name label,status state,updated_at FROM finnor_os.pe_vehicles WHERE tenant_id=$1
         UNION ALL
         SELECT 'external_organization'::text entity_type,id::text,name label,CASE WHEN active THEN 'active' ELSE 'inactive' END state,updated_at FROM finnor_os.external_organizations WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_portfolio_holding'::text entity_type,h.id::text,o.name||' holding' label,h.holding_status state,h.updated_at
           FROM finnor_os.pe_portfolio_holdings h JOIN finnor_os.external_organizations o ON o.tenant_id=h.tenant_id AND o.id=h.company_id WHERE h.tenant_id=$1
       ) roots
       WHERE ($2='' OR roots.id ILIKE '%'||$2||'%' OR roots.label ILIKE '%'||$2||'%')
       ORDER BY roots.updated_at DESC,roots.entity_type,roots.id LIMIT $3`,
      [ctx.auth.tenantId, query, limit],
    );
    return result.rows;
  }, { readOnly: true });
  // Release the data transaction before the authority owner uses the same pool.
  // Hosted callers have a one-connection budget; nested transactions cannot run.
  let permitted: SqlRow[];
  try {
    await authorizeBeliefResources(ctx, [
      { type: "tenant", id: ctx.auth.tenantId },
      ...rows.map(raw => ({ type: String(raw.entity_type), id: String(raw.id) })),
    ]);
    permitted = rows;
  } catch (error) {
    if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error;
    permitted = [];
    for (const raw of rows) {
      try { await authorizeBeliefResources(ctx, [{ type: String(raw.entity_type), id: String(raw.id) }, { type: "tenant", id: ctx.auth.tenantId }]); permitted.push(raw); }
      catch (denied) { if (!(denied instanceof PeDomainError) || denied.code !== "PE_ENTITY_NOT_FOUND") throw denied; }
    }
  }
  const current = await authorizeBeliefResources(ctx, [
    { type: "tenant", id: ctx.auth.tenantId },
    ...permitted.map(raw => ({ type: String(raw.entity_type), id: String(raw.id) })),
  ]);
  if (current.revision !== authorization.revision) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "PE world root was not found in the authenticated tenant");
  return permitted.map((raw) => {
    const row = shapePeRow(raw);
    const root = { entityType: String(row.entityType) as PeWorldRootRef["entityType"], entityId: String(row.id) };
    const ref = worldRootObjectRef(root);
    return { ref, label: String(row.label), state: text(row.state), rootRefs: [root], inspectionTarget: { kind: "pe_context" as const, root, objectRef: ref } };
  });
}

export function searchCompanyBrainProjection(
  projection: CompanyBrainProjection,
  query: string,
  limit = 50,
): CompanyBrainSearchResult[] {
  const normalized = query.trim().toLocaleLowerCase();
  const bounded = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(limit)));
  return projection.nodes
    .filter((node) => !normalized || node.ref.id.toLocaleLowerCase().includes(normalized) || node.label.toLocaleLowerCase().includes(normalized) || node.type.toLocaleLowerCase().includes(normalized))
    .sort((left, right) => {
      const leftExact = left.ref.id.toLocaleLowerCase() === normalized || left.label.toLocaleLowerCase() === normalized ? 0 : 1;
      const rightExact = right.ref.id.toLocaleLowerCase() === normalized || right.label.toLocaleLowerCase() === normalized ? 0 : 1;
      return leftExact - rightExact || left.label.localeCompare(right.label) || companyBrainRefKey(left.ref).localeCompare(companyBrainRefKey(right.ref));
    })
    .slice(0, bounded)
    .map((node) => ({ ref: node.ref, label: node.label, state: node.state, rootRefs: node.rootRefs, inspectionTarget: node.inspectionTarget }));
}

export function companyBrainObject(projection: CompanyBrainProjection, ref: CompanyBrainObjectRef): CompanyBrainNode | null {
  return projection.nodes.find((node) => companyBrainRefKey(node.ref) === companyBrainRefKey(ref)) ?? null;
}

export function resolvePeOperatingContext(
  projection: CompanyBrainProjection | null,
  input: PeOperatingContext,
): PeOperatingContext {
  if (!input.root) {
    if (projection || input.selectedObject || input.workId) throw new PeDomainError("PE_BRAIN_INVALID_CONTEXT", "A selected object or Work requires a canonical PE root");
    return { root: null, selectedObject: null, workId: null };
  }
  if (!projection || projection.root.entityType !== input.root.entityType || projection.root.entityId !== input.root.entityId) {
    throw new PeDomainError("PE_BRAIN_INVALID_CONTEXT", "Operating context root does not match its authenticated projection");
  }
  if (input.selectedObject && !companyBrainObject(projection, input.selectedObject)) {
    throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Selected object is not related to the authenticated PE root");
  }
  if (input.workId && !companyBrainObject(projection, { namespace: "core", owner: "@finnor/db", type: "work", id: input.workId })) {
    throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Work is not linked to the authenticated PE root");
  }
  return { root: input.root, selectedObject: input.selectedObject, workId: input.workId };
}

export function traverseCompanyBrain(
  projection: CompanyBrainProjection,
  ref: CompanyBrainObjectRef,
  input: { depth?: number; limit?: number; direction?: "outbound" | "inbound" | "both" } = {},
): CompanyBrainTraverseResult {
  const depth = Math.min(MAX_TRAVERSE_DEPTH, Math.max(0, Math.floor(input.depth ?? 1)));
  const limit = Math.min(MAX_TRAVERSE_ROWS, Math.max(1, Math.floor(input.limit ?? 100)));
  const direction = input.direction ?? "both";
  const root = companyBrainObject(projection, ref);
  if (!root) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Company Brain object was not found in the authenticated root projection");
  const visited = new Set([companyBrainRefKey(ref)]);
  let frontier = [ref];
  const selectedEdges = new Map<string, CompanyBrainEdge>();
  for (let level = 0; level < depth && frontier.length; level += 1) {
    const frontierKeys = new Set(frontier.map(companyBrainRefKey));
    const next: CompanyBrainObjectRef[] = [];
    for (const edge of projection.edges) {
      const from = companyBrainRefKey(edge.fromRef); const to = companyBrainRefKey(edge.toRef);
      const followsOut = direction !== "inbound" && frontierKeys.has(from);
      const followsIn = direction !== "outbound" && frontierKeys.has(to);
      if (!followsOut && !followsIn) continue;
      selectedEdges.set(`${edge.relationship}:${from}:${to}:${edge.sourceRef.id}`, edge);
      const candidate = followsOut ? edge.toRef : edge.fromRef;
      const key = companyBrainRefKey(candidate);
      if (!visited.has(key)) { visited.add(key); next.push(candidate); }
    }
    frontier = next;
  }
  const allNodes = projection.nodes.filter((node) => visited.has(companyBrainRefKey(node.ref)));
  const total = allNodes.length;
  const boundedNodes = allNodes.slice(0, limit);
  const included = new Set(boundedNodes.map((node) => companyBrainRefKey(node.ref)));
  const boundedEdges = [...selectedEdges.values()].filter((edge) => included.has(companyBrainRefKey(edge.fromRef)) && included.has(companyBrainRefKey(edge.toRef))).slice(0, limit);
  return { rootRef: ref, depth, nodes: boundedNodes, edges: boundedEdges, page: { limit, returned: boundedNodes.length, total, truncated: total > limit } };
}

export function companyBrainProvenance(projection: CompanyBrainProjection, ref: CompanyBrainObjectRef): { node: CompanyBrainNode; sourceRefs: CompanyBrainSourceRef[]; evidenceNodes: CompanyBrainNode[]; edges: CompanyBrainEdge[] } {
  const node = companyBrainObject(projection, ref);
  if (!node) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Company Brain object was not found in the authenticated root projection");
  const touching = projection.edges.filter((edge) => companyBrainRefKey(edge.fromRef) === companyBrainRefKey(ref) || companyBrainRefKey(edge.toRef) === companyBrainRefKey(ref));
  const evidenceKeys = new Set(touching.filter((edge) => ["evidence_link", "document_link", "ic_source_link", "source_observation_evidence"].includes(edge.relationship)).flatMap((edge) => [companyBrainRefKey(edge.fromRef), companyBrainRefKey(edge.toRef)]));
  return { node, sourceRefs: [...new Map([...node.provenanceRefs, ...node.facts.flatMap((fact) => fact.sourceRefs), ...touching.map((edge) => edge.sourceRef)].map((source) => [`${source.owner}:${source.table}:${source.id}:${source.fieldPath ?? ""}`, source])).values()], evidenceNodes: projection.nodes.filter((candidate) => evidenceKeys.has(companyBrainRefKey(candidate.ref))), edges: touching };
}

function lineage(
  projection: CompanyBrainProjection,
  ref: CompanyBrainObjectRef,
  allowed: Set<CompanyBrainEdge["relationship"]>,
): CompanyBrainTraverseResult {
  const scoped = { ...projection, edges: projection.edges.filter((edge) => allowed.has(edge.relationship)) };
  return traverseCompanyBrain(scoped, ref, { depth: 4, limit: 250, direction: "both" });
}

export function companyBrainEvidenceLineage(projection: CompanyBrainProjection, ref: CompanyBrainObjectRef): CompanyBrainTraverseResult {
  return lineage(projection, ref, new Set(["document_link", "document_version", "evidence_link", "evidence_version", "source_observation_evidence", "source_observation_object", "investment_case_assumption", "investment_case_thesis", "underwriting_model", "underwriting_model_version", "underwriting_run", "ic_source_link", "ic_final_decision", "decision_effect", "action_effect", "effect_receipt", "plan_completion_proof"]));
}

export function companyBrainDecisionLineage(projection: CompanyBrainProjection, ref: CompanyBrainObjectRef): CompanyBrainTraverseResult {
  return lineage(projection, ref, new Set(["evidence_link", "ic_source_link", "investment_case_assumption", "investment_case_decision", "underwriting_run", "ic_case_investment_case", "ic_case_child", "ic_final_decision", "decision_effect", "work_entity_link", "work_plan_revision", "plan_revision_node", "action_effect", "effect_receipt", "plan_completion_proof"]));
}

export async function companyBrainHistory(
  ctx: PeMutationContext,
  input: { root: PeWorldRootRef; ref: CompanyBrainObjectRef; limit?: number },
): Promise<{ support: CompanyBrainTemporalTruth["support"]; entries: CompanyBrainHistoryEntry[] }> {
  const projection = await loadCompanyBrainProjection(ctx, { root: input.root });
  const node = companyBrainObject(projection, input.ref);
  if (!node) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Company Brain history object was not found in the authenticated root projection");
  if (input.ref.namespace !== "private_equity") return { support: node.temporal.support, entries: [] };
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50)));
  return peTransaction(ctx, async (_db, client) => {
    const result = await client.query<{
      id: string; entity_version: number; recorded_at: Date; observed_at: Date | null; snapshot_hash: string; previous_version_id: string | null;
    }>(
      `SELECT id::text,entity_version,recorded_at,observed_at,snapshot_hash,previous_version_id::text
         FROM finnor_os.canonical_entity_versions
        WHERE tenant_id=$1 AND entity_type=$2 AND entity_id=$3
        ORDER BY recorded_at DESC,entity_version DESC LIMIT $4`,
      [ctx.auth.tenantId, input.ref.type, input.ref.id, limit],
    );
    return {
      support: "canonical_history" as const,
      entries: result.rows.map((row) => ({
        ref: input.ref,
        version: row.entity_version,
        recordedAt: row.recorded_at.toISOString(),
        observedAt: row.observed_at?.toISOString() ?? null,
        snapshotHash: row.snapshot_hash,
        previousVersionId: row.previous_version_id,
        sourceRef: sourceRef("@finnor/private-equity", "canonical_entity_versions", row.id, { revisionId: String(row.entity_version) }),
      })),
    };
  }, { readOnly: true });
}

export async function searchCompanyBrain(
  ctx: PeMutationContext,
  input: { query: string; root?: PeWorldRootRef; limit?: number },
): Promise<CompanyBrainSearchResult[]> {
  if (input.root) return searchCompanyBrainProjection(await loadCompanyBrainProjection(ctx, { root: input.root }), input.query, input.limit);
  const roots = await listCompanyBrainRoots(ctx, { query: input.query, limit: Math.min(input.limit ?? 50, MAX_SEARCH_ROOTS) });
  if (input.query.trim() || roots.length === 0) return roots.slice(0, input.limit ?? 50);
  return roots.slice(0, input.limit ?? 50);
}
