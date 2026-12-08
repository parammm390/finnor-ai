import { expect, it, vi } from "vitest"
import { isModelSelection, MODEL_OPTIONS_WITH_USAGE_OFF, modelOptionById, modelOptions, readStoredModelSelection, writeStoredModelSelection } from "./model-catalog"

it("uses the preview model by default without inheriting the old picker choice", () => {
  const storage = new Map([["centropy.modelSelection", "deepseek"]])
  vi.stubEnv("NEXT_PUBLIC_CENTROPY_MODEL_DEFAULT", "mantle-openai-oss")
  vi.stubGlobal("window", { localStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) } })
  try {
    expect(readStoredModelSelection()).toBe("mantle-openai-oss")
    writeStoredModelSelection("auto")
    expect(readStoredModelSelection()).toBe("mantle-openai-oss")
    expect(modelOptions().map(option => option.id)).toEqual(["mantle-openai-oss"])
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})

it("shows only real Mantle choices and keeps unavailable saved selections unresolved", () => {
  expect(modelOptions("bedrock-mantle").map(({ id, shortLabel }) => [id, shortLabel])).toEqual([
    ["auto", "Auto"], ["mantle-glm-5", "GLM-5"], ["mantle-kimi-k2-5", "Kimi K2.5"], ["mantle-minimax-m2-5", "MiniMax M2.5"],
    ["deepseek", "DeepSeek V3.2"], ["mantle-openai-oss", "GPT-OSS 120B"], ["mantle-qwen", "Qwen3 32B"],
  ])
  expect(modelOptionById("ergo", "bedrock-mantle")).toBeUndefined()
  expect(modelOptionById("sonnet", "bedrock-mantle")).toBeUndefined()
  expect(modelOptionById("ergo")?.id).toBe("ergo")
})

it("keeps Fable and Astra visible without accepting either as a model selection", () => {
  expect(MODEL_OPTIONS_WITH_USAGE_OFF.map(option => option.label)).toEqual(["Claude Fable 5.2", "GPT-6.2 Astra"])
  for (const option of MODEL_OPTIONS_WITH_USAGE_OFF) {
    expect(isModelSelection(option.id)).toBe(false)
  }
})
