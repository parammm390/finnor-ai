import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { z } from "zod"

const base = "http://127.0.0.1:4590"
const fixture = process.env.CENTROPY_DESK_FIXTURE
const baseline = process.env.CENTROPY_DESK_BASELINE === "1"
const caseOffset = process.env.CENTROPY_DESK_CASE_OFFSET === "1" ? 1 : 0

const answerKey = z.object({
  applicationRole: z.literal("finnor_app"),
  actors: z.array(z.object({ id: z.uuid(), email: z.string(), role: z.string() })).length(3),
  expected: z.array(z.object({
    workId: z.uuid(), brief: z.string(), actionId: z.uuid(), sourceId: z.uuid(), summary: z.string(),
    status: z.literal("pending"), stepStatus: z.literal("pending"), sequence: z.number(),
    decisions: z.literal(0),
    versions: z.array(z.object({ id: z.uuid(), number: z.number(), content: z.string(), hash: z.string(), asOf: z.string() })).length(2),
  })).length(4),
  drafts: z.array(z.object({
    title: z.string(), workId: z.uuid(), documentId: z.uuid(), versionId: z.uuid(),
    threadId: z.uuid(), activeWorkId: z.uuid(),
  })).length(4),
})

type Action = { task: string; action: string; target: string; avoidable: boolean; elapsedMs: number }
type Finding = { task: string; result: "correct" | "partial" | "failed"; observed: string }

test.use({ channel: process.env.CENTROPY_DESK_CHROME_CHANNEL || undefined, trace: "on" })
test("assigned Work, exact exhibit, current review and saved draft from signed entry", async ({ page, browser, baseURL }, info) => {
  test.skip(!fixture || baseURL !== base, "Requires the loopback EmployeeDesk fixture")
  test.skip(!["desktop-chromium", "mobile-375"].includes(info.project.name), "The study uses desktop and 375px constrained profiles")
  test.setTimeout(180_000)
  const started = Date.now()
  const constrained = info.project.name === "mobile-375"
  if (constrained) await page.emulateMedia({ reducedMotion: "reduce" })
  const key = answerKey.parse(JSON.parse(await readFile(fixture ?? "", "utf8")))
  const caseIndex = (constrained ? 1 : 0) + caseOffset
  const answer = key.expected[caseIndex]
  const draft = key.drafts[caseIndex]
  const [cited, current] = answer.versions
  const [reviewer, participant, other] = key.actors
  const actions: Action[] = []
  const findings: Finding[] = []
  const screenshots: Array<{ label: string; sha256: string; file: string }> = []
  const requestLog: Array<{ path: string; workView: string | null; status: number }> = []
  const canvasReads: Array<{ requested: string | null; returned: string | null }> = []
  const writes: string[] = []
  const errors: string[] = []
  let task = "sign in", failure: string | null = null
  let authorization = ""
  page.on("response", async response => {
    const url = new URL(response.url())
    if (!url.pathname.startsWith("/api/centropy/")) return
    requestLog.push({ path: url.pathname, workView: url.searchParams.get("view"), status: response.status() })
    if (url.pathname === "/api/centropy/me" && response.ok()) authorization = await response.request().headerValue("authorization") ?? ""
    if (response.request().method() === "POST" && url.pathname === "/api/centropy/company-brain/canvas-cut") {
      const read = { requested: response.request().postDataJSON().workId as string | null, returned: null as string | null }
      canvasReads.push(read)
      if (response.ok()) {
        const cut = await response.json().catch(() => null)
        if (cut?.manifest?.selection?.workId === read.requested) read.returned = cut?.sources?.work?.work?.id ?? null
      }
    } else if (response.request().method() !== "GET") writes.push(`${response.request().method()} ${url.pathname}`)
  })
  page.on("pageerror", error => errors.push(error.message))
  if (constrained) {
    await page.route(url => url.pathname.startsWith("/api/centropy/"), async route => {
      // Delay the original timed request. Its status and body come from the actual handler.
      await new Promise(done => setTimeout(done, 400))
      await route.continue()
    })
  }

  function log(action: string, target: string, avoidable = false) {
    actions.push({ task, action, target, avoidable, elapsedMs: Date.now() - started })
  }
  async function activate(target: Locator, name: string, avoidable = false) {
    await expect(target).toBeVisible({ timeout: 20_000 })
    if (constrained) {
      for (let tab = 0; tab < 75 && !await target.evaluate(element => element === document.activeElement); tab += 1) {
        await page.keyboard.press("Tab")
        log("Tab", name)
      }
      await expect(target).toBeFocused()
      await page.keyboard.press("Enter")
      log("Enter", name, avoidable)
    } else {
      await target.click()
      log("Click", name, avoidable)
    }
  }
  async function capture(label: string) {
    const file = `${label}.png`
    const bytes = await page.screenshot({ path: info.outputPath(file), animations: "disabled" })
    screenshots.push({ label, file, sha256: createHash("sha256").update(bytes).digest("hex") })
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    expect(overflow, `${label} fits the browser viewport`).toBeLessThanOrEqual(0)
  }
  async function signIn(target: Page, actor: typeof reviewer) {
    await target.goto("/centropy/login")
    await target.getByLabel("Email").fill(actor.email)
    await target.getByLabel("Password").fill("disposable-employee-desk")
    if (target === page) {
      log("Enter email", "Email")
      log("Enter password", "Password")
      await activate(target.getByRole("button", { name: "Sign in", exact: true }), "Sign in")
    } else await target.getByRole("button", { name: "Sign in", exact: true }).click()
    const name = actor.role === "owner" ? "New investigation" : "Committee assignments"
    await expect(target.getByRole("heading", { name })).toBeVisible({ timeout: 30_000 })
  }
  async function openBrief() {
    const card = baseline ? page.getByRole("article").filter({ hasText: answer.brief })
      : page.getByRole("article", { name: answer.brief })
    await activate(card.getByRole("link", { name: "Open decision brief" }), "Assigned decision brief")
    if (constrained && !baseline) await expect(page.getByRole("status").filter({ hasText: "Loading your decision brief" })).toBeVisible()
    await expect(page.getByRole("heading", { name: answer.brief, exact: true })).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`workId=${answer.workId}`))
  }
  try {
    await signIn(page, reviewer)
    await expect.poll(() => authorization).toMatch(/^Bearer /)
    task = "brief and next action"
    if (baseline) {
      await page.goto("/centropy/desk")
      log("Enter route", "Employee desk address", true)
    } else {
      await activate(page.getByLabel("Account menu"), "Account menu")
      await activate(page.getByRole("link", { name: "Employee desk", exact: true }), "Employee desk")
    }
    await openBrief()
    if (baseline) {
      await expect(page.getByRole("region", { name: "Affected review" })).toContainText(answer.summary)
      await expect(page.getByRole("region", { name: "What you can do" })).toContainText("You can review")
    } else {
      const next = page.getByRole("region", { name: "Next action" })
      await expect(next).toContainText(answer.summary)
      const review = next.getByRole("listitem").filter({ hasText: answer.summary })
      await expect(review.locator(".ct-facts > span")).toHaveText([`Step ${answer.sequence}`, "Awaiting review"])
      await expect(next.getByRole("link", { name: "Open approval review" })).toBeVisible()
      await expect(next.getByRole("heading")).toBeFocused()
    }
    findings.push({ task, result: "correct", observed: `${answer.workId} · ${answer.actionId} · step ${answer.sequence} pending` })
    await capture("brief")

    task = "exact citation"
    if (baseline) {
      await activate(page.getByText("Provenance", { exact: true }), "Provenance disclosure", true)
      await expect(page.getByText(cited.id, { exact: true })).toBeVisible()
      findings.push({ task, result: "partial", observed: "The citation ID is visible. The desk has no link to its exact source content." })
    } else {
      const link = page.getByRole("link", { name: "Open cited version 1 for exhibit 1" })
      await activate(link, "Exact cited source")
      await expect(page).toHaveURL(new RegExp(`sourceId=${answer.sourceId}&versionId=${cited.id}`))
      await expect(page.getByRole("heading", { name: "Exact exhibit version" })).toBeFocused()
      await expect(page.getByRole("region", { name: "Cited version 1", exact: true })).toContainText(cited.content)
      await capture("exact-citation")
      findings.push({ task, result: "correct", observed: `${answer.sourceId} · ${cited.id} · ${cited.content}` })
      await activate(page.getByRole("link", { name: "Back to brief", exact: true }), "Back to brief")
      await expect(link).toBeFocused()
    }

    task = "review the current change"
    if (baseline) {
      await expect(page.getByRole("region", { name: "What changed" })).toContainText(/v1.*v2/)
      await expect(page.getByText(current.id, { exact: true })).toBeVisible()
      findings.push({ task, result: "partial", observed: "Version IDs are visible. The desk has no source contents or source-owner currentness check." })
    } else {
      await activate(page.getByRole("link", { name: "Compare cited version 1 with latest recorded version 2 for exhibit 1" }), "Version comparison")
      await expect(page.getByRole("heading", { name: "Compare exhibit versions" })).toBeFocused()
      await expect(page.getByRole("region", { name: "Cited version 1", exact: true })).toContainText(cited.content)
      await expect(page.getByRole("region", { name: "Current source version 2", exact: true })).toContainText(current.content)
      await expect(page.getByText("Latest source version checked.", { exact: false })).toBeVisible()
      await capture("current-comparison")
      const next = page.getByRole("region", { name: "Next action" })
      await activate(next.getByRole("link", { name: "Open approval review" }), "Exact approval review")
      const effects = page.getByRole("region", { name: "Pending governed effects" })
      await expect(effects.getByText(answer.summary, { exact: true })).toBeFocused({ timeout: 25_000 })
      await expect(effects.getByRole("button", { name: "Confirm", exact: true })).toBeDisabled()
      await expect(effects.getByRole("button", { name: "Reject", exact: true })).toBeEnabled()
      await expect(effects.getByRole("button", { name: "Escalate", exact: true })).toBeEnabled()
      await expect(effects.getByText(/no verified compiled effect/i)).toBeVisible()
      if (constrained) {
        await page.keyboard.press("Tab")
        log("Tab", "Reject control")
        await expect(effects.getByRole("button", { name: "Reject", exact: true })).toBeFocused()
        await page.keyboard.press("Tab")
        log("Tab", "Escalate control")
        await expect(effects.getByRole("button", { name: "Escalate", exact: true })).toBeFocused()
      }
      findings.push({ task, result: "correct", observed: `${current.id} · ${current.content} · Step ${answer.sequence} remains pending` })
      await capture("pending-review")
    }

    task = "resume saved Work and draft"
    if (baseline) {
      await page.goto(`/centropy/investigations/${draft.threadId}`)
      log("Open moderator's prior Investigation", "Investigation address", true)
      await activate(page.getByRole("button", { name: "View result", exact: true }), "Select prior Work result")
      await expect.poll(() => requestLog.some(request =>
        request.path === `/api/centropy/works/${draft.workId}` && request.status === 200)).toBe(true)
      await page.evaluate(({ documentId, versionId }) => {
        const params = new URLSearchParams(location.search)
        params.set("artifactMode", "draft")
        params.set("artifactDocumentId", documentId)
        params.set("artifactVersionId", versionId)
        history.replaceState(null, "", `${location.pathname}?${params}`)
      }, draft)
      log("Restore moderator's prior draft URL", "Draft version address", true)
    } else {
      await activate(page.getByRole("link", { name: "Back to decision brief", exact: true }), "Return to the same decision brief")
      await expect(page.getByRole("heading", { name: answer.brief, exact: true })).toBeVisible()
      await expect(page.getByRole("region", { name: "Next action" }).getByRole("heading")).toBeFocused()
      await activate(page.getByRole("link", { name: new RegExp(`Resume ${draft.title}.*draft v1`) }), "Resume exact Work draft")
    }
    await expect(page.getByRole("heading", { name: "Document structure", exact: true })).toBeVisible({ timeout: 22_000 })
    const exactVersion = page.locator(".ct-artifact__intro")
    await expect(exactVersion).toContainText(draft.versionId)
    await capture("draft-before-reload")
    const logStart = requestLog.length
    const canvasStart = canvasReads.length
    await page.reload()
    log("Reload", "Selected Work and draft")
    await expect(page.getByRole("heading", { name: "Document structure", exact: true })).toBeVisible({ timeout: 22_000 })
    await expect(exactVersion).toContainText(draft.versionId)
    const reopenedWork = baseline ? draft.activeWorkId : draft.workId
    if (baseline) {
      await expect.poll(() => requestLog.slice(logStart).some(request =>
        request.path === `/api/centropy/works/${reopenedWork}` && request.status === 200)).toBe(true)
    } else {
      await expect.poll(() => canvasReads.slice(canvasStart)).toContainEqual({ requested: reopenedWork, returned: reopenedWork })
      expect(canvasReads.slice(canvasStart).some(read => read.requested === draft.activeWorkId)).toBe(false)
    }
    if (!baseline) {
      await expect(page).toHaveURL(new RegExp(`selectedWorkId=${draft.workId}`))
      expect(requestLog.slice(logStart).some(request => request.path === `/api/centropy/works/${draft.activeWorkId}`)).toBe(false)
      await expect(exactVersion.getByRole("link", { name: answer.brief, exact: true })).toHaveAttribute("href", `/centropy/desk/work?workId=${draft.workId}`)
      await expect(exactVersion.getByRole("heading", { name: `${draft.title}.docx`, exact: true })).toBeFocused()
      await expect(page.getByRole("heading", { name: "Organization transformation", exact: true })).toHaveCount(0)
    }
    findings.push({ task, result: baseline ? "partial" : "correct",
      observed: `Draft ${draft.versionId} reopened with Work ${reopenedWork}; expected Work ${draft.workId}` })
    await capture("draft-after-reload")

    if (!baseline) {
      task = "role, pending and rejected selection checks"
      const resumedUrl = new URL(page.url())
      const anotherCase = (caseIndex + 1) % key.expected.length
      const unrelatedDraft = new URL(resumedUrl)
      unrelatedDraft.searchParams.set("artifactDocumentId", key.drafts[anotherCase].documentId)
      unrelatedDraft.searchParams.set("artifactVersionId", key.drafts[anotherCase].versionId)
      await page.goto(unrelatedDraft.href)
      await expect(page.getByRole("heading", { name: "This draft is unavailable in the selected Work" })).toBeVisible()
      await expect(exactVersion).toHaveCount(0)
      resumedUrl.searchParams.set("selectedWorkId", key.expected[anotherCase].workId)
      await page.goto(resumedUrl.href)
      await expect(page.getByRole("heading", { name: "Selected Work is unavailable" })).toBeVisible()
      await expect(exactVersion).toHaveCount(0)
      const compare = new URL("/centropy/desk/work", base)
      compare.search = new URLSearchParams({ workId: answer.workId, sourceId: answer.sourceId,
        versionId: key.expected[(caseIndex + 1) % key.expected.length].versions[1].id, compare: "1" }).toString()
      await page.goto(compare.href)
      await expect(page.getByText("This version is unavailable in the current brief.")).toBeVisible()
      await expect(page.getByText(current.content, { exact: true })).toHaveCount(0)

      const member = await browser.newContext({ baseURL, viewport: page.viewportSize() ?? undefined })
      const foreign = await browser.newContext({ baseURL, viewport: page.viewportSize() ?? undefined })
      try {
        const memberPage = await member.newPage(), foreignPage = await foreign.newPage()
        const brief = `/centropy/desk/work?workId=${answer.workId}`
        await signIn(memberPage, participant)
        await memberPage.getByRole("link", { name: "Employee desk" }).click()
        await expect(memberPage.getByRole("article", { name: answer.brief })).toBeVisible()
        await memberPage.goto(brief)
        await expect(memberPage.getByRole("region", { name: "Next action" })).toContainText("Waiting for the diligence reviewer")
        await expect(memberPage.getByRole("link", { name: "Open approval review" })).toHaveCount(0)
        await memberPage.getByRole("link", { name: "Open cited version 1 for exhibit 1" }).click()
        await expect(memberPage.getByText("Exact source content is unavailable for this brief.")).toBeVisible()
        await signIn(foreignPage, other)
        await foreignPage.getByRole("link", { name: "Employee desk" }).click()
        await expect(foreignPage.getByText("No work assigned")).toBeVisible()
        await foreignPage.goto(brief)
        await expect(foreignPage.getByRole("alert").filter({ hasText: "Work not found or unavailable" })).toHaveText("Work not found or unavailable. You can refresh the brief.")
        await expect(foreignPage.getByText(answer.brief, { exact: true })).toHaveCount(0)
      } finally {
        await member.close()
        await foreign.close()
      }
      const fresh = await page.request.get("http://127.0.0.1:4591/__fixture/oracle")
      expect(await fresh.json()).toEqual(key.expected)
      expect(writes.filter(path => /POST .*\/actions\//.test(path))).toEqual([])
      findings.push({ task, result: "correct", observed: "Same-tenant foreign Work denied; participant waiting; mismatched version, unrelated draft and foreign Work selection rejected; no decision recorded." })
    }
  } catch (cause) {
    failure = cause instanceof Error ? cause.message : String(cause)
    findings.push({ task, result: "failed", observed: failure })
    throw cause
  } finally {
    const path = info.outputPath("transcript.json")
    await writeFile(path, JSON.stringify({
      evidenceKind: "scripted browser replay", humanActiveMinutes: null, cut: baseline ? "baseline" : "candidate",
      browserVersion: browser.version(), project: info.project.name, viewport: page.viewportSize(),
      input: { answer, draft, databaseRole: key.applicationRole },
      actions, findings, screenshots, requestLog, canvasReads, writes, errors, failure,
      reproduction: "Use the loopback employee desk fixture and run this spec in desktop-chromium and mobile-375 with trace on.",
    }, null, 2) + "\n")
    await info.attach("transcript", { path, contentType: "application/json" })
  }
})

test("signed investment review distinguishes source changes and private assumptions without granting approval", async ({ page, baseURL }, info) => {
  test.skip(!fixture || baseURL !== base || baseline, "Requires the loopback EmployeeDesk fixture")
  test.skip(!["desktop-chromium", "mobile-375"].includes(info.project.name), "Check both Desk layouts")
  test.setTimeout(180_000)
  const key = answerKey.parse(JSON.parse(await readFile(fixture ?? "", "utf8")))
  const work = key.expected[0]
  const final = await page.request.get("http://127.0.0.1:4591/__fixture/oracle")
  const before = await final.json()
  await page.goto("/centropy/login")
  await page.getByLabel("Email").fill(key.actors[0].email)
  await page.getByLabel("Password").fill("disposable-employee-desk")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(page.getByRole("heading", { name: "New investigation" })).toBeVisible({ timeout: 60_000 })
  await page.goto("/centropy/desk/work?workId=" + work.workId)
  const analysis = page.getByRole("region", { name: "Investment analysis" })
  await analysis.getByRole("button", { name: /Investment analysis/ }).click({timeout: 45_000})
  await analysis.getByRole("button", { name: "Run analysis" }).click()
  const result = analysis.getByRole("region", { name: "Investment findings" })
  await expect(result).toContainText("Insufficient evidence")
  await expect(result).toContainText("$10,000,000 → $9,000,000")
  await result.getByText("Sources, calculations and limits").click()
  await expect(result).toContainText(work.versions[1].hash)
  await analysis.getByLabel("Use current Work exhibits").uncheck()
  await expect(result).toBeHidden()
  await analysis.getByLabel("Fiscal year end").fill("2017-12-31")
  await analysis.getByLabel("Operating cash flow").fill("-3")
  await analysis.getByLabel("Net income").fill("9")
  await analysis.getByLabel("Current assets").fill("10")
  await analysis.getByLabel("Current liabilities").fill("50")
  await analysis.getByRole("button", { name: "Run analysis" }).click()
  await expect(result).toContainText("Investigate")
  await expect(result).toContainText("$12")
  await expect(result).toContainText("−$40")
  await expect(result).not.toContainText(work.versions[1].hash)
  await result.getByText("Five competing explanations").click()
  await expect(result).toContainText("Misstatement test")
  await expect(result).toContainText("Other use of capital")
  await analysis.getByLabel("Model entry terms", { exact: false }).check()
  await analysis.getByLabel("Price an investigation").check()
  const fields = {
    salesA: "80", salesB: "20", retentionA: "10000", retentionB: "10000", priceBps: "0",
    priceResponseBps: "0", newSales: "0", grossMarginBps: "5000", fixedCosts: "30", workingCapitalBps: "1000",
    capex: "3", taxBps: "0", ask: "150", opening: "10", minCash: "5", debt: "60", interestBps: "1000",
    maturityYear: "2", maxLeverage: "4", refinanceMultiple: "3", exitMultiple: "8", alternativeBps: "0",
    failureRecoveryBps: "0", budget: "2", weightBps: "3000", startYear: "1", churnBps: "0", competitionBps: "0",
    spreadBps: "0", claim: "25", exitCut: "0", question: "Check the legal release", cost: "1", normal: "0", stressed: "10000",
  }
  for (const [name, value] of Object.entries(fields)) await analysis.locator('input[name="' + name + '"]').fill(value)
  await analysis.getByRole("button", { name: "Run analysis" }).click()
  await expect(result).toContainText("Year 1 liquidity")
  await expect(result).toContainText("$29 net")
  await result.locator("summary").filter({hasText: /Base ·/}).click()
  await expect(result).toContainText("Exit equity $143")
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
  await result.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath("investment.png"), animations: "disabled" })
  await analysis.getByLabel("Entry enterprise value").fill("155")
  await expect(result).toBeHidden()
  expect(await (await page.request.get("http://127.0.0.1:4591/__fixture/oracle")).json()).toEqual(before)
})
