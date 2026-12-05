import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const guard = fileURLToPath(new URL("markdown-links.mjs", import.meta.url))

test("checks introduced links and regressions when an old destination is removed", t => {
  const cwd = mkdtempSync(join(tmpdir(), "finnor-markdown-links-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  git("init", "-q")
  git("config", "user.name", "Link test")
  git("config", "user.email", "links@example.invalid")
  const put = (file, body) => writeFileSync(join(cwd, file), body)
  const commit = message => {
    git("add", "-A")
    git("commit", "-qm", message)
    return git("rev-parse", "HEAD")
  }
  const check = (base, head) => spawnSync(process.execPath, [guard, base, head], { cwd, encoding: "utf8" })
  mkdirSync(join(cwd, "docs"))
  mkdirSync(join(cwd, "images"))
  put("docs/guide.md", "# Guide\n")
  put("images/plot 1.svg", "<svg/>")
  const original = "[Guide](docs/guide.md#guide)\n[Existing typo](old.md)\n"
  put("README.md", original)
  const base = commit("Document existing paths")
  put("README.md", original + [
    "![Plot](images/plot%201.svg)",
    "[Plot with title](<images/plot 1.svg> \"Plot\")",
    "[Directory](docs/)",
    "[Website](https://example.invalid/missing)",
    "[Anchor](#guide)",
    "```md",
    "[Example](sample.md)",
    "```",
    "",
  ].join("\n"))
  const valid = commit("Use valid links")
  assert.equal(check(base, valid).status, 0)

  put("docs/extra.md", "[Missing](../absent.md)\n")
  const invalid = check(valid, commit("Link to a missing file"))
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /docs\/extra\.md:1: .*\.\.\/absent\.md/)

  git("rm", "docs/guide.md")
  const pruned = check(valid, commit("Prune a linked document"))
  assert.equal(pruned.status, 1)
  assert.match(pruned.stderr, /README\.md:1: .*docs\/guide\.md#guide/)
  assert.doesNotMatch(pruned.stderr, /old\.md|sample\.md/)
})
