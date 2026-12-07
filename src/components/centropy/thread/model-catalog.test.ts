import { expect, it } from "vitest"
import { modelOptionById, modelOptions } from "./model-catalog"

it("shows only real Mantle choices and keeps unavailable saved selections unresolved", () => {
  expect(modelOptions("bedrock-mantle").map(({ id, shortLabel }) => [id, shortLabel])).toEqual([
    ["auto", "Auto"], ["deepseek", "DeepSeek V3.2"], ["mantle-openai-oss", "GPT-OSS 120B"], ["mantle-qwen", "Qwen3 32B"],
  ])
  expect(modelOptionById("ergo", "bedrock-mantle")).toBeUndefined()
  expect(modelOptionById("sonnet", "bedrock-mantle")).toBeUndefined()
  expect(modelOptionById("ergo")?.id).toBe("ergo")
})
