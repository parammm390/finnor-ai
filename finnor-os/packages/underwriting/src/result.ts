import { canonicalSerialize, deepFreeze, hashCanonical, semanticHash } from "./canonical";
import { asUnderwritingFailure, fail } from "./errors";
import {
  UNDERWRITING_ENGINE_VERSION,
  UNDERWRITING_LIMITS,
  type CheckResult,
  type NodeExecutionResult,
  type SolverDiagnostic,
  type SponsorCashFlow,
  type NativeReturnTrace,
  type UnderwritingRunValidity,
  type UnderwritingRunResult,
} from "./types";

interface FinalizeResultBody {
  modelSemanticHash: string;
  inputSemanticHash: string;
  scenarioSemanticHash?: string;
  values?: Record<string, NodeExecutionResult>;
  outputs?: Record<string, NodeExecutionResult>;
  checks?: CheckResult[];
  solverDiagnostics?: SolverDiagnostic[];
  sponsorCashFlows?: SponsorCashFlow[];
  returnSolverTraces?: NativeReturnTrace[];
}

type FinalizeResultInput = FinalizeResultBody & (
  | { status: "SUCCEEDED"; validity: Extract<UnderwritingRunValidity, "VALID" | "INVALID">; failure?: never }
  | { status: "FAILED"; validity: Extract<UnderwritingRunValidity, "INCOMPLETE" | "NON_CONVERGENT">; failure: unknown }
);

export function runResultHash(result: Omit<UnderwritingRunResult, "resultSemanticHash"> | UnderwritingRunResult): string {
  const { resultSemanticHash: _ignored, ...body } = result as UnderwritingRunResult;
  return semanticHash(body);
}

export function finalizeRunResult(
  input: FinalizeResultInput, serialize = canonicalSerialize,
): Readonly<UnderwritingRunResult> {
  const failure = input.failure === undefined ? undefined : asUnderwritingFailure(input.failure);
  const validity = input.status === "SUCCEEDED"
    ? (input.checks ?? []).some((check) => !check.passed && check.severity === "error") ? "INVALID" : "VALID"
    : failure?.code === "NON_CONVERGENT" ? "NON_CONVERGENT" : "INCOMPLETE";
  if ((input.status === "SUCCEEDED" ? failure !== undefined : input.status !== "FAILED" || failure === undefined)
    || input.validity !== validity) {
    fail("MODEL_SCHEMA_INVALID", "Run status, validity, checks and failure are inconsistent");
  }
  const body = {
    status: input.status,
    validity: input.validity,
    engineVersion: UNDERWRITING_ENGINE_VERSION,
    modelSemanticHash: input.modelSemanticHash,
    inputSemanticHash: input.inputSemanticHash,
    ...(input.scenarioSemanticHash ? { scenarioSemanticHash: input.scenarioSemanticHash } : {}),
    values: input.values ?? {},
    outputs: input.outputs ?? {},
    checks: input.checks ?? [],
    solverDiagnostics: input.solverDiagnostics ?? [],
    ...(input.sponsorCashFlows ? { sponsorCashFlows: input.sponsorCashFlows } : {}),
    ...(input.returnSolverTraces ? { returnSolverTraces: input.returnSolverTraces } : {}),
    ...(failure ? { failure } : {}),
  };
  const canonicalBody = serialize(body);
  const resultSemanticHash = hashCanonical(canonicalBody);
  const result = { ...body, resultSemanticHash };
  const bytes = Buffer.byteLength(canonicalBody) + Buffer.byteLength(`,"resultSemanticHash":"${resultSemanticHash}"`);
  if (bytes > UNDERWRITING_LIMITS.resultBytes) {
    const failure = asUnderwritingFailure(new Error("Canonical Run result exceeds the byte limit"));
    failure.code = "RESULT_LIMIT";
    const limited = {
      status: "FAILED" as const,
      validity: "INCOMPLETE" as const,
      engineVersion: UNDERWRITING_ENGINE_VERSION,
      modelSemanticHash: input.modelSemanticHash,
      inputSemanticHash: input.inputSemanticHash,
      ...(input.scenarioSemanticHash ? { scenarioSemanticHash: input.scenarioSemanticHash } : {}),
      values: {}, outputs: {}, checks: [], solverDiagnostics: [], failure,
    };
    const result = { ...limited, resultSemanticHash: semanticHash(limited) };
    if (Buffer.byteLength(canonicalSerialize(result)) > UNDERWRITING_LIMITS.resultBytes) {
      fail("RESULT_LIMIT", "Run identity exceeds the result byte limit");
    }
    return deepFreeze(result);
  }
  return deepFreeze(result) as Readonly<UnderwritingRunResult>;
}
