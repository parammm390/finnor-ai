import { afterEach, describe, expect, it, vi } from "vitest"
import { parseInstructionEventPage, type InstructionEvent } from "../product/instruction-event-model"
import { InstructionEventLedger, InstructionTraceRuntime, type InstructionTraceSnapshot } from "./instruction-events"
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

  it("preserves old snapshots and advances through a contiguous delivery larger than the visible window", () => {
    const ledger = new InstructionEventLedger()
    ledger.apply([event(1, "received"), event(3, "planning")])
    const first = ledger.events
    const rest = Array.from({ length: 610 }, (_, i) => event(i + 2, "step_progress"))
    ledger.apply([...rest, event(612, "completed"), event(613, "planning")])
    expect(first).toEqual([event(1, "received")])
    expect(ledger.events).toEqual([...rest.slice(-499), event(612, "completed")])
    expect(ledger.sequence).toBe(612)
    expect(ledger.terminal).toBe(true)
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

vi.mock("../lib/centropy-auth", () => ({
  getCurrentAccessToken: () => "test-token",
  getCurrentAccessGeneration: () => 1,
  getCurrentSessionKey: () => "test-session",
}))

describe("instruction trace transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("replays a burst up to its owner lifecycle without publishing a snapshot per event", async () => {
    const lifecycle = (complete: boolean, after: number) => "event: lifecycle\ndata: " + JSON.stringify({
      workId, status: complete ? "completed" : "planning", complete, after,
    }) + "\n\n"
    const events = Array.from({ length: 201 }, (_, i) => event(i + 1, "step_progress"))
    const frames = events.map(item => "data: " + JSON.stringify(item) + "\n\n").join("")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(lifecycle(false, 0) + frames + lifecycle(true, 201))))
    const delivered: InstructionTraceSnapshot[] = []
    const runtime = new InstructionTraceRuntime("example", snapshot => delivered.push(snapshot))
    runtime.start()
    try {
      await vi.waitFor(() => expect(runtime.snapshot.transport).toBe("stopped"))
      expect(runtime.snapshot).toMatchObject({ sequence: 201, phase: "completed", terminal: true, events })
      expect(delivered.length).toBeLessThan(12)
    } finally { runtime.stop() }
  })

  it.each([401, 403])("clears earlier activity and stops retrying after a polling denial (%i)", async status => {
    vi.useFakeTimers()
    const send = vi.fn<typeof fetch>().mockImplementation(async url => {
      if (String(url).includes("/stream?"))
        return new Response("data: " + JSON.stringify(history[0]) + "\n\n")
      return Response.json({ error: "Denied" }, { status })
    })
    vi.stubGlobal("fetch", send)
    const runtime = new InstructionTraceRuntime("example", () => {})
    runtime.start()
    try {
      await vi.advanceTimersByTimeAsync(100)
      expect(runtime.snapshot.events).toEqual([history[0]])
      await vi.advanceTimersByTimeAsync(5000)
      expect(runtime.snapshot).toMatchObject({ transport: "stopped", events: [], sequence: 0 })
      expect(send.mock.calls.filter(([url]) => String(url).includes("/events?"))).toHaveLength(1)
    } finally { runtime.stop() }
  })
})
