import { z } from "zod"
import { centropyGet } from "../lib/api"

const AttentionPage = z.object({
  data: z.object({
    items: z.array(z.object({
      id: z.string(),
      workId: z.string().uuid(),
      reason: z.string(),
      kind: z.string().optional(),
      assignedOrEligibleActor: z.object({ basis: z.string().optional() }).nullish(),
      deadline: z.string().datetime({ offset: true }).nullish(),
      nextHumanBoundary: z.object({ description: z.string() }),
    })),
    truncated: z.boolean().optional(),
    sourceStatus: z.object({ status: z.string() }),
  }),
})

export async function readWorkspaceAttention(signal?: AbortSignal) {
  const response = await centropyGet<unknown>("read-models/attention", { limit: "100" }, signal)
  const { items, sourceStatus, truncated } = AttentionPage.parse(response).data
  return { items, incomplete: sourceStatus.status !== "complete" || truncated === true }
}

export type AttentionItem = Awaited<ReturnType<typeof readWorkspaceAttention>>["items"][number]

// The attention API also lists ordinary ownership. Keep it in All work,
// even if the active list is unavailable, without prompting for a decision.
function ownershipOnly(item: AttentionItem) {
  return item.kind === "work_assigned" && item.assignedOrEligibleActor?.basis === "work_owner" && !item.deadline
}

const reviewGuidance: Record<string, string> = {
  work_assigned: "Review the assignment.",
  work_recovery: "Review recovery options.",
  work_failure: "Review the failed step.",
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
    if (ownershipOnly(item)) continue
    const kind = item.kind ?? ""
    const guidance = Object.hasOwn(reviewGuidance, kind) ? reviewGuidance[kind] : null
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
  for (const item of items) if (!rows.has(item.workId)) rowFor(item.workId)
  return [...rows.values()]
}
