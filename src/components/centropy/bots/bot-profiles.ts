import { workspaceExamples } from "../../../../finnor-os/packages/shared-types/src/workspace-questions"
import type { OutcomePackId } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"

import { botCasings, botFinishes, botSizes, type SavedBot } from "../../../../finnor-os/packages/shared-types/src/employee-bots"
export { botCasings, botFinishes, botSizes }

export type BotCasing = typeof botCasings[number]
export type BotFinish = keyof typeof botFinishes
export type BotAppearance = { casing: BotCasing; finish: BotFinish }

export type BotProfile = {
  saved?: SavedBot
  packId: OutcomePackId
  slug: string
  name: string
  responsibility: string
  example: string
  appearance: BotAppearance
  blinkEvery: number
}

export const botProfiles: Record<OutcomePackId, BotProfile> = {
  deal_to_verified_closing_readiness: {
    packId: "deal_to_verified_closing_readiness",
    slug: "closing",
    name: "Closing",
    responsibility: "Track conditions, owners, and evidence that could hold up a close.",
    example: workspaceExamples.closing_readiness,
    appearance: { casing: "keel", finish: "glacier" },
    blinkEvery: 4700,
  },
  deal_request_resolution: {
    packId: "deal_request_resolution",
    slug: "diligence",
    name: "Diligence",
    responsibility: "Follow evidence requests through to the right exhibit and version.",
    example: workspaceExamples.open_requests,
    appearance: { casing: "dial", finish: "iris" },
    blinkEvery: 5800,
  },
  critical_deal_dependency_resolution: {
    packId: "critical_deal_dependency_resolution",
    slug: "dependencies",
    name: "Dependencies",
    responsibility: "Surface blocking commitments and the next move their owners can take.",
    example: workspaceExamples.critical_dependencies,
    appearance: { casing: "sill", finish: "jade" },
    blinkEvery: 3650,
  },
  general_operator_objective: {
    packId: "general_operator_objective",
    slug: "custom",
    name: "Custom mission",
    responsibility: "Give a deal its own bounded objective and a check for completion.",
    example: workspaceExamples.objective_help,
    appearance: { casing: "crown", finish: "amber" },
    blinkEvery: 6650,
  },
}

export const bots = Object.values(botProfiles)
export const botHref = (profile: BotProfile) => `/centropy/bots?bot=${profile.slug}`

export const botKey = (profile: BotProfile) => profile.saved?.id ?? profile.packId
export const botScale = (profile: BotProfile) => {
  const size = profile.saved?.size ?? ({ closing: "large", dependencies: "small" } as Record<string, string>)[profile.slug]
  return size === "large" ? 1.15 : size === "small" ? .8 : 1
}

export function savedProfile(saved: SavedBot): BotProfile {
  const template = botProfiles[saved.packId]
  return {
    ...template, saved, slug: saved.id, name: saved.name, responsibility: saved.brief,
    example: saved.brief, appearance: { finish: saved.finish, casing: saved.casing },
    blinkEvery: template.blinkEvery + parseInt(saved.id.slice(-4), 16) % 2100,
  }
}
