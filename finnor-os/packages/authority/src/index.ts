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
  hasSharedTenantMaterialCut,
  roleAuthorityGrants,
  rolePermissions,
  users,
  withTenant,
  withTenantTransaction,
  withTenantClientTransaction,
  works,
  transactionDb,
  type Db,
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
      sql`${employeeRoleAssignments.effectiveFrom} <= clock_timestamp()`,
      or(isNull(employeeRoleAssignments.expiresAt), sql`${employeeRoleAssignments.expiresAt} > clock_timestamp()`),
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
  db: Db,
  tenantId: string,
  chainId: string,
  actionType: string,
  resources: AuthorityResource[],
): Promise<string[]> {
  const [step] = await db.select().from(approvalChainSteps).where(and(eq(approvalChainSteps.tenantId, tenantId), eq(approvalChainSteps.approvalChainId, chainId), eq(approvalChainSteps.sequence, 1))).limit(1);
  if (!step) return [];
  const capability = step.approverCapability.replaceAll("$action", actionType);
  const candidates = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.status, "active")));
  const authorities = await loadAuthorities(db, tenantId, candidates.map((candidate) => candidate.id));
  const eligible: string[] = [];
  for (const candidate of candidates) {
    const auth = authorities.get(candidate.id);
    if (!auth?.employee || auth.employee.status !== "active") continue;
    const matching = auth.grants.filter((grant) => capabilityMatches(grant.capability, capability) && grant.effect === "allow");
    let allowed = false;
    for (const grant of matching) {
      const assignment = auth.assignments.find((row) => row.roleId === grant.roleId);
      if (!assignment) continue;
      const everyResource = await everyResourceAllows(resources, async (resource) => (
        resourceTypeMatches(grant.resourceType, resource.type)
        && await scopeAllows(db, tenantId, candidate.id, assignment, resource)
      ));
      if (everyResource) { allowed = true; break; }
    }
    if (allowed) eligible.push(candidate.id);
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

async function insertDecision(db: Db, params: {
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
  return withTenant(ctx.tenantId, (db) => evaluateAuthorityOnDb(ctx, request, db));
}

export async function evaluateAuthorityTx(ctx: TenantContext, request: AuthorityRequest, client: PoolClient): Promise<AuthorityDecision> {
  await lockCurrentAuthorityTx(ctx, client);
  return evaluateAuthorityOnDb(ctx, request, transactionDb(client));
}

async function evaluateAuthorityOnDb(ctx: TenantContext, request: AuthorityRequest, db: Db): Promise<AuthorityDecision> {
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
      const eligible = await eligibleApproversTx(db, ctx.tenantId, chain, request.capability.replace(/^action:/, ""), resources);
      if (eligible.length === 0) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "no_authorized_approver", chainId: chain, evidence: { ...evidence, limitReason: reasonCode } });
      return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "approval_required", reasonCode, chainId: chain, eligibleApproverIds: eligible, evidence });
    }
    const chosen = withinLimits[0]!;
    const requiresApproval = request.policyRequiresApproval === true || chosen.grant.approvalRequired;
    if (!requiresApproval) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "allowed", reasonCode: "grant_allows", evidence: { ...evidence, selectedGrantId: chosen.grant.id } });
    const chain = chosen.grant.approvalChainId;
    if (!chain) return insertDecision(db, { ctx, request, employeeId, revision: auth.revision, outcome: "denied", reasonCode: "approval_chain_missing", evidence });
    const eligible = await eligibleApproversTx(db, ctx.tenantId, chain, request.capability.replace(/^action:/, ""), resources);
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
    risk: context.risk === "low" || context.risk === "high" ? context.risk : "medium",
    workId: row.workId ?? undefined,
    domainActionId: actionId,
    businessEffectId: row.businessEffectId ?? undefined,
    businessEffectHash: row.effectSemanticHash ?? undefined,
  };
  const invalidStep = row.requestStatus === "pending" && !approvalStep;
  if (invalidStep || (row.businessEffectId && (!row.effectSemanticHash || (row.requestId && (row.requestBusinessEffectId !== row.businessEffectId || row.requestBusinessEffectHash !== row.effectSemanticHash))))) {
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

export async function employeeAuthoritySnapshot(ctx: TenantContext, workforceParticipant = false): Promise<{ employeeId: string; revision: number; roles: string[] }> {
  const employeeId = ctx.employeeId ?? ctx.userId;
  if (!UUID.test(employeeId)) throw new Error("Canonical employee identity is required");
  return withAuthorityRead(ctx.tenantId, async (db) => {
    const auth = await loadAuthority(db, ctx.tenantId, employeeId, workforceParticipant);
    if (!auth.employee || auth.employee.status !== "active") throw new Error("Employee identity is not active");
    return { employeeId, revision: auth.revision, roles: auth.assignments.map((row) => row.roleKey) };
  });
}

async function authorityTemporalBoundaryTx(ctx: TenantContext, client: PoolClient) {
  const temporal = await client.query<{ valid_until: Date | null }>(
    `SELECT min(event_at) valid_until FROM (
       SELECT effective_from event_at FROM finnor_os.employee_role_assignments
        WHERE tenant_id=$1 AND employee_id=$2 AND active AND effective_from>clock_timestamp()
       UNION ALL
       SELECT expires_at FROM finnor_os.employee_role_assignments
        WHERE tenant_id=$1 AND employee_id=$2 AND active AND expires_at>clock_timestamp()
      ) temporal`, [ctx.tenantId, ctx.employeeId ?? ctx.userId]);
  return temporal.rows[0]?.valid_until?.toISOString() ?? null;
}

export async function employeeAuthoritySnapshotTx(ctx: TenantContext, client: PoolClient, lock = true) {
  const window = checkedAuthorityWindow(ctx, client);
  const revision = window ? window.revision : await lockCurrentAuthorityTx(ctx, client, lock);
  const validUntil = window ? window.validUntil : await authorityTemporalBoundaryTx(ctx, client);
  const auth = window?.authority ?? await loadAuthority(authorityReadDb(client), ctx.tenantId, ctx.employeeId ?? ctx.userId);
  if (!auth.employee || auth.employee.status !== "active") throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  return { employeeId: auth.employee.id, revision, roles: auth.assignments.map(row => row.roleKey), validUntil };
}

interface CheckedAuthorityWindow {
  context: TenantContext;
  revision: number;
  validUntil: string | null;
  authority: LoadedAuthority;
}
const checkedAuthorityWindows = new WeakMap<PoolClient, CheckedAuthorityWindow>();

function checkedAuthorityWindow(ctx: TenantContext, client: PoolClient) {
  const window = checkedAuthorityWindows.get(client);
  if (!window) return undefined;
  const original = window.context;
  return original.tenantId === ctx.tenantId && original.userId === ctx.userId
    && (original.employeeId ?? original.userId) === (ctx.employeeId ?? ctx.userId) && original.role === ctx.role ? window : undefined;
}

export function hasScopedQueryDenyTx(ctx: TenantContext, client: PoolClient): boolean | undefined {
  const window = checkedAuthorityWindow(ctx, client);
  if (!window || window.validUntil && Date.parse(window.validUntil) <= Date.now()) return undefined;
  return window.authority.grants.some(grant => grant.effect === "deny" && (grant.capability === "*" || grant.capability.startsWith("query:")));
}

/** Read the canonical authority facts at one database instant under the
 * material fence. The evaluator continues to check each requested resource. */
async function loadFencedAuthorityWindow(ctx: TenantContext, client: PoolClient): Promise<CheckedAuthorityWindow> {
  const employeeId = ctx.employeeId ?? ctx.userId;
  if (!UUID.test(employeeId) || employeeId !== ctx.userId) throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  const { rows: [row] } = await client.query<{
    revision: number; employee_id: string; valid_until: Date | null;
    assignments: Array<Omit<Assignment, "scope"> & { scope: unknown }>; grants: Grant[];
  }>(`WITH actor AS MATERIALIZED (
        SELECT a.revision,u.id AS employee_id FROM finnor_os.authority_states a
        JOIN finnor_os.users u ON u.tenant_id=a.tenant_id
        WHERE a.tenant_id=$1 AND u.id=$2 AND u.status='active' AND u.role='owner'
        FOR SHARE OF a,u
      ), instant AS MATERIALIZED (
        SELECT revision,employee_id,clock_timestamp() AS at FROM actor
      ), assignments AS MATERIALIZED (
        SELECT a.id,a.role_id,a.resource_scope,a.effective_from,a.expires_at
        FROM finnor_os.employee_role_assignments a
        WHERE a.tenant_id=$1 AND a.employee_id=$2 AND a.active
      ), current_roles AS MATERIALIZED (
        SELECT a.*,r.key AS role_key FROM assignments a
        JOIN finnor_os.employee_roles r ON r.tenant_id=$1 AND r.id=a.role_id AND r.active
        CROSS JOIN instant
        WHERE a.effective_from<=instant.at AND (a.expires_at IS NULL OR a.expires_at>instant.at)
      )
      SELECT revision,employee_id,
        (SELECT least(min(effective_from) FILTER (WHERE effective_from>instant.at),
                      min(expires_at) FILTER (WHERE expires_at>instant.at)) FROM assignments) AS valid_until,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'roleId',role_id,'roleKey',role_key,
                    'scope',resource_scope,'validFrom',effective_from::text,'validUntil',expires_at::text) ORDER BY id)
                  FROM current_roles),'[]'::jsonb) AS assignments,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'roleId',g.role_id,'capability',g.capability,
                    'resourceType',g.resource_type,'effect',g.effect,'maxAmountUsd',g.max_amount_usd::text,
                    'maxRisk',g.max_risk,'approvalRequired',g.approval_required,'approvalChainId',g.approval_chain_id))
                  FROM finnor_os.role_authority_grants g
                  WHERE g.tenant_id=$1 AND g.role_id IN (SELECT role_id FROM current_roles)),'[]'::jsonb) AS grants
      FROM instant`, [ctx.tenantId, employeeId]);
  if (!row) throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  return {
    context: ctx, revision: row.revision, validUntil: row.valid_until?.toISOString() ?? null,
    authority: {
      revision: row.revision,
      employee: { id: row.employee_id, status: "active", role: "owner" },
      assignments: row.assignments.map(a => ({...a, scope: scope(a.scope)})),
      grants: row.grants,
    },
  };
}

/** The database records the shared gate on the same client. Reuse these facts
 * only until the caller has checked the original activation/expiry boundary. */
export async function withEmployeeAuthorityWindowTx<T>(ctx: TenantContext, client: PoolClient,
  body: (validUntil: string | null) => Promise<T>): Promise<T> {
  if (!hasSharedTenantMaterialCut(client)) {
    await lockCurrentAuthorityTx(ctx, client);
    return body(await authorityTemporalBoundaryTx(ctx, client));
  }
  const window = await loadFencedAuthorityWindow(ctx, client);
  checkedAuthorityWindows.set(client, window);
  try { return await body(window.validUntil); }
  finally { checkedAuthorityWindows.delete(client); }
}

/** A non-owner can participate only under already configured canonical grants.
 * This does not reactivate the retired role in the generic authority evaluator,
 * grant owner status, or authorize any financial/protected adapter capability. */
export async function workforceEmployeeAuthoritySnapshotTx(ctx: TenantContext, client: PoolClient) {
  const revision = await lockCanonicalAuthorityTx(ctx, client, true, true);
  const validUntil = await authorityTemporalBoundaryTx(ctx, client);
  const auth = await loadAuthority(transactionDb(client), ctx.tenantId, ctx.employeeId ?? ctx.userId, true);
  if (!auth.employee || auth.employee.status !== "active") throw new Error("CURRENT_CANONICAL_AUTHORITY_UNAVAILABLE");
  return { employeeId: auth.employee.id, revision, roles: auth.assignments.map(row => row.roleKey), validUntil };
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
      if (!capabilityMatches(grant.capability, request.capability) ||
          !resources.every(resource => resourceTypeMatches(grant.resourceType, resource.type))) continue;
      // Use exactly the same selected canonical assignment as the evaluator.
      const assignment = auth.assignments.find(value => value.roleId === grant.roleId);
      if (!assignment || !await everyResourceAllows(resources,
        resource => scopeAllows(db, ctx.tenantId, ctx.employeeId ?? ctx.userId, assignment, resource))) continue;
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
  const window = checkedAuthorityWindow(ctx, client);
  const revision = window ? window.revision : await lockCurrentAuthorityTx(ctx, client);
  const validUntil = window ? window.validUntil : await authorityTemporalBoundaryTx(ctx, client);
  const db = authorityReadDb(client);
  const auth = window?.authority ?? await loadAuthority(db, ctx.tenantId, ctx.employeeId ?? ctx.userId);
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
  const window = checkedAuthorityWindow(ctx, client);
  if (window) {
    // The current evaluator uses the first eligible allow. Preserve its existing
    // grant ordering when eligible grants can differ on mandatory approval.
    const allows = window.authority.grants.filter(grant => grant.effect === "allow" && capabilityMatches(grant.capability, request.capability));
    const approvalOrderMatters = allows.some(grant => grant.approvalRequired !== allows[0]?.approvalRequired);
    return canExerciseAuthorityOnDb(ctx, request, authorityReadDb(client), false, approvalOrderMatters ? undefined : window.authority);
  }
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
  workforceParticipant = false, preloaded?: LoadedAuthority): Promise<boolean> {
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
        async (resource) => resourceTypeMatches(grant.resourceType, resource.type)
          && await scopeAllows(db, ctx.tenantId, employeeId, assignment, resource),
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

export async function eligibleApproversForActions(tenantId: string, actionIds: string[]): Promise<Record<string, string[]>> {
  const uniqueActionIds = [...new Set(actionIds)];
  if (uniqueActionIds.length === 0) return {};
  return withTenant(tenantId, async (db) => {
    const actions = await db.select({ id: domainActions.id, actionType: domainActions.actionType, authorityContext: domainActions.authorityContext })
      .from(domainActions)
      .where(and(eq(domainActions.tenantId, tenantId), inArray(domainActions.id, uniqueActionIds)))
      .limit(uniqueActionIds.length);
    const requests = await db.select({ id: authorityApprovalRequests.id, domainActionId: authorityApprovalRequests.domainActionId, currentStep: authorityApprovalRequests.currentStep })
      .from(authorityApprovalRequests)
      .where(and(
        eq(authorityApprovalRequests.tenantId, tenantId),
        eq(authorityApprovalRequests.status, "pending"),
        inArray(authorityApprovalRequests.domainActionId, uniqueActionIds),
      ));
    const requestIds = requests.map((request) => request.id);
    const steps = requestIds.length === 0 ? [] : await db.select({ approvalRequestId: authorityApprovalRequestSteps.approvalRequestId, sequence: authorityApprovalRequestSteps.sequence, approverCapability: authorityApprovalRequestSteps.approverCapability })
      .from(authorityApprovalRequestSteps)
      .where(and(eq(authorityApprovalRequestSteps.tenantId, tenantId), inArray(authorityApprovalRequestSteps.approvalRequestId, requestIds)));
    const candidates = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.status, "active")));
    const authorities = await loadAuthorities(db, tenantId, candidates.map((candidate) => candidate.id));
    const requestByActionId = new Map(requests.map((request) => [request.domainActionId, request] as const));
    const stepByRequestId = new Map(steps.map((step) => [`${step.approvalRequestId}:${step.sequence}`, step] as const));
    const scopeCache = new Map<string, boolean>();
    const result: Record<string, string[]> = Object.fromEntries(uniqueActionIds.map((actionId) => [actionId, []]));

    for (const action of actions) {
      const request = requestByActionId.get(action.id);
      const step = request ? stepByRequestId.get(`${request.id}:${request.currentStep}`) : undefined;
      if (!step) continue;
      const capability = step.approverCapability.replaceAll("$action", action.actionType);
      const context = record(action.authorityContext);
      const resources = Array.isArray(context.resources) ? context.resources as AuthorityResource[] : [{ type: "*" }];
      for (const candidate of candidates) {
        const auth = authorities.get(candidate.id);
        if (!auth?.employee || auth.employee.status !== "active") continue;
        const matching = auth.grants.filter((grant) => capabilityMatches(grant.capability, capability) && grant.effect === "allow");
        let allowed = false;
        for (const grant of matching) {
          const assignment = auth.assignments.find((row) => row.roleId === grant.roleId);
          if (!assignment) continue;
          const everyResource = await everyResourceAllows(resources, async (resource) => {
            if (!resourceTypeMatches(grant.resourceType, resource.type)) return false;
            const cacheKey = `${candidate.id}:${assignment.roleId}:${resource.type}:${resource.id ?? "*"}`;
            if (scopeCache.has(cacheKey)) return scopeCache.get(cacheKey)!;
            const scopeAllowed = await scopeAllows(db, tenantId, candidate.id, assignment, resource);
            scopeCache.set(cacheKey, scopeAllowed);
            return scopeAllowed;
          });
          if (everyResource) { allowed = true; break; }
        }
        if (allowed) result[action.id]!.push(candidate.id);
      }
    }
    return result;
  });
}

export async function eligibleApproversForAction(tenantId: string, actionId: string): Promise<string[]> {
  const eligible = await eligibleApproversForActions(tenantId, [actionId]);
  return eligible[actionId] ?? [];
}

/** Used by durable workers immediately before effects. It rejects stale/revoked
 * initiator authority even when an earlier approval decision was valid. */
export async function revalidateActionExecution(tenantId: string, actionId: string, operation: "execution" | "durable_operation" = "execution", operationId?: string): Promise<AuthorityDecision> {
  const [loaded] = await withTenant(tenantId, (db) => db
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
      workId: action.workId ?? undefined,
      domainActionId: action.id,
      operationId,
      businessEffectId: action.businessEffectId ?? undefined,
      businessEffectHash: loaded.effect?.semanticHash,
    };
  // `failed` means the provider returned a known negative outcome and may enter the
  // existing one-shot retry policy. Unknown/reconciliation/divergent effects remain
  // excluded and therefore fail closed before any repeat mutation.
  if (action.businessEffectId && (!loaded.effect || !["authorized", "executing", "failed", "partially_verified", "verified"].includes(loaded.effect.status))) {
    return withTenant(tenantId, (db) => insertDecision(db, {
      ctx,
      request,
      employeeId,
      revision: action.authorityRevision ?? 1,
      outcome: "denied",
      reasonCode: "business_effect_not_authorized",
      evidence: { businessEffectId: action.businessEffectId, effectStatus: loaded.effect?.status ?? null },
    }));
  }
  const decision = await evaluateAuthority(ctx, request);
  if (decision.outcome === "denied") return decision;
  if(employeeId&&loaded.effect){
    try{
      const standing=await withTenantTransaction(tenantId,{userId:employeeId},(_db,c)=>
        hasStandingContactAuthorization(c,tenantId,actionId,loaded.effect!.effect as import('@finnor/shared-types').BusinessEffectSet));
      if(standing){
        if(decision.outcome!=='allowed')throw Error('S6_STANDING_CANNOT_OVERRIDE_REQUIRED_ROLE_CHAIN');
        const issuer=await evaluateAuthority(ctx,{...request,operation:'approval',capability:`approve:${action.actionType}`});
        if(issuer.outcome!=='allowed')throw Error('S6_STANDING_ISSUER_AUTHORITY_REVOKED');
        return withTenant(tenantId,db=>insertDecision(db,{ctx,request,employeeId,revision:issuer.authorityRevision,
          outcome:'allowed',reasonCode:'exact_standing_contact_authority',evidence:{priorDecisionId:decision.id,standingIssuerDecisionId:issuer.id}}));
      }
    }catch{
      return withTenant(tenantId,db=>insertDecision(db,{ctx,request,employeeId,revision:decision.authorityRevision,
        outcome:'denied',reasonCode:'standing_contact_current_binding_invalid',evidence:{priorDecisionId:decision.id}}));
    }
  }
  const originallyRequiredApproval = context.outcome === "approval_required" || decision.outcome === "approval_required";
  if (!originallyRequiredApproval) return decision;
  return withTenant(tenantId, async (db) => {
    const [approval] = await db.select({ id: authorityApprovalRequests.id, status: authorityApprovalRequests.status, businessEffectId: authorityApprovalRequests.businessEffectId, businessEffectHash: authorityApprovalRequests.businessEffectHash }).from(authorityApprovalRequests).where(and(eq(authorityApprovalRequests.tenantId, tenantId), eq(authorityApprovalRequests.domainActionId, actionId))).limit(1);
    if (action.businessEffectId && (approval?.businessEffectId !== action.businessEffectId || approval.businessEffectHash !== loaded.effect?.semanticHash)) {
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
    if (approval?.status !== "approved") {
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
  });
}
