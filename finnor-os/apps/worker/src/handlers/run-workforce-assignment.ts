import { randomUUID } from "node:crypto";
import { ComputeCapacityUnavailableError } from "@finnor/db";
import {
  enqueueAssignmentRecovery,
  finalizeWorkforceAssignment,
  recordLearningObservationForAssignment,
  renewWorkforceAssignmentLease,
} from "@finnor/orchestration/workforce-runtime";
import type { FinnorOrchestrator } from "@finnor/orchestration";
import type { JobHandler } from "../queue";

let orchestrator: FinnorOrchestrator | null = null;

/** The only P7 execution job. It resumes the exact unfinished P6 ObjectiveStep;
 * it never dispatches plugins/actions directly. */
export const runWorkforceAssignment: JobHandler = async (payload, context) => {
  const tenantId = String(payload.tenantId ?? "");
  const workId = String(payload.workId ?? "");
  const objectiveLoopId = String(payload.objectiveLoopId ?? "");
  const workforceAssignmentId = String(payload.workforceAssignmentId ?? "");
  if (!tenantId || !workId || !objectiveLoopId || !workforceAssignmentId) {
    throw new Error("run_workforce_assignment requires tenantId, workId, objectiveLoopId, and workforceAssignmentId");
  }
  if (context && context.tenantId !== tenantId) throw new Error("Workforce delivery tenant does not match its assignment");
  const leaseOwner = randomUUID();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  if (!orchestrator) {
    const { FinnorOrchestrator } = await import("@finnor/orchestration");
    orchestrator = new FinnorOrchestrator();
  }
  try {
    heartbeat = setInterval(() => {
      void renewWorkforceAssignmentLease(tenantId, workforceAssignmentId, leaseOwner).catch(() => undefined);
    }, 10_000);
    heartbeat.unref?.();
    const outcome = await orchestrator.runObjectiveIteration({
      tenantId,
      workId,
      objectiveLoopId,
      workforceAssignmentId,
      workforceLeaseOwner: leaseOwner,
      batchNativeChecks: true,
      signal: context?.leaseLossSignal,
      ...(Number.isInteger(payload.expectedRevision) ? { expectedRevision: Number(payload.expectedRevision) } : {}),
      ...(Number.isInteger(payload.expectedStepNumber) ? { expectedStepNumber: Number(payload.expectedStepNumber) } : {}),
    });
    await finalizeWorkforceAssignment({ tenantId, assignmentId: workforceAssignmentId, leaseOwner, objectiveOutcome: outcome });
    await recordLearningObservationForAssignment(tenantId, workforceAssignmentId);
  } catch (error) {
    if (error instanceof ComputeCapacityUnavailableError) throw error;
    await finalizeWorkforceAssignment({ tenantId, assignmentId: workforceAssignmentId, leaseOwner, thrownFailure: error });
    await enqueueAssignmentRecovery(tenantId, workforceAssignmentId);
    throw error;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
};
