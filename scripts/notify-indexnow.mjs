// Run after delivery. node scripts/notify-indexnow.mjs <live-sha> [--submit] [changed paths...]
// Default to a verified preview. No site credentials, remote input URLs or CI hooks.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { marketingPaths } from "./marketing-paths.mjs"

const host = "finnorai.com"
const origin = "https://" + host
// This public ownership proof must match the deployed root file byte for byte.
const proof = new URL("../public/4c985a90d033a318dfe3f3dbc27fdb98.txt", import.meta.url)
const key = readFileSync(proof, "utf8")
assert.match(key, /^[a-f0-9]{32}$/)
assert.ok(proof.pathname.endsWith("/" + key + ".txt"))
const absolute = path => origin + (path === "/" ? "" : path)
const request = (url, options) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15000) })

export async function notifyIndexNow(sha, paths, submit = false, send = request) {
  assert.match(sha, /^[0-9a-f]{40}$/)
  assert.ok(paths.length && new Set(paths).size === paths.length, "Specify distinct public paths")
  for (const path of paths) {
    assert.ok(marketingPaths.includes(path) && !/^\/(api|centropy)(\/|$)/.test(path), "Unknown or private path")
  }
  const read = async path => {
    const response = await send(origin + path)
    assert.equal(response.status, 200, path + " is unavailable")
    assert.doesNotMatch(response.headers.get("x-robots-tag") ?? "", /\b(noindex|none)\b/i, path)
    return response.text()
  }
  const verifyRelease = async () => {
    const live = JSON.parse(await read("/api/release"))
    assert.ok(live.commitSha === sha && live.service === "finnor-frontend" && live.traceable === true &&
      live.environment === "production" && live.source === "github-actions", "Expected release is not live")
  }
  await verifyRelease()
  assert.equal(await read("/" + key + ".txt"), key, "Public verification file mismatch")
  const sitemap = await read("/sitemap.xml")
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1])
  assert.deepEqual(urls.sort(), marketingPaths.map(absolute).sort(), "Sitemap differs from public inventory")
  for (const path of paths) {
    const html = await read(path)
    const tags = html.match(/<(?:link|meta)\b[^>]*>/gi) ?? []
    const links = tags.filter(t => /\brel=["']canonical["']/i.test(t))
    assert.equal(links.length, 1, "Expected one canonical for " + path)
    assert.equal(links[0].match(/\bhref=["']([^"']+)["']/i)?.[1], absolute(path), "Wrong canonical for " + path)
    for (const tag of tags.filter(t => /\bname=["'](?:robots|bingbot|googlebot)["']/i.test(t))) {
      assert.doesNotMatch(tag, /\b(noindex|none)\b/i, path)
    }
    assert.match(html, /<h1[\s>]/i, path)
  }
  await verifyRelease()
  const urlList = paths.map(absolute)
  if (!submit) return { state: "preview", sha, urlList }
  const response = await send("https://api.indexnow.org/indexnow", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host, key, urlList }),
  })
  assert.ok([200, 202].includes(response.status), "IndexNow returned HTTP " + response.status)
  return { state: response.status === 202 ? "key verification pending" : "accepted", status: response.status, sha, urlList }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [sha, ...args] = process.argv.slice(2)
  const submit = args[0] === "--submit"
  const selected = submit ? args.slice(1) : args
  console.log(JSON.stringify(await notifyIndexNow(sha, selected.length ? selected : marketingPaths, submit)))
}
