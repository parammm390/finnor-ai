import { operationalQueryPresentation } from "@finnor/shared-types/src/operational-query-presentation";
import { scoreProgram, splitOutcomeHistory, type HistoryCut } from "../../../capability-evolution/src/outcome-history";
import { decisionIntent, reserveClause } from "../../../capability-evolution/src/decision";
import { matrixGap, readScenarioMatrix } from "../../../capability-evolution/src/scenario-matrix";
import { profitTarget } from "../profit-objective";
import { drizzle } from "drizzle-orm/node-postgres";
import { withCapabilitySql } from "./policy";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { withTenant, transactionClient, beginWorkQueryExecution, finishWorkQueryExecution } from "@finnor/db";
import { lockCurrentAuthorityTx, canExerciseAuthorityBatchTx } from "@finnor/authority";
import { AnalysisQuerySchema, type AnalysisQueryRequest, type AnalysisQueryResult } from "@finnor/shared-types";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import type { OperationalQueryOptions } from "@finnor/read-models";
import type { CandidatePlan } from "@finnor/planning";
import { digest } from "../../../governed-execution/src/canonical";
import { wakeDocumentReadable } from "../../../private-equity/src/economic-orchestration/document-wake";
import {
  AnalysisCatalog,
  Table,
  Shape,
  Answer,
  Bindings,
  analysisCapability,
  analysisIntent,
  bindAnalysis,
  bindDecision,
  family,
  type Analysis,
} from "../../../capability-evolution/src/analysis";
import { schemaDigest } from "../../../capability-evolution/src/planner-skills";
import { runAnalysisProcess } from "../../../capability-evolution/src/search-process";
import { checkAnalysis } from "../../../capability-evolution/src/analysis-verifier";
import { effectiveInteractionTargets } from "../interaction-context";
import { noMethod, type MethodDecision } from "./planner-selector";
import { loadActivePlannerHeuristic } from "./planner-activation";
import type { PlanningEvidence } from "./planner-incident";
import type { CapabilityActor, PlannerIncidentSource } from "./contracts";
import compatibility from "./planner-skill-catalog.json";

// These imported Zod definitions belong to the loaded release. Never
// memoize a bound input, a review, or an authorization decision.
let loadedContract: string | undefined;
export const contractDigest = () => {
  if (loadedContract && loadedContract === digest(compatibility.operations.reviewed_analysis_v1)) return loadedContract;
  const schema = {
    input: schemaDigest(Table),
    bindings: schemaDigest(Bindings),
    output: schemaDigest(Answer),
    shape: schemaDigest(Shape),
    query: schemaDigest(AnalysisQuerySchema),
  };
  if (digest(schema) !== digest(compatibility.operations.reviewed_analysis_v1))
    throw Error("ANALYSIS_CONTRACT_CHANGED");
  return (loadedContract = digest(schema));
};

type Binding = Pick<PlannerIncidentSource, "workId" | "workInputId" | "plannerAttemptId">;
export interface AnalysisSource {
  historyCut?: HistoryCut;
  scope?: string;
  table: Table;
  request: Analysis;
  source: NonNullable<PlannerIncidentSource["source"]>;
  revision: number;
  objective: string;
}

// Resource checks precede the content read. The query never accepts document
// paths, program text, files from memory, or a caller-selected document ID.
const materialQuestions = {
  MISSING_CELL: [
    "scenario payoffs",
    "Which current record supplies the missing strategy and scenario combinations? Each pair needs one payoff.",
  ],
  DUPLICATE_CELL: ["unique scenario payoff", "Which record resolves the duplicate strategy and scenario pair?"],
  PROBABILITY_MASS: [
    "scenario probabilities",
    "Which set of mutually exclusive scenarios has consistent probabilities totaling 100%?",
  ],
  CAPACITY_HOLDBACK: [
    "protected capacity",
    "Which single resource and available quantity cover the requested holdback? I cannot allocate the protected units.",
  ],
} as const;
type MaterialGap = keyof typeof materialQuestions;
function clarification(goal: Context["goal"], reason: MaterialGap): CandidatePlan {
  const [field, question] = materialQuestions[reason];
  return {
    version: 1,
    candidateKey: "resolve-decision-facts",
    nodes: [
      {
        kind: "action",
        key: "resolve",
        actionType: "clarification_request",
        supports: goal.criteria.map((c) => c.id),
        payload: { question, missingFields: [field] },
      },
      ...goal.criteria.map((c, i) => ({
        kind: "check" as const,
        key: "verify_" + i,
        criterionId: c.id,
        dependsOn: ["resolve"],
      })),
    ],
  };
}

export async function readAnalysisInput(
  actor: CapabilityActor,
  binding: Binding,
  revision?: number,
  limits?: Context["constraints"],
  missing?: (objective: string, reason: MaterialGap) => void,
): Promise<AnalysisSource | null> {
  const { tenantId, userId } = actor;
  if (actor.role !== "owner" || (actor.employeeId && actor.employeeId !== userId)) return null;
  const verified = await withTenant(
    tenantId,
    async (scoped) => {
      const client = transactionClient(scoped);
      const db = drizzle(client);
      const activeRevision = Number(await lockCurrentAuthorityTx(actor, client));
      if (revision !== undefined && activeRevision !== revision) return null;
      const input = (
        await db.execute(sql`SELECT i.context_snapshot, i.instruction_text, extract(epoch FROM i.created_at)*1000 AS accepted_at, a.constraint_set FROM finnor_os.work_inputs i
      JOIN finnor_os.works w ON w.tenant_id=i.tenant_id AND w.id=i.work_id
      JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=i.created_by AND u.status='active' AND u.role='owner'
      JOIN finnor_os.work_planner_attempts a ON a.tenant_id=i.tenant_id AND a.work_id=w.id AND a.work_input_id=i.id
      WHERE i.tenant_id=${tenantId}::uuid AND w.id=${binding.workId}::uuid AND i.id=${binding.workInputId}::uuid
        AND a.id=${binding.plannerAttemptId}::uuid AND i.created_by=${userId}::uuid
        AND coalesce(w.current_owner_id,w.created_by)=${userId}::uuid
        AND i.id=finnor_os.current_work_input_id(i.tenant_id,i.work_id) AND w.status NOT IN ('completed','cancelled')`)
      ).rows[0];
      const context = OperatingInteractionContextSchema.safeParse(input?.context_snapshot);
      if (!input || !context.success) return null;
      const selected = effectiveInteractionTargets(context.data);
      const doc = selected.filter((s) => s.entityType === "document");
      if (
        doc.length !== 1 ||
        selected.length !== 1 ||
        context.data.selectedEntities.length !== 1 ||
        context.data.filters.length ||
        context.data.timeContext?.start ||
        context.data.timeContext?.end ||
        context.data.excludedEntities.some((e) => e.entityId === doc[0]!.entityId)
      )
        return null;
      const documentId = doc[0]!.entityId;
      const resources = [
        { type: "work", id: binding.workId },
        { type: "document", id: documentId },
      ];
      const permission = await canExerciseAuthorityBatchTx(
        actor,
        [analysisCapability, "query:pe_world_state"].map((capability) => ({
          operation: "query" as const,
          risk: "low" as const,
          workId: binding.workId,
          resources,
          capability,
        })),
        client,
      );
      if (!permission.every(Boolean)) return null;
      const head = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
      const rows = await db.execute(sql`SELECT v.id, v.byte_sha256, extract(epoch FROM v.created_at)*1000 AS recorded_at, c.bytes FROM finnor_os.documents d
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
      JOIN finnor_os.document_version_contents c ON c.tenant_id=d.tenant_id AND c.version_id=v.id
      WHERE ${wakeDocumentReadable(tenantId, documentId, userId, head, head)}
        AND h.kind='current' AND h.head_key='default' AND c.media_type='application/json' AND octet_length(c.bytes)<=180224`);
      const row = rows.rows[0];
      if (
        rows.rows.length !== 1 ||
        !row ||
        createHash("sha256")
          .update(row.bytes as Buffer)
          .digest("hex") !== row.byte_sha256
      )
        return null;
      const raw = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(row.bytes as Buffer));
      // A decision requires tagged facts or a complete, strictly typed scenario matrix.
      if (raw && typeof raw === "object" && Object.hasOwn(raw, "decision")) return null;
      const objective = String(input.instruction_text).trim();
      const mandate = profitTarget(objective);
      const matrix = Array.isArray(raw) && !mandate ? readScenarioMatrix(raw) : null;
      if (!matrix && missing && Array.isArray(raw) && decisionIntent(objective) === "policy") {
        const why = matrixGap(raw);
        if (why) missing(objective, why);
      }
      const historical = !mandate && !matrix && raw && typeof raw === "object" &&
        (Object.hasOwn(raw, "history") || Array.isArray(raw) && raw.some(r => r && Object.hasOwn(r, "observed_at")))
        ? splitOutcomeHistory(raw, objective, Math.min(Number(input.accepted_at), Number(row.recorded_at))) : null;
      const parsed = Table.safeParse(historical?.table ?? (
        mandate
          ? { records: [], decision: raw?.opportunity }
          : raw?.schema === "finnor.decision-facts.v1"
            ? { records: [], decision: raw }
            : matrix
              ? { records: [], decision: matrix }
              : Array.isArray(raw)
                ? { records: raw }
                : raw)
      );
      if (!parsed.success) return null;
      const facts = parsed.data.decision;
      let contactEligible = false;
      if (facts && "test" in facts) {
        const id = facts.test.contactId;
        // This is a read-only check of standing role eligibility. S6 and S7
        // still require an exact effect, policy and approvals before contact.
        const [allowed] = await canExerciseAuthorityBatchTx(
          actor,
          [
            {
              operation: "execution",
              capability: "action:send_message",
              risk: "high",
              workId: binding.workId,
              resources: [...resources, { type: "external_contact", id }],
            },
          ],
          client,
        );
        const permitted = limits ?? (input.constraint_set as Context["constraints"] | null);
        contactEligible =
          !!allowed &&
          !!permitted?.allowedCapabilities.includes("send_message") &&
          !permitted.prohibitedCapabilities.includes("send_message") &&
          !permitted.humanOnlyCapabilities.includes("send_message") &&
          (
            await db.execute(sql`SELECT 1 FROM finnor_os.external_contacts
          WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid AND business_email IS NOT NULL`)
          ).rows.length === 1;
      }
      const request =
        mandate && facts ? bindDecision(facts, contactEligible) : bindAnalysis(objective, parsed.data, contactEligible);
      if (!request) {
        if (facts && "projects" in facts && decisionIntent(objective) === "allocation" && reserveClause(objective))
          missing?.(objective, "CAPACITY_HOLDBACK");
        return null;
      }
      return {
        table: parsed.data,
        ...(historical && { historyCut: historical.historyCut }),
        ...(request.shape.learned && { scope: digest({
          root: context.data.businessRoot ?? null, group: request.bindings.group,
          columns: Object.entries(parsed.data.records[0]!).map(([k, v]) => k + ":" + typeof v).sort(),
        }) }),
        request,
        revision: activeRevision,
        objective,
        source: { documentId, versionId: z.uuid().parse(row.id) },
      };
    },
    userId,
  );
  const target = verified && profitTarget(verified.objective);
  if (verified && target) {
    const { profitRecords } = await import("../profit-records");
    const profile = await profitRecords(actor, binding.workId, binding.workInputId, target);
    if (!profile?.basis.opportunity || profile.version !== verified.source.versionId || Date.now() >= profile.end)
      return null;
    const { basis } = profile;
    const opportunity = profile.basis.opportunity;
    const balance = basis.commitments.reduce(
      (cash, item) => cash - BigInt(item.amountMinor),
      BigInt(basis.cashMinor) - BigInt(basis.liquidityFloorMinor),
    );
    if (balance < 0n) return null;
    const limit = BigInt(basis.approvalLimitMinor);
    const keys = (
      "states" in opportunity
        ? [...opportunity.strategies, ...opportunity.probes]
        : "orders" in opportunity
          ? opportunity.orders
          : "projects" in opportunity
            ? opportunity.projects
            : opportunity.choices
    ).map((item) => item.id);
    // A profile may narrow a read-only recommendation. This cap never
    // represents an approval or discharges an outstanding commitment.
    verified.request.bindings.limits = {
      horizon: {
        from: new Date(Math.max(profile.start, Date.now())).toISOString().slice(0, 10),
        through: new Date(profile.end - 1).toISOString().slice(0, 10),
      },
      availableMinor: (balance < limit ? balance : limit).toString(),
      reserved: [...keys, "test", "backup"].filter((id) => basis.reservedDecisions.includes(id)),
    };
  }
  return verified;
}

export type Context = Pick<PlanningEvidence, "goal" | "constraints" | "snapshot">;
export function compatible({ goal, constraints: c, snapshot: s }: Context, actor: CapabilityActor) {
  return (
    s.sourceHealth.status === "complete" &&
    s.authority.employeeId === actor.userId &&
    s.verticalKey === "private_equity" &&
    c.verticalKey === s.verticalKey &&
    s.tenantId === actor.tenantId &&
    c.tenantId === actor.tenantId &&
    s.authority.revision != null &&
    s.authority.revision === c.authorityRevision &&
    s.workId === goal.workId &&
    s.workInputId === goal.workInputId &&
    !s.outstandingEffects.length &&
    !s.currentEffects.length &&
    !goal.explicitNonGoals.length &&
    (!goal.deadline || Date.parse(goal.deadline) > Date.now()) &&
    (!c.deadlineAt || Date.parse(c.deadlineAt) > Date.now()) &&
    c.budgets.maxQueries >= (s.activeObjective ? 2 : 1) &&
    c.budgets.maxNodes >= goal.criteria.length + 1 &&
    c.budgets.maxCandidates > 0 &&
    c.allowedCapabilities.includes(analysisCapability) &&
    !c.humanOnlyCapabilities.includes(analysisCapability) &&
    !c.prohibitedCapabilities.includes(analysisCapability) &&
    s.capabilities.some(
      (x) =>
        x.kind === "query" &&
        x.capability === analysisCapability &&
        x.available &&
        x.modelProposable &&
        x.health === "available" &&
        !x.externalSideEffect,
    )
  );
}

export async function verifiedAnalysisGap(actor: CapabilityActor, binding: Binding) {
  const evidence = (await withTenant(
    actor.tenantId,
    async (db) =>
      (
        await db.execute(sql`
    SELECT a.goal_spec AS goal, a.planning_snapshot AS snapshot, a.constraint_set AS constraints
    FROM finnor_os.work_planner_attempts a WHERE a.tenant_id=${actor.tenantId}::uuid AND a.id=${binding.plannerAttemptId}::uuid
      AND a.work_input_id=${binding.workInputId}::uuid AND a.work_id=${binding.workId}::uuid
      AND a.selected_plan_revision_id IS NULL AND a.candidate_plans='[]'::jsonb
      AND a.compilation_result->'selected'='null'::jsonb
      AND a.compilation_result->'methodDecision'->>'reason'='ANALYSIS_OPERATION_UNAVAILABLE'`)
      ).rows[0],
    actor.userId,
  )) as unknown as Context;
  if (
    !evidence ||
    !compatible(evidence, actor) ||
    evidence.snapshot.plannerAttemptId !== binding.plannerAttemptId ||
    evidence.goal.workId !== binding.workId ||
    evidence.goal.workInputId !== binding.workInputId
  )
    return null;
  const input = await readAnalysisInput(actor, binding, evidence.snapshot.authority.revision!, evidence.constraints);
  if (!input || input.objective !== evidence.goal.objective) return null;
  const { shape } = input.request;
  const train = shape.learned ? input.table.examples?.train : null;
  const demonstrations = input.table.examples ?? input.table.classification;
  if ((shape.learned && !train) || (shape.partition && !input.table.classification)) return null;
  return {
    input,
    evidence,
    incident: {
      tenantId: actor.tenantId,
      principalId: actor.userId,
      vertical: "private_equity" as const,
      authorityRevision: input.revision,
      contractDigest: contractDigest(),
      attemptId: binding.plannerAttemptId,
      incidentDigest: digest({ evidence, source: input.source, request: input.request }),
      shape,
      train: train ?? null,
      ...(input.historyCut && { study: { scope: input.scope!, checks: input.historyCut.checkCount } }),
      demonstrationDigest: demonstrations ? digest(demonstrations) : null,
      ...(input.table.classification && { classes: input.table.classification.train }),
    },
  };
}

export function bindReviewed(catalog: AnalysisCatalog, input: AnalysisSource): Analysis | null {
  const {
    request: { shape, bindings },
    table,
  } = input;
  if (
    catalog.study && catalog.study.scope !== input.scope ||
    family(shape) !== catalog.family ||
    family(catalog.shape) !== catalog.family ||
    catalog.authorityRevision !== input.revision ||
    Date.parse(catalog.expiresAt) <= Date.now() ||
    catalog.contractDigest !== contractDigest()
  )
    return null;
  if (shape.partition) {
    const selected = catalog.shape.partition;
    if (
      !selected?.rule ||
      !selected.fields.length ||
      selected.fields.some((f) => typeof table.records[0]![f] !== "string")
    )
      return null;
    if (
      table.classification &&
      (digest(table.classification) !== catalog.exampleDigest ||
        digest(selected.fields) !== digest(table.classification.fields))
    )
      return null;
  }
  if (!shape.learned) return { shape: catalog.shape, bindings };
  const fields = catalog.shape.learned?.fields;
  if (!fields || !fields.length || fields.some((f) => typeof table.records[0]![f] !== "number")) return null;
  if (table.examples) {
    if (digest(fields) !== digest(table.examples.fields) || table.examples.metric !== shape.learned.metric) return null;
    if (digest(table.examples) !== catalog.exampleDigest) {
      // A fresh period that still agrees with every prediction needs no
      // experiment, new release or extra review.
      if (!input.historyCut || !catalog.study ||
          scoreProgram(catalog.shape.program, [...table.examples.train, ...table.examples.checks], input.request).misses)
        return null;
    }
  }
  return { shape: catalog.shape, bindings: { ...bindings, fields } };
}

export async function projectAnalysis(
  input: AnalysisSource,
  catalog: AnalysisCatalog,
  deadlineAt: number,
  signal?: AbortSignal,
  availableBytes = 1536,
) {
  const bound = bindReviewed(catalog, input);
  if (!bound) throw Error("ANALYSIS_METHOD_MISMATCH");
  const bytes = Buffer.byteLength(
    JSON.stringify({ version: catalog.version, capability: analysisCapability, ...bound, source: input.source }),
  );
  if (!Number.isFinite(availableBytes) || bytes > Math.min(availableBytes, catalog.method.maxContextBytes))
    throw Error("ANALYSIS_CONTEXT_BUDGET");
  const answer = await runAnalysisProcess(input.table, bound, deadlineAt, signal);
  if (
    !checkAnalysis(
      input.table,
      { shape: bound.shape.partition || bound.shape.learned ? bound.shape : input.request.shape, bindings: bound.bindings },
      answer,
    )
  )
    throw Error("ANALYSIS_RESULT_DISPROVED");
  return { answer, bytes };
}

export function analysisPlan(goal: Context["goal"], version: string, method: string, answer: Answer): CandidatePlan {
  return {
    version: 1,
    candidateKey: "reviewed-analysis",
    nodes: [
      {
        kind: "query",
        key: "calculate",
        request: {
          intent: analysisIntent,
          workId: goal.workId,
          sourceVersionId: version,
          family: method,
          answerDigest: digest(answer),
        },
        supports: goal.criteria.map((c) => c.id),
      },
      ...goal.criteria.map((c, i) => ({
        key: "verify_" + i,
        kind: "check" as const,
        criterionId: c.id,
        dependsOn: ["calculate"],
      })),
    ],
  };
}

export async function proposeReviewedAnalysis(
  actor: CapabilityActor,
  context: Context,
  binding: Binding,
  deadlineAt: number,
  signal?: AbortSignal,
  availableBytes = 1536,
): Promise<{ plan: CandidatePlan | null; decision: MethodDecision } | null> {
  if (!compatible(context, actor)) return { plan: null, decision: noMethod("ANALYSIS_SCOPE_OR_BUDGET") };
  let gap: MaterialGap | undefined;
  const input = await readAnalysisInput(
    actor,
    binding,
    context.snapshot.authority.revision!,
    context.constraints,
    (objective, why) => {
      if (objective === context.goal.objective) gap = why;
    },
  );
  if (!input && gap && !profitTarget(context.goal.objective))
    return { plan: clarification(context.goal, gap), decision: noMethod(gap) };
  if (!input || input.objective !== context.goal.objective)
    return { plan: null, decision: noMethod("ANALYSIS_CONTEXT_UNVERIFIED") };
  const key = family(input.request.shape);
  const review = await loadActivePlannerHeuristic(actor, binding.workId, key, input.scope);
  const catalog = review?.analysis;
  if (!catalog || !bindReviewed(catalog, input))
    return {
      plan: null,
      decision: noMethod(
        (input.request.shape.learned && !input.table.examples) ||
          (input.request.shape.partition && !input.table.classification)
          ? "NEED_WORKED_EXAMPLES"
          : "ANALYSIS_OPERATION_UNAVAILABLE",
      ),
    };
  const projection = await projectAnalysis(input, catalog, deadlineAt, signal, availableBytes).catch((error) => {
    if (error instanceof Error && error.message === "ANALYSIS_CONTEXT_BUDGET") return null;
    throw error;
  });
  if (!projection) return { plan: null, decision: noMethod("CONTEXT_BUDGET") };
  const { answer, bytes } = projection;
  return {
    plan: analysisPlan(context.goal, input.source.versionId, key, answer),
    decision: {
      reason: "REVIEWED_ANALYSIS",
      ...(input.scope && { scope: input.scope }),
      methods: [{ id: key, version: catalog.version, score: 1 }],
      family: key,
      bytes,
      runId: review.runId,
      activationRevision: review.activationRevision,
      expiresAt: catalog.expiresAt,
      sourceVersionId: input.source.versionId,
      sourceDocumentId: input.source.documentId,
      authorityRevision: input.revision,
      answerDigest: digest(answer),
    },
  };
}

// A query proposal is not an answer. The dispatcher must find the immutable
// selected plan, reauthorize it and reproduce the answer from the live head.
export async function readAnalysis(
  tenantId: string,
  raw: AnalysisQueryRequest,
  options: OperationalQueryOptions,
): Promise<AnalysisQueryResult> {
  const request = AnalysisQuerySchema.parse(raw);
  const userId = options.employeeId ?? options.userId;
  if (
    !userId ||
    (options.userId && options.userId !== userId) ||
    request.workId !== options.workId ||
    !options.workInputId
  )
    throw Error("ANALYSIS_SCOPE_CHANGED");
  const actor = { tenantId, userId, employeeId: userId, role: "owner" as const };
  const selected = await withCapabilitySql(
    tenantId,
    async (db) =>
      (
        await db.execute(sql`
    SELECT planner_attempt_id, validation->'methodDecision' AS pin FROM finnor_os.work_plan_revisions
    WHERE tenant_id=${tenantId}::uuid AND work_id=${request.workId}::uuid AND work_input_id=${options.workInputId}::uuid
      AND status='active' AND validation->'methodDecision'->>'answerDigest'=${request.answerDigest}
      AND plan_graph->'nodes' @> ${JSON.stringify([{ kind: "query", request }])}::jsonb LIMIT 1`)
      ).rows[0],
    userId,
  );
  if (!selected) throw Error("ANALYSIS_PLAN_REQUIRED");
  const pin = selected.pin as MethodDecision;
  const review = await loadActivePlannerHeuristic(actor, request.workId, request.family, pin.scope);
  if (!review?.analysis || pin.runId !== review.runId || pin.activationRevision !== review.activationRevision)
    throw Error("ANALYSIS_REVIEW_WITHDRAWN");
  const binding = {
    workId: request.workId,
    workInputId: options.workInputId,
    plannerAttemptId: String(selected.planner_attempt_id),
  };
  const input = await readAnalysisInput(actor, binding, review.analysis.authorityRevision);
  if (!input || input.source.versionId !== request.sourceVersionId) throw Error("ANALYSIS_SOURCE_CHANGED");
  const started = performance.now();
  const { answer } = await projectAnalysis(input, review.analysis, Date.now() + 1000);
  if (digest(answer) !== request.answerDigest) throw Error("ANALYSIS_READBACK_MISMATCH");
  const { assertMethodPinTx } = await import("./planner-activation");
  await withTenant(tenantId, async db => {
    await assertMethodPinTx(db, actor, request.workId, binding.workInputId, pin);
    if (review.analysis!.study && !input.historyCut) {
      const { sealPredictionTx } = await import("./prediction-feedback");
      await sealPredictionTx(db, actor, review.runId, binding, input, review.analysis!, request.answerDigest);
    }
  }, userId);
  const receipt = await beginWorkQueryExecution({
    tenantId,
    workId: request.workId,
    workInputId: binding.workInputId,
    intent: request.intent,
    request,
    executionKey: options.executionKey ?? "analysis:" + digest(request),
  });
  const asOf = new Date().toISOString();
  const source = {
    kind: "canonical_postgres" as const,
    tables: ["work_plan_revisions", "document_version_heads", "document_versions"],
  };
  const count = answer.rows.length;
  const summary = {
    sourceVersionId: input.source.versionId,
    answerDigest: request.answerDigest,
    methodVersion: review.analysis.version,
    methodRunId: review.runId, activationRevision: review.activationRevision,
    basis:
      review.analysis.shape.learned || review.analysis.shape.partition
        ? "INFERRED_FROM_EXAMPLES"
        : "EXPLICIT_CALCULATION",
    ...(answer.policy && { recommendation: answer.policy.nodes[0]!.kind, verifiedCashMinor: null }),
    ...(answer.decision && { recommendation: answer.decision.recommendation, verifiedCashMinor: null }),
    recognizedProfitMinor: null,
  } as const;
  const result: AnalysisQueryResult = {
    kind: "operational_query_result",
    version: 1,
    intent: analysisIntent,
    status: "ok",
    asOf,
    source,
    data: { ...answer, ...summary },
    count,
    truncated: false,
    page: {
      limit: 32,
      returned: count,
      totalCount: count,
      totalCountExact: true,
      hasMore: false,
      nextCursor: null,
      truncated: false,
    },
    meta: { version: 1, source, asOf },
    execution: {
      id: receipt.id,
      workId: receipt.workId,
      workInputId: receipt.workInputId,
      executionKey: receipt.executionKey,
      status: "succeeded",
    },
  };
  await finishWorkQueryExecution({
    tenantId,
    executionId: receipt.id,
    status: "succeeded",
    rowCount: count,
    durationMs: performance.now() - started,
    resultSummary: { ...summary, presentationDigest: digest(operationalQueryPresentation(result).summary) },
  });
  return result;
}
