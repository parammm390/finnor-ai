import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { Client } from "pg"
import { expect } from "playwright/test"
import type { DurableObligation } from "@finnor/shared-types"
import { browserHttpFixture } from "../v2/browser-http-fixture.mts"
import { signIn, withMountedWorkspace } from "./mounted-financial-explanation"
import { ownerAreas } from "./owner-operation-boundaries"

export async function verifyMountedObligation(admin: Client, output: string, obligation: DurableObligation) {
  const { tenantId, principalId, allocationRef, preparationRef, consumptionRef, ref: obligationRef } = obligation
  const peer = randomUUID()
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",
    [peer, tenantId, peer + "@test.invalid"])
  const http = await browserHttpFixture(admin, tenantId, principalId, peer)
  try {
    const tasks = (await ownerAreas()).flatMap(area => area.forms.map(task => ({ ...task, group: area.group })))
    const routes = ["allocations/read", "allocations/validate", "obligations/read", "obligations/read-commitment",
      "obligations/validate", "obligations/budget-status", "obligations/prepare", "obligations/read-execution-handoff"]
    const report: Array<{ route: string; status: number; serverState?: string; actualReference: true; requestMatched: true; verifiedDisplay: true }> = []
    await withMountedWorkspace({ output, authOrigin: http.authOrigin, apiOrigin: http.origin, email: http.loginEmail },
      async ({ page, origin, steps, pageErrors }) => {
        const foreign = await http.request("obligations/read-commitment", { obligationRef }, "other")
        expect([403, 404]).toContain(foreign.status)
        expect(foreign.body).not.toHaveProperty("commitmentReceipt")
        steps.push("A different owner in the same tenant could not read the commitment.")
        await signIn(page, origin, http.loginEmail)
        await page.goto(origin + "/centropy?view=work")
        await page.getByText("Review owner operations", { exact: true }).click()
        const desk = page.getByRole("region", { name: "Owner operations" })
        for (const route of routes) {
          const task = tasks.find(item => item.routePattern === route)!
          const body = route.startsWith("allocations/") ? { allocationRef }
            : route === "obligations/prepare" ? { preparationRef, allocationRef, consumptionRef } : { obligationRef }
          await desk.getByRole("combobox", { name: "Record area" }).selectOption({ label: task.group })
          await desk.getByRole("combobox", { name: "Task" }).selectOption({ value: task.id })
          for (const [field, ref] of Object.entries(body)) {
            for (const [key, value] of Object.entries(ref)) {
              await desk.locator('[data-workspace-field="' + field + '.' + key + '"]').fill(String(value))
            }
          }
          await desk.getByRole("button", { name: task.readOnly ? "Review query" : "Review record change", exact: true }).click()
          if (!task.readOnly) await desk.getByRole("checkbox", { name: "I reviewed this exact record change." }).check()
          const received = page.waitForResponse(r => r.url() === origin + "/api/centropy/" + route && r.request().method() === "POST")
          await desk.getByRole("button", { name: task.readOnly ? "Read canonical result" : "Record reviewed change", exact: true }).click()
          const response = await received
          expect(response.request().postDataJSON()).toEqual(body)
          expect(response.status(), route).toBe(200)
          const value = await response.json()
          const result = desk.getByRole("status")
          await expect(result).toBeInViewport()
          if (route === "obligations/read" || route === "obligations/prepare") {
            expect(value).toMatchObject({ ref: obligationRef, executionAuthorityGranted: false, status: "PREPARED_UNADMITTED" })
            await expect(result).toContainText("No execution authority")
          }
          if (route.endsWith("/validate")) {
            expect(value.status).toBe("STALE_INPUT")
            await expect(result).toContainText("Refresh the source")
          }
          if (route === "obligations/read-commitment") {
            expect(value).toMatchObject({ obligationRef, executionAuthorityGranted: false, settlementEstablished: false })
            await expect(result).toContainText("Settlement remains unconfirmed")
          }
          if (route === "obligations/read-execution-handoff") expect(value.handoff.obligation.ref).toEqual(obligationRef)
          if (route === "obligations/budget-status") await expect(result).toContainText("Cost is unmetered")
          if (route === "obligations/prepare" || route === "obligations/budget-status") {
            await page.screenshot({ path: resolve(output, "verified-" + route.split("/")[1] + ".png") })
          }
          report.push({ route, status: response.status(), serverState: value.status, actualReference: true,
            requestMatched: true, verifiedDisplay: true })
          steps.push(route + " returned 200 after review of the original reference.")
        }
        const count = await admin.query("SELECT count(*)::int AS n FROM finnor_os.s6_obligation_origins WHERE tenant_id=$1", [tenantId])
        expect(count.rows[0].n).toBe(1)
        steps.push("Replaying the same preparation left exactly one obligation origin.")
        expect(pageErrors).toEqual([])
        await writeFile(resolve(output, "live-owner.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
      })
  } finally {
    await http.close()
  }
}
