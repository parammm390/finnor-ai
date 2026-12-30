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
  it("recognizes a request to explore a standalone question inside the brief", () => {
    for (const prompt of [
      "Can we lower inference costs? Figure it out, visualize. Show the assumptions.",
      "Explain how an orbit works and let me vary gravity to see the effect.",
      "What is compounding? Include an interactive example with sliders for the rate and duration.",
      "How do shadows move? Give me a model I can play with.",
      "I have 50 units. Please visualize how long they will last at different daily rates.",
      "Compare two strategies and visualize the trade-offs.",
      "How does changing the length of a pendulum affect its period?",
      "What happens to monthly payments if I double the deposit?",
    ]) expect(visualRequest(prompt), prompt).toEqual({})
    for (const prompt of [
      "Explain what the word visualize means",
      "Can we visualize our pipeline?",
      "Do not visualize the answer.",
      "Please don’t visualize that, just explain.",
      "Never show me an interactive model.",
      "Explain compounding and visualize my balance",
      "Find the latest evidence and visualize it",
      "Publish the summary, then visualize it",
      "Visualize my bots and then delete one",
      "I need a table. No sliders please.",
      "Explain the current task with sliders",
      "Visualize.",
      "Please summarize how to visualize a workflow.",
      "How does changing our payment schedule affect the deal?",
      "Look up the spreadsheet and give me a model I can play with.",
      "Can you explain the article above and let me vary the inputs?",
      "Let me move the ticket to a different queue.",
      "Explain costs, but don't include an interactive example.",
    ]) expect(visualRequest(prompt), prompt).toBeUndefined()
  })
  it("keeps literal inputs local and reserves live reads for the owner projection", () => {
    for (const prompt of ["Send an interactive report", "Visualize our deal closing", "Visualize X and publish it",
      "Visualize the latest evidence", "Show me all bots", "A-Z", "What is a visual?"]) expect(visualRequest(prompt)).toBeUndefined()
    expect(visualRequest("Visualize my bots")).toEqual({ local: { source: "swarm" } })
    for (const prompt of ["Visualize A to Z in a very funny way", "Visualize A-Z", "Can you visualize the alphabet as mammals?",
      "/visual Turn ice → water → steam into a temperature simulation", "Build me an interactive pendulum with a slider"]) {
      expect(visualRequest(prompt)).toEqual({})
    }
    expect(visualRequest("Visualize A-Z of chemistry")?.local).toBeUndefined()
    expect(visualRequest("/visual whale migration")).toEqual({})
    expect(visualRequest("Visualize launch -> cruise -> approach")?.local).toMatchObject({
      source: "supplied", document: { pages: [{ mode: "sequence" }] },
    })
    expect(visualRequest("Visualize Red: 0, Blue: -3.25")?.local).toMatchObject({
      source: "supplied", document: { pages: [{ mode: "compare", items: [{ value: 0 }, { value: -3.25 }] }] },
    })
  })
  it("sends only the current brief and fresh variation to the provider and accepts its code", async () => {
    const input = "Make an interactive quiz about waves"
    const variations = new Set<string>()
    for (const color of ["#aab", "#bbb"]) {
      const program = `s.n ??= 0; if (e.type === 'button') s.n++; button('q', items[s.n % 2].label); circle(24, 24, 7, '${color}')`
      const generated = { version: 2, title: "Water", description: "Tap to start.", items, program }
      const result = await composeVisual(input, ctx, "auto", controller.signal, {
        name: "fixture", async complete(opts) {
          const request = JSON.parse(opts.user)
          expect(request).toEqual({ creativeRequest: input, variation: expect.any(String) })
          variations.add(request.variation)
          expect(opts).toMatchObject({ purpose: "answer", channel: "text", json: true,
            signal: controller.signal, maxOutputTokens: 4096, deadlineMs: 30000 })
          return JSON.stringify(generated)
        },
      })
      expect(result).toEqual({ source: "generated", document: generated })
      for (const source of ["supplied", "library", "python"]) {
        expect(readVisual({ role: "assistant", resolutionSnapshot: { visual: { source, document: generated } } })).toBeUndefined()
      }
    }
    expect(variations.size).toBe(2)
  })
  it("accepts a complete render function as well as its body without invoking either on the server", async () => {
    const wrapper = "function render(e,s) { throw new Error('guest only') }"
    const result = await composeVisual("Visualize a train", ctx, "auto", controller.signal, {
      name: "wrapped", async complete() {
        return JSON.stringify({ version: 2, title: "Train", description: "Tap to depart.", program: wrapper + ";" })
      },
    })
    expect(result).toMatchObject({ source: "generated", document: { program: "(" + wrapper + ")(...arguments)" } })
  })
  it("asks the same model to repair incompatible code once and preserves its content", async () => {
    const brief = "Visualize the sea"
    const initial = { version: 2, title: "Sea", description: "Make waves.", items, program: "canvas.getContext('2d')" }
    const revised = "function render(e,s,items,rect,circle,line,arc,text) { text(items[0].label, e.w/2, e.h/2, 24, '#abc') }"
    for (const fixed of [true, false]) {
      let count = 0
      const completion = composeVisual(brief, ctx, "auto", controller.signal, {
        name: "repair", async complete(opts) {
          if (++count === 1) return JSON.stringify(initial)
          expect(JSON.parse(opts.user)).toMatchObject({ creativeRequest: brief, itemCount: items.length })
          expect(opts.user).not.toContain("canvas.getContext")
          expect(opts.maxOutputTokens).toBeLessThan(4096)
          expect(opts.signal).toBe(controller.signal)
          expect(opts.json).toBe(false)
          return fixed ? "```javascript\n" + revised + "\n```" : "function render() { document.getElementById('x') }"
        },
      })
      if (fixed) await expect(completion).resolves.toEqual({ source: "generated", document: { ...initial, program: "(" + revised + ")(...arguments)" } })
      else await expect(completion).rejects.toThrow()
      expect(count).toBe(2)
    }
  })
  it("rejects broken or oversized programs and cannot fall back to canned content", async () => {
    const valid = { version: 2, title: "Water", description: "Try it.", program: "button('a', 'A')" }
    for (const invalid of [{ source: "swarm" }, doc, { ...valid, program: "if (" }, { ...valid, program: "" },
      { ...valid, background: "url(https://example.test)" }, { ...valid, program: "海".repeat(9000) },
      { ...valid, program: " ".repeat(32000) }, { ...valid, items: [...items, { ...items[0], href: "https://example.test" }] },
      { ...valid, items: Array(65).fill(items[0]) }]) {
      await expect(composeVisual("Visualize A to Z", ctx, undefined, controller.signal, {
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
