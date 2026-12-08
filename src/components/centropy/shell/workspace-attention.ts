import { z } from "zod"
import { centropyGet } from "../lib/api"

const AttentionPage = z.object({
  data: z.object({
    items: z.array(z.object({
      id: z.string(),
      workId: z.string().uuid(),
      reason: z.string(),
      nextHumanBoundary: z.object({ description: z.string() }),
    })),
    sourceStatus: z.object({ status: z.string() }),
  }),
})

export async function readWorkspaceAttention() {
  const response = await centropyGet<unknown>("read-models/attention", { limit: "100" })
  return AttentionPage.parse(response).data
}

export type AttentionItem = Awaited<ReturnType<typeof readWorkspaceAttention>>["items"][number]
