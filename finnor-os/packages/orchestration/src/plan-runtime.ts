import { createHash } from "node:crypto";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import {
  currentWorkInputMatch,
  type Db,
  lockTenantMaterialCutTx,
  domainActions,
  domainPolicyRevisions,
  persistSelectedWorkPlanTx,
  recordRejectedWorkPlan,
  workInputs,
  workPlanRevisions,
  works,
  withTenant,
} from "@finnor/db";
import type { DomainAction, DomainPolicy, TenantContext } from "@finnor/shared-types";
import { DETERMINISTIC_PLAN_COMPILER_VERSION, sha256, type PlanActionNode, type PlanViolation } from "@finnor/planning";
import type { evaluateEligibilityDistributionWake } from "@finnor/private-equity/src/economic-orchestration/eligibility-distribution";
import type { evaluateSourcingWake } from "@finnor/private-equity/src/economic-orchestration/sourcing-indication";
import { objectiveForbidsCommunication } from "./objective-success";
import { restrictsPublicResearch } from "./delegated-work";
import { stageSourcingEffectTx } from "./sourcing-effect";
import type { evaluateAcquisitionWake } from "@finnor/private-equity/src/economic-orchestration/acquisition-wake";
import type { evaluateDiligenceWake } from "@finnor/private-equity/src/economic-orchestration/diligence-wake";
import { buildCommandGraph, groundEntitiesWithDb } from "./compiler";
import { stageEligibilityEffectTx } from "./eligibility-effect";
import type { PlanningResult } from "./planner";
import { recordMissionDecisionTx } from "./mission-memory";

export class PlanCompilationError extends Error {
  readonly code = "PLAN_COMPILATION_REJECTED";
  constructor(readonly violations: PlanViolation[], readonly discoveryRunId: string | null = null) {
    super(violations.length > 0
      ? `No candidate plan satisfied hard constraints: ${violations.map((item) => `${item.code}${item.nodeKey ? `(${item.nodeKey})` : ""}`).join(", ")}`
      : "No candidate plan satisfied hard constraints");
    this.name = "PlanCompilationError";
  }
}

/** Stable UUID used only as the legacy DomainAction row identity. It is derived
 * from immutable plan identity, so a crash between revision selection and action
 * insertion cannot duplicate the same semantic node. */
export function deterministicPlanActionId(planRevisionId: string, planNodeId: string): string {
  const hex = createHash("sha256").update(`${planRevisionId}:${planNodeId}`).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function domainPolicy(row: typeof domainPolicyRevisions.$inferSelect): DomainPolicy {
  return {
    id: row.policyId,
    tenantId: row.tenantId,
    actionType: row.actionType,
    policy: row.policy as Record<string, unknown>,
    requiresConfirmation: row.requiresConfirmation,
    confirmationTemplate: row.confirmationTemplate,
    modelProvider: row.modelProvider ?? undefined,
    confirmationTimeoutHours: row.confirmationTimeoutHours ?? undefined,
    version: row.version,
  };
}

function toDomainAction(row: typeof domainActions.$inferSelect): DomainAction {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actionType: row.actionType,
    payload: row.payload as Record<string, unknown>,
    policyId: row.policyId,
    policyVersion: row.policyVersion,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    workId: row.workId,
    plannerAttemptId: row.plannerAttemptId,
    planRevisionId: row.planRevisionId,
    planNodeId: row.planNodeId,
    initiatedBy: row.initiatedBy,
    authorityDecisionId: row.authorityDecisionId,
    authorityRevision: row.authorityRevision,
    authorityContext: row.authorityContext as Record<string, unknown>,
    objectiveStepId: row.objectiveStepId,
    businessEffectId: row.businessEffectId,
    groundedPayload: row.groundedPayload as DomainAction["groundedPayload"],
    compiledGraph: row.compiledGraph as DomainAction["compiledGraph"],
  };
}

export interface MaterializedPlan {
  planRevisionId: string;
  planRevision: number;
  planSemanticHash: string;
  actions: DomainAction[];
}

export interface SelectedPlanRevision {
  planRevisionId: string;
  planRevision: number;
  planSemanticHash: string;
  graph: NonNullable<NonNullable<PlanningResult["compilation"]["selected"]>["graph"]>;
}

/** The only CandidatePlan selection persistence boundary. */
export async function selectPlanRevision(params: {
  planning: PlanningResult;
  /** Runs under the material cut before any plan or derived effect can be selected. */
  validateSelectionTx?: (db: Db) => Promise<void>;
  tenantContext: TenantContext;
  workId: string;
  workInputId: string;
  plannerAttemptId: string;
  instructionId?: string;
  objectiveLoopId?: string | null;
  parentRevisionId?: string | null;
  reason?: "initial" | "observation" | "failure" | "stale" | "timeout" | "redirect";
  sourcingDecision?: Awaited<ReturnType<typeof evaluateSourcingWake>>;
  eligibilityDecision?: Awaited<ReturnType<typeof evaluateEligibilityDistributionWake>>;
  acquisitionDecision?: Awaited<ReturnType<typeof evaluateAcquisitionWake>>;
  diligenceDecision?: Awaited<ReturnType<typeof evaluateDiligenceWake>>;
}): Promise<SelectedPlanRevision> {
  const selected = params.planning.compilation.selected;
  if (!selected?.graph) {
    await recordRejectedWorkPlan({
      tenantId: params.tenantContext.tenantId,
      workId: params.workId,
      plannerAttemptId: params.plannerAttemptId,
      objectiveLoopId: params.objectiveLoopId ?? null,
      goalSpec: params.planning.goal,
      constraintSet: params.planning.constraints,
      planningSnapshot: params.planning.snapshot,
      candidatePlans: params.planning.candidates,
      compilationResult: params.planning.compilation,
    });
    if (params.tenantContext.role === "owner" && process.env.FINNOR_GEPA_ENABLED === "1" &&
        process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED === "1") {
      if (params.planning.compilation.methodDecision?.reason === "ANALYSIS_OPERATION_UNAVAILABLE") {
        const { verifiedAnalysisGap } = await import("./capabilities/analysis-runtime");
        const { createCapabilityRun } = await import("./capabilities/repository");
        const actor = { ...params.tenantContext, role: "owner" as const };
        const binding = { workId: params.workId, workInputId: params.workInputId, plannerAttemptId: params.plannerAttemptId };
        const gap = await verifiedAnalysisGap(actor, binding);
        if (gap) {
          const result = await createCapabilityRun(actor, { kind: "gepa_optimize", maxMetricCalls: 8, timeoutMs: 60000,
            dataset: { ...binding, analysis: true, source: gap.input.source },
            idempotencyKey: "analysis:" + binding.workInputId + ":" + gap.input.source.versionId });
          throw new PlanCompilationError([], result.run.id);
        }
      }
      const { diagnosedFailure, discoverPlannerGap } = await import("./capabilities/planner-incident");
      if (diagnosedFailure(params.planning)) {
        const runId = await discoverPlannerGap({ ...params.tenantContext, role: "owner" },
          { workId: params.workId, workInputId: params.workInputId, plannerAttemptId: params.plannerAttemptId })
          .catch(() => null);
        throw new PlanCompilationError(params.planning.compilation.candidates.flatMap(c => c.violations), runId);
      }
    }
    throw new PlanCompilationError(params.planning.compilation.candidates.flatMap((candidate) => candidate.violations));
  }

  const graph = selected.graph;
  if (graph.nodes.some(node => node.kind === "query" && node.request.intent === "reviewed_analysis_v1") &&
      !params.planning.compilation.methodDecision?.family) throw new Error("ANALYSIS_REVIEW_REQUIRED");
  const revision = await withTenant(params.tenantContext.tenantId, async db => {
    if (params.validateSelectionTx) {
      await lockTenantMaterialCutTx(db, params.tenantContext.tenantId);
      await params.validateSelectionTx(db);
    }
    const pin = params.planning.compilation.methodDecision;
    if (pin?.runId) {
      if (params.tenantContext.role !== "owner") throw new Error("PLANNER_METHOD_PRINCIPAL_CHANGED");
      await (await import("./capabilities/planner-activation")).assertMethodPinTx(db, { ...params.tenantContext, role: "owner" }, params.workId, params.workInputId, pin);
    }
    const row = await persistSelectedWorkPlanTx(db, {
      tenantId: params.tenantContext.tenantId,
      workId: params.workId,
      workInputId: params.workInputId,
      plannerAttemptId: params.plannerAttemptId,
      objectiveLoopId: params.objectiveLoopId ?? null,
      parentRevisionId: params.parentRevisionId ?? null,
      reason: params.reason ?? "initial",
      goalSpec: params.planning.goal,
      constraintSet: params.planning.constraints,
      planningSnapshot: {
        ...params.planning.snapshot,
        ...(params.sourcingDecision ? { sourcingDecision: params.sourcingDecision } : {}),
        ...(params.eligibilityDecision ? { eligibilityDecision: params.eligibilityDecision } : {}),
        ...(params.acquisitionDecision ? { acquisitionDecision: params.acquisitionDecision } : {}),
        ...(params.diligenceDecision ? { diligenceDecision: params.diligenceDecision } : {}),
      },
      candidatePlans: params.planning.candidates,
      compilationResult: params.planning.compilation,
      planGraph: graph,
      score: selected.score,
      semanticHash: graph.semanticHash,
      compilerVersion: DETERMINISTIC_PLAN_COMPILER_VERSION,
    });
    if (params.planning.missionDecision) {
      await recordMissionDecisionTx(db, { ctx: params.tenantContext, workId: params.workId, workInputId: params.workInputId },
        row.id, params.planning.missionDecision);
    }
    const canStage = params.planning.constraints.budgets.maxActions > 0
      && !restrictsPublicResearch(params.planning.goal.objective)
      && !objectiveForbidsCommunication(params.planning.goal.objective);
    if (canStage && params.sourcingDecision) await stageSourcingEffectTx(db, params.tenantContext.tenantId, params.workId, row.id, params.sourcingDecision);
    if (canStage && params.eligibilityDecision) await stageEligibilityEffectTx(db, params.tenantContext.tenantId, params.workId, row.id, params.eligibilityDecision);
    return row;
  }, params.planning.compilation.methodDecision?.runId ? params.tenantContext.userId : undefined);
  return { planRevisionId: revision.id, planRevision: revision.revision, planSemanticHash: revision.semanticHash, graph };
}

/** The sole PlanGraph -> DomainAction adapter. Compatibility columns are derived
 * from the immutable graph; no caller may inject an independent Action[] plan. */
export async function selectAndMaterializePlan(params: Parameters<typeof selectPlanRevision>[0]): Promise<MaterializedPlan> {
  const selectedRevision = await selectPlanRevision(params);
  const selected = params.planning.compilation.selected!;
  const revision = { id: selectedRevision.planRevisionId, revision: selectedRevision.planRevision, semanticHash: selectedRevision.planSemanticHash };

  const actionNodes = selectedRevision.graph.nodes.filter((node): node is PlanActionNode => node.kind === "action");
  if (actionNodes.length === 0) {
    return { planRevisionId: revision.id, planRevision: revision.revision, planSemanticHash: revision.semanticHash, actions: [] };
  }

  const rows = await withTenant(params.tenantContext.tenantId, async (db) => {
    await db.execute(sql`SELECT id FROM ${workPlanRevisions} WHERE ${workPlanRevisions.id}=${revision.id} AND ${workPlanRevisions.tenantId}=${params.tenantContext.tenantId} FOR NO KEY UPDATE`);
    const [currentRevision] = await db.select({ status: workPlanRevisions.status, semanticHash: workPlanRevisions.semanticHash }).from(workPlanRevisions).where(and(
      eq(workPlanRevisions.tenantId, params.tenantContext.tenantId),
      eq(workPlanRevisions.id, revision.id),
      eq(workPlanRevisions.workId, params.workId),
    )).limit(1);
    const [work] = await db.select({ status: works.status }).from(works).where(and(eq(works.tenantId, params.tenantContext.tenantId), eq(works.id, params.workId))).limit(1);
    const [input] = await db.select({ id: workInputs.id }).from(workInputs).where(currentWorkInputMatch(params.tenantContext.tenantId, params.workId));
    if (currentRevision?.status !== "active" || currentRevision.semanticHash !== revision.semanticHash) throw new Error("PlanRevision was superseded before materialization");
    if (!work || ["cancelled", "completed", "failed"].includes(work.status)) throw new Error(`Work is ${work?.status ?? "missing"}; plan materialization is forbidden`);
    if (input?.id !== params.workInputId) throw new Error("WorkInput changed before plan materialization");
    const actionTypes = [...new Set(actionNodes.map((node) => node.actionType))];
    const policyRows = await db.select().from(domainPolicyRevisions).where(and(
      eq(domainPolicyRevisions.tenantId, params.tenantContext.tenantId),
      inArray(domainPolicyRevisions.actionType, actionTypes),
      lte(domainPolicyRevisions.effectiveFrom, new Date()),
    )).orderBy(desc(domainPolicyRevisions.effectiveFrom), desc(domainPolicyRevisions.version));
    const policies = new Map(policyRows
      .filter((row, index, all) => all.findIndex((candidate) => candidate.actionType === row.actionType) === index)
      .map((row) => [row.actionType, domainPolicy(row)]));
    const actionIdByNode = new Map(actionNodes.map((node) => [node.id, deterministicPlanActionId(revision.id, node.id)]));
    const values = [];
    for (const node of actionNodes) {
      const policy = policies.get(node.actionType);
      const snapshotPolicy = params.planning.snapshot.policyRefs.find((ref) => ref.actionType === node.actionType);
      const currentPolicyHash = policy?.version ? sha256({ actionType: policy.actionType, policyId: policy.id, version: policy.version, policy: policy.policy, requiresConfirmation: policy.requiresConfirmation }) : null;
      if ((snapshotPolicy && snapshotPolicy.semanticHash !== currentPolicyHash) || (!snapshotPolicy && policy?.version)) {
        throw new PlanCompilationError([{ code: "POLICY_CONFLICT", candidateKey: selected.candidateKey, nodeKey: node.id, message: "Effective policy changed before PlanGraph materialization" }]);
      }
      const requiresConfirmation = node.authority === "approval_required" || policy?.requiresConfirmation === true;
      const grounding = await groundEntitiesWithDb(db, params.tenantContext.tenantId, node.payload);
      if (grounding.some((field) => field.status !== "verified")) {
        throw new PlanCompilationError([{ code: "UNGROUNDED_REFERENCE", candidateKey: selected.candidateKey, nodeKey: node.id, message: "Grounding changed before PlanGraph materialization" }]);
      }
      values.push({
        id: actionIdByNode.get(node.id)!,
        tenantId: params.tenantContext.tenantId,
        actionType: node.actionType,
        payload: node.groundedPayload,
        policyId: policy?.id || null,
        policyVersion: policy?.version ?? null,
        status: "draft" as const,
        groundedPayload: grounding,
        compiledGraph: buildCommandGraph(node.actionType, requiresConfirmation),
        planId: revision.id,
        dependsOn: node.dependsOn.flatMap((dependency) => actionIdByNode.get(dependency) ?? []),
        predictedReceipt: node.predictedReceipt,
        instructionId: params.instructionId ?? null,
        workId: params.workId,
        plannerAttemptId: params.plannerAttemptId,
        planRevisionId: revision.id,
        planNodeId: node.id,
        initiatedBy: params.tenantContext.employeeId ?? (/^[0-9a-f-]{36}$/i.test(params.tenantContext.userId) ? params.tenantContext.userId : null),
      });
    }
    await db.insert(domainActions).values(values).onConflictDoNothing();
    return db.select().from(domainActions).where(and(
      eq(domainActions.tenantId, params.tenantContext.tenantId),
      eq(domainActions.planRevisionId, revision.id),
    )).limit(actionNodes.length);
  });
  const byNode = new Map(rows.map((row) => [row.planNodeId, row]));
  const ordered = actionNodes.map((node) => byNode.get(node.id)).filter((row): row is NonNullable<typeof row> => Boolean(row));
  if (ordered.length !== actionNodes.length) throw new Error("PlanGraph materialization did not produce exactly one DomainAction per action node");
  return {
    planRevisionId: revision.id,
    planRevision: revision.revision,
    planSemanticHash: revision.semanticHash,
    actions: ordered.map(toDomainAction),
  };
}
