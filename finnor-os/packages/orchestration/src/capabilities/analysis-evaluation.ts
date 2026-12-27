import { challengeDecision } from "../../../capability-evolution/src/decision-verifier";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { z } from "zod";
import { buildGoalSpec, buildPlanningWorldSnapshot } from "@finnor/planning";
import { describeLLMRoute, type LLMProvider } from "@finnor/tools/llm";
import {
  AnalysisCatalog,
  Table,
  analysisRequest,
  analysisIntent,
  bindAnalysis,
  family,
} from "../../../capability-evolution/src/analysis";
import { checkAnalysis, expectedAnalysis } from "../../../capability-evolution/src/analysis-verifier";
import { proposeAnalysis } from "../../../capability-evolution/src/proposer";
import { runAnalysisProcess } from "../../../capability-evolution/src/search-process";
import { digest } from "../../../governed-execution/src/canonical";
import { createDefaultPluginRegistry } from "../plugin-registry";
import { defaultObjectiveSuccessCondition } from "../objective-success";
import { LLMPlanner, type PlanningResult } from "../planner";
import { capabilityDigest } from "./policy";
import { verifiedAnalysisGap, projectAnalysis, analysisPlan, contractDigest } from "./analysis-runtime";
import { plannerCandidateEnvironmentDigest } from "./planner-environment";
import type { CapabilityActor, CapabilityRun } from "./contracts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const protocol = "EXACT_GROUPS_COVERAGE_AND_NATIVE_QUERY_V1";
const qualified = z.object({
  schema: z.literal("finnor.planner-analysis-evaluation.v1"),
  candidate: AnalysisCatalog,
  candidateDigest: hash,
  plannerEnvironmentDigest: hash,
  evaluatorDigest: hash,
  protocol: z.literal(protocol),
  executionAuthorityGranted: z.literal(false),
  holdoutAvailableToOptimizer: z.literal(false),
  qualification: z.literal("OFFLINE_PROPOSALS_ONLY"),
  attributableIncrementalNetProfit: z.null(),
  observations: z
    .array(
      z.object({
        caseDigest: hash,
        expectedDigest: hash,
        baseline: z.boolean(),
        guided: z.literal(true),
        bytes: z.number().int().positive().max(1536),
        actualDigest: hash,
        guidedActions: z.tuple([z.literal(analysisIntent)]),
      }),
    )
    .length(3),
  disproofPassed: z.literal(true),
  examplePassed: z.literal(true),
  metricCalls: z.literal(8),
  holdout: z.object({
    tasks: z.literal(3),
    baseline: z.number().nonnegative().lt(1),
    candidate: z.literal(1),
    disposition: z.literal("IMPROVED_ON_THIS_HELDOUT_CUT"),
  }),
});

export function checkAnalysisQualification(run: CapabilityRun, revision: number) {
  if (
    run.status !== "SUCCEEDED" ||
    !run.result ||
    run.resultDigest !== capabilityDigest(run.result) ||
    run.request.kind !== "gepa_optimize" ||
    !("plannerAttemptId" in run.request.dataset) ||
    !run.request.dataset.analysis ||
    run.request.maxMetricCalls < 8
  )
    throw Error("ANALYSIS_RESULT_MISMATCH");
  const r = qualified.parse(run.result),
    c = r.candidate;
  if (
    c.attemptId !== run.request.dataset.plannerAttemptId ||
    c.tenantId !== run.tenantId ||
    c.principalId !== run.principalId ||
    c.authorityRevision !== revision ||
    c.family !== family(c.shape) ||
    c.contractDigest !== contractDigest() ||
    Date.parse(c.expiresAt) <= Date.now() ||
    capabilityDigest(c) !== r.candidateDigest ||
    new Set(r.observations.map((o) => o.caseDigest)).size !== 3 ||
    r.observations.some((o) => o.actualDigest !== o.expectedDigest) ||
    r.holdout.baseline !== r.observations.filter((o) => o.baseline).length / 3 ||
    r.evaluatorDigest !== capabilityDigest({ protocol, observations: r.observations })
  )
    throw Error("ANALYSIS_QUALIFICATION_FAILED");
  return r;
}

const offline: LLMProvider = {
  name: "no-model-analysis-clarification",
  async complete({ user }) {
    const input = JSON.parse(user) as { goal: { criteria: { id: string }[] } };
    const ids = input.goal.criteria.map((c) => c.id);
    return JSON.stringify({
      candidates: [
        {
          version: 1,
          candidateKey: "clarify",
          nodes: [
            {
              key: "ask",
              kind: "action",
              actionType: "clarification_request",
              supports: ids,
              payload: { question: "Which approved calculation should I use?", missingFields: ["calculation"] },
            },
            ...ids.map((criterionId, i) => ({ key: "check_" + i, kind: "check", criterionId, dependsOn: ["ask"] })),
          ],
        },
      ],
    });
  },
};

function inspect(plan: PlanningResult, request: unknown) {
  const material = plan.compilation.selected?.graph?.nodes.filter((n) => n.kind !== "check") ?? [];
  return {
    valid: material.length === 1 && material[0]?.kind === "query" && digest(material[0].request) === digest(request),
    actions: material.map((n) => (n.kind === "query" ? n.request.intent : n.kind === "action" ? n.actionType : n.kind)),
  };
}

export async function evaluateAnalysis(actor: CapabilityActor, run: CapabilityRun, environment: string) {
  const { request } = run;
  if (
    request.kind !== "gepa_optimize" ||
    !("plannerAttemptId" in request.dataset) ||
    !request.dataset.analysis ||
    request.maxMetricCalls < 8 ||
    process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED !== "1"
  )
    throw Error("ANALYSIS_NOT_ENABLED");
  const verified = await verifiedAnalysisGap(actor, request.dataset);
  if (!verified || digest(verified.input.source) !== digest(request.dataset.source))
    throw Error("ANALYSIS_SOURCE_CHANGED");
  const deadlineAt = Date.parse(run.deadlineAt);
  const { candidate, search } = await proposeAnalysis(verified.incident, deadlineAt);
  const { input, evidence } = verified;
  const route = describeLLMRoute("planning", "background");
  if (route.providerIdentities.some((p) => p.identity === null)) throw Error("ANALYSIS_ROUTE_UNQUALIFIED");
  const substitute = !route.providerIdentities.length;
  const planner = new LLMPlanner(createDefaultPluginRegistry(), substitute ? offline : undefined);
  const auth = { ...actor, employeeId: actor.userId };
  const { answer } = await projectAnalysis(input, candidate, deadlineAt);
  const { shape, bindings } = input.request;
  const labels = input.table.examples?.checks;
  if (shape.learned && !labels) throw Error("ANALYSIS_HOLDOUT_MISSING");
  // Check every held-out row before aggregation so offsetting errors cannot pass.
  if (shape.learned && labels) {
    const records = labels.map(({ input }, i) =>
      Object.fromEntries([["case_key", "c" + i], ...bindings.fields.map((f, j) => [f, input[j]!])]),
    );
    const test = Table.parse({ records });
    const isolated = {
      shape: { ...candidate.shape, join: false, reduce: "sum" as const, predicate: null, order: null },
      bindings: { ...bindings, group: "case_key", filter: null, limit: 32 },
    };
    delete isolated.shape.scalar;
    const got = await runAnalysisProcess(test, isolated, deadlineAt);
    if (
      !checkAnalysis(
        test,
        { ...isolated, shape: { ...isolated.shape, program: [] } },
        got,
        labels.map((l) => l.output),
      )
    )
      throw new CapabilityEngineError("ANALYSIS_INDEPENDENT_LABEL_MISMATCH", undefined, "NOT_DISPATCHED");
  }
  const classes = input.table.classification?.checks;
  if (shape.partition) {
    if (!classes || !candidate.shape.partition?.rule) throw Error("ANALYSIS_HOLDOUT_MISSING");
    // A different power of two on each row makes every possible subset
    // observable. Swapping two labels cannot hide behind equal group counts.
    const columns = shape.partition.fields;
    const weight = ["weight", "weight_a", "weight_b", "weight_c"].find((k) => !columns.includes(k))!;
    const test = Table.parse({
      records: classes.map((e, i) =>
        Object.fromEntries([[weight, 2 ** i], ...columns.map((f, j) => [f, e.input[j]!])]),
      ),
    });
    const isolated = {
      shape: { ...candidate.shape, program: [0], width: 1, reduce: "sum" as const, predicate: null, order: null },
      bindings: { ...bindings, fields: [weight], filter: null, limit: 32 },
    };
    delete isolated.shape.scalar;
    const got = await runAnalysisProcess(test, isolated, deadlineAt);
    const expected = expectedAnalysis(
      test,
      isolated,
      undefined,
      classes.map((e) => e.output),
    );
    if (digest(got) !== digest(expected))
      throw new CapabilityEngineError("ANALYSIS_INDEPENDENT_CLASS_MISMATCH", undefined, "NOT_DISPATCHED");
  }
  const disproof = structuredClone(input.table);
  if (disproof.decision) Reflect.deleteProperty(disproof.decision, "currency");
  else if (shape.scalar) disproof.records = [];
  else delete disproof.records[0]![shape.partition?.fields[0] ?? bindings.group];
  if (disproof.lookup) delete disproof.lookup.records[0]![bindings.group];
  const invalid = Table.safeParse(disproof);
  const broken = invalid.success && bindAnalysis(input.objective, invalid.data);
  const disproofPassed =
    (!broken || family(broken.shape) !== candidate.family) &&
    !analysisRequest("Do not " + input.objective) &&
    !analysisRequest('"' + input.objective + '"');
  const observations = [];
  const comparisons = [];
  let matchedRows = 0;
  for (let i = 0; i < 3; i++) {
    if (Date.now() >= deadlineAt) throw Error("ANALYSIS_DEADLINE");
    // Independent cases. The proposer never sees the comparison rows.
    const table = structuredClone(input.table);
    const originals = input.table.records;
    const expectedLabels: number[] = [],
      expectedClasses: string[] = [];
    const challenge = table.decision && challengeDecision(table.decision, i);
    if (challenge) table.decision = Table.parse({ records: [], decision: challenge.facts }).decision;
    else
      table.records = Array.from(
        { length: classes ? classes.length + i : shape.learned ? labels!.length : 5 + i },
        (_, j) => {
          const item = { ...originals[(j + i) % originals.length]! };
          if (shape.learned) {
            const sample = labels![(i + j) % labels!.length]!;
            expectedLabels.push(sample.output);
            bindings.fields.forEach((f, k) => {
              item[f] = sample.input[k]!;
            });
          } else {
            for (const [k, f] of bindings.fields.entries()) {
              if (f !== table.lookup?.key && Object.hasOwn(item, f)) item[f] = (j + 1) * (k + 3) - 2 * i;
            }
          }
          if (classes && shape.partition) {
            const check = classes[(i + j) % classes.length]!;
            expectedClasses.push(check.output);
            shape.partition.fields.forEach((f, k) => {
              item[f] = check.input[k]!;
            });
          }
          if (!shape.scalar && bindings.group !== table.lookup?.key && Object.hasOwn(item, bindings.group))
            item[bindings.group] = "batch" + ((j + i) % (2 + i));
          return item;
        },
      );
    const objective =
      ["Please calculate ", "Report ", "Show "][i]! +
      input.objective.replace(
        /^(?:please )?(?:calculate|compute|show|find|report|give me|rank|compare|summarize|list) /i,
        "",
      );
    const reformulated = bindAnalysis(objective, table);
    const task =
      challenge?.task ??
      (reformulated && family(reformulated.shape) === candidate.family ? objective : input.objective);
    const parsed = bindAnalysis(task, Table.parse(table), bindings.contactEligible === true && i !== 2);
    if (!parsed || family(parsed.shape) !== candidate.family) throw Error("ANALYSIS_HOLDOUT_INVALID");
    const expected = expectedAnalysis(
      table,
      parsed,
      shape.learned ? expectedLabels : undefined,
      classes && expectedClasses,
    );
    matchedRows += expected.matched;
    const { answer: observed, bytes } = await projectAnalysis(
      { ...input, table, request: parsed },
      candidate,
      deadlineAt,
    );
    const goal = buildGoalSpec({ objective: task, successCondition: { ...defaultObjectiveSuccessCondition(task) } });
    const snapshot = buildPlanningWorldSnapshot({
      tenantId: actor.tenantId,
      workId: goal.workId,
      workInputId: goal.workInputId,
      plannerAttemptId: goal.workId,
      verticalKey: "private_equity",
      capturedAt: new Date().toISOString(),
      canonicalStateHash: digest(table),
      decisionContextHash: digest(goal),
      currentEffects: [],
      authority: evidence.snapshot.authority,
      capabilities: evidence.snapshot.capabilities,
      sourceHealth: { status: "complete", missing: [] },
    });
    const baseline = await planner.plan(
      task,
      auth,
      { shortTerm: null, longTerm: null, semantic: [], episodic: [], patterns: null },
      {
        channel: "background",
        optimizationReplay: true,
        planningSnapshot: snapshot,
        constraints: evidence.constraints,
        goalSpec: goal,
        deadlineAt,
      },
    );
    const proposed = analysisPlan(goal, input.source.versionId, candidate.family, observed);
    const guided = await planner.compileCandidatePlans({
      candidates: [proposed],
      tenantContext: auth,
      goal,
      verticalKey: "private_equity",
      constraints: evidence.constraints,
      snapshot,
      useDatabase: false,
    });
    const oracle = {
      intent: analysisIntent,
      workId: goal.workId,
      family: candidate.family,
      sourceVersionId: input.source.versionId,
      answerDigest: digest(expected),
    };
    const before = inspect(baseline, oracle),
      after = inspect(guided, oracle);
    observations.push({
      caseDigest: digest({ table, task }),
      expectedDigest: digest(expected),
      actualDigest: digest(observed),
      baseline: before.valid,
      guided: after.valid && digest(expected) === digest(observed),
      bytes,
      guidedActions: after.actions,
    });
    comparisons.push({ baselineActions: before.actions, guidedActions: after.actions, rows: expected.examined });
  }
  if (!matchedRows || !observations.some((o) => o.guided)) throw Error("ANALYSIS_NO_VALID_PROPOSAL");
  if ((await plannerCandidateEnvironmentDigest()) !== environment) throw Error("ANALYSIS_ENVIRONMENT_CHANGED");
  const baseline = observations.filter((o) => o.baseline).length / observations.length;
  const score = observations.filter((o) => o.guided).length / observations.length;
  return {
    schema: "finnor.planner-analysis-evaluation.v1",
    protocol,
    candidate,
    candidateDigest: capabilityDigest(candidate),
    plannerEnvironmentDigest: environment,
    executionAuthorityGranted: false,
    holdoutAvailableToOptimizer: false,
    proposer: shape.decision ? "CONTROLLED_OPERATOR_SEARCH_NO_MODEL" : "CONTROLLED_SCHEMA_AND_EXAMPLE_SYNTHESIS",
    search,
    observations,
    comparisons,
    evaluatorDigest: capabilityDigest({ protocol, observations }),
    examplePassed: true,
    disproofPassed,
    example: {
      request: input.objective,
      source: input.source,
      answer,
      disproof: shape.decision ? "missing currency" : shape.scalar ? "missing rows" : "missing grouping input",
    },
    metricCalls: 8,
    qualification: "OFFLINE_PROPOSALS_ONLY",
    attributableIncrementalNetProfit: null,
    baselineProvider: substitute ? "CONTROLLED_CLARIFICATION_NO_MODEL" : "CONFIGURED_PLANNING_ROUTE",
    holdout: {
      tasks: 3,
      baseline,
      candidate: score,
      disposition:
        disproofPassed && score === 1 && score > baseline
          ? "IMPROVED_ON_THIS_HELDOUT_CUT"
          : "NO_VERIFIED_HOLDOUT_IMPROVEMENT",
    },
  };
}
