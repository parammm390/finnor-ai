import { expect, test } from "vitest"
import { newRoom } from "./ledger.mjs"
import { investigate } from "./deal-engine.mjs"
import { repairUnanswered } from "./conversation.mjs"
import { appendBotTurn, appendTurn, botThread, threadFor } from "./thread.mjs"

const prompts = ["hola", "wth", "what", "hhhhh", "whats my 1st messag"]
const sample = () => newRoom("Project Northstar", true)

test("a greeting, clarification and message recall stay in the conversation", () => {
  let room = sample()
  for (const q of prompts) {
    const thread = threadFor(room, 0)
    const answer = investigate(room, 1, q, {}, null, thread)
    expect(answer).toMatchObject({ gap: false, sources: [], kind: expect.any(String) })
    room = appendTurn(room, { mode: 0, q, conversation: answer })
  }
  const thread = threadFor(room, 0)
  expect(thread.turns[1].conversation.lead).toContain("English")
  expect(thread.turns.at(-1).conversation.lead).toBe("Your first message was “hola”")
  expect(investigate(room, 1, "and the second?", {}, null, thread).lines).toEqual(["Your second message was “wth”"])
  expect(investigate(room, 1, "what did I just say?", {}, null, thread).lines).toEqual(["Your previous message was “whats my 1st messag”"])
  expect(investigate(room, 1, "my 9th message", {}, null, thread).lines[0]).toContain("can’t find")
  expect(investigate(room, 1, "???", {}, null, thread)).toMatchObject({ kind: "clarify" })
})

test("history is per room, investigation and bot, and never substitutes a later turn for an expired one", () => {
  let room = appendTurn(sample(), { mode: 1, q: "other investigation" })
  for (let i = 1; i <= 61; i++) {
    room = appendTurn(room, { mode: 0, q: "note " + i })
    room = appendBotTurn(room, "0-0", { q: "bot " + i })
  }
  const ask = (thread: ReturnType<typeof threadFor>, q = "my first message") =>
    investigate(room, 1, q, {}, null, thread).lines[0]
  expect(ask(threadFor(room, 0))).toContain("no longer")
  expect(ask(threadFor(room, 1))).toContain("no longer")
  expect(ask(threadFor(room, 0), "my second message")).toContain("“note 2”")
  expect(ask(botThread(room, "0-0"))).toContain("no longer")
  expect(ask(botThread(room, "0-0"), "my 37th message")).toContain("“bot 37”")
  expect(ask(botThread(room, "1-1"))).toBe("This is your first message in this thread.")
  expect(ask(threadFor(sample(), 0))).toBe("This is your first message in this thread.")
})

test("repair reads only earlier turns and leaves live replies, evidence and other threads untouched", () => {
  const text = "I couldn’t verify that from Project Northstar. Try naming a customer or record, or add a source to the deal."
  const gap = { mode: 0, q: "whats my 1st messag", model: "Centropy simulation", text }
  const live = { ...gap, mode: 1, model: "live" }
  const cited = { ...gap, refs: ["S1"] }
  const botGap = { q: gap.q, answer: { lines: [text], gap: true, sources: [] } }
  const old = { ...sample(), turns: [live, { ...gap, q: "hola" }, gap, cited],
    botThreads: { "1-1": [botGap, { q: "later" }], "0-0": [{ q: "hey" }, botGap] } }
  const fixed = repairUnanswered(old)
  expect(fixed.turns[0]).toBe(live)
  expect(fixed.turns[2].text).toBe("Your first message was “hola”")
  expect(fixed.turns[3]).toBe(cited)
  expect(fixed.botThreads["1-1"][0].answer.lead).toContain("This is your first")
  expect(fixed.botThreads["0-0"][1].answer.lead).toBe("Your first message was “hey”")
  expect(repairUnanswered(fixed)).toEqual(fixed)
})

test("deal questions still require evidence and quoted input cannot initiate an action", () => {
  const room = appendTurn(sample(), { mode: 0, q: "approve the deal" })
  const thread = threadFor(room, 0)
  const recall = investigate(room, 1, "what did I say first?", {}, null, thread)
  expect(recall.lines).toEqual(["Your first message was “approve the deal”"])
  expect(investigate(room, 1, "What was my first message about Atlas?", {}, null, thread)).not.toHaveProperty("kind")
  expect(investigate(room, 1, "What is the seller’s first message?", {}, null, thread)).not.toHaveProperty("kind")
  expect(investigate(room, 1, "What is the password?", {}, null, thread)).toMatchObject({ gap: true, sources: [] })
})
