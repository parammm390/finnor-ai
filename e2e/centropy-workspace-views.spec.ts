import { CanvasCutManifestSchema } from "../finnor-os/packages/shared-types/src/canvas-cut"
import { createHash } from "node:crypto"
import { expect, test, type Page } from "@playwright/test"

// Run with the local WorkOS frontend. No session, API write or external call
// from this fixture should reach a live service.
const id = (index: number) => "10000000-1111-4111-8111-" + String(index).padStart(12, "0")
const date = "2026-01-08T12:00:00Z"
const threads = Array.from({ length: 12 }, (_, index) => ({
  id: id(index + 1), title: "Investigation " + (index + 1), summary: null,
  revision: 1, activeWorkId: null, activeObjectiveLoopId: null, lastActivityAt: date, createdAt: date,
}))
const works = threads.map((thread, index) => ({
  id: id(100 + index), status: index ? "active" : "blocked", initialInstruction: "Review " + thread.title, updatedAt: date,
}))
const request = {
  workId: works[0].id, reason: "Check permissions", kind: "no_eligible_ai_worker",
  nextHumanBoundary: { description: "Review permissions" },
}

const root = { entityType: "pe_fund", entityId: id(800) }

function canvasCut(selection: { workId: string | null; root: typeof root | null }) {
  const temporal = { support: "fixture", completeness: "complete", baseline: null, reasons: [] }
  const projection = selection.root ? {
    root, asOf: date, temporal, edges: [], sourceStatus: [],
    bounds: { nodes: 1, edges: 0, truncated: false, maxNodes: 100, maxEdges: 100 },
    nodes: [{
      ref: { namespace: "private_equity", owner: "@finnor/private-equity", type: root.entityType, id: root.entityId },
      type: root.entityType, label: "Example fund", state: null, rootRefs: [root], revision: 1, version: 1,
      facts: [], asOf: date, temporal, epistemicState: "KNOWN", epistemicWarnings: [], provenanceRefs: [],
      workRefs: [], availableActions: [],
    }],
  } : null
  const work = selection.workId ? {
    work: { ...works[0], id: selection.workId, executionModel: "objective", currentOwnerId: null, assignedTo: null,
      createdAt: date, failure: null, recovery: null, finalOutcome: null },
    read: { limit: 100, complete: true, truncatedTables: [] }, planRevisions: [], receipts: [], actions: [],
    businessEffects: [], queryExecutions: [], eventWaits: [],
    objectiveSteps: ["query:deal_context", "check:objective_success"].map((capability, position) => ({
      id: id(700 + position), planRevisionId: id(600), state: "failed",
      failure: { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE", reason: "No enabled AgentProfileRevision is eligible for " + capability + "." },
      observation: { capability, workforceStatus: "unassigned", ineligibility: { hidden: ["CAPABILITY_NOT_GRANTED"] } },
    })),
  } : null
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  const manifest = CanvasCutManifestSchema.parse({ format: "centropy.canvas.cut.v1", selection, checkedAt: date, unavailable: [], versions: {
    work: work && { payloadHash: hash(work), id: selection.workId, eventSequence: null, planRevision: null, committeeCaseId: null },
    projection: projection && { payloadHash: hash(projection), authorityRevision: 1, records: [], documents: [], visibleWorkIds: [] },
    underwriting: null, ic: null,
  } })
  return { signature: hash(manifest), manifest, sources: { work, projection, underwriting: null, ic: null } }
}

async function workspace(page: Page, partial = false) {
  const writes: unknown[] = []
  await page.route("**/api/**", async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.replace(/^\/api\/(centropy\/)?/, "")
    if (path === "auth/session") return route.fulfill({ json: {
      session: { user: { id: id(1000), email: "owner@example.test" }, access_token: "local-fixture", expires_at: Math.floor(Date.now() / 1000) + 3600 },
    } })
    if (path === "company-brain/canvas-cut") return route.fulfill({ json: canvasCut(req.postDataJSON()) })
    if (path === "company-brain/provenance") return route.fulfill({ json: {
      sourceRefs: [{ owner: "Accounts", table: "annual_report", id: id(801) }], evidenceNodes: [],
    } })
    if (path === "company-brain/history") return route.fulfill({ json: { entries: [], support: "complete" } })
    if (path === "read-models/workforce-status") return route.fulfill({ json: { view: "workforce-status", data: {
      configurationState: "configured", currentAssignments: [], assignments: [], asOf: date,
      workers: [{ id: id(300), name: "Fund specialist", key: "example", profileStatus: "enabled", activeRevision: {
        id: id(301), revision: 1, capabilityGrants: [{ capability: "query:deal_context", kind: "query" }],
      } }],
      sourceStatus: { status: "partial", truncatedSources: ["agent_profiles"] }, page: { hasMore: false, nextCursor: null },
    } } })
    if (path === "company-brain/roots") return route.fulfill({ json: { results: [root, { ...root, entityId: id(802) }].map((item, index) => ({
      ref: { namespace: "private_equity", owner: "@finnor/private-equity", type: item.entityType, id: item.entityId },
      label: index ? "Other fund" : "Example fund", rootRefs: [item], inspectionTarget: { kind: "pe_context", root: item },
    })) } })
    if (path === "me/desk") return route.fulfill({ json: new URL(req.url()).searchParams.has("queue")
      ? { items: [], next: null } : { works: [] } })
    if (req.method() !== "GET") {
      writes.push([path, req.postDataJSON()])
      return path === "threads" ? route.fulfill({ json: { thread: threads[0] } }) : route.fulfill({ status: 405 })
    }
    if (path === "me") return route.fulfill({ json: { role: "owner" } })
    if (path === "health") return route.fulfill({ json: { aiCapacity: "enabled" } })
    if (path === "user-prefs") return route.fulfill({ json: { prefs: { density: "comfortable" } } })
    if (path === "threads") {
      const botPackId = new URL(req.url()).searchParams.get("botPackId")
      const conversations = botPackId ? threads.map((thread, index) => ({
        ...thread, activeWorkId: works[index].id, botPackId,
      })) : threads
      return route.fulfill({ json: { threads: conversations, nextCursor: null } })
    }
    if (path === "threads/" + threads[0].id) return route.fulfill({ json: {
      selectedWorkId: new URL(req.url()).searchParams.get("selectedWorkId"),
      thread: { ...threads[0], summaryThroughSequence: 0, activeReferences: [], unresolvedReferences: [], outcomeRefs: [] },
      messages: [],
    } })
    if (path === "works") return route.fulfill({ json: { works } })
    if (path === "read-models/attention") return route.fulfill({ json: { data: {
      items: [
        ...works.map(work => ({
          id: "work_assigned:" + work.id, workId: work.id, kind: "work_assigned",
          assignedOrEligibleActor: { basis: "work_owner" }, deadline: null,
          reason: "This employee is the explicit current Work owner.",
          nextHumanBoundary: { kind: "accept_assignment", description: "Open the Work.", executable: false },
        })),
        { ...request, id: "a" }, { ...request, id: "b" },
      ],
      sourceStatus: { status: partial ? "partial" : "complete" },
    } } })
    return route.fulfill({ status: 404, json: { error: "Unavailable" } })
  })
  return writes
}

test.beforeEach(({ baseURL }) => {
  test.skip(process.env.NEXT_PUBLIC_FINNOR_AUTH_PROVIDER !== "workos" || !baseURL ||
    !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname), "Requires an isolated local WorkOS frontend.")
})

const roles = ["deal_to_verified_closing_readiness", "deal_request_resolution", "critical_deal_dependency_resolution", "general_operator_objective"]

test("swarm follows visible assignments into the exact work and keeps drag local", async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const writes = await workspace(page)
  const linked = roles.map((botPackId, i) => ({ ...threads[i], botPackId, activeWorkId: works[i].id }))
  const tasks = linked.flatMap((thread, i) => Array.from({ length: i ? 3 + i : 7 }, (_, j) => ({
    id: id(400 + i * 10 + j), agentProfileId: id(300), workId: thread.activeWorkId, updatedAt: date,
    capability: "query:deal_context", state: j === 1 ? "waiting" : "running",
  })))
  await page.route("**/api/centropy/threads?*", route => route.fulfill({ json: { threads: linked, nextCursor: null } }))
  await page.route("**/api/centropy/read-models/workforce-status*", route => route.fulfill({ json: { data: {
    status: "ok", asOf: date, sourceStatus: { status: "complete" }, workers: [{ id: id(300), name: "Fund specialist" }],
    assignments: [...tasks, { ...tasks[0], workId: id(999), id: id(900), capability: "Unrelated work", state: "completed" }],
    currentAssignments: tasks, page: { hasMore: false },
  } } }))
  await page.goto("/centropy/bots")
  const swarm = page.getByRole("region", { name: "Bot swarm" })
  await expect(swarm.getByText("22 assignments", { exact: true })).toBeVisible()
  await expect(swarm.getByRole("link", { name: /Closing · 6 in progress/ })).toBeVisible()
  await expect(swarm.getByRole("button", { name: /Unrelated work/ })).toHaveCount(0)
  const closing = swarm.getByRole("link", { name: /Closing/ })
  await closing.hover()
  const rect = (await closing.boundingBox())!
  await page.mouse.down()
  await page.mouse.move(rect.x + 180, rect.y + 90, { steps: 10 })
  await page.mouse.up()
  await expect(page).toHaveURL("/centropy/bots")
  await page.mouse.move(10, 15)
  await expect.poll(async () => Math.abs((await closing.boundingBox())!.x - rect.x)).toBeLessThan(3)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Swarm.png") })
  await swarm.getByRole("button", { name: "Inspect swarm activity" }).click()
  const activity = page.getByRole("dialog", { name: "Swarm activity" })
  await activity.getByText("Closing", { exact: true }).click()
  await expect(activity.getByRole("button", { name: /Fund specialist/ })).toHaveCount(7)
  await expect(activity.getByText(/Unrelated work/)).toHaveCount(0)
  await page.keyboard.press("Escape")
  await swarm.getByRole("button", { name: "Show all 7 Closing assignments" }).click()
  await expect(activity.getByRole("button", { name: /Fund specialist/ })).toHaveCount(7)
  await page.keyboard.press("Escape")
  await page.setViewportSize({ width: 375, height: 812 })
  await page.getByRole("button", { name: "Pause motion" }).click()
  await expect(page.getByRole("button", { name: "Resume motion" })).toBeVisible()
  const offscreen = await swarm.locator("a, button").evaluateAll(elements => elements
    .filter(el => el.getClientRects().length)
    .map(el => el.getBoundingClientRect())
    .filter(rect => rect.x < 0 || rect.y < 0 || rect.right > innerWidth || rect.bottom > innerHeight))
  expect(offscreen).toEqual([])
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Swarm-mobile.png") })
  await swarm.getByRole("button", { name: /Fund specialist.*running.*Investigation 1$/ }).first().click()
  await expect(page).toHaveURL("/centropy/investigations/" + threads[0].id + "?selectedWorkId=" + works[0].id)
  expect(writes).toEqual([])
})

test("swarm distinguishes partial, ambiguous and denied activity from running work", async ({ page }) => {
  const writes = await workspace(page)
  let denied = false
  const conversations = roles.slice(0, 3).map((botPackId, i) => ({ ...threads[i], botPackId, activeWorkId: works[i === 2 ? 1 : i].id }))
  await page.route("**/api/centropy/threads?*", route => route.fulfill({ json: { threads: conversations, nextCursor: null } }))
  await page.route("**/api/centropy/read-models/workforce-status*", route => denied ? route.fulfill({ status: 403, json: { error: "Forbidden" } })
    : route.fulfill({ json: { data: {
      status: "partial", asOf: date, sourceStatus: { status: "partial" }, workers: [{ id: id(300), name: "Visible specialist" }],
      assignments: [{ id: id(490), agentProfileId: id(300), workId: works[0].id, updatedAt: date,
        capability: "query:historical", state: "running" }],
      currentAssignments: works.slice(0, 2).map((work, i) => ({
        id: id(400 + i), agentProfileId: id(300), workId: work.id, updatedAt: date,
        capability: "query:deal_context", state: "running",
      })), page: { hasMore: true },
    } } }))
  await page.goto("/centropy/bots")
  const swarm = page.getByRole("region", { name: "Bot swarm" })
  await expect(swarm.getByText("Partial activity", { exact: true })).toBeVisible()
  await expect(swarm.getByRole("button", { name: /Visible specialist/ })).toHaveCount(1)
  denied = true
  await page.getByRole("button", { name: "Refresh bot activity" }).click()
  await expect(swarm.getByText("Assignments unavailable")).toBeVisible()
  await expect(swarm.getByRole("button", { name: /Visible specialist/ })).toHaveCount(0)
  await expect(swarm.getByText(/in progress/)).toHaveCount(0)
  await page.getByRole("button", { name: "Directory" }).click()
  await expect(page.getByRole("list", { name: "Bot responsibilities" })).toBeVisible()
  await page.getByRole("button", { name: "Swarm", exact: true }).click()
  await swarm.getByRole("link", { name: /Closing/ }).click()
  await expect(page).toHaveURL("/centropy/bots?bot=closing")
  expect(writes).toEqual([])
})

test("install a bot opens the selected deal review without starting work", async ({ page }, info) => {
  const writes = await workspace(page)
  const deal = { entityType: "pe_deal", entityId: id(805) }
  await page.route("**/api/centropy/company-brain/roots", route => route.fulfill({ json: { results: [{
    ref: { namespace: "private_equity", owner: "@finnor/private-equity", type: deal.entityType, id: deal.entityId },
    label: "Selected deal", rootRefs: [deal], inspectionTarget: { kind: "pe_context", root: deal },
  }] } }))
  await page.route("**/api/centropy/outcome-packs?*", route => {
    expect(new URL(route.request().url()).searchParams.get("dealId")).toBe(deal.entityId)
    return route.fulfill({ json: { packs: roles.slice(0, 2).map((pack, index) => ({
      definition: { id: pack, title: index ? "Diligence check" : "Closing check", objectiveClass: "test",
        evidenceRequirements: ["Current deal records"], approvalBoundaries: ["Owner approval"], terminalBlockedConditions: [], verificationRules: ["Read back"] },
      setting: { enabled: true, defaultMode: "approval", revision: 1 },
      readiness: { state: "APPROVAL_CERTIFIED", eligible: false, evaluatedAt: date, gates: [], metrics: { totalRuns: 0, verifiedRuns: 0, verificationCoverage: 0 } },
    })) } })
  })
  await page.goto("/centropy/bots")
  await page.getByRole("button", { name: "Install a bot" }).click()
  const setup = page.getByRole("dialog", { name: "Install a bot" })
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Setup.png") })
  await setup.getByRole("link", { name: /Diligence/ }).click()
  await page.getByRole("button", { name: "Choose a deal to review installation" }).click()
  await page.getByRole("button", { name: /Selected deal/ }).click()
  await expect(page.getByRole("button", { name: /Diligence check/ })).toBeVisible()
  await expect(page.getByRole("button", { name: /Closing check/ })).toHaveCount(0)
  await expect(page.getByLabel("Execution mode")).toHaveValue("shadow")
  await expect(page.getByRole("button", { name: /Start for Deal/ })).toBeVisible()
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Review.png") })
  await page.getByRole("link", { name: "Swarm", exact: true }).click()
  await expect(page.getByRole("region", { name: "Bot swarm" }).getByRole("link", { name: /Closing/ })).toHaveAttribute("href", /root=.*805/)
  expect(writes).toEqual([])
})

test("install Centropy uses a one-shot browser offer, with an accessible fallback", async ({ page }) => {
  const writes = await workspace(page)
  await page.goto("/centropy/bots")
  const install = page.getByRole("button", { name: "Install Centropy" })
  await expect(install).toBeVisible()
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", /manifest.webmanifest/)
  const manifest = await page.request.get("/manifest.webmanifest")
  expect(await manifest.json()).toMatchObject({ start_url: "/centropy/bots", display: "standalone" })
  await page.evaluate(() => {
    window.dispatchEvent(Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt() { document.body.dataset.offer = "shown" },
      userChoice: Promise.resolve({ outcome: "dismissed" }),
    }))
  })
  await install.click()
  await expect(page.locator("body")).toHaveAttribute("data-offer", "shown")
  await install.click()
  await expect(page.getByRole("dialog", { name: "Install Centropy" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(install).toBeFocused()
  await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")))
  await expect(install).toHaveCount(0)
  expect(writes).toEqual([])
})

test("Bots shows only pending reviews and flags a truncated response", async ({ page }) => {
  const writes = await workspace(page)
  await page.route("**/api/centropy/read-models/attention?*", route => route.fulfill({ json: { data: {
    sourceStatus: { status: "complete" }, truncated: true,
    items: [
      { ...request, id: "owner", workId: works[1].id, kind: "work_assigned", assignedOrEligibleActor: { basis: "work_owner" } },
      { ...request, id: "a", deadline: date }, { ...request, id: "b", deadline: date },
    ],
  } } }))
  await page.goto("/centropy/bots?bot=closing")
  const reviews = page.locator("details").filter({ has: page.locator("summary", { hasText: "Needs review" }) })
  await reviews.locator("summary").click()
  await expect(reviews.getByRole("alert")).toContainText("Some review requests may be missing")
  await expect(reviews.getByRole("button")).toHaveCount(1)
  await expect(reviews.getByRole("button")).toContainText("Investigation 1")
  await expect(reviews.locator("time")).toHaveAttribute("datetime", date)
  expect(writes).toEqual([])
})

test("Work preserves filter history, groups repeated notices and opens only the chosen work", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const writes = await workspace(page, true)
  await page.goto("/centropy?view=work")
  const queue = page.getByRole("region", { name: "Investigations" })
  await expect(queue.getByRole("alert")).toContainText("Some review requests may be missing")
  await expect(queue.locator("ol > li")).toHaveCount(5)
  await queue.getByRole("button", { name: "Show more" }).click()
  await expect(queue.locator("ol > li")).toHaveCount(12)
  await expect(queue.getByText("This employee is the explicit current Work owner.")).toHaveCount(0)
  await page.getByRole("button", { name: "Needs review" }).click()
  await expect(page).toHaveURL(/workFilter=review/)
  await page.reload()
  await expect(queue.locator("ol > li")).toHaveCount(1)
  await page.getByRole("button", { name: "Active", exact: true }).click()
  await page.goBack()
  await expect(page.getByRole("button", { name: "Needs review" })).toHaveAttribute("aria-pressed", "true")
  expect(writes).toEqual([])
  await queue.getByRole("button", { name: /Review Investigation 1/ }).click()
  await expect(page).toHaveURL("/centropy/investigations/" + threads[0].id + "?selectedWorkId=" + works[0].id)
  await expect(page.getByRole("button", { name: "Review specialist access" })).toBeVisible()
  expect(writes).toEqual([["threads", { workId: works[0].id }]])
})

test("an interrupted review read keeps active work visible and retries without a write", async ({ page }) => {
  const writes = await workspace(page)
  await page.route("**/api/centropy/read-models/attention?*", route => route.abort("failed"), { times: 1 })
  await page.goto("/centropy?view=work")
  const queue = page.getByRole("region", { name: "Investigations" })
  await expect(queue.getByRole("alert")).toContainText("Review requests are unavailable.")
  await expect(queue.locator("ol > li")).toHaveCount(5)
  await queue.getByRole("button", { name: "Retry loading work" }).click()
  await expect(queue.getByText("Review specialist access.")).toBeVisible()
  await expect(queue.getByRole("alert")).toHaveCount(0)
  expect(writes).toEqual([])
})

test("a mobile pane change preserves the draft and survives reload without sending", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const writes = await workspace(page)
  await page.goto("/centropy/investigations/" + threads[0].id)
  const field = page.locator("#centropy-instruction")
  await field.fill("Unsaved question")
  const panes = page.getByRole("group", { name: "Workspace view" })
  await panes.getByRole("button", { name: "Canvas" }).click()
  await expect(page).toHaveURL(/pane=canvas/)
  await page.goBack()
  await expect(field).toHaveValue("Unsaved question")
  await page.goForward()
  await page.reload()
  await expect(panes.getByRole("button", { name: "Canvas" })).toHaveAttribute("aria-pressed", "true")
  await expect(page.locator(".ct-canvas")).toBeVisible()
  expect(page.url()).not.toContain("Unsaved")
  expect(writes).toEqual([])
})

for (const width of [1366, 375]) {
  test("home, bots and work fit the viewport at " + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 1366 ? 768 : 812 })
    const writes = await workspace(page)
    for (const [route, heading] of [["/centropy", "New investigation"], ["/centropy/bots", "Bots"], ["/centropy?view=work", "Work"]]) {
      await page.goto(route)
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible()
      await expect(page.locator(".ct-list-skeleton:visible")).toHaveCount(0)
      const overflow = await page.locator(".ct-workspace__body, .ct-composer footer, .ct-work-queue, .ct-bots-page, .ct-bots-grid, .ct-swarm__dock").evaluateAll(
        elements => elements.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className))
      expect(overflow).toEqual([])
      if (route === "/centropy") await expect(page.locator("#centropy-instruction")).toBeInViewport()
      if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath(heading + ".png") })
    }
    expect(writes).toEqual([])
  })
}

test("Settings survives reload without clearing a draft or nesting dialogs", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const writes = await workspace(page)
  await page.goto("/centropy")
  await page.locator("#centropy-instruction").fill("Private note")
  await page.getByLabel("Account menu").click()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await expect(page).toHaveURL(/settings=preferences/)
  await page.keyboard.press("Control+k")
  await expect(page.locator("dialog[open]")).toHaveCount(1)
  await page.getByRole("button", { name: "Close Settings" }).click()
  await expect(page.locator("#centropy-instruction")).toHaveValue("Private note")
  await page.goto("/centropy?settings=preferences")
  await page.reload()
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible()
  expect(writes).toEqual([])
})

test("employee desk restores supplier follow-up without reusing another page cursor", async ({ page }) => {
  const writes = await workspace(page)
  await page.goto("/centropy/desk")
  await page.getByRole("button", { name: "Supplier follow-up" }).click()
  await expect(page).toHaveURL(/deskTab=supplier/)
  await page.reload()
  await expect(page.getByText("No supplier credits need follow-up.")).toBeVisible()
  await page.getByRole("button", { name: "Recent Work" }).click()
  await expect(page.getByRole("heading", { name: "No work assigned" })).toBeVisible()
  expect(writes).toEqual([])
})

test("review opens this investigation’s permissions, with partial coverage and no automatic action", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const writes = await workspace(page)
  await page.goto("/centropy/investigations/" + threads[0].id + "?selectedWorkId=" + works[0].id)
  const review = page.getByRole("button", { name: "Review specialist access" })
  await expect(page.locator(".ct-investigation-progress").getByText("Specialists need permission to read deal context and verify completion.")).toBeVisible()
  await review.click()
  await expect(page.getByText("Some profiles or assignments may be missing.")).toBeVisible()
  await expect(page.getByText("No specialists are configured.")).toHaveCount(0)
  await expect(page.getByText("Fund specialist (enabled)")).toBeVisible()
  await expect(page.getByText("No matching permission found.")).toBeVisible()
  await expect(page.locator("dialog[open]")).toHaveCount(0)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Access.png") })
  await page.getByRole("button", { name: "Manage specialist profiles" }).click()
  const settings = page.getByRole("dialog", { name: "Settings" })
  await expect(settings.getByLabel("Record operation")).toHaveValue(/workforce.*profiles/)
  expect(writes).toEqual([])
})

test("World links restore their filter and tab and reject unknown tab names", async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const writes = await workspace(page)
  const url = "/centropy/world?root=" + encodeURIComponent(JSON.stringify(root))
  await page.goto(url + "&brainTab=unsupported")
  const tabs = page.getByRole("navigation", { name: "Object detail" })
  await expect(tabs.getByText("Overview")).toHaveAttribute("aria-current", "page")
  await page.getByRole("button", { name: "Risks", exact: true }).click()
  await tabs.getByText("History").click()
  await expect(page).toHaveURL(/brainTab=history/)
  await page.reload()
  await expect(tabs.getByText("History")).toHaveAttribute("aria-current", "page")
  await expect(page.getByRole("button", { name: "Risks", exact: true })).toHaveAttribute("aria-pressed", "true")
  await expect(page.getByRole("heading", { name: "Example fund", exact: true })).toHaveCount(1)
  await expect(page.locator(".ct-world__detail .ct-truth")).toHaveCount(0)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("World.png") })
  expect(writes).toEqual([])
})

test("World shows a source on a phone without starting work or losing the selected record", async ({ page }, info) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const writes = await workspace(page)
  await page.goto("/centropy/world?root=" + encodeURIComponent(JSON.stringify(root)) + "&pane=canvas")
  const world = page.locator(".ct-world")
  await world.getByRole("button", { name: "Provenance", exact: true }).click()
  const sources = world.getByLabel("Source records and evidence")
  await expect(sources.locator(".ct-world__source code")).toHaveText([id(801)])
  await expect(world.locator(".ct-world__objects button[aria-pressed=true]")).toContainText("Example fund")
  await expect(page).toHaveURL(/brainTab=provenance/)
  const widths = await world.evaluate(element => [element.scrollWidth, element.clientWidth])
  expect(widths[0]).toBeLessThanOrEqual(widths[1] + 1)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Sources.png") })
  expect(writes).toEqual([])
})

test("World opens an authorized record from the keyboard and keeps its selection on reload", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const writes = await workspace(page)
  await page.goto("/centropy/world")
  const picker = page.getByRole("combobox", { name: "Choose record", exact: true })
  await expect(picker.getByRole("option", { name: "Example fund" })).toHaveCount(1)
  await picker.focus()
  await picker.press("ArrowDown")
  await expect(page).toHaveURL(/root=/)
  expect(JSON.parse(new URL(page.url()).searchParams.get("root")!)).toEqual(root)
  await page.reload()
  await expect(picker).toHaveValue(root.entityType + ":" + root.entityId)
  await expect(picker.getByRole("option", { name: "Other fund" })).toHaveCount(1)
  expect(writes).toEqual([])
})
