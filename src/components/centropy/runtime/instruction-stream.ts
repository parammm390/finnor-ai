import { z } from "zod"
import { InstructionEventSchema, InstructionLifecycleSchema, MAX_INSTRUCTION_SEQUENCE, type InstructionEvent, type InstructionLifecycle } from "../product/instruction-event-model"

const MAX_FRAME_LENGTH = 1_048_576
const LifecycleFrameSchema = InstructionLifecycleSchema.and(z.object({
  complete: z.boolean(),
  after: z.number().int().nonnegative().max(MAX_INSTRUCTION_SEQUENCE),
}))

type InstructionFrame =
  | { kind: "event"; event: InstructionEvent }
  | { kind: "lifecycle"; lifecycle: InstructionLifecycle; after: number; complete: boolean }

function parseInstructionFrame(raw: string): InstructionFrame | null {
  const data: string[] = []
  let kind = ""
  let id: string | undefined
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue
    const separator = line.indexOf(":")
    const field = separator < 0 ? line : line.slice(0, separator)
    const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "")
    if (field === "data") data.push(value)
    else if (field === "event") kind = value
    else if (field === "id") id = value
  }
  if (data.length === 0) return null
  let value: unknown
  try { value = JSON.parse(data.join("\n")) } catch { return null }
  if (kind === "lifecycle") {
    const result = LifecycleFrameSchema.safeParse(value)
    if (!result.success) return null
    const { complete, after, ...lifecycle } = result.data
    return { kind, lifecycle, complete, after }
  }
  if (kind !== "" && kind !== "message") return null
  const result = InstructionEventSchema.safeParse(value)
  if (!result.success || (id !== undefined && (!/^\d+$/.test(id) || Number(id) !== result.data.seq))) return null
  return { kind: "event", event: result.data }
}

export class InstructionStreamDecoder {
  private readonly utf8 = new TextDecoder()
  private buffer = ""
  private previousCarriageReturn = false;

  *push(bytes: Uint8Array): IterableIterator<InstructionFrame> {
    let text = this.utf8.decode(bytes, { stream: true })
    if (text.length === 0) return
    if (this.previousCarriageReturn && text.startsWith("\n")) text = text.slice(1)
    this.previousCarriageReturn = text.endsWith("\r")
    this.buffer += text.replace(/\r\n?/g, "\n")
    let start = 0
    for (let end = this.buffer.indexOf("\n\n"); end !== -1; end = this.buffer.indexOf("\n\n", start)) {
      if (end - start > MAX_FRAME_LENGTH) throw new Error("Instruction stream frame exceeds its limit")
      const frame = parseInstructionFrame(this.buffer.slice(start, end))
      start = end + 2
      if (frame) yield frame
    }
    this.buffer = this.buffer.slice(start)
    // A trailing newline may be the first half of the frame delimiter.
    const pendingLength = this.buffer.length - (this.buffer.endsWith("\n") ? 1 : 0)
    if (pendingLength > MAX_FRAME_LENGTH) throw new Error("Instruction stream frame exceeds its limit")
  }
}
