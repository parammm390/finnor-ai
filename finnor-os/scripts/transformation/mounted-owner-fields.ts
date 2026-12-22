import { expect as browserExpect, type Locator, type Page } from "playwright/test"
import { ownerAreas } from "./owner-operation-boundaries"

const expect = browserExpect.configure({ timeout: 12_000 })

export async function verifyOwnerFields(desk: Locator, steps: string[]) {
  const area = desk.getByRole("combobox", { name: "Record area" })
  const task = desk.getByRole("combobox", { name: "Task" })
  await area.selectOption({ label: "Organization and workforce" })
  await task.selectOption({ label: "Record original transformation instructions" })
  await desk.getByRole("button", { name: "Add obligations", exact: true }).click()
  const obligationField = "original.organization.obligations.1."
  const consumed = desk.locator(`[data-workspace-field="${obligationField}consumedMinor:format"]`)
  const amount = desk.locator(`[data-workspace-field="${obligationField}consumedMinor.value"]`)
  await consumed.selectOption("0")
  await expect(amount).toBeVisible()
  await expect(amount).toHaveValue("")
  await amount.fill("137")
  await expect(amount).toHaveValue("137")
  await amount.clear()
  await expect(amount).toBeVisible()
  await expect(amount).toHaveValue("")
  await amount.fill("0")
  await expect(amount).toHaveValue("0")
  await consumed.selectOption("1")
  await expect(amount).toHaveCount(0)
  await consumed.selectOption("0")
  await expect(amount).toHaveValue("")
  await amount.fill("3200")
  await expect(amount).toHaveValue("3200")
  steps.push("Replaced an amount, entered zero, chose no value, then entered 3200 minor units. Nothing was submitted.")
  await task.selectOption({ label: "Register a transformation source" })
  const factName = desk.locator('[data-workspace-field="body:new-key"]')
  const factType = desk.locator('[data-workspace-field="body.amount:type"]')
  const factValue = desk.locator('[data-workspace-field="body.amount.value"]')
  await factName.fill("amount")
  await factName.press("Enter")
  await factType.selectOption("number")
  await expect(factValue).toHaveValue("")
  await factValue.fill("237")
  await factName.fill(" amount ")
  await factName.press("Enter")
  await expect(desk.getByRole("alert")).toContainText("already in use")
  await expect(factValue).toHaveValue("237")
  await factName.clear()
  await factValue.clear()
  await expect(factType).toHaveValue("number")
  await expect(factValue).toHaveValue("")
  await factValue.fill("0")
  await expect(factValue).toHaveValue("0")
  steps.push("A duplicate source field did not erase the entered amount. Blank and zero remained distinct.")
  await area.selectOption({ label: "Capacity and allocation" })
  await task.selectOption({ label: "Register a resource revision" })
  const expected = desk.locator('[data-workspace-field="expectedRef:format"]')
  const version = desk.locator('[data-workspace-field="expectedRef.value.version"]')
  await expected.selectOption("0")
  await version.fill("7")
  await expected.selectOption("1")
  await expect(expected).toHaveValue("1")
  await expect(version).toHaveCount(0)
  await expected.selectOption("0")
  await expect(version).toHaveValue("")
  await expected.selectOption("1")
  steps.push("Cleared an earlier resource reference and confirmed the old version was absent when reopening the record fields.")
  await area.selectOption({ label: "Workflow recovery" })
}

export async function verifyOwnerQueries(page: Page, desk: Locator, origin: string, workId: string, dealId: string, steps: string[]) {
  const area = desk.getByRole("combobox", { name: "Record area" })
  const task = desk.getByRole("combobox", { name: "Task" })
  const root = { entityType: "pe_deal", entityId: dealId }
  const operation = {
    meaning: "set-record-field", account: "fixture", entity: "fixture", field: "balance", unit: "currency",
    currency: "USD", value: null, tolerance: "0", priorRevision: '"1"', operationId: workId,
  }
  const queries: Record<string, Record<string, unknown>> = {
    "closing/ports": {},
    "company-brain/bilateral-context": { root },
    "company-brain/capital-formation-list": { workId },
    "company-brain/capital-formation-profiles": { workId },
    "company-brain/capital-program-list": { workId },
    "company-brain/institution-sources": { workId },
    "company-brain/interface-ports": { root, workId },
    "company-brain/interface-catalogue": { root, workId, operation },
    "company-brain/program-ports": { root },
    "company-brain/primary-context": { root },
  }
  const field = (name: string) => desk.locator(`[data-workspace-field="${name}"]`)
  const verified: string[] = []
  for (const section of await ownerAreas()) {
    for (const item of section.forms) {
      const path = item.routePattern
      if (!Object.hasOwn(queries, path)) continue
      expect(item.readOnly).toBe(true)
      await area.selectOption({ label: section.group })
      await task.selectOption(item.id)
      const body = queries[path]!
      if (body.workId) await field("workId").fill(workId)
      if (body.root) {
        await field("root.entityType").selectOption(root.entityType)
        await field("root.entityId").fill(root.entityId)
      }
      if (body.operation) {
        const account = field("operation.account")
        await account.fill("invalid account")
        expect(await account.evaluate(input => (input as HTMLInputElement).validity.patternMismatch)).toBe(true)
        for (const key of ["account", "entity", "field", "currency", "priorRevision", "operationId"] as const)
          await field("operation." + key).fill(operation[key])
        await field("operation.value:format").selectOption({ label: "No value" })
      }
      await desk.getByRole("button", { name: "Review query" }).click()
      const response = page.waitForResponse(r => r.url() === origin + "/api/centropy/" + path)
      await desk.getByRole("button", { name: "Read canonical result" }).click()
      const read = await response
      expect(read.status(), path).toBe(200)
      expect(read.request().postDataJSON(), path).toEqual(body)
      const first = Object.keys(await read.json())[0]
      if (!first) throw Error("No owner record fields returned for " + path)
      const result = desk.getByRole("status")
      await result.getByText("View full record").click()
      const label = first.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll(/[_-]/g, " ").replace(/\bId\b/gi, "reference")
      await expect(result.locator("dt").first()).toHaveText(label)
      verified.push(path)
    }
  }
  expect(verified.sort()).toEqual(Object.keys(queries).sort())
  steps.push("Ten signed owner queries matched their exact submitted fields and returned visible records for the selected Work or deal.")
}
