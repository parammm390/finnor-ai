import { execFileSync, spawnSync } from "node:child_process"
import { writeFileSync, existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, relative } from "node:path"
import { randomInt } from "node:crypto"

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
const list = (...args) =>
  git("diff", "--name-only", "--no-renames", "-z", ...args, "--")
    .split("\0")
    .filter(Boolean)
const version = () => {
  if (execFileSync("bun", ["--version"], { encoding: "utf8" }).trim() !== "1.5.0")
    throw Error("Install Bun 1.5.0 for the supplementary checks. Keep the pinned Node workspaces installed.")
}
function run(file, args, options = {}) {
  const p = spawnSync(file, args, { stdio: "inherit", ...options })
  if (p.error || p.status !== 0)
    throw Error("Reproduce with " + [file, ...args].map((a) => JSON.stringify(a)).join(" "))
}

function staged() {
  const tree = git("write-tree").trim()
  const paths = list("--cached", "--diff-filter=ACMRT").filter((p) => /\.[cm]?[jt]sx?$/.test(p))
  if (!paths.length) return
  version()
  const scratch = mkdtempSync(join(tmpdir(), "finnor-staged-"))
  try {
    for (const name of [".oxlintrc.json", ".oxfmtrc.json"]) {
      writeFileSync(join(scratch, name), git("cat-file", "blob", tree + ":.githooks/" + name))
    }
    let failed = false
    for (const path of paths) {
      const input = git("cat-file", "blob", tree + ":" + path)
      if (path.includes("\ufffd")) throw Error("Cannot verify a non-UTF8 path")
      const fmt = spawnSync(
        "bun",
        ["fmt", "--no-script", "--config=" + join(scratch, ".oxfmtrc.json"), "--stdin-filepath=" + path],
        { input, cwd: scratch, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 },
      )
      if (fmt.status !== 0 || fmt.stdout !== input) {
        failed = true
        console.error(
          path +
            ":1: Format the staged version with bun fmt --no-script --config=.githooks/.oxfmtrc.json, then stage only the intended edits.",
        )
      }
      const lint = spawnSync(
        "bun",
        ["lint", "--no-script", "--config=" + join(scratch, ".oxlintrc.json"), "--stdin", "--stdin-filename=" + path],
        { input, cwd: scratch, stdio: ["pipe", "inherit", "inherit"] },
      )
      if (lint.status !== 0) failed = true
    }
    if (git("write-tree").trim() !== tree) throw Error("The index changed during verification.")
    if (failed) throw Error("Resolve the staged diagnostics. No working files or index entries were rewritten.")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function clean(head) {
  if (git("rev-parse", "HEAD").trim() !== head || git("status", "--porcelain", "--untracked-files=normal"))
    throw Error("Check out the exact commit and clean the working tree before pushing.")
}

function outgoing() {
  const updates = readFileSync(0, "utf8").trim().split("\n").filter(Boolean)
  const heads = updates.map((row) => row.split(" ")[1]).filter((sha) => !/^0{40}$/.test(sha))
  if (!heads.length) return
  const head = git("rev-parse", "HEAD").trim()
  if (heads.some((sha) => sha !== head)) throw Error("Push one checked-out revision at a time.")
  clean(head)
  const bases = new Set([git("merge-base", "refs/remotes/origin/main", head).trim()])
  for (const row of updates) {
    const [, sha, , old] = row.split(" ")
    if (sha === head && !/^0{40}$/.test(old)) {
      git("merge-base", "--is-ancestor", old, head)
      bases.add(old)
    }
  }
  const changes = [...new Set([...bases].flatMap((base) => list(base, head)))]
  if (!changes.length) return
  version()
  const shared = changes.some((p) =>
    /(^|\/)(package(-lock)?\.json|tsconfig[^/]*\.json|.*schema.*|.*\.lock|\.npmrc|.*config\.[cm]?[jt]s)$|(^|\/)(migrations|schemas|vendor|scripts)\/|^\.(github|githooks)\//.test(
      p,
    ),
  )
  const uncertain =
    changes.some((p) => /[^a-zA-Z0-9._/@-]/.test(p)) ||
    [...bases].some((base) => list("--diff-filter=DT", base, head).length > 0)
  // Both TypeScript graphs contain imports across the workspace boundary.
  // Only a test file confined to one graph can omit the other graph.
  const backend = shared || uncertain || changes.some((p) => !/^src\/.*\.(test|spec)\.tsx?$/.test(p))
  const root = shared || uncertain || changes.some((p) => !/^finnor-os\/tests\/.*\.test\.ts$/.test(p))
  const check = ["check", "--no-script", "--no-pretty", "--all", "-i", "--threads=4", "-p"]
  if (root) run("bun", [...check, "tsconfig.json"])
  if (backend) {
    if (!existsSync("finnor-os/apps/console/app/globals.css")) throw Error("Missing console stylesheet")
    run("bun", [...check, ".githooks/tsconfig.json"])
  }
  const base = [...bases][0]
  const full =
    shared || uncertain || bases.size !== 1 || changes.length !== 1 || !/\.(test|spec)\.tsx?$/.test(changes[0])
  const args = full ? [] : ["--changed=" + base]
  if (root)
    run(process.execPath, [".githooks/verify.mjs", "tests", ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true", NODE_ENV: "test" },
    })
  if (backend) run("bash", [".githooks/backend", ...args])
  clean(head)
}

// Keep the existing Vitest discovery and aliases. An empty related set cannot
// count as passing coverage. Check the full inventory in that case.
async function tests() {
  const vitest = resolve("node_modules/.bin/vitest")
  const dir = mkdtempSync(join(tmpdir(), "finnor-local-"))
  try {
    let selected = process.argv.slice(3)
    const plan = () =>
      JSON.parse(
        execFileSync(vitest, ["list", "--filesOnly", "--json", ...selected], {
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        }),
      )
    let files = plan()
    if (selected.length && !files.length) {
      selected = []
      files = plan()
    }
    if (!Array.isArray(files) || !files.length || files.some((f) => typeof f.file !== "string"))
      throw Error("Expected a nonempty Vitest file list")
    const file = join(dir, "cases.json")
    const seed = randomInt(1, 2147483647)
    run(vitest, [
      "run",
      ...selected,
      "--sequence.shuffle",
      "--sequence.seed=" + seed,
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=" + file,
      "--passWithNoTests=false",
    ])
    const report = JSON.parse(readFileSync(file, "utf8"))
    const actual = report.testResults.map((t) => resolve(t.name)).sort()
    const planned = files.map((f) => resolve(f.file)).sort()
    if (new Set(planned).size !== planned.length || JSON.stringify(actual) !== JSON.stringify(planned))
      throw Error("Test inventory mismatch")
    if (existsSync("tests/integration/p2-postgres-transient.test.ts")) {
      const { verifyTestExecution } = await import("../scripts/release/verify-test-execution.mjs")
      const inventory = {
        schema: "finnor.ci-shard-coverage.v1",
        status: "PASS",
        lists: [{ shard: "local", files: planned.map((f) => relative(process.cwd(), f)) }],
      }
      const summary = verifyTestExecution({ report, inventory, shard: "local" })
      if (summary.optional.length)
        console.warn("Pending separate qualification, outside local coverage", summary.optional)
      console.log("Local backend cases passed", summary.passed, "seed", seed)
      return
    }
    if (
      !report.success ||
      !report.numTotalTests ||
      report.numTotalTests !== report.numPassedTests ||
      report.testResults.some(
        (r) => !r.assertionResults.length || r.assertionResults.some((t) => t.status !== "passed"),
      )
    )
      throw Error("Incomplete local execution, seed " + seed + ". Check service and suite prerequisites.")
    console.log("Passed", report.numPassedTests, "cases in", report.testResults.length, "files with seed", seed)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

try {
  const mode = process.argv[2]
  if (mode === "staged") staged()
  else if (mode === "outgoing") outgoing()
  else if (mode === "tests") await tests()
  else throw Error("Unknown check")
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
