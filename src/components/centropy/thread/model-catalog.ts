import type { paths } from "@/lib/centropy/openapi-types"

type InstructionRequest = NonNullable<paths["/api/instructions"]["post"]["requestBody"]>["content"]["application/json"]
export type ModelSelection = NonNullable<InstructionRequest["modelSelection"]>

export interface ModelOption {
  id: ModelSelection
  shortLabel: string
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
    shortLabel: "Auto",
    description: "Centropy chooses a model for each task.",
  },
  {
    id: "ergo",
    shortLabel: "Ergo 1.0",
    description: "Amazon Ergo 1.0 for frontier reasoning, complex planning, and deep analysis.",
  },
  {
    id: "sonnet",
    shortLabel: "Sonnet 5.5",
    description: "Claude Sonnet 5.5 medium tier for interactive analysis and everyday execution.",
  },
  {
    id: "deepseek",
    shortLabel: "DeepSeek V3.2",
    description: "DeepSeek V3.2 economical tier for fast turnaround and lightweight tasks.",
  },
] as const

const MANTLE_OPTIONS: readonly ModelOption[] = [
  { ...MODEL_OPTIONS[0]!, description: "GLM-5 plans and reviews Work, Kimi answers, MiniMax handles repairs, and Qwen classifies." },
  { id: "mantle-glm-5", shortLabel: "GLM-5",
    description: "Plan complex Work and review candidate decisions." },
  { id: "mantle-kimi-k2-5", shortLabel: "Kimi K2.5",
    description: "Work through detailed questions and explain the answer." },
  { id: "mantle-minimax-m2-5", shortLabel: "MiniMax M2.5",
    description: "Revise a plan after it fails a check or a requirement changes." },
  MODEL_OPTIONS[3]!,
  { id: "mantle-openai-oss", shortLabel: "GPT-OSS 120B",
    description: "OpenAI GPT-OSS 120B for interactive analysis and answers." },
  { id: "mantle-qwen", shortLabel: "Qwen3 32B",
    description: "Qwen3 32B for lightweight tasks and classification." },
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
  if (typeof window === "undefined") return "auto"
  try {
    const raw = window.localStorage.getItem(MODEL_STORAGE_KEY)
    return isModelSelection(raw) ? raw : "auto"
  } catch {
    return "auto"
  }
}

export function writeStoredModelSelection(selection: ModelSelection): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(MODEL_STORAGE_KEY, selection)
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}
