import { createHash } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"

test.afterEach(async ({ page }, info) => {
  const screenshot = await page.screenshot({ path: info.outputPath("boundary.png"), fullPage: true, animations: "disabled" })
  const path = info.outputPath("boundary.proof.json")
  await writeFile(path, JSON.stringify({ schema: "centropy.e2e-proof/v2", test: info.title, result: info.status,
    baseURL: info.project.use.baseURL, observedURL: page.url(), steps: ["Navigate the specified public or compatibility route", "Assert public labels, fail-closed workspace boundary, or exact preserved context", "Capture the resulting page"],
    screenshotSha256: createHash("sha256").update(screenshot).digest("hex"),
    reproduce: "npx playwright test e2e/private-equity-product-contract.spec.ts" }, null, 2))
  await info.attach("public-boundary-proof", { path, contentType: "application/json" })
})

test.describe("Private Equity public and CENTROPY product contract", () => {
  test("Northstar opens without sign-in and answers from fictional deal records", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("link", { name: "Explore Northstar", exact: true }).click()
    await expect(page).toHaveURL(/\/northstar$/)
    const composer = page.getByRole("textbox", { name: "Ask Centropy", exact: true })
    await composer.fill("what all can you do?")
    await composer.press("Enter")
    await expect(page.getByRole("navigation", { name: "What Centropy can do" })).toBeVisible()
    for (const [index, name, question, answer] of [
      [0, "Closing", "Can we close without lender consent?", "the reviewer must verify it"],
      [1, "Diligence", "Has the seller delivered the signed schedule?", "1 open request"],
      [2, "Dependencies", "If Atlas stops ordering, what is at risk?", "$10,030,000 of $32,410,000"],
    ] as const) {
      await page.goto("/northstar#bot/" + index)
      const field = page.getByRole("textbox", { name: "Ask " + name, exact: true })
      await field.fill(question)
      await field.press("Enter")
      await expect(page.getByRole("main")).toContainText(answer)
    }
  })

  test("compare software, preserve missing data and verify a matching portfolio total", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("link", { name: "Compare private equity software by workflow" }).click()
    const score = page.locator("#scorecard")
    await score.getByRole("combobox", { name: /Candidate A · Restricted review/ }).selectOption("Fail")
    await expect(score.getByRole("status")).toContainText("Candidate A · Blocked")
    await expect(score.getByRole("status")).toContainText("Candidate B · Trial incomplete")
    await score.getByRole("button", { name: "Clear both trials" }).click()
    await expect(score.getByRole("status")).not.toContainText("Blocked")
    await page.getByRole("link", { name: "Get the portfolio test files" }).click()
    const check = page.locator("#simulator")
    await expect(check.getByRole("status")).toContainText("Offsetting errors")
    await expect(check.getByRole("status")).toContainText("$200,000")
    await check.getByLabel("Dune", { exact: true }).selectOption("Missing")
    await expect(check.getByRole("status")).toContainText("No complete total. Request Dune")
    await expect(check.getByRole("status")).not.toContainText("$12,000,000")
    await check.getByRole("button", { name: "Match all ledgers" }).click()
    await expect(check.getByRole("status")).toContainText("Exact match")
    const url = await page.getByRole("link", { name: "Reviewer answer key" }).getAttribute("href")
    const response = await page.request.get(url!)
    expect(response.headers()["content-type"]).toContain("text/csv")
    expect(response.headers()["x-robots-tag"]).toBe("noindex")
    expect((await response.text()).trim().split("\r\n")).toHaveLength(257)
    expect((await page.request.get("/resources/files/v1/unknown.csv")).status()).toBe(404)
  })

  test("a buyer can compare diligence inputs and test an earnings assumption", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("link", { name: /52-account sample ledger/i }).click()
    const main = page.getByRole("main")
    await expect(main.getByRole("link", { name: /download ledger v1/i })).toHaveAttribute("download", "Juniper-ledger-v1.csv")
    await expect(main.getByRole("link", { name: /download map v2/i })).toHaveAttribute("download", "Juniper-map-v2.csv")
    await main.getByRole("link", { name: /distinguish a vote/i }).click()
    await expect(main.getByRole("table")).toContainText("signing still unauthorized")
    await page.goto("/capabilities")
    await main.getByRole("link", { name: /test an EBITDA add-back/i }).click()
    const check = page.locator("#sensitivity")
    const result = check.getByRole("status")
    await expect(result).toContainText("falls short by $150,000")
    await check.getByRole("button", { name: "Meet the screen exactly" }).click()
    await expect(result).toContainText("matches the $8M screen")
    await check.getByLabel("Eligible setup cost (USD)").fill("200001")
    await expect(check.getByRole("link")).toHaveCount(0)
    await check.getByRole("button", { name: "Reset" }).click()
    await expect(check.getByRole("link")).toHaveAttribute("download", "Elm-scenario.csv")
  })

  test("public product labels its synthetic demonstration honestly", async ({ page }) => {
    await page.goto("/")
    await expect(page.getByText("Private Equity decision + execution infrastructure", { exact: true }).first()).toBeVisible()
    await expect(page.getByText(/synthetic contract walkthrough/i)).toBeVisible()
    await expect(page.getByText(/not live activity/i)).toBeVisible()
    await expect(page.getByText(/no production or investment-performance claim/i)).toBeVisible()
  })

  test("read a committee record and check a revised schedule without granting approval", async ({ page }) => {
    await page.goto("/")
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow$/i)
    await page.getByRole("link", { name: /worked investment committee memo/i }).click()
    const record = page.getByRole("main")
    await expect(record.getByRole("table")).toContainText("Vote pending")
    await record.getByRole("link", { name: /forecast changes after IC approval/i }).click()
    const check = page.locator("#forecast")
    await expect(check.getByRole("status")).toContainText("-10%")
    await check.getByRole("button", { name: /move four units/i }).click()
    await expect(check.getByRole("status")).toContainText("different timing")
    await expect(check.getByRole("status")).toContainText("no approval")
    const scenario = check.getByRole("link", { name: "Download scenario" })
    await expect(scenario).toHaveAttribute("download", "Harbor-scenario.csv")
    const quarter = check.getByRole("textbox", { name: "Scenario Q1 units" })
    await quarter.fill("-1")
    await expect(quarter).toHaveAttribute("aria-invalid", "true")
    await expect(scenario).toHaveCount(0)
    await check.getByRole("button", { name: "Reset to v8" }).click()
    await expect(check.getByRole("status")).toContainText("-10%")
  })

  test("sample deal keeps analysis readable and links to the supporting document", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.goto("/")
    const deal = page.getByRole("region", { name: "Interactive sample deal" })
    const chart = deal.getByRole("button", { name: "Expand analysis" })
    const question = deal.getByText(/how has northstar/i)
    const output = deal.getByRole("group", { name: "Financial metric" })
    const [bubble, controls] = await Promise.all([question.boundingBox(), output.boundingBox()])
    expect(
      bubble && controls && (bubble.x + bubble.width < controls.x || bubble.y + bubble.height < controls.y),
    ).toBeTruthy()
    await output.getByRole("button", { name: "EBITDA" }).click()
    await expect(deal.getByText("$9.6M", { exact: true }).first()).toBeVisible()
    await expect(deal.getByText("+20.0% YoY").first()).toBeVisible()
    await deal.getByRole("button", { name: "Dark preview" }).click()
    await chart.click()
    const analysis = page.getByRole("dialog", { name: "Revenue analysis" })
    await expect(analysis).toBeVisible()
    await expect(analysis.getByRole("button", { name: "EBITDA" })).toHaveAttribute("aria-pressed", "true")
    await analysis.getByRole("button", { name: "Revenue bridge.pdf" }).click()
    const source = page.getByRole("dialog", { name: "Revenue bridge.pdf" })
    await expect(source.getByText(/Customer bridge · Page 4/)).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(source).toBeHidden()
    await expect(analysis).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(chart).toBeFocused()
    await deal.getByRole("combobox").selectOption({ label: "Closing readiness" })
    await deal.getByRole("button", { name: "Who owns the open items?" }).click()
    await expect(deal.getByRole("status")).toContainText(/signed consent/)
    expect(errors).toEqual([])
  })

  test("the demo request stays on Finnor and preserves details on retry", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("link", { name: "Book a demo" }).first().click()
    await expect(page).toHaveURL(/\/book-a-demo$/)
    const form = page.getByRole("form", { name: "Request a Centropy demo" })
    let working = false
    await page.route("**/api/contact", async route => {
      await route.fulfill({ status: working ? 200 : 503, json: { success: working } })
    })
    await form.getByLabel("First name").fill("Test")
    await form.getByLabel("Last name").fill("Analyst")
    await form.getByLabel("Work email").fill("analyst@example.com")
    await form.getByLabel("Job title").fill("Principal")
    await form.getByLabel("Company name").fill("Fictional Capital")
    await form.getByRole("button").click()
    await expect(form.getByRole("alert")).toBeVisible()
    await expect(form.getByLabel("Company name")).toHaveValue("Fictional Capital")
    working = true
    await form.getByRole("button").click()
    await expect(page.getByRole("heading", { name: "We received your request." })).toBeVisible()
  })

  test("product tour keeps the committee decision separate from the draft", async ({ page }) => {
    await page.goto("/")
    await page.emulateMedia({ reducedMotion: "reduce" })
    const trigger = page.getByRole("button", { name: /Watch the tour/ })
    await trigger.click()
    const tour = page.getByRole("dialog", { name: /Project Northstar/ })
    const next = tour.getByRole("button", { name: "Next chapter" })
    await expect(tour.getByRole("button", { name: "Play", exact: true })).toBeVisible()
    await next.click()
    await expect(tour.getByText(/3 percentage points/)).toBeVisible()
    await tour.getByRole("button", { name: "Inspect Sales ledger at 35%" }).click()
    const evidence = page.getByRole("dialog", { name: "Northstar sources" })
    await expect(evidence.getByText(/Finance has not provided/)).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(evidence).toBeHidden()
    await expect(tour).toBeVisible()
    await next.click()
    const sensitivity = tour.getByRole("slider", { name: "Drop in Atlas orders" })
    await sensitivity.fill("37")
    await expect(sensitivity).toHaveAttribute("aria-valuetext", /3,711,100/)
    await next.click()
    await expect(tour.getByText(/Project Northstar · Draft/)).toBeVisible()
    await expect(tour.getByText(/2 of 4 checks complete/)).toBeVisible()
    await expect(tour.getByText(/Committee vote pending/)).toBeVisible()
    await expect(tour.getByRole("button", { name: "$3,711,100" })).toBeVisible()
    await expect(tour.getByRole("link", { name: "Download memo" })).toHaveAttribute("download", "Project-Northstar-draft.txt")
    await expect(tour.getByRole("link", { name: "Book a demo" })).toHaveAttribute("href", "/book-a-demo")
    await page.emulateMedia({ reducedMotion: "no-preference" })
    await page.keyboard.press("Escape")
    await expect(trigger).toBeFocused()
    await page.getByRole("button", { name: /^Diligence Follow/ }).click()
    await expect(page.getByText(/Ask the finance team/)).toBeVisible()
    await page.getByRole("button", { name: "Pause motion" }).click()
    await expect(page.getByRole("button", { name: "Resume motion" })).toBeVisible()
  })

  test("public navigation opens the calculator and invalid values suppress totals", async ({ page }) => {
    await page.goto("/")
    const menu = page.getByRole("button", { name: "Open navigation" })
    if (await menu.isVisible()) await menu.click()
    const nav = page.getByRole("navigation", { name: "Primary navigation" })
    const resources = nav.getByRole("button", { name: "Resources" })
    await resources.click()
    await expect(resources).toHaveAttribute("aria-expanded", "true")
    await resources.click()
    await expect(resources).toHaveAttribute("aria-expanded", "false")
    await resources.click()
    await nav.getByRole("link", { name: "Handoff calculator" }).click()
    const cases = page.getByRole("spinbutton", { name: /Evidence checks .* Cases/ })
    await cases.fill("-1")
    await expect(cases).toHaveAttribute("aria-invalid", "true")
    await expect(page.getByText("Total case hours", { exact: true })).toBeHidden()
    await page.getByRole("button", { name: "Restore example" }).click()
    await expect(page.getByText("13.33 h", { exact: true })).toBeVisible()
    await cases.fill("0")
    await expect(page.getByText("10.33 h", { exact: true })).toBeVisible()
  })

  test("public deal example follows the selected question through to the record", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("link", { name: /Bring open questions/ }).click()
    await expect(page.getByRole("combobox")).toHaveValue("2")
    await page.getByRole("button", { name: "Has the committee voted?" }).click()
    await expect(page.getByRole("status")).toContainText("No vote")
    await page.getByRole("button", { name: "Final approval" }).click()
    await expect(page.getByText("Decision · Not recorded")).toBeVisible()
  })

  test("public resource tools support local filtering and clearing review progress", async ({ page }) => {
    await page.goto("/resources/operating-glossary")
    await page.getByRole("searchbox").fill("underwriting lineage")
    await expect(page.getByRole("heading", { name: "Underwriting lineage" })).toBeVisible()
    await page.getByRole("searchbox").fill("nothing-to-see")
    await page.getByRole("button", { name: "Clear search" }).click()
    await expect(page.getByRole("heading", { name: "Company Brain" })).toBeVisible()
    await page.goto("/resources/deployment-readiness-checklist")
    await page.getByRole("checkbox", { name: /Choose the workflow/ }).check()
    await expect(page.getByRole("status")).toHaveText("1 of 8 reviewed")
    await page.getByRole("button", { name: "Reset" }).click()
    await expect(page.getByRole("status")).toHaveText("0 of 8 reviewed")
  })

  test("public product questions work without submitting or booking anything", async ({ page }) => {
    const requests: string[] = []
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("/api/ai-concierge"))
        requests.push(request.url())
    })
    await page.goto("/")
    await page.getByRole("button", { name: "Ask Centropy" }).click()
    const chat = page.getByRole("dialog", { name: "Ask Centropy" })
    await chat.getByRole("button", { name: "What gets configured?" }).click()
    await expect(chat.getByRole("log")).toContainText(
      /Your firm chooses the sources, the people allowed to see them, and the [a-z]+ that need approval\./i,
    )
    await chat.getByRole("button", { name: "Check my fit" }).click()
    await expect(chat.getByRole("log")).toContainText(/Where does your team get stuck/)
    await chat.getByRole("button", { name: "Close", exact: true }).click()
    await expect(chat).toBeHidden()
    expect(requests).toEqual([])
  })

  for (const path of ["/centropy", "/centropy/world", "/centropy/deals", "/centropy/work", "/centropy/agents"]) {
    test(`${path} keeps investment context private while signed out`, async ({ page }) => {
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.goto(path)
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/i)
      await expect(page.getByRole("heading", { name: "Sign in to Centropy", level: 1, exact: true })).toBeVisible()
      await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible()
      await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/centropy/login")
      await expect(page.getByRole("navigation", { name: "Workspace", exact: true, includeHidden: true })).toHaveCount(0)
      await expect(page.locator(".ct-app, #centropy-instruction, #ct-workspace-canvas")).toHaveCount(0)
      await expect(page.getByRole("navigation", { name: "Private Equity operating surfaces" })).toHaveCount(0)
      await expect(page.getByText("Project Northstar", { exact: true })).toHaveCount(0)
      expect(errors).toEqual([])
    })
  }
  for (const source of ["/customers", "/schedule", "/money", "/centropy/customers", "/centropy/schedule", "/centropy/money"]) {
    test(`${source} redirects into WORLD`, async ({ page }) => {
      await page.goto(source)
      await expect(page).toHaveURL(/\/centropy\/world$/)
    })
  }
  for (const source of ["bridge", "classic", "next", "showtime", "stage"]) {
    test(`retired ${source} redirects into CENTROPY`, async ({ page }) => {
      await page.goto(`/centropy/${source}`)
      await expect(page).toHaveURL(/\/centropy$/)
    })
  }
  test("an old Deal section preserves its exact institutional root", async ({ page }) => {
    const id = "90000000-0000-4000-8000-000000000001"
    await page.goto(`/centropy/deals/${id}/underwriting`)
    await expect(page).toHaveURL(/\/centropy\/world\?root=/)
    expect(JSON.parse(new URL(page.url()).searchParams.get("root")!)).toEqual({ entityType: "pe_deal", entityId: id })
  })
})
