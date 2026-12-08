import { createHash } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { expect, test, type Request } from "@playwright/test"
import { decodeJwt } from "jose"
import { z } from "zod"

const email = process.env.TEST_OWNER_EMAIL
const password = process.env.TEST_OWNER_PASSWORD
const browserSession = z.object({
  iss: z.string().optional(),
  sub: z.string().min(1),
  session_id: z.string().min(1),
})

function isOwnerRead(request: Request) {
  return request.method() === "GET" && new URL(request.url()).pathname === "/api/centropy/me"
}

async function sessionOn(request: Request) {
  const auth = await request.headerValue("authorization")
  if (!auth?.startsWith("Bearer ")) throw new Error("Owner identity request is missing a bearer credential")
  return browserSession.parse(decodeJwt(auth.slice("Bearer ".length)))
}

test("CENTROPY owner signs in and restores the same session after reload", async ({ page }, testInfo) => {
  test.skip(!email || !password, "TEST_OWNER_EMAIL and TEST_OWNER_PASSWORD are required")

  const observed: Record<string, unknown> = {
    signInPage: false,
    submitted: false,
    credentialStatus: null,
    ownerMeStatus: null,
    ownerRole: null,
    authenticatedShell: false,
    reloadDocumentStatus: null,
    reloadDocumentMs: null,
    reloadOwnerMeStatus: null,
    reloadOwnerMeMs: null,
    reloadSameSession: false,
    restoredAfterReload: false,
  }
  page.on("response", response => {
    const url = new URL(response.url())
    if (response.request().method() === "POST" && url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
      observed.credentialStatus = response.status()
    }
  })
  const homeHeading = page.getByRole("heading", { name: "What needs to move forward?", exact: true })
  const initialHomeReads = new Set(["/api/centropy/threads", "/api/centropy/user-prefs"])
  page.on("requestfinished", request => {
    if (request.method() === "GET") initialHomeReads.delete(new URL(request.url()).pathname)
  })
  const screenshotPath = testInfo.outputPath("centropy-owner-login.png")
  const proofPath = testInfo.outputPath("centropy-owner-login.proof.json")
  try {
    await page.goto("/centropy/login")
    await expect(page.getByRole("heading", { name: "Sign in to CENTROPY" })).toBeVisible()
    observed.signInPage = true

    await page.getByLabel("Email").fill(email!)
    await page.getByLabel("Password").fill(password!)
    const meResponse = page.waitForResponse(response => isOwnerRead(response.request()))
    await page.getByRole("button", { name: "Sign in", exact: true }).click()
    observed.submitted = true
    const me = await meResponse
    observed.ownerMeStatus = me.status()
    expect(me.status()).toBe(200)
    expect(await me.json()).toMatchObject({ role: "owner" })
    observed.ownerRole = "owner"
    const ownerSession = await sessionOn(me.request())
    await expect(homeHeading).toBeVisible()
    observed.authenticatedShell = true

    // The disposable dev server compiles the initial data routes on demand.
    await expect.poll(() => [...initialHomeReads], {
      message: "Initial home reads finish before the reload",
      timeout: 32_000,
    }).toEqual([])

    let reloadCommitted = false
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) reloadCommitted = true
    })
    const reloadStarted = performance.now()
    // Only accept an owner read started by the reloaded document. The prior
    // page can still have an identity request in flight when reload begins.
    const restoredOwner = page.waitForRequest(request => reloadCommitted && isOwnerRead(request), { timeout: 45_000 })
      .then(async request => {
        const response = await request.response()
        observed.reloadOwnerMeStatus = response?.status() ?? null
        observed.reloadOwnerMeMs = Math.round(performance.now() - reloadStarted)
        if (!response) throw new Error("The reloaded page did not receive an owner identity response")
        expect(response.status()).toBe(200)
        return sessionOn(request)
      })
    const [restored] = await Promise.all([
      restoredOwner,
      page.reload().then(response => {
        observed.reloadDocumentStatus = response?.status() ?? null
        observed.reloadDocumentMs = Math.round(performance.now() - reloadStarted)
        expect(response?.ok()).toBe(true)
      }),
    ])
    expect(restored).toEqual(ownerSession)
    observed.reloadSameSession = true
    await expect(homeHeading).toBeVisible()
    observed.restoredAfterReload = true
  } finally {
    const screenshot = await page.screenshot({ path: screenshotPath, fullPage: true, animations: "disabled" }).catch(() => null)
    const proof = {
      schema: "finnor.centropy.e2e-proof/v1",
      flow: "owner_sign_in_and_reload",
      capturedAt: new Date().toISOString(),
      baseUrl: testInfo.project.use.baseURL ?? null,
      actorEmail: email,
      observed,
      screenshotSha256: screenshot ? createHash("sha256").update(screenshot).digest("hex") : null,
      reproduce: {
        command: "npx playwright test e2e/centropy-owner-login.spec.ts --project=desktop-chromium",
        requiredEnvironment: ["TEST_OWNER_EMAIL", "TEST_OWNER_PASSWORD", "PLAYWRIGHT_BASE_URL or local Next server"],
      },
    }
    await writeFile(proofPath, JSON.stringify(proof, null, 2) + "\n")
    await testInfo.attach("centropy-owner-login-proof", { path: proofPath, contentType: "application/json" })
    if (screenshot) await testInfo.attach("centropy-owner-login-screenshot", { path: screenshotPath, contentType: "image/png" })
  }
})
