import { describe, expect, it } from "vitest"
import { attentionRows, workQueue, type AttentionItem } from "./workspace-attention"

const failure: AttentionItem = {
  id: "a", kind: "no_eligible_ai_worker", workId: "first",
  reason: "No configured, enabled AgentProfileRevision is eligible for the selected PlanNode.",
  nextHumanBoundary: { description: "Inspect the configuration." },
}

describe("Work review queue", () => {
  it("groups only identical worker notices and preserves the order of independent decisions", () => {
    const list = [failure, { ...failure, id: "b" }, { ...failure, id: "c", deadline: "2026-12-14T12:00:00Z" },
      { ...failure, id: "d", workId: "second" }, { ...failure, id: "e", reason: "A separate capability" },
      ...["f", "g"].map(id => ({ ...failure, id, kind: "human_only_boundary" }))]
    const rows = attentionRows(list, [{ id: "first", initialInstruction: "Obtain the waiver" }])
    expect(rows.map(row => row.item.id)).toEqual(["a", "c", "d", "e", "f", "g"])
    expect(rows[0]).toMatchObject({ title: "Obtain the waiver", occurrences: 2 })
    expect(rows[0].guidance).not.toMatch(/AgentProfileRevision|PlanNode/)
    expect(rows.reduce((sum, row) => sum + row.occurrences, 0)).toBe(list.length)
  })
  it("preserves the recorded decision and next action for other categories", () => {
    const review = { ...failure, kind: "approval", reason: "Review the amendment" }
    expect(attentionRows([review], [])[0]).toMatchObject({ title: review.reason, guidance: review.nextHumanBoundary.description })
  })
})

it("keeps separate decisions, deadlines and same-title investigations in a single ordered queue", () => {
  const works = ["second", "first", "third"].map(id => ({ id, initialInstruction: "Review terms", status: "active" }))
  const items = [failure, { ...failure, id: "b" }, { ...failure, id: "c", deadline: "2026-12-14T12:00:00Z" },
    { ...failure, id: "d", kind: "approval", reason: "Approve terms" },
    { ...failure, id: "e", workId: "missing" }]
  const rows = workQueue(items, works)
  expect(rows.map(row => row.id)).toEqual(["first", "missing", "second", "third"])
  expect(rows[0].notices.map(({ item }) => item.id)).toEqual(["a", "c", "d"])
  expect(rows[1].active).toBe(false)
  expect(rows.filter(row => row.active).map(row => row.id)).toEqual(["first", "second", "third"])
  expect(workQueue([], works).map(row => row.id)).toEqual(works.map(work => work.id))
})

it("keeps owned work in the queue without treating ownership alone as a review request", () => {
  const owned = {
    ...failure, kind: "work_assigned", assignedOrEligibleActor: { basis: "work_owner" },
    reason: "This employee is the explicit current Work owner.",
    nextHumanBoundary: { description: "Open the Work." },
  }
  const items = [
    owned,
    { ...owned, id: "b", workId: "second" },
    { ...owned, id: "c", workId: "unlisted" },
    { ...owned, id: "d", workId: "fourth", assignedOrEligibleActor: { basis: "work_assignment" } },
    { ...owned, id: "e", workId: "fifth", deadline: "2026-12-14T12:00:00Z" },
    { ...failure, id: "f", workId: "second" },
    { ...owned, id: "g", workId: "unknown", assignedOrEligibleActor: undefined },
  ]
  const works = ["first", "second"].map(id => ({ id, initialInstruction: id, status: "active" }))
  const queue = workQueue(items, works)
  expect(queue.filter(row => row.active).map(row => row.id).sort()).toEqual(["first", "second"])
  expect(queue.filter(row => !row.notices.length).map(row => row.id).sort()).toEqual(["first", "unlisted"])
  expect(queue.flatMap(row => row.notices.map(({ item }) => item.id))).toEqual(["d", "e", "f", "g"])
  expect(attentionRows(items, works).map(({ item }) => item.id)).toEqual(["d", "e", "f", "g"])
})
