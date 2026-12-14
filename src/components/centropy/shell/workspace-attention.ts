import { z } from "zod"
import { centropyGet } from "../lib/api"

const AttentionPage = z.object({
  data: z.object({
    items: z.array(z.object({
      id: z.string(),
      workId: z.string().uuid(),
      reason: z.string(),
      kind: z.string().optional(),
      deadline: z.string().datetime({ offset: true }).nullish(),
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

const workforceGuidance: Record<string, string> = {
  no_eligible_ai_worker: "No specialist can take this step. Review enabled profiles and permissions.",
  worker_budget_exhausted: "Specialists have reached their limits. Review the available budget before continuing.",
  human_only_boundary: "An authorized person must complete this step. Open the work to review what’s required.",
}

// Coalesce identical assignment failures for one work item only. Separate
// decisions, capabilities, deadlines and human attestations stay separate.
export function attentionRows(items: AttentionItem[], works: Array<{ id: string; initialInstruction: string }>) {
  const titles = new Map(works.map(work => [work.id, work.initialInstruction]))
  const rows = new Map<string, { item: AttentionItem; title: string; guidance: string; occurrences: number }>()
  for (const item of items) {
    const kind = item.kind ?? ""
    const guidance = Object.hasOwn(workforceGuidance, kind) ? workforceGuidance[kind] : null
    const key = kind === "no_eligible_ai_worker" || kind === "worker_budget_exhausted"
      ? JSON.stringify([item.workId, kind, item.reason, item.deadline, item.nextHumanBoundary.description])
      : item.id
    const previous = rows.get(key)
    if (previous) previous.occurrences++
    else rows.set(key, {
      item, occurrences: 1, title: guidance ? titles.get(item.workId) || `Work · ${item.workId.slice(0, 8)}` : item.reason,
      guidance: guidance ?? item.nextHumanBoundary.description,
    })
  }
  return [...rows.values()]
}
