import { expect, test } from "@playwright/test"

test.use({ trace: "off", screenshot: "off", video: "off" })

test("a participant keeps the same private invitation editor until consent ends", async ({ page, baseURL }) => {
  test.skip(!process.env.CENTROPY_W4_WORK_ID, "Run with FINNOR_W4_EDITOR=1 in the native W4 journey")
  test.setTimeout(120_000)
  expect(process.env.CENTROPY_DISPOSABLE_E2E).toBe("1")
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1")
  const workId = process.env.CENTROPY_W4_WORK_ID!
  const response = (operation: string) => page.waitForResponse(r =>
    new URL(r.url()).pathname === "/api/centropy/" + operation, { timeout: 30_000 })
  let reports = 0
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/centropy/demand-to-business/report") reports++
  })
  await page.goto("/centropy/login")
  await page.getByLabel("Email").fill(process.env.TEST_PARTICIPANT_EMAIL!)
  await page.getByLabel("Password", { exact: true }).fill(process.env.TEST_PARTICIPANT_PASSWORD!)
  const identity = response("me")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  expect((await (await identity).json()).role).toBe("participant")
  await page.goto("/centropy/workforce?workId=" + workId)
  await page.getByText("Business invitations", { exact: true }).click()
  const panel = page.getByTestId("w4-growth-panel")
  await expect(panel).toHaveAttribute("data-w4-context", workId)
  const invitation = panel.getByLabel("Your own purpose-bound invitation")
  const target = invitation.locator("option").filter({ hasText: "Operating programme: independent observer, consented" })
  await expect(target).toHaveCount(1)
  const protocol = (await target.getAttribute("value"))!
  const progress = response("demand-to-business/protocol-progress")
  await invitation.selectOption(protocol)
  expect((await progress).status()).toBe(200)
  const form = panel.getByRole("form", { name: "Record exact business evidence" })
  const mode = form.getByLabel("What do you want to record?")
  const revision = form.getByLabel("New original market revision")
  const reason = form.getByLabel("What changed?")
  const edit = async () => {
    await mode.selectOption("market-change")
    // Required by the browser, rejected by the canonical trimmed revision schema.
    await revision.fill("   ")
    await reason.fill("Synthetic private edit\n".repeat(36))
    await revision.focus()
    return form.evaluateHandle(element => {
      const field = element.querySelector("textarea")!
      const focus = element.querySelector("input")!
      field.scrollTop = 50
      const top = field.scrollTop, pageY = window.scrollY, value = field.value, original = focus.value
      return () => ({
        mounted: element.isConnected && field.isConnected,
        unchanged: field.isConnected && focus.isConnected && value.length > 0 && field.value === value
          && original.length > 0 && original === focus.value,
        focused: document.activeElement === focus,
        scrolled: top > 0 && field.scrollTop === top && window.scrollY === pageY,
      })
    })
  }
  const kept = { mounted: true, unchanged: true, focused: true, scrolled: true }
  let snapshot = await edit()
  expect(await snapshot.evaluate(check => check())).toEqual(kept)
  await expect.soft(form.getByText(/Private draft/)).toBeVisible({ timeout: 1000 })
  const editedAt = Date.now()
  do {
    const poll = await response("demand-to-business/protocol-progress")
    expect(poll.status()).toBe(200)
    await poll.finished()
  } while (Date.now() - editedAt < 5000)
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  const polled = await snapshot.evaluate(check => check())
  expect.soft(polled, "same editor after revalidation").toEqual(kept)
  expect(reports).toBe(0)
  await expect(invitation).toHaveValue(protocol)
  await expect(panel.getByText(/^Recorded\./)).toHaveCount(0)
  // Still exercise the mutation independently when diagnosing a poll failure.
  if (!polled.mounted) snapshot = await edit()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const report = "**/api/centropy/demand-to-business/report"
  await page.route(report, async route => { await held; await route.continue() }, { times: 1 })
  const pending = page.waitForRequest(report)
  const rejected = response("demand-to-business/report")
  await revision.press("Enter")
  await pending
  try {
    expect.soft(await snapshot.evaluate(check => check()), "same editor while pending").toEqual(kept)
    await expect.soft(form).toHaveAttribute("aria-busy", "true", { timeout: 2000 })
    await expect.soft(panel.getByText(/^Pending/)).toBeVisible({ timeout: 1000 })
    await expect(panel.getByText(/^Recorded\./)).toHaveCount(0)
  } finally { release() }
  expect((await rejected).status()).toBe(400)
  await expect(panel.getByRole("status").filter({ hasText: "No completion is assumed" })).toBeVisible()
  expect((await response("demand-to-business/protocol-progress")).status()).toBe(200)
  await expect(invitation).toHaveValue(protocol)
  expect.soft(await snapshot.evaluate(check => check()), "same editor after rejection").toEqual(kept)
  await expect.soft(mode).toHaveValue("market-change", { timeout: 2000 })
  await expect.soft(form).toHaveAttribute("aria-busy", "false", { timeout: 2000 })
  await expect(panel.getByText(/^Recorded\./)).toHaveCount(0)
  expect(reports).toBe(1)
  const revoked = response("demand-to-business/consent")
  await panel.getByRole("button", { name: "Revoke future consent", exact: false }).click()
  expect((await (await revoked).json()).status).toBe("REVOKED")
  await expect(panel.getByText(/^Recorded\./)).toBeVisible()
  await expect(form).toHaveCount(0)
  await expect(panel.locator("[data-w4-protocol-id]")).toHaveCount(0)
  await expect(panel.getByText(/Original authored reports:/)).toHaveCount(0)
  await expect(target).toHaveCount(0)
  expect(reports).toBe(1)
})

test("recorded buyer declines and refunds cannot be submitted again unchanged", async ({ page, baseURL }) => {
  test.skip(!process.env.CENTROPY_W4_WORK_ID, "Run with FINNOR_W4_EDITOR=1 in the native W4 journey")
  expect(process.env.CENTROPY_DISPOSABLE_E2E).toBe("1")
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1")
  const response = (operation: string) => page.waitForResponse(r =>
    new URL(r.url()).pathname === "/api/centropy/" + operation)
  let reports = 0
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/centropy/demand-to-business/report") reports++
  })
  await page.goto("/centropy/login")
  await page.getByLabel("Email").fill(process.env.TEST_W4_BUYER_EMAIL!)
  await page.getByLabel("Password", { exact: true }).fill(process.env.TEST_W4_BUYER_PASSWORD!)
  const identity = response("me")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  expect((await (await identity).json()).role).toBe("participant")
  await page.goto("/centropy/workforce?workId=" + process.env.CENTROPY_W4_WORK_ID!)
  const inbox = response("demand-to-business/inbox")
  await page.getByText("Business invitations", { exact: true }).click()
  const panel = page.getByTestId("w4-growth-panel")
  const invitation = panel.getByLabel("Your own purpose-bound invitation")
  const { protocols } = await (await inbox).json() as { protocols: { id: string; role: string; status: string; permittedKinds: string[] }[] }
  const buyer = protocols.filter(p => p.role === "BUYER" && p.status === "CONSENTED")
  const responseProtocols = buyer.filter(p => p.permittedKinds.includes("RESPONSE"))
  const refundProtocols = buyer.filter(p => p.permittedKinds.includes("REFUND"))
  expect(responseProtocols).toHaveLength(1)
  expect(refundProtocols).toHaveLength(1)
  await invitation.selectOption(responseProtocols[0]!.id)
  const form = panel.getByRole("form", { name: "Record exact business evidence" })
  await form.getByLabel("What do you want to record?").selectOption("response")
  const answer = form.getByLabel("Your response")
  await answer.selectOption("DECLINED")
  const decline = response("demand-to-business/report")
  const submitButton = form.locator('button[type="submit"]')
  await submitButton.click()
  expect((await decline).ok()).toBe(true)
  await expect(panel.getByText(/^Recorded\./)).toBeVisible()
  await expect(form).toHaveAttribute("aria-busy", "false")
  const afterDecline = response("demand-to-business/protocol-progress")
  await submitButton.evaluate((button: HTMLButtonElement) => button.click())
  expect((await afterDecline).ok()).toBe(true)
  expect.soft(reports, "an unchanged decline must not produce another response").toBe(1)
  await expect.soft(submitButton).toBeDisabled({ timeout: 2000 })
  await invitation.selectOption(refundProtocols[0]!.id)
  await form.getByLabel("What do you want to record?").selectOption("request-refund")
  const amount = form.getByLabel("Amount in minor USD units")
  await amount.fill("1")
  const submit = form.getByRole("button", { name: "Request a refund" })
  const recorded = response("demand-to-business/report")
  await submit.click()
  expect((await recorded).ok()).toBe(true)
  await expect(panel.getByText(/^Recorded\./)).toBeVisible()
  await expect(form).toHaveAttribute("aria-busy", "false")
  const progress = response("demand-to-business/protocol-progress")
  await submitButton.evaluate((button: HTMLButtonElement) => button.click())
  expect((await progress).ok()).toBe(true)
  await expect(form.getByLabel("What do you want to record?")).toHaveValue("")
  await expect(submitButton).toBeDisabled()
  await form.getByLabel("What do you want to record?").selectOption("request-refund")
  await expect(amount).toHaveValue("")
  await expect(submitButton).toBeDisabled()
  expect(reports).toBe(2)
})
