import {resumeHarnessFromNativeWake} from '@finnor/private-equity/src/program-synthesis/wake';
import type { FinnorOrchestrator } from "@finnor/orchestration";
import { recoverRunnableObjectives } from "@finnor/orchestration/objective-loop";
import type { JobHandler } from "../queue";

let orchestrator: FinnorOrchestrator | null = null;

export const runObjectiveIteration: JobHandler = async (payload, execution) => {
  const tenantId = String(payload.tenantId ?? "");
  const workId = String(payload.workId ?? "");
  const objectiveLoopId = String(payload.objectiveLoopId ?? "");
  if (!tenantId || !workId || !objectiveLoopId) throw new Error("run_objective_iteration requires tenantId, workId, and objectiveLoopId");
  await resumeHarnessFromNativeWake(payload,execution);
  if (!orchestrator) {
    const { FinnorOrchestrator } = await import("@finnor/orchestration");
    orchestrator = new FinnorOrchestrator();
  }
  await orchestrator.runObjectiveIteration({
    tenantId,
    workId,
    objectiveLoopId,
    ...(typeof payload.workforceRecoveryAssignmentId === "string" ? { workforceRecoveryAssignmentId: payload.workforceRecoveryAssignmentId } : {}),
    ...(Number.isInteger(payload.expectedRevision) ? { expectedRevision: Number(payload.expectedRevision) } : {}),
    ...(Number.isInteger(payload.expectedStepNumber) ? { expectedStepNumber: Number(payload.expectedStepNumber) } : {}),
    deferToWorkforceJob: true,
    signal: execution?.leaseLossSignal,
  });
};

export const recoverObjectives: JobHandler = async (payload) => {
  const tenantId = String(payload.tenantId ?? "");
  if (!tenantId) throw new Error("recover_objectives requires tenantId");
  await recoverRunnableObjectives(tenantId);
};
