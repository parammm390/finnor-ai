import { describe, expect, it } from "vitest"
import { attentionRows, type AttentionItem } from "./workspace-attention"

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
