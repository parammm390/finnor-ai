import { visualCaption, visualRequest } from "../finnor-os/packages/orchestration/src/local-visual"
import type { VisualProgramData } from "../finnor-os/packages/shared-types/src/interactive-visual"
import type { SavedBot } from "../finnor-os/packages/shared-types/src/employee-bots"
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

async function workspace(page: Page, partial = false, saved: SavedBot[] = []) {
  const writes: unknown[] = []
  await page.route("**/api/**", async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.replace(/^\/api\/(centropy\/)?/, "")
    if (path === "auth/session") return route.fulfill({ json: {
      session: { user: { id: id(1000), email: "owner@example.test" }, access_token: "local-fixture", expires_at: Math.floor(Date.now() / 1000) + 3600 },
    } })
    if (path === "bots") {
      if (req.method() === "GET") return route.fulfill({ json: { bots: saved, nextCursor: null } })
      const { definition, id, expectedRevision } = req.postDataJSON()
      const bot = { ...definition, id, revision: expectedRevision + 1 }
      const index = saved.findIndex(entry => entry.id === id)
      if (index === -1) saved.push(bot)
      else saved[index] = bot
      return route.fulfill({ json: { bot } })
    }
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

const roles: SavedBot["packId"][] = ["deal_to_verified_closing_readiness", "deal_request_resolution", "critical_deal_dependency_resolution", "general_operator_objective"]
function makeFleet(n: number): SavedBot[] {
  const names = ["Atlas", "Beacon", "Cedar", "Delta", "Echo", "Flint"]
  const instructions = [
    "Track closing conditions, check the latest evidence and flag any unsigned documents before Friday’s close.",
    "Match diligence requests to the most recent exhibits. Flag outdated versions for review.",
    "Find critical dependencies and the people who can resolve them.",
    "Check outstanding financing commitments and list any gaps in coverage.",
    "Verify each supplier contract has a signed data protection agreement.",
    "Reconcile the final funds flow against approved wire instructions.",
  ]
  return Array.from({ length: n }, (_, i) => ({
    id: id(2000 + i), revision: 1, name: names[i] ?? "Mission " + (i + 1),
    packId: roles[Math.min(i, 3)], brief: instructions[i] ?? "Check item " + i,
    check: i > 2 ? "closing_readiness" : null,
    casing: (["keel", "dial", "sill", "crown", "orbit", "relay"] as const)[i % 6],
    finish: (["glacier", "iris", "jade", "amber", "rose", "porcelain", "copper", "olive", "orchid", "periwinkle", "silver", "graphite"] as const)[i % 12],
    size: (["large", "medium", "small", "medium", "large", "medium", "small"] as const)[i % 7], archived: false,
  }))
}
async function linkWork(page: Page, saved: SavedBot[]) {
  const titles = ["Closing checklist", "Diligence tracker", "Lender consents", "Financing terms", "Supplier contracts", "Funds flow", "Escrow release", "Signature pages"]
  const linked = titles.map((title, i) => {
    const bot = saved[i % 6]
    return { ...threads[i], title, botPackId: bot.packId, botId: bot.id, botRevision: bot.revision, activeWorkId: works[i].id }
  })
  const tasks = linked.map((thread, i) => ({
    id: id(400 + i), agentProfileId: id(300 + (i % 3)), workId: thread.activeWorkId, updatedAt: date,
    capability: "query:deal_context", state: ["running", "waiting", "completed", "running", "completed", "waiting", "completed", "waiting"][i],
  }))
  await page.route("**/api/centropy/threads?*", route => {
    const botId = new URL(route.request().url()).searchParams.get("botId")
    return route.fulfill({ json: { threads: linked.filter(t => !botId || t.botId === botId), nextCursor: null } })
  })
  await page.route("**/api/centropy/read-models/workforce-status*", route => route.fulfill({ json: { data: {
    status: "ok", asOf: date, sourceStatus: { status: "complete" },
    workers: ["Closing analyst", "Document review", "Legal review"].map((name, i) => ({ id: id(300 + i), name })),
    assignments: [...tasks, { ...tasks[0], workId: id(999), id: id(900), capability: "Unrelated work", state: "completed" }],
    currentAssignments: tasks.filter(t => t.state !== "completed"), page: { hasMore: false },
  } } }))
}

test("bot fleet keeps six bot identities stable and opens the exact work on mobile", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 880 })
  const saved = makeFleet(6)
  const writes = await workspace(page, false, saved)
  await linkWork(page, saved)
  await page.goto("/centropy/bots")
  await page.getByRole("button", { name: "Gallery" }).click()
  const gallery = page.getByRole("list", { name: "Your bots" })
  await expect(gallery.getByRole("button")).toHaveCount(6)
  const first = gallery.getByRole("button", { name: /Atlas.*Working/ })
  await expect(first).toBeVisible()
  const before = await first.boundingBox()
  await first.hover()
  await page.mouse.move(10, 10)
  expect(await first.boundingBox()).toEqual(before)
  await expect(page.getByRole("region", { name: "Linked work" }).getByRole("button")).toHaveCount(2)
  await expect(page.getByText(/Unrelated work/)).toHaveCount(0)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Fleet.png") })
  await page.getByRole("button", { name: "Assignment map" }).click()
  const map = page.getByRole("list", { name: "Assignment map" })
  await expect(map.getByRole("button", { name: /deal context/ })).toHaveCount(8)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Map.png") })
  await page.getByRole("button", { name: "Gallery" }).click()
  await gallery.getByRole("button", { name: /Echo/ }).click()
  await expect(page.getByRole("button", { name: /Supplier contracts.*Document review/ })).toBeVisible()
  await expect(page.getByRole("complementary", { name: "Bot details" }).getByText(/Financing terms/)).toHaveCount(0)
  await page.getByRole("combobox", { name: "Filter bots" }).selectOption("working")
  await expect(gallery.getByRole("button")).toHaveCount(2)
  await page.getByRole("combobox", { name: "Filter bots" }).selectOption("all")
  await page.setViewportSize({ width: 375, height: 812 })
  await page.getByRole("button", { name: "Pause motion" }).click()
  await expect(page.getByRole("button", { name: "Resume motion" })).toBeVisible()
  await expect(page.getByRole("complementary", { name: "Bot details" })).toHaveCount(0)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Mobile.png") })
  await first.click()
  await expect(page.getByRole("dialog", { name: "Atlas" })).toBeVisible()
  await page.getByRole("button", { name: /Closing readiness.*Closing analyst.*running/ }).click()
  await expect(page).toHaveURL("/centropy/investigations/" + threads[0].id + "?selectedWorkId=" + works[0].id)
  expect(writes).toEqual([])
})

for (const n of [20, 30]) test("bot fleet can find and inspect " + n + " independent bots", async ({ page }, info) => {
  const saved = makeFleet(n)
  const writes = await workspace(page, false, saved)
  await linkWork(page, saved)
  await page.goto("/centropy/bots")
  await expect(page.locator(".ct-field .ct-actor:not([data-small],[data-hub])")).toHaveCount(n)
  await page.getByRole("button", { name: "Gallery" }).click()
  const gallery = page.getByRole("list", { name: "Your bots" })
  await expect(gallery.getByRole("button")).toHaveCount(n)
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Fleet-" + n + ".png") })
  await page.getByRole("button", { name: "List", exact: true }).click()
  await gallery.getByRole("button", { name: new RegExp("Mission " + n) }).click()
  await expect(page.getByRole("link", { name: "Message" })).toHaveAttribute("href", "/centropy/bots?bot=" + saved[n - 1].id)
  if (await page.getByRole("button", { name: "Close bot details" }).isVisible()) await page.keyboard.press("Escape")
  await page.getByRole("searchbox", { name: "Search bots" }).fill("supplier")
  await expect(gallery.getByRole("button")).toHaveCount(1)
  await expect(gallery.getByText("Echo")).toBeVisible()
  expect(writes).toEqual([])
})

test("new custom bots retain separate appearance, instructions and archive state after reload", async ({ page }, info) => {
  const saved: SavedBot[] = []
  const writes = await workspace(page, false, saved)
  await page.goto("/centropy/bots")
  await page.getByRole("button", { name: "Gallery" }).click()
  await expect(page.getByRole("heading", { name: "Create your first bot" })).toBeVisible()
  await page.getByRole("button", { name: "New bot" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: /Custom mission/ }).click()
  await dialog.getByLabel("Bot name").fill("Ledger")
  await dialog.getByLabel("Instructions").fill("Verify payments against the signed statement.")
  await dialog.getByLabel("Deal check").selectOption({ index: 1 })
  await dialog.getByRole("button", { name: "orbit" }).click()
  await dialog.getByRole("button", { name: "jade" }).click()
  await dialog.getByRole("button", { name: "large" }).click()
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Editor.png") })
  await dialog.getByRole("button", { name: "Create bot" }).click()
  await page.getByRole("button", { name: "Duplicate bot" }).click()
  await dialog.getByLabel("Bot name").fill("Notices")
  await dialog.getByLabel("Instructions").fill("Review notice deadlines.")
  await dialog.getByRole("button", { name: "relay" }).click()
  await dialog.getByRole("button", { name: "copper" }).click()
  await dialog.getByRole("button", { name: "small" }).click()
  await dialog.getByRole("button", { name: "Create bot" }).click()
  await expect(page.getByRole("heading", { name: "Notices" })).toBeVisible()
  await page.reload()
  await page.getByRole("button", { name: "Gallery" }).click()
  const cards = page.getByRole("list", { name: "Your bots" })
  await cards.getByRole("button", { name: /Ledger/ }).click()
  await expect(page.getByRole("heading", { name: "Ledger" })).toBeVisible()
  expect(saved[0]).toMatchObject({ casing: "orbit", size: "large", finish: "jade" })
  expect(saved[1]).toMatchObject({ casing: "relay", size: "small", finish: "copper" })
  expect(saved[0].id).not.toBe(saved[1].id)
  await page.getByRole("button", { name: "Edit bot" }).click()
  await dialog.getByLabel("Bot name").fill("Ledger II")
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByRole("heading", { name: "Ledger II" })).toBeVisible()
  await page.getByRole("button", { name: "Archive bot" }).click()
  await expect(cards.getByRole("button")).toHaveCount(1)
  await expect(cards.getByText("Notices")).toBeVisible()
  await page.getByRole("combobox", { name: "Filter bots" }).selectOption("archived")
  await cards.getByRole("button", { name: /Ledger II/ }).click()
  await page.getByRole("button", { name: "Restore bot", exact: true }).click()
  await expect(cards.getByRole("button")).toHaveCount(2)
  await cards.getByRole("button", { name: /Ledger II/ }).click()
  await expect(page.getByRole("link", { name: "Message" })).toBeVisible()
  await page.getByRole("link", { name: "Message" }).click()
  const prompt = page.getByPlaceholder("Message Ledger II…")
  await expect(prompt).toHaveValue(saved[0].brief)
  await prompt.clear()
  await expect(prompt).toHaveValue("")
  await page.getByRole("button", { name: "Insert instructions" }).click()
  await expect(prompt).toHaveValue(saved[0].brief)
  expect(writes).toEqual([])
})

test("bot fleet distinguishes partial, ambiguous and denied activity from running work", async ({ page }) => {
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
  await page.setViewportSize({ width: 1160, height: 820 })
  await page.getByRole("button", { name: "Gallery" }).click()
  const swarm = page.locator(".ct-fleet")
  await expect(swarm.getByText("Partial activity", { exact: true })).toBeVisible()
  await expect(swarm.getByRole("button", { name: /Visible specialist/ })).toHaveCount(1)
  denied = true
  await page.getByRole("button", { name: "Refresh bot activity" }).click()
  await expect(swarm.getByText("Assignments unavailable")).toBeVisible()
  await expect(swarm.getByRole("button", { name: /Visible specialist/ })).toHaveCount(0)
  await expect(swarm.getByText(/in progress/)).toHaveCount(0)
  await swarm.getByRole("link", { name: "Message" }).click()
  await expect(page).toHaveURL("/centropy/bots?bot=closing")
  expect(writes).toEqual([])
})

test("bot setup opens the selected deal review without starting work", async ({ page }, info) => {
  const writes = await workspace(page, false, makeFleet(2))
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
  await page.getByRole("button", { name: "Gallery" }).click()
  await page.getByRole("button", { name: /Beacon/ }).click()
  await page.getByRole("link", { name: "Set up mission" }).click()
  await page.getByRole("button", { name: "Choose a deal to review the mission" }).click()
  await page.getByRole("button", { name: /Selected deal/ }).click()
  await expect(page.getByRole("button", { name: /Diligence check/ })).toBeVisible()
  await expect(page.getByRole("button", { name: /Closing check/ })).toHaveCount(0)
  await expect(page.getByLabel("Execution mode")).toHaveValue("shadow")
  await expect(page.getByRole("button", { name: /Start for Deal/ })).toBeVisible()
  if (process.env.CENTROPY_CAPTURE_LAYOUTS) await page.screenshot({ path: info.outputPath("Review.png") })
  await page.getByRole("link", { name: "All bots", exact: true }).click()
  await page.getByRole("button", { name: "Gallery" }).click()
  await page.getByRole("list", { name: "Your bots" }).getByRole("button", { name: /Atlas/ }).click()
  await expect(page.getByRole("link", { name: "Message" })).toHaveAttribute("href", /root=.*805/)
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
      const overflow = await page.locator(".ct-workspace__body, .ct-composer footer, .ct-work-queue, .ct-bots-page, .ct-fleet__items, .ct-fleet__bar").evaluateAll(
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

// Only mock the wire response. Chromium must run the saved program through
// the same worker and validation boundary as an actual provider result.
async function interactiveChat(page: Page, ...generated: VisualProgramData[]) {
  const thread = { ...threads[0], title: "Interactive visuals", summaryThroughSequence: 0, activeReferences: [], unresolvedReferences: [], outcomeRefs: [] }
  const messages: object[] = []
  await page.route("**/api/centropy/actions", async route => {
    const { instructionId, instruction } = route.request().postDataJSON()
    const request = visualRequest(instruction)
    if (!request || (!request.local && !generated.length)) return route.fulfill({ status: 400 })
    const visual = request.local ?? { source: "generated" as const, document: generated.shift()! }
    const turn = { threadId: thread.id, instructionId, channel: "text", workId: null, workInputId: null,
      resolutionSnapshot: null, resolutionProvenance: [], companyTruthSnapshot: null, outcomeRefs: [], createdAt: date }
    const sequence = messages.length + 1
    messages.push({ ...turn, id: id(5000 + sequence), sequence, role: "user", originalText: instruction },
      { ...turn, id: id(5001 + sequence), sequence: sequence + 1, role: "assistant", originalText: visualCaption(visual), resolutionSnapshot: { visual } })
    return route.fulfill({ status: 201, json: { threadId: thread.id, instructionId, planned: [], conversationOnly: true, assistantMessage: messages.at(-1) } })
  })
  await page.route("**/api/centropy/threads/" + thread.id + "*", route => route.fulfill({ json: { thread, messages } }))
  await page.goto("/centropy/investigations/" + thread.id)
  return async (text: string) => {
    const box = page.locator(".ct-composer textarea").first()
    await box.fill(text)
    await box.press("Enter")
  }
}

test("swarm regroups, follows a real assignment and never opens work while dragging", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 880 })
  const saved = makeFleet(6)
  const writes = await workspace(page, false, saved)
  await linkWork(page, saved)
  await page.goto("/centropy/bots")
  const field = page.getByRole("region", { name: "Swarm" })
  const atlas = field.getByRole("button", { name: /Atlas.*Working/ })
  await expect(field.locator("[data-small]")).toHaveCount(8)
  await expect(field).not.toContainText("Unrelated work")
  const leader = field.getByRole("button", { name: "Gather the swarm" })
  await leader.hover()
  const start = await leader.boundingBox()
  await page.mouse.down()
  await page.mouse.move(start!.x + 240, start!.y + 145, { steps: 10 })
  await expect.poll(async () => (await leader.boundingBox())?.x).toBeGreaterThan(start!.x + 90)
  await page.mouse.up()
  await expect(field.getByRole("button", { name: "Release the swarm" })).toHaveCount(0)
  await leader.click()
  await expect(atlas).toHaveCount(0)
  await field.getByRole("button", { name: "Release the swarm" }).click()
  await field.getByRole("button", { name: "Align in rows" }).click()
  await expect(atlas).toBeVisible()
  await atlas.hover()
  await page.mouse.down()
  await page.mouse.move(425, 440, { steps: 8 })
  await page.mouse.up()
  await expect(field.getByRole("button", { name: "Details" })).toHaveCount(0)
  await atlas.click()
  await expect(field.getByRole("button", { name: "Details" })).toBeVisible()
  await field.getByRole("button", { name: "Next bot" }).click()
  await expect(field.getByRole("link", { name: "Message" })).toHaveAttribute("href", "/centropy/bots?bot=" + saved[1].id)
  await field.getByRole("button", { name: "Previous bot" }).click()
  await field.getByRole("button", { name: /Closing analyst.*running/ }).click()
  await expect(page).toHaveURL("/centropy/investigations/" + threads[0].id + "?selectedWorkId=" + works[0].id)
  expect(writes).toEqual([])
})

test("interactive visuals persist with their message and support new subjects and live bots", async ({ page }) => {
  const saved = makeFleet(6)
  await workspace(page, false, saved)
  await linkWork(page, saved)
  const send = await interactiveChat(page, {
    version: 2, title: "An underwater alphabet", description: "Pick a letter or type it on the canvas.",
    items: Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", label => ({ label, detail: "Diver " + label })),
    program: `
      s.i ??= 0;
      if (e.type === "key" && e.key.length === 1) s.i = e.key.toUpperCase().charCodeAt(0) - 65;
      if (e.type === "button") s.i = e.id === "next" ? (s.i+1)%items.length : Number(e.id);
      text(items[s.i].label, e.w/2, e.h/2, 72, "#ffd099");
      caption(items[s.i].detail, "Under the sea");
      items.forEach((item,i) => button(String(i), item.label, i === s.i));
      button("next", "Next");
    `,
  })
  await page.getByRole("button", { name: "Add a source or tool" }).click()
  await page.getByRole("button", { name: "Create a visual" }).click()
  await page.getByRole("button", { name: "A playful alphabet" }).click()
  await expect(page.getByLabel("Message Centropy", { exact: true })).toHaveValue("Visualize A to Z in a very funny way")
  await page.getByLabel("Message Centropy", { exact: true }).press("Enter")
  const deck = page.getByRole("region", { name: "An underwater alphabet" })
  await deck.getByRole("button", { name: "J", exact: true }).click()
  await expect(deck).toContainText("Diver J")
  await deck.getByRole("button", { name: "Next" }).click()
  await expect(deck).toContainText("Diver K")
  await deck.locator("canvas").press("z")
  await expect(deck.getByRole("button", { name: "Z", exact: true })).toHaveAttribute("aria-pressed", "true")
  await expect(deck).toContainText("Diver Z")
  await deck.getByRole("button", { name: "Next" }).click()
  await expect(deck).toContainText("Diver A")
  await page.reload()
  await expect(deck.getByRole("button", { name: /^[A-Z]$/ })).toHaveCount(26)
  await send("Visualize East: -5, West: 10, South: 2")
  const bars = page.getByRole("region", { name: "Side by side" })
  await bars.getByRole("button", { name: /West/ }).click()
  await expect(bars).toContainText("-15")
  await send("Visualize my bots")
  await expect(page.locator(".ct-swarm-embed .ct-field [data-small]")).toHaveCount(8)
})

test("visual programs recalculate a worked answer locally across controls and resizing", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await workspace(page)
  const send = await interactiveChat(page, {
    version: 2, title: "Routing budget", description: "Count only the specialists that run.", items: [],
    program: `
      const i = e.select("mode","Workload",["One request","Batch of 10"]);
      const active = e.range("count","Active specialists",1,30,2);
      const calls = (i ? 10 : 1) * active;
      const x = e.w / 2, y = e.h / 2;
      e.polygon([[x-30,y],[x,y-14],[x+30,y],[x,y+14]],"#72adff");
      for (let j=0; j<active; j++) circle(x+(j-(active-1)/2)*e.w/32, y+40, 3, "#eee");
      e.metric("Calls",calls,"Excludes routing");
      e.metric("Pool used",(active / 30 * 100).toFixed(1) + "%");
      e.explain("Each request uses " + active + " of 30 specialists.\\n\\nThis workload makes " + calls + " calls.");
    `,
  })
  let submissions = 0
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/centropy/actions")) submissions++
  })
  await send("Could we cut inference costs? Figure it out, visualize. Show the assumptions.")
  const answer = page.getByRole("region", { name: "Routing budget" })
  const workload = answer.getByRole("combobox", { name: "Workload" })
  const count = answer.getByRole("slider", { name: "Active specialists" })
  await expect(page.getByText("Count only the specialists that run.", { exact: true })).toBeVisible()
  await expect(answer).toContainText("This workload makes 2 calls.")
  await workload.selectOption({ label: "Batch of 10" })
  await expect(answer).toContainText("This workload makes 20 calls.")
  await count.press("ArrowRight")
  await expect(answer.getByText("10.0%", { exact: true })).toBeVisible()
  await expect(answer).toContainText("This workload makes 30 calls.")
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(count).toHaveValue("3")
  await expect(workload).toHaveValue("1")
  await count.press("End")
  await expect(answer).toContainText("This workload makes 300 calls.")
  expect(await answer.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await answer.getByRole("button", { name: "Restart visual" }).click()
  await expect(answer).toContainText("This workload makes 2 calls.")
  expect(submissions).toBe(1)
})

test("visual programs support drawing, animated state, pointer and slider input, and contain failures", async ({ page }) => {
  await workspace(page)
  const base = { version: 2 as const, description: "Try the controls.", items: [] }
  const send = await interactiveChat(page,
    { ...base, title: "Orbit", program: `
      if ([typeof fetch, typeof window, typeof document, typeof location, typeof process, typeof postMessage,
        typeof XMLHttpRequest, typeof WebSocket, typeof localStorage, typeof navigator, typeof require]
        .some(t => t !== 'undefined')) throw Error('Unexpected access');
      s.n ??= 0; s.r ??= 40; s.steps ??= 0;
      if (e.type === 'tick') s.steps++;
      if (s.steps < 3) animate();
      if (e.type === 'down') s.n++;
      if (e.type === 'slider') s.r = e.value;
      circle(e.w/2, e.h/2, s.r, '#4488ff');
      line(0,0,10,10,'#fff'); arc(40,40,18,0,Math.PI,'#ccc'); rect(0,15,10,8,'#aa9933',2);
      slider('radius','Radius',10,100,s.r);
      caption('Taps ' + s.n, 'Radius ' + s.r + ' / ' + s.steps);
    ` },
    { ...base, title: "Bad loop", program: "while (true) {}" },
    { ...base, title: "Bad frame", program: "circle(1,2,3,'url(https://example.test)')",
      items: [{ label: "One", detail: "First generated detail" }, { label: "Two", detail: "Second generated detail" }] },
    { ...base, title: "New scene", program: "button('done', 'Continue'); if (e.type === 'button') caption('Works again')" },
  )
  await send("/visual A planet I can resize")
  const orbit = page.getByRole("region", { name: "Orbit", exact: true })
  await expect(orbit).toContainText("Radius 40 / 3")
  const canvas = orbit.locator("canvas")
  const center = await canvas.evaluate(c => {
    if (!(c instanceof HTMLCanvasElement)) throw new Error("Missing drawing surface")
    return Array.from(c.getContext("2d")!.getImageData(c.width / 2, c.height / 2, 1, 1).data)
  })
  expect(center).toEqual([68, 136, 255, 255])
  await canvas.click()
  await expect(orbit).toContainText("Taps 1")
  await orbit.getByRole("slider").press("ArrowRight")
  await expect(orbit).toContainText("Radius 41")
  await orbit.getByRole("button", { name: "Expand visual" }).click()
  await expect(orbit).toContainText("Radius 41")
  await orbit.getByRole("button", { name: "Shrink visual" }).click()
  await orbit.getByRole("button", { name: "Restart visual" }).click()
  await expect(orbit).toContainText("Radius 40 / 3")
  await send("/visual a rotating shape")
  await expect(page.getByRole("region", { name: "Bad loop" }).getByRole("alert")).toBeVisible()
  await send("/visual an illustration")
  const failed = page.getByRole("region", { name: "Bad frame" })
  await expect(failed.getByRole("alert")).toBeVisible()
  await failed.getByText("Browse 2 generated items").click()
  await failed.getByRole("button", { name: "Next", exact: true }).click()
  await expect(failed).toContainText("Second generated detail")
  await send("/visual one more interaction")
  const next = page.getByRole("region", { name: "New scene" })
  await expect(next.getByRole("button", { name: "Continue" })).toBeVisible()
  await expect(next.locator("canvas")).toBeHidden()
  await next.getByRole("button", { name: "Continue" }).click()
  await expect(next).toContainText("Works again")
})
