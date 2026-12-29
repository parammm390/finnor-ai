import { describe, expect, it } from "vitest"
import { visualRequest } from "../../packages/orchestration/src/local-visual"
import { composeVisual } from "../../packages/orchestration/src/visual-turn"
import { readVisual, VisualDocument } from "../../packages/shared-types/src/interactive-visual"
import type { TenantContext } from "@finnor/shared-types"

const items = [{ label: "Tides", detail: "The Moon" }, { label: "Waves", detail: "Wind" }]
const page = { title: "Water", tone: "sky", mode: "deck", items }
const doc = { version: 1, pages: [page] }
const controller = new AbortController()
const ctx = { tenantId: "test", correlationId: "visual-test" } as TenantContext
describe("interactive turns", () => {
  it("accepts only standalone visual prompts, reserving live reads for the owner projection", () => {
    for (const prompt of ["Send an interactive report", "Visualize our deal closing", "Visualize X and publish it",
      "Visualize the latest evidence", "Show me all bots", "A-Z", "What is a visual?"]) expect(visualRequest(prompt)).toBeUndefined()
    expect(visualRequest("Visualize my bots")).toEqual({ local: { source: "swarm" } })
    expect(visualRequest("Visualize A to Z in a very funny way")?.local?.source).toBe("library")
    expect(visualRequest("Visualize A-Z of chemistry")?.local).toBeUndefined()
    expect(visualRequest("/visual whale migration")).toEqual({})
    expect(visualRequest("Visualize launch -> cruise -> approach")?.local).toMatchObject({
      source: "supplied", document: { pages: [{ mode: "sequence" }] },
    })
    expect(visualRequest("Visualize Red: 0, Blue: -3.25")?.local).toMatchObject({
      source: "supplied", document: { pages: [{ mode: "compare", items: [{ value: 0 }, { value: -3.25 }] }] },
    })
  })
  it("passes only this turn to the provider, bounds output and validates each mode", async () => {
    const input = "Make an interactive quiz about waves"
    const choices = ["Moon", "Wind"]
    const result = await composeVisual(input, ctx, "auto", controller.signal, {
      name: "fixture", async complete(opts) {
        expect(JSON.parse(opts.user)).toEqual({ creativeRequest: input })
        expect(opts).toMatchObject({ purpose: "answer", channel: "text", json: true, signal: controller.signal, deadlineMs: 30000 })
        return JSON.stringify({ version: 1, pages: [
          page, { ...page, mode: "quiz", items: items.map((item, i) => ({ ...item, choices, correct: i })) },
          { ...page, mode: "constellation" }, { ...page, mode: "sequence" },
        ] })
      },
    })
    expect(result.source === "generated" && result.document.pages).toHaveLength(4)
    for (const invalid of [{ source: "swarm" }, { ...doc, script: "hello()" }, { ...doc, pages: [{ ...page, mode: "quiz" }] },
      { ...doc, pages: [{ ...page, mode: "compare" }] }, { ...doc, pages: [{ ...page, items: [...items, { ...items[0], href: "https://example.test" }] }] },
      { ...doc, pages: [{ ...page, items: Array(64).fill({ label: "A", detail: "海".repeat(300) }) }] }]) {
      await expect(composeVisual(input, ctx, undefined, controller.signal, {
        name: "invalid", async complete() { return JSON.stringify(invalid) },
      })).rejects.toThrow()
    }
  })
  it("ignores malformed, non-assistant and business message envelopes", () => {
    const message = { role: "assistant", resolutionSnapshot: { visual: { source: "generated", document: doc } } }
    expect(readVisual(message)).toMatchObject({ source: "generated" })
    expect(readVisual({ ...message, role: "user" })).toBeUndefined()
    expect(readVisual({ ...message, workId: "private" })).toBeUndefined()
    expect(readVisual({ ...message, resolutionSnapshot: { visual: { source: "swarm", tenantId: "other" } } })).toBeUndefined()
    expect(VisualDocument.safeParse({ ...doc, version: 2 }).success).toBe(false)
  })
})
