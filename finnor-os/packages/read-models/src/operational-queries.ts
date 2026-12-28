import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  actionLog,
  beginWorkQueryExecution,
  domainActions,
  employeeVisibleWork,
  externalContacts,
  externalOrganizations,
  finishWorkQueryExecution,
  orgUnitMemberships,
  orgUnits,
  tasks,
  tenantLocations,
  tenants,
  users,
  withTenant,
  workflowRuns,
  works,
  type Db,
  type WorkQueryIntent,
} from "@finnor/db";
import {
  CANONICAL_ENTITY_TYPES,
  OPERATIONAL_QUERY_VERSION,
  isRetiredWaterCanonicalEntity,
  isRetiredWaterQuery,
  partyRefToCanonicalEntityRef,
  type AgentActivityRequest,
  type AgentActivityResult,
  type AttentionQueueRequest,
  type CanonicalEntityNode,
  type CanonicalEntityRef,
  type CanonicalOperationalQueryRequest,
  type CompanyContext,
  type CompanyContextRequest,
  type CompanyContextResult,
  type CoreOperationalQueryRequest,
  type OperationalLocalDateRange,
  type OperationalQueryExecutionRef,
  type OperationalQueryPageInfo,
  type OperationalQueryResult,
  type OperationalQueryResultFor,
  type PartyContextRequest,
  type PartyLookupRequest,
  type TeamRosterRequest,
  type WorkforceStatusRequest,
  type WorkListRequest,
  type WorkListResult,
} from "@finnor/shared-types";
import { and, desc, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";
import { executePartyOperationalQuery, type PartyReadExecutionContext } from "./party-queries";
import { resolveParty } from "./party-resolver";
import { executeAttentionQueueQuery } from "./attention-query";
import { workforceStatus } from "./workforce-status";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const ACTIVE_ENTITY_TYPES = new Set<string>(CANONICAL_ENTITY_TYPES);

export interface OperationalQueryOptions {
  workId?: string;
  workInputId?: string | null;
  executionKey?: string;
  /** Existing Work recovery lease, never a read authorization override. */
  recoveryAttemptKey?: string;
  /** Internal, current native Objective step claim; never accepted by POST /queries. */
  objectiveClaim?: import("@finnor/shared-types").ObjectiveEconomicReadClaim;
  now?: (() => Date) | Date;
  maxRows?: number;
  employeeId?: string;
  userId?: string;
  /** Resolved by the tenant-aware dispatcher. Direct read-model callers may omit
   * it; attention_queue then resolves canonical tenant vertical truth itself. */
  verticalKey?: string;
}

function nowFor(options: OperationalQueryOptions): Date {
  const value = typeof options.now === "function" ? options.now() : options.now ?? new Date();
  if (Number.isNaN(value.getTime())) throw new Error("Operational query clock returned an invalid date");
  return value;
}

function limitFor(page: { limit?: number } | undefined, options: OperationalQueryOptions): number {
  const requested = page?.limit ?? DEFAULT_PAGE_SIZE;
  if (!Number.isFinite(requested) || requested < 1) throw new Error("Operational query page limit must be positive");
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Math.min(options.maxRows ?? requested, requested))));
}

function page(limit: number, returned: number, hasMore = false): OperationalQueryPageInfo {
  return { limit, returned, totalCount: hasMore ? null : returned, totalCountExact: !hasMore,
    hasMore, nextCursor: null, truncated: hasMore };
}

function base<I extends CoreOperationalQueryRequest["intent"]>(
  intent: I,
  tables: string[],
  limit: number,
  returned: number,
  asOf: string,
  sections: Record<string, OperationalQueryPageInfo> = {},
) {
  const source = { kind: "canonical_postgres" as const, tables: [...new Set(tables)].sort() };
  const pageInfo = page(limit, returned, Object.values(sections).some(part => part.hasMore));
  return {
    kind: "operational_query_result" as const,
    status: "ok" as const,
    data: {},
    version: OPERATIONAL_QUERY_VERSION,
    intent,
    source,
    asOf,
    count: returned,
    truncated: pageInfo.truncated,
    page: pageInfo,
    meta: { version: OPERATIONAL_QUERY_VERSION, source, asOf },
  };
}

function toDateRange(request: AgentActivityRequest, now: Date): { start: Date; end: Date; range: { start: string; end: string } } {
  const end = request.range ? new Date(request.range.end) : now;
  const start = request.range ? new Date(request.range.start) : new Date(end.getTime() - 86_400_000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) throw new Error("Invalid operational query range");
  return { start, end, range: { start: start.toISOString(), end: end.toISOString() } };
}

function visibleWorkIds(db: Db, tenantId: string, viewer: string) {
  return db.select({ id: works.id }).from(works).where(and(eq(works.tenantId, tenantId), employeeVisibleWork(viewer)));
}

function visibleTask(db: Db, tenantId: string, viewer: string) {
  return or(
    and(eq(tasks.assignedPartyType, "employee"), eq(tasks.assignedPartyId, viewer)),
    and(isNull(tasks.assignedPartyType), eq(tasks.assigneeType, "user"), eq(tasks.assigneeId, viewer)),
    and(eq(tasks.assignedPartyType, "team"), inArray(tasks.assignedPartyId, db.select({ id: orgUnitMemberships.orgUnitId })
      .from(orgUnitMemberships).where(and(eq(orgUnitMemberships.tenantId, tenantId),
        eq(orgUnitMemberships.employeeId, viewer), eq(orgUnitMemberships.active, true))))),
    inArray(tasks.workId, visibleWorkIds(db, tenantId, viewer)),
  );
}

async function workList(tenantId: string, request: WorkListRequest, options: OperationalQueryOptions, now: Date): Promise<WorkListResult> {
  const limit = limitFor(request.page, options);
  // A service label is not an employee UUID. Ownerless objective inspections,
  // plan nodes and completion checks share one scope, even for list requests.
  const selfOnly = !options.employeeId && options.userId === "system:objective-loop";
  if (selfOnly && !options.workId) throw new Error("Objective work_list requires its own Work");
  const viewer = selfOnly ? undefined : options.employeeId ?? options.userId;
  const statuses = request.statuses?.length ? request.statuses : null;
  const result = await withTenant(tenantId, async (db) => {
    const workRows = request.section === "tasks" ? [] : await db.select({
      id: works.id, status: works.status, channel: works.initialChannel, sessionId: works.sessionId,
      createdAt: works.createdAt, updatedAt: works.updatedAt,
    }).from(works).where(and(
      eq(works.tenantId, tenantId),
      selfOnly ? eq(works.id, options.workId!) : undefined,
      viewer ? employeeVisibleWork(viewer) : undefined,
      request.recordId ? eq(works.id, request.recordId) : undefined,
      request.openOnly ? inArray(works.status, ["received", "understanding", "planning", "ready", "actionable", "awaiting_approval", "executing", "waiting", "blocked", "recovery"]) : undefined,
      statuses ? inArray(works.status, statuses as Array<(typeof works.$inferSelect)["status"]>) : undefined,
    )).orderBy(desc(works.updatedAt), desc(works.id)).limit(limit + 1);
    const taskRows = selfOnly || request.section === "works" ? [] : await db.select({
      id: tasks.id, subjectType: tasks.subjectType, subjectId: tasks.subjectId, title: tasks.title,
      dueAt: tasks.dueAt, assignedPartyType: tasks.assignedPartyType, assignedPartyId: tasks.assignedPartyId,
      status: tasks.status, priority: tasks.priority, createdAt: tasks.createdAt,
    }).from(tasks).where(and(
      eq(tasks.tenantId, tenantId), isNull(tasks.archivedAt),
      viewer ? visibleTask(db, tenantId, viewer) : undefined,
      request.recordId ? eq(tasks.id, request.recordId) : undefined,
      request.openOnly ? eq(tasks.status, "open") : undefined,
      statuses ? inArray(tasks.status, statuses as Array<(typeof tasks.$inferSelect)["status"]>) : undefined,
    )).orderBy(desc(tasks.createdAt), desc(tasks.id)).limit(limit + 1);
    return { workRows, taskRows };
  });
  const worksResult = result.workRows.slice(0, limit).map((row) => ({ ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() }));
  const tasksResult = result.taskRows.slice(0, limit).map((row) => ({ ...row, dueAt: row.dueAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString() }));
  const total = worksResult.length + tasksResult.length;
  const sectionPages = { works: page(limit, worksResult.length, result.workRows.length > limit),
    tasks: page(limit, tasksResult.length, result.taskRows.length > limit) };
  const value = base("work_list", ["works", "tasks"], limit, total, now.toISOString(), sectionPages);
  return {
    ...value,
    works: worksResult,
    tasks: tasksResult,
    sectionPages,
    data: { works: worksResult, tasks: tasksResult },
  };
}

async function agentActivity(tenantId: string, request: AgentActivityRequest, options: OperationalQueryOptions, now: Date): Promise<AgentActivityResult> {
  const latest = request.focus === "latest" && !!request.section;
  const limit = latest ? 1 : limitFor(request.page, options);
  const tables = request.section === "workflows" ? ["workflow_runs"] : request.section === "actions"
    ? ["action_log", "domain_actions"] : ["users", "action_log", "domain_actions", "workflow_runs"];
  const { start, end, range } = toDateRange(request, now);
  const viewer = options.employeeId ?? options.userId;
  const [tenant] = await withTenant(tenantId, (db) => db.select({ timezone: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId)).limit(1));
  const rows = await withTenant(tenantId, async (db) => {
    const visible = viewer ? visibleWorkIds(db, tenantId, viewer) : null;
    const employeeRows = request.section ? [] : await db.select({ id: users.id, displayName: users.displayName, role: users.role, createdAt: users.createdAt }).from(users)
        .where(and(eq(users.tenantId, tenantId), gte(users.createdAt, start), lt(users.createdAt, end))).orderBy(desc(users.createdAt), desc(users.id)).limit(limit + 1);
    const actionRows = request.section === "workflows" ? [] : await db.select({ id: actionLog.id, actionType: domainActions.actionType, status: domainActions.status, step: actionLog.step, occurredAt: actionLog.timestamp })
        .from(actionLog).innerJoin(domainActions, and(eq(domainActions.tenantId, actionLog.tenantId), eq(domainActions.id, actionLog.domainActionId)))
        .where(and(eq(actionLog.tenantId, tenantId), visible ? or(isNull(domainActions.workId), inArray(domainActions.workId, visible)) : undefined, latest && !request.range ? undefined : gte(actionLog.timestamp, start), lt(actionLog.timestamp, end)))
        .orderBy(desc(actionLog.timestamp), desc(actionLog.id)).limit(latest ? 1 : limit + 1);
    const workflowRows = request.section === "actions" ? [] : await db.select({ id: workflowRuns.id, workflowType: workflowRuns.workflowType, status: workflowRuns.status, occurredAt: workflowRuns.createdAt })
        .from(workflowRuns).where(and(eq(workflowRuns.tenantId, tenantId), visible ? or(isNull(workflowRuns.workId), inArray(workflowRuns.workId, visible)) : undefined, latest && !request.range ? undefined : gte(workflowRuns.createdAt, start), lt(workflowRuns.createdAt, end)))
        .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id)).limit(latest ? 1 : limit + 1);
    return { employeeRows, actionRows, workflowRows };
  });
  const employeeRows = rows.employeeRows.slice(0, limit).map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  const actionRows = rows.actionRows.slice(0, limit).map((row) => ({ ...row, occurredAt: row.occurredAt.toISOString() }));
  const workflowRows = rows.workflowRows.slice(0, limit).map((row) => ({ ...row, occurredAt: row.occurredAt.toISOString() }));
  const total = employeeRows.length + actionRows.length + workflowRows.length;
  const sectionPages = { users: page(limit, employeeRows.length, rows.employeeRows.length > limit),
    actions: page(limit, actionRows.length, rows.actionRows.length > limit),
    workflows: page(limit, workflowRows.length, rows.workflowRows.length > limit) };
  const value = base("agent_activity", tables, limit, total, now.toISOString(), sectionPages);
  return {
    ...value,
    ...(request.focus === "unresolved_event" ? { status: "partial" as const, focus: request.focus } : latest ? { focus: request.focus } : {}),
    range: latest && !request.range ? { ...range, start: (actionRows[0] ?? workflowRows[0])?.occurredAt ?? range.start } : range,
    timeZone: tenant?.timezone ?? "UTC",
    ...(request.localDateRange ? { localDateRange: request.localDateRange as OperationalLocalDateRange } : {}),
    users: employeeRows,
    actions: actionRows,
    workflows: workflowRows,
    sectionPages,
    data: { users: employeeRows, actions: actionRows, workflows: workflowRows },
  };
}

async function nodeFor(tenantId: string, ref: CanonicalEntityRef, viewer?: string): Promise<CanonicalEntityNode | null> {
  if (isRetiredWaterCanonicalEntity(ref.entityType) || !ACTIVE_ENTITY_TYPES.has(ref.entityType)) {
    throw new Error("Canonical entity type is unavailable in the active runtime");
  }
  return withTenant(tenantId, async (db) => {
    if (ref.entityType === "user") {
      const [row] = await db.select({ id: users.id, label: users.displayName, status: users.status, at: users.createdAt }).from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.id, ref.entityId))).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.status, occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "org_unit") {
      const [row] = await db.select({ id: orgUnits.id, label: orgUnits.name, active: orgUnits.active, at: orgUnits.createdAt }).from(orgUnits)
        .where(and(eq(orgUnits.tenantId, tenantId), eq(orgUnits.id, ref.entityId))).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.active ? "active" : "inactive", occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "tenant_location") {
      const [row] = await db.select({ id: tenantLocations.id, label: tenantLocations.name, active: tenantLocations.active, at: tenantLocations.createdAt }).from(tenantLocations)
        .where(and(eq(tenantLocations.tenantId, tenantId), eq(tenantLocations.id, ref.entityId))).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.active ? "active" : "inactive", occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "external_organization") {
      const [row] = await db.select({ id: externalOrganizations.id, label: externalOrganizations.name, active: externalOrganizations.active, at: externalOrganizations.createdAt }).from(externalOrganizations)
        .where(and(eq(externalOrganizations.tenantId, tenantId), eq(externalOrganizations.id, ref.entityId))).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.active ? "active" : "inactive", occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "external_contact") {
      const [row] = await db.select({ id: externalContacts.id, label: externalContacts.name, active: externalContacts.active, at: externalContacts.createdAt }).from(externalContacts)
        .where(and(eq(externalContacts.tenantId, tenantId), eq(externalContacts.id, ref.entityId))).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.active ? "active" : "inactive", occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "work") {
      const [row] = await db.select({ id: works.id, status: works.status, at: works.updatedAt }).from(works)
        .where(and(eq(works.tenantId, tenantId), eq(works.id, ref.entityId), viewer ? employeeVisibleWork(viewer) : undefined)).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: "Work", status: row.status, occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "task") {
      const [row] = await db.select({ id: tasks.id, label: tasks.title, status: tasks.status, at: tasks.createdAt }).from(tasks)
        .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, ref.entityId), isNull(tasks.archivedAt),
          viewer ? visibleTask(db, tenantId, viewer) : undefined)).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.status, occurredAt: row.at.toISOString() } : null;
    }
    if (ref.entityType === "domain_action") {
      const [row] = await db.select({ id: domainActions.id, label: domainActions.actionType, status: domainActions.status, at: domainActions.createdAt }).from(domainActions)
        .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, ref.entityId),
          viewer ? or(isNull(domainActions.workId), inArray(domainActions.workId, visibleWorkIds(db, tenantId, viewer))) : undefined)).limit(1);
      return row ? { entityType: ref.entityType, entityId: row.id, label: row.label, status: row.status, occurredAt: row.at.toISOString() } : null;
    }
    return { entityType: ref.entityType, entityId: ref.entityId, label: null, status: null, occurredAt: null };
  });
}

export async function companyContext(tenantId: string, anchor: CompanyContextRequest["anchor"], viewer?: string): Promise<CompanyContext | null> {
  if (!anchor) return null;
  const canonical = "partyType" in anchor ? partyRefToCanonicalEntityRef(anchor) : anchor;
  const node = await nodeFor(tenantId, canonical, viewer);
  if (!node) return null;
  const sourceTables = canonical.entityType === "user" ? ["users"]
    : canonical.entityType === "org_unit" ? ["org_units", "org_unit_memberships"]
      : canonical.entityType === "tenant_location" ? ["tenant_locations"]
        : canonical.entityType === "external_organization" ? ["external_organizations"]
          : canonical.entityType === "external_contact" ? ["external_contacts", "external_organizations"]
            : [canonical.entityType === "domain_action" ? "domain_actions" : `${canonical.entityType}s`];
  return {
    anchor,
    nodes: [node],
    relationships: [],
    truncated: false,
    source: { kind: "canonical_postgres", tables: sourceTables },
    asOf: new Date().toISOString(),
  };
}

async function companyContextQuery(tenantId: string, request: CompanyContextRequest, options: OperationalQueryOptions, now: Date): Promise<CompanyContextResult> {
  let anchor = request.anchor;
  let resolution: CompanyContextResult["resolution"] = anchor ? "exact" : "not_found";
  if (!anchor && request.query) {
    const party = await resolveParty(tenantId, { query: request.query }, { requesterEmployeeId: options.employeeId, workId: options.workId });
    resolution = party.status === "resolved" ? "unique" : party.status;
    anchor = party.party?.ref;
  }
  const context = anchor ? await companyContext(tenantId, anchor, options.employeeId ?? options.userId) : null;
  if (anchor && !context) resolution = "not_found";
  const value = base("company_context", context?.source.tables ?? [], 1, context ? 1 : 0, now.toISOString());
  return {
    ...value,
    status: resolution === "exact" || resolution === "unique" ? "ok" : resolution,
    resolution,
    context,
    data: { context },
  };
}

async function runCoreQuery(
  tenantId: string,
  request: CoreOperationalQueryRequest,
  options: OperationalQueryOptions,
  now: Date,
): Promise<OperationalQueryResult> {
  if (request.intent === "work_list") return workList(tenantId, request, options, now);
  if (request.intent === "attention_queue") return executeAttentionQueueQuery(tenantId, request as AttentionQueueRequest, options, now);
  if (request.intent === "agent_activity") return agentActivity(tenantId, request, options, now);
  if (request.intent === "workforce_status") return workforceStatus(tenantId, request as WorkforceStatusRequest, now, undefined, options.maxRows);
  if (request.intent === "company_context") return companyContextQuery(tenantId, request, options, now);
  const context: PartyReadExecutionContext = {
    employeeId: options.employeeId,
    userId: options.userId,
    workId: options.workId,
    now,
    maxRows: options.maxRows,
  };
  return executePartyOperationalQuery(tenantId, request as PartyLookupRequest | PartyContextRequest | TeamRosterRequest, context);
}

function executionKey(request: CoreOperationalQueryRequest): string {
  return `core-query:${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
}

export async function executeOperationalQuery<T extends CanonicalOperationalQueryRequest>(
  tenantId: string,
  request: T,
  options: OperationalQueryOptions = {},
): Promise<OperationalQueryResultFor<T>> {
  if (!tenantId.trim()) throw new Error("tenantId is required from authenticated context");
  if (Object.prototype.hasOwnProperty.call(request, "tenantId")) throw new Error("Operational query request must not contain tenantId");
  if (isRetiredWaterQuery(request.intent)) throw new Error("Operational query intent is retired");
  const active = new Set(["work_list", "attention_queue", "agent_activity", "workforce_status", "company_context", "party_lookup", "party_context", "team_roster"]);
  if (!active.has(request.intent)) throw new Error("Query belongs to a vertical-specific dispatcher");
  if (options.workInputId && !options.workId) throw new Error("workInputId requires workId");
  const now = nowFor(options);
  const started = performance.now();
  let claim: Awaited<ReturnType<typeof beginWorkQueryExecution>> | undefined;
  if (options.workId) {
    claim = await beginWorkQueryExecution({
      tenantId,
      workId: options.workId,
      workInputId: options.workInputId ?? null,
      intent: request.intent as WorkQueryIntent,
      request: request as unknown as Record<string, unknown>,
      executionKey: options.executionKey ?? executionKey(request as CoreOperationalQueryRequest),
    });
  }
  try {
    const result = await runCoreQuery(tenantId, request as CoreOperationalQueryRequest, options, now);
    if (!claim) return result as OperationalQueryResultFor<T>;
    await finishWorkQueryExecution({
      tenantId,
      executionId: claim.id,
      status: "succeeded",
      rowCount: result.count,
      durationMs: Math.max(0, performance.now() - started),
      resultSummary: { intent: result.intent, returned: result.count, truncated: result.truncated },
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
      failure: { code: "CORE_QUERY_FAILED" },
    }).catch(() => undefined);
    throw error;
  }
}
