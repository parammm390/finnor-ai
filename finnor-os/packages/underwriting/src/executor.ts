import { canonicalSerialize, createSweepCanonicalSerializer, deepFreeze } from "./canonical";
import { add, cmp, decimal, div, max, min, mul, neg, round, sub, type DecimalString } from "./decimal";
import { affectedNodes } from "./compiler";
import { UnderwritingError, fail } from "./errors";
import { finalizeRunResult } from "./result";
import { applyScenario, assertSnapshotMatchesModel, inputSnapshotHash, prepareScenarioSnapshot, prepareSnapshotValidator } from "./snapshot";
import { normalizeModelValue, normalizeScalarValue } from "./values";
import type {
  BranchParentRef,
  CheckResult,
  CompiledUnderwritingModel,
  Expression,
  ModelNode,
  ModelValue,
  NodeExecutionResult,
  ScalarValue,
  SensitivityDefinition,
  ScenarioOverride,
  UnderwritingInputSnapshot,
  UnderwritingRunResult,
  UnderwritingScenario,
  ValueType,
} from "./types";
import { executeStandardLboModel } from "./standard-lbo";

interface EvaluationContext {
  model: CompiledUnderwritingModel;
  values: Record<string, NodeExecutionResult>;
  periodIndex?: number;
}

function scalarAt(result: NodeExecutionResult, context: EvaluationContext, lag = 0): ScalarValue {
  if (result.shape === "scalar") {
    if (lag) fail("PERIOD_MISMATCH", "Cannot lag a scalar node", { nodeId: result.nodeId });
    return result.value as ScalarValue;
  }
  if (context.periodIndex === undefined) fail("PERIOD_MISMATCH", "Series reference requires a period context", { nodeId: result.nodeId });
  const index = context.periodIndex - lag;
  const period = context.model.periods[index];
  if (!period) fail("MISSING_REQUIRED_INPUT", "Lag refers before the modeled forecast", { nodeId: result.nodeId, lag });
  const value = (result.value as Record<string, ScalarValue>)[period.id];
  if (value === undefined) fail("MISSING_REQUIRED_INPUT", "Series is missing a modeled period", { nodeId: result.nodeId, periodId: period.id });
  return value;
}

function referenced(expression: Expression, context: EvaluationContext, lag = 0): ScalarValue {
  if (expression.op !== "ref" && expression.op !== "lag") fail("MODEL_SCHEMA_INVALID", "Internal expression reference error");
  const result = context.values[expression.nodeId];
  if (!result) fail("MISSING_DEPENDENCY", "Dependency has not been evaluated", { nodeId: expression.nodeId });
  return scalarAt(result, context, expression.op === "lag" ? expression.periods : lag);
}

function expressionValueType(expression: Expression, context: EvaluationContext): ValueType {
  switch (expression.op) {
    case "literal": return expression.valueType;
    case "ref":
    case "lag": return context.model.nodeById[expression.nodeId]!.valueType;
    case "if": return expressionValueType(expression.then, context);
    case "compare": return "boolean";
    case "negate":
    case "add":
    case "subtract":
    case "multiply":
    case "divide":
    case "min":
    case "max":
    case "sum": return "decimal";
    default: {
      const exhaustive: never = expression;
      return fail("UNSUPPORTED_EXPRESSION", "Unsupported expression operation", { expression: exhaustive });
    }
  }
}

function evaluateExpression(expression: Expression, context: EvaluationContext): ScalarValue {
  switch (expression.op) {
    case "literal": return normalizeScalarValue(expression.value, expression.valueType);
    case "ref":
    case "lag": return referenced(expression, context);
    case "negate": return neg(String(evaluateExpression(expression.arg, context)));
    case "add": return add(...expression.args.map((item) => String(evaluateExpression(item, context))));
    case "subtract": return sub(String(evaluateExpression(expression.args[0]!, context)), String(evaluateExpression(expression.args[1]!, context)));
    case "multiply": return mul(String(evaluateExpression(expression.args[0]!, context)), String(evaluateExpression(expression.args[1]!, context)));
    case "divide": return div(String(evaluateExpression(expression.args[0]!, context)), String(evaluateExpression(expression.args[1]!, context)));
    case "min": return min(...expression.args.map((item) => String(evaluateExpression(item, context))));
    case "max": return max(...expression.args.map((item) => String(evaluateExpression(item, context))));
    case "sum": return add(...expression.args.map((item) => String(evaluateExpression(item, context))));
    case "compare": {
      const left = evaluateExpression(expression.left, context);
      const right = evaluateExpression(expression.right, context);
      const valueType = expressionValueType(expression.left, context);
      if (valueType === "text") {
        if (expression.comparison === "eq") return left === right;
        if (expression.comparison === "ne") return left !== right;
        fail("UNSUPPORTED_EXPRESSION", "Text comparisons support equality only");
      }
      const comparison = valueType === "decimal" ? cmp(String(left), String(right))
        : valueType === "boolean" ? Number(left) - Number(right)
        : left === right ? 0 : String(left) < String(right) ? -1 : 1;
      switch (expression.comparison) {
        case "eq": return comparison === 0;
        case "ne": return comparison !== 0;
        case "lt": return comparison < 0;
        case "lte": return comparison <= 0;
        case "gt": return comparison > 0;
        case "gte": return comparison >= 0;
      }
      return fail("UNSUPPORTED_EXPRESSION", "Unsupported comparison operator");
    }
    case "if": {
      const predicate = evaluateExpression(expression.condition, context);
      if (typeof predicate !== "boolean") fail("TYPE_MISMATCH", "Conditional predicate did not evaluate to boolean");
      return evaluateExpression(predicate ? expression.then : expression.else, context);
    }
    default: fail("UNSUPPORTED_EXPRESSION", "Unsupported expression operation");
  }
}

function resultFor(node: ModelNode, value: ModelValue, truthClass: NodeExecutionResult["truthClass"], calculation: string): NodeExecutionResult {
  let normalized = normalizeModelValue({ value, valueType: node.valueType, shape: node.shape });
  if (node.valueType === "decimal" && node.rounding) {
    const { decimalPlaces } = node.rounding;
    if (node.shape === "scalar") normalized = round(String(normalized), decimalPlaces);
    else {
      normalized = Object.fromEntries(Object.entries(normalized).map(([period, item]) => [period, round(String(item), decimalPlaces)]));
    }
  }
  return {
    nodeId: node.id,
    value: normalized,
    valueType: node.valueType,
    unit: node.unit,
    ...(node.currency ? { currency: node.currency } : {}),
    shape: node.shape,
    truthClass,
    directDependencies: [...node.dependencies],
    calculation,
  };
}

function aggregate(node: Extract<ModelNode, { kind: "aggregate" }>, source: NodeExecutionResult, model: CompiledUnderwritingModel): ScalarValue {
  const series = source.value as Record<string, ScalarValue>;
  const values = model.periods.map((period) => {
    const value = series[period.id];
    if (value === undefined) fail("MISSING_REQUIRED_INPUT", "Aggregate source is missing a modeled period", { nodeId: source.nodeId, periodId: period.id });
    return value;
  });
  if (!values.length) fail("INVALID_PERIOD", "Aggregate has no periods");
  if (node.aggregation === "first") return values[0]!;
  if (node.aggregation === "last") return values.at(-1)!;
  if (node.valueType !== "decimal") fail("TYPE_MISMATCH", "Only first/last aggregation supports non-decimal series");
  if (node.aggregation === "sum") return add(...values.map(String));
  if (node.aggregation === "min") return min(...values.map(String));
  return max(...values.map(String));
}

function evaluateNode(
  node: ModelNode,
  model: CompiledUnderwritingModel,
  snapshot: UnderwritingInputSnapshot,
  values: Record<string, NodeExecutionResult>,
): NodeExecutionResult | null {
  switch (node.kind) {
    case "input": {
      const input = snapshot.values[node.id];
      if (!input || input.value === null) {
        if (node.required) fail("MISSING_REQUIRED_INPUT", "Required InputNode has no value", { nodeId: node.id });
        return null;
      }
      return resultFor(node, input.value, input.truthClass, `input:${input.status}`);
    }
    case "constant":
      return resultFor(node, node.value, "MODEL_PARAMETER", "constant");
    case "expression":
      return resultFor(node, evaluateExpression(node.expression, { model, values }), "DERIVED_VALUE", canonicalSerialize(node.expression));
    case "series": {
      const series: Record<string, ScalarValue> = {};
      for (const [periodIndex, period] of model.periods.entries()) {
        series[period.id] = evaluateExpression(node.expression, { model, values, periodIndex });
      }
      return resultFor(node, series, "DERIVED_VALUE", canonicalSerialize(node.expression));
    }
    case "aggregate": {
      const source = values[node.sourceNodeId];
      if (!source) fail("MISSING_DEPENDENCY", "Aggregate source has not been evaluated", { nodeId: node.id });
      return resultFor(node, aggregate(node, source, model), "DERIVED_VALUE", `${node.aggregation}(${node.sourceNodeId})`);
    }
    case "check": {
      const passed = evaluateExpression(node.assertion, { model, values });
      if (typeof passed !== "boolean") fail("TYPE_MISMATCH", "Check assertion did not evaluate to boolean", { nodeId: node.id });
      return resultFor(node, passed, "DERIVED_VALUE", canonicalSerialize(node.assertion));
    }
    case "output": {
      const source = values[node.sourceNodeId];
      if (!source) fail("MISSING_DEPENDENCY", "Output source has not been evaluated", { nodeId: node.id });
      return resultFor(node, source.value, "DERIVED_VALUE", `output(${node.sourceNodeId})`);
    }
    default:
      fail("UNSUPPORTED_CAPABILITY", "Generic executor cannot execute a specialized schedule", { nodeId: node.id });
  }
}

type NodeCache = Map<string, NodeExecutionResult | null>;

export interface IncrementalExecutionReuse {
  baseValues: Readonly<Record<string, NodeExecutionResult>>;
  affectedSet: ReadonlySet<string>;
}

interface SensitivityExecutionReuse {
  node: (id: string) => NodeCache | undefined;
  validate: (snapshot: UnderwritingInputSnapshot) => void;
  serialize: typeof canonicalSerialize;
}

export function executeGeneric(
  model: CompiledUnderwritingModel,
  snapshot: UnderwritingInputSnapshot,
  scenarioSemanticHash?: string,
  reuse?: IncrementalExecutionReuse | SensitivityExecutionReuse,
): Readonly<UnderwritingRunResult> {
  const incremental = reuse && "baseValues" in reuse ? reuse : undefined;
  const sweep = reuse && "validate" in reuse ? reuse : undefined;
  const values: Record<string, NodeExecutionResult> = {};
  const outputs: Record<string, NodeExecutionResult> = {};
  const checks: CheckResult[] = [];
  try {
    if (sweep) sweep.validate(snapshot);
    else assertSnapshotMatchesModel(model, snapshot);
    for (const nodeId of model.executionOrder) {
      const node = model.nodeById[nodeId]!;
      const cache = sweep?.node(nodeId);
      let value = cache?.get(nodeId);
      if (incremental && !incremental.affectedSet.has(nodeId)) {
        value = incremental.baseValues[nodeId];
        if (value === undefined && node.kind === "input" && !node.required) continue;
      }
      if (value === undefined) {
        value = evaluateNode(node, model, snapshot, values);
        if (cache) cache.set(nodeId, deepFreeze(value));
      }
      if (value === null) continue;
      values[nodeId] = value;
      if (node.kind === "output") outputs[nodeId] = value;
      if (node.kind === "check") {
        const passed = value.value === true;
        checks.push({ nodeId, passed, severity: node.severity, code: node.failureCode, message: passed ? "Check passed" : "Check failed" });
      }
    }
    const invalid = checks.some((check) => !check.passed && check.severity === "error");
    return finalizeRunResult({
      status: "SUCCEEDED",
      validity: invalid ? "INVALID" : "VALID",
      modelSemanticHash: model.semanticHash,
      inputSemanticHash: snapshot.semanticHash!,
      scenarioSemanticHash,
      values,
      outputs,
      checks,
    }, sweep?.serialize);
  } catch (error) {
    return finalizeRunResult({
      status: "FAILED",
      validity: error instanceof UnderwritingError && error.code === "NON_CONVERGENT" ? "NON_CONVERGENT" : "INCOMPLETE",
      modelSemanticHash: model.semanticHash,
      inputSemanticHash: snapshot.semanticHash ?? inputSnapshotHash(snapshot),
      scenarioSemanticHash,
      values,
      outputs,
      checks,
      failure: error,
    }, sweep?.serialize);
  }
}

export function executeUnderwritingModel(
  model: CompiledUnderwritingModel,
  sourceSnapshot: UnderwritingInputSnapshot,
  scenario?: UnderwritingScenario,
  parentBasis?: BranchParentRef,
): Readonly<UnderwritingRunResult> {
  let applied: ReturnType<typeof applyScenario>;
  try {
    applied = applyScenario(model, sourceSnapshot, scenario, parentBasis);
  } catch (error) {
    return finalizeRunResult({
      status: "FAILED",
      validity: error instanceof UnderwritingError && error.code === "NON_CONVERGENT" ? "NON_CONVERGENT" : "INCOMPLETE",
      modelSemanticHash: model.semanticHash,
      inputSemanticHash: inputSnapshotHash(sourceSnapshot),
      scenarioSemanticHash: scenario?.semanticHash,
      failure: error,
    });
  }
  return model.model.runtime?.kind === "standard_lbo_v1"
    ? executeStandardLboModel(model, applied.snapshot, applied.scenarioSemanticHash)
    : executeGeneric(model, applied.snapshot, applied.scenarioSemanticHash);
}

/** Bind reuse to one compiled model, one sealed snapshot and these exact axis values. */
export function prepareSensitivityEvaluator(
  model: CompiledUnderwritingModel,
  source: UnderwritingInputSnapshot,
  definition: SensitivityDefinition,
) {
  const { rowAxis, columnAxis, name } = deepFreeze(structuredClone(definition));
  const serialize = createSweepCanonicalSerializer();
  const apply = prepareScenarioSnapshot(model, source, serialize);
  const validate = prepareSnapshotValidator(model);
  const specialized = model.model.runtime?.kind === "standard_lbo_v1";
  const rows = rowAxis.values.length;
  const columns = columnAxis?.values.length ?? 1;
  const affectedByRow = new Set(specialized ? [] : affectedNodes(model, [rowAxis.nodeId]));
  const affectedByColumn = new Set(specialized || !columnAxis ? [] : affectedNodes(model, [columnAxis.nodeId]));
  const fixed: NodeCache = new Map();
  const row: NodeCache = new Map();
  const column: NodeCache[] = Array.from({ length: columns }, () => new Map());
  const plan = new Map<string, "row" | "column" | "fixed">();
  let activeRow = -1;
  // A series occupies one slot per modeled period. Restrict retained values
  // even when a caller submits a wide axis and a large model.
  let slots = 50_000;
  if (!specialized && rows * columns > 1) {
    for (const nodeId of model.executionOrder) {
      const byRow = affectedByRow.has(nodeId);
      const byColumn = affectedByColumn.has(nodeId);
      if ((byRow && byColumn) || (byRow && columns === 1) || (byColumn && rows === 1)) continue;
      const cost = (model.nodeById[nodeId]!.shape === "series" ? model.periods.length : 1) * (byColumn ? columns : 1);
      if (cost > slots) continue;
      slots -= cost;
      plan.set(nodeId, byRow ? "row" : byColumn ? "column" : "fixed");
    }
  }
  return (rowIndex: number, columnIndex: number) => {
    if (rowIndex !== activeRow) { row.clear(); activeRow = rowIndex; }
    const overrides: ScenarioOverride[] = [{ nodeId: rowAxis.nodeId, value: rowAxis.values[rowIndex]! }];
    if (columnAxis) overrides.push({ nodeId: columnAxis.nodeId, value: columnAxis.values[columnIndex]! });
    const scenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: `${name} [${rowIndex},${columnIndex}]`,
      overrides,
    };
    const applied = apply(scenario);
    // The specialized LBO runtime owns dependencies inside its schedules.
    const node = (id: string) => {
      switch (plan.get(id)) {
        case "row": return row;
        case "column": return column[columnIndex];
        case "fixed": return fixed;
      }
    };
    const result = specialized
      ? executeStandardLboModel(model, applied.snapshot, applied.scenarioSemanticHash)
      : executeGeneric(model, applied.snapshot, applied.scenarioSemanticHash, { node, serialize, validate });
    return { ...applied, overrides, result };
  };
}
