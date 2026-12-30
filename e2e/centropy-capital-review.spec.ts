import { expect, test } from "@playwright/test"

const question = "What have we learned from the last 100 decisions that should fundamentally change how we deploy our next billion dollars?"

test("an owner can review capital decisions without starting Work", async ({ page, request }) => {
  const { TEST_OWNER_EMAIL: email, TEST_OWNER_PASSWORD: password } = process.env
  test.skip(!email || !password, "Requires a disposable authenticated owner")
  test.setTimeout(120_000)
  const path = "/api/centropy/private-equity/ic/learning"
  expect([401,403,404]).toContain((await request.get(path)).status())
  await page.goto("/centropy/login")
  await page.getByLabel("Email", { exact: true }).fill(email!)
  await page.getByLabel("Password", { exact: true }).fill(password!)
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  const shortcut = page.getByRole("button", { name: "Review capital decisions" })
  await expect(shortcut).toBeVisible({ timeout: 40_000 })
  const writes: string[] = []
  page.on("request", r => {
    const url = new URL(r.url())
    if (r.method() === "POST" && /^\/api\/centropy\/(threads|instructions|works|private-equity)(\/|$)/.test(url.pathname))
      writes.push(url.pathname)
  })
  const input = page.locator("#centropy-instruction")
  await input.fill(question)
  const read = page.waitForResponse(r => new URL(r.url()).pathname === path)
  await input.press("Enter")
  const dialog = page.getByRole("dialog", { name: "Capital review" })
  expect((await read).status()).toBe(200)
  await expect(dialog.getByText("Evidence coverage")).toBeVisible()
  expect(await dialog.evaluate(e => e.scrollWidth - e.clientWidth)).toBe(0)
  await dialog.getByRole("button", { name: "Ledger", exact: true }).click()
  await expect(dialog.getByRole("searchbox")).toBeVisible()
  await dialog.getByRole("button", { name: "Replay", exact: true }).click()
  await expect(dialog.getByText("Historical forecast replay")).toBeVisible()
  const research = dialog.getByRole("region", { name: "Independent research" })
  await research.getByText(/Public markets/).click()
  await expect(research.getByText("0.2552", { exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: "Fund", exact: true }).click()
  await expect(dialog.getByText("Fund resilience")).toBeVisible({ timeout: 30_000 })
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await shortcut.click()
  await expect(dialog.getByText("Evidence coverage")).toBeVisible()
  expect(writes).toEqual([])
})
