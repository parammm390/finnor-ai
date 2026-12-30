import { z } from "zod"
import { OUTCOME_PACK_IDS } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"
import { parseDealTurn } from "../../../../finnor-os/packages/shared-types/src/deal-turn"
import { ClosingEvidenceSchema } from "../../../../finnor-os/packages/shared-types/src/closing-evidence"

// Preserve the exact transcript. Remove copied speaker metadata only in navigation.
export function investigationHeading(value?: string | null) {
  const title = value?.replace(/^you\s+\d{1,2}:\d\d(?:\s*(?:am|pm))?\s+/i, "").trim()
  const turn = title ? parseDealTurn(title) : null
  if (turn?.intent === "closing_readiness") {
    const subject = turn.formats.length === 2 ? "Memo and deck" : turn.formats[0] === "deck" ? "Closing deck"
      : turn.formats[0] === "memo" ? "Closing memo" : "Closing readiness"
    return turn.reference ? { name: turn.reference, subject } : { name: subject }
  }
  return { name: title }
}

export function investigationTitle(value?: string | null) {
  const { name, subject } = investigationHeading(value)
  return subject ? name + " · " + subject : name
}

const Reference = z.record(z.string(), z.unknown())

export const ConversationMessageSchema = z.object({
  id: z.string().uuid(),
  threadId: z.string().uuid(),
  sequence: z.number().int().positive(),
  role: z.enum(["user", "assistant"]),
  channel: z.enum(["text", "voice", "console"]),
  originalText: z.string(),
  hydratedText: z.string().nullish(),
  closingSnapshot: z.object({
    dealId: z.string().uuid(), name: z.string(), asOf: z.string().datetime({ offset: true }),
    formats: z.array(z.enum(["memo", "deck"])).max(2),
    executionId: z.string().uuid().optional(),
    evidence: ClosingEvidenceSchema.optional().catch(undefined),
  }).nullish(),
  instructionId: z.string().uuid().nullable(),
  workId: z.string().uuid().nullable(),
  workInputId: z.string().uuid().nullable(),
  resolutionSnapshot: Reference.nullable(),
  resolutionProvenance: z.array(Reference),
  companyTruthSnapshot: Reference.nullable(),
  outcomeRefs: z.array(Reference),
  createdAt: z.string().datetime(),
})

export const ConversationThreadSummarySchema = z.object({
  activeDeal: z.object({ id: z.string().uuid(), label: z.string() }).optional(),
  id: z.string().uuid(),
  title: z.string().nullable(),
  summary: z.string().nullable(),
  revision: z.number().int().nonnegative(),
  activeWorkId: z.string().uuid().nullable(),
  activeObjectiveLoopId: z.string().uuid().nullable(),
  botPackId: z.enum(OUTCOME_PACK_IDS).optional(),
  botId: z.string().uuid().optional(),
  botRevision: z.number().int().positive().optional(),
  lastActivityAt: z.string().datetime(),
  createdAt: z.string().datetime(),
})

export const LoadedConversationThreadSchema = z.object({
  selectedWorkId: z.string().uuid().nullable().optional(),
  thread: ConversationThreadSummarySchema.extend({
    summaryThroughSequence: z.number().int().nonnegative(),
    activeReferences: z.array(Reference),
    unresolvedReferences: z.array(Reference),
    outcomeRefs: z.array(Reference),
  }),
  messages: z.array(ConversationMessageSchema),
}).refine((loaded) => loaded.messages.every((message) => message.threadId === loaded.thread.id), { message: "Conversation messages must belong to the returned thread" })

export type ConversationMessage = z.infer<typeof ConversationMessageSchema>
export type ConversationThreadSummary = z.infer<typeof ConversationThreadSummarySchema>
export type LoadedConversationThread = z.infer<typeof LoadedConversationThreadSchema>

// The server leaves the receipt in the transcript even if the current reader
// can no longer see the answer. Do not fall back to a broader workspace read.
export function closingAnswerWithheld(message?: ConversationMessage) {
  return Boolean(message?.role === "assistant" && message.workId && message.workInputId && !message.hydratedText &&
    message.outcomeRefs.some(ref => ref.kind === "work_query" && ref.intent === "closing_readiness"))
}

/** The backend is conversation truth. Merge only pages of that truth, never draft UI turns. */
export function mergeConversationMessages(
  current: ConversationMessage[],
  incoming: ConversationMessage[],
): ConversationMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) byId.set(message.id, message)
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence)
}

export function earliestMessageSequence(messages: ConversationMessage[]): number | null {
  return messages.length ? Math.min(...messages.map((message) => message.sequence)) : null
}
