import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import { z } from "zod"
import type { OutcomePackId } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"
import {
  ConversationThreadSummarySchema,
  LoadedConversationThreadSchema,
  type ConversationThreadSummary,
  type LoadedConversationThread,
} from "./thread-contract"

const InvestigationPageSchema = z.object({
  threads: ConversationThreadSummarySchema.array(),
  nextCursor: z.string().max(512).nullable(),
})

export async function listInvestigationPage(limit = 30, cursor?: string, botPackId?: OutcomePackId, botId?: string, botsOnly = false) {
  const response = await centropyGet<unknown>("threads", {
    limit: String(limit),
    ...(cursor === undefined ? {} : { cursor }),
    ...(botPackId ? { botPackId } : {}),
    ...(botId ? { botId } : {}),
    ...(botsOnly ? { botsOnly: "true" } : {}),
  })
  return InvestigationPageSchema.parse(response)
}

/** Legacy first-page consumer; older Investigations use the cursor API above. */
export async function listInvestigations(limit = 30): Promise<ConversationThreadSummary[]> {
  return (await listInvestigationPage(limit)).threads
}

export async function createInvestigation(title?: string, bot?: { packId: OutcomePackId; requestId: string; instance?: { id: string; revision: number } }): Promise<ConversationThreadSummary> {
  const response = await centropyPost<unknown>("threads", { ...(title ? { title } : {}), ...(bot ? { bot } : {}) })
  const { thread } = z.object({ thread: ConversationThreadSummarySchema }).parse(response)
  if (bot && (thread.botPackId !== bot.packId || thread.botId !== bot.instance?.id || thread.botRevision !== bot.instance?.revision)) throw new Error("The conversation could not be linked to the selected bot.")
  return thread
}

export async function loadInvestigation(
  threadId: string,
  options: { limit?: number; beforeSequence?: number; selectedWorkId?: string | null; signal?: AbortSignal } = {},
): Promise<LoadedConversationThread> {
  const params: Record<string, string> = { limit: String(options.limit ?? 100) }
  if (options.beforeSequence) params.beforeSequence = String(options.beforeSequence)
  if (options.selectedWorkId) params.selectedWorkId = options.selectedWorkId
  const response = await centropyGet<unknown>(`threads/${threadId}`, params, options.signal)
  const loaded = LoadedConversationThreadSchema.parse(response)
  if (loaded.thread.id !== threadId) throw new Error("Conversation response did not match the requested Investigation.")
  return loaded
}
