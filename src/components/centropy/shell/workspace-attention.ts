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
  no_eligible_ai_worker: "Review specialist access.",
  worker_budget_exhausted: "Review the specialist budget.",
  human_only_boundary: "An authorized person needs to complete this step.",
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
      item, occurrences: 1, title: guidance ? titles.get(item.workId) || `Work ${item.workId.slice(0, 8)}` : item.reason,
      guidance: guidance ?? item.nextHumanBoundary.description,
    })
  }
  return [...rows.values()]
}

type QueueRow = {
  id: string
  title: string
  active: boolean
  blocked: boolean
  notices: ReturnType<typeof attentionRows>
}

export function workQueue(items: AttentionItem[], works: Array<{ id: string; initialInstruction: string; status: string }>) {
  const rows = new Map<string, QueueRow>()
  const active = new Map(works.map(work => [work.id, work]))
  function rowFor(id: string) {
    const work = active.get(id)
    const row: QueueRow = rows.get(id) ?? {
      id, title: work?.initialInstruction.trim() || "Work " + id.slice(0, 8),
      active: Boolean(work), blocked: work?.status === "blocked", notices: [],
    }
    rows.set(id, row)
    return row
  }
  for (const notice of attentionRows(items, works)) rowFor(notice.item.workId).notices.push(notice)
  for (const work of works) rowFor(work.id)
  return [...rows.values()]
}
