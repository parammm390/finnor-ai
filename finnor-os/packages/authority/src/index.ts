import {
  actionLog,
  approvalChains,
  approvalChainSteps,
  authorityApprovalRequests,
  authorityApprovalRequestSteps,
  authorityDecisions,
  authorityStates,
  businessEffects,
  domainActions,
  employeeRoleAssignments,
  employeeRoles,
  roleAuthorityGrants,
  rolePermissions,
  users,
  withTenant,
  withTenantTransaction,
  withTenantClientTransaction,
  works,
  transactionDb,
  type Db,
  disposableReadPlan,
} from "@finnor/db";
import type { PoolClient } from "pg";
import { isClosingProviderAction } from "@finnor/shared-types";
import type {
  AuthorityDecision,
  AuthorityRequest,
  AuthorityResource,
  AuthorityRisk,
  Role,
  TenantContext,
} from "@finnor/shared-types";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {hasStandingContactAuthorization} from './standing-contact';
import { grantResourcesApply } from "./resource-composition";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RISK_RANK: Record<AuthorityRisk, number> = { low: 1, medium: 2, high: 3 };

export async function resolveCanonicalHumanPrincipal(ctx: TenantContext): Promise<string> {
  const candidate = ctx.employeeId ?? (UUID.test(ctx.userId) ? ctx.userId : null);
  if (!candidate || ctx.userId.startsWith("system:")) throw new Error("canonical_human_principal_required");
  const active = await withTenant(ctx.tenantId, async (db) => {
    const [row] = await db.select({ id: users.id }).from(users).where(and(
      eq(users.tenantId, ctx.tenantId),
      eq(users.id, candidate),
      eq(users.status, "active"),
    )).limit(1);
    return row?.id ?? null;
  }, candidate);
  if (!active) throw new Error("canonical_human_principal_not_active");
  return active;
}

type Scope =
  | { kind: "tenant" }
  | { kind: "resources"; resourceType?: string; resourceIds?: string[] }
  | { kind: "assigned" }
  | { kind: "self" }
  | { kind: "unavailable" };

type Assignment = {
  id: string;
  roleId: string;
  roleKey: string;
  scope: Scope;
  validFrom: string;
  validUntil: string | null;
};

type Grant = {
  id: string;
  roleId: string;
  capability: string;
  resourceType: string;
  effect: "allow" | "deny";
  maxAmountUsd: string | null;
  maxRisk: AuthorityRisk;
  approvalRequired: boolean;
  approvalChainId: string | null;
};

type LoadedAuthority = {
  revision: number;
  employee: { id: string; status: "active" | "suspended"; role: typeof users.$inferSelect.role } | null;
  assignments: Assignment[];
  grants: Grant[];
};

type AuthorityReadDb = Pick<Db, "select">;
type AuthorityDecisionDb = Pick<Db, "select" | "insert">;

/** Explicit table reads need no relational-schema reconstruction. Each call
 * still reads current authority through Core's scoped, deadline-bound client. */
const authorityReadDb = (client: PoolClient): AuthorityReadDb => drizzle(client);
function withAuthorityRead<T>(tenantId: string, fn: (db: AuthorityReadDb) => Promise<T>): Promise<T> {
  return withTenantClientTransaction(tenantId, { readOnly: true }, (client) => fn(authorityReadDb(client)));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function scope(value: unknown): Scope {
  const raw = record(value);
  if (raw.kind === "resources") return {
    kind: "resources",
    ...(typeof raw.resourceType === "string" ? { resourceType: raw.resourceType } : {}),
    // Native W2 assignment identifiers are bounded composite keys, not UUIDs.
    // A scoped deny must not disappear during canonical scope normalization.
    resourceIds: Array.isArray(raw.resourceIds) ? raw.resourceIds.filter((id): id is string =>
      typeof id === "string" && (UUID.test(id) ||
        raw.resourceType === "workforce_assignment" && id.length > 0 && id.length <= 256)) : [],
  };
  if (raw.kind === "assigned" || raw.kind === "self") return { kind: raw.kind };
  return { kind: raw.kind === "tenant" ? "tenant" : "unavailable" };
}

function capabilityMatches(grant: string, requested: string): boolean {
  if (grant === "*") return true;
  if (grant === requested) return true;
  if (grant.endsWith(":*") && requested.startsWith(grant.slice(0, -1))) return true;
  return false;
}

function resourceTypeMatches(grant: string, requested: string): boolean {
  return grant === "*" || requested === "*" || grant === requested;
}

function normalizeResources(request: AuthorityRequest): AuthorityResource[] {
  const rows = [...(request.resource ? [request.resource] : []), ...(request.resources ?? [])];
  if (rows.length === 0) return [{ type: "*" }];
  return [...new Map(rows.map((row) => [`${row.type}:${row.id ?? "*"}`, row])).values()];
}

function withinAmount(request: AuthorityRequest, ceiling: string | null): boolean {
  const exact = request.exactAmountUsd;
  if (exact === undefined && request.amountUsd === undefined && ceiling !== null &&
    isClosingProviderAction(request.capability.split(":").at(-1) ?? "")) return false;
  if (exact === undefined) return request.amountUsd === undefined || ceiling === null || request.amountUsd <= Number(ceiling);
  // S5's checked ledger has a versioned exact rational codec. Other financial
  // capabilities retain their finite-decimal domain; no permission is inferred.
  if (exact.startsWith('r3q:')) {
    if (request.capability !== 'action:allocate_resource') return false;
    const match = /^r3q:(0|[1-9]\d{0,127})\/([1-9]\d{0,127})$/.exec(exact);
    if (!match) return false;
    const numerator = BigInt(match[1]!), denominator = BigInt(match[2]!);
    let a = numerator, b = denominator;
    while (b) { const remainder = a % b; a = b; b = remainder; }
    if (a !== 1n || numerator > 10n ** 30n * denominator) return false;
    if (ceiling === null) return true;
    if (!/^\d+(?:\.\d+)?$/.test(ceiling) || ceiling.length > 160) return false;
    const [whole, fraction = ''] = ceiling.split('.');
    return numerator * 10n ** BigInt(fraction.length) <= BigInt(whole! + fraction) * denominator;
  }
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(exact) || exact.length > 160) return false;
  if (ceiling === null) return true;
  if (!/^\d+(?:\.\d+)?$/.test(ceiling) || ceiling.length > 160) return false;
  const [leftWhole, leftFraction = ""] = exact.split(".");
  const [rightWhole, rightFraction = ""] = ceiling.split(".");
  const places = Math.max(leftFraction.length, rightFraction.length);
  return BigInt(leftWhole! + leftFraction.padEnd(places, "0")) <= BigInt(rightWhole! + rightFraction.padEnd(places, "0"));
}

/** Share the actual revision/employee fence with a reader or writer's existing
 * transaction. Do not open another hosted-pool connection while holding it. */
export async function lockCurrentAuthorityTx(ctx: TenantContext, client: PoolClient, lock = true): Promise<number> {
  return lockCanonicalAuthorityTx(ctx, client, lock, false);
}
async function lockCanonicalAuthorityTx(ctx: TenantContext, client: PoolClient, lock: boolean, workforceParticipant: boolean): Promise<number> {
  if (!UUID.test(ctx.employeeId ?? ctx.userId) || ctx.employeeId && ctx.employeeId !== ctx.userId)
    throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  const result = await client.query<{ revision: number }>(
    `SELECT a.revision FROM finnor_os.authority_states a
       JOIN finnor_os.users u ON u.tenant_id=a.tenant_id
      WHERE a.tenant_id=$1 AND u.id=$2 AND u.status='active' AND u.role=ANY($3::text[])
      ${lock ? 'FOR SHARE OF a,u' : ''}`, [ctx.tenantId, ctx.employeeId ?? ctx.userId,
        workforceParticipant ? ["owner", "participant"] : ["owner"]]);
  if (result.rowCount !== 1 || ctx.employeeId && ctx.employeeId !== ctx.userId) throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  return result.rows[0]!.revision;
}

async function isAssigned(db: AuthorityReadDb, tenantId: string, employeeId: string, resource: AuthorityResource): Promise<boolean> {
  if (resource.type === "user" || resource.type === "employee") return resource.id === employeeId;
  if (!resource.id) return false;
  if (resource.type === "work") {
    const [row] = await db.select({ id: works.id }).from(works).where(and(eq(works.tenantId, tenantId), eq(works.id, resource.id), or(eq(works.assignedTo, employeeId), eq(works.currentOwnerId, employeeId)))).limit(1);
    return Boolean(row);
  }
  return false;
}

async function scopeAllows(db: AuthorityReadDb, tenantId: string, employeeId: string, assignment: Assignment, resource: AuthorityResource): Promise<boolean> {
  if (assignment.scope.kind === "unavailable") return false;
  if (assignment.scope.kind === "tenant") return true;
  if (assignment.scope.kind === "resources") {
    if (!resource.id) return false;
    if (assignment.scope.resourceType && assignment.scope.resourceType !== "*" && assignment.scope.resourceType !== resource.type) return false;
    return Boolean(assignment.scope.resourceIds?.includes(resource.id));
  }
  if (assignment.scope.kind === "self") {
    if (!resource.id) return false;
    return (resource.type === "user" || resource.type === "employee") && resource.id === employeeId;
  }
  return isAssigned(db, tenantId, employeeId, resource);
}

async function everyResourceAllows(
  resources: AuthorityResource[],
  predicate: (resource: AuthorityResource) => Promise<boolean>,
): Promise<boolean> {
  // withTenant supplies one transaction-scoped pg client. Keep its reads serial:
  // pg clients cannot execute overlapping queries on the same connection.
  for (const resource of resources) {
    if (!await predicate(resource)) return false;
  }
  return true;
}

async function loadAuthorities(db: AuthorityReadDb, tenantId: string, employeeIds: string[], workforceParticipant = false): Promise<Map<string, LoadedAuthority>> {
  const uniqueEmployeeIds = [...new Set(employeeIds)];
  const [state] = await db.select({ revision: authorityStates.revision }).from(authorityStates).where(eq(authorityStates.tenantId, tenantId)).limit(1);
  if (uniqueEmployeeIds.length === 0) return new Map();
  const employees = await db.select({ id: users.id, status: users.status, role: users.role }).from(users).where(and(eq(users.tenantId, tenantId), inArray(users.id, uniqueEmployeeIds)));
  const assignmentsWithEmployee = await db.select({ id: employeeRoleAssignments.id,
    employeeId: employeeRoleAssignments.employeeId, roleId: employeeRoleAssignments.roleId, roleKey: employeeRoles.key,
    resourceScope: employeeRoleAssignments.resourceScope,
    validFrom: sql<string>`${employeeRoleAssignments.effectiveFrom}::text`,
    validUntil: sql<string | null>`${employeeRoleAssignments.expiresAt}::text` })
    .from(employeeRoleAssignments)
    .innerJoin(employeeRoles, and(eq(employeeRoles.id, employeeRoleAssignments.roleId), eq(employeeRoles.tenantId, tenantId), eq(employeeRoles.active, true)))
    .where(and(
      eq(employeeRoleAssignments.tenantId, tenantId),
      inArray(employeeRoleAssignments.employeeId, uniqueEmployeeIds),
      eq(employeeRoleAssignments.active, true),
      sql`${employeeRoleAssignments.effectiveFrom} <= statement_timestamp()`,
      or(isNull(employeeRoleAssignments.expiresAt), sql`${employeeRoleAssignments.expiresAt} > statement_timestamp()`),
    )).orderBy(employeeRoleAssignments.id);
  const roleIds = [...new Set(assignmentsWithEmployee.map((row) => row.roleId))];
  const grantRows = roleIds.length === 0 ? [] : await db.select().from(roleAuthorityGrants).where(and(eq(roleAuthorityGrants.tenantId, tenantId), inArray(roleAuthorityGrants.roleId, roleIds)));
  const grants: Grant[] = grantRows.map((row) => ({
      id: row.id,
      roleId: row.roleId,
      capability: row.capability,
      resourceType: row.resourceType,
      effect: row.effect,
      maxAmountUsd: row.maxAmountUsd,
      maxRisk: row.maxRisk,
      approvalRequired: row.approvalRequired,
      approvalChainId: row.approvalChainId,
    }));
  const employeeById = new Map(employees.map((employee) => [employee.id, employee] as const));
  return new Map(uniqueEmployeeIds.map((employeeId) => {
    const employee = employeeById.get(employeeId);
    const assignments = assignmentsWithEmployee
      .filter((row) => row.employeeId === employeeId)
      .map((row) => ({ id: row.id, roleId: row.roleId, roleKey: row.roleKey, scope: scope(row.resourceScope),
        validFrom: row.validFrom, validUntil: row.validUntil }));
    const employeeRoleIds = new Set(assignments.map((assignment) => assignment.roleId));
    return [employeeId, {
      revision: state?.revision ?? 1,
      employee: employee && (employee.role === "owner" || workforceParticipant &&
        employee.role === "participant") ? employee : null,
      assignments,
      grants: grants.filter((grant) => employeeRoleIds.has(grant.roleId)),
    }] as const;
  }));
}

async function loadAuthority(db: AuthorityReadDb, tenantId: string, employeeId: string, workforceParticipant = false): Promise<LoadedAuthority> {
  const authorities = await loadAuthorities(db, tenantId, [employeeId], workforceParticipant);
  return authorities.get(employeeId) ?? { revision: 1, employee: null, assignments: [], grants: [] };
}

async function eligibleApproversTx(
  db: AuthorityReadDb,
  tenantId: string,
  chainId: string,
  actionType: string,
  resources: AuthorityResource[],
  request: AuthorityRequest,
): Promise<string[]> {
  const [step] = await db.select().from(approvalChainSteps).where(and(eq(approvalChainSteps.tenantId, tenantId), eq(approvalChainSteps.approvalChainId, chainId), eq(approvalChainSteps.sequence, 1))).limit(1);
  if (!step) return [];
  const capability = step.approverCapability.replaceAll("$action", actionType);
  const candidates = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.status, "active")));
  const authorities = await loadAuthorities(db, tenantId, candidates.map((candidate) => candidate.id));
  const eligible: string[] = [];
  const review: AuthorityRequest = {
    operation: "approval", capability, resources, risk: request.risk, amountUsd: request.amountUsd,
    exactAmountUsd: request.exactAmountUsd, workId: request.workId,
  };
  for (const { id } of candidates) {
    const auth = authorities.get(id);
    if (auth?.employee?.role !== "owner") continue;
    if (await canExerciseAuthorityOnDb({ tenantId, userId: id, employeeId: id, role: "owner" }, review, db, false, auth)) {
      eligible.push(id);
    }
  }
  return eligible;
}

function decisionShape(row: typeof authorityDecisions.$inferSelect, eligibleApproverIds: string[]): AuthorityDecision {
  return {
    id: row.id,
    tenantId: row.tenantId,
    employeeId: row.employeeId,
    authorityRevision: row.authorityRevision,
    operation: row.operation,
    capability: row.capability,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    amountUsd: row.amountUsd === null ? null : Number(row.amountUsd),
    risk: row.risk,
    outcome: row.outcome,
    reasonCode: row.reasonCode,
    approvalChainId: row.approvalChainId,
    eligibleApproverIds,
    evidence: record(row.evidence),
    businessEffectId: row.businessEffectId,
    businessEffectHash: row.businessEffectHash,
  };
}

async function insertDecision(db: AuthorityDecisionDb, params: {
  ctx: TenantContext;
  request: AuthorityRequest;
  employeeId: string | null;
  revision: number;
  outcome: AuthorityDecision["outcome"];
  reasonCode: string;
  chainId?: string | null;
  eligibleApproverIds?: string[];
  evidence: Record<string, unknown>;
}): Promise<AuthorityDecision> {
  const resources = normalizeResources(params.request);
  const first = resources[0] ?? { type: "*" };
  const [row] = await db.insert(authorityDecisions).values({
    tenantId: params.ctx.tenantId,
    employeeId: params.employeeId,
    authorityRevision: params.revision,
    operation: params.request.operation,
    capability: params.request.capability,
    resourceType: first.type,
    resourceId: first.id && UUID.test(first.id) ? first.id : null,
    // The legacy numeric column is only a display/accounting summary (scale 2).
    // Preserve exact authorization semantics in immutable evidence.
    amountUsd: params.request.exactAmountUsd !== undefined
      ? Number(params.request.exactAmountUsd) <= 999999999999.99 ? params.request.exactAmountUsd : null
      : params.request.amountUsd === undefined ? null : String(params.request.amountUsd),
    risk: params.request.risk,
    outcome: params.outcome,
    reasonCode: params.reasonCode,
    approvalChainId: params.chainId ?? null,
    evidence: { ...params.evidence, resources, exactAmountUsd: params.request.exactAmountUsd ?? null,
      controlBinding: params.request.controlBinding ?? null, eligibleApproverIds: params.eligibleApproverIds ?? [] },
    workId: params.request.workId && UUID.test(params.request.workId) ? params.request.workId : null,
    domainActionId: params.request.domainActionId && UUID.test(params.request.domainActionId) ? params.request.domainActionId : null,
    operationId: params.request.operationId && UUID.test(params.request.operationId) ? params.request.operationId : null,
    businessEffectId: params.request.businessEffectId && UUID.test(params.request.businessEffectId) ? params.request.businessEffectId : null,
    businessEffectHash: params.request.businessEffectHash ?? null,
  }).returning();
  return decisionShape(row!, params.eligibleApproverIds ?? []);
}

/** Deterministic, fail-closed authority evaluation. The result and exact grant/scope
 * evidence are appended in the same tenant transaction. */
export async function evaluateAuthority(ctx: TenantContext, request: AuthorityRequest): Promise<AuthorityDecision> {
  return withTenantClientTransaction(ctx.tenantId, {}, (client) => evaluateAuthorityOnDb(ctx, request, drizzle(client)));
}

export async function evaluateAuthorityTx(ctx: TenantContext, request: AuthorityRequest, client: PoolClient): Promise<AuthorityDecision> {
  await lockCurrentAuthorityTx(ctx, client);
  return evaluateAuthorityOnDb(ctx, request, transactionDb(client));
}

async function evaluateAuthorityOnDb(ctx: TenantContext, request: AuthorityRequest, db: AuthorityDecisionDb): Promise<AuthorityDecision> {
    if (ctx.role !== "owner") {
      const [state] = await db.select({ revision: authorityStates.revision }).from(authorityStates)
        .where(eq(authorityStates.tenantId, ctx.tenantId)).limit(1);
      const [employee] = ctx.employeeId ? await db.select({ id: users.id }).from(users)
        .where(and(eq(users.tenantId, ctx.tenantId), eq(users.id, ctx.employeeId))).limit(1) : [];
      return insertDecision(db, { ctx, request, employeeId: employee?.id ?? null,
        revision: state?.revision ?? 1, outcome: "denied", reasonCode: "participant_requires_scoped_workforce_authority",
        evidence: ctx.employeeId && !employee ? { unverifiedEmployeeRejected: true } : {} });
    }
    const employeeId = ctx.employeeId ?? (UUID.test(ctx.userId) ? ctx.userId : null);
    // Service principals are explicit and never synthesized from a human role.
    if (!employeeId) {
      const [state] = await db.select({ revision: authorityStates.revision }).from(authorityStates).where(eq(authorityStates.tenantId, ctx.tenantId)).limit(1);
      const revision = state?.revision ?? 1;
      const trustedService = ctx.userId.startsWith("system:");
      if (trustedService) return insertDecision(db, { ctx, request, employeeId: null, revision, outcome: "allowed", reasonCode: "trusted_service_principal", evidence: { principal: ctx.userId } });
      // Integration-test/dev headers predate canonical employees. Keep this strictly
      // outside production; bearer-authenticated production requests never enter it.
      if (process.env.NODE_ENV !== "production") {
        let allowed = request.operation !== "approval";
        if (request.operation === "approval") {
          const actionType = request.capability.replace(/^approve:/, "");
          const permissions = await db.select({ actionType: rolePermissions.actionType, canApprove: rolePermissions.canApprove }).from(rolePermissions).where(and(
            eq(rolePermissions.tenantId, ctx.tenantId),
            eq(rolePermissions.role, ctx.role),
            or(eq(rolePermissions.actionType, actionType), eq(rolePermissions.actionType, "*")),
          ));
          const permission = permissions.find((row) => row.actionType === actionType) ?? permissions.find((row) => row.actionType === "*");
          allowed = permission?.canApprove ?? ctx.role === "owner";
        }
        return insertDecision(db, { ctx, request, employeeId: null, revision, outcome: allowed ? (request.policyRequiresApproval ? "approval_required" : "allowed") : "denied", reasonCode: allowed ? "legacy_dev_context" : "approval_capability_missing", evidence: { legacyRole: ctx.role, nonProduction: true } });
      }
      return insertDecision(db, { ctx, request, employeeId: null, revision, outcome: "denied", reasonCode: "canonical_employee_required", evidence: {} });
    }

    const auth = await loadAuthority(db, ctx.tenantId, employeeId);
    if (!auth.employee) {
      if (process.env.NODE_ENV !== "production") {
        let allowed = request.operation !== "approval";
        if (request.operation === "approval") {
          const actionType = request.capability.replace(/^approve:/, "");
          const permissions = await db.select({ actionType: rolePermissions.actionType, canApprove: rolePermissions.canApprove }).from(rolePermissions).where(and(
            eq(rolePermissions.tenantId, ctx.tenantId),
            eq(rolePermissions.role, ctx.role),
            or(eq(rolePermissions.actionType, actionType), eq(rolePermissions.actionType, "*")),
          ));
          const permission = permissions.find((row) => row.actionType === actionType) ?? permissions.find((row) => row.actionType === "*");
          allowed = permission?.canApprove ?? ctx.role === "owner";
        }
        return insertDecision(db, { ctx, request, employeeId: null, revision: auth.revision, outcome: allowed ? "allowed" : "denied", reasonCode: allowed ? "legacy_dev_context" : "approval_capability_missing", evidence: { legacyRole: ctx.role, nonProduction: true } });
      }
      return insertDecision(db, { ctx, request, employeeId: null, revision: auth.revision, outcome: "denied", reasonCode: "employee_not_found", evidence: {} });
    }
    if (auth.employee.status !== "active") return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "employee_suspended", evidence: { status: auth.employee.status } });

    const resources = normalizeResources(request);
    const candidates = auth.grants.filter((grant) => capabilityMatches(grant.capability, request.capability));
    const evaluated: Array<{ grant: Grant; assignment: Assignment; scopeAllowed: boolean; typeAllowed: boolean; amountAllowed: boolean; riskAllowed: boolean }> = [];
    for (const grant of candidates) {
      const assignment = auth.assignments.find((row) => row.roleId === grant.roleId);
      if (!assignment) continue;
      const typeAllowed = resources.every((resource) => resourceTypeMatches(grant.resourceType, resource.type));
      const scopeAllowed = await grantResourcesApply(
        grant.effect,
        resources,
        async (resource) => resourceTypeMatches(grant.resourceType, resource.type)
          && await scopeAllows(db, ctx.tenantId, employeeId, assignment, resource),
      );
      const amountAllowed = withinAmount(request, grant.maxAmountUsd);
      const riskAllowed = RISK_RANK[request.risk] <= RISK_RANK[grant.maxRisk];
      evaluated.push({ grant, assignment, scopeAllowed, typeAllowed, amountAllowed, riskAllowed });
    }
    const evidence = {
      roles: auth.assignments.map((row) => row.roleKey),
      evaluatedGrantIds: evaluated.map((row) => row.grant.id),
      matchedScopes: evaluated.filter((row) => row.scopeAllowed).map((row) => ({ grantId: row.grant.id, roleId: row.grant.roleId, scope: row.assignment.scope })),
      requestedAmountUsd: request.amountUsd ?? null,
      requestedExactAmountUsd: request.exactAmountUsd ?? null,
      requestedRisk: request.risk,
    };
    if (evaluated.some((row) => row.grant.effect === "deny" && row.scopeAllowed)) {
      return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "explicit_deny", evidence });
    }
    const allows = evaluated.filter((row) => row.grant.effect === "allow" && row.scopeAllowed);
    if (allows.length === 0) {
      const reasonCode = candidates.length === 0 ? "capability_missing" : evaluated.some((row) => row.typeAllowed) ? "resource_out_of_scope" : "resource_type_not_granted";
      return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode, evidence });
    }
    const withinLimits = allows.filter((row) => row.amountAllowed && row.riskAllowed);
    if (withinLimits.length === 0) {
      if (isClosingProviderAction(request.capability.split(":").at(-1) ?? "") && request.amountUsd === undefined) {
        return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied",
          reasonCode: "qualified_usd_valuation_required_for_bounded_grant", evidence });
      }
      const reasonCode = allows.some((row) => !row.amountAllowed) ? "monetary_limit_exceeded" : "risk_limit_exceeded";
      const chain = allows.find((row) => row.grant.approvalChainId)?.grant.approvalChainId ?? null;
      // A configured chain can elevate a limit breach; absent one, fail closed.
      if (!chain) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode, evidence });
      const eligible = await eligibleApproversTx(db, ctx.tenantId, chain, request.capability.replace(/^action:/, ""), resources, request);
      if (eligible.length === 0) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "no_authorized_approver", chainId: chain, evidence: { ...evidence, limitReason: reasonCode } });
      return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "approval_required", reasonCode, chainId: chain, eligibleApproverIds: eligible, evidence });
    }
    const chosen = withinLimits[0]!;
    const requiresApproval = request.policyRequiresApproval === true || chosen.grant.approvalRequired;
    if (!requiresApproval) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "allowed", reasonCode: "grant_allows", evidence: { ...evidence, selectedGrantId: chosen.grant.id } });
    const chain = chosen.grant.approvalChainId;
    if (!chain) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "approval_chain_missing", evidence });
    const eligible = await eligibleApproversTx(db, ctx.tenantId, chain, request.capability.replace(/^action:/, ""), resources, request);
    if (eligible.length === 0) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "no_authorized_approver", chainId: chain, evidence });
    return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "approval_required", reasonCode: request.policyRequiresApproval ? "policy_requires_approval" : "grant_requires_approval", chainId: chain, eligibleApproverIds: eligible, evidence: { ...evidence, selectedGrantId: chosen.grant.id } });
}

export async function recordActionAuthority(params: {
  ctx: TenantContext;
  actionId: string;
  request: AuthorityRequest;
  decision: AuthorityDecision;
}): Promise<void> {
  await withTenant(params.ctx.tenantId, async (db) => {
    const context = {
      decisionId: params.decision.id,
      revision: params.decision.authorityRevision,
      outcome: params.decision.outcome,
      reasonCode: params.decision.reasonCode,
      capability: params.request.capability,
      risk: params.request.risk,
      amountUsd: params.request.amountUsd ?? null,
      exactAmountUsd: params.request.exactAmountUsd ?? null,
      resources: normalizeResources(params.request),
      approvalChainId: params.decision.approvalChainId,
      eligibleApproverIds: params.decision.eligibleApproverIds,
      businessEffectId: params.request.businessEffectId ?? null,
      businessEffectHash: params.request.businessEffectHash ?? null,
    };
    await db.update(domainActions).set({
      initiatedBy: params.decision.employeeId,
      authorityDecisionId: params.decision.id,
      authorityRevision: params.decision.authorityRevision,
      // The current decision replaces its own fields while retaining the native
      // caller's original obligation/Work identity. Dropping that origin would
      // bypass its currentness guard and break same-effect reconciliation.
      authorityContext: sql`${domainActions.authorityContext} || ${JSON.stringify(context)}::jsonb`,
    }).where(and(eq(domainActions.tenantId, params.ctx.tenantId), eq(domainActions.id, params.actionId)));
    await db.insert(actionLog).values({
      tenantId: params.ctx.tenantId,
      domainActionId: params.actionId,
      step: "authority_evaluated",
      input: { employeeId: params.decision.employeeId, capability: params.request.capability, revision: params.decision.authorityRevision },
      output: context,
    });
    if (params.decision.outcome !== "approval_required" || !params.decision.approvalChainId) return;
    const [approvalRequest] = await db.insert(authorityApprovalRequests).values({
      tenantId: params.ctx.tenantId,
      domainActionId: params.actionId,
      requesterId: params.decision.employeeId,
      authorityDecisionId: params.decision.id,
      approvalChainId: params.decision.approvalChainId,
      businessEffectId: params.request.businessEffectId ?? null,
      businessEffectHash: params.request.businessEffectHash ?? null,
    }).onConflictDoNothing({ target: authorityApprovalRequests.domainActionId }).returning();
    if (!approvalRequest) return;
    const steps = await db.select().from(approvalChainSteps).where(and(eq(approvalChainSteps.tenantId, params.ctx.tenantId), eq(approvalChainSteps.approvalChainId, params.decision.approvalChainId))).orderBy(approvalChainSteps.sequence);
    if (steps.length === 0) throw new Error("Authority approval chain has no steps");
    await db.insert(authorityApprovalRequestSteps).values(steps.map((step) => ({
      tenantId: params.ctx.tenantId,
      approvalRequestId: approvalRequest.id,
      sequence: step.sequence,
      approverCapability: step.approverCapability.replaceAll("$action", params.request.capability.replace(/^action:/, "")),
      minApprovals: step.minApprovals,
    })));
  });
}

type ActionApprovalDecision = AuthorityDecision & {
  approvalStep: { requestId: string; stepId: string; sequence: number; final: boolean } | null;
};

export class ApprovalBasisChangedError extends Error {
  constructor(message = "The approval step or reviewed effect changed. Refresh and review the request again.") {
    super(message);
    this.name = "ApprovalBasisChangedError";
  }
}

export async function evaluateActionApproval(ctx: TenantContext, actionId: string): Promise<ActionApprovalDecision> {
  const [row] = await withTenant(ctx.tenantId, (db) => db.select({
    actionType: domainActions.actionType,
    workId: domainActions.workId,
    authorityContext: domainActions.authorityContext,
    requestId: authorityApprovalRequests.id,
    requestStatus: authorityApprovalRequests.status,
    currentStep: authorityApprovalRequests.currentStep,
    stepId: authorityApprovalRequestSteps.id,
    stepStatus: authorityApprovalRequestSteps.status,
    stepCapability: authorityApprovalRequestSteps.approverCapability,
    finalStep: sql<boolean>`NOT EXISTS (
      SELECT 1 FROM finnor_os.authority_approval_request_steps next_step
      WHERE next_step.tenant_id=${authorityApprovalRequests.tenantId}
        AND next_step.approval_request_id=${authorityApprovalRequests.id}
        AND next_step.sequence=${authorityApprovalRequests.currentStep}+1
    )`,
    businessEffectId: domainActions.businessEffectId,
    requestBusinessEffectId: authorityApprovalRequests.businessEffectId,
    requestBusinessEffectHash: authorityApprovalRequests.businessEffectHash,
    effectSemanticHash: businessEffects.semanticHash,
  }).from(domainActions)
    .leftJoin(authorityApprovalRequests, and(eq(authorityApprovalRequests.domainActionId, domainActions.id), eq(authorityApprovalRequests.tenantId, ctx.tenantId)))
    .leftJoin(authorityApprovalRequestSteps, and(eq(authorityApprovalRequestSteps.approvalRequestId, authorityApprovalRequests.id), eq(authorityApprovalRequestSteps.sequence, authorityApprovalRequests.currentStep)))
    .leftJoin(businessEffects, and(eq(businessEffects.id, domainActions.businessEffectId), eq(businessEffects.tenantId, ctx.tenantId)))
    .where(and(eq(domainActions.tenantId, ctx.tenantId), eq(domainActions.id, actionId))).limit(1));
  if (!row) throw new Error("Action not found");
  const approvalStep = row.requestStatus === "pending" && row.requestId && row.stepId
    && row.currentStep !== null && row.stepStatus === "pending"
    ? { requestId: row.requestId, stepId: row.stepId, sequence: row.currentStep, final: row.finalStep }
    : null;
  const context = record(row.authorityContext);
  const resources = Array.isArray(context.resources) ? context.resources.filter((item): item is AuthorityResource => Boolean(item && typeof item === "object" && typeof (item as AuthorityResource).type === "string")) : [];
  const request: AuthorityRequest = {
    operation: "approval",
    capability: row.stepCapability ?? `approve:${row.actionType}`,
    resources,
    amountUsd: typeof context.amountUsd === "number" ? context.amountUsd : undefined,
    exactAmountUsd: typeof context.exactAmountUsd === "string" ? context.exactAmountUsd : undefined,
    risk: context.risk === "low" || context.risk === "high" ? context.risk : "medium",
    workId: row.workId ?? undefined,
    domainActionId: actionId,
    businessEffectId: row.businessEffectId ?? undefined,
    businessEffectHash: row.effectSemanticHash ?? undefined,
  };
  const invalidStep = row.requestStatus === "pending" && !approvalStep;
  if (invalidStep || (row.businessEffectId && !row.effectSemanticHash) || (row.requestId &&
      (row.requestBusinessEffectId !== row.businessEffectId || row.requestBusinessEffectHash !== row.effectSemanticHash))) {
    const decision = await withTenant(ctx.tenantId, (db) => insertDecision(db, {
      ctx,
      request,
      employeeId: ctx.employeeId ?? (UUID.test(ctx.userId) ? ctx.userId : null),
      revision: 1,
      outcome: "denied",
      reasonCode: invalidStep ? "approval_step_unavailable" : "business_effect_approval_mismatch",
      evidence: { actionBusinessEffectId: row.businessEffectId, requestBusinessEffectId: row.requestBusinessEffectId, requestBusinessEffectHash: row.requestBusinessEffectHash, currentEffectHash: row.effectSemanticHash },
    }));
    return { ...decision, approvalStep };
  }
  return { ...await evaluateAuthority(ctx, request), approvalStep };
}

export async function finalizeApprovalAuthorityTx(db: Db, params: {
  tenantId: string;
  actionId: string;
  decision: "approve" | "reject";
  approverId: string;
  authority: ActionApprovalDecision;
}): Promise<void> {
  const { tenantId, actionId, authority } = params;
  const basis = authority.approvalStep;
  const [action] = await db.select({ status: domainActions.status, effectId: domainActions.businessEffectId })
    .from(domainActions)
    .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId))).for("update");
  if (!action || action.effectId !== authority.businessEffectId
    || (params.decision === "approve" && basis?.final === false && !["pending", "needs_human_review"].includes(action.status))) {
    throw new ApprovalBasisChangedError();
  }
  const [effect] = action.effectId ? await db.select({ hash: businessEffects.semanticHash }).from(businessEffects)
    .where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, action.effectId))).limit(1) : [];
  if ((effect?.hash ?? null) !== authority.businessEffectHash) throw new ApprovalBasisChangedError();
  const [state] = await db.select({ revision: authorityStates.revision }).from(authorityStates)
    .where(eq(authorityStates.tenantId, tenantId)).for("share");
  if ((state?.revision ?? 1) !== authority.authorityRevision) {
    throw new ApprovalBasisChangedError("Authority changed while the decision was being applied. Review the request again.");
  }
  const [request] = await db.select().from(authorityApprovalRequests)
    .where(and(eq(authorityApprovalRequests.tenantId, tenantId), eq(authorityApprovalRequests.domainActionId, actionId))).for("update");
  // Expiry and a future deny can cross the decision boundary without an
  // authority revision write. Recheck after waiting for the request lock.
  if (authority.employeeId) {
    const id = authority.employeeId;
    const auth = await loadAuthority(db, tenantId, id);
    const evidence = record(authority.evidence);
    if (params.approverId !== id || authority.outcome !== "allowed" || !auth.employee ||
        !await canExerciseAuthorityOnDb({ tenantId, userId: id, employeeId: id, role: "owner" }, {
          operation: "approval", capability: authority.capability, risk: authority.risk,
          resources: Array.isArray(evidence.resources) ? evidence.resources as AuthorityResource[] : [],
          amountUsd: authority.amountUsd ?? undefined,
          exactAmountUsd: typeof evidence.exactAmountUsd === "string" ? evidence.exactAmountUsd : undefined,
        }, db, false, auth)) throw new ApprovalBasisChangedError();
  }
  if (!request && !basis) return;
  if (!request || !basis || request.status !== "pending" || request.id !== basis.requestId || request.currentStep !== basis.sequence
    || request.businessEffectId !== authority.businessEffectId || request.businessEffectHash !== authority.businessEffectHash) {
    throw new ApprovalBasisChangedError();
  }

  const [next] = await db.select({ id: authorityApprovalRequestSteps.id }).from(authorityApprovalRequestSteps)
    .where(and(eq(authorityApprovalRequestSteps.approvalRequestId, request.id), eq(authorityApprovalRequestSteps.sequence, basis.sequence + 1))).limit(1);
  if (basis.final !== !next) throw new ApprovalBasisChangedError();
  const [step] = await db.update(authorityApprovalRequestSteps).set({
    status: params.decision === "approve" ? "approved" : "rejected",
    decidedBy: params.approverId,
    authorityDecisionId: authority.id,
    decidedAt: new Date(),
  }).where(and(
    eq(authorityApprovalRequestSteps.id, basis.stepId),
    eq(authorityApprovalRequestSteps.approvalRequestId, request.id),
    eq(authorityApprovalRequestSteps.sequence, basis.sequence),
    eq(authorityApprovalRequestSteps.approverCapability, authority.capability),
    eq(authorityApprovalRequestSteps.status, "pending"),
  )).returning({ id: authorityApprovalRequestSteps.id });
  if (!step) throw new ApprovalBasisChangedError();
  const update = params.decision === "reject"
    ? { status: "rejected" as const, resolvedAt: new Date() }
    : next ? { currentStep: basis.sequence + 1 } : { status: "approved" as const, resolvedAt: new Date() };
  await db.update(authorityApprovalRequests).set(update).where(eq(authorityApprovalRequests.id, request.id));
}

/** A role-list read is not a grant evaluation. Compute exactly the returned
 * shape, at one database instant and inside the caller's RLS transaction.
 * Neither results nor authority are cached. Grant-based decisions still load
 * the full graph and retain their existing independent write/egress fences. */
async function readRoleProjection(ctx: TenantContext, client: PoolClient, workforceParticipant: boolean, temporal: boolean) {
  const employeeId = ctx.employeeId ?? ctx.userId;
  const result = await client.query<{ employee_id:string; revision:number; roles:string[]; valid_until:Date|null }>(
    disposableReadPlan(client, `WITH cut AS MATERIALIZED (SELECT clock_timestamp() AS t),
          assignments AS MATERIALIZED (
            SELECT a.id,a.role_id,a.effective_from,a.expires_at FROM finnor_os.employee_role_assignments a
            WHERE a.tenant_id=$1 AND a.employee_id=$2 AND a.active)
     SELECT u.id AS employee_id, coalesce(state.revision,1) AS revision,
       ARRAY(SELECT r.key FROM assignments a JOIN finnor_os.employee_roles r
                ON r.id=a.role_id AND r.tenant_id=$1 AND r.active
              WHERE a.effective_from<=cut.t AND (a.expires_at IS NULL OR a.expires_at>cut.t)
              ORDER BY a.id) AS roles,
       CASE WHEN $4::boolean THEN (SELECT least(min(a.effective_from) FILTER (WHERE a.effective_from>cut.t),
                                               min(a.expires_at) FILTER (WHERE a.expires_at>cut.t)) FROM assignments a)
            ELSE NULL END AS valid_until
     FROM finnor_os.users u CROSS JOIN cut
     LEFT JOIN finnor_os.authority_states state ON state.tenant_id=u.tenant_id
     WHERE u.tenant_id=$1 AND u.id=$2 AND u.status='active' AND u.role=ANY($3::text[])`),
    [ctx.tenantId, employeeId, workforceParticipant ? ["owner","participant"] : ["owner"], temporal]);
  return result.rows[0];
}

export async function employeeAuthoritySnapshot(ctx: TenantContext, workforceParticipant = false): Promise<{ employeeId: string; revision: number; roles: string[] }> {
  const employeeId = ctx.employeeId ?? ctx.userId;
  if (!UUID.test(employeeId)) throw new Error("Canonical employee identity is required");
  return withTenantClientTransaction(ctx.tenantId, {readOnly:true}, async client => {
    const snapshot = await readRoleProjection(ctx, client, workforceParticipant, false);
    if (!snapshot) throw new Error("Employee identity is not active");
    return { employeeId, revision:snapshot.revision, roles:snapshot.roles };
  });
}

async function authorityTemporalBoundaryTx(ctx: TenantContext, client: PoolClient) {
  const temporal = await client.query<{ valid_until: string | null }>(
    `SELECT to_char(min(event_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') valid_until FROM (
       SELECT effective_from event_at FROM finnor_os.employee_role_assignments
        WHERE tenant_id=$1 AND employee_id=$2 AND active AND effective_from>statement_timestamp()
       UNION ALL
       SELECT expires_at FROM finnor_os.employee_role_assignments
        WHERE tenant_id=$1 AND employee_id=$2 AND active AND expires_at>statement_timestamp()
      ) temporal`, [ctx.tenantId, ctx.employeeId ?? ctx.userId]);
  return temporal.rows[0]?.valid_until ?? null;
}

async function lockedRoleProjection(ctx: TenantContext, client: PoolClient, lock: boolean, workforceParticipant:boolean) {
  // Acquire the existing revision and principal lock first. The second query
  // gets a new READ COMMITTED snapshot after a wait for a concurrent writer.
  const revision = await lockCanonicalAuthorityTx(ctx, client, lock, workforceParticipant);
  const snapshot = await readRoleProjection(ctx, client, workforceParticipant, true);
  if (!snapshot || snapshot.revision!==revision) throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  return { employeeId:snapshot.employee_id, revision, roles:snapshot.roles, validUntil:snapshot.valid_until?.toISOString() ?? null };
}

export async function employeeAuthoritySnapshotTx(ctx: TenantContext, client: PoolClient, lock = true) {
  return lockedRoleProjection(ctx, client, lock, false);
}

/** Non-owner participation stays inside the canonical workforce-only port. */
export async function workforceEmployeeAuthoritySnapshotTx(ctx: TenantContext, client: PoolClient) {
  return lockedRoleProjection(ctx, client, true, true);
}

/** The only participant IC outputs are a correction task and a ballot.
 * Broad grants never create either assignment. Broad denials still apply. */
export async function icParticipantAssignmentsTx(ctx: TenantContext, client: PoolClient) {
  const result = new Map<string, { correct: boolean; vote: boolean }>();
  if (ctx.role !== "participant" || !ctx.employeeId || ctx.employeeId !== ctx.userId) return result;
  const revision = await lockCanonicalAuthorityTx(ctx, client, true, true);
  if (ctx.authorityRevision !== undefined && revision !== ctx.authorityRevision) return result;
  const boundary = await authorityTemporalBoundaryTx(ctx, client);
  const db = transactionDb(client);
  const auth = await loadAuthority(db, ctx.tenantId, ctx.employeeId, true);
  if (auth.employee?.role !== "participant" || auth.employee.status !== "active" || auth.revision !== revision) return result;
  const cases = new Set(auth.assignments.flatMap(({ scope }) =>
    scope.kind === "resources" && scope.resourceType === "pe_ic_case" ? scope.resourceIds ?? [] : []));
  if (cases.size > 100) throw new Error("IC_ASSIGNMENT_LIMIT");
  for (const id of cases) {
    const allowed = new Set<string>();
    const denied = new Set<string>();
    for (const grant of auth.grants) {
      const assignment = auth.assignments.find(a => a.roleId === grant.roleId);
      if (!assignment || !resourceTypeMatches(grant.resourceType, "pe_ic_case") ||
          !await scopeAllows(db, ctx.tenantId, ctx.employeeId, assignment, { type: "pe_ic_case", id })) continue;
      if (grant.effect === "deny") {
        for (const capability of ["ic:submit_correction", "ic:review_packet", "ic:record_vote"]) {
          if (capabilityMatches(grant.capability, capability)) denied.add(capability);
        }
      } else if (grant.effect === "allow" && grant.maxRisk === "high" && !grant.approvalRequired &&
          !grant.approvalChainId && grant.maxAmountUsd === null && grant.resourceType === "pe_ic_case" &&
          assignment.scope.kind === "resources" && assignment.scope.resourceType === "pe_ic_case") {
        allowed.add(grant.capability);
      }
    }
    const has = (capability: string) => allowed.has(capability) && !denied.has(capability);
    const correct = has("ic:submit_correction");
    const vote = has("ic:review_packet") && has("ic:record_vote");
    if (correct || vote) result.set(id, { correct, vote });
  }
  if (boundary && (await client.query("SELECT clock_timestamp() >= $1::timestamptz AS changed", [boundary])).rows[0].changed) {
    result.clear();
  }
  return result;
}

// A ballot grant covers the decision identifiers only. Reading its evidence
// additionally requires an explicit grant on each resource. Wildcard allows
// do not confer access. A matching deny always wins.
export async function canReviewIcResourcesTx(ctx: TenantContext, type: "document" | "underwriting_run", ids: readonly string[], client: PoolClient) {
  if (!ids.length || ctx.role !== "participant" || !ctx.employeeId || ctx.userId !== ctx.employeeId) return false;
  const revision = await lockCanonicalAuthorityTx(ctx, client, true, true);
  if (ctx.authorityRevision !== undefined && ctx.authorityRevision !== revision) return false;
  const db = transactionDb(client);
  const auth = await loadAuthority(db, ctx.tenantId, ctx.employeeId, true);
  if (auth.revision !== revision || auth.employee?.role !== "participant" || auth.employee.status !== "active") return false;
  for (const id of new Set(ids)) {
    let allowed = false;
    for (const grant of auth.grants) {
      if (!resourceTypeMatches(grant.resourceType, type)) continue;
      for (const assignment of auth.assignments.filter(a => a.roleId === grant.roleId)) {
        if (!await scopeAllows(db, ctx.tenantId, ctx.employeeId, assignment, { type, id })) continue;
        if (grant.effect === "deny" && (capabilityMatches(grant.capability, "ic:review_packet")
          || capabilityMatches(grant.capability, "query:pe_world_state"))) return false;
        if (grant.effect === "allow" && grant.capability === "ic:review_packet" && grant.resourceType === type
          && assignment.scope.kind === "resources" && assignment.scope.resourceType === type
          && grant.maxRisk === "high" && grant.maxAmountUsd === null && !grant.approvalRequired && !grant.approvalChainId) allowed = true;
      }
    }
    if (!allowed) return false;
  }
  return true;
}

export async function canExerciseWorkforceAuthorityTx(ctx: TenantContext, request: AuthorityRequest, client: PoolClient) {
  await lockCanonicalAuthorityTx(ctx, client, true, true);
  return canExerciseAuthorityOnDb(ctx, request, transactionDb(client), true);
}

/** Read-control projection only. The same evaluator checks every exact resource
 * scope; no decision, grant, mutation permit or cross-transaction cache exists.
 * Mutations still independently call the current canonical single-request port. */
export async function canExerciseWorkforceAuthorityBatchTx(ctx: TenantContext, requests: readonly AuthorityRequest[], client: PoolClient) {
  if (requests.length > 16384) throw new Error("WORKFORCE_AUTHORITY_READ_PROFILE_EXCEEDED");
  if (!requests.length) return [];
  await lockCanonicalAuthorityTx(ctx, client, true, true);
  const boundary = await authorityTemporalBoundaryTx(ctx, client);
  const db = transactionDb(client), auth = await loadAuthority(db, ctx.tenantId, ctx.employeeId ?? ctx.userId, true);
  const result: boolean[] = [];
  for (const request of requests) result.push(await canExerciseAuthorityOnDb(ctx, request, db, true, auth));
  // Clock-triggered role changes need no row writer. Do not return a stale
  // control if one occurred during this private, revision-fenced projection.
  return boundary && Date.parse(boundary) <= Date.now() ? requests.map(() => false) : result;
}

export interface CanonicalAuthoritySourceProof {
  schema: "finnor.current-canonical-authority-source.v1";
  principalId: string;
  request: AuthorityRequest;
  employee: LoadedAuthority["employee"];
  applicable: Array<{ assignment: Omit<Assignment, "roleKey">; grant: Grant }>;
  allowed: boolean;
  executionAuthorityGranted: false;
}

async function canonicalAuthoritySourceProofs(ctx: TenantContext, requests: readonly AuthorityRequest[],
  db: AuthorityReadDb, workforceParticipant: boolean, auth: LoadedAuthority): Promise<CanonicalAuthoritySourceProof[]> {
  const result: CanonicalAuthoritySourceProof[] = [];
  for (const request of requests) {
    const applicable: CanonicalAuthoritySourceProof["applicable"] = [], resources = normalizeResources(request);
    for (const grant of auth.grants) {
      if (!capabilityMatches(grant.capability, request.capability)) continue;
      // Use exactly the same selected canonical assignment as the evaluator.
      const assignment = auth.assignments.find(value => value.roleId === grant.roleId);
      if (!assignment || !await grantResourcesApply(grant.effect, resources,
        async resource => resourceTypeMatches(grant.resourceType, resource.type)
          && await scopeAllows(db, ctx.tenantId, ctx.employeeId ?? ctx.userId, assignment, resource))) continue;
      const { roleKey: _displayKey, ...sourceAssignment } = assignment;
      applicable.push({ assignment: sourceAssignment, grant });
    }
    applicable.sort((a, b) => a.assignment.id.localeCompare(b.assignment.id) || a.grant.id.localeCompare(b.grant.id));
    result.push({ schema: "finnor.current-canonical-authority-source.v1",
      principalId: ctx.employeeId ?? ctx.userId, request: structuredClone(request), employee: auth.employee, applicable,
      allowed: await canExerciseAuthorityOnDb(ctx, request, db, workforceParticipant, auth),
      executionAuthorityGranted: false });
  }
  return result;
}

/** Current source preimages, never an execution token. Keep the exact applicable
 * assignment/grant identity and PG timestamp precision, not the tenant-wide
 * revision: an unrelated scoped deny cannot invalidate this resource. Callers
 * must independently use the ordinary canonical mutation port at actual use. */
export async function readCanonicalAuthoritySourceProofsTx(ctx: TenantContext, requests: readonly AuthorityRequest[],
  client: PoolClient, workforceParticipant = false): Promise<CanonicalAuthoritySourceProof[]> {
  if (requests.length > 16384) throw new Error("CANONICAL_AUTHORITY_SOURCE_PROFILE_EXCEEDED");
  if (!requests.length) return [];
  await lockCanonicalAuthorityTx(ctx, client, true, workforceParticipant);
  for (let attempt = 0; attempt < 2; attempt++) {
    const boundary = await authorityTemporalBoundaryTx(ctx, client), db = transactionDb(client);
    const auth = await loadAuthority(db, ctx.tenantId, ctx.employeeId ?? ctx.userId, workforceParticipant);
    const result = await canonicalAuthoritySourceProofs(ctx, requests, db, workforceParticipant, auth);
    // A clock-only change is not covered by row locking. Reload once in this
    // transaction, then fail closed rather than persisting a stale source proof.
    if (!boundary || Date.parse(boundary) > Date.now()) return result;
  }
  throw new Error("CURRENT_CANONICAL_AUTHORITY_TEMPORAL_BOUNDARY_CROSSED");
}

/** One fresh W2 population, not a cached authority or a mutation permit. The
 * same revision and every admitted identity stay row-fenced; the canonical
 * loader/evaluator and exact source-proof builder are shared with the scalar
 * port. A missing/clock-unstable principal cannot borrow another's authority. */
export async function readWorkforceAuthoritySourcesTx(ctx: TenantContext,
  requestsByPrincipal: ReadonlyMap<string, readonly AuthorityRequest[]>, client: PoolClient) {
  const ids = [...requestsByPrincipal.keys()];
  if (ids.length > 128 || ids.some(id => !UUID.test(id)) ||
      [...requestsByPrincipal.values()].some(requests => requests.length > 16384))
    throw new Error("WORKFORCE_AUTHORITY_SOURCE_POPULATION_PROFILE_EXCEEDED");
  if (ctx.employeeId && ctx.employeeId !== ctx.userId)
    throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  const result = new Map<string, { revision: number; validUntil: string | null; proofs: CanonicalAuthoritySourceProof[] }>();
  if (!ids.length) return result;
  const locked = await client.query<{ id: string; revision: number }>(
    `SELECT u.id,a.revision FROM finnor_os.authority_states a
       JOIN finnor_os.users u ON u.tenant_id=a.tenant_id
      WHERE a.tenant_id=$1 AND u.id=ANY($2::uuid[]) AND u.status='active'
        AND u.role=ANY($3::text[]) ORDER BY u.id FOR SHARE OF a,u`,
    [ctx.tenantId, ids, ["owner", "participant"]]);
  const revisions = new Map(locked.rows.map(row => [row.id, row.revision]));
  let pending = ids.filter(id => revisions.has(id));
  for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
    const temporal = await client.query<{ employee_id: string; valid_until: Date }>(
      `SELECT employee_id,min(event_at) valid_until FROM (
         SELECT employee_id,effective_from event_at FROM finnor_os.employee_role_assignments
          WHERE tenant_id=$1 AND employee_id=ANY($2::uuid[]) AND active AND effective_from>clock_timestamp()
         UNION ALL
         SELECT employee_id,expires_at FROM finnor_os.employee_role_assignments
          WHERE tenant_id=$1 AND employee_id=ANY($2::uuid[]) AND active AND expires_at>clock_timestamp()
        ) temporal GROUP BY employee_id`, [ctx.tenantId, pending]);
    const boundaries = new Map(temporal.rows.map(row => [row.employee_id, row.valid_until.toISOString()]));
    const db = transactionDb(client), authorities = await loadAuthorities(db, ctx.tenantId, pending, true);
    for (const id of pending) {
      const auth = authorities.get(id);
      if (!auth?.employee || auth.employee.status !== "active") continue;
      const actor = { ...ctx, userId: id, employeeId: id };
      result.set(id, { revision: revisions.get(id)!, validUntil: boundaries.get(id) ?? null,
        proofs: await canonicalAuthoritySourceProofs(actor, requestsByPrincipal.get(id)!, db, true, auth) });
    }
    // Check all returned principals after the entire population, not just the
    // last one. Reload clock-crossed sources once, then omit only those still
    // unstable. No earlier decision survives its own temporal boundary.
    pending = [...result].filter(([, value]) => value.validUntil !== null &&
      Date.parse(value.validUntil) <= Date.now()).map(([id]) => id);
    for (const id of pending) result.delete(id);
  }
  return result;
}

/** Business roles are current, resource-scoped canonical assignments. A role
 * held on another root cannot become an application role through a global list. */
export async function employeeScopedRoleKeysTx(ctx: TenantContext, resources: AuthorityResource[], client: PoolClient) {
  const revision = await lockCurrentAuthorityTx(ctx, client);
  const validUntil = await authorityTemporalBoundaryTx(ctx, client);
  const db = authorityReadDb(client), auth = await loadAuthority(db, ctx.tenantId, ctx.employeeId ?? ctx.userId);
  if (!auth.employee || auth.employee.status !== "active" || resources.length === 0)
    throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  const roles: string[] = [];
  for (const assignment of auth.assignments) {
    if (await everyResourceAllows(resources, resource => scopeAllows(db, ctx.tenantId, auth.employee!.id, assignment, resource)))
      roles.push(assignment.roleKey);
  }
  return {employeeId: auth.employee.id, revision, roles: [...new Set(roles)], validUntil};
}

/** Read-only counterpart to evaluateAuthority for projection/control discovery.
 * It deliberately appends no authority decision: GET read models may reveal only
 * controls the current employee can exercise, without turning a read into history.
 * Mutation routes still call evaluateAuthority and remain the final authorizer. */
export async function canExerciseAuthority(ctx: TenantContext, request: AuthorityRequest): Promise<boolean> {
  return withAuthorityRead(ctx.tenantId, (db) => canExerciseAuthorityOnDb(ctx, request, db));
}

export async function canExerciseAuthorityBatch(ctx: TenantContext, requests: AuthorityRequest[]): Promise<boolean[]> {
  if (requests.length === 0) return [];
  return withAuthorityRead(ctx.tenantId, db => readAuthorityBatch(ctx, requests, db));
}

export async function canExerciseAuthorityBatchTx(ctx: TenantContext, requests: AuthorityRequest[], client: PoolClient): Promise<boolean[]> {
  return readAuthorityBatch(ctx, requests, authorityReadDb(client));
}

async function readAuthorityBatch(ctx: TenantContext, requests: AuthorityRequest[], db: AuthorityReadDb): Promise<boolean[]> {
  if (requests.length === 0) return [];
  const employeeId = ctx.employeeId ?? (UUID.test(ctx.userId) ? ctx.userId : null);
  const authority = employeeId ? await loadAuthority(db, ctx.tenantId, employeeId) : undefined;
  const results: boolean[] = [];
  for (const request of requests) results.push(await canExerciseAuthorityOnDb(ctx, request, db, false, authority));
  return results;
}

export async function canExerciseAuthorityTx(ctx: TenantContext, request: AuthorityRequest, client: PoolClient, lock = true): Promise<boolean> {
  await lockCurrentAuthorityTx(ctx, client, lock);
  return canExerciseAuthorityOnDb(ctx, request, authorityReadDb(client));
}

/** The same configured S1 chain, expressed as exact immutable decisions rather
 * than a session-local approval ledger. This port does not authorize S6 method,
 * business-owner signatures, professional determinations or external effects. */
export async function exactControlRequirementsTx(ctx: TenantContext, request: AuthorityRequest, client: PoolClient) {
  const decision = await evaluateAuthorityTx(ctx, request, client);
  if (decision.outcome === "denied") return { decision, steps: [] as Array<{ sequence: number; capability: string; minimum: number }> };
  if (decision.outcome === "allowed") return { decision, steps: [] as Array<{ sequence: number; capability: string; minimum: number }> };
  const db = transactionDb(client);
  const [chain] = await db.select().from(approvalChains).where(and(
    eq(approvalChains.tenantId, ctx.tenantId), eq(approvalChains.id, decision.approvalChainId!), eq(approvalChains.active, true)));
  if (!chain) throw new Error("EXACT_APPROVAL_CHAIN_UNAVAILABLE");
  const steps = await db.select().from(approvalChainSteps).where(and(
    eq(approvalChainSteps.tenantId, ctx.tenantId), eq(approvalChainSteps.approvalChainId, chain.id))).orderBy(approvalChainSteps.sequence);
  if (!steps.length || steps.length > 32 || steps.some(step => step.minApprovals < 1 || step.minApprovals > 32)) throw new Error("EXACT_APPROVAL_CHAIN_UNAVAILABLE");
  return { decision, steps: steps.map(step => ({ sequence: step.sequence,
    capability: step.approverCapability.replaceAll("$action", request.capability.replace(/^action:/, "")), minimum: step.minApprovals })) };
}

export async function validateExactControlApprovalsTx(
  ctx: TenantContext, request: AuthorityRequest, decisionIds: string[], client: PoolClient,
) {
  if (!request.controlBinding || Date.parse(request.controlBinding.expiresAt) <= Date.now()
    || !Number.isFinite(Date.parse(request.controlBinding.expiresAt)) || decisionIds.length > 128) throw new Error("EXACT_APPROVAL_BINDING_EXPIRED_OR_UNAVAILABLE");
  const requirements = await exactControlRequirementsTx(ctx, request, client);
  if (requirements.decision.outcome === "denied") throw new Error("EXACT_ACTION_AUTHORITY_DENIED");
  const db = transactionDb(client);
  const rows = decisionIds.length ? await db.select().from(authorityDecisions).where(and(
    eq(authorityDecisions.tenantId, ctx.tenantId), inArray(authorityDecisions.id, [...new Set(decisionIds)]),
    sql`${authorityDecisions.evidence}->'controlBinding'=${JSON.stringify(request.controlBinding)}::jsonb`,
    sql`${authorityDecisions.evidence}->'resources'=${JSON.stringify(normalizeResources(request))}::jsonb`)) : [];
  const accepted: string[] = [];
  let previousStepAt = 0;
  for (const step of requirements.steps) {
    const principals = new Set<string>();
    const timestamps: number[] = [];
    for (const row of rows) {
      const evidence = record(row.evidence);
      if (!row.employeeId || row.operation !== "approval" || row.outcome !== "allowed" || row.capability !== step.capability
        || row.risk !== request.risk || row.authorityRevision !== requirements.decision.authorityRevision
        || evidence.exactAmountUsd !== (request.exactAmountUsd ?? null)
        || row.createdAt.getTime() < previousStepAt) continue;
      const approver = { ...ctx, userId: row.employeeId, employeeId: row.employeeId };
      // Rechecking the canonical decision's recorded issuer is not act_as.
      await lockCurrentAuthorityTx(approver, client);
      if (!await canExerciseAuthorityOnDb(approver, { ...request, operation: "approval", capability: step.capability }, db)) continue;
      principals.add(row.employeeId);
      timestamps.push(row.createdAt.getTime());
      accepted.push(row.id);
    }
    if (principals.size < step.minimum) throw new Error("EXACT_CURRENT_APPROVAL_CHAIN_INCOMPLETE");
    previousStepAt = Math.max(...timestamps);
  }
  return { decision: requirements.decision, approvalDecisionIds: [...new Set(accepted)] };
}

async function canExerciseAuthorityOnDb(ctx: TenantContext, request: AuthorityRequest, db: AuthorityReadDb,
  workforceParticipant = false, preloaded?: LoadedAuthority, scopeCache?: Map<string, boolean>): Promise<boolean> {
    const employeeId = ctx.employeeId ?? (UUID.test(ctx.userId) ? ctx.userId : null);
    const legacyApprovalAllowed = async (): Promise<boolean> => {
      if (process.env.NODE_ENV === "production" || request.operation !== "approval" || ctx.role !== "owner") return false;
      const actionType = request.capability.replace(/^approve:/, "");
      const permissions = await db.select({ actionType: rolePermissions.actionType, canApprove: rolePermissions.canApprove }).from(rolePermissions).where(and(
        eq(rolePermissions.tenantId, ctx.tenantId),
        eq(rolePermissions.role, ctx.role),
        or(eq(rolePermissions.actionType, actionType), eq(rolePermissions.actionType, "*")),
      ));
      const permission = permissions.find((row) => row.actionType === actionType) ?? permissions.find((row) => row.actionType === "*");
      return permission?.canApprove ?? ctx.role === "owner";
    };
    if (!employeeId) return legacyApprovalAllowed();

    const auth = preloaded ?? await loadAuthority(db, ctx.tenantId, employeeId, workforceParticipant);
    if (!auth.employee) return legacyApprovalAllowed();
    if (auth.employee.status !== "active") return false;
    if (workforceParticipant && auth.employee.role !== "owner" &&
        !["query:work", "action:workforce_assign_contract", "action:workforce_respond_contract"].includes(request.capability))
      return false;

    const resources = normalizeResources(request);
    const candidates = auth.grants.filter((grant) => capabilityMatches(grant.capability, request.capability));
    const evaluated: Array<{ grant: Grant; scopeAllowed: boolean; amountAllowed: boolean; riskAllowed: boolean }> = [];
    for (const grant of candidates) {
      const assignment = auth.assignments.find((row) => row.roleId === grant.roleId);
      if (!assignment) continue;
      const scopeAllowed = await grantResourcesApply(
        grant.effect,
        resources,
        async (resource) => {
          if (!resourceTypeMatches(grant.resourceType, resource.type)) return false;
          if (!scopeCache || assignment.scope.kind !== "assigned") return scopeAllows(db, ctx.tenantId, employeeId, assignment, resource);
          const key = JSON.stringify([employeeId, resource.type, resource.id]);
          const known = scopeCache.get(key);
          if (known !== undefined) return known;
          const allowed = await scopeAllows(db, ctx.tenantId, employeeId, assignment, resource);
          scopeCache.set(key, allowed);
          return allowed;
        },
      );
      evaluated.push({
        grant,
        scopeAllowed,
        amountAllowed: withinAmount(request, grant.maxAmountUsd),
        riskAllowed: RISK_RANK[request.risk] <= RISK_RANK[grant.maxRisk],
      });
    }
    if (evaluated.some((row) => row.grant.effect === "deny" && row.scopeAllowed)) return false;
    const chosen = evaluated.find((row) => row.grant.effect === "allow" && row.scopeAllowed && row.amountAllowed && row.riskAllowed);
    if (!chosen) return false;
    return request.policyRequiresApproval !== true && chosen.grant.approvalRequired !== true;
}

export async function eligibleApproversForActions(tenantId: string, actionIds: string[], scopedDb?: Db): Promise<Record<string, string[]>> {
  const uniqueActionIds = [...new Set(actionIds)];
  if (uniqueActionIds.length === 0) return {};
  const read = async (db: Db) => {
    const requests = await db.select({
      id: authorityApprovalRequests.id,
      currentStep: authorityApprovalRequests.currentStep,
      actionId: domainActions.id,
      actionType: domainActions.actionType,
      workId: domainActions.workId,
      authorityContext: domainActions.authorityContext,
      effectId: businessEffects.id,
      effectHash: businessEffects.semanticHash,
    })
      .from(authorityApprovalRequests)
      .innerJoin(domainActions, and(eq(domainActions.tenantId, authorityApprovalRequests.tenantId),
        eq(domainActions.id, authorityApprovalRequests.domainActionId)))
      .leftJoin(businessEffects, and(eq(businessEffects.tenantId, domainActions.tenantId),
        eq(businessEffects.id, domainActions.businessEffectId)))
      .where(and(
        eq(authorityApprovalRequests.tenantId, tenantId),
        eq(authorityApprovalRequests.status, "pending"),
        inArray(authorityApprovalRequests.domainActionId, uniqueActionIds),
        sql`((${domainActions.businessEffectId} IS NULL AND ${authorityApprovalRequests.businessEffectId} IS NULL
          AND ${authorityApprovalRequests.businessEffectHash} IS NULL) OR (
          ${businessEffects.semanticHash} IS NOT NULL
          AND ${authorityApprovalRequests.businessEffectId} IS NOT DISTINCT FROM ${domainActions.businessEffectId}
          AND ${authorityApprovalRequests.businessEffectHash} IS NOT DISTINCT FROM ${businessEffects.semanticHash}
        ))`,
      ));
    const result: Record<string, string[]> = Object.fromEntries(uniqueActionIds.map((actionId) => [actionId, []]));
    if (!requests.length) return result;
    const requestIds = requests.map((request) => request.id);
    const steps = await db.select({ approvalRequestId: authorityApprovalRequestSteps.approvalRequestId, sequence: authorityApprovalRequestSteps.sequence, approverCapability: authorityApprovalRequestSteps.approverCapability })
      .from(authorityApprovalRequestSteps)
      .where(and(eq(authorityApprovalRequestSteps.tenantId, tenantId), eq(authorityApprovalRequestSteps.status, "pending"),
        inArray(authorityApprovalRequestSteps.approvalRequestId, requestIds)));
    const candidates = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.status, "active")));
    const authorities = await loadAuthorities(db, tenantId, candidates.map((candidate) => candidate.id));
    const stepByRequestId = new Map(steps.map((step) => [`${step.approvalRequestId}:${step.sequence}`, step] as const));
    const scopeCache = new Map<string, boolean>();

    for (const request of requests) {
      const step = stepByRequestId.get(`${request.id}:${request.currentStep}`);
      if (!step) continue;
      const context = record(request.authorityContext);
      const review: AuthorityRequest = {
        operation: "approval",
        capability: step.approverCapability.replaceAll("$action", request.actionType),
        resources: Array.isArray(context.resources) ? context.resources as AuthorityResource[] : [],
        risk: context.risk === "low" || context.risk === "high" ? context.risk : "medium",
        amountUsd: typeof context.amountUsd === "number" ? context.amountUsd : undefined,
        exactAmountUsd: typeof context.exactAmountUsd === "string" ? context.exactAmountUsd : undefined,
        workId: request.workId ?? undefined,
        domainActionId: request.actionId,
        businessEffectId: request.effectId ?? undefined,
        businessEffectHash: request.effectHash ?? undefined,
      };
      for (const candidate of candidates) {
        const auth = authorities.get(candidate.id);
        if (auth?.employee?.role !== "owner") continue;
        if (await canExerciseAuthorityOnDb({tenantId,userId:candidate.id,employeeId:candidate.id,role:"owner"}, review, db, false, auth, scopeCache)) {
          result[request.actionId]!.push(candidate.id);
        }
      }
    }
    return result;
  };
  return scopedDb ? read(scopedDb) : withTenant(tenantId, read);
}

export async function eligibleApproversForAction(tenantId: string, actionId: string): Promise<string[]> {
  const eligible = await eligibleApproversForActions(tenantId, [actionId]);
  return eligible[actionId] ?? [];
}

/** Used by durable workers immediately before effects. It rejects stale/revoked
 * initiator authority even when an earlier approval decision was valid. */
export async function revalidateActionExecution(tenantId: string, actionId: string, operation: "execution" | "durable_operation" = "execution", operationId?: string): Promise<AuthorityDecision> {
  return (await actionExecutionAuthority(tenantId, actionId, operation, operationId)).decision;
}

/** Take the employee and grant revision locks on the caller's mutation client.
 * A grant can also become effective or expire without writing a revision. Return
 * the first such boundary so the caller can fence the final write on the DB clock. */
export function revalidateActionExecutionTx(tenantId: string, actionId: string, client: PoolClient) {
  return actionExecutionAuthority(tenantId, actionId, "execution", undefined, client);
}

async function actionExecutionAuthority(
  tenantId: string,
  actionId: string,
  operation: "execution" | "durable_operation",
  operationId: string | undefined,
  client?: PoolClient,
): Promise<{decision: AuthorityDecision; validBefore: string | null}> {
  const scopedDb = client ? transactionDb(client) : undefined;
  const read = <T>(fn: (db: Db) => Promise<T>) => scopedDb ? fn(scopedDb) : withTenant(tenantId, fn);
  const [loaded] = await read((db) => db
    .select({ action: domainActions, effect: businessEffects })
    .from(domainActions)
    .leftJoin(businessEffects, and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.id, domainActions.businessEffectId)))
    .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId)))
    .limit(1));
  const action = loaded?.action;
  if (!action) throw new Error("Action not found");
  const context = record(action.authorityContext);
  const employeeId = action.initiatedBy;
  const ctx: TenantContext = !employeeId
    ? { tenantId, userId: "system:durable-runtime", role: "owner" }
    : { tenantId, userId: employeeId, employeeId, role: "owner" };
  const request: AuthorityRequest = {
      operation,
      capability: `action:${action.actionType}`,
      risk: context.risk === "low" || context.risk === "high" ? context.risk : "medium",
      resources: Array.isArray(context.resources) ? context.resources as AuthorityResource[] : [],
      amountUsd: typeof context.amountUsd === "number" ? context.amountUsd : undefined,
      exactAmountUsd: typeof context.exactAmountUsd === "string" ? context.exactAmountUsd : undefined,
      workId: action.workId ?? undefined,
      domainActionId: action.id,
      operationId,
      businessEffectId: action.businessEffectId ?? undefined,
      businessEffectHash: loaded.effect?.semanticHash,
    };
  let validBefore: string | null = null;
  const result = (decision: AuthorityDecision) => ({ decision, validBefore });
  if (client) {
    await lockCurrentAuthorityTx(ctx, client);
    validBefore = await authorityTemporalBoundaryTx(ctx, client);
  }
  // `failed` means the provider returned a known negative outcome and may enter the
  // existing one-shot retry policy. Unknown/reconciliation/divergent effects remain
  // excluded and therefore fail closed before any repeat mutation.
  if (action.businessEffectId && (!loaded.effect || !["authorized", "executing", "failed", "partially_verified", "verified"].includes(loaded.effect.status))) {
    return result(await read((db) => insertDecision(db, {
      ctx,
      request,
      employeeId,
      revision: action.authorityRevision ?? 1,
      outcome: "denied",
      reasonCode: "business_effect_not_authorized",
      evidence: { businessEffectId: action.businessEffectId, effectStatus: loaded.effect?.status ?? null },
    })));
  }
  const decision = await read(db => evaluateAuthorityOnDb(ctx, request, db));
  if (decision.outcome === "denied") return result(decision);
  if(employeeId&&loaded.effect){
    try{
      const check = (c: PoolClient) => hasStandingContactAuthorization(c,tenantId,actionId,loaded.effect!.effect as import('@finnor/shared-types').BusinessEffectSet);
      const standing = client ? await check(client) : await withTenantTransaction(tenantId,{userId:employeeId},(_db,c)=>check(c));
      if(standing){
        if(decision.outcome!=='allowed')throw Error('S6_STANDING_CANNOT_OVERRIDE_REQUIRED_ROLE_CHAIN');
        const issuer=await read(db=>evaluateAuthorityOnDb(ctx,{...request,operation:'approval',capability:`approve:${action.actionType}`},db));
        if(issuer.outcome!=='allowed')throw Error('S6_STANDING_ISSUER_AUTHORITY_REVOKED');
        return result(await read(db=>insertDecision(db,{ctx,request,employeeId,revision:issuer.authorityRevision,
          outcome:'allowed',reasonCode:'exact_standing_contact_authority',evidence:{priorDecisionId:decision.id,standingIssuerDecisionId:issuer.id}})));
      }
    }catch{
      return result(await read(db=>insertDecision(db,{ctx,request,employeeId,revision:decision.authorityRevision,
        outcome:'denied',reasonCode:'standing_contact_current_binding_invalid',evidence:{priorDecisionId:decision.id}})));
    }
  }
  const originallyRequiredApproval = context.outcome === "approval_required" || decision.outcome === "approval_required";
  if (!originallyRequiredApproval) return result(decision);
  return result(await read(async (db) => {
    const [approval] = await db.select({ id: authorityApprovalRequests.id, status: authorityApprovalRequests.status, approvalChainId: authorityApprovalRequests.approvalChainId, businessEffectId: authorityApprovalRequests.businessEffectId, businessEffectHash: authorityApprovalRequests.businessEffectHash }).from(authorityApprovalRequests).where(and(eq(authorityApprovalRequests.tenantId, tenantId), eq(authorityApprovalRequests.domainActionId, actionId))).limit(1);
    if ((approval?.businessEffectId ?? null) !== action.businessEffectId || (approval?.businessEffectHash ?? null) !== (loaded.effect?.semanticHash ?? null)) {
      return insertDecision(db, {
        ctx,
        request,
        employeeId,
        revision: decision.authorityRevision,
        outcome: "denied",
        reasonCode: "authorized_business_effect_mismatch",
        evidence: { priorDecisionId: decision.id, approvalRequestId: approval?.id ?? null, actionBusinessEffectId: action.businessEffectId, approvalBusinessEffectId: approval?.businessEffectId ?? null },
      });
    }
    if (approval?.status !== "approved" || (client && decision.outcome === "approval_required" && decision.approvalChainId !== approval.approvalChainId)) {
      if (decision.outcome === "approval_required") return decision;
      return insertDecision(db, {
        ctx,
        request,
        employeeId,
        revision: decision.authorityRevision,
        outcome: "denied",
        reasonCode: "required_approval_not_complete",
        evidence: { priorDecisionId: decision.id, approvalRequestId: approval?.id ?? null, approvalStatus: approval?.status ?? null },
      });
    }
    return insertDecision(db, {
      ctx,
      request,
      employeeId,
      revision: decision.authorityRevision,
      outcome: "allowed",
      reasonCode: "approved_authority_chain",
      evidence: { priorDecisionId: decision.id, approvalRequestId: approval.id },
    });
  }));
}
