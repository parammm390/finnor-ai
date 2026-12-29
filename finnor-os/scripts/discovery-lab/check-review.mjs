import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
try {
  const page = await browser.newPage({offline:true});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => errors.push(r.url()));
  await page.setContent(await readFile(process.argv[2],"utf8"));
  for (const width of [320,390,768,1440]) {
    await page.setViewportSize({width,height:860});
    const tabs = await page.locator("nav button").all();
    assert.equal(tabs.length,5);
    for (const tab of tabs) {
      await tab.click();
      const article = page.locator("article:visible");
      assert.equal(await article.count(),1);
      assert.equal(await article.getAttribute("id"),await tab.getAttribute("aria-controls"));
      assert.equal(await article.locator("li").count(),5);
      assert.equal(await article.locator(".cards:visible").count(),0);
      await article.locator(".reveal > summary").click();
      assert.equal(await article.locator(".cards section:visible").count(),4);
      await article.locator(".trace summary").click();
      await article.locator(".cards details summary").first().click();
      assert.equal(await article.locator(".trace p:visible").count(),7);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    }
  }
  assert.deepEqual(errors,[]);
  console.log("Five blinded replays passed at four widths offline, including hidden answers, messages and verdicts.");
} finally {await browser.close()}
