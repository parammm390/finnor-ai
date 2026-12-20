import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { marketingPaths } from "./marketing-paths.mjs"
import { notifyIndexNow } from "./notify-indexnow.mjs"

const sha = "1".repeat(40)
const urls = marketingPaths.map(path => "https://finnorai.com" + (path === "/" ? "" : path))
function fixture(fault, status = 200) {
  const posts = []
  let revisionChecks = 0
  const send = async (url, init) => {
    if (init) {
      assert.equal(url, "https://api.indexnow.org/indexnow")
      assert.equal(init.method, "POST")
      const body = JSON.parse(init.body)
      assert.equal(body.host, "finnorai.com")
      assert.equal(await readFile(new URL("../public/" + body.key + ".txt", import.meta.url), "utf8"), body.key)
      posts.push(body.urlList)
      return new Response(null, { status })
    }
    const { origin, pathname } = new URL(url)
    assert.equal(origin, "https://finnorai.com")
    if (pathname === "/api/release") {
      revisionChecks++
      return Response.json({ service: "finnor-frontend", environment: "production", source: "github-actions",
        traceable: true, commitSha: fault === "changed" && revisionChecks === 2 ? "2".repeat(40) : sha })
    }
    if (pathname.endsWith(".txt")) return new Response(fault === "key" ? "wrong" : pathname.slice(1, -4))
    if (pathname === "/sitemap.xml") return new Response(urls.map(u => "<loc>" + u + "</loc>").join("") +
      (fault === "private" ? "<loc>https://finnorai.com/centropy</loc>" : ""))
    const canonical = pathname === "/" ? origin : url
    return new Response('<h1>Page</h1><link rel="canonical" href="' + (fault === "canonical" ? "https://example.com" : canonical) +
      '">' + (fault === "meta" ? '<meta name="robots" content="noindex">' : ""),
    { headers: fault === "header" ? { "X-Robots-Tag": "noindex" } : {}, status: fault === "missing" ? 404 : 200 })
  }
  return { posts, send }
}

test("preview never submits and only an unchanged public release can send its URLs", async () => {
  const { send, posts } = fixture()
  assert.equal((await notifyIndexNow(sha, marketingPaths, false, send)).state, "preview")
  assert.equal(posts.length, 0)
  assert.equal((await notifyIndexNow(sha, marketingPaths, true, send)).state, "accepted")
  assert.deepEqual(posts, [urls])
  const pending = fixture(null, 202)
  assert.equal((await notifyIndexNow(sha, ["/"], true, pending.send)).state, "key verification pending")
  assert.deepEqual(pending.posts, [["https://finnorai.com"]])
  await assert.rejects(notifyIndexNow(sha, ["/"], true, fixture(null, 429).send), /HTTP 429/)
})

test("a failed preflight never posts even a partial list", async () => {
  for (const fault of ["changed", "key", "private", "canonical", "meta", "header", "missing"]) {
    const { send, posts } = fixture(fault)
    await assert.rejects(notifyIndexNow(sha, ["/"], true, send))
    assert.equal(posts.length, 0)
  }
  for (const path of ["/api/release", "/centropy", "/?secret=1", "//example.com"]) {
    await assert.rejects(notifyIndexNow(sha, [path], true, fixture().send), /private path/)
  }
})
