// One orchestrator instance per server process — plugins and tools register at startup.
import { developmentMissionReader } from "./mission-development";
import { productionMissionReader } from "./mission-production";
import { FinnorOrchestrator } from "@finnor/orchestration";

let instance: FinnorOrchestrator | null = null;
export function getOrchestrator(): FinnorOrchestrator {
  if (!instance) instance = new FinnorOrchestrator({ missionComputeReader: developmentMissionReader() ?? productionMissionReader() });
  return instance;
}
