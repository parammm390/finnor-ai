import { z } from "zod"

// Persist only data. There are deliberately no HTML, script, action, route,
// style, resource or tool fields in the language the model can author.
const text = (max: number) => z.string().trim().min(1).max(max)
const scalar = z.number().finite().min(-1e12).max(1e12)
const item = z.object({
  label: text(48), glyph: text(12).optional(), detail: text(360),
  value: scalar.optional(), lane: text(30).optional(),
  choices: z.array(text(80)).min(2).max(5).optional(), correct: z.number().int().min(0).max(4).optional(),
}).strict()

export const VisualPage = z.object({
  title: text(90),
  mode: z.enum(["deck", "sequence", "quiz", "compare", "constellation"]),
  tone: z.enum(["apricot", "sky", "lime", "iris", "rose"]),
  unit: text(16).optional(),
  items: z.array(item).min(2).max(64),
}).strict().refine(page => page.items.every(i =>
  (page.mode !== "compare" || i.value !== undefined) &&
  (page.mode !== "quiz" || (!!i.choices && i.correct !== undefined && i.correct < i.choices.length))
))

export const VisualDocument = z.object({
  version: z.literal(1), pages: z.array(VisualPage).min(1).max(6),
}).strict().refine(doc => new TextEncoder().encode(JSON.stringify(doc)).length <= 24000)

export const VisualReplySchema = z.union([
  z.object({ source: z.enum(["supplied", "library", "generated"]), document: VisualDocument }).strict(),
  // Only the server may issue this marker. No stored data or model fields
  // can select a tenant, employee, work item or even a particular bot.
  z.object({ source: z.literal("swarm") }).strict(),
])
export type PageSpec = z.infer<typeof VisualPage>
export type VisualReplyData = z.infer<typeof VisualReplySchema>

export function readVisual(message: {
  role: string; workId?: string | null; workInputId?: string | null; resolutionSnapshot?: Record<string, unknown> | null
}): VisualReplyData | undefined {
  if (message.role !== "assistant" || message.workId || message.workInputId || !message.resolutionSnapshot?.visual) return
  const result = VisualReplySchema.safeParse(message.resolutionSnapshot.visual)
  return result.success ? result.data : undefined
}
