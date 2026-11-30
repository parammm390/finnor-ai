import { getCurrentAccessToken } from "@/components/centropy/lib/centropy-auth"
import { centropyGet, CentropyApiError } from "@/components/centropy/lib/api"
import { InstructionEventSchema, InstructionLifecycleSchema, isInstructionTerminalEvent, parseInstructionEventPage, type InstructionLifecycle, type InstructionEvent } from "@/components/centropy/product/instruction-event-model"
import { userMessage } from "../lib/user-message"

export interface InstructionTraceSnapshot {
  instructionId: string
  events: InstructionEvent[]
  sequence: number
  phase: string | null
  terminal: boolean
  transport: "connecting" | "sse" | "poll" | "stopped"
  error: string | null
}

/** Apply only contiguous persisted sequence numbers, so a late frame cannot regress or skip truth. */
export class InstructionEventLedger {
  private pending = new Map<number, InstructionEvent>()
  private ordered: InstructionEvent[] = []
  private cursor = 0
  private ended = false
  private workBacked = false
  private canonicalPhase: string | null = null

  get sequence(): number { return this.cursor }
  get events(): InstructionEvent[] { return this.ordered }
  get phase(): string | null { return this.ended && this.workBacked ? this.canonicalPhase : this.ordered.at(-1)?.phase ?? null }
  get terminal(): boolean { return this.ended }

  setLifecycle(lifecycle: InstructionLifecycle, complete = false): void {
    this.workBacked = lifecycle.workId !== null
    this.canonicalPhase = lifecycle.status
    if (this.workBacked) this.ended = complete && ["completed", "failed", "cancelled"].includes(lifecycle.status ?? "")
  }

  apply(incoming: InstructionEvent[]): boolean {
    let changed = false
    for (const event of incoming) {
      if (this.ended || event.seq <= this.cursor || event.seq > this.cursor + 500 || this.pending.has(event.seq)) continue
      this.pending.set(event.seq, event)
    }
    while (!this.ended) {
      const next = this.pending.get(this.cursor + 1)
      if (!next) break
      this.pending.delete(next.seq)
      this.cursor = next.seq
      this.ordered = [...this.ordered, next].slice(-500)
      this.ended = !this.workBacked && isInstructionTerminalEvent(next)
      changed = true
    }
    return changed
  }
}

type StreamFrame = { kind: "event"; event: InstructionEvent } | { kind: "lifecycle"; lifecycle: InstructionLifecycle; complete: boolean; after: number }

function parseStreamFrame(raw: string): StreamFrame | null {
  const lines = raw.split("\n")
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")
  const idLine = lines.find((line) => line.startsWith("id:"))
  const id = idLine ? Number(idLine.slice(3).trim()) : null
  if (!data) return null
  try {
    const value: unknown = JSON.parse(data)
    if (lines.some((line) => line === "event: lifecycle")) {
      const lifecycle = InstructionLifecycleSchema.safeParse(value)
      if (!lifecycle.success || !value || typeof value !== "object" || !("complete" in value) || typeof value.complete !== "boolean" || !("after" in value) || !Number.isSafeInteger(value.after) || Number(value.after) < 0) return null
      return { kind: "lifecycle", lifecycle: lifecycle.data, complete: value.complete, after: Number(value.after) }
    }
    const event = InstructionEventSchema.safeParse(value)
    return event.success && (id === null || id === event.data.seq) ? { kind: "event", event: event.data } : null
  } catch { return null }
}

function pause(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)) }

export class InstructionTraceRuntime {
  private ledger = new InstructionEventLedger()
  private controller: AbortController | null = null
  private active = false
  private transport: InstructionTraceSnapshot["transport"] = "connecting"
  private error: string | null = null

  constructor(
    readonly instructionId: string,
    private readonly onChange: (snapshot: InstructionTraceSnapshot) => void,
  ) {}

  get snapshot(): InstructionTraceSnapshot {
    return {
      instructionId: this.instructionId, events: this.ledger.events, sequence: this.ledger.sequence,
      phase: this.ledger.phase, terminal: this.ledger.terminal, transport: this.transport, error: this.error,
    }
  }

  start(): void {
    if (this.active) return
    this.active = true
    this.onChange(this.snapshot)
    void this.streamThenPoll()
  }

  stop(): void {
    this.active = false
    this.controller?.abort()
    this.controller = null
    this.transport = "stopped"
    this.onChange(this.snapshot)
  }

  private update(transport?: InstructionTraceSnapshot["transport"], error?: string | null): void {
    if (transport) this.transport = transport
    if (error !== undefined) this.error = error
    this.onChange(this.snapshot)
  }

  private async streamThenPoll(): Promise<void> {
    let failures = 0
    while (this.active && !this.ledger.terminal && failures < 3) {
      const token = getCurrentAccessToken()
      if (!token) break
      this.controller = new AbortController()
      try {
        const response = await fetch(`/api/centropy/stream?instructionId=${encodeURIComponent(this.instructionId)}`, {
          headers: { authorization: `Bearer ${token}`, ...(this.ledger.sequence ? { "last-event-id": String(this.ledger.sequence) } : {}) },
          cache: "no-store", signal: this.controller.signal,
        })
        if (response.status === 404 && this.ledger.sequence === 0) {
          // The stream is opened before POST; the Work claim may not exist yet.
          failures += 1
          await pause(200)
          continue
        }
        if (!response.ok || !response.body) throw new Error(`Stream returned ${response.status}`)
        failures = 0
        this.update("sse", null)
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        try {
          while (this.active && !this.ledger.terminal) {
            const { value, done } = await reader.read()
            if (done || !this.active) break
            buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n")
            if (buffer.length > 1_048_576) throw new Error("Instruction stream frame exceeds its limit")
            let boundary: number
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
              const frame = parseStreamFrame(buffer.slice(0, boundary))
              buffer = buffer.slice(boundary + 2)
              if (frame?.kind === "event" && this.ledger.apply([frame.event])) this.update("sse", null)
              if (frame?.kind === "lifecycle") {
                this.ledger.setLifecycle(frame.lifecycle, frame.complete && frame.after === this.ledger.sequence)
                this.update("sse", null)
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined)
          reader.releaseLock()
        }
        if (!this.ledger.terminal && this.active) await pause(250)
      } catch (cause) {
        if (!this.active) return
        failures += 1
        this.update("connecting", userMessage(cause, "Instruction stream disconnected"))
        await pause(Math.min(250 * failures, 750))
      } finally {
        this.controller = null
      }
    }
    if (this.active && !this.ledger.terminal) await this.pollLoop()
    if (this.active && this.ledger.terminal) this.update("stopped", null)
  }

  private async pollLoop(): Promise<void> {
    this.update("poll", null)
    while (this.active && !this.ledger.terminal) {
      try {
        this.controller = new AbortController()
        const raw = await centropyGet<unknown>(`instructions/${this.instructionId}/events`, {
          after: String(this.ledger.sequence), limit: "100",
        }, this.controller.signal)
        if (!this.active) return
        const page = parseInstructionEventPage(raw, this.ledger.sequence)
        if (!page) throw new Error("Invalid persisted instruction event page")
        if (page.lifecycle) this.ledger.setLifecycle(page.lifecycle)
        const changed = this.ledger.apply(page.events)
        if (page.lifecycle) this.ledger.setLifecycle(page.lifecycle, !page.hasMore)
        if (changed || this.ledger.terminal) this.update("poll", null)
        if (this.ledger.terminal) break
        if (page.hasMore) continue
        await pause(850)
      } catch (cause) {
        if (!this.active) return
        if (!(cause instanceof CentropyApiError && cause.status === 404 && this.ledger.sequence === 0)) {
          this.update("poll", userMessage(cause, "Instruction events unavailable"))
        }
        await pause(1500)
      }
    }
  }
}
