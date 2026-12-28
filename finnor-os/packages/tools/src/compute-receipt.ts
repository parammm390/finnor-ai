import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

type WorkRef = { workId: string; workInputId: string; instructionId: string };
type Lane = "deterministic_read" | "bounded_analysis" | "conversation" | "atomic_effect" | "objective" | "replay";
type ModelAttempt = {
  provider: string;
  model: string;
  call: number | null;
  status: "pending" | "completed" | "failed" | "not_admitted";
  admitted: boolean;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
};
type ProviderBudgetEntry = {
  provider: string; metric: string; date: string; requested: number; granted: number | null;
  kind: "reserve" | "reservation_replay" | "release";
};

export type ComputeReceipt = {
  version: 1;
  requestId: string;
  endpoint: "actions" | "retry";
  startedAt: string;
  tenantId: string | null;
  work: WorkRef | null;
  resultId: string | null;
  selectedLane: Lane | null;
  executedLane: Lane | null;
  reuse: "not_attempted" | "checking" | "hit" | "denied";
  status: number | null;
  durationMs: number;
  fastRouteMismatch: boolean;
  blockedModelAttempts: number;
  modelCalls: number;
  modelAttempts: ModelAttempt[];
  modelRetries: number;
  configuredModelCostUsd: number | null;
  providerBudget: ProviderBudgetEntry[];
  durableSubmitted: boolean;
  workerStarted: boolean | null;
};

type State = { receipt?: ComputeReceipt; deterministic?: { violated: boolean }; call?: number };
const scope = new AsyncLocalStorage<State>();

export class DeterministicComputeViolation extends Error {
  constructor() {
    super("Deterministic read cannot invoke a model or change execution lane");
    this.name = "DeterministicComputeViolation";
  }
}

export async function captureComputeReceipt(
  endpoint: ComputeReceipt["endpoint"],
  finish: (receipt: ComputeReceipt) => void,
  run: (receipt: ComputeReceipt) => Promise<Response>,
): Promise<Response> {
  const start = performance.now();
  const receipt: ComputeReceipt = {
    version: 1, endpoint, requestId: randomUUID(), startedAt: new Date().toISOString(),
    tenantId: null, work: null, resultId: null, selectedLane: null, executedLane: null,
    reuse: "not_attempted", status: null, durationMs: 0, fastRouteMismatch: false, blockedModelAttempts: 0,
    modelCalls: 0, modelAttempts: [], modelRetries: 0, configuredModelCostUsd: 0, providerBudget: [],
    durableSubmitted: false, workerStarted: null,
  };
  try {
    const response = await scope.run({ receipt }, () => run(receipt));
    receipt.status = response.status;
    return response;
  } finally {
    receipt.durationMs = performance.now() - start;
    const calls = new Set<number>();
    for (const attempt of receipt.modelAttempts) {
      if (attempt.call !== null) {
        if (calls.has(attempt.call)) receipt.modelRetries++;
        calls.add(attempt.call);
      }
    }
    const admitted = receipt.modelAttempts.filter(attempt => attempt.admitted);
    receipt.configuredModelCostUsd = (receipt.modelCalls > 0 && receipt.modelAttempts.length === 0) ||
      admitted.some(attempt => attempt.costUsd === null) ? null
      : admitted.reduce((sum, attempt) => sum + attempt.costUsd!, 0);
    try { finish(receipt); } catch { /* Observability must not alter the Work outcome. */ }
  }
}

/** Only the request-owned receipt can attach Work identity. Never derive this
 * from prompt text, a client-supplied trace ID, or a provider response. */
export function modelReceiptContext(tenantId?: string) {
  const receipt = scope.getStore()?.receipt;
  if (!receipt || !tenantId || receipt.tenantId !== tenantId) return undefined;
  return { requestId: receipt.requestId, work: receipt.work && { ...receipt.work } };
}

export function recordComputeLane(lane: Lane): void {
  const state = scope.getStore();
  if (state?.deterministic && lane !== "deterministic_read" && lane !== "replay") rejectLaneChange();
  if (state?.receipt) state.receipt.executedLane = lane;
}

export function rejectLaneChange(): never {
  const state = scope.getStore();
  if (state?.receipt) state.receipt.fastRouteMismatch = true;
  if (state?.deterministic) state.deterministic.violated = true;
  throw new DeterministicComputeViolation();
}

export function assertModelAllowed(): void {
  const state = scope.getStore();
  if (!state?.deterministic) return;
  if (state.receipt) state.receipt.blockedModelAttempts++;
  rejectLaneChange();
}

export async function runDeterministicRead<T>(run: () => Promise<T>): Promise<T> {
  const parent = scope.getStore();
  const deterministic = parent?.deterministic ?? { violated: false };
  return scope.run({ ...parent, deterministic }, async () => {
    try {
      return await run();
    } finally {
      if (deterministic.violated) throw new DeterministicComputeViolation();
    }
  });
}

export function recordProviderBudget(entry: ProviderBudgetEntry): void {
  scope.getStore()?.receipt?.providerBudget.push(entry);
}

export function meterModelCall<T>(run: () => Promise<T>): Promise<T> {
  assertModelAllowed();
  const state = scope.getStore();
  if (!state?.receipt) return run();
  return scope.run({ ...state, call: ++state.receipt.modelCalls }, run);
}

export async function meterModelAttempt<T>(
  provider: string, model: string,
  run: (admit: () => void) => Promise<T>,
  usage: (result: T) => { costUsd: number | null; inputTokens: number | null; outputTokens: number | null } | undefined,
  onFailure?: () => Pick<ModelAttempt, "costUsd" | "inputTokens" | "outputTokens"> | undefined,
): Promise<T> {
  assertModelAllowed();
  const state = scope.getStore();
  if (!state?.receipt) return run(() => undefined);
  const attempt: ModelAttempt = { provider, model, call: state.call ?? null, status: "pending", admitted: false,
    costUsd: null, inputTokens: null, outputTokens: null, durationMs: null };
  state.receipt.modelAttempts.push(attempt);
  const start = performance.now();
  try {
    const result = await run(() => { attempt.admitted = true; });
    attempt.status = "completed";
    Object.assign(attempt, usage(result));
    return result;
  } catch (error) {
    attempt.status = attempt.admitted ? "failed" : "not_admitted";
    if (attempt.admitted) Object.assign(attempt, onFailure?.());
    throw error;
  } finally {
    attempt.durationMs = performance.now() - start;
  }
}
