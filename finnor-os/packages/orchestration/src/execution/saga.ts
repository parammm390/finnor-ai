import type { ExecutionOperation } from "./capability";
import { requireExecution, units } from "./store";

export type WriteOperation = Exclude<ExecutionOperation, "observe">;

export interface SagaAction {
  readonly operation: WriteOperation;
  readonly action: string;
  readonly maxExposure: number;
}

export interface SagaContract {
  readonly cancelAction: SagaAction | null;
  readonly remedyAction: SagaAction | null;
  readonly maxLossLimit: number;
  readonly remedyDeadline: number;
  readonly compensationPolicy: "manual" | "automatic";
}

export function checkSaga(saga: SagaContract, exposure: number, deadline: number): void {
  requireExecution(saga && units(saga.maxLossLimit) && units(saga.remedyDeadline) && saga.remedyDeadline >= deadline
    && (saga.compensationPolicy === "manual" || saga.compensationPolicy === "automatic"), "INVALID_SAGA");
  requireExecution(units(exposure) && exposure <= saga.maxLossLimit, "SAGA_LOSS_LIMIT");
  for (const step of [saga.cancelAction, saga.remedyAction]) {
    if (step === null) continue;
    requireExecution(step?.action && units(step.maxExposure)
      && step.maxExposure <= saga.maxLossLimit - exposure, "SAGA_LOSS_LIMIT");
  }
}
