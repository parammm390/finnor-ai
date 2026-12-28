/** Public strategy surface. Only server-owned cuts enter a comparison. */
export { proposeStrategies, compareStrategies } from "./strategy-portfolio";
export { assignmentCapacityKey, resolveStrategyBook, strategyBook } from "./strategy-records";
export type { StrategyBook, StrategyContext, StrategyFact, StrategyGoal, StrategyMethod, StrategyNeed } from "./strategy-records";
export type { NegotiationSource } from "./strategy-trade";
export type { GrowthSource } from "./strategy-venture";
export { ceilingPayload } from "./strategy-bounds";
export { advanceStrategyWork, strategyGoalDigest, type StrategyCheckpoint, type StrategyOwners } from "./strategy-work";
export type { StrategyField } from "./strategy-records";
export type { StrategyAssignment } from "./strategy-native";
export async function reserveStrategyCapacity(...args:Parameters<typeof import("./strategy-native").reserveStrategyCapacity>){
  return (await import("./strategy-native")).reserveStrategyCapacity(...args);
}
