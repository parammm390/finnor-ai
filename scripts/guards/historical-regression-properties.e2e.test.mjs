import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const audit = fileURLToPath(new URL("../audits/historical-regression-properties.mjs", import.meta.url))

test("historical properties survive renames and are required for each newly declared fix", t => {
  const repo = mkdtempSync(join(tmpdir(), "finnor-property-history-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  const commit = message => {
    git("add", ".")
    git("commit", "-qm", message)
    return git("rev-parse", "HEAD")
  }
  const check = base => spawnSync(process.execPath, [audit, "--check-from", base], { cwd: repo, encoding: "utf8" })
  const property = (marker, title) => ["// " + marker, 'test("' + title + '", () => {});', ""].join("\n")
  git("init", "-q")
  git("config", "user.name", "Property fixture")
  git("config", "user.email", "fixture@example.invalid")
  mkdirSync(join(repo, "src"))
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
