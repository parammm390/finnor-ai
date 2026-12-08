import { getCurrentAccessToken, getCurrentSessionKey } from "@/components/centropy/lib/centropy-auth"
import { centropyGet, CentropyApiError } from "@/components/centropy/lib/api"
import {
  instructionTerminalPhase, parseInstructionEventPage, terminalEventPhase,
  type InstructionLifecycle, type InstructionEvent, type InstructionTerminalPhase,
} from "@/components/centropy/product/instruction-event-model"
import { userMessage } from "../lib/user-message"
import { InstructionStreamDecoder } from "./instruction-stream"

const EVENT_WINDOW = 500
const SSE_ATTEMPTS_WITHOUT_PROGRESS = 3
const SSE_CONNECTION_LIMIT_MS = 135_000

export interface InstructionTraceSnapshot {
  instructionId: string
  events: InstructionEvent[]
  sequence: number
  phase: string | null
  lifecycle: InstructionLifecycle | null
  terminal: boolean
  transport: "connecting" | "sse" | "poll" | "stopped"
  error: string | null
}

export class InstructionEventLedger {
  private readonly pending = new Map<number, InstructionEvent>()
  private ordered: InstructionEvent[] = []
  private cursor = 0
  private lifecycleRecord: InstructionLifecycle | null = null
  private endPhase: InstructionTerminalPhase | null = null

  get sequence(): number { return this.cursor }
  get events(): InstructionEvent[] { return this.ordered }
  get phase(): string | null { return this.endPhase ?? this.ordered.at(-1)?.phase ?? null }
  get terminal(): boolean { return this.endPhase !== null }
  get lifecycle(): InstructionLifecycle | null { return this.lifecycleRecord }

  setLifecycle(lifecycle: InstructionLifecycle, complete = false): boolean {
    if (this.terminal) return false
    const previous = this.lifecycleRecord
    this.lifecycleRecord = lifecycle
    if (complete && this.pending.size === 0) {
      this.endPhase = lifecycle.workId ? instructionTerminalPhase(lifecycle.status) : lifecycle.terminalPhase ?? null
    }
    return this.terminal || previous?.workId !== lifecycle.workId || previous?.status !== lifecycle.status
      || previous?.terminalPhase !== lifecycle.terminalPhase
  }

  apply(incoming: InstructionEvent[]): boolean {
    if (this.terminal) return false
    for (const event of incoming) {
      if (event.seq <= this.cursor || event.seq > this.cursor + EVENT_WINDOW || this.pending.has(event.seq)) continue
      this.pending.set(event.seq, event)
    }
    const previous = this.cursor
    while (!this.terminal) {
      const next = this.pending.get(this.cursor + 1)
      if (!next) break
      this.pending.delete(next.seq)
      this.cursor = next.seq
      this.ordered = [...this.ordered, next].slice(-EVENT_WINDOW)
      if (!this.lifecycleRecord?.workId && this.lifecycleRecord?.terminalPhase === undefined) {
        this.endPhase = terminalEventPhase(next)
      }
    }
    return this.cursor !== previous
  }
}

interface TraceRun {
  controller: AbortController
  sessionKey: string
  token: string
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener("abort", finish, { once: true })
  })
}

export class InstructionTraceRuntime {
  private ledger = new InstructionEventLedger()
  private run: TraceRun | null = null
  private sessionKey: string | null = null
  private transport: InstructionTraceSnapshot["transport"] = "connecting"
  private error: string | null = null

  constructor(
    readonly instructionId: string,
    private readonly onChange: (snapshot: InstructionTraceSnapshot) => void,
    private readonly awaitIntake = false,
  ) {}

  get snapshot(): InstructionTraceSnapshot {
    return {
      instructionId: this.instructionId, events: this.ledger.events, sequence: this.ledger.sequence,
      phase: this.ledger.phase, lifecycle: this.ledger.lifecycle, terminal: this.ledger.terminal,
      transport: this.transport, error: this.error,
    }
  }

  start(): void {
    if (this.run) return
    const sessionKey = getCurrentSessionKey()
    const token = getCurrentAccessToken()
    if (sessionKey !== this.sessionKey) this.ledger = new InstructionEventLedger()
    this.sessionKey = sessionKey
    if (!sessionKey || !token || this.ledger.terminal) {
      this.update("stopped", null)
      return
    }
    const run = { sessionKey, token, controller: new AbortController() }
    this.run = run
    this.update("connecting", null)
    void this.streamThenPoll(run).finally(() => {
      if (this.run !== run) return
      this.run = null
      if (getCurrentSessionKey() !== run.sessionKey) {
        this.ledger = new InstructionEventLedger()
        this.error = null
      }
      this.update("stopped")
    })
  }

  stop(): void {
    const run = this.run
    this.run = null
    run?.controller.abort()
    this.update("stopped")
  }

  private current(run: TraceRun): boolean {
    return this.run === run && getCurrentSessionKey() === run.sessionKey
  }

  private update(transport: InstructionTraceSnapshot["transport"], error?: string | null): void {
    this.transport = transport
    if (error !== undefined) this.error = error
    this.onChange(this.snapshot)
  }

  private async streamThenPoll(run: TraceRun): Promise<void> {
    let failures = 0
    while (this.current(run) && !this.ledger.terminal && failures < SSE_ATTEMPTS_WITHOUT_PROGRESS) {
      const previous = this.ledger.sequence
      let message: string | null = null
      try {
        const awaitIntake = this.awaitIntake && previous === 0 && failures === 0 ? "&awaitIntake=1" : ""
        const response = await fetch(`/api/centropy/stream?instructionId=${encodeURIComponent(this.instructionId)}${awaitIntake}`, {
          headers: { authorization: `Bearer ${run.token}`, ...(previous ? { "last-event-id": String(previous) } : {}) },
          cache: "no-store", signal: AbortSignal.any([run.controller.signal, AbortSignal.timeout(SSE_CONNECTION_LIMIT_MS)]),
        })
        if (response.ok && response.body && this.current(run)) {
          this.update("sse", null)
          await this.consumeStream(run, response.body)
        } else {
          await response.body?.cancel().catch(() => undefined)
          if (response.status === 401 || response.status === 403) {
            if (this.current(run)) {
              this.ledger = new InstructionEventLedger()
              this.error = "Instruction events unavailable"
            }
            return
          }
          // The trace can open before the Work intake has persisted the instruction.
          if (response.status !== 404 || previous !== 0) message = `Stream returned ${response.status}`
        }
      } catch (cause) {
        message = userMessage(cause, "Instruction stream disconnected")
      }
      if (!this.current(run) || this.ledger.terminal) return
      failures = this.ledger.sequence > previous ? 0 : failures + 1
      this.update("connecting", message)
      if (failures < SSE_ATTEMPTS_WITHOUT_PROGRESS) await pause(250 * Math.max(1, failures), run.controller.signal)
    }
    if (this.current(run) && !this.ledger.terminal) await this.pollLoop(run)
  }

  private async consumeStream(run: TraceRun, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader()
    const decoder = new InstructionStreamDecoder()
    try {
      while (this.current(run) && !this.ledger.terminal) {
        const { value, done } = await reader.read()
        if (done || !this.current(run)) return
        for (const frame of decoder.push(value)) {
          const changed = frame.kind === "event"
            ? this.ledger.apply([frame.event])
            : this.ledger.setLifecycle(frame.lifecycle, frame.complete && frame.after === this.ledger.sequence)
          if (changed) this.update("sse", null)
          if (!this.current(run) || this.ledger.terminal) return
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }

  private async pollLoop(run: TraceRun): Promise<void> {
    this.update("poll", null)
    while (this.current(run) && !this.ledger.terminal) {
      try {
        const raw = await centropyGet<unknown>(`instructions/${this.instructionId}/events`, {
          after: String(this.ledger.sequence), limit: "100",
        }, run.controller.signal)
        if (!this.current(run)) return
        const page = parseInstructionEventPage(raw, this.ledger.sequence)
        if (!page) throw new Error("Invalid persisted instruction event page")
        const lifecycleChanged = page.lifecycle && this.ledger.setLifecycle(page.lifecycle)
        const changed = this.ledger.apply(page.events)
        const completed = page.lifecycle && this.ledger.setLifecycle(page.lifecycle, !page.hasMore)
        if (lifecycleChanged || changed || completed || this.error) this.update("poll", null)
        if (this.ledger.terminal) return
        if (!page.hasMore) await pause(850, run.controller.signal)
      } catch (cause) {
        if (!this.current(run)) return
        if (!(cause instanceof CentropyApiError && cause.status === 404 && this.ledger.sequence === 0)) {
          this.update("poll", userMessage(cause, "Instruction events unavailable"))
        }
        await pause(1500, run.controller.signal)
      }
    }
  }
}
