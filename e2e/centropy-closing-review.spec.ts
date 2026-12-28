import { execFileSync } from "node:child_process"
import { expect, test } from "@playwright/test"

const api = "/api/centropy/"
const deal = "90000000-0000-4000-8000-000000000001"

// Runs on the signed P9 fixture. No intercepted requests or synthetic replies.
test("from an empty workspace to two files from one saved decision", async ({ page, baseURL }, info) => {
  test.setTimeout(300_000)
  test.skip(process.env.CENTROPY_DISPOSABLE_E2E !== "1" || !baseURL ||
    !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname), "Disposable P9 stack only")
  const started = performance.now()
  const times: Record<string, number> = {}
  const posts: string[] = []
  const traces: URL[] = []
  const threadReads: string[] = []
  const firstOpen = { threadReads: 0, streams: 0 }
  const failures: { path: string; status: number }[] = []
  const record = (step: string) => { times[step] = Math.round(performance.now() - started) }
  page.on("request", request => {
    const path = new URL(request.url()).pathname
    if (request.method() === "POST" && path.startsWith(api)) posts.push(path)
    if (request.method() === "GET" && path.startsWith(api + "threads/")) threadReads.push(path)
    if (path === api + "stream") traces.push(new URL(request.url()))
  })
  page.on("response", response => {
    const path = new URL(response.url()).pathname
    if (path.startsWith(api) && response.status() >= 400) failures.push({ path, status: response.status() })
  })
  try {
    await page.goto("/centropy/login")
    await page.getByLabel("Email").fill(process.env.TEST_OWNER_EMAIL!)
    await page.getByLabel("Password", { exact: true }).fill(process.env.TEST_OWNER_PASSWORD!)
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    const starter = page.getByRole("button", { name: "Check closing readiness", exact: true })
    await expect(starter).toBeVisible({ timeout: 45_000 })
    record("home")
    const lookup = page.waitForRequest(request => new URL(request.url()).pathname === api + "company-brain/roots")
    await starter.click()
    const picker = page.getByRole("dialog", { name: "Choose a deal" })
    await expect(picker).toBeVisible()
    expect((await lookup).postDataJSON()).toMatchObject({ entityType: "pe_deal" })
    await picker.getByRole("button", { name: /Atlas Software acquisition/i }).click({ timeout: 45_000 })
    await expect(picker).toHaveCount(0)
    const draft = page.getByRole("textbox", { name: "Message Centropy" })
    await expect(draft).toHaveValue("What is the closing readiness for this deal?")
    await expect(page.locator(".ct-composer__context")).toContainText("Atlas Software acquisition")
    expect(posts).not.toContain(api + "actions")
    expect(posts.filter(path => path === api + "company-brain/roots")).toHaveLength(1)
    record("selected")
    const submitted = page.waitForResponse(r => new URL(r.url()).pathname === api + "actions" &&
      r.request().method() === "POST", { timeout: 85_000 })
    await draft.press("Enter")
    const response = await submitted
    expect(response.status()).toBe(201)
    const result = await response.json()
    expect(result.query.request).toMatchObject({ dealId: deal, intent: "closing_readiness" })
    expect(result.planned).toEqual([])
    const turn = page.locator(".ct-turn[data-role=assistant]").last()
    await expect(turn).toContainText("Not ready to close", { timeout: 45_000 })
    await expect(turn).toContainText("31%")
    await expect(turn).toContainText("Require signed renewal")
    record("decision")
    await turn.getByRole("button", { name: "Get memo and deck" }).click()
    for (const [format, path] of [["memo", "word/document.xml"], ["deck", "ppt/slides/slide*.xml"]]) {
      const button = turn.getByRole("button", { name: "Download " + format })
      await expect(button).toBeEnabled()
      const [file] = await Promise.all([page.waitForEvent("download", { timeout: 45_000 }), button.click()])
      const filePath = info.outputPath("closing-" + format + (format === "memo" ? ".docx" : ".pptx"))
      await file.saveAs(filePath)
      const xml = execFileSync("unzip", ["-p", filePath, path], { encoding: "utf8", maxBuffer: 10_000_000 })
      for (const fact of [deal, result.query.metadata.queryId, "31%", "Not ready to close", "Top-customer renewal", "Require signed renewal"])
        expect(xml.includes(fact), fact).toBe(true)
      await info.attach(file.suggestedFilename(), { path: filePath })
      record(format)
    }
    const trace = traces.filter(url => url.searchParams.get("instructionId") === result.instructionId)
    firstOpen.streams = trace.length
    firstOpen.threadReads = threadReads.filter(path => path === api + "threads/" + result.threadId).length
    expect(firstOpen).toEqual({ threadReads: 1, streams: 1 })
    expect(trace.some(url => url.searchParams.has("awaitIntake"))).toBe(false)
    const thread = page.waitForResponse(r => new URL(r.url()).pathname === api + "threads/" + result.threadId && r.ok())
    await page.reload()
    await expect(turn).toContainText("31%", { timeout: 45_000 })
    expect((await (await thread).json()).messages.at(-1).closingSnapshot.evidence.execution.id).toBe(result.query.metadata.queryId)
    expect(posts.filter(path => path === api + "actions")).toHaveLength(1)
    expect(posts).not.toContain(api + "capabilities/runs")
    record("reopened")
    expect(failures).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await turn.getByRole("button", { name: "Check for changes" }).click()
    await expect(draft).toHaveValue("Recheck closing readiness.")
    const recheck = page.waitForResponse(r => new URL(r.url()).pathname === api + "actions" &&
      r.request().method() === "POST", { timeout: 85_000 })
    await draft.press("Enter")
    const fresh = await (await recheck).json()
    expect(fresh.threadId).toBe(result.threadId)
    expect(fresh.query.request).toMatchObject({ dealId: deal, intent: "closing_readiness" })
    expect(fresh.query.metadata.queryId).not.toBe(result.query.metadata.queryId)
    await expect(turn).toContainText("Compared with the check at " + result.query.result.asOf, { timeout: 45_000 })
    await expect(turn).toContainText("No differences found")
    expect(posts.filter(path => path === api + "actions")).toHaveLength(2)
    expect(failures).toEqual([])
    record("compared")
    const scenario = turn.locator(".ct-price")
    await scenario.locator("summary").click()
    await scenario.getByLabel("Sponsor funds all equity", { exact: false }).check()
    for (const [field, value] of [
      ["Currency code", "USD"], ["Entry multiple (×)", "8"], ["Annual EBITDA", "12000000"],
      ["Annual EBITDA at risk", "3250000"], ["Asking enterprise value", "86000000"],
      ["Sponsor cash limit", "44000000"], ["Net debt (negative for net cash)", "24000000"],
      ["Transaction fees", "2000000"],
    ]) await scenario.getByLabel(field, { exact: true }).fill(value)
    const resultBox = scenario.getByRole("status")
    await expect(resultBox).toContainText("exceeds the tighter limit by USD 20,000,000")
    await expect(resultBox).toContainText("USD 16,000,000 of value beyond the lower case")
    await expect(resultBox).toContainText("Sponsor cash sets the ceiling")
    await expect(resultBox).toContainText("Increasing the cash limit by USD 4,000,000 to USD 48,000,000")
    await expect(resultBox).toContainText("The remaining USD 16,000,000 gap")
    await expect(resultBox).toContainText("EBITDA of at least USD 10,750,000, up USD 2,000,000")
    await expect(resultBox).toContainText("USD 20,000,000 more cash for the full ask")
    await scenario.getByLabel("Sponsor cash limit").fill("48000000")
    await expect(resultBox).toContainText("Both constraints")
    await expect(resultBox).toContainText("USD 16,000,000 more cash for the full ask")
    await expect(resultBox).toContainText("More sponsor cash alone cannot lift the price ceiling")
    await scenario.getByLabel("Sponsor cash limit").fill("53000000")
    await expect(resultBox).toContainText("Lower valuation sets the ceiling")
    await expect(resultBox).toContainText("USD 11,000,000 more cash for the full ask")
    await expect(resultBox).toContainText("More sponsor cash alone cannot lift the price ceiling")
    await expect(resultBox).toContainText("exceeds the tighter limit by USD 16,000,000")
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    record("priceSensitivity")
    const ceiling = resultBox.getByText("Conditional price ceiling", { exact: true }).locator("..")
    await expect(ceiling).toContainText("USD 70,000,000")
    await ceiling.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }))
    await expect(ceiling).toBeInViewport()
    await page.screenshot({ path: info.outputPath("price-sensitivity.png") })
    await scenario.getByRole("button", { name: "Reset assumptions" }).click()
    await expect(resultBox).not.toContainText("USD")
    expect(posts.filter(path => path === api + "actions")).toHaveLength(2)
    expect(failures).toEqual([])
  } finally {
    const measurement = { elapsedMs: times, failures, posts, firstOpen }
    console.log(JSON.stringify(measurement))
    await info.attach("closing-journey.json", { body: JSON.stringify(measurement), contentType: "application/json" })
  }
})

// Deliberate transport faults are isolated from the unmodified journey above.
test("one interrupted transfer retries the same receipt and an unrelated receipt is withheld", async ({ page, baseURL }) => {
  test.setTimeout(180_000)
  test.skip(process.env.CENTROPY_DISPOSABLE_E2E !== "1" || !baseURL ||
    !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname), "Disposable P9 stack only")
  await page.goto("/centropy/login")
  await page.getByLabel("Email").fill(process.env.TEST_OWNER_EMAIL!)
  await page.getByLabel("Password", { exact: true }).fill(process.env.TEST_OWNER_PASSWORD!)
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await page.getByRole("button", { name: "Check closing readiness", exact: true }).click({ timeout: 45_000 })
  await page.getByRole("dialog", { name: "Choose a deal" }).getByRole("button", { name: /Atlas Software acquisition/i }).click({ timeout: 45_000 })
  let actions = 0
  const publications: string[] = [], attempts: string[] = []
  page.on("download", file => { publications.push(file.suggestedFilename()) })
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === api + "actions") actions++
  })
  await expect(page.getByRole("dialog", { name: "Choose a deal" })).toHaveCount(0)
  await expect(page.locator(".ct-composer__context")).toContainText("Atlas Software acquisition")
  await expect(page.getByRole("textbox", { name: "Message Centropy" })).toHaveValue("What is the closing readiness for this deal?")
  await page.getByRole("button", { name: "Send instruction", exact: true }).click()
  const turn = page.locator(".ct-turn[data-role=assistant]").last()
  await turn.getByRole("button", { name: "Get memo and deck" }).click({ timeout: 85_000 })
  await page.route("**/api/centropy/works/**", async route => {
    const url = new URL(route.request().url())
    if (url.searchParams.get("export") === "deal-memo") {
      attempts.push(url.href)
      if (attempts.length === 1) return route.abort("connectionreset")
    }
    if (url.searchParams.get("export") === "deal-deck") {
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      return route.fulfill({ response, headers: { ...response.headers(), "x-finnor-closing-query": crypto.randomUUID() } })
    }
    return route.continue()
  })
  const [file] = await Promise.all([page.waitForEvent("download", { timeout: 45_000 }),
    turn.getByRole("button", { name: "Download memo" }).click()])
  expect(await file.failure()).toBeNull()
  expect(attempts).toHaveLength(2)
  expect(attempts[0]).toBe(attempts[1])
  await turn.getByRole("button", { name: "Download deck" }).click()
  await expect(page.getByRole("button", { name: "Reload conversation" })).toBeVisible()
  expect(publications).toEqual([file.suggestedFilename()])
  expect(actions).toBe(1)
})

test("a reopened risk keeps its response and a committee memo stays a separate assignment", async ({ page, baseURL }) => {
  test.setTimeout(180_000)
  test.skip(process.env.CENTROPY_DISPOSABLE_E2E !== "1" || !baseURL ||
    !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname), "Disposable P9 stack only")
  await page.goto("/centropy/login")
  await page.getByLabel("Email").fill(process.env.TEST_OWNER_EMAIL!)
  await page.getByLabel("Password", { exact: true }).fill(process.env.TEST_OWNER_PASSWORD!)
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  const draft = page.getByRole("textbox", { name: "Message Centropy" })
  const submit = async (instruction: string) => {
    await draft.fill(instruction, { timeout: 45_000 })
    const delivery = page.waitForResponse(r => new URL(r.url()).pathname === api + "actions" &&
      r.request().method() === "POST", { timeout: 80_000 })
    await draft.press("Enter")
    return delivery
  }
  const earlyStreams: string[] = []
  page.on("request", request => {
    const url = new URL(request.url())
    if (url.pathname === api + "stream" && url.searchParams.has("awaitIntake")) earlyStreams.push(url.searchParams.get("instructionId") ?? "")
  })
  const response = await submit("Show the open deal risks for Atlas Software acquisition")
  expect(response.status()).toBe(201)
  const risk = await response.json()
  expect(risk.query.request).toMatchObject({ intent: "open_deal_risks", dealId: deal })
  expect(earlyStreams).toEqual([])
  const answer = page.locator(".ct-turn[data-role=assistant]").last()
  await expect(answer).toContainText("Require signed renewal", { timeout: 45_000 })
  await page.reload()
  await expect(answer).toContainText("Customer concentration", { timeout: 45_000 })
  await expect(answer).toContainText("critical")
  await expect(answer).toContainText("Require signed renewal")
  const instruction = "Prepare an investment committee memo for Atlas Software acquisition"
  const next = await submit(instruction)
  expect(next.status()).toBe(202)
  const assignment = await next.json()
  expect(assignment.objective.route).toBe("OBJECTIVE")
  expect(assignment.query).toBeUndefined()
  expect(assignment.threadId).toBe(risk.threadId)
  expect(assignment.workId).not.toBe(risk.workId)
  await expect(page.locator(".ct-turn[data-role=user]").last()).toContainText(instruction, { timeout: 45_000 })
  await expect(page.getByRole("button", { name: "Download memo" })).toHaveCount(0)
})
