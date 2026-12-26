import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { expect, test } from "@playwright/test"

const tenant = "00000000-0000-4000-8000-000000000001"
const deal = "90000000-0000-4000-8000-000000000001"
const privateFacts = /31%|Top.customer renewal|concentration may impair/i
const prefix = "/api/centropy/"

// Uses the real signed web proxy, API handlers, and P9 disposable database.
// The optional second half revokes only a synthetic owner's permission. Keep
// this isolated from other fixture users and always remove the exact test row.
test("a pasted deal question, follow-up, saved drafts and a stale download", async ({ page, baseURL }, info) => {
  test.setTimeout(240_000)
  test.skip(process.env.CENTROPY_DISPOSABLE_E2E !== "1" || !baseURL ||
    !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname), "Disposable P9 stack only")
  const admin = process.env.CENTROPY_DISPOSABLE_REVOKE_URL
  test.skip(!!admin && info.project.name !== "desktop-chromium", "Run the revocation scenario once")
  await page.goto("/centropy/login")
  await page.getByLabel("Email").fill(process.env.TEST_OWNER_EMAIL!)
  await page.getByLabel("Password", { exact: true }).fill(process.env.TEST_OWNER_PASSWORD!)
  const me = page.waitForResponse(response => new URL(response.url()).pathname === prefix + "me")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  expect(await (await me).json()).toMatchObject({ tenantId: tenant, role: "owner" })
  const instruction = page.getByRole("textbox", { name: "Message Centropy" })
  await expect(instruction).toBeVisible({ timeout: 45_000 })
  const posts: string[] = []
  page.on("request", request => {
    if (request.method() === "POST" && request.url().includes(prefix)) posts.push(new URL(request.url()).pathname)
  })
  await page.getByRole("button", { name: "Add a source or tool" }).click()
  await expect(page.getByRole("button", { name: "Ask about a PDF" })).toBeInViewport()
  await page.keyboard.press("Escape")
  for (const [text, selector, value] of [
    ["Read https://www.iana.org/help/example-domains", "#ct-browser-url", "https://www.iana.org/help/example-domains"],
    ["Search the web for IANA", "#ct-public-query", "Search the web for IANA"],
    ["Run Python: print(37*12-19)", "#ct-python-code", "print(37*12-19)"],
    ["Ask a PDF: What is the spread?", "#ct-research-question", "What is the spread?"],
  ]) {
    await instruction.fill(text)
    await instruction.press("Enter")
    await expect(page.locator(selector)).toHaveValue(value)
    await page.getByRole("button", { name: "Close tool" }).click()
  }
  expect(posts).not.toContain(prefix + "capabilities/runs")
  expect(posts).not.toContain(prefix + "actions")
  const send = async (text: string) => {
    const delivery = page.waitForResponse(r => r.request().method() === "POST" &&
      new URL(r.url()).pathname === prefix + "actions", { timeout: 80_000 })
    await instruction.fill(text)
    await instruction.press("Enter")
    const response = await delivery
    expect(response.status()).toBe(201)
    const data = await response.json()
    expect(data.query.request).toMatchObject({ intent: "closing_readiness", dealId: deal })
    expect(data.planned).toEqual([])
    return { data, request: response.request().postDataJSON() }
  }
  const first = await send("You 08:35 What is the closing readiness for Atlas Software acquisition?")
  const answer = page.locator(".ct-turn[data-role=assistant]").first()
  await expect(answer).toContainText("Top-customer renewal", { timeout: 45_000 })
  await expect(answer).toContainText("31%")
  await expect(answer).toContainText("Require signed renewal")
  const draft = await send("bbuild a memo and a ppt for me!! on the this deal")
  expect(draft.data.threadId).toBe(first.data.threadId)
  const { threadId, workId, workInputId } = draft.data
  const memo = page.getByRole("button", { name: "Download memo" })
  await expect(memo).toBeVisible({ timeout: 45_000 })
  const headers = { authorization: (await (await me).request().headerValue("authorization"))! }
  const replay = await page.request.post(prefix + "actions", { headers, data: draft.request })
  expect(replay.ok()).toBe(true)
  expect((await replay.json()).query.metadata.queryId).toBe(draft.data.query.metadata.queryId)
  for (const [name, ext] of [["memo", "docx"], ["deck", "pptx"]]) {
    const [file] = await Promise.all([page.waitForEvent("download", { timeout: 40_000 }),
      page.getByRole("button", { name: "Download " + name }).click()])
    expect(file.suggestedFilename()).toMatch(new RegExp("\\." + ext + "$"))
    const xml = execFileSync("unzip", ["-p", await file.path(), "*.xml"], { encoding: "utf8", maxBuffer: 10_000_000 })
    for (const fact of [deal, draft.data.query.metadata.queryId, "31%", "Top-customer renewal", "Require signed renewal"])
      expect(xml.includes(fact)).toBe(true)
  }
  const extraReads: string[] = []
  page.on("request", request => {
    const path = new URL(request.url()).pathname
    if (path === prefix + "workforce/execution-programs" || path === prefix + "company-brain/institution-read" ||
      path === prefix + "company-brain/canvas-cut" || path === prefix + "threads/" + threadId + "/canvas")
      extraReads.push(path)
  })
  const freshRead = page.waitForResponse(response => new URL(response.url()).pathname === prefix + "threads/" + threadId && response.ok())
  await page.reload()
  await expect(memo).toBeVisible({ timeout: 45_000 })
  await expect(answer).toContainText("31%")
  const turns = (await (await freshRead).json()).messages
  const evidenceRecord = turns.at(-1).closingSnapshot.evidence
  expect(evidenceRecord.execution).toEqual({ id: draft.data.query.metadata.queryId, workId, workInputId, status: "succeeded" })
  expect(evidenceRecord.verifiedClosing).not.toHaveProperty("programme")
  expect(evidenceRecord).not.toHaveProperty("eligibility")
  expect(turns.slice(0, -1).some((turn: { closingSnapshot?: { evidence?: unknown } }) => turn.closingSnapshot?.evidence)).toBe(false)
  if (info.project.name === "desktop-chromium") {
    const evidence = page.getByRole("region", { name: "Closing evidence" })
    await expect(evidence).toContainText("31%", { timeout: 45_000 })
    await expect(evidence).toContainText("Top-customer renewal")
  }
  await page.locator(".ct-execution__details summary").click()
  await expect(page.locator(".ct-execution__details")).toContainText("Checking required conditions")
  expect(extraReads).toEqual([])
  expect(posts.filter(path => path === prefix + "actions")).toHaveLength(2)
  if (!admin) return

  const url = new URL(admin)
  if (url.hostname !== "127.0.0.1" || url.search || !url.port || url.port === "5432" || !/^\/finnor(?:_test)?$/.test(url.pathname))
    throw new Error("Use a dedicated local P9 test database on a non-default port.")
  const { Client } = createRequire(resolve("finnor-os/package.json"))("pg")
  const db = new Client({ connectionString: admin })
  await db.connect()
  const grant = randomUUID()
  const search = (data: Record<string, unknown>) => page.request.post(prefix + "company-brain/roots", { headers, data })
  const verifyLookup = async () => {
    const result = await search({ query: deal, limit: 1, entityType: "pe_deal" })
    expect(result.status()).toBe(200)
    expect(result.headers()["cache-control"]).toContain("no-store")
    expect((await result.json()).results).toMatchObject([{ ref: { id: deal }, label: "Atlas Software acquisition" }])
  }
  const downloads: string[] = []
  page.on("download", item => downloads.push(item.suggestedFilename()))
  const selection = { workId, root: { entityType: "pe_deal", entityId: deal }, icCaseId: null }
  const readSnapshot = (data = selection) => page.request.post(prefix + "company-brain/canvas-cut", { headers, data })
  try {
    await verifyLookup()
    expect((await search({ query: "Atlas", tenantId: tenant })).status()).toBe(400)
    expect((await search({ limit: 101 })).status()).toBe(400)
    expect((await search({ entityType: "unrecognized" })).status()).toBe(400)
    const inserted = await db.query(
      "INSERT INTO finnor_os.role_authority_grants(id,tenant_id,role_id,capability,resource_type,effect) " +
      "SELECT $1,r.tenant_id,r.id,'query:closing_readiness','pe_deal','deny' FROM finnor_os.employee_roles r " +
      "JOIN finnor_os.pe_deals d ON d.tenant_id=r.tenant_id WHERE r.tenant_id=$2 AND r.name='Owner' " +
      "AND d.id=$3 AND d.name='Atlas Software acquisition'", [grant, tenant, deal])
    expect(inserted.rowCount).toBe(1)
    const withheld = await search({ query: deal, entityType: "pe_deal" })
    expect(withheld.status()).toBe(404)
    expect(await withheld.text()).not.toMatch(/Atlas|90000000-0000-4000-8000-000000000001/)
    await memo.click()
    await expect(page.getByRole("heading", { name: "This closing snapshot is unavailable" })).toBeVisible({ timeout: 25_000 })
    await expect(page.locator("body")).not.toContainText(privateFacts)
    await page.reload()
    await expect(instruction).toBeEnabled({ timeout: 45_000 })
    await expect(memo).toHaveCount(0)
    await expect(page.locator("body")).not.toContainText(privateFacts)
    const recheck = page.getByRole("button", { name: "Check access again" }).last()
    await expect(recheck).toBeEnabled()
    expect(extraReads).toEqual([])
    expect(downloads).toEqual([])
    const path = prefix + "works/" + workId
    const requests = [
      await page.request.get(path, { headers }),
      await page.request.get(path + "?export=deal-deck&input=" + workInputId, { headers }),
      await page.request.post(path + "/retry", { headers, data: { idempotencyKey: randomUUID() } }),
      await page.request.post(prefix + "actions", { headers, data: draft.request }),
    ]
    for (const result of requests) {
      expect(result.status()).toBe(404)
      expect(privateFacts.test(await result.text())).toBe(false)
    }
    for (const response of [
      await page.request.get(prefix + "threads/" + threadId, { headers }),
      await page.request.get(prefix + "instructions/" + draft.data.instructionId + "/events", { headers }),
    ]) {
      expect(response.ok()).toBe(true)
      expect(privateFacts.test(await response.text())).toBe(false)
    }
    const withheldSnapshot = await readSnapshot()
    expect(withheldSnapshot.status()).toBe(200)
    expect(withheldSnapshot.headers()["cache-control"]).toContain("no-store")
    expect(privateFacts.test(await withheldSnapshot.text())).toBe(false)
    expect(await withheldSnapshot.json()).toMatchObject({
      manifest: { unavailable: expect.arrayContaining(["work"]), versions: { work: null } },
      sources: { work: null },
    })
  } finally {
    try { await db.query("DELETE FROM finnor_os.role_authority_grants WHERE id=$1 AND tenant_id=$2", [grant, tenant]) }
    finally { await db.end() }
  }
  await verifyLookup()
  const restored = await readSnapshot()
  expect(restored.status()).toBe(200)
  expect(restored.headers()["cache-control"]).toContain("no-store")
  expect(await restored.json()).toMatchObject({
    manifest: { versions: { work: { id: workId } } },
    sources: { work: { work: { id: workId } } },
  })
  expect((await readSnapshot({ ...selection, workId: "invalid" })).status()).toBe(400)
  await page.getByRole("button", { name: "Check access again" }).last().click()
  await expect(memo).toBeVisible({ timeout: 45_000 })
  await expect(answer).toContainText("31%")
  expect(posts.filter(path => path === prefix + "actions")).toHaveLength(2)
  expect(extraReads).toEqual([])
})
