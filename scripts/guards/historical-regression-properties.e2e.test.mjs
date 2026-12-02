import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const audit = fileURLToPath(new URL("../audits/historical-regression-properties.mjs", import.meta.url))

function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), "finnor-property-history-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  const commit = message => {
    git("add", ".")
    git("commit", "-qm", message)
    return git("rev-parse", "HEAD")
  }
  const check = base => spawnSync(process.execPath, [audit, "--check-from", base], { cwd: repo, encoding: "utf8" })
  git("init", "-q")
  git("config", "user.name", "Property fixture")
  git("config", "user.email", "fixture@example.invalid")
  mkdirSync(join(repo, "src"))
  return { repo, git, commit, check }
}
const property = (marker, title) => ["// " + marker, 'test("' + title + '", () => {});', ""].join("\n")

test("historical properties survive renames and are required for each newly declared fix", t => {
  const { repo, git, commit, check } = fixture(t)
  const original = join(repo, "src", "work.test.ts")
  writeFileSync(join(repo, "src", "work.ts"), "export const revision = 0\n")
  const initial = commit("Initial Work operation")
  const historical = property("Regression: " + initial, "conserves inputs")
  writeFileSync(original, historical)
  const base = commit("Register the initial property")
  writeFileSync(join(repo, "src", "work.ts"), "export const revision = 1\n")
  const repair = commit("fix(work): recover the latest input")
  assert.equal(check(base).status, 1)
  assert.match(check(base).stderr, /needs an executable regression property/)
  const both = historical + property("Regression: " + repair, "recovers inputs")
  writeFileSync(original, both)
  const registered = commit("Link recovery to its test")
  assert.equal(check(base).status, 0)
  git("mv", "src/work.test.ts", "src/recovery.test.ts")
  commit("Move the tests")
  assert.equal(check(registered).status, 0)
  const renamed = join(repo, "src", "recovery.test.ts")
  writeFileSync(renamed, historical)
  commit("Accidentally drop the recovery property")
  assert.equal(check(registered).status, 1)
  assert.match(check(registered).stderr, /lost its last regression property/)
  writeFileSync(renamed, both + property("Regression property", "preserves responses"))
  writeFileSync(join(repo, "src", "work.ts"), "export const revision = 2\n")
  const key = "src/recovery.test.ts#preserves responses"
  const established = commit("fix(work): preserve responses\n\nRegression-property: " + key)
  assert.equal(check(registered).status, 0)
  writeFileSync(join(repo, "src", "work.ts"), "export const revision = 3\n")
  commit("fix(work): preserve responses on retry\n\nRegression-property: " + key + " typo")
  assert.equal(check(established).status, 1)
  assert.match(check(established).stderr, /missing regression property/)
})

test("checks all sixteen combinations of reverting modified, added and deleted sources", t => {
  const { repo, commit, check } = fixture(t)
  const states = [
    ["a.ts", "export const a = 1", "export const a = 2"],
    ["b.ts", "export const b = 1", "export const b = 2"],
    ["added.ts", null, "export const added = true"],
    ["removed.ts", "export const previous = true", null],
  ]
  function setSources(mask) {
    for (const [index, [file, prior, fixed]] of states.entries()) {
      const path = join(repo, "src", file)
      const contents = mask & (1 << index) ? prior : fixed
      if (contents === null) rmSync(path, { force: true })
      else writeFileSync(path, contents + "\n")
    }
  }
  setSources(15)
  commit("Introduce the original implementation")
  setSources(0)
  writeFileSync(join(repo, "src", "state.test.ts"), property("Regression property", "preserves the total"))
  const fixed = commit("fix(state): preserve total\n\nRegression-property: src/state.test.ts#preserves the total")
  for (let mask = 0; mask < 16; mask++) {
    setSources(mask)
    writeFileSync(join(repo, "notes.md"), "trial " + mask)
    const head = commit("Exercise source configuration " + mask)
    const audit = check(fixed)
    assert.equal(audit.status, mask === 15 ? 1 : 0, audit.stderr)
    if (mask === 15) {
      assert.match(audit.stderr, /restores the exact pre-fix sources/)
      writeFileSync(join(repo, "notes.md"), "document the existing state")
      commit("Change unrelated documentation")
      assert.equal(check(head).status, 0)
    }
  }
})
