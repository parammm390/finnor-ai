import { closingRiskIds, orderedClosingRisks } from "@finnor/shared-types/src/closing-review";
import { parseDealTurn } from "@finnor/shared-types/src/deal-turn";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  beginWorkQueryExecution,
  finishWorkQueryExecution,
  withTenantTransaction,
  type WorkQueryIntent,
} from "@finnor/db";
import type { OperationalQueryOptions } from "@finnor/read-models";
import {
  OPERATIONAL_QUERY_VERSION,
  PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS,
  type CanonicalOperationalQueryRequest,
  type ClosingReadinessResult,
  type CriticalDependenciesResult,
  type DealContextResult,
  type DealWorkstreamsResult,
  type OpenDealRisksResult,
  type OpenFindingsResult,
  type OpenRequestsResult,
  type PeWorldStateResult,
  type OperationalQueryExecutionRef,
  type OperationalQueryPageInfo,
  type OperationalQueryResultFor,
  type PrivateEquityOperationalQueryIntent,
  type PrivateEquityEpistemicWarning,
  type PartyRef,
} from "@finnor/shared-types";
import { buildPrivateEquityEpistemicSnapshot } from "./epistemic";
import { loadDealOperationalSnapshot, peClientTransaction, shapePeRow } from "./repository";
import { loadPrivateEquityWorldState } from "./world-state";
import { loadSemanticActivity } from "./semantic-activity";
import { loadTemporalBasisComparison } from "./temporal-basis";
import { isPositiveDependencyResolution, isRequestOverdue } from "./state-machines";
import { loadPrivateEquityAssertions } from "./source-mapping";
import { PeDomainError, type DealOperationalGraph, type PeMutationContext } from "./types";
import { readVerifiedClosing } from "./closing/store";

async function closingProjection(ctx: PeMutationContext, dealId: string) {
  try {
    return await readVerifiedClosing(ctx, dealId);
  } catch (error) {
    if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error;
    // Existing tenant-scoped graph queries do not confer V3 evidence rights.
    // Return no programme, digest or proof when that independent scope is absent.
    return { status: "UNAVAILABLE" as const, specDigest: null, programme: null,
      reasons: ["AUTHENTICATED_CLOSING_SCOPE_REQUIRED"] };
  }
}

export type PrivateEquityOperationalQueryRequest = Extract<CanonicalOperationalQueryRequest, { intent: PrivateEquityOperationalQueryIntent }>;
type DealScopedPrivateEquityOperationalQueryRequest = Exclude<PrivateEquityOperationalQueryRequest, { intent: "pe_world_state" }>;
export type PrivateEquityOperationalQueryResult =
  | PeWorldStateResult
  | DealContextResult
  | DealWorkstreamsResult
  | OpenRequestsResult
  | OpenFindingsResult
  | OpenDealRisksResult
  | CriticalDependenciesResult
  | ClosingReadinessResult;

const PE_INTENTS = new Set<string>(PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS);
const MAX_ROWS = 100;
const DEFAULT_ROWS = 50;
const MAX_DEPENDENCY_DEPTH = 16;

interface PageCursor {
  v: 1 | 2;
  intent: PrivateEquityOperationalQueryIntent;
  dealId: string;
  graphVersion: number;
  offset: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function pick(row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.flatMap((field) => row[field] === undefined ? [] : [[field, row[field]]]));
}

const DEAL_FIELDS = [
  "id", "name", "codeName", "status", "targetOrganizationId", "dealLeadEmployeeId", "signedLoiAt",
  "targetClosingAt", "version", "graphVersion", "createdAt", "updatedAt",
  "actualCloseAt", "closeAuthorityDecisionId", "closeDecisionReceiptId",
] as const;
const WORKSTREAM_FIELDS = [
  "id", "dealId", "kind", "name", "state", "ownerPartyType", "ownerPartyId", "targetAt", "dueAt",
  "requiredForClose", "requiredForWorkstreamCompletion", "createdAt", "updatedAt",
] as const;
const REQUEST_FIELDS = [
  "id", "dealId", "workstreamId", "requestText", "requestedFromDealPartyId", "ownerPartyType", "ownerPartyId",
  "dueAt", "state", "requiresAcceptedDeliverable", "createdAt", "updatedAt",
] as const;
const FINDING_FIELDS = [
  "id", "dealId", "workstreamId", "relatedRequestId", "statement", "severity", "materiality", "ownerPartyType",
  "ownerPartyId", "state", "createdAt", "updatedAt",
] as const;
const RISK_FIELDS = [
  "id", "dealId", "workstreamId", "statement", "severity", "ownerPartyType", "ownerPartyId", "response", "state",
  "createdAt", "updatedAt",
] as const;

function resultPage(limit: number, returned: number, total: number, offset: number, cursor: string | null): OperationalQueryPageInfo {
  const hasMore = offset + returned < total;
  return {
    limit,
    returned,
    totalCount: total,
    totalCountExact: true,
    hasMore,
    nextCursor: hasMore ? cursor : null,
    truncated: hasMore,
  };
}

// Only restart pagination when the order of the underlying list changed.
function cursorVersion(intent: PageCursor["intent"]) {
  return intent === "open_requests" || intent === "open_findings" || intent === "open_deal_risks" ? 2 : 1;
}

function encodeCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined, request: DealScopedPrivateEquityOperationalQueryRequest, graphVersion: number): number {
  if (!value) return 0;
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as PageCursor;
    if (decoded.v !== cursorVersion(request.intent) || decoded.intent !== request.intent || decoded.dealId !== request.dealId
        || decoded.graphVersion !== graphVersion || !Number.isInteger(decoded.offset) || decoded.offset < 0) {
      throw new Error("mismatch");
    }
    return decoded.offset;
  } catch {
    throw new Error("Invalid or stale PE operational query cursor");
  }
}

function pageRows<T>(rows: T[], request: DealScopedPrivateEquityOperationalQueryRequest, graphVersion: number, options: OperationalQueryOptions): {
  rows: T[];
  page: OperationalQueryPageInfo;
} {
  const requested = request.page?.limit ?? DEFAULT_ROWS;
  if (!Number.isFinite(requested) || requested <= 0) throw new Error("Operational query page limit must be positive");
  const callerCap = options.maxRows === undefined ? MAX_ROWS : Math.max(1, Math.min(MAX_ROWS, Math.floor(options.maxRows)));
  const limit = Math.min(callerCap, Math.floor(requested));
  const offset = decodeCursor(request.page?.cursor, request, graphVersion);
  const selected = rows.slice(offset, offset + limit);
  const nextCursor = encodeCursor({ v: cursorVersion(request.intent), intent: request.intent, dealId: request.dealId, graphVersion, offset: offset + selected.length });
  return { rows: selected, page: resultPage(limit, selected.length, rows.length, offset, nextCursor) };
}

function base<I extends PrivateEquityOperationalQueryIntent>(intent: I, tables: string[], asOf: string, page: OperationalQueryPageInfo) {
  const source = { kind: "canonical_postgres" as const, tables: [...new Set(tables)].sort() };
  return {
    kind: "operational_query_result" as const,
    status: "ok" as const,
    data: {},
    version: OPERATIONAL_QUERY_VERSION,
    intent,
    source,
    asOf,
    count: page.returned,
    truncated: page.truncated,
    page,
    meta: { version: OPERATIONAL_QUERY_VERSION, source, asOf },
  };
}

function groupCount(rows: Array<Record<string, unknown>>, field: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = String(row[field] ?? "unknown");
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function authContext(tenantId: string, options: OperationalQueryOptions): PeMutationContext {
  return {
    auth: {
      tenantId,
      userId: options.userId ?? options.employeeId ?? tenantId,
      employeeId: options.employeeId,
      role: "owner",
    },
    provenance: { sourceSystem: "operational_query:private_equity", createdBy: options.userId ?? options.employeeId ?? tenantId },
  };
}

function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

function entityMetadata(graph: DealOperationalGraph): Map<string, { state: string | null; dueAt: string | null; owner?: { partyType: string; partyId: string } }> {
  const metadata = new Map<string, { state: string | null; dueAt: string | null; owner?: { partyType: string; partyId: string } }>();
  const add = (entityType: string, rows: readonly Record<string, unknown>[], dueFields: readonly string[] = []) => {
    for (const row of rows) {
      const owner = typeof row.ownerPartyType === "string" && typeof row.ownerPartyId === "string"
        ? { partyType: row.ownerPartyType, partyId: row.ownerPartyId }
        : undefined;
      const dueAt = dueFields.map((field) => isoOrNull(row[field])).find((value): value is string => value !== null) ?? null;
      metadata.set(`${entityType}:${String(row.id)}`, { state: typeof row.state === "string" ? row.state : null, dueAt, ...(owner ? { owner } : {}) });
    }
  };
  add("pe_workstream", graph.workstreams, ["dueAt", "targetAt"]);
  add("pe_request", graph.requests, ["dueAt"]);
  add("pe_deliverable", graph.deliverables, ["dueAt"]);
  add("pe_finding", graph.findings);
  add("pe_deal_risk", graph.dealRisks);
  add("pe_milestone", graph.milestones, ["targetAt"]);
  add("pe_closing_condition", graph.closingConditions);
  add("pe_closing_item", graph.closingItems);
  return metadata;
}

function dependencyRows(graph: DealOperationalGraph) {
  const metadata = entityMetadata(graph);
  // Only the closing records already covered by this query may supply text.
  // An edge to a different source is not permission to quote that source.
  const closingLabels = new Map<string, string>();
  for (const row of graph.closingConditions) {
    const condition = row.conditionText ?? row.condition;
    if (typeof condition === "string") closingLabels.set("pe_closing_condition:" + row.id, condition.trim().slice(0, 260));
  }
  for (const row of graph.closingItems) {
    const item = row.itemText ?? row.item;
    if (typeof item === "string") closingLabels.set("pe_closing_item:" + row.id, item.trim().slice(0, 260));
  }
  const workByEntity = new Map<string, Array<{ workId: string; entityType: string; entityId: string }>>();
  for (const link of graph.workLinks) {
    const entityType = String(link.entityType);
    const entityId = String(link.entityId);
    const item = { workId: String(link.workId), entityType, entityId };
    const key = `${entityType}:${entityId}`;
    addToGroup(workByEntity, key, item);
  }
  const dependencies = graph.dependencies.map((row) => {
    const blocker = { entityType: String(row.blockerType), entityId: String(row.blockerId) };
    const blocked = { entityType: String(row.blockedType), entityId: String(row.blockedId) };
    const blockerMeta = metadata.get(`${blocker.entityType}:${blocker.entityId}`);
    const blockedMeta = metadata.get(`${blocked.entityType}:${blocked.entityId}`);
    const resolved = Boolean(row.removedAt) || isPositiveDependencyResolution(blocker.entityType, blockerMeta?.state ?? "");
    const ownerRefs = [blockerMeta?.owner, blockedMeta?.owner]
      .filter((owner): owner is { partyType: string; partyId: string } => owner !== undefined
      && ["employee", "team", "location", "external_organization", "external_contact"].includes(owner.partyType))
      .map((owner) => ({ partyType: owner.partyType as PartyRef["partyType"], partyId: owner.partyId }));
    const refs = [...(workByEntity.get(`${blocker.entityType}:${blocker.entityId}`) ?? []), ...(workByEntity.get(`${blocked.entityType}:${blocked.entityId}`) ?? [])];
    const workRefs = [...new Map(refs.map(ref => [ref.workId + ":" + ref.entityType + ":" + ref.entityId, ref])).values()].slice(0, MAX_ROWS);
    return {
      dependencyId: String(row.id),
      blocker,
      blocked,
      resolved,
      blockerLabel: closingLabels.get(blocker.entityType + ":" + blocker.entityId) ?? null,
      blockedLabel: closingLabels.get(blocked.entityType + ":" + blocked.entityId) ?? null,
      blockerState: blockerMeta?.state ?? null,
      blockedState: blockedMeta?.state ?? null,
      blockerDueAt: blockerMeta?.dueAt ?? null,
      blockedDueAt: blockedMeta?.dueAt ?? null,
      workRefs,
      ownerRefs,
    };
  });
  return dependencies;
}

type DependencyRows = ReturnType<typeof dependencyRows>;

// Paths need the complete graph, but only rows actually returned need paths.
function withDependencyPaths(all: DependencyRows, selected: DependencyRows): CriticalDependenciesResult["rows"] {
  const outgoing = new Map<string, DependencyRows>();
  for (const edge of all) {
    if (edge.resolved) continue;
    const key = `${edge.blocker.entityType}:${edge.blocker.entityId}`;
    addToGroup(outgoing, key, edge);
  }
  const pathsFrom = (edge: DependencyRows[number]): Array<Array<{ entityType: string; entityId: string }>> => {
    const first = [edge.blocker, edge.blocked];
    const paths: Array<Array<{ entityType: string; entityId: string }>> = [];
    const visit = (path: typeof first, seen: Set<string>): void => {
      const tail = path[path.length - 1]!;
      const key = `${tail.entityType}:${tail.entityId}`;
      if (path.length >= MAX_DEPENDENCY_DEPTH || tail.entityType === "pe_closing_condition" || tail.entityType === "pe_closing_item") {
        paths.push(path);
        return;
      }
      const next = outgoing.get(key)?.filter((candidate) => !seen.has(candidate.dependencyId)) ?? [];
      if (!next.length) {
        paths.push(path);
        return;
      }
      // The result keeps the first MAX_ROWS paths. Stop traversing the
      // graph once they are known, even in a dense or cyclic dependency graph.
      for (const candidate of next) {
        if (paths.length >= MAX_ROWS) break;
        visit([...path, candidate.blocked], new Set(seen).add(candidate.dependencyId));
      }
    };
    visit(first, new Set([edge.dependencyId]));
    return paths;
  };
  return selected.map((row) => ({ ...row, paths: row.resolved ? [] : pathsFrom(row) }));
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, value: T) {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

// Build the join indexes once per authorized snapshot. Preserve ordering,
// repeated links and the distinction between evidence versions and sources.
function linkedRows(graph: DealOperationalGraph, warnings: readonly PrivateEquityEpistemicWarning[]) {
  const evidence = new Map<string, string[]>();
  const riskRefs = new Map<string, string[]>();
  const findingRefs = new Map<string, string[]>();
  const gaps = new Map<string, PrivateEquityEpistemicWarning[]>();
  for (const link of graph.evidenceLinks) {
    if (!link.archivedAt) addToGroup(evidence, link.entityType + ":" + link.entityId, String(link.evidenceVersionId ?? link.evidenceSourceId));
  }
  for (const link of graph.findingRiskLinks) {
    addToGroup(riskRefs, String(link.findingId), String(link.dealRiskId));
    addToGroup(findingRefs, String(link.dealRiskId), String(link.findingId));
  }
  for (const warning of warnings) addToGroup(gaps, warning.propositionId, warning);
  function fields(row: Record<string, unknown>, type: "pe_finding" | "pe_deal_risk") {
    const key = type + ":" + row.id;
    const proposition = "pe:v1:" + graph.deal.id + ":" + key + ":" + type.slice(3) + ".current";
    return { ...pick(row, type === "pe_finding" ? FINDING_FIELDS : RISK_FIELDS),
      id: String(row.id), state: String(row.state), evidenceRefs: (evidence.get(key) ?? []).sort(),
      epistemicWarnings: (gaps.get(proposition) ?? []).slice(0, MAX_ROWS) };
  }
  return {
    findings: (): OpenFindingsResult["rows"] => graph.findings.filter(row => row.state === "open")
      .map(row => ({ ...fields(row, "pe_finding"), riskRefs: (riskRefs.get(String(row.id)) ?? []).sort() })),
    risks: (): OpenDealRisksResult["rows"] => graph.dealRisks.filter(row => ["open", "mitigating"].includes(String(row.state)))
      .map(row => ({ ...fields(row, "pe_deal_risk"), findingRefs: (findingRefs.get(String(row.id)) ?? []).sort() })),
  };
}

function filterRequest(request: PrivateEquityOperationalQueryRequest, graph: DealOperationalGraph, warnings: readonly PrivateEquityEpistemicWarning[] = []): Record<string, unknown>[] {
  if (request.intent === "deal_workstreams") {
    return graph.workstreams.filter((row) => (!request.states?.length || request.states.includes(String(row.state)))
      && (!request.owner || (row.ownerPartyType === request.owner.partyType && row.ownerPartyId === request.owner.partyId)));
  }
  if (request.intent === "open_findings") {
    return linkedRows(graph, warnings).findings().filter((row) => (!request.workstreamId || row.workstreamId === request.workstreamId)
      && (!request.severities?.length || request.severities.includes(row.severity as never)));
  }
  if (request.intent === "open_deal_risks") {
    return linkedRows(graph, warnings).risks().filter((row) => (!request.workstreamId || row.workstreamId === request.workstreamId)
      && (!request.severities?.length || request.severities.includes(row.severity as never)));
  }
  return [];
}

async function targetAndLead(tenantId: string, graph: DealOperationalGraph, options: OperationalQueryOptions) {
  return withTenantTransaction(tenantId, { userId: options.userId, readOnly: true }, async (_db, client) => {
    const result = await client.query<{ target_id: string; target_name: string; lead_id: string; lead_name: string }>(
      `SELECT o.id::text target_id,o.name target_name,u.id::text lead_id,coalesce(u.display_name,u.email) lead_name
         FROM finnor_os.external_organizations o
         JOIN finnor_os.users u ON u.tenant_id=o.tenant_id AND u.id=$3::uuid
        WHERE o.tenant_id=$1 AND o.id=$2::uuid LIMIT 1`,
      [tenantId, graph.deal.targetOrganizationId, graph.deal.dealLeadEmployeeId],
    );
    const row = result.rows[0];
    return row ? { target: { id: row.target_id, name: row.target_name }, lead: { id: row.lead_id, name: row.lead_name } } : { target: null, lead: null };
  });
}

async function runQuery(
  tenantId: string,
  request: PrivateEquityOperationalQueryRequest,
  options: OperationalQueryOptions,
  now: Date,
): Promise<PrivateEquityOperationalQueryResult> {
  const ctx = authContext(tenantId, options);
  if (request.intent === "pe_world_state") {
    if (request.compareWindow && (request.at || request.validAt || request.knowledgeAt)) {
      throw new PeDomainError("PE_INVALID_TEMPORAL_QUERY", "A rolling comparison cannot be combined with an explicit historical instant");
    }
    const world = await loadPrivateEquityWorldState(ctx, request.root,
      request.validAt || request.knowledgeAt
        ? { validAt: request.validAt, knowledgeAt: request.knowledgeAt ?? request.at }
        : request.at);
    const temporalReview: PeWorldStateResult["temporalReview"] = request.compareWindow === "previous_24h"
      ? await (async () => {
        const sinceAt = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
        const [baseline, activity] = await Promise.all([
          loadPrivateEquityWorldState(ctx, request.root, sinceAt),
          loadSemanticActivity(ctx, { root: request.root, limit: 1_000 }),
        ]);
        const inWindow = activity.items.filter((item) => item.occurredAt >= sinceAt && item.occurredAt <= now.toISOString());
        const dealIds = [...new Set([...baseline.deals, ...world.deals, baseline.deal, world.deal].flatMap((row) => typeof row?.id === "string" ? [row.id] : []))];
        const basis = await loadTemporalBasisComparison(ctx, dealIds, sinceAt, now.toISOString());
        return {
          ...basis,
          sinceAt,
          untilAt: now.toISOString(),
          baselineStatus: baseline.temporalCompleteness.status,
          baselineAt: baseline.temporalCompleteness.baselineAt,
          activityTruncated: activity.bounds.truncated || inWindow.length > 100,
          activitySources: activity.sourceStatus,
          changes: inWindow.slice(0, 100).map((item) => ({
            id: item.id, kind: item.kind, occurredAt: item.occurredAt, label: item.change.label,
            subject: { namespace: item.subjectRef.namespace, type: item.subjectRef.type, id: item.subjectRef.id },
            evidenceRefs: item.evidenceRefs.map((ref) => ({ type: ref.type, id: ref.id, ...(ref.hash ? { hash: ref.hash } : {}) })),
            causalRefs: item.causalRefs.map((ref) => ({ relationship: ref.relationship, type: ref.type, id: ref.id,
              sourceRef: { table: ref.sourceRef.table, id: ref.sourceRef.id, ...(ref.sourceRef.fieldPath ? { fieldPath: ref.sourceRef.fieldPath } : {}) } })),
            sourceRefs: item.sourceRefs.map((ref) => ({ owner: ref.owner, table: ref.table, id: ref.id,
              ...(ref.fieldPath ? { fieldPath: ref.fieldPath } : {}) })),
          })),
        };
      })()
      : undefined;
    const page = resultPage(1, 1, 1, 0, null);
    return {
      ...base("pe_world_state", [
        "canonical_entity_versions", "canonical_history_coverage", "pe_strategies", "pe_opportunities",
        "pe_deals", "pe_investment_cases", "pe_theses", "pe_assumptions", "pe_decisions",
        "pe_deal_parties", "pe_workstreams", "pe_requests", "pe_deliverables", "pe_findings",
        "pe_deal_risks", "pe_dependencies", "pe_milestones", "pe_closing_conditions", "pe_closing_items",
        "pe_document_links", "pe_evidence_links", "evidence_source_versions", "business_events",
        "authority_decisions", "decision_receipts", "external_ref_observations",
        "integration_source_scopes", "integration_source_coverage_history",
        "pe_funds", "pe_vehicles", "pe_fund_vehicle_links", "pe_strategy_mandates",
        "pe_portfolio_holdings", "pe_company_hierarchy_relationships", "pe_company_party_roles",
        "pe_securities", "pe_debt_facilities", "pe_debt_facility_lenders", "pe_ownership_interests",
        "pe_metric_series", "pe_metric_observations", "pe_benchmarks", "pe_benchmark_observations",
        "pe_outcomes", "pe_exits", "pe_fact_coverage",
        ...(temporalReview?.changes.flatMap((change) => change.sourceRefs.map((source) => source.table)) ?? []),
        ...(temporalReview ? ["pe_ic_cases", "pe_ic_recommendations", "underwriting_runs"] : []),
      ], world.stateAt, page),
      ...world,
      ...(temporalReview ? { temporalReview } : {}),
      ...(temporalReview && (temporalReview.baselineStatus !== "complete" || temporalReview.activityTruncated || temporalReview.basisCoverage.status !== "complete" || temporalReview.activitySources.some((source) => source.status !== "complete"))
        ? { status: "partial" as const, truncated: temporalReview.activityTruncated }
        : {}),
    };
  }
  if (request.intent === "open_requests") {
    // Keep the graph revision even for an empty result. This query needs no
    // work links, dependency traversal or other deal collections.
    const { rows } = await peClientTransaction(ctx, client => client.query(
      `SELECT d.graph_version, r.id, r.deal_id, r.workstream_id, r.request_text,
              r.requested_from_deal_party_id, r.owner_party_type, r.owner_party_id,
              r.due_at, r.state, r.requires_accepted_deliverable, r.created_at, r.updated_at,
              p.party_type, p.party_id
       FROM finnor_os.pe_deals d
       LEFT JOIN finnor_os.pe_requests r ON r.tenant_id=d.tenant_id AND r.deal_id=d.id
         AND r.state IN ('open','acknowledged')
       LEFT JOIN finnor_os.pe_deal_parties p ON p.tenant_id=r.tenant_id AND p.deal_id=r.deal_id
         AND p.id=r.requested_from_deal_party_id
       WHERE d.tenant_id=$1 AND d.id=$2 ORDER BY r.created_at,r.id`,
      [tenantId, request.dealId],
    ), { readOnly: true, isolation: "repeatable read" });
    if (!rows.length) throw new PeDomainError("PE_DEAL_NOT_FOUND", "Deal was not found in the authenticated tenant");
    const all = rows.flatMap(row => {
      if (!row.id || request.workstreamId && row.workstream_id !== request.workstreamId
        || request.requestedFrom && (row.party_type !== request.requestedFrom.partyType || row.party_id !== request.requestedFrom.partyId)) return [];
      const overdue = isRequestOverdue({ state: row.state, dueAt: row.due_at }, now);
      if (request.dueState !== undefined && request.dueState !== "any" && (request.dueState === "overdue") !== overdue) return [];
      return [{ ...pick(shapePeRow(row), REQUEST_FIELDS), id: String(row.id), state: String(row.state), dueAt: isoOrNull(row.due_at), overdue }];
    });
    const ordered = all.sort((a, b) => Number(b.overdue) - Number(a.overdue) ||
      (a.dueAt && b.dueAt ? a.dueAt.localeCompare(b.dueAt) : Number(!!b.dueAt) - Number(!!a.dueAt)));
    const selected = pageRows(ordered, request, Number(rows[0].graph_version), options);
    return { ...base("open_requests", ["pe_requests", "pe_deal_parties"], now.toISOString(), selected.page), rows: selected.rows };
  }
  const needsEpistemic = request.intent === "deal_context"
    || request.intent === "open_findings"
    || request.intent === "open_deal_risks"
    || request.intent === "closing_readiness";
  const { graph, eligibility } = await loadDealOperationalSnapshot(ctx, request.dealId, now, needsEpistemic);
  const graphVersion = Number(graph.deal.graphVersion);
  const asOf = now.toISOString();
  const epistemic = eligibility
    ? buildPrivateEquityEpistemicSnapshot({
        tenantId,
        principalId: options.employeeId ?? options.userId ?? tenantId,
        dealId: request.dealId,
        graph,
        eligibility,
        assertions: await loadPrivateEquityAssertions(ctx, request.dealId, 200, now),
        asOf,
      })
    : null;

  if (request.intent === "deal_workstreams") {
    const unresolved = new Set(dependencyRows(graph).filter(row => !row.resolved).flatMap((row) => [
      `${row.blocker.entityType}:${row.blocker.entityId}`,
      `${row.blocked.entityType}:${row.blocked.entityId}`,
    ]));
    const all = filterRequest(request, graph).map((row) => ({ ...pick(row, WORKSTREAM_FIELDS), id: String(row.id), state: String(row.state), blocking: unresolved.has(`pe_workstream:${String(row.id)}`) }));
    const selected = pageRows(all, request, graphVersion, options);
    return { ...base("deal_workstreams", ["pe_workstreams", "pe_dependencies"], asOf, selected.page), rows: selected.rows };
  }
  if (request.intent === "open_findings") {
    const all = filterRequest(request, graph, epistemic?.warnings ?? []) as OpenFindingsResult["rows"];
    const selected = pageRows(orderedClosingRisks(all, new Set()), request, graphVersion, options);
    return { ...base("open_findings", ["pe_findings", "pe_evidence_links", "pe_finding_risk_links"], asOf, selected.page), rows: selected.rows, epistemicWarnings: epistemic?.warnings.slice(0, MAX_ROWS) ?? [] };
  }
  if (request.intent === "open_deal_risks") {
    const all = filterRequest(request, graph, epistemic?.warnings ?? []) as OpenDealRisksResult["rows"];
    const selected = pageRows(orderedClosingRisks(all, new Set()), request, graphVersion, options);
    return { ...base("open_deal_risks", ["pe_deal_risks", "pe_evidence_links", "pe_finding_risk_links"], asOf, selected.page), rows: selected.rows, epistemicWarnings: epistemic?.warnings.slice(0, MAX_ROWS) ?? [] };
  }
  if (request.intent === "critical_dependencies") {
    const all = dependencyRows(graph);
    const selected = pageRows(request.includeResolved ? all : all.filter(row => !row.resolved), request, graphVersion, options);
    return { ...base("critical_dependencies", ["pe_dependencies", "pe_closing_conditions", "pe_closing_items"], asOf, selected.page), rows: withDependencyPaths(all, selected.rows) };
  }

  if (!epistemic) throw new Error("PE epistemic snapshot was not prepared for this query");
  if (request.intent === "deal_context") {
    const identity = await targetAndLead(tenantId, graph, options);
    const workRefs = graph.workLinks.slice(0, MAX_ROWS).map((link) => ({ workId: String(link.workId), relationship: String(link.relationship) }));
    const singleton = pageRows([graph.deal], request, graphVersion, options);
    return {
      ...base("deal_context", ["pe_deals", "pe_workstreams", "pe_requests", "pe_findings", "pe_deal_risks", "work_entity_links"], asOf, singleton.page),
      deal: { ...pick(graph.deal, DEAL_FIELDS), targetClosingAt: isoOrNull(graph.deal.targetClosingAt) },
      ...identity,
      counts: {
        workstreams: groupCount(graph.workstreams, "state"),
        requests: groupCount(graph.requests, "state"),
        deliverables: groupCount(graph.deliverables, "state"),
        findings: groupCount(graph.findings, "state"),
        dealRisks: groupCount(graph.dealRisks, "state"),
        closingConditions: groupCount(graph.closingConditions, "state"),
        closingItems: groupCount(graph.closingItems, "state"),
      },
      workRefs,
      epistemicWarnings: epistemic.warnings.slice(0, MAX_ROWS),
    };
  }
  if (!eligibility) throw new Error("Closing readiness requires the canonical eligibility snapshot");
  const dependencies = dependencyRows(graph).filter(row => !row.resolved);
  const linked = linkedRows(graph, epistemic.warnings);
  const blockers = closingRiskIds(eligibility);
  const allRisks = orderedClosingRisks(linked.risks(), blockers);
  const linkedBlockers = new Set(allRisks.filter(row => blockers.has(row.id)).flatMap(row => row.findingRefs));
  const allFindings = orderedClosingRisks(linked.findings(), linkedBlockers);
  const critical = withDependencyPaths(dependencies, dependencies.slice(0, MAX_ROWS));
  const relevantFindings = allFindings.slice(0, MAX_ROWS);
  const relevantDealRisks = allRisks.slice(0, MAX_ROWS);
  const singleton = pageRows([eligibility], request, graphVersion, options);
  return {
    ...base("closing_readiness", [
      "pe_deals", "pe_closing_conditions", "pe_closing_items", "pe_dependencies", "pe_findings",
      "pe_deal_risks", "pe_evidence_links", "evidence_source_versions",
    ], asOf, singleton.page),
    dealId: request.dealId,
    dealName: String(graph.deal.name),
    targetClosingAt: graph.deal.targetClosingAt ? new Date(String(graph.deal.targetClosingAt)).toISOString() : null,
    coverage: {
      conditions: graph.closingConditions.length, items: graph.closingItems.length, dependencies: dependencies.length,
      findings: allFindings.length, risks: allRisks.length, warnings: epistemic.warnings.length,
      limited: [dependencies, allFindings, allRisks, epistemic.warnings, epistemic.decisions, eligibility.blockingConditions,
        eligibility.failedConditions, eligibility.unverifiedClosingItems, eligibility.blockingDependencies,
        eligibility.invalidWaivers, eligibility.integrityErrors].some(group => group.length > MAX_ROWS),
    },
    verifiedClosing: await closingProjection(ctx, request.dealId),
    eligible: eligibility.eligible,
    eligibility: asRecord(eligibility),
    blockingConditions: eligibility.blockingConditions.slice(0, MAX_ROWS).map((row) => ({ ...row })),
    failedConditions: eligibility.failedConditions.slice(0, MAX_ROWS).map((row) => ({ ...row })),
    unverifiedClosingItems: eligibility.unverifiedClosingItems.slice(0, MAX_ROWS).map((row) => ({ ...row })),
    blockingDependencies: eligibility.blockingDependencies.slice(0, MAX_ROWS).map((row) => ({ ...row })),
    invalidWaivers: eligibility.invalidWaivers.slice(0, MAX_ROWS).map((row) => ({ ...row })),
    integrityErrors: eligibility.integrityErrors.slice(0, MAX_ROWS),
    criticalDependencies: critical,
    relevantFindings,
    relevantDealRisks,
    epistemicWarnings: epistemic.warnings.slice(0, MAX_ROWS),
    decisionReadiness: epistemic.decisions.slice(0, MAX_ROWS),
    queryTrace: ["closing_readiness", "critical_dependencies", "open_findings", "open_deal_risks"],
  };
}

function executionKey(request: PrivateEquityOperationalQueryRequest): string {
  return `pe-query:${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
}

export function isPrivateEquityOperationalQuery(request: CanonicalOperationalQueryRequest): request is PrivateEquityOperationalQueryRequest {
  return PE_INTENTS.has(request.intent);
}

export async function executePrivateEquityOperationalQuery<T extends PrivateEquityOperationalQueryRequest>(
  tenantId: string,
  request: T,
  options: OperationalQueryOptions = {},
): Promise<OperationalQueryResultFor<T>> {
  if (!tenantId.trim()) throw new Error("tenantId is required from authenticated context");
  if (Object.prototype.hasOwnProperty.call(request, "tenantId")) throw new Error("Operational query request must not contain tenantId");
  if (!PE_INTENTS.has(request.intent)) throw new Error("Unsupported private-equity operational query intent");
  const now = typeof options.now === "function" ? options.now() : options.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new Error("Operational query clock returned an invalid date");
  if (options.workInputId && !options.workId) throw new Error("workInputId requires workId");
  const started = performance.now();
  let claim: Awaited<ReturnType<typeof beginWorkQueryExecution>> | undefined;
  if (options.workId) {
    claim = await beginWorkQueryExecution({
      tenantId,
      workId: options.workId,
      workInputId: options.workInputId ?? null,
      intent: request.intent as WorkQueryIntent,
      request: request as unknown as Record<string, unknown>,
      executionKey: options.executionKey ?? executionKey(request),
    });
  }
  try {
    const result = await runQuery(tenantId, request, options, now);
    if (!claim) return result as OperationalQueryResultFor<T>;
    await finishWorkQueryExecution({
      tenantId,
      executionId: claim.id,
      status: "succeeded",
      rowCount: result.count,
      durationMs: Math.max(0, performance.now() - started),
      resultSummary: {
        intent: result.intent,
        returned: result.count,
        truncated: result.truncated,
        ...(request.intent === "pe_world_state" ? { root: request.root, stateAt: result.asOf } : { dealId: request.dealId }),
      },
    });
    const execution: OperationalQueryExecutionRef = {
      id: claim.id,
      workId: claim.workId,
      workInputId: claim.workInputId,
      executionKey: claim.executionKey,
      status: "succeeded",
    };
    return { ...result, execution } as OperationalQueryResultFor<T>;
  } catch (error) {
    if (claim) await finishWorkQueryExecution({
      tenantId,
      executionId: claim.id,
      status: "failed",
      rowCount: 0,
      durationMs: Math.max(0, performance.now() - started),
      failure: { code: error instanceof PeDomainError ? error.code : "PE_QUERY_FAILED" },
    }).catch(() => undefined);
    throw error;
  }
}

export interface PrivateEquityDealCandidate {
  dealId: string;
  name: string;
  codeName: string | null;
  targetName: string;
  lifecycleState: string;
}

export type PrivateEquityDealResolution =
  | { status: "resolved"; dealId: string; matchedBy: "work" | "id" | "name" | "only_active_deal"; candidates: [PrivateEquityDealCandidate] }
  | { status: "ambiguous"; candidates: PrivateEquityDealCandidate[] }
  | { status: "not_found"; candidates: [] };

/** Resolves Deal identity before natural-language query interpretation. Work
 * anchors are authoritative and exact; text is only a bounded disambiguation aid. */
export async function resolvePrivateEquityDealReference(
  tenantId: string,
  instruction: string,
  options: { workId?: string; userId?: string; exactReference?: string; explicitOnly?: boolean } = {},
): Promise<PrivateEquityDealResolution> {
  return withTenantTransaction(tenantId, { userId: options.userId, readOnly: true, isolation: "repeatable read" },
    (_db, client) => resolvePrivateEquityDealReferenceTx(client, tenantId, instruction, options));
}

export async function resolvePrivateEquityDealReferenceTx(
  client: import("pg").PoolClient, tenantId: string, instruction: string,
  options: { workId?: string; exactReference?: string; explicitOnly?: boolean },
): Promise<PrivateEquityDealResolution> {
  const candidatesForIds = async (ids?: string[], exactName?: string) => {
    if (ids && ids.length === 0) return [];
    const result = await client.query<{
      deal_id: string; name: string; code_name: string | null; target_name: string; lifecycle_state: string;
    }>(
      `SELECT d.id::text deal_id,d.name,d.code_name,o.name target_name,d.status lifecycle_state
         FROM finnor_os.pe_deals d
         JOIN finnor_os.external_organizations o ON o.tenant_id=d.tenant_id AND o.id=d.target_organization_id
        WHERE d.tenant_id=$1 AND ($2::uuid[] IS NULL OR d.id=ANY($2::uuid[]))
          AND ($3::text IS NULL OR $3 IN (
            lower(regexp_replace(trim(d.name),'[[:space:]]+',' ','g')),
            lower(regexp_replace(trim(d.code_name),'[[:space:]]+',' ','g')),
            lower(regexp_replace(trim(o.name),'[[:space:]]+',' ','g'))
          ))
        ORDER BY d.target_closing_at,d.id LIMIT 101`,
      [tenantId, ids?.length ? ids : null, exactName ?? null],
    );
    return result.rows.map((row): PrivateEquityDealCandidate => ({
      dealId: row.deal_id,
      name: row.name,
      codeName: row.code_name,
      targetName: row.target_name,
      lifecycleState: row.lifecycle_state,
    }));
  };

  if (options.exactReference !== undefined) {
    const reference = options.exactReference.trim().replace(/\s+/g, " ").toLocaleLowerCase();
    const isId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(reference);
    const matches = isId ? await candidatesForIds([reference]) : await candidatesForIds(undefined, reference);
    if (matches.length === 1) return { status: "resolved", dealId: matches[0]!.dealId, matchedBy: isId ? "id" : "name", candidates: [matches[0]!] };
    return matches.length ? { status: "ambiguous", candidates: matches.slice(0, 10) } : { status: "not_found", candidates: [] };
  }

  if (options.workId) {
    const anchored = await client.query<{ deal_id: string }>(
      `SELECT DISTINCT finnor_os.pe_entity_deal(l.entity_type,l.entity_id)::text deal_id
         FROM finnor_os.work_entity_links l
         JOIN finnor_os.canonical_truth_registry r ON r.entity_type=l.entity_type AND r.vertical_key='private_equity'
        WHERE l.tenant_id=$1 AND l.work_id=$2::uuid
          AND finnor_os.pe_entity_deal(l.entity_type,l.entity_id) IS NOT NULL
        ORDER BY deal_id LIMIT 3`,
      [tenantId, options.workId],
    );
    const rows = await candidatesForIds(anchored.rows.map((row) => row.deal_id));
    if (rows.length === 1) return { status: "resolved", dealId: rows[0]!.dealId, matchedBy: "work", candidates: [rows[0]!] };
    if (rows.length > 1) return { status: "ambiguous", candidates: rows };
  }

  const ids = [...new Set((instruction.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi) ?? []).map(id => id.toLowerCase()))];
  if (ids.length) {
    const rows = await candidatesForIds(ids);
    if (ids.length > 1) return { status: "ambiguous", candidates: rows.slice(0, 10) };
    return rows[0]
      ? { status: "resolved", dealId: rows[0].dealId, matchedBy: "id", candidates: [rows[0]] }
      : { status: "not_found", candidates: [] };
  }

  const all = await candidatesForIds();
  // A bounded page cannot establish uniqueness. An exact name/ID is resolved
  // in SQL before applying the limit, even in a large portfolio.
  if (all.length > 100) return { status: "ambiguous", candidates: [] };
  const normalized = instruction.toLocaleLowerCase().replace(/\s+/g, " ");
  const named = (value: string) => {
    const name = value.toLocaleLowerCase().trim().replace(/\s+/g, " ");
    for (let index = normalized.indexOf(name); index >= 0; index = normalized.indexOf(name, index + 1)) {
      const word = /[\p{L}\p{N}_]/u;
      if (!word.test(normalized[index - 1] ?? "") && !word.test(normalized[index + name.length] ?? "")) return true;
    }
    return false;
  };
  const matches = all.filter(candidate => [candidate.name, candidate.codeName, candidate.targetName]
    .some(value => value?.trim() && named(value)));
  if (matches.length === 1) return { status: "resolved", dealId: matches[0]!.dealId, matchedBy: "name", candidates: [matches[0]!] };
  if (matches.length > 1) return { status: "ambiguous", candidates: matches.slice(0, 10) };
  if (options.explicitOnly) return { status: "not_found", candidates: [] };
  const active = all.filter((candidate) => candidate.lifecycleState === "active");
  if (active.length === 1) return { status: "resolved", dealId: active[0]!.dealId, matchedBy: "only_active_deal", candidates: [active[0]!] };
  return active.length > 1 ? { status: "ambiguous", candidates: active.slice(0, 10) } : { status: "not_found", candidates: [] };

}

export type PrivateEquityQuestionInterpretation =
  | { route: "fast_read"; request: PrivateEquityOperationalQueryRequest; resolution: PrivateEquityDealResolution }
  | { route: "clarify"; reason: "ambiguous_deal" | "deal_not_found"; resolution: PrivateEquityDealResolution }
  | { route: "planner"; reason: "not_pe_question" | "mutation_or_advice" };

export async function interpretPrivateEquityQuestion(
  tenantId: string,
  instruction: string,
  options: { workId?: string; userId?: string } = {},
): Promise<PrivateEquityQuestionInterpretation> {
  const normalized = instruction.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 500) return { route: "planner", reason: "not_pe_question" };
  if (/\b(?:create|update|change|mark|send|email|call|approve|accept|waive|satisfy|verify|close|terminate|cancel|assign|execute|draft|write)\b/i.test(normalized)
      && !/^\s*(?:what|which|why|how|can|could|would|is|are|show|list|tell|summarize|explain)\b/i.test(normalized)) {
    return { route: "planner", reason: "mutation_or_advice" };
  }
  const temporalQuestion = /^what changed since yesterday(?:,? and does it affect our recommendation)?\??$/i.test(normalized);
  const turn = parseDealTurn(normalized);
  const anchoredQuestion = options.workId && /^what(?:'s| is) (?:still )?missing here[?!.]*$/i.test(normalized);
  if (!temporalQuestion && !turn && !anchoredQuestion) return { route: "planner", reason: "not_pe_question" };
  const resolution = await resolvePrivateEquityDealReference(tenantId, normalized, {
    ...options, exactReference: turn?.reference, explicitOnly: true,
  });
  if (resolution.status === "ambiguous") return { route: "clarify", reason: "ambiguous_deal", resolution };
  if (resolution.status === "not_found") return { route: "clarify", reason: "deal_not_found", resolution };
  const dealId = resolution.dealId;
  const request: PrivateEquityOperationalQueryRequest = temporalQuestion
    ? { intent: "pe_world_state", root: { entityType: "pe_deal", entityId: dealId }, compareWindow: "previous_24h" }
    : { intent: turn?.intent ?? "closing_readiness", dealId };
  return { route: "fast_read", request, resolution };
}
