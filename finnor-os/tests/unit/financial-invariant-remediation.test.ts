import { describe, expect, it } from "vitest";
import {
  applyScenario, buildPeriods, canonicalSerialize, compileUnderwritingModel, decimal,
  executeUnderwritingModel, explainOutput, finalizeRunResult, runResultHash,
  sealInputSnapshot, semanticHash, UnderwritingError, UNDERWRITING_LIMITS,
  type ComparisonOperator, type ConstantNode, type ModelNode,
  type UnderwritingModelIR, type ScalarValue, type ValueType,
} from "@finnor/underwriting";
import { aggregateIcDecision } from "../../packages/private-equity/src/ic-aggregation";
import type { IcAggregationInput } from "../../packages/private-equity/src/ic-types";
import { a1, translateFormula } from "../../packages/spreadsheet-ir/src/formula";

const at = "2026-08-31T00:00:00.000Z";
function model(nodes: ModelNode[]): UnderwritingModelIR {
  return {
    schemaVersion: "underwriting-model-ir.v1", modelKey: "regression", modelVersion: "1",
    financialConventionVersion: "finnor-pe-lbo/1.0.0", minimumEngineVersion: "finnor-underwriting-engine/1.0.0",
    periodDefinition: { frequency: "annual", forecastStart: "2027-01-01", count: 1 }, nodes, circularBlocks: [],
  };
}
function constant(id: string, valueType: ValueType, value: ConstantNode["value"], shape: ConstantNode["shape"] = "scalar"): ConstantNode {
  return { id, kind: "constant", valueType, unit: valueType === "decimal" ? "ratio" : valueType,
    shape, value, truthClass: "MODEL_PARAMETER", dependencies: [] };
}
function comparison(valueType: ValueType, left: ConstantNode["value"], right: ConstantNode["value"], op: ComparisonOperator) {
  return model([
    constant("left", valueType, left), constant("right", valueType, right),
    { id: "comparison", kind: "expression", valueType: "boolean", unit: "boolean", shape: "scalar", dependencies: ["left", "right"],
      expression: { op: "compare", comparison: op, left: { op: "ref", nodeId: "left" }, right: { op: "ref", nodeId: "right" } } },
    { id: "out", kind: "output", valueType: "boolean", unit: "boolean", shape: "scalar", dependencies: ["comparison"], sourceNodeId: "comparison" },
  ]);
}
const emptySnapshot = () => sealInputSnapshot({ schemaVersion: "underwriting-input-snapshot.v1", investmentCaseId: "case", worldAt: at, values: {} });
function expectCode(action: () => unknown, code: string) {
  try { action(); } catch (error) { expect(error).toBeInstanceOf(UnderwritingError); expect(error).toHaveProperty("code", code); return; }
  throw new Error(`Expected ${code}`);
}

describe("financial invariant admission and execution", () => {
  it("retains pinned hashes for previously admitted safe integer decimal constants", () => {
    const legacy = JSON.parse(JSON.stringify({ ...model([constant("constant", "decimal", "1")]), modelKey: "legacy" }));
    legacy.nodes[0].value = 1;
    const compiled = compileUnderwritingModel(legacy);
    const result = executeUnderwritingModel(compiled, { schemaVersion: "underwriting-input-snapshot.v1", investmentCaseId: "case", worldAt: "2026-08-31T00:00:00Z", values: {} });
    expect(compiled.semanticHash).toBe("sha256:a240b782bbe80f108fd517cf14fc0a0a8ae0dec32fcefadd445c9aba5030be50");
    expect(result.resultSemanticHash).toBe("sha256:7430ef83efc255e48a76cb72408286f03ccc5dca3e9d6c26b72cd942a3a3483b");
  });
  it("rejects constant and literal values outside their declared type and shape", () => {
    for (const [type, bad] of [["boolean", "false"], ["text", false], ["date", true]] satisfies Array<[ValueType, ScalarValue]>) {
      expectCode(() => compileUnderwritingModel(model([constant("bad", type, bad)])), "TYPE_MISMATCH");
      expectCode(() => compileUnderwritingModel(model([{
        id: "bad", kind: "expression", valueType: type, unit: type, shape: "scalar", dependencies: [],
        expression: { op: "literal", valueType: type, unit: type, value: bad },
      }])), "TYPE_MISMATCH");
    }
    expectCode(() => compileUnderwritingModel(model([constant("bad", "boolean", { p: false })])), "TYPE_MISMATCH");
    expectCode(() => compileUnderwritingModel(model([constant("bad", "boolean", false, "series")])), "TYPE_MISMATCH");
    expectCode(() => compileUnderwritingModel(model([constant("bad", "date", "2027-02-30")])), "INVALID_PERIOD");
  });

  it("executes each admitted scalar and series type without changing its payload type", () => {
    for (const [type, value] of [["decimal", decimal("1.25")], ["boolean", false], ["text", "alpha"], ["date", "2028-02-29"]] satisfies Array<[ValueType, ScalarValue]>) {
      const definition = model([]);
      const period = buildPeriods(definition.periodDefinition)[0]!.id;
      for (const shape of ["scalar", "series"] as const) {
        const payload = shape === "scalar" ? value : { [period]: value };
        const source = constant("value", type, payload, shape);
        const compiled = compileUnderwritingModel({ ...definition, nodes: [source, { ...source, kind: "output", id: "out", dependencies: ["value"], sourceNodeId: "value" }] });
        const result = executeUnderwritingModel(compiled, emptySnapshot());
        expect(result.status, result.failure?.message).toBe("SUCCEEDED");
        expect(result.outputs.out?.value).toEqual(payload);
        expect(result.outputs.out?.valueType).toBe(type);
      }
    }
  });

  it("compares financial, calendar and boolean order and preserves exact text identity", () => {
    for (const [type, left, right, op, expected] of [
      ["decimal", "2", "10", "lt", true], ["date", "2027-01-01", "2028-01-01", "lt", true],
      ["text", "alpha", "alpha", "eq", true], ["text", "alpha", "beta", "ne", true],
      ["boolean", false, false, "eq", true], ["boolean", false, true, "ne", true],
      ["boolean", false, true, "lt", true], ["boolean", true, false, "gte", true],
    ] satisfies Array<[ValueType, ConstantNode["value"], ConstantNode["value"], ComparisonOperator, boolean]>) {
      const result = executeUnderwritingModel(compileUnderwritingModel(comparison(type, left, right, op)), emptySnapshot());
      expect(result.status, result.failure?.message).toBe("SUCCEEDED");
      expect(result.outputs.out?.value).toBe(expected);
    }
    for (const op of ["lt", "lte", "gt", "gte"] as const) {
      expectCode(() => compileUnderwritingModel(comparison("text", "a", "b", op)), "UNSUPPORTED_EXPRESSION");
    }
  });

  it("applies exponent admission to numeric magnitude before decimal underflow", () => {
    for (const spelling of ["1e-101", "0." + "0".repeat(100) + "1", ".1e-100", "10e-102", "-1e-101"]) expectCode(() => decimal(spelling), "DECIMAL_LIMIT");
    for (const spelling of ["1e-100", "0." + "0".repeat(99) + "1", "10e-101"]) expect(decimal(spelling)).toBe("0." + "0".repeat(99) + "1");
    for (const spelling of ["1e100", "10e99"]) expect(decimal(spelling)).toBe("1" + "0".repeat(100));
    expect(decimal("0e101")).toBe("0");
    expect(decimal("001.2300")).toBe("1.23");
  });

  it("retains all own JSON data keys and rejects every cycle with a typed error", () => {
    const left = JSON.parse('{"safe":1,"__proto__":{"tag":"a"}}');
    const right = JSON.parse('{"safe":1,"__proto__":{"tag":"b"}}');
    expect(canonicalSerialize(left)).toBe('{"__proto__":{"tag":"a"},"safe":1}');
    expect(semanticHash(left)).not.toBe(semanticHash(right));
    const array: unknown[] = []; array.push(array);
    const mixed: { list: unknown[] } = { list: [] }; mixed.list.push(mixed);
    for (const cycle of [array, mixed]) expectCode(() => canonicalSerialize(cycle), "MODEL_SCHEMA_INVALID");
    const shared = { x: 1 };
    expect(canonicalSerialize([shared, shared])).toBe('[{"x":1},{"x":1}]');
    expect(canonicalSerialize({ z: [1, "2", false], a: { y: true, x: null } })).toBe('{"a":{"x":null,"y":true},"z":[1,"2",false]}');
  });

  it("binds explanations to the model, effective snapshot and immutable run", () => {
    const compiled = compileUnderwritingModel(model([
      { id: "input", kind: "input", required: true, valueType: "decimal", unit: "ratio", shape: "scalar", dependencies: [] },
      { id: "out", kind: "output", valueType: "decimal", unit: "ratio", shape: "scalar", sourceNodeId: "input", dependencies: ["input"] },
    ]));
    const snapshot = (evidence: string) => sealInputSnapshot({ schemaVersion: "underwriting-input-snapshot.v1", investmentCaseId: "case", worldAt: at,
      values: { input: { nodeId: "input", valueType: "decimal", unit: "ratio", shape: "scalar", value: decimal("100"), truthClass: "OBSERVED_FACT", status: "KNOWN", provenance: [{ kind: "evidence_version", id: evidence }] } } });
    const original = snapshot("A"), substituted = snapshot("B"), result = executeUnderwritingModel(compiled, original);
    expect(explainOutput(compiled, original, result, "out").dependencies[0]?.sourceProvenance[0]?.id).toBe("A");
    expectCode(() => explainOutput(compiled, substituted, result, "out"), "INPUT_SEMANTIC_HASH_MISMATCH");
    const otherModel = compileUnderwritingModel({ ...model([constant("other", "decimal", "1")]) });
    expectCode(() => explainOutput(otherModel, original, result, "out"), "MODEL_SEMANTIC_HASH_MISMATCH");
    expectCode(() => explainOutput(compiled, original, { ...result, validity: "INVALID" }, "out"), "RESULT_SEMANTIC_HASH_MISMATCH");
    const scenario = { schemaVersion: "underwriting-scenario.v1", name: "change", overrides: [{ nodeId: "input", value: decimal("101") }] } as const;
    const changed = executeUnderwritingModel(compiled, original, scenario);
    const effective = applyScenario(compiled, original, scenario).snapshot;
    expect(explainOutput(compiled, effective, changed, "out").value).toBe("101");
    expectCode(() => explainOutput(compiled, original, changed, "out"), "INPUT_SEMANTIC_HASH_MISMATCH");
  });
});

describe("result qualification and complete serialized limit", () => {
  const identities = { modelSemanticHash: "sha256:" + "a".repeat(64), inputSemanticHash: "sha256:" + "b".repeat(64) };
  it("rejects inconsistent finalizer inputs while retaining succeeded invalid results", () => {
    for (const status of ["SUCCEEDED", "FAILED"] as const) for (const validity of ["VALID", "INVALID", "INCOMPLETE", "NON_CONVERGENT"] as const)
      for (const failure of [undefined, new UnderwritingError("TYPE_MISMATCH"), new UnderwritingError("NON_CONVERGENT")])
        for (const severity of [undefined, "error", "warning"] as const) {
          const checks = severity ? [{ nodeId: "check", passed: false, severity, code: "TYPE_MISMATCH" as const, message: "failed" }] : [];
          const input = { ...identities, status, validity, checks, ...(failure ? { failure } : {}) };
          const consistent = status === "SUCCEEDED" ? !failure && validity === (severity === "error" ? "INVALID" : "VALID")
            : !!failure && validity === (failure.code === "NON_CONVERGENT" ? "NON_CONVERGENT" : "INCOMPLETE");
          const finalize = () => Reflect.apply(finalizeRunResult, undefined, [input]);
          if (!consistent) expectCode(finalize, "MODEL_SCHEMA_INVALID");
          else {
            const result = finalize();
            expect(result.status).toBe(status); expect(result.validity).toBe(validity);
            expect(runResultHash(result)).toBe(result.resultSemanticHash);
            expect(Object.isFrozen(result.checks)).toBe(true);
          }
        }
  });

  it("bounds the complete canonical return at the exact byte boundary", () => {
    const base = { ...identities, status: "SUCCEEDED" as const, validity: "VALID" as const,
      checks: [{ nodeId: "check", passed: true, severity: "error" as const, code: "TYPE_MISMATCH" as const, message: "" }] };
    const overhead = Buffer.byteLength(canonicalSerialize(finalizeRunResult(base)));
    for (const delta of [-1, 0, 1]) {
      const result = finalizeRunResult({ ...base, checks: [{ ...base.checks[0]!, message: "x".repeat(UNDERWRITING_LIMITS.resultBytes - overhead + delta) }] });
      expect(Buffer.byteLength(canonicalSerialize(result))).toBeLessThanOrEqual(UNDERWRITING_LIMITS.resultBytes);
      expect(result.failure?.code === "RESULT_LIMIT").toBe(delta > 0);
      expect(runResultHash(result)).toBe(result.resultSemanticHash);
    }
    expectCode(() => finalizeRunResult({ ...base, modelSemanticHash: "x".repeat(UNDERWRITING_LIMITS.resultBytes) }), "RESULT_LIMIT");
  });
});

describe("formula coordinate and IC observation boundaries", () => {
  it("accepts only integral formula offsets and serialized row coordinates", () => {
    for (const bad of [0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => translateFormula("=A1", 0, bad)).toThrow();
      expect(() => translateFormula("=$A$1", bad, 0)).toThrow();
      expect(() => translateFormula("=1", 0, bad)).toThrow();
      expect(() => a1({ column: 1, row: bad, absoluteColumn: false, absoluteRow: false })).toThrow();
    }
    expect(translateFormula("=A1+$B$2+C$3+$D4", 1, 2)).toBe("=B3+$B$2+D$3+$D6");
    expect(() => translateFormula("=A1", 0, -1)).toThrow();
  });

  it("excludes future votes before all aggregation and blocker calculations", () => {
    const input: IcAggregationInput = {
      asOf: at, committeeConfigVersionId: "config", recommendationId: "recommendation", recommendationOutcome: "INVEST", memoId: "memo", underwritingRunId: "run",
      policy: { schemaVersion: "pe-ic-policy.v1", quorum: { kind: "MIN_COUNT", minimum: 1 }, threshold: { kind: "SIMPLE_MAJORITY" },
        abstentionsCountForQuorum: false, deferralsCountForQuorum: false, abstentionsCountAsNonApprove: false, deferralsCountAsNonApprove: false,
        memoChange: "REQUIRE_REVOTE", underwritingRunChange: "REQUIRE_NEW_RECOMMENDATION", requiredQuestionWaiverAllowed: false, conditionWaiverAllowed: false, allowedPrimaryRunValidities: ["VALID"] },
      members: [{ employeeId: "member", memberRole: "member", votingEligible: true, chair: false, effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null }],
      votes: [{ id: "approve", employeeId: "member", choice: "APPROVE", recordedAt: at }], questions: [], conditions: [],
    };
    expect(aggregateIcDecision(input).proposedOutcome).toBe("INVEST");
    const future = "2026-09-01T00:00:00.000Z";
    const afterOnly = aggregateIcDecision({ ...input, votes: [{ ...input.votes[0]!, recordedAt: future }] });
    expect(afterOnly.effectiveVotes).toEqual([]); expect(afterOnly.proposedOutcome).toBeNull();
    const combined = aggregateIcDecision({ ...input, votes: [...input.votes,
      { id: "future-duplicate", employeeId: "member", choice: "REJECT", recordedAt: future },
      { id: "future-ineligible", employeeId: "outsider", choice: "REJECT", recordedAt: future },
    ] });
    expect(combined.process.blockers).toEqual([]); expect(combined.effectiveVotes).toEqual(input.votes);
    expect(() => aggregateIcDecision({ ...input, votes: [{ ...input.votes[0]!, recordedAt: "invalid" }] })).toThrow(/recordedAt/);
  });
});
