import assert from "node:assert/strict"
import { chromium } from "playwright"
import { marketingPaths } from "./marketing-paths.mjs"

const baseUrl = process.env.FINNOR_QA_URL ?? "http://127.0.0.1:3200"
const origin = "https://finnorai.com"
const browser = await chromium.launch({ headless: true })
try {
  const plain = await browser.newContext({ javaScriptEnabled: false })
  const enhanced = await browser.newContext()
  const before = await plain.newPage()
  const after = await enhanced.newPage()
  const sitemap = await plain.request.get(baseUrl + "/sitemap.xml")
  assert.equal(sitemap.status(), 200)
  const locations = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
  assert.deepEqual(locations.sort(), marketingPaths.map((p) => origin + (p === "/" ? "" : p)).sort())
  const titles = new Set()
  const descriptions = new Set()
  const sources = new Set()

  async function inspect(page, path) {
    const response = await page.goto(baseUrl + path, { waitUntil: "load" })
    assert.equal(response?.status(), 200, path)
    assert.equal(new URL(page.url()).pathname, path)
    assert.doesNotMatch(response.headers()["x-robots-tag"] || "", /noindex/i)
    const actual = await page.evaluate(() => {
      const meta = (key) => document.querySelector('meta[name="' + key + '"],meta[property="' + key + '"]')?.content
      const graph = [...document.querySelectorAll('script[type="application/ld+json"]')]
        .flatMap((script) => {
          const node = JSON.parse(script.textContent)
          return node["@graph"] ?? [node]
        })
      const article = document.querySelector("main article[data-guide]")
      return {
        title: document.title,
        description: meta("description"),
        og: [meta("og:title"), meta("og:description"), meta("og:url")],
        canonical: [...document.querySelectorAll('link[rel="canonical"]')].map((e) => e.getAttribute("href")),
        headings: [...document.querySelectorAll("main h1")].map((e) => e.innerText.trim()),
        index: [meta("robots"), meta("googlebot")].join(" "),
        graph,
        siteName: meta("og:site_name"),
        credit: document.querySelector("main + footer")?.innerText,
        main: document.querySelector("main")?.innerText.trim().length,
        evidence: article && ["header p", "#evidence table", "#method p", "#review p"].map((selector) =>
          article.querySelector(selector)?.innerText.trim()),
        links: [...document.querySelectorAll("main a[href^='/resources/']")].map((a) => a.href).sort(),
        files: [...document.querySelectorAll("main a[download]")].map(a => [a.download, a.getAttribute("href")]),
        faq: [...document.querySelectorAll("main details")].map((item) => [
          item.querySelector("summary")?.textContent.trim(), item.querySelector("p")?.textContent.trim(),
        ]),
      }
    })
    const url = origin + (path === "/" ? "" : path)
    assert.ok(actual.main > 100 && actual.headings.length === 1 && actual.headings[0], path)
    assert.ok(actual.title.length > 8 && actual.description?.length > 45, path)
    assert.deepEqual(actual.canonical, [url])
    assert.deepEqual(actual.og, [actual.title, actual.description, url])
    assert.doesNotMatch(actual.index, /noindex/i)
    assert.doesNotMatch([actual.title, actual.description, ...actual.og].join(" "), /public demo|missed[- ]call|dispatch ai|voice agent/i)
    const website = actual.graph.find(n => n["@type"] === "WebSite")
    assert.equal(actual.siteName, "Centropy by FINNOR", path)
    assert.equal(website?.name, actual.siteName, path)
    assert.equal(website?.publisher?.["@id"], origin + "/#organization", path)
    assert.ok(actual.credit?.includes(actual.siteName), path)
    assert.ok(actual.title.includes("FINNOR"), path)
    if (path === "/" || path === "/product") assert.ok(actual.title.includes(actual.siteName), path)
    const documents = actual.graph.filter((n) => ["WebPage", "CollectionPage", "FAQPage"].includes(n["@type"]))
    assert.equal(documents.length, 1, path)
    const doc = documents[0]
    assert.equal(doc["@id"], url + "#webpage")
    assert.equal(doc.url, url)
    assert.equal(doc.description, actual.description)
    assert.equal(doc.name, actual.title)
    assert.ok(actual.graph.some((n) => n["@type"] === "Organization" && n["@id"] === doc.publisher["@id"] && n.name === "FINNOR"))
    assert.ok(!actual.graph.some((n) => n.offers || n["@type"] === "Offer"), path)
    if (path === "/" || path === "/product") {
      const software = actual.graph.find((n) => n["@type"] === "SoftwareApplication")
      assert.equal(software?.applicationSubCategory, "Private Equity decision + execution infrastructure")
      assert.equal(software["@id"], doc.about["@id"])
    }
    if (path === "/pricing") assert.match(await page.locator("main").innerText(), /start around\s*\$30,000/i)
    if (path === "/faq") assert.deepEqual(doc.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]), actual.faq)
    if (actual.evidence) {
      assert.ok(actual.evidence.every(Boolean) && actual.files.length >= 2 && actual.links.length >= 2, path)
    }
    const { headings, evidence, links, files } = actual
    return { title: actual.title, description: actual.description, headings, evidence, links, files }
  }

  let guides = 0
  for (const path of marketingPaths) {
    const [initial, hydrated] = await Promise.all([inspect(before, path), inspect(after, path)])
    assert.deepEqual(hydrated, initial, path)
    assert.ok(!titles.has(initial.title) && !descriptions.has(initial.description), path)
    titles.add(initial.title)
    descriptions.add(initial.description)
    if (initial.evidence) guides++
    for (const [name, href] of initial.files) {
      if (href.startsWith("data:text/csv")) continue
      assert.match(name, /^[a-zA-Z0-9-]+\.csv$/)
      assert.equal(href, "/resources/files/v1/" + name)
      const response = await plain.request.get(baseUrl + href, { maxRedirects: 0 })
      assert.equal(response.status(), 200, href)
      assert.match(response.headers()["content-type"], /^text\/csv/i)
      assert.equal(response.headers()["x-robots-tag"], "noindex")
      assert.ok((await response.text()).trim().split("\r\n").length > 1, href)
      sources.add(name)
    }
  }
  assert.equal(guides, 11)
  assert.ok(sources.has("Deal-forecasts.csv"))
  assert.ok(sources.has("Deal-forecast-changes.csv"))
  assert.equal(sources.size, 32)
  console.log(JSON.stringify({ routeCount: titles.size, guides, files: sources.size, failedCount: 0 }))
} finally {
  await browser.close()
}
