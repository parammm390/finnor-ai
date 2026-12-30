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
