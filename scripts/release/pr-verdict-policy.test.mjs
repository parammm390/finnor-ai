import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { classifyPullRequestFiles, decodeChangedFiles, encodeChangedFiles, evaluateRequiredPrVerdict, requiresSourceChecks } from "./pr-verdict-policy.mjs"
import { evaluateDependencyScan } from "./verify-dependency-scan.mjs"

function evaluate(files, results = {}) {
  const scope = classifyPullRequestFiles(files)
  return evaluateRequiredPrVerdict({
    files,
    classifyResult: "success",
    sourceResult: requiresSourceChecks(files, scope) ? "success" : "skipped",
    backendApplicable: scope.backend,
    backendResult: scope.backend ? "success" : "skipped",
    rootApplicable: scope.root,
    rootResult: scope.root ? "success" : "skipped",
    dependencyApplicable: scope.dependencies,
    securityResult: "success",
    replayResult: scope.backend ? "success" : "skipped",
    readinessResult: scope.backend ? "success" : "skipped",
    ...results,
  })
}

test("docs-only and unrelated pull requests still receive a passing verdict with explicit N/A", () => {
  for (const files of [["README.md"], ["docs/architecture.md"], ["LICENSE"]]) {
    const { verdict, failures } = evaluate(files)
    assert.equal(verdict.verdict, "PASS")
    assert.deepEqual(failures, [])
    assert.deepEqual(verdict.gates.backend, { applicability: "N/A", result: "not_applicable" })
    assert.deepEqual(verdict.gates.root, { applicability: "N/A", result: "not_applicable" })
    assert.deepEqual(verdict.gates.gitleaks, { applicability: "REQUIRED_EVERY_PR", result: "success" })
  }
})

test("system contract documents require source checks without requiring runtime checks", () => {
  for (const path of ["README.md", "AGENTS.md", "docs/release/system-contract-map.md", "docs/release/private-equity-phase4.md"]) {
    const files = [path]
    assert.equal(requiresSourceChecks(files, classifyPullRequestFiles(files)), true, path)
    const { verdict, failures } = evaluate(files, { sourceResult: "skipped" })
    assert.deepEqual(failures, ["source checks"], path)
    assert.equal(verdict.gates.backend.applicability, "N/A")
    assert.equal(verdict.gates.root.applicability, "N/A")
  }
  assert.equal(requiresSourceChecks(["docs/architecture.md"], classifyPullRequestFiles(["docs/architecture.md"])), false)
})

test("backend, root, workflow, and dependency scopes select only their applicable gates", () => {
  for (const file of [".dockerignore", "vendor/finnor-picomatch-4.0.7-finnor.1.tgz"]) {
    assert.equal(classifyPullRequestFiles([file]).backend, true)
  }
  assert.deepEqual(classifyPullRequestFiles(["finnor-os/apps/api/index.ts"]), { backend: true, root: false, dependencies: false })
  assert.deepEqual(classifyPullRequestFiles(["src/app/page.tsx"]), { backend: false, root: true, dependencies: false })
  assert.deepEqual(classifyPullRequestFiles([".github/workflows/new.yml"]), { backend: true, root: true, dependencies: false })
  assert.deepEqual(classifyPullRequestFiles(["package-lock.json"]), { backend: true, root: true, dependencies: true })
  for (const path of ["finnor-os/scripts/r3/requirements.lock", "finnor-os/scripts/r3/upstream-requirements.lock"]) {
    assert.deepEqual(classifyPullRequestFiles([path]), { backend: true, root: false, dependencies: true })
  }
})

test("an applicable failure or universal secret-scan failure fails the stable verdict", () => {
  assert.deepEqual(evaluate(["finnor-os/index.ts"], { backendResult: "failure" }).failures, ["backend"])
  assert.deepEqual(evaluate(["README.md"], { securityResult: "failure" }).failures, ["universal security/gitleaks"])
})

test("native Rust dependency and toolchain changes require the dependency gate", () => {
  for (const name of ["Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml", ".cargo/config.toml"]) {
    const path = `finnor-os/packages/epistemic-runtime/native/z4-execution-proof/${name}`
    assert.equal(classifyPullRequestFiles([path]).dependencies, true, path)
  }
  assert.equal(classifyPullRequestFiles(["finnor-os/packages/epistemic-runtime/native/z4-execution-proof/src/main.rs"]).dependencies, false)
})

test("dependency review scans the adopted Z4 Rust lockfile", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/security.yml", import.meta.url), "utf8")
  assert.match(workflow, /--lockfile=finnor-os\/packages\/epistemic-runtime\/native\/z4-execution-proof\/Cargo\.lock(?:\s|$)/)
})

test("dependency policy changes run the dependency gate", () => {
  assert.equal(classifyPullRequestFiles([".github/workflows/security.yml"]).dependencies, true)
  assert.equal(classifyPullRequestFiles(["scripts/release/verify-dependency-scan.mjs"]).dependencies, true)
})

test("OSV keeps the reviewed RustSec notice visible and blocks other matching findings", () => {
  const id = "RUSTSEC-2025-0141"
  const report = { results: [{
    source: { type: "lockfile", path: "finnor-os/packages/epistemic-runtime/native/z4-execution-proof/Cargo.lock" },
    packages: [{
      package: { name: "bincode", version: "2.0.1", ecosystem: "crates.io" },
      vulnerabilities: [{ id, affected: [{
        package: { name: "bincode", ecosystem: "crates.io" },
        database_specific: { informational: "unmaintained", source: `https://github.com/rustsec/advisory-db/blob/osv/crates/${id}.json` },
      }] }],
    }],
  }] }
  const finding = 'RUSTSEC-2025-0141 "bincode" "2.0.1"'
  assert.deepEqual(evaluateDependencyScan(report, "1"), { warnings: [finding], failures: [] })
  for (const change of [
    result => { result.source.path = "other/Cargo.lock" },
    result => { result.packages[0].package.version = "2.0.2" },
    result => { result.packages[0].vulnerabilities[0].aliases = ["GHSA-example"] },
    result => { result.packages[0].vulnerabilities[0].affected[0].database_specific.informational = null },
    result => { result.packages[0].vulnerabilities[0].affected[0].database_specific.cvss = "CVSS:3.1" },
  ]) {
    const changed = structuredClone(report)
    change(changed.results[0])
    assert.equal(evaluateDependencyScan(changed, "1").failures.length, 1)
  }
  assert.throws(() => evaluateDependencyScan(report, "0"), /disagree/)
  assert.throws(() => evaluateDependencyScan({ results: [] }, "1"), /disagree/)
  assert.throws(() => evaluateDependencyScan({ results: [] }, "128"), /invalid/)
})

test("changed-file evidence is lossless even for unusual Git filenames", () => {
  const files = ["docs/name with spaces.md", "docs/line\nbreak.md", "finnor-os/ü.ts"]
  assert.deepEqual(decodeChangedFiles(encodeChangedFiles(files)), files)
  assert.throws(() => decodeChangedFiles(Buffer.from("{}", "utf8").toString("base64")), /invalid/)
})

test("lost scope outputs cannot make a required gate inapplicable", () => {
  for (const key of ["backendApplicable", "rootApplicable", "dependencyApplicable"]) {
    for (const value of [false, undefined]) {
      const result = evaluate(["package-lock.json"], { [key]: value })
      assert.equal(result.verdict.verdict, "FAIL")
      assert.deepEqual(result.failures, ["scope disagrees with changed files"])
    }
  }
})

// Regression: cc48282b 7f38de45 2dde0d3d 5e860eb3 10c6ea6e
test("the PR verdict requires every applicable gate for every combination of changed surfaces and failed gates", () => {
  const paths = [
    ["docs/review notes.md", []],
    ["finnor-os/apps/worker/src/queue.ts", ["backend"]],
    ["src/app/overview.tsx", ["root"]],
    ["finnor-os/apps/api/app/api/activity/route.ts", ["backend", "root"]],
    ["package-lock.json", ["backend", "root", "dependencies"]],
    ["finnor-os/scripts/r3/requirements.lock", ["backend", "dependencies"]],
  ]
  const gates = ["classifyResult", "sourceResult", "backendResult", "rootResult", "securityResult", "replayResult", "readinessResult"]
  for (let mask = 0; mask < 2 ** paths.length; mask++) {
    const selected = paths.filter((_, i) => mask & (1 << i))
    const files = selected.map(([file]) => file)
    const expected = new Set(selected.flatMap(([, applies]) => applies))
    const scopes = Object.fromEntries(["backend", "root", "dependencies"].map(k => [k, expected.has(k)]))
    assert.deepEqual(classifyPullRequestFiles(files), scopes)
    assert.deepEqual(classifyPullRequestFiles([...files].reverse().concat(files)), scopes)
    const required = [true, scopes.backend || scopes.root, scopes.backend, scopes.root, true, scopes.backend, scopes.backend]
    for (let failed = 0; failed < 2 ** gates.length; failed++) {
      const results = Object.fromEntries(gates.map((gate, i) => [gate, failed & (1 << i) ? ["cancelled", "failure", "skipped"][i % 3] : "success"]))
      const shouldFail = required.some((needed, i) => needed && (failed & (1 << i)))
      assert.equal(evaluate(files, results).verdict.verdict, shouldFail ? "FAIL" : "PASS")
    }
  }
})

test("draft feedback cannot certify a missing build on transition to ready", () => {
  const files = ["package-lock.json"]
  const deferred = { backendResult: "skipped", rootResult: "skipped", replayResult: "skipped", readinessResult: "skipped" }
  const draft = { ...deferred, draft: true }
  assert.equal(evaluate(files, draft).verdict.verdict, "DRAFT_FEEDBACK_ONLY")
  assert.deepEqual(evaluate(files, deferred).failures, ["backend", "root", "Dealer Zero replay", "release readiness"])
  for (const check of ["sourceResult", "classifyResult", "securityResult", ...Object.keys(deferred)]) {
    for (const result of ["failure", "cancelled", undefined]) {
      assert.equal(evaluate(files, { ...draft, [check]: result }).verdict.verdict, "FAIL")
    }
  }
})

test("Phase W inputs outside the two package trees still require source diagnostics", () => {
  for (const path of ["packages/a.ts", "app/a.ts", "components/a.ts", "styles/a.css", "scope-postz/a.json",
    "scope-frontier5/x1-institutional-programme-compiler/verification-plan.json"]) {
    assert.deepEqual(evaluate([path], { draft: true, sourceResult: "skipped" }).failures, ["source checks"])
  }
})

test("every root file sent to the worker selects backend and ARM qualification", () => {
  const allowlist = readFileSync(new URL("../../finnor-os/Dockerfile.worker.dockerignore", import.meta.url), "utf8")
  const arm = readFileSync(new URL("../../.github/workflows/arm64-runtime-qualification.yml", import.meta.url), "utf8")
  const inputs = allowlist.split("\n").filter(line => line.startsWith("!") && !line.endsWith("/") && !line.startsWith("!finnor-os/"))
  assert.ok(inputs.length > 0)
  for (const line of inputs) {
    const file = line.slice(1)
    assert.equal(classifyPullRequestFiles([file]).backend, true, file)
    assert.ok(arm.includes('      - "' + file + '"'), file)
    assert.deepEqual(evaluate([file], { backendResult: "skipped" }).failures, ["backend"], file)
  }
})

test("shared configuration and storage changes cannot pass on one workspace alone", () => {
  for (const file of ["tsconfig.json", "finnor-os/tsconfig.base.json", "finnor-os/package-lock.json",
    "schema.sql", "data/schemas/input.json", "finnor-os/packages/db/migrations/rename.sql", ".github/workflows/new.yml"]) {
    const scope = classifyPullRequestFiles([file])
    assert.ok(scope.root && scope.backend, file)
    assert.deepEqual(evaluate([file], { backendResult: "failure", rootResult: "skipped" }).failures, ["backend", "root"], file)
  }
})

test("a new package manager needs an actual scanner before it can be approved", () => {
  for (const path of ["bun.lock", "finnor-os/bun.lockb", "yarn.lock", "pnpm-lock.yaml"]) {
    assert.deepEqual(classifyPullRequestFiles([path]), { backend: true, root: true, dependencies: true })
    assert.match(evaluate([path]).failures[0], /Register the new lockfile/)
  }
})
