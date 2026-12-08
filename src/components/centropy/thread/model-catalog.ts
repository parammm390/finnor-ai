import type { paths } from "@/lib/centropy/openapi-types"

type InstructionRequest = NonNullable<paths["/api/instructions"]["post"]["requestBody"]>["content"]["application/json"]
export type ModelSelection = NonNullable<InstructionRequest["modelSelection"]>

export interface ModelOption {
  id: ModelSelection
  label: string
  shortLabel: string
  tierLabel: string
  description: string
}

export const MODEL_STORAGE_KEY = "centropy.modelSelection"

export const MODEL_OPTIONS_WITH_USAGE_OFF = [
  { id: "display:claude-fable-5.2", label: "Claude Fable 5.2" },
  { id: "display:gpt-6.2-astra", label: "GPT-6.2 Astra" },
] as const

export const MODEL_OPTIONS: readonly ModelOption[] = [
  {
    id: "auto",
    label: "Auto · Task-routed",
    shortLabel: "Auto",
    tierLabel: "Task-routed",
    description: "Backend picks the right model per task: Ergo 1.0 for frontier planning/review, Sonnet 5.5 for balanced answers, DeepSeek V3.2 for fast classification.",
  },
  {
    id: "ergo",
    label: "Ergo 1.0 · Frontier",
    shortLabel: "Ergo 1.0",
    tierLabel: "Frontier",
    description: "Amazon Ergo 1.0 for frontier reasoning, complex planning, and deep analysis.",
  },
  {
    id: "sonnet",
    label: "Sonnet 5.5 · Balanced",
    shortLabel: "Sonnet 5.5",
    tierLabel: "Balanced",
    description: "Claude Sonnet 5.5 medium tier for interactive analysis and everyday execution.",
  },
  {
    id: "deepseek",
    label: "DeepSeek V3.2 · Fast",
    shortLabel: "DeepSeek V3.2",
    tierLabel: "Fast",
    description: "DeepSeek V3.2 economical tier for fast turnaround and lightweight tasks.",
  },
] as const

const MANTLE_OPTIONS: readonly ModelOption[] = [
  { ...MODEL_OPTIONS[0]!, description: "GLM-5 plans and reviews Work, Kimi answers, MiniMax handles repairs, and Qwen classifies." },
  { id: "mantle-glm-5", label: "GLM-5 · Planning", shortLabel: "GLM-5",
    tierLabel: "Planning", description: "Plan complex Work and review candidate decisions." },
  { id: "mantle-kimi-k2-5", label: "Kimi K2.5 · Analysis", shortLabel: "Kimi K2.5",
    tierLabel: "Analysis", description: "Work through detailed questions and explain the answer." },
  { id: "mantle-minimax-m2-5", label: "MiniMax M2.5 · Repair", shortLabel: "MiniMax M2.5",
    tierLabel: "Repair", description: "Revise a plan after it fails a check or a requirement changes." },
  MODEL_OPTIONS[3]!,
  { id: "mantle-openai-oss", label: "GPT-OSS 120B", shortLabel: "GPT-OSS 120B",
    tierLabel: "Balanced", description: "OpenAI GPT-OSS 120B for interactive analysis and answers." },
  { id: "mantle-qwen", label: "Qwen3 32B", shortLabel: "Qwen3 32B",
    tierLabel: "Fast", description: "Qwen3 32B for lightweight tasks and classification." },
]

export function modelOptions(transport?: string): readonly ModelOption[] {
  return transport === "bedrock-mantle" ? MANTLE_OPTIONS : MODEL_OPTIONS
}

export function isModelSelection(value: unknown): value is ModelSelection {
  return MODEL_OPTIONS.some((option) => option.id === value) || MANTLE_OPTIONS.some((option) => option.id === value)
}

export function modelOptionById(id: ModelSelection, transport?: string): ModelOption | undefined {
  return modelOptions(transport).find((option) => option.id === id)
}

export function readStoredModelSelection(): ModelSelection {
  const configuredDefault = process.env.NEXT_PUBLIC_CENTROPY_MODEL_DEFAULT
  const fallback = isModelSelection(configuredDefault) ? configuredDefault : "auto"
  if (typeof window === "undefined") return "auto"
  try {
    const raw = window.localStorage.getItem(configuredDefault ? `${MODEL_STORAGE_KEY}:${configuredDefault}` : MODEL_STORAGE_KEY)
    return isModelSelection(raw) ? raw : fallback
  } catch {
    return fallback
  }
}

export function writeStoredModelSelection(selection: ModelSelection): void {
  if (typeof window === "undefined") return
  try {
    const configuredDefault = process.env.NEXT_PUBLIC_CENTROPY_MODEL_DEFAULT
    window.localStorage.setItem(configuredDefault ? `${MODEL_STORAGE_KEY}:${configuredDefault}` : MODEL_STORAGE_KEY, selection)
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}
