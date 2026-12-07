export type ModelSelection = "auto" | "ergo" | "sonnet" | "deepseek" | "mantle-openai-oss" | "mantle-qwen"

export interface ModelOption {
  id: ModelSelection
  label: string
  shortLabel: string
  tierLabel: string
  description: string
}

export const MODEL_STORAGE_KEY = "centropy.modelSelection"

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
  { ...MODEL_OPTIONS[0]!, description: "Backend picks a model for each task from DeepSeek, GPT-OSS, and Qwen." },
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
