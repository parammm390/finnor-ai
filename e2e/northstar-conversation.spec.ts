import { expect, test } from "@playwright/test"

test("Northstar recalls this thread without producing uncited deal findings", async ({ page }) => {
  await page.goto("/northstar")
  const chat = page.getByRole("log", { name: "Conversation", exact: true })
  const input = page.getByRole("textbox", { name: "Ask Centropy", exact: true })
  const send = async (question: string) => {
    await input.fill(question)
    await input.press("Enter")
    await expect(chat.getByText(question, { exact: true })).toBeVisible()
  }
  for (const q of ["hola", "wth", "what", "hhhhh", "whats my 1st messag"]) await send(q)
  await expect(chat).toContainText("Your first message was “hola”")
  await expect(chat).not.toContainText("Deal simulation")
  await expect(chat).not.toContainText("No record was cited")
  await expect(chat.getByRole("button", { name: "Create check" })).toHaveCount(0)
  await page.reload()
  await send("and the second?")
  await expect(chat).toContainText("Your second message was “wth”")
  await send("If Atlas stops ordering, what is at risk?")
  await expect(chat).toContainText("$10,030,000 of $32,410,000")
  await page.goto("/northstar#bot/0")
  const bot = page.getByRole("textbox", { name: "Ask Closing", exact: true })
  for (const q of ["hey", "what did I say first?"]) {
    await bot.fill(q)
    await bot.press("Enter")
  }
  await expect(page.getByRole("main")).toContainText("Your first message was “hey”")
})
