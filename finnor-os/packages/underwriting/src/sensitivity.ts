import { deepFreeze, semanticHash } from "./canonical";
import { fail } from "./errors";
import { prepareSensitivityEvaluator } from "./executor";
import {
  UNDERWRITING_ENGINE_VERSION,
  UNDERWRITING_LIMITS,
  type CompiledUnderwritingModel,
  type ScenarioOverride,
  type SensitivityCell,
  type SensitivityDefinition,
  type SensitivityResult,
  type UnderwritingInputSnapshot,
  type UnderwritingRunResult,
} from "./types";

export function semanticRunIdentity(input: {
  investmentCaseId: string;
  modelSemanticHash: string;
  inputSemanticHash: string;
  scenarioSemanticHash?: string;
  worldAt: string;
  engineVersion?: string;
}): string {
  return semanticHash({ ...input, engineVersion: input.engineVersion ?? UNDERWRITING_ENGINE_VERSION });
}

export interface EvaluatedSensitivityCell {
  rowIndex: number;
  columnIndex: number;
  overrides: ScenarioOverride[];
  snapshot: Readonly<UnderwritingInputSnapshot>;
  scenarioSemanticHash?: string;
  result: UnderwritingRunResult;
}

export function prepareSensitivitySweep(
  model: CompiledUnderwritingModel,
  snapshot: UnderwritingInputSnapshot,
  definition: SensitivityDefinition,
) {
  if (definition.schemaVersion !== "underwriting-sensitivity.v1" || !definition.name.trim()) fail("MODEL_SCHEMA_INVALID", "Sensitivity definition is invalid");
  if (!definition.rowAxis.values.length || (definition.columnAxis && !definition.columnAxis.values.length)) fail("MODEL_SCHEMA_INVALID", "Sensitivity axes cannot be empty");
  if (definition.columnAxis?.nodeId === definition.rowAxis.nodeId) fail("SCENARIO_INVALID_TARGET", "Two-way sensitivity axes must target different InputNodes");
  const rows = definition.rowAxis.values.length;
  const columns = definition.columnAxis?.values.length ?? 1;
  const cellCount = rows * columns;
  if (cellCount > UNDERWRITING_LIMITS.sensitivityCells) fail("SENSITIVITY_LIMIT", "Sensitivity exceeds the cell limit", { cellCount });
  for (const axis of [definition.rowAxis, definition.columnAxis].filter(Boolean)) {
    const node = model.nodeById[axis!.nodeId];
    if (!node || node.kind !== "input") fail("SCENARIO_INVALID_TARGET", "Sensitivity axis target is not an InputNode", { nodeId: axis!.nodeId });
  }
  for (const outputNodeId of definition.outputNodeIds) {
    if (model.nodeById[outputNodeId]?.kind !== "output") fail("MISSING_DEPENDENCY", "Sensitivity output target is not an OutputNode", { nodeId: outputNodeId });
  }
  const definitionSemanticHash = semanticHash({
    schemaVersion: definition.schemaVersion,
    rowAxis: definition.rowAxis,
    columnAxis: definition.columnAxis,
    outputNodeIds: [...definition.outputNodeIds].sort(),
  });
  const evaluate = prepareSensitivityEvaluator(model, snapshot, definition);
  function* evaluateCells(): Generator<EvaluatedSensitivityCell> {
    for (let rowIndex = 0; rowIndex < rows; rowIndex += 1) {
      for (let columnIndex = 0; columnIndex < columns; columnIndex += 1) {
        yield { rowIndex, columnIndex, ...evaluate(rowIndex, columnIndex) };
      }
    }
  }
  return { cellCount, definitionSemanticHash, evaluateCells };
}

export function executeSensitivity(
  model: CompiledUnderwritingModel,
  snapshot: UnderwritingInputSnapshot,
  definition: SensitivityDefinition,
): Readonly<SensitivityResult> {
  const { definitionSemanticHash, evaluateCells } = prepareSensitivitySweep(model, snapshot, definition);
  const cells: SensitivityCell[] = [];
  for (const { rowIndex, columnIndex, overrides, snapshot: effective, scenarioSemanticHash, result } of evaluateCells()) {
    const outputs = Object.fromEntries(definition.outputNodeIds.flatMap((nodeId) => result.outputs[nodeId] ? [[nodeId, result.outputs[nodeId]!.value]] : []));
    cells.push({
      rowIndex,
      columnIndex,
      overrides,
      inputSemanticHash: effective.semanticHash!,
      resultSemanticHash: result.resultSemanticHash,
      runSemanticIdentity: semanticRunIdentity({
        investmentCaseId: snapshot.investmentCaseId,
        modelSemanticHash: model.semanticHash,
        inputSemanticHash: effective.semanticHash!,
        scenarioSemanticHash,
        worldAt: snapshot.worldAt,
      }),
      status: result.status,
      validity: result.validity,
      outputs,
      ...(result.failure ? { failureCode: result.failure.code } : {}),
    });
  }
  const failed = cells.filter((cell) => cell.status === "FAILED").length;
  return deepFreeze({
    definitionSemanticHash,
    status: failed === 0 ? "SUCCEEDED" : failed === cells.length ? "FAILED" : "PARTIAL",
    cells,
  });
}
