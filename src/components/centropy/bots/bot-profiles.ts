import type { OutcomePackId } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"

export const botCasings = ["keel", "dial", "sill", "crown"] as const
export const botFinishes = {
  glacier: "#7ac7db",
  iris: "#a29bef",
  amber: "#dbaf64",
  jade: "#79b9a2",
  copper: "#bf7960",
  orchid: "#c985bd",
  silver: "#a7aaa8",
  graphite: "#676e77",
}

export type BotCasing = typeof botCasings[number]
export type BotFinish = keyof typeof botFinishes
export type BotAppearance = { casing: BotCasing; finish: BotFinish }

export type BotProfile = {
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
    example: "Review the current closing conditions and show me what can still block the deal.",
    appearance: { casing: "keel", finish: "glacier" },
    blinkEvery: 4700,
  },
  deal_request_resolution: {
    packId: "deal_request_resolution",
    slug: "diligence",
    name: "Diligence",
    responsibility: "Follow evidence requests through to the right exhibit and version.",
    example: "Which diligence requests still need evidence, and what would satisfy each one?",
    appearance: { casing: "dial", finish: "iris" },
    blinkEvery: 5800,
  },
  critical_deal_dependency_resolution: {
    packId: "critical_deal_dependency_resolution",
    slug: "dependencies",
    name: "Dependencies",
    responsibility: "Surface blocking commitments and the next move their owners can take.",
    example: "Find the dependencies holding up this deal. Show the owner and source for each.",
    appearance: { casing: "sill", finish: "jade" },
    blinkEvery: 3650,
  },
  general_operator_objective: {
    packId: "general_operator_objective",
    slug: "custom",
    name: "Custom mission",
    responsibility: "Give a deal its own bounded objective and a check for completion.",
    example: "Help me define a bounded objective and the evidence that would verify completion.",
    appearance: { casing: "crown", finish: "amber" },
    blinkEvery: 6650,
  },
}

export const bots = Object.values(botProfiles)
export const botHref = (profile: BotProfile) => `/centropy/bots?bot=${profile.slug}`
