import { describe, expect, it } from "vitest";
import {
  UNDERWRITING_ENGINE_VERSION,
  analyzeScenarioInteractions,
  buildBranchParentBasis,
  buildBranchParentRef,
  buildTypedAssumptionPatch,
  classifyInputChanges,
  compileUnderwritingModel,
  createStandardLboInputSnapshot,
  createStandardLboModel,
  decimal,
  diffModels,
  executeUnderwritingBranchIncremental,
  executeUnderwritingModel,
  inputSnapshotHash,
  runResultHash,
  sealInputSnapshot,
  verifyBranchAgainstOracle,
  type UnderwritingInputSnapshot,
  type UnderwritingModelIR,
  type UnderwritingScenario,
} from "@finnor/underwriting";
import { standardLboFixture } from "./underwriting-core.test";

const CASE_ID = "11111111-1111-4111-8111-111111111111";
const MODEL_VERSION_ID = "22222222-2222-4222-8222-222222222222";
const PARENT_RUN_ID = "33333333-3333-4333-8333-333333333333";

function genericDagModel(): UnderwritingModelIR {
  return {
    schemaVersion: "underwriting-model-ir.v1",
    modelKey: "generic_branch_dag_v1",
    modelVersion: "1.0.0",
    financialConventionVersion: "finnor.generic/1",
    minimumEngineVersion: UNDERWRITING_ENGINE_VERSION,
    periodDefinition: { frequency: "annual", forecastStart: "2027-01-01", count: 1 },
    nodes: [
      { id: "revenue", kind: "input", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar", dependencies: [], required: true, allowStale: false },
      { id: "multiple", kind: "input", valueType: "decimal", unit: "multiple", shape: "scalar", dependencies: [], required: true, allowStale: false },
      { id: "cash_buffer", kind: "input", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar", dependencies: [], required: true, allowStale: false },
      { id: "fixed_fee", kind: "input", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar", dependencies: [], required: true, allowStale: false },
      {
        id: "enterprise_value",
        kind: "expression",
        valueType: "decimal",
        unit: "money",
        currency: "USD",
        shape: "scalar",
        dependencies: ["revenue", "multiple"],
        expression: { op: "multiply", args: [{ op: "ref", nodeId: "revenue" }, { op: "ref", nodeId: "multiple" }] },
      },
      {
        id: "net_cash",
        kind: "expression",
        valueType: "decimal",
        unit: "money",
        currency: "USD",
        shape: "scalar",
        dependencies: ["cash_buffer", "fixed_fee"],
        expression: { op: "subtract", args: [{ op: "ref", nodeId: "cash_buffer" }, { op: "ref", nodeId: "fixed_fee" }] },
      },
      {
        id: "linear_sum",
        kind: "expression",
        valueType: "decimal",
        unit: "money",
        currency: "USD",
        shape: "scalar",
        dependencies: ["revenue", "cash_buffer"],
        expression: { op: "add", args: [{ op: "ref", nodeId: "revenue" }, { op: "ref", nodeId: "cash_buffer" }] },
      },
      {
        id: "output.enterprise_value",
        kind: "output",
        valueType: "decimal",
        unit: "money",
        currency: "USD",
        shape: "scalar",
        dependencies: ["enterprise_value"],
        sourceNodeId: "enterprise_value",
      },
      {
        id: "output.net_cash",
        kind: "output",
        valueType: "decimal",
        unit: "money",
        currency: "USD",
        shape: "scalar",
        dependencies: ["net_cash"],
        sourceNodeId: "net_cash",
      },
      {
        id: "output.linear_sum",
        kind: "output",
        valueType: "decimal",
        unit: "money",
        currency: "USD",
        shape: "scalar",
        dependencies: ["linear_sum"],
        sourceNodeId: "linear_sum",
      },
    ],
    circularBlocks: [],
  };
}

function genericDagSnapshot(overrides?: Partial<UnderwritingInputSnapshot["values"]>): Readonly<UnderwritingInputSnapshot> {
  return sealInputSnapshot({
    schemaVersion: "underwriting-input-snapshot.v1",
    investmentCaseId: CASE_ID,
    worldAt: "2026-12-31T23:59:59.000Z",
    values: {
      revenue: {
        nodeId: "revenue", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar",
        value: decimal("100"), truthClass: "CANONICAL_ASSUMPTION", status: "KNOWN",
        provenance: [{ kind: "p1_assumption", id: "a-rev" }],
      },
      multiple: {
        nodeId: "multiple", valueType: "decimal", unit: "multiple", shape: "scalar",
        value: decimal("8"), truthClass: "CANONICAL_ASSUMPTION", status: "KNOWN",
        provenance: [{ kind: "p1_assumption", id: "a-mult" }],
      },
      cash_buffer: {
        nodeId: "cash_buffer", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar",
        value: decimal("20"), truthClass: "OBSERVED_FACT", status: "KNOWN",
        provenance: [{ kind: "evidence_version", id: "ev-1" }],
      },
      fixed_fee: {
        nodeId: "fixed_fee", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar",
        value: decimal("5"), truthClass: "OBSERVED_FACT", status: "KNOWN",
        provenance: [{ kind: "evidence_version", id: "ev-2" }],
      },
      ...overrides,
    },
  });
}

describe("Exact reversible scenario comparison (bucket 3)", () => {
  it("recomputes only the affected dependency closure incrementally and matches the full-run oracle exactly", () => {
    const compiled = compileUnderwritingModel(genericDagModel());
    const baseSnapshot = genericDagSnapshot();
    const baseResult = executeUnderwritingModel(compiled, baseSnapshot);
    const parentHashBefore = inputSnapshotHash(baseSnapshot);
    const parentResultHashBefore = runResultHash(baseResult);

    const scenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Multiple expansion",
      overrides: [{ nodeId: "multiple", value: decimal("10"), reason: "Test exit multiple expansion" }],
    };
    const parentRef = buildBranchParentRef(compiled, baseSnapshot, baseResult, {
      parentRunId: PARENT_RUN_ID,
      modelVersionId: MODEL_VERSION_ID,
    });
    const basis = buildBranchParentBasis(compiled, baseSnapshot, baseResult, scenario, {
      parentRunId: PARENT_RUN_ID,
      modelVersionId: MODEL_VERSION_ID,
      entityId: CASE_ID,
    });

    expect(parentRef.rebased).toBe(false);
    expect(parentRef.promoted).toBe(false);
    expect(basis.patch).toHaveLength(1);
    expect(basis.patch[0]).toMatchObject({
      nodeId: "multiple",
      entityId: CASE_ID,
      unit: "multiple",
      shape: "scalar",
      valueType: "decimal",
      fromValue: "8",
      toValue: "10",
    });

    const execution = executeUnderwritingBranchIncremental(compiled, baseSnapshot, baseResult, scenario, {
      parentRunId: PARENT_RUN_ID,
      parentBasis: parentRef,
      verifyWithOracle: true,
    });

    expect(execution.proof.mode).toBe("EXACT_INCREMENTAL");
    expect(execution.proof.oracleVerified).toBe(true);
    expect(execution.proof.recomputedNodeCount).toBe(3); // multiple, enterprise_value, output.enterprise_value
    expect(execution.proof.reusedNodeCount).toBe(7); // cash_buffer, fixed_fee, net_cash, output.net_cash, revenue, linear_sum, output.linear_sum
    expect(execution.result.outputs["output.enterprise_value"]?.value).toBe("1000");
    expect(execution.result.outputs["output.net_cash"]?.value).toBe("15");

    const oracle = verifyBranchAgainstOracle(compiled, baseSnapshot, baseResult, scenario, { mode: "EXACT_DECIMAL" });
    expect(oracle.equivalent).toBe(true);
    expect(oracle.parentUnchanged).toBe(true);
    expect(oracle.mismatches).toEqual([]);
    expect(oracle.incremental.resultSemanticHash).toBe(oracle.oracle.resultSemanticHash);

    // Parent remains completely untouched and immutable
    expect(inputSnapshotHash(baseSnapshot)).toBe(parentHashBefore);
    expect(runResultHash(baseResult)).toBe(parentResultHashBefore);
  });

  it("identifies non-additive multi-input interactions vs exact additivity with exact decimal residuals", () => {
    const compiled = compileUnderwritingModel(genericDagModel());
    const baseSnapshot = genericDagSnapshot();
    const baseResult = executeUnderwritingModel(compiled, baseSnapshot);

    // Non-additive: revenue (100 -> 120) and multiple (8 -> 10)
    // Base EV = 800. Revenue alone = 960 (+160). Multiple alone = 1000 (+200). Sum = +360.
    // Joint EV = 1200 (+400). Residual = +40 (20 * 2).
    const multiplicativeScenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Revenue + Multiple",
      overrides: [
        { nodeId: "revenue", value: decimal("120"), reason: "Higher revenue" },
        { nodeId: "multiple", value: decimal("10"), reason: "Higher multiple" },
      ],
    };
    const multAnalysis = analyzeScenarioInteractions(compiled, baseSnapshot, baseResult, multiplicativeScenario);
    expect(multAnalysis.multiInput).toBe(true);
    expect(multAnalysis.hasNonAdditiveInteraction).toBe(true);
    expect(multAnalysis.outputs["output.enterprise_value"]).toMatchObject({
      baseValue: "800",
      jointValue: "1200",
      jointDelta: "400",
      sumOfStandaloneDeltas: "360",
      interactionResidual: "40",
      classification: "NON_ADDITIVE_INTERACTION",
    });

    // Additive: revenue (100 -> 120) and cash_buffer (20 -> 35) on linear_sum = revenue + cash_buffer
    // Base = 120. Revenue alone = 140 (+20). Cash alone = 135 (+15). Sum = +35. Joint = 155 (+35). Residual = 0.
    const additiveScenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Revenue + Cash",
      overrides: [
        { nodeId: "revenue", value: decimal("120"), reason: "Higher revenue" },
        { nodeId: "cash_buffer", value: decimal("35"), reason: "Higher cash" },
      ],
    };
    const addAnalysis = analyzeScenarioInteractions(compiled, baseSnapshot, baseResult, additiveScenario);
    expect(addAnalysis.outputs["output.linear_sum"]).toMatchObject({
      baseValue: "120",
      jointValue: "155",
      jointDelta: "35",
      sumOfStandaloneDeltas: "35",
      interactionResidual: "0",
      classification: "EXACTLY_ADDITIVE",
    });
  });

  it("falls back conservatively to full execution on specialized standard_lbo_v1 and detects non-additive interactions", () => {
    const { config, inputs } = standardLboFixture();
    const compiled = compileUnderwritingModel(createStandardLboModel(config));
    const baseSnapshot = createStandardLboInputSnapshot(config, inputs);
    const baseResult = executeUnderwritingModel(compiled, baseSnapshot);
    const growthSeries = baseSnapshot.values["operating.revenue_growth"]!.value as Record<string, string>;
    const stressedGrowth = Object.fromEntries(Object.keys(growthSeries).map((period) => [period, decimal("0.04")]));

    const scenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Downside growth + exit multiple",
      overrides: [
        { nodeId: "operating.revenue_growth", value: stressedGrowth, reason: "Lower growth" },
        { nodeId: "exit.multiple", value: decimal("7"), reason: "Lower exit multiple" },
      ],
    };

    const execution = executeUnderwritingBranchIncremental(compiled, baseSnapshot, baseResult, scenario, {
      parentRunId: PARENT_RUN_ID,
      verifyWithOracle: true,
    });
    expect(execution.proof.mode).toBe("FULL_FALLBACK");
    expect(execution.proof.fallbackReason).toBe("SPECIALIZED_RUNTIME_REQUIRES_FULL_EXECUTION");
    expect(execution.proof.oracleVerified).toBe(true);

    const interaction = analyzeScenarioInteractions(compiled, baseSnapshot, baseResult, scenario);
    expect(interaction.multiInput).toBe(true);
    expect(interaction.hasNonAdditiveInteraction).toBe(true);
    expect(interaction.outputs.gross_sponsor_moic?.classification).toBe("NON_ADDITIVE_INTERACTION");
    expect(interaction.outputs.gross_sponsor_moic?.interactionResidual).not.toBe("0");
  });

  it("separates assumption overrides from source data updates and truth-status changes", () => {
    const left = genericDagSnapshot();
    const right = sealInputSnapshot({
      schemaVersion: "underwriting-input-snapshot.v1",
      investmentCaseId: CASE_ID,
      worldAt: "2027-01-15T00:00:00.000Z",
      values: {
        ...left.values,
        multiple: {
          ...left.values.multiple!,
          value: decimal("9.5"),
          truthClass: "SCENARIO_OVERRIDE",
        },
        cash_buffer: {
          ...left.values.cash_buffer!,
          value: decimal("25"),
          provenance: [{ kind: "evidence_version", id: "ev-1-v2" }],
        },
        fixed_fee: {
          ...left.values.fixed_fee!,
          status: "STALE",
        },
      },
    });

    const classification = classifyInputChanges(left, right);
    expect(classification.worldAtChanged).toBe(true);
    expect(classification.sourceCutChanged).toBe(true);
    expect(classification.assumptionChangedIds).toEqual(["multiple"]);
    expect(classification.sourceDataChangedIds).toEqual(["cash_buffer"]);
    expect(classification.truthStatusChangedIds).toEqual(["fixed_fee"]);
    expect(classification.byNodeId.multiple?.kind).toBe("ASSUMPTION_OVERRIDE");
    expect(classification.byNodeId.cash_buffer?.kind).toBe("SOURCE_DATA_UPDATE");
    expect(classification.byNodeId.fixed_fee?.kind).toBe("TRUTH_STATUS_CHANGE");
  });

  it("surfaces stale source inputs conservatively instead of silently executing as valid", () => {
    const compiled = compileUnderwritingModel(genericDagModel());
    const staleBaseSnapshot = genericDagSnapshot({
      cash_buffer: {
        nodeId: "cash_buffer", valueType: "decimal", unit: "money", currency: "USD", shape: "scalar",
        value: decimal("20"), truthClass: "OBSERVED_FACT", status: "STALE",
        provenance: [{ kind: "evidence_version", id: "ev-stale" }],
      },
    });
    const staleBaseResult = executeUnderwritingModel(compiled, staleBaseSnapshot);
    expect(staleBaseResult.status).toBe("FAILED");
    expect(staleBaseResult.failure?.code).toBe("STALE_INPUT");

    const scenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Override while source is stale",
      overrides: [{ nodeId: "multiple", value: decimal("9"), reason: "Override" }],
    };
    const branchExec = executeUnderwritingBranchIncremental(compiled, staleBaseSnapshot, staleBaseResult, scenario);
    expect(branchExec.proof.mode).toBe("FULL_FALLBACK");
    expect(branchExec.proof.fallbackReason).toBe("PARENT_RUN_NOT_SUCCEEDED");
    expect(branchExec.result.status).toBe("FAILED");
    expect(branchExec.result.failure?.code).toBe("STALE_INPUT");
  });

  it("diffs generic models with absent runtime without failing canonical serialization", () => {
    const left = genericDagModel();
    const right: UnderwritingModelIR = {
      ...left,
      modelVersion: "1.0.1",
    };
    const diff = diffModels(left, right);
    expect(diff.runtimeConventionChanged).toBe(false);
    expect(diff.changedNodeIds).toEqual([]);
  });

  it("detects offsetting multi-input interactions when joint output equals base", () => {
    const compiled = compileUnderwritingModel(genericDagModel());
    const baseSnapshot = genericDagSnapshot();
    const baseResult = executeUnderwritingModel(compiled, baseSnapshot);

    // Base EV = 100 * 8 = 800. Joint: 200 * 4 = 800 (jointDelta = 0).
    // Standalone revenue = 200 * 8 = 1600 (+800). Standalone multiple = 100 * 4 = 400 (-400).
    // Sum = +400, residual = -400 -> NON_ADDITIVE_INTERACTION!
    const offsettingScenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Double revenue, halve multiple",
      overrides: [
        { nodeId: "revenue", value: decimal("200"), reason: "Double revenue" },
        { nodeId: "multiple", value: decimal("4"), reason: "Halve multiple" },
      ],
    };
    const analysis = analyzeScenarioInteractions(compiled, baseSnapshot, baseResult, offsettingScenario);
    expect(analysis.hasNonAdditiveInteraction).toBe(true);
    expect(analysis.outputs["output.enterprise_value"]).toMatchObject({
      baseValue: "800",
      jointValue: "800",
      jointDelta: "0",
      sumOfStandaloneDeltas: "400",
      interactionResidual: "-400",
      classification: "NON_ADDITIVE_INTERACTION",
    });
  });

  it("marks interaction as INDETERMINATE_STANDALONE_FAILURE when a standalone run fails", () => {
    const baseModel = genericDagModel();
    const ratioModel: UnderwritingModelIR = {
      ...baseModel,
      nodes: [
        ...baseModel.nodes.filter((n) => n.id !== "net_cash" && n.id !== "output.net_cash"),
        {
          id: "net_cash",
          kind: "expression",
          shape: "scalar",
          valueType: "decimal",
          unit: "ratio",
          dependencies: ["revenue", "cash_buffer", "fixed_fee"],
          expression: {
            op: "divide",
            args: [
              { op: "ref", nodeId: "revenue" },
              { op: "subtract", args: [{ op: "ref", nodeId: "cash_buffer" }, { op: "ref", nodeId: "fixed_fee" }] },
            ],
          },
        },
        {
          id: "output.net_cash",
          kind: "output",
          sourceNodeId: "net_cash",
          shape: "scalar",
          valueType: "decimal",
          unit: "ratio",
          dependencies: ["net_cash"],
        },
      ],
    };
    const compiled = compileUnderwritingModel(ratioModel);
    const baseSnapshot = genericDagSnapshot(); // cash_buffer=20, fixed_fee=5 -> denom=15
    const baseResult = executeUnderwritingModel(compiled, baseSnapshot);
    expect(baseResult.status).toBe("SUCCEEDED");

    // Standalone cash_buffer=5 divides by zero (5 - 5 = 0 -> FAILS), while joint cash_buffer=5 & fixed_fee=1 succeeds (denom=4).
    const scenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Standalone divide-by-zero",
      overrides: [
        { nodeId: "cash_buffer", value: decimal("5"), reason: "Lower cash" },
        { nodeId: "fixed_fee", value: decimal("1"), reason: "Lower fee" },
      ],
    };
    const analysis = analyzeScenarioInteractions(compiled, baseSnapshot, baseResult, scenario);
    expect(analysis.outputs["output.net_cash"]).toMatchObject({
      classification: "INDETERMINATE_STANDALONE_FAILURE",
      sumOfStandaloneDeltas: null,
      interactionResidual: null,
    });
  });

  it("allows buildTypedAssumptionPatch to fill missing forecast series periods", () => {
    const { config, inputs } = standardLboFixture();
    const model = compileUnderwritingModel(createStandardLboModel(config));
    const fullSnapshot = createStandardLboInputSnapshot(config, inputs);
    const periods = Object.keys(fullSnapshot.values["operating.revenue_growth"]!.value as Record<string, string>).sort();
    const replacementSeries = Object.fromEntries(periods.map((period) => [period, decimal("0.10")]));
    const { semanticHash: _oldHash, ...restSnapshot } = fullSnapshot;
    const missingSeriesSnapshot = sealInputSnapshot({
      ...restSnapshot,
      values: {
        ...fullSnapshot.values,
        "operating.revenue_growth": {
          ...fullSnapshot.values["operating.revenue_growth"]!,
          value: null,
          status: "UNKNOWN",
        },
      },
    });
    const scenario: UnderwritingScenario = {
      schemaVersion: "underwriting-scenario.v1",
      name: "Supply missing growth series",
      overrides: [{
        nodeId: "operating.revenue_growth",
        value: replacementSeries,
        reason: "Fill missing forecast",
      }],
    };
    const patches = buildTypedAssumptionPatch(model, missingSeriesSnapshot, scenario);
    expect(patches).toHaveLength(1);
    expect(patches[0]?.periodIds).toEqual(periods);
    expect(patches[0]?.fromValue).toBeNull();
  });
});
