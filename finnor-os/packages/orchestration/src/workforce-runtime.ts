import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import {
  agentProfileRevisions,
  agentProfiles,
  businessEffects,
  decisionReceipts,
  domainActions,
  jobs,
  learningObservations,
  learningRevisions,
  outcomePackRuns,
  workforceAssignments,
  workEventWaits,
  workObjectiveLoops,
  workObjectiveSteps,
  workPlanRevisions,
  workQueryExecutions,
  works,
  withTenant,
  resolveTenantVertical,
  transactionClient,
  type Db,
} from "@finnor/db";
import type { PlanNode } from "@finnor/planning";
import { canExerciseAuthority } from "@finnor/authority";
import type { TenantContext } from "@finnor/shared-types";
import {
  computeLearningMetrics,
  attributeLearningOutcome,
  effectiveAutonomyLimits,
  learningObservationHash,
  evaluateAssignmentEligibility,
  compareAssignmentScores,
  rankEligibleWorkers,
  type AgentAutonomyLimits,
  type AgentCapabilityGrant,
  type AgentModelRoute,
  type AgentProfile,
  type AgentProfileRevision,
  type AssignmentScore,
  type LearningObservation,
  type LearningSourceRef,
  type PlanExecutionBoundary,
  type WorkforceCandidate,
} from "@finnor/workforce";
import { isProviderConfigured } from "./llm";
import type { PluginRegistry } from "./plugin-registry";

const ACTIVE_ASSIGNMENT_STATES = ["queued", "claimed", "running", "waiting"] as const;
const RUNNING_ASSIGNMENT_STATES = ["queued", "claimed", "running"] as const;
export const WORKFORCE_LEASE_MS = 30_000;

export const WORKFORCE_REASSIGNMENT_REASONS = [
  "LEASE_EXPIRED",
  "AGENT_DISABLED",
  "AGENT_REVISION_SUPERSEDED",
  "MODEL_ROUTE_UNAVAILABLE",
  "AUTONOMY_BUDGET_EXHAUSTED",
  "REPEATED_WORKER_FAILURE",
  "PLAN_SUPERSEDED",
  "OPERATOR_REQUESTED",
] as const;
export type WorkforceReassignmentReason = (typeof WORKFORCE_REASSIGNMENT_REASONS)[number];

function canonicalJson(value: unknown): string {
  if (value === undefined || value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).filter((key) => row[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(",")}}`;
}

export function workforceHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function capabilityForPlanNode(node: PlanNode): string {
  if (node.kind === "action") return node.actionType;
  if (node.kind === "query") {
    const intent = typeof node.request.intent === "string" ? node.request.intent : null;
    if (!intent) throw new Error("P6 query PlanNode has no exact operational-query intent");
    return `query:${intent}`;
  }
  if (node.kind === "wait") return "wait:event";
  return "check:objective_success";
}

function routeAvailable(route: AgentModelRoute): boolean {
  return route.provider === "orchestration_runtime" || isProviderConfigured(route.provider);
}

function profileShape(row: typeof agentProfiles.$inferSelect): AgentProfile {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

function revisionShape(row: typeof agentProfileRevisions.$inferSelect): AgentProfileRevision {
  return {
    id: row.id,
    tenantId: row.tenantId,
    agentProfileId: row.agentProfileId,
    revision: row.revision,
    modelRoute: row.modelRoute as AgentModelRoute,
    capabilityGrants: row.capabilityGrants as AgentCapabilityGrant[],
    maxConcurrentAssignments: row.maxConcurrentAssignments,
    autonomyLimits: row.autonomyLimits as AgentAutonomyLimits,
    planningHints: row.planningHints as Record<string, unknown>,
    learningRevisionId: row.learningRevisionId,
    status: row.status,
    configHash: row.configHash,
    createdAt: row.createdAt.toISOString(),
  };
}

// Standalone summaries compile exclusively to check nodes. Reject structural
// gaps before reserving queries or planning work. Occupied slots may free up,
// so load, assignment history and live authority stay with the scheduler.
export async function completionCheckReady(tenantId: string, tx?: Db) {
  const inspect = async (db: Db) => {
    const rows = await db.select({revision:agentProfileRevisions}).from(agentProfiles)
      .innerJoin(agentProfileRevisions, and(eq(agentProfileRevisions.agentProfileId,agentProfiles.id),
        eq(agentProfileRevisions.tenantId,agentProfiles.tenantId)))
      .where(and(eq(agentProfiles.tenantId,tenantId), eq(agentProfiles.status,"enabled"),eq(agentProfileRevisions.status,"active")));
    return rows.some(({revision}) => {
      const profile = revisionShape(revision);
      const limits = profile.autonomyLimits;
      return profile.capabilityGrants.some(grant => grant.kind === "check" && grant.capability === "check:objective_success")
        && profile.maxConcurrentAssignments > 0 && limits.maxReplans > 0 && limits.maxPlannerCalls > 0
        && limits.maxWallClockMs > 0 && (limits.maxKnownCostUsd == null || limits.maxKnownCostUsd > 0)
        && (limits.maxKnownTokens == null || limits.maxKnownTokens > 0) && routeAvailable(profile.modelRoute);
    });
  };
  return tx ? inspect(tx) : withTenant(tenantId, inspect);
}

export const MISSING_COMPLETION_CHECK = "This Work needs an active verifier with check:objective_success. Ask a workspace owner to enable completion checks, then continue this Work.";

async function routingMetrics(db: Db, boundary: PlanExecutionBoundary, contextClass: string, revisionIds: string[]) {
  // Keep the evidence horizon tenant-wide. Filtering first would let rarely
  // used capabilities reach back beyond the last 2,000 observed assignments.
  const recent = db.select().from(learningObservations)
    .where(eq(learningObservations.tenantId, boundary.tenantId))
    .orderBy(desc(learningObservations.occurredAt), desc(learningObservations.id))
    .limit(2_000).as("recent");
  const evidence = await db.select({
    agentProfileId: recent.agentProfileId,
    agentRevisionId: recent.agentRevisionId,
    capability: recent.capability,
    nodeKind: recent.nodeKind,
    contextClass: recent.contextClass,
    outcomeClass: recent.outcomeClass,
    verified: recent.verified,
    sourceRefs: sql<LearningObservation["sourceRefs"]>`${recent.sourceRefs}`,
    measuredMetrics: sql<LearningObservation["measuredMetrics"]>`${recent.measuredMetrics}`,
  }).from(recent).where(and(
    inArray(recent.agentRevisionId, revisionIds),
    eq(recent.capability, boundary.capability),
    eq(recent.nodeKind, boundary.nodeKind),
    eq(recent.contextClass, contextClass),
    eq(recent.verified, true),
  )).orderBy(desc(recent.occurredAt), desc(recent.id));
  return new Map(computeLearningMetrics(evidence).map(metric => [metric.agentRevisionId, metric]));
}

export interface ConfigureAgentProfileInput {
  profileId?: string;
  key: string;
  name: string;
  status?: "enabled" | "disabled";
  modelRoute?: AgentModelRoute;
  capabilityGrants: AgentCapabilityGrant[];
  maxConcurrentAssignments?: number;
  autonomyLimits?: Partial<AgentAutonomyLimits>;
  planningHints?: Record<string, unknown>;
  learningRevisionId?: string | null;
  actor: TenantContext;
}

export const DEFAULT_AGENT_AUTONOMY_LIMITS: AgentAutonomyLimits = Object.freeze({
  maxActions: 3,
  maxQueries: 8,
  maxReplans: 6,
  maxPlannerCalls: 8,
  maxWallClockMs: 86_400_000,
  maxKnownCostUsd: null,
  maxKnownTokens: null,
});

/** Human-governed configuration entry point. It validates grants against the
 * existing P6 registry and creates immutable revisions instead of patching one. */
export async function configureAgentProfile(
  tenantId: string,
  plugins: PluginRegistry,
  input: ConfigureAgentProfileInput,
): Promise<{ profile: typeof agentProfiles.$inferSelect; revision: typeof agentProfileRevisions.$inferSelect }> {
  const { HUMAN_ONLY_PLANNING_CAPABILITIES, planningCapabilitiesForVertical } = await import("./plugin-registry");
  const humanOnly = new Set<string>(HUMAN_ONLY_PLANNING_CAPABILITIES);
  if (!input.actor.employeeId || input.actor.employeeId !== input.actor.userId || input.actor.tenantId !== tenantId) {
    throw new Error("Agent configuration requires an authenticated human employee in the same tenant");
  }
  const allowed = await canExerciseAuthority(input.actor, {
    operation: "action",
    capability: "workforce:configure_agent",
    resource: { type: "agent_profile", ...(input.profileId ? { id: input.profileId } : {}) },
    risk: "medium",
  }).catch(() => false);
  if (!allowed) throw new Error("Current human authority cannot configure AI workers");
  const actorId = input.actor.employeeId;
  const vertical = await resolveTenantVertical(tenantId);
  const registry = new Map(planningCapabilitiesForVertical(plugins, vertical.verticalKey).map((item) => [`${item.kind}:${item.capability}`, item]));
  const grants = [...input.capabilityGrants].sort((left, right) => `${left.kind}:${left.capability}`.localeCompare(`${right.kind}:${right.capability}`));
  if (grants.length === 0) throw new Error("AgentProfileRevision requires at least one exact P6/Core capability grant");
  const seen = new Set<string>();
  for (const grant of grants) {
    const key = `${grant.kind}:${grant.capability}`;
    const capability = registry.get(key);
    if (!capability) throw new Error(`Unknown P6/Core capability grant ${key}`);
    if (humanOnly.has(grant.capability) || capability.authorityRequirement === "human_attestation") {
      throw new Error(`Human-only capability ${grant.capability} cannot be granted to an AI worker`);
    }
    if (seen.has(key)) throw new Error(`Duplicate capability grant ${key}`);
    seen.add(key);
  }
  const autonomyLimits: AgentAutonomyLimits = { ...DEFAULT_AGENT_AUTONOMY_LIMITS, ...input.autonomyLimits };
  const modelRoute = input.modelRoute ?? { provider: "orchestration_runtime", model: null, purpose: "objective_execution" };
  const maxConcurrentAssignments = input.maxConcurrentAssignments ?? 1;
  const planningHints = input.planningHints ?? {};
  const boundedIntegers: Array<[string, number, number, number]> = [
    ["maxActions", autonomyLimits.maxActions, 1, 4],
    ["maxQueries", autonomyLimits.maxQueries, 1, 11],
    ["maxReplans", autonomyLimits.maxReplans, 1, 8],
    ["maxPlannerCalls", autonomyLimits.maxPlannerCalls, 1, 11],
    ["maxWallClockMs", autonomyLimits.maxWallClockMs, 1_000, 604_799_999],
    ["maxConcurrentAssignments", maxConcurrentAssignments, 1, 32],
  ];
  for (const [name, value, minimum, maximum] of boundedIntegers) {
    if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`${name} is outside the governed P7 bound`);
  }
  if (autonomyLimits.maxKnownCostUsd !== null && autonomyLimits.maxKnownCostUsd !== undefined
      && (!Number.isFinite(autonomyLimits.maxKnownCostUsd) || autonomyLimits.maxKnownCostUsd < 0)) {
    throw new Error("maxKnownCostUsd is outside the governed P7 bound");
  }
  if (autonomyLimits.maxKnownTokens !== null && autonomyLimits.maxKnownTokens !== undefined
      && (!Number.isInteger(autonomyLimits.maxKnownTokens) || autonomyLimits.maxKnownTokens < 0)) {
    throw new Error("maxKnownTokens is outside the governed P7 bound");
  }
  if (Buffer.byteLength(canonicalJson(planningHints), "utf8") > 32_768) throw new Error("planningHints exceed the governed P7 bound");
  const semanticConfig = { modelRoute, capabilityGrants: grants, maxConcurrentAssignments, autonomyLimits, planningHints, learningRevisionId: input.learningRevisionId ?? null };
  const configHash = workforceHash(semanticConfig);

  return withTenant(tenantId, async (db) => {
    let profile: typeof agentProfiles.$inferSelect | undefined;
    if (input.profileId) {
      await db.execute(sql`SELECT id FROM ${agentProfiles} WHERE ${agentProfiles.tenantId}=${tenantId} AND ${agentProfiles.id}=${input.profileId} FOR UPDATE`);
      [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.id, input.profileId))).limit(1);
      if (!profile) throw new Error("AgentProfile was not found in the authenticated tenant");
      if (profile.key !== input.key) throw new Error("AgentProfile durable key cannot be changed by a configuration revision");
      if (profile.name !== input.name || profile.status !== (input.status ?? profile.status)) {
        [profile] = await db.update(agentProfiles).set({ name: input.name, status: input.status ?? profile.status })
          .where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.id, profile.id))).returning();
      }
    } else {
      [profile] = await db.insert(agentProfiles).values({ tenantId, key: input.key, name: input.name, status: input.status ?? "enabled" }).returning();
    }
    if (!profile) throw new Error("Unable to persist AgentProfile");
    const [same] = await db.select().from(agentProfileRevisions).where(and(
      eq(agentProfileRevisions.tenantId, tenantId), eq(agentProfileRevisions.agentProfileId, profile.id), eq(agentProfileRevisions.configHash, configHash),
    )).limit(1);
    if (same) return { profile, revision: same };
    const [latest] = await db.select().from(agentProfileRevisions).where(and(eq(agentProfileRevisions.tenantId, tenantId), eq(agentProfileRevisions.agentProfileId, profile.id)))
      .orderBy(desc(agentProfileRevisions.revision)).limit(1);
    if (latest?.status === "active") await db.update(agentProfileRevisions).set({ status: "superseded" }).where(eq(agentProfileRevisions.id, latest.id));
    const [revision] = await db.insert(agentProfileRevisions).values({
      tenantId,
      agentProfileId: profile.id,
      revision: (latest?.revision ?? 0) + 1,
      modelRoute,
      capabilityGrants: grants,
      maxConcurrentAssignments,
      autonomyLimits,
      planningHints,
      learningRevisionId: input.learningRevisionId ?? null,
      status: "active",
      configHash,
      createdBy: actorId,
    }).returning();
    if (!revision) throw new Error("Unable to persist AgentProfileRevision");
    return { profile, revision };
  });
}

export type WorkforceAssignmentRequestResult =
  | { status: "assigned"; assignment: typeof workforceAssignments.$inferSelect; score: AssignmentScore; created: boolean }
  | { status: "human_required" | "unassigned" | "blocked"; reason: string; ineligibility: Record<string, string[]> };

export async function requestWorkforceAssignment(params: {
  tenantId: string;
  workId: string;
  planRevisionId: string;
  node: PlanNode;
  objectiveLoop: typeof workObjectiveLoops.$inferSelect;
  objectiveStepId: string;
  plugins: PluginRegistry;
}): Promise<WorkforceAssignmentRequestResult> {
  const { HUMAN_ONLY_PLANNING_CAPABILITIES, planningCapabilitiesForVertical } = await import("./plugin-registry");
  const humanOnly = new Set<string>(HUMAN_ONLY_PLANNING_CAPABILITIES);
  const capability = capabilityForPlanNode(params.node);
  const vertical = await resolveTenantVertical(params.tenantId);
  const manifest = planningCapabilitiesForVertical(params.plugins, vertical.verticalKey);
  const metadata = manifest.find((item) => item.kind === params.node.kind && item.capability === capability);
  const explicitlyHumanOnly = humanOnly.has(capability) || metadata?.authorityRequirement === "human_attestation";
  const boundary: PlanExecutionBoundary = {
    tenantId: params.tenantId,
    workId: params.workId,
    planRevisionId: params.planRevisionId,
    currentPlanRevisionId: params.planRevisionId,
    planNodeId: params.node.id,
    nodeKind: params.node.kind,
    capability,
    ready: true,
    preconditionsValid: metadata !== undefined,
    humanOnly: explicitlyHumanOnly,
    authorityRequirement: metadata?.authorityRequirement ?? "human_attestation",
    providerAvailable: Boolean(metadata?.available && metadata.health !== "unavailable"),
    policyAllowed: Boolean(metadata?.modelProposable),
  };

  return withTenant(params.tenantId, async (db) => {
    // Lock in controller order and read only scheduling inputs. A full plan
    // graph, snapshot, decision payload or prior observation can be large.
    const [currentLoop] = await db.select({
      revision: workObjectiveLoops.revision, state: workObjectiveLoops.state,
      actionCount: workObjectiveLoops.actionCount, maxActions: workObjectiveLoops.maxActions,
      queryCount: workObjectiveLoops.queryCount, maxQueries: workObjectiveLoops.maxQueries,
      maxSteps: workObjectiveLoops.maxSteps, createdAt: workObjectiveLoops.createdAt, deadlineAt: workObjectiveLoops.deadlineAt,
    }).from(workObjectiveLoops).where(and(
      eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.workId, params.workId), eq(workObjectiveLoops.id, params.objectiveLoop.id),
    )).limit(1).for("share");
    if (!currentLoop || currentLoop.revision !== params.objectiveLoop.revision || ["blocked", "completed", "failed", "cancelled"].includes(currentLoop.state)) {
      return { status: "blocked", reason: "The Objective generation is no longer schedulable.", ineligibility: { objective: ["OBJECTIVE_REVISION_STALE"] } as Record<string, string[]> };
    }
    const [plan] = await db.select({
      id: workPlanRevisions.id, status: workPlanRevisions.status,
      verticalKey: sql<unknown>`${workPlanRevisions.planningSnapshot}->'verticalKey'`,
    }).from(workPlanRevisions).where(and(
      eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.workId, params.workId), eq(workPlanRevisions.id, params.planRevisionId),
    )).limit(1).for("share");
    if (!plan || plan.status !== "active") return { status: "blocked", reason: "The selected P6 PlanRevision is no longer current.", ineligibility: { plan: ["PLAN_SUPERSEDED"] } as Record<string, string[]> };
    const [objectiveStep] = await db.select({
      objectiveRevision: workObjectiveSteps.objectiveRevision, attemptNumber: workObjectiveSteps.attemptNumber,
      executionRole: workObjectiveSteps.executionRole, executionState: workObjectiveSteps.executionState,
      claimOwner: workObjectiveSteps.claimOwner,
      budgetReservedAt: workObjectiveSteps.budgetReservedAt,
      stepNumber: workObjectiveSteps.stepNumber,
    }).from(workObjectiveSteps).where(and(
      eq(workObjectiveSteps.tenantId, params.tenantId),
      eq(workObjectiveSteps.id, params.objectiveStepId),
      eq(workObjectiveSteps.objectiveLoopId, params.objectiveLoop.id),
      eq(workObjectiveSteps.workId, params.workId),
      eq(workObjectiveSteps.planRevisionId, params.planRevisionId),
      eq(workObjectiveSteps.planNodeId, params.node.id),
      sql`${workObjectiveSteps.completedAt} IS NULL`,
    )).limit(1).for("update");
    if (!objectiveStep) return { status: "blocked", reason: "The exact logical PlanNode attempt is no longer schedulable.", ineligibility: { step: ["PLAN_ATTEMPT_STALE"] } as Record<string, string[]> };
    if (objectiveStep.executionState === "reconciliation_required") {
      return { status: "blocked", reason: "Reconcile the previous action before dispatching another worker.", ineligibility: { effect: ["RECONCILIATION_REQUIRED"] } as Record<string, string[]> };
    }
    // Preserve the historical-null boundary.  A pre-Scope-1 step does not gain
    // synthetic generation truth merely because it is observed by the upgraded
    // runtime; kernel-reserved steps always carry the exact revision.
    const exactAttempt = objectiveStep.objectiveRevision !== null
      && objectiveStep.attemptNumber !== null
      && objectiveStep.executionRole === "node";
    const objectiveRevision = exactAttempt ? objectiveStep.objectiveRevision : null;
    // Historical pre-Scope-1 steps intentionally remain unattributed rather than
    // fabricating attempt 1. Newly reserved kernel steps always carry the exact
    // non-null attempt number.
    const nodeAttempt = exactAttempt ? objectiveStep.attemptNumber : null;
    if (objectiveRevision !== null && objectiveRevision !== currentLoop.revision) return { status: "blocked", reason: "The Objective revision changed before workforce assignment.", ineligibility: { step: ["OBJECTIVE_REVISION_STALE"] } as Record<string, string[]> };
    const [owner] = await db.select({
      assignment: workforceAssignments, profile: agentProfiles, revision: agentProfileRevisions,
      // The assignment already holds its reservation. Only other assignments
      // of the same kind and Work count against its profile's remaining budget.
      priorUsage: sql<number>`(SELECT count(*)::int FROM ${workforceAssignments} u
        WHERE u.tenant_id=${params.tenantId} AND u.work_id=${params.workId}
          AND u.agent_profile_id=${workforceAssignments.agentProfileId}
          AND u.node_kind=${params.node.kind} AND u.id<>${workforceAssignments.id})`,
      priorFailures: sql<number>`(SELECT count(*)::int FROM (
        SELECT agent_profile_id, state, failure FROM ${workforceAssignments}
        WHERE tenant_id=${params.tenantId} AND plan_revision_id=${params.planRevisionId} AND plan_node_id=${params.node.id}
        ORDER BY created_at DESC, id DESC LIMIT 100
      ) h WHERE h.agent_profile_id=${workforceAssignments.agentProfileId}
          AND h.state='failed' AND h.failure->>'code'='WORKER_EXECUTION_FAILED')`,
    }).from(workforceAssignments)
      .innerJoin(agentProfiles, and(eq(agentProfiles.tenantId, workforceAssignments.tenantId),
        eq(agentProfiles.id, workforceAssignments.agentProfileId)))
      .innerJoin(agentProfileRevisions, and(eq(agentProfileRevisions.tenantId, workforceAssignments.tenantId),
        eq(agentProfileRevisions.agentProfileId, agentProfiles.id), eq(agentProfileRevisions.id, workforceAssignments.agentRevisionId)))
      .where(and(
        eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.planRevisionId, params.planRevisionId),
        eq(workforceAssignments.planNodeId, params.node.id), inArray(workforceAssignments.state, [...ACTIVE_ASSIGNMENT_STATES]),
      )).limit(1);
    let existing = owner?.assignment;
    if (!existing && objectiveStep.claimOwner && ["running", "claimed"].includes(objectiveStep.executionState ?? "")) {
      // Profile and revision triggers retire the physical assignment directly.
      // Under the step lock, recover only its matching abandoned logical claim.
      const [prior] = await db.select().from(workforceAssignments).where(and(
        eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.workId, params.workId),
        eq(workforceAssignments.objectiveStepId, params.objectiveStepId),
        eq(workforceAssignments.planRevisionId, params.planRevisionId), eq(workforceAssignments.planNodeId, params.node.id),
      )).orderBy(desc(workforceAssignments.createdAt), desc(workforceAssignments.id)).limit(1);
      if (prior?.state === "reassigned" && (prior.reassignmentReason === "AGENT_DISABLED" || prior.reassignmentReason === "AGENT_REVISION_SUPERSEDED")) {
        if (await assignmentHasAmbiguousEffectTx(db, prior)) {
          await holdForReconciliationTx(db, prior);
          return { status: "blocked", reason: "Reconcile the previous action before dispatching another worker.", ineligibility: { effect: ["RECONCILIATION_REQUIRED"] } as Record<string, string[]> };
        }
        await releaseAssignmentStepTx(db, prior, objectiveStep.claimOwner);
      }
    }
    if (existing && (existing.objectiveStepId !== params.objectiveStepId || existing.capability !== capability
        || existing.nodeKind !== params.node.kind || existing.objectiveLoopId !== params.objectiveLoop.id)) {
      return { status: "blocked", reason: "Another logical attempt owns this PlanNode.", ineligibility: { step: ["PLAN_ATTEMPT_STALE"] } as Record<string, string[]> };
    }
    if (existing && (existing.state === "claimed" || existing.state === "running") && existing.leaseUntil && existing.leaseUntil <= new Date()) {
      if (await assignmentHasAmbiguousEffectTx(db, existing)) {
        await holdForReconciliationTx(db, existing);
        return { status: "blocked", reason: "The expired worker crossed an ambiguous external-effect boundary; reconciliation is required.", ineligibility: { effect: ["RECONCILIATION_REQUIRED"] } as Record<string, string[]> };
      }
      await db.update(workforceAssignments).set({
        state: "reassigned", completedAt: new Date(), leaseOwner: null, leaseUntil: null,
        reassignmentReason: "LEASE_EXPIRED", failure: { code: "LEASE_EXPIRED", priorLeaseOwner: existing.leaseOwner }, updatedAt: new Date(),
      }).where(and(eq(workforceAssignments.id, existing.id), eq(workforceAssignments.state, existing.state)));
      await releaseAssignmentStepTx(db, existing);
      existing = undefined;
    }
    // P6 counters reserve operations before execution. Equality is valid only
    // for an exact step that already holds its reservation. Read the persisted
    // counters under the generation lock, rather than the caller's snapshot.
    const globalBudgetExhausted = currentLoop.actionCount > currentLoop.maxActions
      || currentLoop.queryCount > currentLoop.maxQueries
      || (!objectiveStep.budgetReservedAt && params.node.kind === "action" && currentLoop.actionCount >= currentLoop.maxActions)
      || (!objectiveStep.budgetReservedAt && params.node.kind === "query" && currentLoop.queryCount >= currentLoop.maxQueries)
      || Date.now() >= currentLoop.deadlineAt.getTime();
    const candidateFor = (
      profile: typeof agentProfiles.$inferSelect,
      revision: typeof agentProfileRevisions.$inferSelect,
      usage: { currentLoad: number; actions: number; queries: number; repeatedFailures: number; preference: number },
    ): WorkforceCandidate => {
      const shapedRevision = revisionShape(revision);
      return {
        profile: profileShape(profile), revision: shapedRevision, currentLoad: usage.currentLoad,
        budgetUsage: {
          actions: usage.actions, queries: usage.queries, replans: 0, plannerCalls: 0,
          wallClockMs: 0, knownCostUsd: null, knownTokens: null,
        },
        p6BudgetCeilings: {
          maxActions: currentLoop.maxActions, maxQueries: currentLoop.maxQueries,
          maxReplans: currentLoop.maxSteps, maxPlannerCalls: currentLoop.maxSteps,
          maxWallClockMs: Math.max(1, currentLoop.deadlineAt.getTime() - currentLoop.createdAt.getTime()),
          maxKnownCostUsd: null, maxKnownTokens: null,
        },
        metric: null, routeAvailable: routeAvailable(shapedRevision.modelRoute),
        repeatedWorkerFailures: usage.repeatedFailures, promotedRoutingPreference: usage.preference,
      };
    };
    // A replay creates no new reservation. Validate the pinned owner and its
    // usage from one snapshot, without locking unrelated profiles. Physical
    // capacity is always enforced under the profile lock at claim time.
    const existingEligibility = existing && owner ? evaluateAssignmentEligibility(boundary,
      candidateFor(owner.profile, owner.revision, {
        actions: params.node.kind === "action" ? owner.priorUsage : 0,
        queries: params.node.kind === "query" ? owner.priorUsage : 0,
        repeatedFailures: owner.priorFailures, currentLoad: 0, preference: 0,
      })) : null;
    if (existing && !globalBudgetExhausted && existingEligibility?.eligible) {
      return { status: "assigned", assignment: existing, score: existing.assignmentScore as AssignmentScore, created: false };
    }
    if (existing && await assignmentHasAmbiguousEffectTx(db, existing)) {
      await holdForReconciliationTx(db, existing);
      return { status: "blocked", reason: "Reconcile the previous action before dispatching another worker.", ineligibility: { effect: ["RECONCILIATION_REQUIRED"] } as Record<string, string[]> };
    }
    if (globalBudgetExhausted) {
      if (existing) {
        await db.update(workforceAssignments).set({
          state: "reassigned", completedAt: new Date(), leaseOwner: null, leaseUntil: null,
          reassignmentReason: "AUTONOMY_BUDGET_EXHAUSTED", failure: { code: "AUTONOMY_BUDGET_EXHAUSTED" }, updatedAt: new Date(),
        }).where(and(eq(workforceAssignments.id, existing.id), inArray(workforceAssignments.state, [...ACTIVE_ASSIGNMENT_STATES])));
        await releaseAssignmentStepTx(db, existing);
      }
      return { status: "unassigned", reason: "The Objective's current global operation budget or deadline is exhausted.", ineligibility: { objective: ["AUTONOMY_BUDGET_EXHAUSTED"] } as Record<string, string[]> };
    }
    const profiles = await db.select({ profile: agentProfiles, revision: agentProfileRevisions }).from(agentProfiles)
      .innerJoin(agentProfileRevisions, and(eq(agentProfileRevisions.agentProfileId, agentProfiles.id), eq(agentProfileRevisions.tenantId, agentProfiles.tenantId)))
      .where(and(eq(agentProfiles.tenantId, params.tenantId), eq(agentProfiles.status, "enabled"), eq(agentProfileRevisions.status, "active")))
      .orderBy(asc(agentProfiles.id));
    if (profiles.length > 0) {
      // Serializes capacity reservations across different Work/Plan locks without
      // creating a global scheduler or an eventually-consistent load counter.
      await db.select({ id: agentProfiles.id }).from(agentProfiles)
        .where(and(
          eq(agentProfiles.tenantId, params.tenantId),
          inArray(agentProfiles.id, profiles.map((row) => row.profile.id)),
        ))
        .orderBy(asc(agentProfiles.id))
        .for("update");
    }
    const learningIds = profiles.map((row) => row.revision.learningRevisionId).filter((id): id is string => Boolean(id));
    // These reads share a transaction client and run serially on PostgreSQL.
    const loadRows = await db.select({ agentProfileId: workforceAssignments.agentProfileId, count: sql<number>`count(*)::int` }).from(workforceAssignments)
      .innerJoin(works, and(eq(works.tenantId, workforceAssignments.tenantId), eq(works.id, workforceAssignments.workId)))
      .where(and(eq(workforceAssignments.tenantId, params.tenantId),
        inArray(workforceAssignments.state, [...RUNNING_ASSIGNMENT_STATES]),
        notInArray(works.status, ["blocked", "completed", "failed", "cancelled"])))
      .groupBy(workforceAssignments.agentProfileId);
    const profileUsageRows = await db.select({
      agentProfileId: workforceAssignments.agentProfileId,
      actions: sql<number>`count(*) FILTER (WHERE ${workforceAssignments.nodeKind} = 'action')::int`,
      queries: sql<number>`count(*) FILTER (WHERE ${workforceAssignments.nodeKind} = 'query')::int`,
    }).from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.workId, params.workId),
    )).groupBy(workforceAssignments.agentProfileId);
    const historyRows = await db.select({
      id: workforceAssignments.id, agentProfileId: workforceAssignments.agentProfileId, state: workforceAssignments.state,
      failure: workforceAssignments.failure, reassignmentReason: workforceAssignments.reassignmentReason,
    })
      .from(workforceAssignments).where(and(eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.planRevisionId, params.planRevisionId), eq(workforceAssignments.planNodeId, params.node.id)))
      .orderBy(desc(workforceAssignments.createdAt), desc(workforceAssignments.id)).limit(100);
    const promotedLearningRows = learningIds.length > 0
      ? await db.select({ id: learningRevisions.id, guidance: learningRevisions.guidance }).from(learningRevisions)
        .where(and(eq(learningRevisions.tenantId, params.tenantId), inArray(learningRevisions.id, learningIds)))
      : [];
    const loads = new Map(loadRows.map((row) => [row.agentProfileId, row.count]));
    const profileUsage = new Map(profileUsageRows.map((row) => [row.agentProfileId, row]));
    const contextClass = `${typeof plan.verticalKey === "string" ? plan.verticalKey : "unknown"}:${params.node.kind}`;
    const promotedLearning = new Map(promotedLearningRows.map((row) => [row.id, row.guidance as { routingPreferences?: Record<string, number> }]));
    const repeatedFailures = new Map<string, number>();
    for (const row of historyRows) {
      const code = row.failure && typeof row.failure === "object" && !Array.isArray(row.failure)
        ? String((row.failure as Record<string, unknown>).code ?? "") : "";
      if (row.state === "failed" && code === "WORKER_EXECUTION_FAILED") {
        repeatedFailures.set(row.agentProfileId, (repeatedFailures.get(row.agentProfileId) ?? 0) + 1);
      }
    }
    const candidates = profiles.map(({ profile, revision }) => candidateFor(profile, revision, {
      currentLoad: loads.get(profile.id) ?? 0,
      actions: profileUsage.get(profile.id)?.actions ?? 0,
      queries: profileUsage.get(profile.id)?.queries ?? 0,
      repeatedFailures: repeatedFailures.get(profile.id) ?? 0,
      preference: revision.learningRevisionId
        ? promotedLearning.get(revision.learningRevisionId)?.routingPreferences?.[capability] ?? 0
        : 0,
    }));
    if (existing) {
      const currentCandidate = candidates.find((candidate) => candidate.profile.id === existing!.agentProfileId && candidate.revision.id === existing!.agentRevisionId);
      const reasons = existingEligibility?.reasons ?? ["REVISION_INACTIVE"];
      const reassignmentReason: WorkforceReassignmentReason = reasons.includes("MODEL_ROUTE_UNAVAILABLE") ? "MODEL_ROUTE_UNAVAILABLE"
        : reasons.includes("AUTONOMY_BUDGET_EXHAUSTED") ? "AUTONOMY_BUDGET_EXHAUSTED"
          : reasons.includes("REPEATED_WORKER_FAILURE") ? "REPEATED_WORKER_FAILURE"
            : reasons.includes("PLAN_SUPERSEDED") ? "PLAN_SUPERSEDED"
              : "AGENT_REVISION_SUPERSEDED";
      await db.update(workforceAssignments).set({
        state: "reassigned", completedAt: new Date(), leaseOwner: null, leaseUntil: null,
        reassignmentReason, failure: { code: reassignmentReason, eligibility: reasons }, updatedAt: new Date(),
      }).where(and(eq(workforceAssignments.id, existing.id), inArray(workforceAssignments.state, [...ACTIVE_ASSIGNMENT_STATES])));
      await releaseAssignmentStepTx(db, existing);
      existing = undefined;
      for (const candidate of candidates) {
        if (candidate.profile.id === currentCandidate?.profile.id) candidate.currentLoad = Math.max(0, candidate.currentLoad - 1);
      }
    }
    const evaluations = candidates.map((candidate) => ({ candidate, eligibility: evaluateAssignmentEligibility(boundary, candidate) }));
    const available = evaluations.filter(({ eligibility }) => eligibility.eligible);
    const capacityOnly = evaluations.filter(({ eligibility }) =>
      eligibility.reasons.length === 1 && eligibility.reasons[0] === "CONCURRENCY_LIMIT_REACHED");
    // Replaying a valid assignment requires only hard checks. For a new
    // assignment score only the workers that can participate in this ranking.
    const contenders = available.length ? available : capacityOnly;
    if (contenders.length) {
      const metrics = await routingMetrics(db, boundary, contextClass, contenders.map(({ candidate }) => candidate.revision.id));
      for (const { candidate } of contenders) candidate.metric = metrics.get(candidate.revision.id) ?? null;
    }
    // A saturated profile can own a queued assignment. Capacity is a temporary
    // physical claim constraint, not a terminal decision about the Work.
    const ranked = available.length
      ? rankEligibleWorkers(boundary, available.map(({ candidate }) => candidate))
      : rankEligibleWorkers(boundary, capacityOnly.map(({ candidate }) => ({ ...candidate, currentLoad: 0 })))
        .map(item => ({
          ...item, score: { ...item.score, currentLoad: loads.get(item.candidate.profile.id) ?? 0 },
        })).sort((left, right) => compareAssignmentScores(left.score, right.score));
    if (ranked.length === 0) {
      const ineligibility = Object.fromEntries(evaluations.map(({ candidate, eligibility }) => [candidate.profile.id, eligibility.reasons]));
      return {
        status: explicitlyHumanOnly ? "human_required" : "unassigned",
        reason: explicitlyHumanOnly ? `PlanNode capability ${capability} is human-only.` : `No enabled AgentProfileRevision is eligible for ${capability}.`,
        ineligibility,
      };
    }
    const winner = ranked[0]!;
    const previous = historyRows[0];
    const [assignment] = await db.insert(workforceAssignments).values({
      tenantId: params.tenantId,
      workId: params.workId,
      planRevisionId: params.planRevisionId,
      planNodeId: params.node.id,
      objectiveLoopId: params.objectiveLoop.id,
      objectiveStepId: params.objectiveStepId,
      objectiveRevision,
      nodeAttempt,
      agentProfileId: winner.candidate.profile.id,
      agentRevisionId: winner.candidate.revision.id,
      capability,
      nodeKind: params.node.kind,
      state: "queued",
      budgetSnapshot: {
        p6: winner.candidate.p6BudgetCeilings,
        profile: winner.candidate.revision.autonomyLimits,
        usage: winner.candidate.budgetUsage,
      },
      assignmentReason: `Eligible exact capability ${capability}; deterministic lexicographic rank selected ${winner.candidate.profile.id}.`,
      assignmentScore: winner.score,
      previousAssignmentId: previous?.id ?? null,
      reassignmentReason: previous ? String(previous.reassignmentReason ?? (previous.failure && (previous.failure as Record<string, unknown>).code) ?? "PRIOR_ASSIGNMENT_TERMINAL") : null,
    }).returning();
    if (!assignment) throw new Error("Unable to persist WorkforceAssignment");
    await db.insert(jobs).values({
      tenantId: params.tenantId,
      type: "run_workforce_assignment",
      payload: {
        tenantId: params.tenantId,
        workId: params.workId,
        objectiveLoopId: params.objectiveLoop.id,
        expectedRevision: params.objectiveLoop.revision,
        expectedStepNumber: objectiveStep.stepNumber,
        workforceAssignmentId: assignment.id,
      },
      idempotencyKey: `workforce:${assignment.id}:attempt:1`,
      lane: "interactive",
      // The checks and waits of these Outcome Packs are continuations of the
      // original interactive controller. New planning cannot jump that queue.
      priority: params.node.kind === "action" ? 20 : sql<number>`CASE WHEN EXISTS (
        SELECT 1 FROM ${outcomePackRuns}
        WHERE ${outcomePackRuns.tenantId}=${params.tenantId} AND ${outcomePackRuns.workId}=${params.workId}
          AND ${outcomePackRuns.packId} IN ('deal_request_resolution','critical_deal_dependency_resolution','deal_to_verified_closing_readiness')
      ) THEN 100 ELSE 20 END`,
    }).onConflictDoNothing();
    return { status: "assigned", assignment, score: winner.score, created: true };
  });
}

/** Preserve the same Step -> Assignment lock order as claim and heartbeat.
 * Assignment identity is immutable. Recheck ownership when locking it next. */
async function lockAssignmentStepTx(db: Db, tenantId: string, assignmentId: string, leaseOwner?: string) {
  const identity = db.select({ id: workforceAssignments.objectiveStepId }).from(workforceAssignments).where(and(
    eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.id, assignmentId),
    leaseOwner === undefined ? undefined : eq(workforceAssignments.leaseOwner, leaseOwner),
  ));
  const [step] = await db.select({
    id: workObjectiveSteps.id, completedAt: workObjectiveSteps.completedAt, executionRole: workObjectiveSteps.executionRole,
    iterationOutcome: workObjectiveSteps.iterationOutcome, domainActionId: workObjectiveSteps.domainActionId,
    failure: workObjectiveSteps.failure, decisionReason: workObjectiveSteps.decisionReason,
    claimOwner: workObjectiveSteps.claimOwner, stepNumber: workObjectiveSteps.stepNumber,
  }).from(workObjectiveSteps).where(and(
    eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, identity),
  )).limit(1).for("update");
  return step;
}

async function releaseAssignmentStepTx(db: Db, assignment: typeof workforceAssignments.$inferSelect, owner = assignment.leaseOwner) {
  if (!owner || !assignment.objectiveStepId) return;
  await db.update(workObjectiveSteps).set({ executionState: "scheduled", claimOwner: null, claimUntil: null }).where(and(
    eq(workObjectiveSteps.tenantId, assignment.tenantId), eq(workObjectiveSteps.id, assignment.objectiveStepId),
    eq(workObjectiveSteps.claimOwner, owner), inArray(workObjectiveSteps.executionState, ["claimed", "running"]),
    sql`${workObjectiveSteps.completedAt} IS NULL`,
  ));
}

/** Human-governed relinquishment. The next ObjectiveLoop pass creates a new
 * immutable assignment by normal eligibility/ranking; ownership is never
 * overwritten and an in-flight old worker is fenced by assignment state. */
export async function reassignWorkforceAssignment(params: {
  tenantId: string;
  assignmentId: string;
  actor: TenantContext;
  note?: string;
}): Promise<typeof workforceAssignments.$inferSelect> {
  if (!params.actor.employeeId || params.actor.employeeId !== params.actor.userId || params.actor.tenantId !== params.tenantId) {
    throw new Error("Workforce reassignment requires an authenticated human employee in the same tenant");
  }
  const allowed = await canExerciseAuthority(params.actor, {
    operation: "action",
    capability: "workforce:reassign_agent",
    resource: { type: "workforce_assignment", id: params.assignmentId },
    risk: "medium",
  }).catch(() => false);
  if (!allowed) throw new Error("Current human authority cannot reassign AI workers");
  const note = params.note?.trim();
  if (note && Buffer.byteLength(note, "utf8") > 2_000) throw new Error("Workforce reassignment note exceeds the governed bound");
  return withTenant(params.tenantId, async (db) => {
    const step = await lockAssignmentStepTx(db, params.tenantId, params.assignmentId);
    const [assignment] = await db.select().from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.id, params.assignmentId),
    )).limit(1).for("update");
    if (!assignment) throw new Error("WorkforceAssignment was not found in the authenticated tenant");
    if (assignment.state === "reassigned" && assignment.reassignmentReason === "OPERATOR_REQUESTED") return assignment;
    if (![...ACTIVE_ASSIGNMENT_STATES].includes(assignment.state as (typeof ACTIVE_ASSIGNMENT_STATES)[number])) {
      throw new Error(`Terminal WorkforceAssignment cannot be reassigned from ${assignment.state}`);
    }
    const [updated] = await db.update(workforceAssignments).set({
      state: "reassigned",
      completedAt: new Date(),
      leaseOwner: null,
      leaseUntil: null,
      reassignmentReason: "OPERATOR_REQUESTED",
      failure: { code: "OPERATOR_REQUESTED", actorId: params.actor.employeeId, ...(note ? { note } : {}) },
      updatedAt: new Date(),
    }).where(and(eq(workforceAssignments.id, assignment.id), inArray(workforceAssignments.state, [...ACTIVE_ASSIGNMENT_STATES]))).returning();
    if (!updated) throw new Error("WorkforceAssignment reassignment lost its ownership race");
    if (step && !step.completedAt && step.claimOwner === assignment.leaseOwner) {
      if (await assignmentHasAmbiguousEffectTx(db, assignment)) {
        // The operator relinquished this worker, not the uncertainty about
        // what the destination already did. Preserve the operator's record.
        await holdForReconciliationTx(db, updated);
        return updated;
      }
      await releaseAssignmentStepTx(db, assignment);
    }
    if (updated.objectiveLoopId) {
      const [loop] = await db.select({ id: workObjectiveLoops.id, revision: workObjectiveLoops.revision, state: workObjectiveLoops.state })
        .from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, params.tenantId), eq(workObjectiveLoops.id, updated.objectiveLoopId))).limit(1);
      if (loop && !["blocked", "completed", "failed", "cancelled"].includes(loop.state)) {
        await db.insert(jobs).values({
          tenantId: params.tenantId,
          type: "run_objective_iteration",
          payload: {
            tenantId: params.tenantId,
            workId: updated.workId,
            objectiveLoopId: loop.id,
            expectedRevision: loop.revision,
            workforceRecoveryAssignmentId: updated.id,
            ...(!step?.completedAt && step ? { expectedStepNumber: step.stepNumber } : {}),
          },
          idempotencyKey: `workforce-operator-reassign:${updated.id}`,
          lane: "interactive",
          priority: 25,
        }).onConflictDoNothing();
      }
    }
    return updated;
  });
}

export type WorkforceClaimResult =
  | { status: "claimed"; assignment: typeof workforceAssignments.$inferSelect; leaseOwner: string }
  | { status: "capacity" | "busy" | "expired" | "reassigned" | "reconciliation_required" | "invalid" | "terminal"; reason: string };

async function assignmentHasAmbiguousEffectTx(db: Db, assignment: typeof workforceAssignments.$inferSelect): Promise<boolean> {
  if (assignment.nodeKind !== "action" || (!assignment.domainActionId && !assignment.objectiveStepId)) return false;
  const actions = await db.select({
    status: domainActions.status, effectStatus: businessEffects.status,
  }).from(domainActions).leftJoin(businessEffects, and(
    eq(businessEffects.tenantId, domainActions.tenantId), eq(businessEffects.domainActionId, domainActions.id),
  )).where(and(
    eq(domainActions.tenantId, assignment.tenantId), eq(domainActions.workId, assignment.workId),
    // A crash can leave the action's step link committed before finishIteration
    // has recorded the reverse link on the step or the assignment.
    assignment.domainActionId ? eq(domainActions.id, assignment.domainActionId) :
      sql`(${domainActions.objectiveStepId} = ${assignment.objectiveStepId} OR ${domainActions.id} = (
        SELECT s.domain_action_id FROM ${workObjectiveSteps} s
        WHERE s.tenant_id = ${assignment.tenantId} AND s.id = ${assignment.objectiveStepId}
      ))`,
  ));
  return actions.some(action => action.status === "executing"
    || (action.status === "completed" && action.effectStatus !== "verified")
    || ["executing", "executed", "partially_verified", "unverified", "reconciliation_required"].includes(action.effectStatus ?? ""));
}

async function holdForReconciliationTx(db: Db, assignment: typeof workforceAssignments.$inferSelect) {
  const failure = { code: "AMBIGUOUS_EXTERNAL_OUTCOME", recovery: "RECONCILE" };
  if (assignment.state !== "reassigned") {
    await db.update(workforceAssignments).set({
      state: "waiting", leaseOwner: null, leaseUntil: null,
      failure: { ...failure, priorLeaseOwner: assignment.leaseOwner }, updatedAt: new Date(),
    }).where(and(eq(workforceAssignments.tenantId, assignment.tenantId), eq(workforceAssignments.id, assignment.id),
      eq(workforceAssignments.state, assignment.state)));
  }
  if (assignment.objectiveStepId) await db.update(workObjectiveSteps).set({
    executionState: "reconciliation_required", claimOwner: null, claimUntil: null, failure,
  }).where(and(eq(workObjectiveSteps.tenantId, assignment.tenantId), eq(workObjectiveSteps.id, assignment.objectiveStepId),
    sql`${workObjectiveSteps.completedAt} IS NULL`));
}

export async function claimWorkforceAssignment(params: {
  tenantId: string;
  assignmentId: string;
  leaseOwner?: string;
}): Promise<WorkforceClaimResult> {
  const owner = params.leaseOwner ?? randomUUID();
  return withTenant(params.tenantId, async (db) => {
    // Take compatible generation locks before physical ownership. Independent
    // workers share Objective/Plan locks; control and scheduler transitions take
    // exclusive locks in this same Objective -> Plan -> Step -> Assignment order.
    // Reading identity first is safe because assignment history cannot be deleted.
    const [identity] = await db.select({
      state: workforceAssignments.state,
      leaseOwner: workforceAssignments.leaseOwner,
      leaseUntil: workforceAssignments.leaseUntil,
      planRevisionId: workforceAssignments.planRevisionId,
      objectiveLoopId: workforceAssignments.objectiveLoopId,
      objectiveStepId: workforceAssignments.objectiveStepId,
      agentProfileId: workforceAssignments.agentProfileId,
    }).from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId),
      eq(workforceAssignments.id, params.assignmentId),
    )).limit(1);
    if (!identity) return { status: "invalid", reason: "Assignment is not in the authenticated tenant." };
    // Reject a competing delivery at the committed snapshot. A refusal
    // grants no authority. Every actual grant still checks all locked rows.
    if ((identity.state === "running" || identity.state === "claimed") && identity.leaseOwner !== owner
        && identity.leaseUntil && identity.leaseUntil > new Date()) {
      return { status: "busy", reason: "Assignment has a current lease owner." };
    }
    if (identity.objectiveLoopId) {
      await db.execute(sql`SELECT id FROM ${workObjectiveLoops} WHERE ${workObjectiveLoops.tenantId}=${params.tenantId} AND ${workObjectiveLoops.id}=${identity.objectiveLoopId} FOR SHARE`);
    }
    await db.execute(sql`SELECT id FROM ${workPlanRevisions} WHERE ${workPlanRevisions.tenantId}=${params.tenantId} AND ${workPlanRevisions.id}=${identity.planRevisionId} FOR SHARE`);
    if (identity.objectiveStepId) {
      await db.execute(sql`SELECT id FROM ${workObjectiveSteps} WHERE ${workObjectiveSteps.tenantId}=${params.tenantId} AND ${workObjectiveSteps.id}=${identity.objectiveStepId} FOR UPDATE`);
    }
    // Serialize grants of physical capacity across Work in this profile. The
    // assignment transaction follows the same profile-before-assignment order.
    await db.execute(sql`SELECT id FROM ${agentProfiles} WHERE ${agentProfiles.tenantId}=${params.tenantId}
      AND ${agentProfiles.id}=${identity.agentProfileId} FOR NO KEY UPDATE`);
    // Read the current row under the same lock, after the profile lock.
    let [assignment] = await db.select().from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId),
      eq(workforceAssignments.id, params.assignmentId),
    )).limit(1).for("update");
    if (!assignment) return { status: "invalid", reason: "Assignment is not in the authenticated tenant." };
    if (["completed", "failed", "cancelled", "reassigned"].includes(assignment.state)) return { status: "terminal", reason: `Assignment is ${assignment.state}.` };
    const leased = assignment.state === "claimed" || assignment.state === "running";
    if (leased && assignment.leaseUntil && assignment.leaseUntil > new Date()) {
      if (assignment.leaseOwner !== owner) return { status: "busy", reason: "Assignment has a current lease owner." };
    } else if (leased) {
      // An expired worker cannot turn a replay into a new grant, even when
      // the delivery carries its original owner token.
      if (await assignmentHasAmbiguousEffectTx(db, assignment)) {
        await holdForReconciliationTx(db, assignment);
        return { status: "reconciliation_required", reason: "The expired lease crossed an ambiguous external-effect boundary; reconciliation is required and retry is forbidden." };
      }
      await db.update(workforceAssignments).set({
        state: "reassigned", completedAt: new Date(), leaseOwner: null, leaseUntil: null,
        reassignmentReason: "LEASE_EXPIRED", failure: { code: "LEASE_EXPIRED", priorLeaseOwner: assignment.leaseOwner }, updatedAt: new Date(),
      }).where(eq(workforceAssignments.id, assignment.id));
      await releaseAssignmentStepTx(db, assignment);
      return { status: "expired", reason: "Expired assignment was preserved as reassignment history." };
    }
    const [scope] = await db.select({
      planStatus: workPlanRevisions.status,
      profileStatus: agentProfiles.status,
      revisionStatus: agentProfileRevisions.status,
      revisionProfileId: agentProfileRevisions.agentProfileId,
      modelRoute: agentProfileRevisions.modelRoute,
      autonomyLimits: agentProfileRevisions.autonomyLimits,
      maxConcurrentAssignments: agentProfileRevisions.maxConcurrentAssignments,
      loopActionCount: workObjectiveLoops.actionCount,
      loopQueryCount: workObjectiveLoops.queryCount,
      loopStepCount: workObjectiveLoops.stepCount,
      loopMaxActions: workObjectiveLoops.maxActions,
      loopMaxQueries: workObjectiveLoops.maxQueries,
      loopMaxSteps: workObjectiveLoops.maxSteps,
      loopCreatedAt: workObjectiveLoops.createdAt,
      loopDeadlineAt: workObjectiveLoops.deadlineAt,
      loopRevision: workObjectiveLoops.revision,
      loopState: workObjectiveLoops.state,
      workStatus: works.status,
      stepObjectiveRevision: workObjectiveSteps.objectiveRevision,
      stepAttemptNumber: workObjectiveSteps.attemptNumber,
      stepExecutionRole: workObjectiveSteps.executionRole,
      stepExecutionState: workObjectiveSteps.executionState,
      stepClaimOwner: workObjectiveSteps.claimOwner,
      stepClaimUntil: workObjectiveSteps.claimUntil,
      stepCompletedAt: workObjectiveSteps.completedAt,
      stepBudgetReservedAt: workObjectiveSteps.budgetReservedAt,
    }).from(workforceAssignments)
      .innerJoin(workPlanRevisions, eq(workPlanRevisions.id, workforceAssignments.planRevisionId))
      .innerJoin(agentProfiles, eq(agentProfiles.id, workforceAssignments.agentProfileId))
      .innerJoin(agentProfileRevisions, eq(agentProfileRevisions.id, workforceAssignments.agentRevisionId))
      .innerJoin(workObjectiveLoops, and(
        eq(workObjectiveLoops.id, workforceAssignments.objectiveLoopId),
        eq(workObjectiveLoops.tenantId, workforceAssignments.tenantId),
      ))
      .innerJoin(workObjectiveSteps, and(
        eq(workObjectiveSteps.id, workforceAssignments.objectiveStepId),
        eq(workObjectiveSteps.tenantId, workforceAssignments.tenantId),
      ))
      .innerJoin(works, and(eq(works.id, workforceAssignments.workId), eq(works.tenantId, workforceAssignments.tenantId)))
      .where(and(eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.id, assignment.id))).limit(1);
    if (scope?.stepExecutionState === "reconciliation_required") {
      return { status: "reconciliation_required", reason: "Reconcile the previous action before dispatching another worker." };
    }
    if (assignment.state === "waiting") return { status: "busy", reason: "Assignment is waiting for a durable observation." };
    if (!scope || scope.planStatus !== "active" || scope.profileStatus !== "enabled" || scope.revisionStatus !== "active" || scope.revisionProfileId !== assignment.agentProfileId
      || scope.stepCompletedAt !== null || ["blocked", "completed", "failed", "cancelled"].includes(scope.loopState)
      || ["completed", "failed", "cancelled"].includes(scope.workStatus)
      || (assignment.objectiveRevision !== null && assignment.objectiveRevision !== scope.loopRevision)
      || (scope.stepObjectiveRevision !== null && scope.stepObjectiveRevision !== scope.loopRevision)
      || (assignment.nodeAttempt !== null && assignment.nodeAttempt !== scope.stepAttemptNumber)) {
      if (assignment.state === "running" && await assignmentHasAmbiguousEffectTx(db, assignment)) {
        await holdForReconciliationTx(db, assignment);
        return { status: "reconciliation_required", reason: "Reconcile the previous action before dispatching another worker." };
      }
      await releaseAssignmentStepTx(db, assignment);
      await db.update(workforceAssignments).set({ state: "cancelled", completedAt: new Date(), leaseOwner: null, leaseUntil: null, failure: { code: "ASSIGNMENT_SCOPE_STALE" }, updatedAt: new Date() }).where(eq(workforceAssignments.id, assignment.id));
      return { status: "invalid", reason: "Assignment plan/profile/revision is no longer current." };
    }
    const limits = effectiveAutonomyLimits(
      scope.autonomyLimits as AgentAutonomyLimits,
      {
        maxActions: scope.loopMaxActions,
        maxQueries: scope.loopMaxQueries,
        maxReplans: scope.loopMaxSteps,
        maxPlannerCalls: scope.loopMaxSteps,
        maxWallClockMs: Math.max(1, scope.loopDeadlineAt.getTime() - scope.loopCreatedAt.getTime()),
        maxKnownCostUsd: null,
        maxKnownTokens: null,
      },
    );
    const [profileUsage] = await db.select({
      actions: sql<number>`count(*) FILTER (WHERE ${workforceAssignments.nodeKind} = 'action')::int`,
      queries: sql<number>`count(*) FILTER (WHERE ${workforceAssignments.nodeKind} = 'query')::int`,
    }).from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId),
      eq(workforceAssignments.workId, assignment.workId),
      eq(workforceAssignments.agentProfileId, assignment.agentProfileId),
    ));
    // The current assignment was already reserved, so equality is allowed at
    // claim. A stale or over-reserved claim still fails closed. Wall time is
    // measured from this assignment, not from a Work that may await humans for
    // days; the Objective deadline remains an independent global boundary.
    const budgetExhausted = (assignment.nodeKind === "action" && (profileUsage?.actions ?? 0) > limits.maxActions)
      || (assignment.nodeKind === "query" && (profileUsage?.queries ?? 0) > limits.maxQueries)
      || scope.loopActionCount > scope.loopMaxActions
      || scope.loopQueryCount > scope.loopMaxQueries
      || (!scope.stepBudgetReservedAt && assignment.nodeKind === "action" && scope.loopActionCount >= scope.loopMaxActions)
      || (!scope.stepBudgetReservedAt && assignment.nodeKind === "query" && scope.loopQueryCount >= scope.loopMaxQueries)
      || Date.now() >= scope.loopDeadlineAt.getTime()
      || Math.max(0, Date.now() - assignment.createdAt.getTime()) >= limits.maxWallClockMs;
    const reassignmentReason: WorkforceReassignmentReason | null = !routeAvailable(scope.modelRoute as AgentModelRoute)
      ? "MODEL_ROUTE_UNAVAILABLE"
      : budgetExhausted
        ? "AUTONOMY_BUDGET_EXHAUSTED"
        : null;
    if (reassignmentReason) {
      if (assignment.state === "running" && await assignmentHasAmbiguousEffectTx(db, assignment)) {
        await holdForReconciliationTx(db, assignment);
        return { status: "reconciliation_required", reason: "Reconcile the previous action before dispatching another worker." };
      }
      await releaseAssignmentStepTx(db, assignment);
      await db.update(workforceAssignments).set({
        state: "reassigned",
        completedAt: new Date(),
        leaseOwner: null,
        leaseUntil: null,
        reassignmentReason,
        failure: { code: reassignmentReason, detectedAt: "claim" },
        updatedAt: new Date(),
      }).where(and(eq(workforceAssignments.id, assignment.id), inArray(workforceAssignments.state, [...ACTIVE_ASSIGNMENT_STATES])));
      return { status: "reassigned", reason: `Assignment relinquished at claim: ${reassignmentReason}.` };
    }
    if (assignment.state === "running") {
      if (scope.stepClaimOwner !== owner || !scope.stepClaimUntil || scope.stepClaimUntil <= new Date()
          || !assignment.leaseUntil || assignment.leaseUntil <= new Date()) {
        return { status: "invalid", reason: "The running worker no longer owns both leases." };
      }
      // Duplicate deliveries do not renew either lease. Only the heartbeat
      // may move the physical and logical deadlines together.
      if (scope.stepExecutionState === "running") return { status: "claimed", assignment, leaseOwner: owner };
    }
    if (assignment.state === "queued") {
      const [physical] = await db.select({ count: sql<number>`count(*)::int` }).from(workforceAssignments).where(and(
        eq(workforceAssignments.tenantId, params.tenantId),
        eq(workforceAssignments.agentProfileId, assignment.agentProfileId),
        inArray(workforceAssignments.state, ["claimed", "running"]),
      ));
      if ((physical?.count ?? 0) >= scope.maxConcurrentAssignments) {
        return { status: "capacity", reason: "The eligible worker profile is temporarily at its physical assignment limit." };
      }
    }
    const leaseUntil = new Date(Date.now() + WORKFORCE_LEASE_MS);
    if (assignment.state === "queued") {
      [assignment] = await db.update(workforceAssignments).set({ state: "claimed", attempt: assignment.attempt + 1, leaseOwner: owner, leaseUntil, startedAt: assignment.startedAt ?? new Date(), updatedAt: new Date() })
        .where(and(eq(workforceAssignments.id, assignment.id), eq(workforceAssignments.state, "queued"))).returning();
    }
    if (!assignment) return { status: "busy", reason: "Another worker claimed the assignment." };
    if (assignment.state === "claimed") {
      [assignment] = await db.update(workforceAssignments).set({ state: "running", leaseOwner: owner, leaseUntil, updatedAt: new Date() })
        .where(and(eq(workforceAssignments.id, assignment.id), eq(workforceAssignments.state, "claimed"), eq(workforceAssignments.leaseOwner, owner))).returning();
    }
    if (!assignment || assignment.leaseOwner !== owner) return { status: "busy", reason: "Another worker owns the assignment lease." };
    const [claimedStep] = await db.update(workObjectiveSteps).set({
      executionState: "running",
      claimOwner: owner,
      claimUntil: assignment.leaseUntil,
      claimedAt: sql`coalesce(${workObjectiveSteps.claimedAt}, now())`,
    }).where(and(
      eq(workObjectiveSteps.tenantId, params.tenantId),
      eq(workObjectiveSteps.id, assignment.objectiveStepId!),
      eq(workObjectiveSteps.planRevisionId, assignment.planRevisionId),
      eq(workObjectiveSteps.planNodeId, assignment.planNodeId),
      sql`${workObjectiveSteps.completedAt} IS NULL`,
      sql`(${workObjectiveSteps.claimOwner} IS NULL OR ${workObjectiveSteps.claimOwner}=${owner})`,
    )).returning({ id: workObjectiveSteps.id });
    if (!claimedStep) {
      await db.update(workforceAssignments).set({ state: "cancelled", completedAt: new Date(), leaseOwner: null, leaseUntil: null, failure: { code: "LOGICAL_ATTEMPT_CLAIM_LOST" }, updatedAt: new Date() }).where(eq(workforceAssignments.id, assignment.id));
      return { status: "invalid", reason: "The physical worker could not claim the exact durable logical attempt." };
    }
    return { status: "claimed", assignment, leaseOwner: owner };
  });
}

export async function renewWorkforceAssignmentLease(tenantId: string, assignmentId: string, leaseOwner: string): Promise<boolean> {
  return withTenant(tenantId, async db => {
    // Lock the logical step before the physical assignment, as in claim.
    // Evaluate expiry after waiting on both locks. A failed heartbeat must
    // never extend just the physical lease and delay the next attempt.
    const result = await transactionClient(db).query(`
      WITH step AS MATERIALIZED (
        SELECT s.id, s.claim_until
        FROM finnor_os.work_objective_steps s
        JOIN finnor_os.workforce_assignments a ON a.tenant_id=s.tenant_id AND a.objective_step_id=s.id
        WHERE s.tenant_id=$1 AND a.id=$2 AND s.claim_owner=$3
          AND s.execution_state='running' AND s.completed_at IS NULL
        FOR UPDATE OF s
      ), locked AS MATERIALIZED (
        SELECT a.id, a.lease_until, step.claim_until
        FROM step JOIN finnor_os.workforce_assignments a ON a.objective_step_id=step.id
        WHERE a.tenant_id=$1 AND a.id=$2 AND a.lease_owner=$3 AND a.state IN ('claimed','running')
        FOR UPDATE OF a
      ), renewed AS (
        UPDATE finnor_os.workforce_assignments a
        SET lease_until=clock_timestamp() + $4::int * interval '1 millisecond', updated_at=clock_timestamp()
        FROM locked l WHERE a.tenant_id=$1 AND a.id=l.id
          AND l.lease_until>clock_timestamp() AND l.claim_until>clock_timestamp()
        RETURNING a.objective_step_id, a.lease_until
      )
      UPDATE finnor_os.work_objective_steps s SET claim_until=r.lease_until
      FROM renewed r WHERE s.tenant_id=$1 AND s.id=r.objective_step_id
    `, [tenantId, assignmentId, leaseOwner, WORKFORCE_LEASE_MS]);
    return result.rowCount === 1;
  });
}

export async function isWorkforceAssignmentCurrent(params: { tenantId: string; assignmentId: string; leaseOwner: string; planRevisionId: string; planNodeId: string; agentRevisionId: string }): Promise<boolean> {
  const [row] = await withTenant(params.tenantId, (db) => db.select({ id: workforceAssignments.id }).from(workforceAssignments)
    .innerJoin(workPlanRevisions, and(eq(workPlanRevisions.id, workforceAssignments.planRevisionId), eq(workPlanRevisions.tenantId, workforceAssignments.tenantId)))
    .innerJoin(agentProfileRevisions, and(eq(agentProfileRevisions.id, workforceAssignments.agentRevisionId), eq(agentProfileRevisions.tenantId, workforceAssignments.tenantId)))
    .innerJoin(agentProfiles, and(eq(agentProfiles.id, workforceAssignments.agentProfileId), eq(agentProfiles.tenantId, workforceAssignments.tenantId)))
    .innerJoin(workObjectiveLoops, and(eq(workObjectiveLoops.id, workforceAssignments.objectiveLoopId), eq(workObjectiveLoops.tenantId, workforceAssignments.tenantId)))
    .innerJoin(workObjectiveSteps, and(eq(workObjectiveSteps.id, workforceAssignments.objectiveStepId), eq(workObjectiveSteps.tenantId, workforceAssignments.tenantId)))
    .innerJoin(works, and(eq(works.id, workforceAssignments.workId), eq(works.tenantId, workforceAssignments.tenantId)))
    .where(and(
      eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.id, params.assignmentId), eq(workforceAssignments.state, "running"),
      eq(workforceAssignments.leaseOwner, params.leaseOwner), sql`${workforceAssignments.leaseUntil} > now()`,
      eq(workforceAssignments.planRevisionId, params.planRevisionId), eq(workforceAssignments.planNodeId, params.planNodeId), eq(workforceAssignments.agentRevisionId, params.agentRevisionId),
      eq(workPlanRevisions.status, "active"), eq(agentProfileRevisions.status, "active"), eq(agentProfiles.status, "enabled"),
      sql`${workObjectiveLoops.state} NOT IN ('blocked','completed','failed','cancelled')`,
      sql`(
        (${workforceAssignments.objectiveRevision} IS NULL
          AND ${workforceAssignments.nodeAttempt} IS NULL
          AND (
            (${workObjectiveSteps.objectiveRevision} IS NULL AND ${workObjectiveSteps.executionRole} IS NULL)
            OR (${workObjectiveSteps.objectiveRevision}=${workObjectiveLoops.revision} AND ${workObjectiveSteps.executionRole}='controller')
          ))
        OR
        (${workObjectiveLoops.revision}=${workforceAssignments.objectiveRevision}
          AND ${workObjectiveSteps.objectiveRevision}=${workforceAssignments.objectiveRevision}
          AND ${workObjectiveSteps.attemptNumber}=${workforceAssignments.nodeAttempt}
          AND ${workObjectiveSteps.executionRole}='node')
      )`,
      eq(workObjectiveSteps.executionState, "running"), eq(workObjectiveSteps.claimOwner, params.leaseOwner), sql`${workObjectiveSteps.claimUntil} > now()`,
      sql`${workObjectiveSteps.completedAt} IS NULL`, sql`${works.status} NOT IN ('completed','failed','cancelled')`,
    )).limit(1));
  return Boolean(row);
}

export async function finalizeWorkforceAssignment(params: {
  tenantId: string;
  assignmentId: string;
  leaseOwner: string;
  objectiveOutcome?: string;
  thrownFailure?: unknown;
}): Promise<void> {
  await withTenant(params.tenantId, async (db) => {
    const step = await lockAssignmentStepTx(db, params.tenantId, params.assignmentId, params.leaseOwner);
    const [assignment] = await db.select().from(workforceAssignments).where(and(
      eq(workforceAssignments.tenantId, params.tenantId), eq(workforceAssignments.id, params.assignmentId),
      eq(workforceAssignments.state, "running"), eq(workforceAssignments.leaseOwner, params.leaseOwner),
    )).limit(1).for("update");
    if (!assignment) return;
    if (step && !step.completedAt && (!step.claimOwner || step.claimOwner === params.leaseOwner)
        && await assignmentHasAmbiguousEffectTx(db, assignment)) {
      await holdForReconciliationTx(db, assignment);
      return;
    }
    if (params.thrownFailure) {
      const error = params.thrownFailure instanceof Error ? { name: params.thrownFailure.name, message: params.thrownFailure.message } : { message: String(params.thrownFailure) };
      await db.update(workforceAssignments).set({ state: "failed", completedAt: new Date(), leaseOwner: null, leaseUntil: null, failure: { code: "WORKER_EXECUTION_FAILED", ...error }, updatedAt: new Date() }).where(eq(workforceAssignments.id, assignment.id));
      if (step && (!step.claimOwner || step.claimOwner === params.leaseOwner)) {
        const exactAttempt = assignment.objectiveRevision !== null && assignment.nodeAttempt !== null && step.executionRole === "node";
        await db.update(workObjectiveSteps).set(exactAttempt ? {
          phase: "finished",
          executionState: "failed",
          claimOwner: null,
          claimUntil: null,
          iterationOutcome: "failed",
          failure: { code: "WORKER_EXECUTION_FAILED", ...error },
          completedAt: new Date(),
        } : {
          executionState: "scheduled",
          claimOwner: null,
          claimUntil: null,
        }).where(and(
          eq(workObjectiveSteps.tenantId, params.tenantId),
          eq(workObjectiveSteps.id, step.id),
          sql`${workObjectiveSteps.completedAt} IS NULL`,
        ));
      }
      return;
    }
    if (!step?.completedAt) {
      // Relinquish both claims on a controlled early return. Keep the exact
      // attempt and never clear a later owner's claim or a reconciliation hold.
      if (step?.claimOwner === params.leaseOwner) await releaseAssignmentStepTx(db, assignment);
      // Running cannot jump directly to queued under the canonical lifecycle.
      await db.update(workforceAssignments).set({ state: "waiting", leaseOwner: null, leaseUntil: null, updatedAt: new Date() }).where(and(eq(workforceAssignments.id, assignment.id), eq(workforceAssignments.state, "running")));
      await db.update(workforceAssignments).set({ state: "queued", updatedAt: new Date() }).where(and(eq(workforceAssignments.id, assignment.id), eq(workforceAssignments.state, "waiting")));
      return;
    }
    const outcome = params.objectiveOutcome ?? step.iterationOutcome;
    const waiting = outcome === "waiting" || outcome === "awaiting_approval";
    const failed = outcome === "failed" || outcome === "blocked" || Boolean(step.failure);
    const cancelled = outcome === "cancelled";
    const state = waiting ? "waiting" : cancelled ? "cancelled" : failed ? "failed" : "completed";
    await db.update(workforceAssignments).set({
      state,
      leaseOwner: null,
      leaseUntil: null,
      domainActionId: step.domainActionId,
      completedAt: waiting ? null : new Date(),
      failure: failed ? { code: outcome === "blocked" ? "OBJECTIVE_BLOCKED" : "OBJECTIVE_STEP_FAILED", detail: step.failure ?? {}, reason: step.decisionReason } : null,
      updatedAt: new Date(),
    }).where(eq(workforceAssignments.id, assignment.id));
  });
}

export async function completePriorWaitingAssignments(tenantId: string, objectiveLoopId: string, currentStepId: string): Promise<void> {
  const completedIds = await withTenant(tenantId, async (db) => {
    const rows = await db.select({ id: workforceAssignments.id }).from(workforceAssignments)
      .innerJoin(workObjectiveSteps, eq(workObjectiveSteps.id, workforceAssignments.objectiveStepId))
      .where(and(eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.objectiveLoopId, objectiveLoopId), eq(workforceAssignments.state, "waiting"), sql`${workObjectiveSteps.id} <> ${currentStepId}`, sql`${workObjectiveSteps.completedAt} IS NOT NULL`));
    for (const row of rows) await db.update(workforceAssignments).set({ state: "completed", completedAt: new Date(), updatedAt: new Date() }).where(and(eq(workforceAssignments.id, row.id), eq(workforceAssignments.state, "waiting")));
    return rows.map((row) => row.id);
  });
  for (const id of completedIds) await recordLearningObservationForAssignment(tenantId, id);
}

export async function enqueueAssignmentRecovery(tenantId: string, assignmentId: string): Promise<void> {
  await withTenant(tenantId, async (db) => {
    const [assignment] = await db.select().from(workforceAssignments).where(and(eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.id, assignmentId))).limit(1);
    if (!assignment?.objectiveLoopId || !assignment.objectiveStepId) return;
    const [loop] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, tenantId), eq(workObjectiveLoops.id, assignment.objectiveLoopId))).limit(1);
    const [step] = await db.select().from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, assignment.objectiveStepId))).limit(1);
    if (!loop || !step || step.completedAt) return;
    await db.insert(jobs).values({
      tenantId,
      type: "run_objective_iteration",
      payload: { tenantId, workId: assignment.workId, objectiveLoopId: loop.id, expectedRevision: loop.revision, expectedStepNumber: step.stepNumber, workforceRecoveryAssignmentId: assignment.id },
      idempotencyKey: `workforce-recovery:${assignment.id}:attempt:${assignment.attempt}`,
      lane: "interactive",
      priority: 25,
    }).onConflictDoNothing();
  });
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function sourceRef(type: LearningSourceRef["type"], id: string, value?: unknown): LearningSourceRef {
  return { type, id, ...(value === undefined ? {} : { hash: workforceHash(value) }) };
}

/** Derives one immutable observation exclusively from durable P6/execution rows.
 * No model critique, rationale, self-rating, or free-form Work instruction is read. */
export async function recordLearningObservationForAssignment(tenantId: string, assignmentId: string): Promise<typeof learningObservations.$inferSelect | null> {
  return withTenant(tenantId, async (db) => {
    const [existing] = await db.select().from(learningObservations).where(and(eq(learningObservations.tenantId, tenantId), eq(learningObservations.workforceAssignmentId, assignmentId))).limit(1);
    if (existing) return existing;
    const [assignment] = await db.select().from(workforceAssignments).where(and(eq(workforceAssignments.tenantId, tenantId), eq(workforceAssignments.id, assignmentId))).limit(1);
    if (!assignment || !["completed", "failed", "cancelled", "reassigned"].includes(assignment.state) || !assignment.objectiveStepId) return null;
    const [step] = await db.select().from(workObjectiveSteps).where(and(eq(workObjectiveSteps.tenantId, tenantId), eq(workObjectiveSteps.id, assignment.objectiveStepId))).limit(1);
    const [plan] = await db.select().from(workPlanRevisions).where(and(eq(workPlanRevisions.tenantId, tenantId), eq(workPlanRevisions.id, assignment.planRevisionId))).limit(1);
    if (!step?.completedAt || !plan) return null;
    const [action] = assignment.domainActionId ? await db.select().from(domainActions).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, assignment.domainActionId))).limit(1) : [];
    const [query] = step.queryExecutionId ? await db.select().from(workQueryExecutions).where(and(eq(workQueryExecutions.tenantId, tenantId), eq(workQueryExecutions.id, step.queryExecutionId))).limit(1) : [];
    const [effectRows, receiptRows, waitRows] = await Promise.all([
      action ? db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, tenantId), eq(businessEffects.domainActionId, action.id))) : Promise.resolve([]),
      action ? db.select().from(decisionReceipts).where(and(eq(decisionReceipts.tenantId, tenantId), eq(decisionReceipts.domainActionId, action.id))) : Promise.resolve([]),
      db.select().from(workEventWaits).where(and(eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.objectiveStepId, step.id))),
    ]);
    const proof = record(plan.completionProof);
    const sourceRefs: LearningSourceRef[] = [
      sourceRef("objective_step", step.id, { outcome: step.iterationOutcome, failure: step.failure, observation: step.observation }),
      sourceRef("plan_node", assignment.planNodeId, { planRevisionId: assignment.planRevisionId, capability: assignment.capability }),
      ...(proof.verified === true ? [sourceRef("completion_proof" as const, plan.id, proof)] : []),
      ...(action ? [sourceRef("domain_action" as const, action.id, { status: action.status, businessEffectId: action.businessEffectId })] : []),
      ...effectRows.map((effect) => ({ type: "business_effect" as const, id: effect.id, hash: effect.semanticHash })),
      ...receiptRows.map((receipt) => sourceRef("decision_receipt", receipt.id, { finalizedAt: receipt.finalizedAt, failure: receipt.failure, verification: receipt.verification, executedEffectHash: receipt.executedEffectHash })),
      ...(query ? [sourceRef("query_execution" as const, query.id, { status: query.status, durationMs: query.durationMs, failure: query.failure })] : []),
      ...waitRows.filter((wait) => wait.matchedEventId || wait.status === "timed_out").map((wait) => sourceRef("work_event_wait", wait.id, { status: wait.status, matchedEventId: wait.matchedEventId })),
    ];
    const failure = canonicalJson({ assignment: assignment.failure, step: step.failure, stepReason: step.decisionReason, action: action ? { status: action.status } : null, query: query ? { status: query.status, failure: query.failure } : null, effects: effectRows.map((effect) => ({ status: effect.status })) }).toLowerCase();
    const waitSatisfied = waitRows.some((wait) => wait.status === "satisfied" && wait.matchedEventId);
    const durableSuccess = proof.verified === true
      || query?.status === "succeeded"
      || action?.status === "completed"
      || effectRows.some((effect) => effect.status === "verified")
      || waitSatisfied;
    const outcomeClass = attributeLearningOutcome({
      verifiedCompletion: assignment.state === "completed" && durableSuccess,
      userCancelled: assignment.state === "cancelled" || /user.?cancel|objective.?cancel/.test(failure),
      humanRejected: action?.status === "rejected" || /human.?reject|approval.?reject/.test(failure),
      humanCorrected: /human.?correct/.test(failure),
      authorityDenied: /authority.?denied|authority_denial/.test(failure),
      schemaOrCompileRejected: /schema|compile.?reject|plan.?compil/.test(failure),
      providerUnavailable: /provider.*(?:unavailable|down)|microsoft.*(?:unavailable|down)|blocked_integration_unavailable|circuit.?open/.test(failure),
      externalFailure: effectRows.some((effect) => ["divergent", "reconciliation_required", "failed"].includes(effect.status)) || /external.?failure/.test(failure),
      staleWorldOrReplan: /stale|supersed|replan|plan_changed/.test(failure),
      timedOut: /timed?.?out|deadline/.test(failure),
      businessOutcomeFailed: action?.status === "failed" || /business.?outcome.?fail/.test(failure),
      planningFailed: /planner|planning.?fail/.test(failure),
      recovered: /recover/.test(failure),
    });
    const verified = sourceRefs.length > 0 && (outcomeClass !== "verified_completion" || durableSuccess);
    const snapshot = record(plan.planningSnapshot);
    const occurredAt = assignment.completedAt ?? step.completedAt;
    const latencyMs = assignment.startedAt ? Math.max(0, occurredAt.getTime() - assignment.startedAt.getTime()) : null;
    const knownCosts = receiptRows.map((receipt) => receipt.llmCostUsd).filter((cost): cost is number => typeof cost === "number" && Number.isFinite(cost));
    // Resolve the decision bound at assignment time. Never send the owner
    // instruction, buyer, amounts or retrieved text to the learning corpus.
    const { rows: [mission] } = await transactionClient(db).query(`
      SELECT m.revision,m.activity,r.body#>>'{incident,reason}' AS reason
        FROM finnor_os.work_mandate_attempts m
        JOIN finnor_os.work_mandate_revisions r USING(tenant_id,work_id,revision)
        WHERE m.tenant_id=$1 AND m.assignment_id=$2 AND m.step_id=$3 AND m.work_id=$4`,
      [tenantId, assignment.id, step.id, assignment.workId]);
    const observationBody: Omit<LearningObservation, "id" | "observationHash"> = {
      tenantId,
      agentProfileId: assignment.agentProfileId,
      agentRevisionId: assignment.agentRevisionId,
      workforceAssignmentId: assignment.id,
      capability: assignment.capability,
      nodeKind: assignment.nodeKind,
      contextClass: `${typeof snapshot.verticalKey === "string" ? snapshot.verticalKey : "unknown"}:${assignment.nodeKind}`,
      workId: assignment.workId,
      planRevisionId: assignment.planRevisionId,
      planNodeId: assignment.planNodeId,
      outcomeClass,
      verified,
      sourceRefs,
      contextFeatures: {
        verticalKey: typeof snapshot.verticalKey === "string" ? snapshot.verticalKey : "unknown",
        nodeKind: assignment.nodeKind,
        capability: assignment.capability,
        ...(mission ? { mandateRevision: Number(mission.revision),
          activity: String(mission.activity), incident: mission.reason === null ? null : String(mission.reason) } : { planReason: plan.reason }),
      },
      measuredMetrics: {
        latencyMs,
        knownCostUsd: knownCosts.length > 0 ? knownCosts.reduce((sum, cost) => sum + cost, 0) : null,
        knownTokens: null,
        replans: outcomeClass === "stale_world_replan" ? 1 : 0,
        recoveries: outcomeClass === "recovery" ? 1 : 0,
      },
      occurredAt: occurredAt.toISOString(),
    };
    const [created] = await db.insert(learningObservations).values({
      ...observationBody,
      occurredAt,
      observationHash: learningObservationHash(observationBody),
    }).onConflictDoNothing().returning();
    if (created) return created;
    const [raced] = await db.select().from(learningObservations).where(and(eq(learningObservations.tenantId, tenantId), eq(learningObservations.workforceAssignmentId, assignmentId))).limit(1);
    return raced ?? null;
  });
}

export async function learningRevisionForAgent(tenantId: string, agentProfileId: string) {
  const [row] = await withTenant(tenantId, (db) => db.select().from(learningRevisions).where(and(eq(learningRevisions.tenantId, tenantId), eq(learningRevisions.targetAgentProfileId, agentProfileId))).orderBy(desc(learningRevisions.revision)).limit(1));
  return row ?? null;
}
