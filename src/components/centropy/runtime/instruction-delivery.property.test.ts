import { describe, expect, it } from "vitest"
import { parseInstructionEventPage, type InstructionEvent } from "../product/instruction-event-model"
import { InstructionEventLedger } from "./instruction-events"
import { InstructionStreamDecoder } from "./instruction-stream"

function event(seq: number, phase: InstructionEvent["phase"], scope = "instruction"): InstructionEvent {
  return { seq, phase, createdAt: "2026-01-01T00:00:00.000Z", payload: { scope, note: "résumé मुंबई 🙂" } }
}
const history = [event(1, "received"), event(2, "completed", "action"), event(3, "planning"), event(4, "completed")]
const workId = "aa000000-0000-4000-8000-000000000001"

function* permutations<T>(values: T[]): Generator<T[]> {
  if (!values.length) { yield []; return }
  for (const [index, value] of values.entries()) {
    const rest = values.filter((_, i) => i !== index)
    for (const tail of permutations(rest)) yield [value, ...tail]
  }
}

describe("instruction delivery properties", () => {
  // Regression: 6f0288fb a1f204d2 23bb7635
  it("emits the contiguous prefix exactly once under every delivery order and duplicate", () => {
    for (const order of permutations(history)) for (const ownerLifecycle of [true, false]) {
      const ledger = new InstructionEventLedger()
      if (ownerLifecycle) ledger.setLifecycle({ workId, status: "planning", terminalPhase: null })
      const seen = new Set<number>()
      for (const frame of order) {
        seen.add(frame.seq)
        ledger.apply([frame, frame])
        let contiguous = 0
        while (seen.has(contiguous + 1)) contiguous++
        expect(ledger.events).toEqual(history.slice(0, contiguous))
        expect(ledger.sequence).toBe(contiguous)
        expect(ledger.terminal).toBe(!ownerLifecycle && contiguous === history.length)
      }
      if (ownerLifecycle) {
        ledger.setLifecycle({ workId, status: "superseded", terminalPhase: "superseded" }, true)
        expect(ledger.phase).toBe("superseded")
      }
      expect(ledger.terminal).toBe(true)
      expect(ledger.apply(history)).toBe(false)
    }
  })

  // Regression: a1f204d2
  it("decodes the same instruction through every byte split and supported SSE newline", () => {
    for (const newline of ["\n", "\r", "\r\n"]) {
      const wire = history.map(e => ["id: " + e.seq, "data: " + JSON.stringify(e), "", ""].join(newline)).join("")
      const bytes = new TextEncoder().encode(wire)
      const expected = history.map(e => ({ kind: "event", event: e }))
      for (let split = 0; split <= bytes.length; split++) {
        const decoder = new InstructionStreamDecoder()
        expect([...decoder.push(bytes.subarray(0, split)), ...decoder.push(bytes.subarray(split))]).toEqual(expected)
      }
      const decoder = new InstructionStreamDecoder()
      expect(Array.from(bytes).flatMap(byte => [...decoder.push(Uint8Array.of(byte))])).toEqual(expected)
    }
  })

  // Regression: 6f0288fb a1f204d2
  it("admits only contiguous pages with a progress cursor across gaps, duplicates and reorderings", () => {
    for (const start of [0, 1, 100, 2_147_483_643]) {
      for (const order of permutations([1, 2, 3, 4])) for (const repeat of [false, true]) {
        const numbers = repeat ? [order[0]!, ...order] : order
        const events = numbers.map(n => event(start + n, "planning"))
        const last = events.at(-1)!.seq
        for (const nextAfter of [start, last, last - 1, null]) {
          const parsed = parseInstructionEventPage({ events, page: { hasMore: true, nextAfter } }, start)
          const contiguous = numbers.every((n, index) => n === index + 1)
          expect(parsed !== null).toBe(contiguous && nextAfter === last)
        }
      }
    }
  })
})
