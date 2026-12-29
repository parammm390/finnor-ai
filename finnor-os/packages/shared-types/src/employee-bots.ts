import { OUTCOME_PACK_IDS, type OutcomePackId } from "./outcome-packs"
import { dealChecks, type DealMissionCheck } from "./deal-mission"

export const botCasings = ["keel", "dial", "sill", "crown", "orbit", "relay"] as const
export const botFinishes = {
  glacier: "#7ac7db", iris: "#a29bef", amber: "#dbaf64", jade: "#79b9a2",
  copper: "#bf7960", orchid: "#c985bd", silver: "#a7aaa8", graphite: "#676e77",
  porcelain: "#e2d8c3", periwinkle: "#698fc4", rose: "#d69594", olive: "#a8b275",
}
export const botSizes = ["small", "medium", "large"] as const

// These are private, reusable instructions. Capability grants, Deal access
// and permission to run are decided separately for each request.
export type BotDefinition = {
  packId: OutcomePackId
  name: string
  brief: string
  check: DealMissionCheck | null
  casing: typeof botCasings[number]
  finish: keyof typeof botFinishes
  size: typeof botSizes[number]
  archived: boolean
}

export type SavedBot = BotDefinition & { id: string; revision: number }

export function isBotDefinition(value: unknown): value is BotDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const fields = ["packId", "name", "brief", "check", "casing", "finish", "size", "archived"]
  if (Object.keys(value).length !== fields.length || !fields.every(key => Object.hasOwn(value, key))) return false
  const bot = value as BotDefinition
  return OUTCOME_PACK_IDS.includes(bot.packId) && typeof bot.name === "string" &&
    !!bot.name.trim() && bot.name.length <= 80 && !/[\r\n]/.test(bot.name) &&
    typeof bot.brief === "string" && !!bot.brief.trim() && bot.brief.length <= 4000 &&
    botCasings.includes(bot.casing) && botSizes.includes(bot.size) &&
    typeof bot.finish === "string" && Object.hasOwn(botFinishes, bot.finish) &&
    typeof bot.archived === "boolean" && (bot.packId === "general_operator_objective"
      ? typeof bot.check === "string" && Object.hasOwn(dealChecks, bot.check)
      : bot.check === null)
}
