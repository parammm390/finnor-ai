import type { MandateRevision } from "../../../packages/shared-types/src/mission-ports";
import { isSignedWorkOwner } from "./work-access";
import { currentMissionCompute, type MissionComputeReader } from "@finnor/orchestration";
import { readProductionCompute } from "../../../packages/orchestration/src/centropy-cloud/reader";

/** Trusted API dependency. No request field, file path or prompt selects a source. */
export function productionMissionReader(): MissionComputeReader {
  return async (db,cut) => {
    const view = await readProductionCompute(db,cut);
    return view ? { parent: view.parent, frontier: view.frontier } : null;
  };
}

/** One snapshot per controller wake. No in-process timer, replayed quote or
 * nested retry. The durable controller owns the next wake and its budget. */
export async function recheckMissionCompute(ctx: Parameters<typeof currentMissionCompute>[0],
  work: Parameters<typeof currentMissionCompute>[1]) {
  return currentMissionCompute(ctx, work, productionMissionReader()).catch(() => null);
}

/** Only a signed, current owner may see a quote. Never expose the frontier,
 * the observer's credentials, the account envelope or a spendable handle.
 * Both entry points perform their normal access and revision fences after
 * obtaining this projection. */
export async function readMissionAdvice(ctx: Parameters<typeof currentMissionCompute>[0],
  workId: string, mission: MandateRevision) {
  if (!isSignedWorkOwner(ctx) || !process.env.FINNOR_MISSION_OBSERVER_PUBLIC_KEY ||
      mission.mandate.workId !== workId || ["withdrawn", "verified", "cancel", "interrupt"].includes(mission.event)) return;
  const advice = await recheckMissionCompute(ctx, {
    workId, workInputId: mission.mandate.workInputId, objectiveLoopId: mission.mandate.loopId,
  });
  if (!advice || advice.parent.evidenceVersions.revision !== String(mission.revision)) return;
  const validUntil = Math.min(advice.parent.deadlineAt, advice.latestSafeStart ?? Infinity);
  if (!Number.isSafeInteger(validUntil) || validUntil <= Date.now()) return;
  return {
    revision: mission.revision, decision: advice.decision, selected: advice.selected,
    permissionFor: advice.permissionFor, validUntil, executionAuthorityGranted: false, reservation: null,
  } as const;
}
