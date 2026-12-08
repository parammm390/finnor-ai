import { compareArtifactValue } from "./artifact-comparison";
import { canonicalSerialize, deepFreeze, semanticHash } from "./canonical";
import { affectedNodes } from "./compiler";
import { ZERO, add, cmp, sub, type DecimalString } from "./decimal";
import { UnderwritingError, fail } from "./errors";
import { executeGeneric, executeUnderwritingModel } from "./executor";
import { finalizeRunResult, runResultHash } from "./result";
import { applyScenario, inputSnapshotHash, sealInputSnapshot } from "./snapshot";
import {
  UNDERWRITING_ENGINE_VERSION,
  type BranchExecutionProof,
  type BranchParentBasis,
  type BranchParentRef,
  type ClassifiedInputChange,
  type ComparisonPolicy,
  type CompiledUnderwritingModel,
  type InputChangeClassification,
  type InputChangeKind,
  type InteractionOutputDecomposition,
  type ModelValue,
  type ScenarioInteractionAnalysis,
  type StandaloneInputEffect,
  type TypedAssumptionPatch,
  type UnderwritingInputSnapshot,
  type UnderwritingRunResult,
  type UnderwritingScenario,
} from "./types";

export function computeSourceCutDigest(snapshot: UnderwritingInputSnapshot): string {
  const sources = Object.keys(snapshot.values)
    .sort()
    .map((nodeId) => {
      const input = snapshot.values[nodeId]!;
      return {
        nodeId,
        truthClass: input.truthClass,
        status: input.status,
        provenance: input.provenance,
      };
    });
  return semanticHash({
    schema: "finnor.underwriting.source-cut.v1",
    investmentCaseId: snapshot.investmentCaseId,
    worldAt: snapshot.worldAt,
    sources,
  });
}

export function buildTypedAssumptionPatch(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  scenario: UnderwritingScenario,
  context?: { entityId?: string; sourceCutDigest?: string },
): readonly TypedAssumptionPatch[] {
  const cutRef = context?.sourceCutDigest ?? computeSourceCutDigest(baseSnapshot);
  const entityId = context?.entityId ?? baseSnapshot.investmentCaseId;
  const patches: TypedAssumptionPatch[] = [];
  for (const override of [...scenario.overrides].sort((left, right) => left.nodeId.localeCompare(right.nodeId))) {
    const node = model.nodeById[override.nodeId];
    if (!node || node.kind !== "input") {
      fail("SCENARIO_INVALID_TARGET", "Typed assumption patch target is not a compiled InputNode", { nodeId: override.nodeId });
    }
    const baseInput = baseSnapshot.values[override.nodeId] ?? null;
    const fromValue = baseInput?.value ?? null;
    let periodIds: string[] | undefined;
    if (node.shape === "series" && override.value && typeof override.value === "object") {
      const baseRecord = fromValue && typeof fromValue === "object" ? (fromValue as Record<string, unknown>) : {};
      const nextRecord = override.value as Record<string, unknown>;
      const changedPeriods = Object.keys(nextRecord)
        .filter((periodId) => canonicalSerialize(baseRecord[periodId] ?? null) !== canonicalSerialize(nextRecord[periodId] ?? null))
        .sort();
      periodIds = changedPeriods.length ? changedPeriods : Object.keys(nextRecord).sort();
    }
    patches.push({
      nodeId: override.nodeId,
      entityId,
      ...(periodIds ? { periodIds } : {}),
      unit: node.unit,
      ...(node.currency ? { currency: node.currency } : {}),
      shape: node.shape,
      valueType: node.valueType,
      fromValue,
      toValue: override.value,
      sourceKind: node.source?.kind ?? baseInput?.provenance[0]?.kind ?? "explicit",
      sourceCutRef: cutRef,
      ...(override.reason ? { reason: override.reason } : {}),
    });
  }
  return deepFreeze(patches);
}

export function buildBranchParentRef(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  baseResult: UnderwritingRunResult,
  meta: { parentRunId: string; modelVersionId: string },
): Readonly<BranchParentRef> {
  const sealedBase = sealInputSnapshot(baseSnapshot);
  return deepFreeze({
    parentRunId: meta.parentRunId,
    parentInputHash: sealedBase.semanticHash!,
    parentResultHash: baseResult.resultSemanticHash,
    modelVersionId: meta.modelVersionId,
    modelSemanticHash: model.semanticHash,
    engineVersion: UNDERWRITING_ENGINE_VERSION,
    worldAt: sealedBase.worldAt,
    sourceCutDigest: computeSourceCutDigest(sealedBase),
    rebased: false as const,
    promoted: false as const,
  });
}

export function buildBranchParentBasis(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  baseResult: UnderwritingRunResult,
  scenario: UnderwritingScenario,
  meta: { parentRunId: string; modelVersionId: string; entityId?: string },
): Readonly<BranchParentBasis> {
  const parentRef = buildBranchParentRef(model, baseSnapshot, baseResult, meta);
  const patch = buildTypedAssumptionPatch(model, baseSnapshot, scenario, {
    entityId: meta.entityId ?? baseSnapshot.investmentCaseId,
    sourceCutDigest: parentRef.sourceCutDigest,
  });
  return deepFreeze({ ...parentRef, patch });
}

export interface IncrementalBranchOptions {
  parentRunId?: string;
  parentBasis?: BranchParentRef;
  verifyWithOracle?: boolean;
  oraclePolicy?: ComparisonPolicy;
}

export interface IncrementalBranchExecution {
  result: Readonly<UnderwritingRunResult>;
  effectiveSnapshot: Readonly<UnderwritingInputSnapshot>;
  proof: Readonly<BranchExecutionProof>;
}

function assertParentIntegrity(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  baseResult: UnderwritingRunResult,
): Readonly<UnderwritingInputSnapshot> {
  const sealedBase = sealInputSnapshot(baseSnapshot);
  if (baseResult.engineVersion !== UNDERWRITING_ENGINE_VERSION) {
    fail("MODEL_SCHEMA_INVALID", "Parent Run engine version does not match current underwriting engine", {
      parentEngineVersion: baseResult.engineVersion,
      currentEngineVersion: UNDERWRITING_ENGINE_VERSION,
    });
  }
  if (baseResult.modelSemanticHash !== model.semanticHash) {
    fail("MODEL_SEMANTIC_HASH_MISMATCH", "Parent Run ModelVersion hash does not match compiled model");
  }
  if (baseResult.inputSemanticHash !== sealedBase.semanticHash) {
    fail("INPUT_SEMANTIC_HASH_MISMATCH", "Parent Run result does not match the supplied parent InputSnapshot");
  }
  if (runResultHash(baseResult) !== baseResult.resultSemanticHash) {
    fail("RESULT_SEMANTIC_HASH_MISMATCH", "Parent Run result failed semantic-hash verification");
  }
  return sealedBase;
}

function compareResultsByPolicy(
  left: UnderwritingRunResult,
  right: UnderwritingRunResult,
  policy: ComparisonPolicy,
): string[] {
  const mismatches: string[] = [];
  if (left.status !== right.status || left.validity !== right.validity) {
    mismatches.push(`status/validity mismatch: ${left.status}/${left.validity} vs ${right.status}/${right.validity}`);
  }
  if (policy.mode === "EXACT_DECIMAL" && left.resultSemanticHash !== right.resultSemanticHash) {
    mismatches.push(`resultSemanticHash mismatch: ${left.resultSemanticHash} vs ${right.resultSemanticHash}`);
  }
  const outputIds = [...new Set([...Object.keys(left.outputs), ...Object.keys(right.outputs)])].sort();
  for (const id of outputIds) {
    const a = left.outputs[id];
    const b = right.outputs[id];
    if (!a || !b) {
      mismatches.push(`output ${id} missing on one side`);
      continue;
    }
    if (a.valueType === "decimal" && a.shape === "scalar") {
      const comparison = compareArtifactValue({
        modelValue: a.value as DecimalString,
        artifactValue: b.value as DecimalString,
        calculationStatus: "verified",
        policy,
      });
      if (comparison.status !== "MATCH") mismatches.push(`output ${id} mismatch: ${String(a.value)} vs ${String(b.value)}`);
    } else if (a.valueType === "decimal" && a.shape === "series") {
      const leftSeries = a.value as Record<string, DecimalString>;
      const rightSeries = b.value as Record<string, DecimalString>;
      const periods = [...new Set([...Object.keys(leftSeries), ...Object.keys(rightSeries)])].sort();
      for (const periodId of periods) {
        const comparison = compareArtifactValue({
          modelValue: leftSeries[periodId]!,
          artifactValue: rightSeries[periodId] ?? null,
          calculationStatus: "verified",
          policy,
        });
        if (comparison.status !== "MATCH") {
          mismatches.push(`output ${id}[${periodId}] mismatch: ${String(leftSeries[periodId])} vs ${String(rightSeries[periodId])}`);
        }
      }
    } else if (canonicalSerialize(a.value) !== canonicalSerialize(b.value)) {
      mismatches.push(`output ${id} value mismatch`);
    }
  }
  if (canonicalSerialize(left.checks) !== canonicalSerialize(right.checks)) {
    mismatches.push("checks mismatch between incremental and oracle runs");
  }
  return mismatches;
}

export function executeUnderwritingBranchIncremental(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  baseResult: UnderwritingRunResult,
  scenario?: UnderwritingScenario,
  options?: IncrementalBranchOptions,
): Readonly<IncrementalBranchExecution> {
  const sealedBase = assertParentIntegrity(model, baseSnapshot, baseResult);
  let applied: ReturnType<typeof applyScenario>;
  try {
    applied = applyScenario(model, sealedBase, scenario, options?.parentBasis);
  } catch (error) {
    const failedResult = finalizeRunResult({
      status: "FAILED",
      validity: error instanceof UnderwritingError && error.code === "NON_CONVERGENT" ? "NON_CONVERGENT" : "INCOMPLETE",
      modelSemanticHash: model.semanticHash,
      inputSemanticHash: inputSnapshotHash(sealedBase),
      scenarioSemanticHash: scenario?.semanticHash,
      failure: error,
    });
    return deepFreeze({
      result: failedResult,
      effectiveSnapshot: sealedBase,
      proof: {
        mode: "FULL_FALLBACK",
        fallbackReason: "SCENARIO_APPLICATION_FAILED",
        affectedNodeIds: [],
        recomputedNodeCount: 0,
        reusedNodeCount: 0,
        totalNodeCount: model.executionOrder.length,
        ...(options?.parentRunId ? { parentRunId: options.parentRunId } : {}),
        parentResultHash: baseResult.resultSemanticHash,
      },
    });
  }

  const changedInputIds = Object.keys(model.nodeById)
    .filter((nodeId) => model.nodeById[nodeId]?.kind === "input")
    .filter((nodeId) => canonicalSerialize(sealedBase.values[nodeId] ?? null) !== canonicalSerialize(applied.snapshot.values[nodeId] ?? null))
    .sort();
  const affectedNodeIds = changedInputIds.length ? affectedNodes(model, changedInputIds) : [];
  const affectedSet = new Set(affectedNodeIds);

  let fallbackReason: string | undefined;
  if (baseResult.status !== "SUCCEEDED") {
    fallbackReason = "PARENT_RUN_NOT_SUCCEEDED";
  } else if (model.model.runtime) {
    fallbackReason = "SPECIALIZED_RUNTIME_REQUIRES_FULL_EXECUTION";
  } else if (model.model.circularBlocks.some((block) => block.nodeIds.some((id) => affectedSet.has(id)))) {
    fallbackReason = "CIRCULAR_BLOCK_IN_AFFECTED_CLOSURE";
  } else {
    for (const nodeId of model.executionOrder) {
      if (affectedSet.has(nodeId)) continue;
      const node = model.nodeById[nodeId]!;
      if (!baseResult.values[nodeId] && !(node.kind === "input" && !node.required)) {
        fallbackReason = "MISSING_BASE_NODE_VALUE";
        break;
      }
    }
  }

  const totalNodeCount = model.executionOrder.length;
  let result: Readonly<UnderwritingRunResult>;
  let mode: "EXACT_INCREMENTAL" | "FULL_FALLBACK";
  let recomputedNodeCount: number;
  let reusedNodeCount: number;

  if (fallbackReason) {
    result = executeUnderwritingModel(model, sealedBase, scenario, options?.parentBasis);
    mode = "FULL_FALLBACK";
    recomputedNodeCount = totalNodeCount;
    reusedNodeCount = 0;
  } else {
    result = executeGeneric(model, applied.snapshot, applied.scenarioSemanticHash, {
      baseValues: baseResult.values,
      affectedSet,
    });
    mode = "EXACT_INCREMENTAL";
    recomputedNodeCount = affectedSet.size;
    reusedNodeCount = totalNodeCount - recomputedNodeCount;
  }

  const policy: ComparisonPolicy = options?.oraclePolicy ?? { mode: "EXACT_DECIMAL" };
  let oracleVerified: boolean | undefined;
  if (options?.verifyWithOracle) {
    const oracle = executeUnderwritingModel(model, sealedBase, scenario, options?.parentBasis);
    const mismatches = compareResultsByPolicy(result, oracle, policy);
    if (mismatches.length > 0) {
      fail("RESULT_SEMANTIC_HASH_MISMATCH", "Incremental branch execution diverged from full-run oracle", {
        mismatches,
        mode,
        affectedNodeIds,
      });
    }
    oracleVerified = true;
  }

  return deepFreeze({
    result,
    effectiveSnapshot: applied.snapshot,
    proof: {
      mode,
      ...(fallbackReason ? { fallbackReason } : {}),
      affectedNodeIds,
      recomputedNodeCount,
      reusedNodeCount,
      totalNodeCount,
      ...(options?.parentRunId ? { parentRunId: options.parentRunId } : {}),
      parentResultHash: baseResult.resultSemanticHash,
      ...(oracleVerified !== undefined ? { oracleVerified, oraclePolicy: policy } : {}),
    },
  });
}

export function verifyBranchAgainstOracle(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  baseResult: UnderwritingRunResult,
  scenario?: UnderwritingScenario,
  policy: ComparisonPolicy = { mode: "EXACT_DECIMAL" },
): Readonly<{
  equivalent: boolean;
  parentUnchanged: boolean;
  incremental: Readonly<UnderwritingRunResult>;
  oracle: Readonly<UnderwritingRunResult>;
  proof: Readonly<BranchExecutionProof>;
  mismatches: readonly string[];
}> {
  const parentInputHashBefore = inputSnapshotHash(baseSnapshot);
  const parentResultHashBefore = runResultHash(baseResult);
  const branch = executeUnderwritingBranchIncremental(model, baseSnapshot, baseResult, scenario);
  const oracle = executeUnderwritingModel(model, baseSnapshot, scenario);
  const mismatches = compareResultsByPolicy(branch.result, oracle, policy);
  const parentUnchanged = inputSnapshotHash(baseSnapshot) === parentInputHashBefore
    && runResultHash(baseResult) === parentResultHashBefore;
  return deepFreeze({
    equivalent: mismatches.length === 0 && parentUnchanged,
    parentUnchanged,
    incremental: branch.result,
    oracle,
    proof: {
      ...branch.proof,
      oracleVerified: mismatches.length === 0,
      oraclePolicy: policy,
    },
    mismatches,
  });
}

export function classifyInputChanges(
  leftSnapshot: UnderwritingInputSnapshot,
  rightSnapshot: UnderwritingInputSnapshot,
): Readonly<InputChangeClassification> {
  const worldAtChanged = leftSnapshot.worldAt !== rightSnapshot.worldAt;
  const assumptionChangedIds: string[] = [];
  const sourceDataChangedIds: string[] = [];
  const truthStatusChangedIds: string[] = [];
  const mixedChangedIds: string[] = [];
  const byNodeId: Record<string, ClassifiedInputChange> = {};

  const nodeIds = [...new Set([...Object.keys(leftSnapshot.values), ...Object.keys(rightSnapshot.values)])].sort();
  for (const nodeId of nodeIds) {
    const left = leftSnapshot.values[nodeId] ?? null;
    const right = rightSnapshot.values[nodeId] ?? null;
    if (canonicalSerialize(left) === canonicalSerialize(right)) continue;

    const valueChanged = canonicalSerialize(left?.value ?? null) !== canonicalSerialize(right?.value ?? null);
    const provenanceChanged = canonicalSerialize(left?.provenance ?? []) !== canonicalSerialize(right?.provenance ?? []);
    const statusChanged = (left?.status ?? null) !== (right?.status ?? null);
    const truthClassChanged = (left?.truthClass ?? null) !== (right?.truthClass ?? null);
    const isScenarioOverride = left?.truthClass === "SCENARIO_OVERRIDE" || right?.truthClass === "SCENARIO_OVERRIDE";

    let kind: InputChangeKind;
    if (isScenarioOverride) {
      kind = provenanceChanged ? "MIXED" : "ASSUMPTION_OVERRIDE";
    } else if (statusChanged && (!valueChanged || right?.status !== "KNOWN")) {
      kind = "TRUTH_STATUS_CHANGE";
    } else {
      kind = "SOURCE_DATA_UPDATE";
    }

    if (kind === "ASSUMPTION_OVERRIDE") assumptionChangedIds.push(nodeId);
    else if (kind === "SOURCE_DATA_UPDATE") sourceDataChangedIds.push(nodeId);
    else if (kind === "TRUTH_STATUS_CHANGE") truthStatusChangedIds.push(nodeId);
    else mixedChangedIds.push(nodeId);

    byNodeId[nodeId] = {
      nodeId,
      kind,
      left,
      right,
      valueChanged,
      provenanceChanged,
      statusChanged,
      truthClassChanged,
    };
  }

  const sourceCutChanged = worldAtChanged || sourceDataChangedIds.length > 0 || truthStatusChangedIds.length > 0 || mixedChangedIds.length > 0;
  return deepFreeze({
    worldAtChanged,
    sourceCutChanged,
    assumptionChangedIds,
    sourceDataChangedIds,
    truthStatusChangedIds,
    mixedChangedIds,
    byNodeId,
  });
}

function recursiveInputDependencies(model: CompiledUnderwritingModel, nodeId: string): Set<string> {
  const visited = new Set<string>();
  const visit = (id: string) => {
    for (const dep of model.dependencyGraph[id] ?? []) {
      if (visited.has(dep)) continue;
      visited.add(dep);
      visit(dep);
    }
  };
  visit(nodeId);
  return visited;
}

export function analyzeScenarioInteractions(
  model: CompiledUnderwritingModel,
  baseSnapshot: UnderwritingInputSnapshot,
  baseResult: UnderwritingRunResult,
  scenario: UnderwritingScenario,
): Readonly<ScenarioInteractionAnalysis> {
  const sealedBase = assertParentIntegrity(model, baseSnapshot, baseResult);
  const overrideNodeIds = [...new Set(scenario.overrides.map((item) => item.nodeId))].sort();
  if (overrideNodeIds.length === 0 || baseResult.status !== "SUCCEEDED") {
    return deepFreeze({
      schemaVersion: "underwriting-interaction-analysis.v1" as const,
      multiInput: overrideNodeIds.length >= 2,
      overrideNodeIds,
      hasNonAdditiveInteraction: false,
      outputs: {},
    });
  }

  const joint = executeUnderwritingBranchIncremental(model, sealedBase, baseResult, scenario).result;
  if (joint.status !== "SUCCEEDED") {
    return deepFreeze({
      schemaVersion: "underwriting-interaction-analysis.v1" as const,
      multiInput: overrideNodeIds.length >= 2,
      overrideNodeIds,
      hasNonAdditiveInteraction: false,
      outputs: {},
    });
  }

  const standaloneRuns = new Map<string, { overrideValue: ModelValue; result: Readonly<UnderwritingRunResult> }>();
  for (const override of scenario.overrides) {
    const singleScenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: `${scenario.name} [isolated:${override.nodeId}]`,
      overrides: [override],
    };
    const single = executeUnderwritingBranchIncremental(model, sealedBase, baseResult, singleScenario).result;
    standaloneRuns.set(override.nodeId, { overrideValue: override.value, result: single });
  }

  const outputs: Record<string, InteractionOutputDecomposition> = {};
  let hasNonAdditiveInteraction = false;

  for (const outputNodeId of Object.keys(joint.outputs).sort()) {
    const baseOut = baseResult.outputs[outputNodeId];
    const jointOut = joint.outputs[outputNodeId];
    if (!baseOut || !jointOut || jointOut.valueType !== "decimal") continue;
    const jointUnchanged = canonicalSerialize(baseOut.value) === canonicalSerialize(jointOut.value);

    const deps = recursiveInputDependencies(model, outputNodeId);
    const changedInputIds = overrideNodeIds.filter((id) => deps.has(id));
    if (changedInputIds.length === 0) continue;
    if (jointUnchanged && changedInputIds.length <= 1) continue;

    if (jointOut.shape === "scalar") {
      const jointDelta = sub(jointOut.value as DecimalString, baseOut.value as DecimalString);
      const standaloneEffects: StandaloneInputEffect[] = [];
      const deltas: DecimalString[] = [];
      let allStandaloneSucceeded = true;

      for (const inputId of changedInputIds) {
        const entry = standaloneRuns.get(inputId)!;
        const singleOut = entry.result.status === "SUCCEEDED" ? entry.result.outputs[outputNodeId] : undefined;
        if (!singleOut) {
          allStandaloneSucceeded = false;
          standaloneEffects.push({ nodeId: inputId, overrideValue: entry.overrideValue, standaloneValue: null, standaloneDelta: null });
          continue;
        }
        const delta = sub(singleOut.value as DecimalString, baseOut.value as DecimalString);
        deltas.push(delta);
        standaloneEffects.push({ nodeId: inputId, overrideValue: entry.overrideValue, standaloneValue: singleOut.value, standaloneDelta: delta });
      }

      const sumOfStandaloneDeltas = allStandaloneSucceeded ? (deltas.length ? add(...deltas) : ZERO) : null;
      const interactionResidual = allStandaloneSucceeded && sumOfStandaloneDeltas !== null ? sub(jointDelta, sumOfStandaloneDeltas) : null;
      const hasStandaloneEffect = !allStandaloneSucceeded || deltas.some((delta) => cmp(delta, ZERO) !== 0);
      if (jointUnchanged && !hasStandaloneEffect) continue;
      const classification = changedInputIds.length <= 1
        ? (allStandaloneSucceeded ? "SINGLE_INPUT_EFFECT" : "INDETERMINATE_STANDALONE_FAILURE")
        : !allStandaloneSucceeded || interactionResidual === null
          ? "INDETERMINATE_STANDALONE_FAILURE"
          : cmp(interactionResidual, ZERO) !== 0
            ? "NON_ADDITIVE_INTERACTION"
            : "EXACTLY_ADDITIVE";
      if (classification === "NON_ADDITIVE_INTERACTION") hasNonAdditiveInteraction = true;

      outputs[outputNodeId] = {
        outputNodeId,
        shape: "scalar",
        unit: jointOut.unit,
        ...(jointOut.currency ? { currency: jointOut.currency } : {}),
        changedInputIds,
        classification,
        baseValue: baseOut.value,
        jointValue: jointOut.value,
        jointDelta,
        sumOfStandaloneDeltas,
        interactionResidual,
        standaloneEffects,
      };
    } else if (jointOut.shape === "series") {
      const baseSeries = baseOut.value as Record<string, DecimalString>;
      const jointSeries = jointOut.value as Record<string, DecimalString>;
      const periods = Object.keys(jointSeries).sort();
      const jointDelta: Record<string, DecimalString> = {};
      const sumOfStandaloneDeltas: Record<string, DecimalString> = {};
      const interactionResidual: Record<string, DecimalString> = {};
      const standaloneEffects: StandaloneInputEffect[] = [];

      let allStandaloneSucceeded = true;
      const perInputDeltas: Record<string, Record<string, DecimalString>> = {};
      for (const inputId of changedInputIds) {
        const entry = standaloneRuns.get(inputId)!;
        const singleOut = entry.result.status === "SUCCEEDED" ? entry.result.outputs[outputNodeId] : undefined;
        if (!singleOut) {
          allStandaloneSucceeded = false;
          standaloneEffects.push({ nodeId: inputId, overrideValue: entry.overrideValue, standaloneValue: null, standaloneDelta: null });
          continue;
        }
        const singleSeries = singleOut.value as Record<string, DecimalString>;
        const deltaSeries: Record<string, DecimalString> = {};
        for (const periodId of periods) {
          deltaSeries[periodId] = sub(singleSeries[periodId]!, baseSeries[periodId]!);
        }
        perInputDeltas[inputId] = deltaSeries;
        standaloneEffects.push({ nodeId: inputId, overrideValue: entry.overrideValue, standaloneValue: singleOut.value, standaloneDelta: deltaSeries });
      }

      let nonZeroResidual = false;
      let hasStandaloneEffect = !allStandaloneSucceeded;
      for (const periodId of periods) {
        jointDelta[periodId] = sub(jointSeries[periodId]!, baseSeries[periodId]!);
        if (allStandaloneSucceeded) {
          const periodStandalone = changedInputIds
            .map((inputId) => perInputDeltas[inputId]?.[periodId])
            .filter((item): item is DecimalString => item !== undefined);
          if (periodStandalone.some((delta) => cmp(delta, ZERO) !== 0)) hasStandaloneEffect = true;
          sumOfStandaloneDeltas[periodId] = periodStandalone.length ? add(...periodStandalone) : ZERO;
          interactionResidual[periodId] = sub(jointDelta[periodId]!, sumOfStandaloneDeltas[periodId]!);
          if (cmp(interactionResidual[periodId]!, ZERO) !== 0) nonZeroResidual = true;
        }
      }
      if (jointUnchanged && !hasStandaloneEffect) continue;

      const classification = changedInputIds.length <= 1
        ? (allStandaloneSucceeded ? "SINGLE_INPUT_EFFECT" : "INDETERMINATE_STANDALONE_FAILURE")
        : !allStandaloneSucceeded
          ? "INDETERMINATE_STANDALONE_FAILURE"
          : nonZeroResidual
            ? "NON_ADDITIVE_INTERACTION"
            : "EXACTLY_ADDITIVE";
      if (classification === "NON_ADDITIVE_INTERACTION") hasNonAdditiveInteraction = true;

      outputs[outputNodeId] = {
        outputNodeId,
        shape: "series",
        unit: jointOut.unit,
        ...(jointOut.currency ? { currency: jointOut.currency } : {}),
        changedInputIds,
        classification,
        baseValue: baseOut.value,
        jointValue: jointOut.value,
        jointDelta,
        sumOfStandaloneDeltas: allStandaloneSucceeded ? sumOfStandaloneDeltas : null,
        interactionResidual: allStandaloneSucceeded ? interactionResidual : null,
        standaloneEffects,
      };
    }
  }

  return deepFreeze({
    schemaVersion: "underwriting-interaction-analysis.v1" as const,
    multiInput: overrideNodeIds.length >= 2,
    overrideNodeIds,
    hasNonAdditiveInteraction,
    outputs,
  });
}
