#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"

const { values: args } = parseArgs({ options: {
  "all-refs": { type: "boolean" }, "github-history": { type: "boolean" }, "require-linked-fixes": { type: "boolean" }, json: { type: "boolean" }, "check-from": { type: "string" },
} })
function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 })
}
const root = git("rev-parse", "--show-toplevel").trim()
process.chdir(root)
if (git("rev-parse", "--is-shallow-repository").trim() === "true") throw new Error("Full commit history is required")
if (args["all-refs"] && args["github-history"]) throw new Error("Choose one history scope")
const scope = args["github-history"] ? "github-branches-tags-and-pull-requests" : args["all-refs"] ? "all-local-refs" : "ancestors-of-head"
const revisions = args["github-history"] ? ["HEAD", "--glob=refs/remotes/origin/*", "--tags", "--glob=refs/finnor-audit/pull/*"] :
  args["all-refs"] ? ["--all"] : ["HEAD"]
if (args["github-history"] && !git("for-each-ref", "--count=1", "--format=%(refname)", "refs/finnor-audit/pull/").trim()) {
  throw new Error("Fetch the pull-request heads before using --github-history")
}
const log = git("log", ...revisions, "--raw", "--no-abbrev", "--no-renames", "-z", "--format=%x1e%H%x1f%P%x1f%s%x1f%(trailers:key=Regression-property,valueonly,separator=%x1d)")
const isTest = path => /(?:\.test\.|\.spec\.|(?:^|\/)test_[^/]+\.py$|(?:^|\/)verification\/)/.test(path)
// Only executable sources participate. Generated stamps, tests and documentation
// can change independently of the implementation of a repair.
function isRuntimeSource(path) {
  return !isTest(path) && !/(^|\/)(?:docs|tests?|fixtures|e2e|verification|node_modules|evidence|generated)\//.test(path) &&
    !/(?:^|[./-])generated(?:[./-]|$)/.test(path) &&
    (/\.(?:[cm]?[jt]sx?|py|sql|sh|rs|go|c|cpp|cs|java|kt|rb|lean)$/.test(path) ||
      /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || /(?:^|\/)Dockerfile(?:\.|$)/.test(path))
}
const preFixSources = new Map()
const history = log.split("\x1e").slice(1).map(record => {
  const [header, ...files] = record.split("\0")
  const [commit, parents, subject, rawTrailers] = header.split("\x1f")
  // Subjects are search hints. Untagged commits and merges can contain repairs.
  const fixSignal = /\b(fix(?:es|ed)?|bugs?|regressions?|repair(?:s|ed)?|incorrect|off.by.one|race|leak|deadlock|deadlocks)\b/i.test(subject)
  // --no-renames makes each raw record exactly one metadata field and one path.
  const paths = [], previous = []
  for (let i = 0; i + 1 < files.length; i += 2) {
    const [, , oldBlob, newBlob] = files[i].trim().split(" ")
    const path = files[i + 1]
    paths.push(path)
    if (oldBlob !== newBlob && isRuntimeSource(path)) {
      previous.push({ path, blob: /^0+$/.test(oldBlob) ? null : oldBlob })
    }
  }
  if (previous.some(file => file.blob !== null)) preFixSources.set(commit, previous)
  const touchedTests = paths.filter(isTest)
  const declaredFix = !parents.includes(" ") && /^fix(?:\([^)]*\))?!?(?:[:\s]|$)/i.test(subject) &&
    paths.some(p => !isTest(p) && !/^docs\/|\.(?:md|png|webp|webm)$/i.test(p))
  return { commit, merge: parents.includes(" "), subject, fixSignal, declaredFix, touchedTests,
    ...(fixSignal || declaredFix ? { changedFiles: paths } : {}),
    trailers: rawTrailers.trim().split("\x1d").filter(Boolean), properties: [] }
})
const commits = new Map(history.map(row => [row.commit, row]))
const links = new Map()
const named = new Map()
const patterns = ["*.test.ts", "*.test.tsx", "*.spec.ts", "*.spec.tsx", "*.test.mjs"]
const releaseCommand = existsSync("package.json") ? JSON.parse(readFileSync("package.json", "utf8")).scripts?.["test:release"] ?? "" : ""
const runnable = file => /^src\/.+\.(?:test|spec)\.tsx?$/.test(file) || /^finnor-os\/(?:tests|packages|apps)\/.+\.test\.ts$/.test(file) ||
  /^scripts\/guards\/[^/]+\.e2e\.test\.mjs$/.test(file) || releaseCommand.split(/\s+/).includes(file)
const tests = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns).split("\0").filter(f => f && existsSync(f))
for (const file of tests) {
  const lines = readFileSync(resolve(root, file), "utf8").split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const marker = /^\s*\/\/ Regression(?: property|: (.+))$/.exec(lines[i])
    if (!marker) continue
    if (!runnable(file)) throw new Error(file + " is outside the CI test commands")
    const name = /^\s*(?:it|test)\((?:"([^"]+)"|'([^']+)'),/.exec(lines[i + 1] ?? "")
    if (!name) throw new Error(`${file}:${i + 1}: put the regression origins immediately above a named runnable test`)
    const property = { file, line: i + 2, test: name[1] ?? name[2] }
    const key = file + "#" + property.test
    if (named.has(key)) throw new Error("Ambiguous property: " + key)
    named.set(key, property)
    for (const id of (marker[1] ?? "").split(/\s+/).filter(Boolean)) {
      if (!/^[0-9a-f]{8,40}$/.test(id)) throw new Error(`${file}:${i + 1}: invalid regression commit ${id}`)
      if (!links.has(id)) links.set(id, git("rev-parse", "--verify", id + "^{commit}").trim())
      const row = commits.get(links.get(id))
      if (!row) throw new Error(`${file}:${i + 1}: ${id} is outside the selected history`)
      row.properties.push(property)
    }
  }
}
for (const row of history) {
  for (const key of row.trailers) {
    const property = named.get(key)
    if (property && !row.properties.includes(property)) row.properties.push(property)
  }
}
const linked = history.filter(row => row.properties.length)
// A whole-source rollback can be recognized even when its behavioral test
// has yet to be reconstructed. Keep its coverage count independent.
const fingerprinted = history.filter(row => !row.merge && preFixSources.has(row.commit) &&
  (row.declaredFix || /^repair(?:[:(\s]|$)/i.test(row.subject) || row.properties.length))
function treeBlobs(revision) {
  return new Map(git("ls-tree", "-rz", revision).split("\0").filter(Boolean).map(entry => {
    const tab = entry.indexOf("\t")
    return [entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]]
  }))
}
const headBlobs = treeBlobs("HEAD")
const exactlyRestored = (sources, tree) => sources.every(({ path, blob }) => (tree.get(path) ?? null) === blob)
const restored = fingerprinted.filter(row => exactlyRestored(preFixSources.get(row.commit), headBlobs))
if (args.json) for (const row of fingerprinted) row.preFixSources = preFixSources.get(row.commit)
const summary = {
  head: git("rev-parse", "HEAD").trim(), scope,
  commits: history.length, linkedCommits: linked.length,
  namedProperties: new Set(linked.flatMap(r => r.properties.map(p => p.file + "#" + p.test))).size,
  unlinked: history.length - linked.length,
  exactSourceRollbackChecks: fingerprinted.length,
  alreadyAtPreFixSources: restored.length,
  unlinkedDeclaredCodeFixes: history.filter(r => !r.properties.length && r.declaredFix).length,
  unlinkedWithFixSignal: history.filter(r => !r.properties.length && r.fixSignal).length,
}
if (!summary.namedProperties) throw new Error("No historical properties found")
console.log(JSON.stringify(args.json ? { summary, history } : summary, null, 2))

if (args["require-linked-fixes"]) {
  const missing = history.filter(row => (row.fixSignal || row.declaredFix) && !row.properties.length)
  if (missing.length) {
    console.error(missing.length + " possible fix commits lack a linked behavioral property. See their IDs and changed files in --json.")
    process.exitCode = 1
  }
}

if (args["check-from"]) {
  if (!/^[0-9a-f]{7,40}$/i.test(args["check-from"])) throw new Error("--check-from needs a Git commit SHA")
  const base = git("merge-base", args["check-from"], "HEAD").trim()
  const baseBlobs = treeBlobs(base)
  const ancestors = scope === "ancestors-of-head" ? commits : new Set(git("rev-list", "HEAD").trim().split("\n"))
  for (const row of restored) {
    if (ancestors.has(row.commit) && !exactlyRestored(preFixSources.get(row.commit), baseBlobs)) {
      console.error("Change restores the exact pre-fix sources of " + row.commit + " (" + row.subject + ")")
      process.exitCode = 1
    }
  }
  const previous = spawnSync("git", ["grep", "-h", "-E", "^[[:space:]]*// Regression: [0-9a-f]", base, "--", ...patterns], { encoding: "utf8" })
  if (previous.status !== 0 && previous.status !== 1) throw new Error(previous.stderr || "Cannot inspect previous property links")
  const origins = new Set(previous.stdout.split(/\r?\n/).filter(Boolean).flatMap(line => line.trim().slice("// Regression: ".length).split(/\s+/)))
  for (const origin of origins) {
    const id = links.get(origin) ?? git("rev-parse", "--verify", origin + "^{commit}").trim()
    if (!commits.get(id)?.properties.length) {
      console.error(id + " lost its last regression property")
      process.exitCode = 1
    }
  }
  // A trailer stays in Git history when its test is deleted or moved.
  for (const row of history) if (row.trailers.length && !row.properties.length) {
    console.error(row.commit + " points to a missing regression property")
    process.exitCode = 1
  }
  const range = git("rev-list", base + "..HEAD").trim().split("\n").filter(Boolean)
  for (const id of range) {
    const row = commits.get(id)
    for (const key of row.trailers) if (!named.has(key)) {
      console.error(id + " points to a missing regression property: " + key)
      process.exitCode = 1
    }
    if (row.declaredFix && !row.properties.length) {
      console.error(id + " needs an executable regression property. Link the fix above its test or use a Regression-property trailer.")
      process.exitCode = 1
    }
  }
}
