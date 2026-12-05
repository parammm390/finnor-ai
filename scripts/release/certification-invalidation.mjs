/**
 * Replay source invalidations against committed production certification inputs.
 * Synthetic commits live in an isolated object database and temporary Git index.
 * No checkout, branch/ref update, real-index write, build, check reuse or release
 * authority is performed. The sole requested output is an invalidation report.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { canonical, digest, fileDigest, makePlan, runtimeInputs } from "./incremental-certification.mjs"

const SHA = /^[a-f0-9]{40}$/
const HARNESS = "scripts/release/certification-invalidation.mjs"
const VERIFIER = "scripts/release/incremental-certification.mjs"
const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const WIDE_COMPONENTS = [
  "workflow-governance", "source-types-generated", "backend-tests", "frontend-tests",
  "frontend-package", "runtime-package", "security", "readiness", "deployment-readback",
]
const FRESH_COMPONENTS = ["security", "readiness", "deployment-readback"]
const ENV_KEYS = [
  "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OPTIONAL_LOCKS",
  "GIT_DIR", "GIT_WORK_TREE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_DATE",
]
const requireValue = (condition, code) => assert.ok(condition, code)

function git(root, args, { input, binary = false, allowFailure = false } = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    input, encoding: binary ? undefined : "utf8", maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  })
  requireValue(allowFailure || result.status === 0, `INVALIDATION_GIT_${args[0].replaceAll("-", "_").toUpperCase()}_FAILED`)
  return binary ? result.stdout : result.stdout.trim()
}

function repositoryState(root) {
  const index = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  return {
    head: git(root, ["rev-parse", "HEAD"]),
    symbolicHead: git(root, ["symbolic-ref", "-q", "HEAD"], { allowFailure: true }),
    localRefs: git(root, ["for-each-ref", "--format=%(refname):%(objectname)", "refs/heads"]),
    indexDigest: existsSync(index) ? fileDigest(index) : null,
    worktreeStatus: git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], { binary: true }).toString("base64"),
  }
}

function replaceOnce(bytes, from, to) {
  const original = bytes.toString("utf8")
  requireValue(original.split(from).length === 2 && from !== to, "INVALIDATION_EXPECTED_EDIT_TARGET")
  return { bytes: Buffer.from(original.replace(from, to)), edit: { method: "replace-once", from, to } }
}

function schemaEdit(bytes) {
  const original = bytes.toString("utf8")
  const pattern = /export const WorkspaceSurfaceSchema = z\.enum\((\[[^\]]+\])\);/g
  const matches = [...original.matchAll(pattern)]
  requireValue(matches.length === 1, "INVALIDATION_SCHEMA_OWNER_CHANGED")
  const values = JSON.parse(matches[0][1])
  requireValue(Array.isArray(values) && !values.includes("certification_probe"), "INVALIDATION_SCHEMA_FIXTURE_COLLISION")
  const after = [...values, "certification_probe"]
  return replaceOnce(bytes, matches[0][0], `export const WorkspaceSurfaceSchema = z.enum(${JSON.stringify(after)});`)
}

/** Expected dependency changes are fixed here, independently of makePlan's
 * output. Whole-repository components expire for every one-file edit. The
 * audited reader consumes only its generator source and workspace contract;
 * Rust does not consume those files. A shared release-toolchain control binds
 * both. Unknown closures continue to require fresh execution in every case.
 */
export const SCENARIOS = [
  {
    id: "web-only", path: "src/app/page.tsx", workspaceChanged: false, nativeChanged: false,
    description: "Change the real website's title metadata.",
    mutate: bytes => replaceOnce(bytes, "Centropy | Private Equity Decision + Execution Infrastructure", "Centropy | Private Equity Decision and Execution Infrastructure"),
  },
  {
    id: "worker-only", path: "finnor-os/apps/worker/src/handlers/release-probe.ts", workspaceChanged: false, nativeChanged: false,
    description: "Change the real worker release probe's refusal message.",
    mutate: bytes => replaceOnce(bytes, "worker release identity is not traceable", "worker release identity is not traceable (invalidation probe)"),
  },
  {
    id: "shared-contract", path: "finnor-os/apps/api/lib/workspace-config.ts", workspaceChanged: true, nativeChanged: false,
    description: "Add a surface to the owning shared WorkspaceSurfaceSchema; generated output is deliberately not regenerated.",
    mutate: schemaEdit,
  },
  {
    id: "generated-schema", path: "scripts/generated/workspace-contract.ts", workspaceChanged: true, nativeChanged: false,
    description: "Change the generated WorkspaceSurfaceSchema alone; the generator source remains unchanged.",
    mutate: schemaEdit,
  },
  {
    id: "native-compiler-pin", path: "finnor-os/scripts/project-z/z4/toolchain-pins.json", workspaceChanged: false, nativeChanged: true,
    description: "Change one x86_64 Rust compiler archive checksum. This is an invalidation probe, not an approved compiler upgrade.",
    mutate: bytes => {
      const pins = JSON.parse(bytes.toString("utf8"))
      const pin = pins.rust?.components?.find(item => item.component === "rustc")
      requireValue(/^[a-f0-9]{64}$/.test(pin?.sha256), "INVALIDATION_COMPILER_PIN_OWNER_CHANGED")
      const before = pin.sha256, after = before.slice(0, -1) + (before.endsWith("0") ? "1" : "0")
      pin.sha256 = after
      return { bytes: Buffer.from(JSON.stringify(pins, null, 2) + "\n"), edit: { method: "json-field", field: "rust.components[component=rustc].sha256", from: before, to: after } }
    },
  },
  {
    id: "release-toolchain-pin", path: "infra/deployment/release-toolchain.json", workspaceChanged: true, nativeChanged: true,
    description: "Change the shared Node compiler/runtime pin; the probe does not install or qualify that version.",
    mutate: bytes => {
      const pins = JSON.parse(bytes.toString("utf8")), before = pins.nodeVersion
      requireValue(/^\d+\.\d+\.\d+$/.test(before), "INVALIDATION_NODE_PIN_OWNER_CHANGED")
      const [major, minor, patch] = before.split(".").map(Number)
      const after = `${major}.${minor}.${patch + 1}`
      pins.nodeVersion = after
      return { bytes: Buffer.from(JSON.stringify(pins, null, 2) + "\n"), edit: { method: "json-field", field: "nodeVersion", from: before, to: after } }
    },
  },
]

function syntheticCommit(root, base, scenario) {
  const record = git(root, ["ls-tree", base, "--", scenario.path])
  const [metadata, path] = record.split("\t"), [mode, type, beforeBlob] = metadata.split(" ")
  requireValue(path === scenario.path && type === "blob" && ["100644", "100755"].includes(mode), "INVALIDATION_REGULAR_INPUT_REQUIRED")
  const original = git(root, ["show", `${base}:${path}`], { binary: true })
  const changed = scenario.mutate(original)
  requireValue(!changed.bytes.equals(original), "INVALIDATION_EDIT_DID_NOT_CHANGE_BYTES")
  git(root, ["read-tree", base])
  const afterBlob = git(root, ["hash-object", "-w", "--stdin"], { input: changed.bytes })
  git(root, ["update-index", "--add", "--cacheinfo", mode, afterBlob, path])
  const tree = git(root, ["write-tree"])
  const sha = git(root, ["commit-tree", tree, "-p", base, "-m", `certification invalidation-only: ${scenario.id}`])
  requireValue(SHA.test(sha), "INVALIDATION_SYNTHETIC_COMMIT")
  const changedPaths = git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", base, sha]).split("\n").filter(Boolean)
  requireValue(canonical(changedPaths) === canonical([path]), "INVALIDATION_UNDECLARED_CHANGE")
  return { sha, tree, mutation: { path, mode, beforeBlob, afterBlob, beforeSha256: digest(original), afterSha256: digest(changed.bytes), ...changed.edit } }
}

function assertExpectedPlan(plan, scenario) {
  const expected = Object.fromEntries([
    ...WIDE_COMPONENTS.map(id => [id, true]),
    ["workspace-contract", scenario.workspaceChanged], ["z4-native", scenario.nativeChanged],
  ])
  requireValue(canonical(Object.keys(expected).sort()) === canonical(plan.components.map(item => item.id).sort()), "INVALIDATION_COMPONENT_INVENTORY_CHANGED")
  const observations = plan.components.map(component => {
    const changed = component.inputDigest !== component.baselineInputDigest
    requireValue(changed === expected[component.id] && component.unchanged === !changed, `INVALIDATION_EXPECTED_${component.id}_DEPENDENCY`)
    if (changed) requireValue(component.expiredInputs.includes(scenario.path), `INVALIDATION_MISSING_${component.id}_INPUT_REASON`)
    else requireValue(component.expiredInputs.length === 0, `INVALIDATION_SPURIOUS_${component.id}_INPUT_REASON`)
    if (FRESH_COMPONENTS.includes(component.id)) requireValue(component.disposition === "RUN_FRESH", "INVALIDATION_FRESH_GATE_WAS_REUSED")
    else if (!component.dependencyClosureProven) requireValue(component.disposition === "RERUN_UNPROVEN_CLOSURE", "INVALIDATION_UNPROVEN_CLOSURE_WAS_REUSED")
    else requireValue(component.disposition === (changed ? "RERUN_INPUT_CHANGED" : "VERIFY_TRUSTED_EVIDENCE_OR_RUN"), "INVALIDATION_PROVEN_COMPONENT_DISPOSITION")
    return {
      component: component.id, expectedInputChanged: expected[component.id], observedInputChanged: changed,
      dependencyClosureProven: component.dependencyClosureProven, disposition: component.disposition,
      expiredInputs: component.expiredInputs, changedExecutableInputs: component.changedExecutableInputs,
      reason: component.reason, result: "PASS",
    }
  })
  return { result: "PASS", expectedInputChanges: expected, observations }
}

export function runInvalidation(root, baseSha) {
  requireValue(SHA.test(baseSha), "INVALIDATION_FULL_BASE_SHA_REQUIRED")
  const savedEnvironment = new Map(ENV_KEYS.map(key => [key, process.env[key]]))
  const temporary = mkdtempSync(join(tmpdir(), "finnor-certification-invalidation-"))
  try {
    // Explicit --repository wins over any shell-local Git worktree/index setup.
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete process.env[key]
    process.env.GIT_OPTIONAL_LOCKS = "0"
    requireValue(git(root, ["cat-file", "-t", baseSha]) === "commit", "INVALIDATION_COMMIT_REQUIRED")
    const ownBytes = readFileSync(fileURLToPath(import.meta.url))
    const verifierBytes = readFileSync(new URL("./incremental-certification.mjs", import.meta.url))
    requireValue(digest(ownBytes) === digest(git(root, ["show", `${baseSha}:${HARNESS}`], { binary: true })), "INVALIDATION_HARNESS_MUST_MATCH_COMMITTED_BASE")
    requireValue(digest(verifierBytes) === digest(git(root, ["show", `${baseSha}:${VERIFIER}`], { binary: true })), "INVALIDATION_VERIFIER_MUST_MATCH_COMMITTED_BASE")
    const before = repositoryState(root)
    const originalObjects = realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]))
    requireValue(!/[\r\n]/.test(originalObjects), "INVALIDATION_OBJECT_PATH")
    const objects = join(temporary, "objects")
    mkdirSync(join(objects, "info"), { recursive: true })
    writeFileSync(join(objects, "info/alternates"), originalObjects + "\n")
    process.env.GIT_OBJECT_DIRECTORY = objects
    process.env.GIT_INDEX_FILE = join(temporary, "index")
    process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Finnor invalidation probe"
    process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "invalidation@finnor.invalid"
    const timestamp = git(root, ["show", "-s", "--format=%ct", baseSha])
    requireValue(/^\d+$/.test(timestamp), "INVALIDATION_BASE_TIMESTAMP")
    process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = `${timestamp} +0000`
    const execution = runtimeInputs()
    const baseline = makePlan(root, baseSha, baseSha, execution)
    const cases = SCENARIOS.map(scenario => {
      const synthetic = syntheticCommit(root, baseSha, scenario)
      const plan = makePlan(root, synthetic.sha, baseSha, execution)
      const oracle = assertExpectedPlan(plan, scenario)
      return {
        case: scenario.id, description: scenario.description, syntheticCommit: synthetic.sha, syntheticTree: synthetic.tree,
        mutation: synthetic.mutation, oracle,
        inputChangedComponents: plan.components.filter(item => item.unchanged === false).map(item => item.id),
        unchangedInputComponents: plan.components.filter(item => item.unchanged === true).map(item => item.id),
        reusableEvidenceExpired: plan.components.filter(item => item.unchanged === false
          && baseline.components.find(before => before.id === item.id)?.dependencyClosureProven === true).map(item => item.id),
        plan,
      }
    })
    delete process.env.GIT_INDEX_FILE
    delete process.env.GIT_OBJECT_DIRECTORY
    const after = repositoryState(root)
    requireValue(canonical(before) === canonical(after), "INVALIDATION_REAL_REPOSITORY_STATE_CHANGED")
    return {
      schema: "finnor.certification-invalidation.v1", result: "PASS", baseCommit: baseSha, baseTree: baseline.tree,
      harnessSha256: digest(ownBytes), verifierSha256: digest(verifierBytes), execution,
      mutationMethod: "temporary-index-and-object-database-with-read-only-original-object-alternate",
      preservation: { headUnchanged: true, branchRefsUnchanged: true, realIndexUnchanged: true, worktreeStatusUnchanged: true },
      baseline, cases,
      executionPerformed: false, packagesProduced: false, deploymentPerformed: false, trustedReuseObserved: false,
      qualification: "ISOLATED_SOURCE_INVALIDATION_ONLY_NOT_CHECK_EXECUTION_BUILD_REUSE_COST_OR_RELEASE_CERTIFICATION",
      reproduction: { command: "node scripts/release/certification-invalidation.mjs --repository <checkout> --base-sha <baseCommit> --output <new-report.json>",
        deterministicCommitTime: `${timestamp} +0000`, syntheticObjectsRetained: false },
    }
  } finally {
    for (const [key, value] of savedEnvironment) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function main(argv = process.argv.slice(2)) {
  const options = {}
  for (let i = 0; i < argv.length; i += 2) {
    requireValue(["--repository", "--base-sha", "--output"].includes(argv[i]) && argv[i + 1] && !options[argv[i]], "INVALIDATION_ARGUMENT")
    options[argv[i]] = argv[i + 1]
  }
  requireValue(options["--base-sha"] && options["--output"], "INVALIDATION_BASE_AND_OUTPUT_REQUIRED")
  const output = resolve(options["--output"])
  requireValue(!existsSync(output), "INVALIDATION_NEW_OUTPUT_REQUIRED")
  const report = runInvalidation(resolve(options["--repository"] ?? ROOT), options["--base-sha"])
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 })
  console.log(JSON.stringify({ status: report.result, baseCommit: report.baseCommit, cases: report.cases.length,
    preservation: report.preservation, qualification: report.qualification }))
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) {
    console.error(JSON.stringify({ status: "REFUSED", code: /^INVALIDATION_[A-Za-z0-9_-]+$/.test(error.message) ? error.message : "INVALIDATION_FAILED" }))
    process.exitCode = 1
  }
}
