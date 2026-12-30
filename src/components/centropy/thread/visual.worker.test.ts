import { afterAll, beforeAll, expect, it, vi } from "vitest"
import type { WorkerResult } from "./visual.worker"

// Only the transport is in-process. The worker builds the actual QuickJS
// WebAssembly module, runs the program there and validates every frame.
const replies: WorkerResult[] = []
const host = {
  postMessage(result: WorkerResult) { replies.push(result) },
  onmessage: undefined as undefined | ((message: { data: unknown }) => Promise<void>),
}

beforeAll(async () => {
  vi.stubGlobal("self", host)
  await import("./visual.worker")
})
afterAll(() => { vi.unstubAllGlobals() })

async function send(event: Record<string, unknown>, program?: string) {
  const doc = program ? { version: 2, title: "Fixture", description: "Try it", items: [], program } : undefined
  await host.onmessage!({ data: { doc, event: { w: 340, h: 200, motion: false, ...event } } })
  expect(replies).toHaveLength(1)
  return replies.shift()
}

it("recomputes a question from independent, persistent inputs inside the guest", async () => {
  const program = `
    const years = [1, 2][e.select("period", "Years", ["One", "Two"])];
    const rate = e.range("rate", "Rate", 0, 10, 2.5, 0.25, "%");
    const principal = e.range("start", "Principal", 1000000, 5000000, 2000000, 500000);
    const interest = principal * years * rate / 100;
    e.polygon([[0,0],[e.w,0],[e.w,e.h * rate / 10]], "#79f");
    e.metric("Simple interest", interest);
    e.explain("Years " + years);
    e.explain("Rate " + rate + "%");
  `
  expect(await send({ type: "start" }, program)).toMatchObject({
    frame: { metrics: [{ value: "50000" }], explanation: "Years 1\\n\\nRate 2.5%" },
  })
  expect(await send({ type: "select", id: "period", value: 1 })).toMatchObject({
    frame: { metrics: [{ value: "100000" }] },
  })
  expect(await send({ type: "slider", id: "rate", value: 2.75 })).toMatchObject({
    frame: { metrics: [{ value: "110000" }], explanation: "Years 2\\n\\nRate 2.75%" },
  })
  await send({ type: "slider", id: "start", value: 3000000 })
  expect(await send({ type: "resize", w: 268 })).toMatchObject({
    frame: { metrics: [{ value: "165000" }], draw: [{ points: [[0, 0], [268, 0], [268, 55]] }] },
  })
  expect(await send({ type: "start" }, program)).toMatchObject({ frame: { metrics: [{ value: "50000" }] } })
})

it("rejects duplicate control identities, unsafe paint and oversized output", async () => {
  for (const program of [
    'e.select("x","Choice",["One","Two"]); e.range("x","Rate",0,1,0)',
    'e.polygon([[0,0],[4,0],[4,4]], "url(https://example.test)")',
    'e.metric("Time",1); e.explain("x".repeat(2401))',
    'e.metric("Time",1); e.select("x","Choice",[])',
  ]) {
    expect(await send({ type: "start" }, program)).toEqual({ failed: true })
  }
})
