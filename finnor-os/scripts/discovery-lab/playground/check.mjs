// node scripts/discovery-lab/playground/check.mjs <built HTML> [screenshot directory]
import { chromium } from "playwright"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import assert from "node:assert/strict"

const [file, directory] = process.argv.slice(2)
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
try {
  const page = await browser.newPage({ offline: true })
  const errors = []
  page.on("request", request => errors.push(request.url()))
  page.on("pageerror", error => errors.push(error.message))
  page.on("console", entry => { if (entry.type() === "error") errors.push(entry.text()) })
  await page.setContent(await readFile(file, "utf8"))
  const expect = async (selector, text) => {
    const actual = await page.locator(selector).innerText()
    assert.ok(actual.includes(text), selector + " expected " + text + ", got " + actual)
  }
  const widthOK = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    await widthOK()
    await expect(".amount", "$29,650")
    await expect(".compare", "+$23,650")
    await expect(".summary", "$2,450")
    if (directory && [1440, 390].includes(width)) {
      await page.screenshot({ path: join(directory, "Centropy-" + width + ".png"), fullPage: true })
    }
  }
  const set = async (key, value) => page.locator(`[data-path="${key}"]`).fill(value)
  const toggle = page.getByRole("switch", { name: "Orders Atlas · Split" })
  await toggle.press("Space")
  await expect(".amount", "$6,000")
  await expect(".breakdown", "Splitting is off")
  await toggle.press("Space")
  await set("lots.0.held", "2")
  await expect(".amount", "$6,000")
  await set("lots.0.held", "7")
  await expect("#invalid", "exceeds stock")
  assert.equal(await page.locator("#decision").innerText(), "")
  await set("lots.0.held", "1")
  await set("requests.0.dueDay", "1")
  await expect(".amount", "$6,000")
  await set("requests.0.dueDay", "2")
  await set("lanes.1.unitCostCents", "250.01")
  await expect(".amount", "$29,649.97")
  await page.locator("#cash").fill("27550.03")
  await expect(".amount", "$23,649.97")
  await page.locator("#cash").fill("13999.99")
  await expect("#headline", "No positive contribution")
  await page.locator("#cash").fill("13999.999")
  await expect("#invalid", "decimal places")
  await page.locator("#reset").click()
  await expect(".amount", "$29,650")
  await page.locator("#open").click()
  const data = JSON.parse(await page.locator("#example").textContent())
  const load = body => page.locator("#file").setInputFiles({
    name: "snapshot.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(body)),
  })
  await load({ ...data, currency: "EUR" })
  await page.locator("#error:not(:empty)").waitFor()
  await expect("#error", "currency")
  const label = "<img src='https://invalid.example'>" + "X".repeat(185)
  await load({ ...data, source: label })
  await page.locator("#load").waitFor({ state: "hidden" })
  await expect("#source", label)
  assert.equal(await page.locator("#source img").count(), 0)
  await expect("#headline", "No positive contribution")
  await page.locator("#cash").fill("44000")
  await expect(".amount", "$29,650")
  await widthOK()
  const testTerms = async () => {
    await page.locator("#investigate").click()
    await page.locator("#alternative small").waitFor()
    await widthOK()
  }
  await testTerms()
  await expect("#alternative", "No extra contribution")
  await page.locator("#blocked").click()
  await expect(".amount", "$6,000")
  await expect("#alternative", "Demo loaded")
  await testTerms()
  for (const text of ["+$23,650 before fees", "$2,450", "Neither helps alone", "Atlas accepts split delivery",
    "S1 offers one more freight slot", "Tested 15 of 15"]) await expect("#alternative", text)
  await page.locator("#alternative summary").click()
  await expect("#alternative", "3 units from Salem via S1")
  await expect(".amount", "$6,000")
  assert.equal(await toggle.isChecked(), false)
  assert.equal(await page.locator('[data-path="lanes.1.capacity"]').inputValue(), "2")
  if (directory) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.screenshot({ path: join(directory, "Centropy-terms.png"), fullPage: true })
  }
  await page.locator("#cash").fill("100000")
  assert.equal(await page.locator("#alternative").innerText(), "")
  await testTerms()
  await expect("#alternative", "$23,649.99")
  await set("lots.0.held", "9")
  assert.equal(await page.locator("#alternative").innerText(), "")
  assert.ok(await page.locator("#investigate").isDisabled())
  await page.locator("#reset").click()
  await expect(".amount", "$29,650")
  if (await page.locator("#replay").isVisible()) {
    await page.locator("#replay summary").click()
    const cases = await page.locator("#cases button").all()
    const categories = new Set()
    for (const button of cases) {
      await button.click()
      await expect("#headline", "benchmark are hidden")
      assert.equal(await page.locator("#reference").innerText(), "")
      assert.equal(await page.locator("#decision").innerText(), "")
      assert.ok(await page.locator("#investigate").isHidden())
      await page.locator("#reveal").click()
      await expect("#reference", "Recorded optimum")
      if ((await page.locator("#headline").innerText()).includes("Limit reached")) {
        categories.add("limited")
        await page.locator("#investigate").click()
        await page.locator("#alternative").getByText(/current search hit its limit/).waitFor()
      } else {
        await expect("#reference", "matched it")
        await testTerms()
        const text = await page.locator("#alternative").innerText()
        categories.add(text.includes("Neither helps alone") ? "pair" : text.includes("No extra contribution") ? "none" : "single")
      }
      await page.locator("#cash").fill("999999999")
      await expect("#reference", "Inputs changed")
      await page.locator("#restore").click()
      await expect("#headline", "benchmark are hidden")
    }
    console.log("Replayed cases", cases.length, [...categories])
    if (cases.length === 4) for (const kind of ["none", "single", "pair"]) assert.ok(categories.has(kind))
    await page.setViewportSize({ width: 320, height: 800 })
    await widthOK()
    await page.locator("#reveal").click()
    await widthOK()
    await page.locator("#reset").click()
    await expect(".amount", "$29,650")
    assert.ok(await page.locator("#trial").isHidden())
  }
  assert.deepEqual(errors, [])
  console.log("Offline review, edits, exact cents, no-go, import, paired terms, fee bounds, reset and five widths passed.")
} finally {
  await browser.close()
}
