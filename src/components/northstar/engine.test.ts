import { expect, test } from "vitest"
import { newRoom } from "./ledger.mjs"
import { changeEvidence, investigate, stateFor } from "./deal-engine.mjs"

test("the sample workspace distinguishes help, open conditions, deliveries and regional exposure", () => {
  const room = newRoom("Project Northstar", true)
  expect(investigate(room, 1, "what all can you do?")).toMatchObject({ kind: "capabilities" })
  const answer = (bot: number, question: string) => investigate(room, bot, question).lines.join(" ")
  expect(answer(0, "Can we close without lender consent?")).toContain("not ready to close")
  expect(answer(1, "Has the seller delivered the signed schedule?")).toContain("1 open request")
  expect(answer(2, "If Atlas stops ordering, what is at risk?")).toContain("$10,030,000 of $32,410,000")
})

test("receipt alone cannot clear diligence and a blank notebook inherits no deal evidence", () => {
  const room = newRoom("Project Northstar", true)
  const received = changeEvidence(room, { action: "receive", actor: "Deal team", proof: "Exhibit A", at: 1 })
  expect(stateFor(received).rows).toHaveLength(1)
  expect(stateFor(received).report[1].verified).toBe(false)
  const empty = newRoom("Blank")
  expect(investigate(empty, 2, "How much is Atlas worth?").lines.join(" ")).not.toContain("10,030,000")
})
