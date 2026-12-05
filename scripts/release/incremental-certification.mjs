/**
 * Content evidence and release authority are deliberately different objects.
 * GitHub's immutable artifact digest + successful protected-main producer are
 * the trust anchor. A JSON digest, cache key, successful PR, or local file is not.
 * This module has no generic "mark closure proven" or "accept old SHA" switch.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { arch, release, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const POLICY = "infra/deployment/incremental-certification.json"
const CONTRACT = "infra/deployment/production.contract.json"
const VERIFIER = "scripts/release/incremental-certification.mjs"
const NATIVE = "finnor-os/packages/epistemic-runtime/native/z4-execution-proof"
const NATIVE_RECIPES = "finnor-os/scripts/project-z/z4"
const SHA = /^[a-f0-9]{40}$/
const DIGEST = /^[a-f0-9]{64}$/
const IMAGE = /@sha256:[a-f0-9]{64}$/
const ENVIRONMENT = { LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC" }
const WORKSPACE_NODE_OPTIONS = ["--openssl-config=/dev/null", "--no-addons", "--no-global-search-paths"]
const WORKSPACE_COMMAND = ["node", ...WORKSPACE_NODE_OPTIONS, "scripts/generate-workspace-contract.mjs", "--check"]

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
  return JSON.stringify(value)
}
export const digest = value => createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : canonical(value)).digest("hex")
const fail = (condition, code) => assert.ok(condition, code)
function git(root, args, binary = false) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: binary ? undefined : "utf8", maxBuffer: 64 * 1024 * 1024 })
  fail(result.status === 0, `CERT_GIT_${args[0].replaceAll("-", "_").toUpperCase()}_FAILED`)
  return binary ? result.stdout : result.stdout.trim()
}
export function fileDigest(path) {
  fail(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), "CERT_REGULAR_FILE_REQUIRED")
  const fd = openSync(path, "r")
  try {
    const hash = createHash("sha256"), bytes = Buffer.allocUnsafe(1024 * 1024)
    let count
    while ((count = readSync(fd, bytes, 0, bytes.length, null)) > 0) hash.update(bytes.subarray(0, count))
    return hash.digest("hex")
  } finally { closeSync(fd) }
}
function readJson(path) {
  fail(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink() && statSync(path).size <= 4 * 1024 * 1024, "CERT_JSON_BOUND_OR_TYPE")
  return JSON.parse(readFileSync(path, "utf8"))
}
function writeJson(path, value) {
  fail(!existsSync(path) || !lstatSync(path).isSymbolicLink(), "CERT_OUTPUT_SYMLINK")
  mkdirSync(dirname(resolve(path)), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 })
}
function entries(root, sha) {
  fail(SHA.test(sha), "CERT_FULL_SHA_REQUIRED")
  return git(root, ["ls-tree", "-rz", "--full-tree", sha], true).toString("utf8").split("\0").filter(Boolean).map(record => {
    const [metadata, path] = record.split("\t"), [mode, type, oid] = metadata.split(" ")
    fail(path && !/[\x00-\x1f\\]/.test(path) && !path.startsWith("/") && !path.split("/").includes(".."), "CERT_SOURCE_PATH")
    return { path, mode, type, oid }
  }).sort((a, b) => a.path.localeCompare(b.path, "en"))
}
const blob = (root, sha, path) => git(root, ["show", `${sha}:${path}`], true)
function regularEntries(items) { fail(items.every(item => item.type === "blob" && ["100644", "100755"].includes(item.mode)), "CERT_UNSUPPORTED_SOURCE_TYPE") }
function fileInputs(root, sha, items) {
  regularEntries(items)
  return items.map(({ path, mode }) => ({ path, mode, sha256: digest(blob(root, sha, path)) }))
}
function verifyWorkingInputs(root, files) {
  for (const item of files) {
    const parts = item.path.split("/")
    for (let i = 1; i <= parts.length; i++) fail(!lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink(), "CERT_INPUT_SYMLINK")
    const path = join(root, item.path), info = lstatSync(path)
    fail(info.isFile() && ((info.mode & 0o111) !== 0) === (item.mode === "100755")
      && fileDigest(path) === item.sha256, "CERT_WORKTREE_INPUT_MISMATCH")
  }
}
export function cleanSource(root, sha) {
  fail(SHA.test(sha) && git(root, ["rev-parse", "HEAD"]) === sha, "CERT_SOURCE_HEAD_MISMATCH")
  fail(git(root, ["status", "--porcelain", "--untracked-files=normal"]) === "", "CERT_DIRTY_SOURCE")
  return { sha, tree: git(root, ["rev-parse", `${sha}^{tree}`]) }
}
function loadPolicy(root, sha) {
  const policy = JSON.parse(blob(root, sha, POLICY).toString("utf8"))
  fail(policy.schema === "finnor.incremental-certification-policy.v1", "CERT_POLICY_SCHEMA")
  fail(policy.trustedWorkflow === ".github/workflows/production-release.yml" && policy.trustedRef === "refs/heads/main", "CERT_TRUST_POLICY")
  return policy
}
function canonicalRepository(root, sha) {
  const expected = JSON.parse(blob(root, sha, CONTRACT).toString("utf8")).canonicalGit
  fail(expected?.branch === "main" && /^[\w.-]+\/[\w.-]+$/.test(expected.repository)
    && /^\d+$/.test(expected.repositoryId) && /^\d+$/.test(expected.repositoryOwnerId), "CERT_CANONICAL_REPOSITORY_REQUIRED")
  return expected
}

/** The only currently proven reader uses no third party modules or subprocesses.
 * Hash its running executable, compiler configuration and actually loaded ELF
 * libraries, not a mutable runner label or the output of `node --version` alone.
 * Other platforms/readers fail closed to fresh execution.
 */
export function runtimeInputs() {
  let libraries = [], proven = false
  try {
    fail(process.platform === "linux", "CERT_EXECUTABLE_MAP_UNAVAILABLE")
    const paths = new Set(readFileSync("/proc/self/maps", "utf8").split("\n").flatMap(line => {
      const path = line.match(/\s(\/.*)$/)?.[1]
      if (!path) return []
      fail(!path.endsWith(" (deleted)"), "CERT_EXECUTABLE_MAP_CHANGED")
      return [realpathSync(path)]
    }))
    libraries = [...paths].sort().map(path => ({ name: basename(path), sha256: fileDigest(path) })).sort((a, b) => canonical(a).localeCompare(canonical(b)))
    proven = libraries.length > 0
  } catch { proven = false }
  return {
    architecture: `${process.platform}-${arch()}`, kernel: release(),
    nodeVersion: process.version, executableSha256: fileDigest(realpathSync(process.execPath)),
    compilerConfigurationSha256: digest(process.config), loadedExecutableFiles: libraries,
    environment: ENVIRONMENT, nodeArguments: WORKSPACE_NODE_OPTIONS, executableClosureProven: proven,
  }
}

export function componentClosure(root, sha, id, runtime = runtimeInputs()) {
  const policy = loadPolicy(root, sha), spec = policy.components.find(item => item.id === id)
  fail(spec, "CERT_UNKNOWN_COMPONENT")
  const all = entries(root, sha)
  const controlPaths = [POLICY, CONTRACT, VERIFIER, ".github/workflows/source-checks.yml", ".github/workflows/production-release.yml", "infra/deployment/release-toolchain.json"]
  const control = fileInputs(root, sha, all.filter(item => controlPaths.includes(item.path)))
  fail(control.length === controlPaths.length, "CERT_CONTROL_INPUT_MISSING")
  let files, proof = { proven: false, reason: spec.reason }
  if (spec.closure === "audited-workspace-reader") {
    files = fileInputs(root, sha, all.filter(item => policy.workspaceInputs.includes(item.path)))
    fail(files.length === policy.workspaceInputs.length, "CERT_WORKSPACE_INPUT_MISSING")
    const recipe = files.find(item => item.path === "scripts/generate-workspace-contract.mjs")
    const toolchain = JSON.parse(blob(root, sha, "infra/deployment/release-toolchain.json"))
    const sealed = recipe?.sha256 === policy.workspaceRecipeSha256
    proof = {
      proven: sealed && runtime.executableClosureProven && runtime.nodeVersion === `v${toolchain.nodeVersion}`,
      kind: "audited-closed-reader", recipeMatchesReviewedBytes: sealed,
      reason: sealed ? spec.reason : "Recipe changed: its reads must be reviewed before reuse.",
    }
  } else if (spec.closure === "native-repository") {
    const recipes = ["ci-native.py", "reconstruct.py", "install-rust.py", "toolchain-pins.json"].map(name => `${NATIVE_RECIPES}/${name}`)
    const directories = NATIVE.split("/").map((_, i, parts) => [...parts.slice(0, i + 1), ".cargo"].join("/"))
    files = fileInputs(root, sha, all.filter(item =>
      ((item.path.startsWith(`${NATIVE}/`) && item.path !== `${NATIVE}/build-identity.json`)
        || recipes.includes(item.path) || item.path.startsWith(".cargo/")
        || directories.some(dir => item.path.startsWith(`${dir}/`)))))
  } else {
    // This conservative inventory includes fixtures, generated schemas, locks,
    // architecture/toolchain recipes and every compiler setting. It does not
    // pretend external services/executables have a proven read closure.
    files = all.map(({ path, mode, type, oid }) => ({ path, mode, type, gitObject: oid }))
  }
  const closure = {
    schema: "finnor.component-input-closure.v1", component: id, kind: spec.kind,
    controls: control, files, execution: runtime, proof,
    freshnessBound: spec.freshnessBound === true, releaseBound: spec.releaseBound === true,
    ...(spec.releaseBound ? { releaseSha: sha } : {}),
  }
  return { ...closure, inputDigest: digest(closure) }
}

export function makePlan(root, sha, baselineSha, runtime = runtimeInputs()) {
  const policy = loadPolicy(root, sha)
  const components = policy.components.map(spec => {
    const current = componentClosure(root, sha, spec.id, runtime)
    let before
    if (baselineSha) before = componentClosure(root, baselineSha, spec.id, runtime)
    const unchanged = before ? current.inputDigest === before.inputDigest : null
    const oldFiles = new Map((before ? [...before.files, ...before.controls] : []).map(item => [item.path, canonical(item)]))
    const newFiles = new Map([...current.files, ...current.controls].map(item => [item.path, canonical(item)]))
    return {
      id: spec.id, kind: spec.kind, inputDigest: current.inputDigest,
      baselineInputDigest: before?.inputDigest ?? null, unchanged,
      dependencyClosureProven: current.proof.proven,
      disposition: current.freshnessBound ? "RUN_FRESH" : !current.proof.proven ? "RERUN_UNPROVEN_CLOSURE"
        : unchanged === false ? "RERUN_INPUT_CHANGED" : "VERIFY_TRUSTED_EVIDENCE_OR_RUN",
      reason: current.proof.reason, fileCount: current.files.length,
      expiredInputs: before ? [...new Set([...oldFiles.keys(), ...newFiles.keys()])].filter(path => oldFiles.get(path) !== newFiles.get(path)) : [],
      changedExecutableInputs: before ? Object.keys(current.execution).filter(key => canonical(current.execution[key]) !== canonical(before.execution[key])) : [],
    }
  })
  return {
    schema: "finnor.incremental-certification-plan.v1", sha, tree: git(root, ["rev-parse", `${sha}^{tree}`]), baselineSha: baselineSha ?? null,
    architecture: runtime.architecture, execution: runtime, components, requiredFreshGates: policy.requiredFreshGates,
    qualification: "PLAN_ONLY_REUSE_REQUIRES_AUTHENTICATED_PRODUCER_AND_OUTPUT_VERIFICATION",
  }
}

export function githubContext(env = process.env) {
  return {
    repository: env.GITHUB_REPOSITORY ?? "", runId: env.GITHUB_RUN_ID ?? "", runAttempt: env.GITHUB_RUN_ATTEMPT ?? "",
    repositoryId: env.GITHUB_REPOSITORY_ID ?? "", repositoryOwnerId: env.GITHUB_REPOSITORY_OWNER_ID ?? "",
    sha: env.GITHUB_SHA ?? "", event: env.GITHUB_EVENT_NAME ?? "", ref: env.GITHUB_REF ?? "",
    workflowRef: env.GITHUB_WORKFLOW_REF ?? "", githubActions: env.GITHUB_ACTIONS === "true", refProtected: env.GITHUB_REF_PROTECTED === "true",
  }
}
function sameRun(actual, expected) {
  return actual.repository === expected.repository && actual.runId === expected.runId && actual.runAttempt === expected.runAttempt
}
function releaseContext(context, sha, expected) {
  fail(context.repository === expected.repository && context.repositoryId === expected.repositoryId
    && context.repositoryOwnerId === expected.repositoryOwnerId, "CERT_CANONICAL_REPOSITORY_MISMATCH")
  fail(context.githubActions && context.refProtected && context.sha === sha && context.event === "push" && context.ref === "refs/heads/main"
    && /^[\w.-]+\/[\w.-]+$/.test(context.repository) && /^\d+$/.test(context.runId) && /^[1-9]\d*$/.test(context.runAttempt), "CERT_PROTECTED_MAIN_CONTEXT_REQUIRED")
  fail(context.workflowRef === `${context.repository}/.github/workflows/production-release.yml@refs/heads/main`, "CERT_PRODUCER_WORKFLOW_REQUIRED")
}

export function validateProvenance({ run, artifact, comparison, branch }, { repository, repositoryId, repositoryOwnerId, sha, component, evidence, inclusion, evidenceBytes, resultBytes }) {
  fail(branch?.name === "main" && branch.protected === true, "CERT_PROTECTED_BRANCH_REQUIRED")
  fail(run.status === "completed" && run.conclusion === "success" && run.event === "push"
    && run.head_branch === "main" && run.head_repository?.full_name === repository
    && run.repository?.full_name === repository && Number.isSafeInteger(run.repository.id)
    && String(run.repository.id) === repositoryId && String(run.head_repository.id) === repositoryId
    && String(run.repository.owner?.id) === repositoryOwnerId
    && run.path === ".github/workflows/production-release.yml" && SHA.test(run.head_sha), "CERT_UNTRUSTED_PRODUCER")
  fail(comparison.status === "ahead" || comparison.status === "identical", "CERT_PRODUCER_NOT_ANCESTOR")
  fail((comparison.merge_base_commit?.sha === run.head_sha && comparison.base_commit?.sha === run.head_sha
    && comparison.commits?.at(-1)?.sha === sha) || (comparison.status === "identical" && sha === run.head_sha
      && comparison.merge_base_commit?.sha === run.head_sha && comparison.base_commit?.sha === run.head_sha), "CERT_ANCESTRY_SHA_MISMATCH")
  fail(!artifact.expired && artifact.name === `component-${component}-${run.id}-${run.run_attempt}`
    && artifact.workflow_run?.id === run.id && artifact.workflow_run?.head_sha === run.head_sha
    && artifact.workflow_run?.repository_id === run.repository.id && artifact.workflow_run?.head_repository_id === run.repository.id
    && artifact.workflow_run?.head_branch === "main" && /^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? "")
    && Number.isSafeInteger(artifact.id) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 4 * 1024 * 1024,
  "CERT_UNTRUSTED_ARTIFACT")
  fail(inclusion?.schema === "finnor.component-inclusion.v1" && inclusion.component === component
    && inclusion.sourceCommit === run.head_sha && SHA.test(inclusion.sourceTree)
    && inclusion.releaseRun?.repository === repository && String(inclusion.releaseRun.runId) === String(run.id)
    && String(inclusion.releaseRun.runAttempt) === String(run.run_attempt)
    && inclusion.originalEvidenceSha256 === digest(evidenceBytes) && inclusion.originalSourceCommit === evidence.source.sha
    && inclusion.contentIdentity === evidence.contentIdentity && inclusion.componentInputDigest === evidence.inputDigest
    && canonical(inclusion.artifactFiles) === canonical([{ path: "result.json", sha256: digest(resultBytes) }]), "CERT_ARCHIVE_INCLUSION_MISMATCH")
  if (inclusion.disposition === "RAN_FRESH") {
    fail(evidence.source.sha === run.head_sha && evidence.producer.repository === repository
      && String(evidence.producer.runId) === String(run.id) && String(evidence.producer.runAttempt) === String(run.run_attempt), "CERT_EVIDENCE_PRODUCER_MISMATCH")
  } else {
    // A successful trusted producer re-endorsed this immutable evidence using
    // the same bound verifier. Its authenticated inclusion is the new custody
    // link, so repeated warm runs don't depend on the first archive's retention.
    fail(inclusion.disposition === "REUSED_VERIFIED_COMPONENT" && inclusion.closureProven
      && evidence.producer.repository === repository && SHA.test(evidence.source.sha)
      && inclusion.trustedProvenance?.repository === repository
      && inclusion.trustedProvenance.workflowPath === ".github/workflows/production-release.yml"
      && /^sha256:[a-f0-9]{64}$/.test(inclusion.trustedProvenance.artifactDigest ?? ""), "CERT_EVIDENCE_CUSTODY_MISMATCH")
  }
  return {
    repository, repositoryId, repositoryOwnerId, runId: String(run.id), runAttempt: String(run.run_attempt), sourceCommit: run.head_sha,
    workflowPath: run.path, artifactId: artifact.id, artifactDigest: artifact.digest,
  }
}
export function verifyComponentEvidence(evidence, resultBytes, closure, { requireReusable = true } = {}) {
  fail(evidence.schema === "finnor.component-evidence.v1" && evidence.result === "PASS", "CERT_COMPONENT_RESULT")
  fail(!requireReusable || (closure.proof.proven && !closure.freshnessBound && !closure.releaseBound), "CERT_REUSE_UNPROVEN_OR_FRESH")
  fail(evidence.component === closure.component && evidence.inputDigest === closure.inputDigest
    && canonical(evidence.closure) === canonical(closure), "CERT_COMPONENT_INPUT_MISMATCH")
  fail(evidence.outputDigest === digest(resultBytes), "CERT_COMPONENT_OUTPUT_CHANGED")
  const result = JSON.parse(resultBytes.toString("utf8"))
  fail(result.schema === "finnor.component-result.v1" && result.result === "PASS" && result.exitCode === 0
    && canonical(result.command) === canonical(WORKSPACE_COMMAND), "CERT_COMPONENT_OUTPUT_RESULT")
  fail(evidence.contentIdentity === digest({ component: evidence.component, inputDigest: evidence.inputDigest, outputDigest: evidence.outputDigest }), "CERT_COMPONENT_IDENTITY_CHANGED")
  return evidence.contentIdentity
}

async function githubGet(path, token, remaining = () => 20_000) {
  fail(path.startsWith("/repos/") && !path.split("?")[0].split("/").some(part => [".", ".."].includes(decodeURIComponent(part))), "CERT_GITHUB_PATH")
  fail(remaining() > 0, "CERT_LOOKUP_BUDGET_EXHAUSTED")
  const response = await fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "error", signal: AbortSignal.timeout(Math.min(20_000, remaining())),
  })
  fail(response.ok, "CERT_GITHUB_READ_FAILED")
  return response.json()
}
async function artifactBytes(repository, id, token, remaining = () => 20_000) {
  fail(remaining() > 0, "CERT_LOOKUP_BUDGET_EXHAUSTED")
  const response = await fetch(`https://api.github.com/repos/${repository}/actions/artifacts/${id}/zip`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }, redirect: "manual", signal: AbortSignal.timeout(Math.min(20_000, remaining())),
  })
  fail(response.status === 302, "CERT_ARTIFACT_REDIRECT_REQUIRED")
  const destination = new URL(response.headers.get("location"))
  fail(destination.protocol === "https:" && !destination.username && !destination.password, "CERT_ARTIFACT_REDIRECT_INVALID")
  // Never forward a GitHub bearer token to the signed object-storage URL.
  fail(remaining() > 0, "CERT_LOOKUP_BUDGET_EXHAUSTED")
  const downloaded = await fetch(destination, { redirect: "error", signal: AbortSignal.timeout(Math.min(20_000, remaining())) })
  fail(downloaded.ok, "CERT_ARTIFACT_DOWNLOAD_FAILED")
  const chunks = [], limit = 4 * 1024 * 1024
  let size = 0
  for await (const chunk of downloaded.body) { size += chunk.length; fail(size <= limit, "CERT_ARTIFACT_SIZE"); chunks.push(chunk) }
  return Buffer.concat(chunks)
}
function unpackArtifact(bytes, names) {
  const temp = mkdtempSync(join(tmpdir(), "finnor-component-"))
  try {
    const archive = join(temp, "artifact.zip")
    writeFileSync(archive, bytes)
    const script = `import json,sys,zipfile,stat\nwith zipfile.ZipFile(sys.argv[1]) as z:\n names=z.namelist()\n assert len(names)==len(set(names)) and set(names)==set(json.loads(sys.argv[2]))\n assert all(i.file_size<1048576 and not stat.S_ISLNK(i.external_attr>>16) and not i.is_dir() for i in z.infolist())\n print(json.dumps({n:z.read(n).decode('utf-8') for n in names}))\n`
    const read = spawnSync("python3", ["-I", "-c", script, archive, JSON.stringify(names)], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 10_000 })
    fail(read.status === 0, "CERT_ARTIFACT_MEMBERS")
    return JSON.parse(read.stdout)
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
function unpackEvidence(bytes) {
  const values = unpackArtifact(bytes, ["evidence.json", "result.json", "inclusion.json"])
  return { evidence: JSON.parse(values["evidence.json"]), inclusion: JSON.parse(values["inclusion.json"]), resultBytes: Buffer.from(values["result.json"]), evidenceBytes: Buffer.from(values["evidence.json"]) }
}

export async function restoreTrustedComponent(root, sha, closure, context, token) {
  if (!token || !context.repository || !closure.proof.proven) return { miss: "NO_TRUSTED_PROVEN_BASELINE" }
  const expectedRepository = canonicalRepository(root, sha)
  if (context.repository !== expectedRepository.repository || context.repositoryId !== expectedRepository.repositoryId
    || context.repositoryOwnerId !== expectedRepository.repositoryOwnerId) return { miss: "NONCANONICAL_REPOSITORY" }
  fail(/^[\w.-]+\/[\w.-]+$/.test(context.repository), "CERT_REPOSITORY_NAME")
  const repo = `/repos/${context.repository}`
  const deadline = Date.now() + 8_000, remaining = () => Math.max(0, deadline - Date.now())
  const get = path => githubGet(path, token, remaining)
  const branch = await get(`${repo}/branches/main`)
  if (branch.protected !== true) return { miss: "UNPROTECTED_BASELINE_BRANCH" }
  const runs = await get(`${repo}/actions/workflows/production-release.yml/runs?event=push&branch=main&status=success&per_page=3`)
  const expectedObjects = new Map(entries(root, sha).map(item => [item.path, item]))
  for (const candidate of (runs.workflow_runs ?? []).slice(0, 3)) {
    if (remaining() <= 0) break
    try {
      if (String(candidate.id) === context.runId) continue
      const run = await get(`${repo}/actions/runs/${candidate.id}`)
      // Gate before requesting any archive, then recheck against its own data.
      if (run.conclusion !== "success" || run.event !== "push" || run.path !== ".github/workflows/production-release.yml" || run.head_branch !== "main") continue
      const artifacts = await get(`${repo}/actions/runs/${run.id}/artifacts?per_page=100`)
      const artifact = artifacts.artifacts?.find(item => item.name === `component-${closure.component}-${run.id}-${run.run_attempt}`)
      if (!artifact) continue
      const comparison = await get(`${repo}/compare/${run.head_sha}...${sha}?per_page=100`)
      // Do not trust control/recipe hashes asserted by an old artifact. Verify
      // the producer's actual authenticated Git tree contains our accepted
      // verifier, workflow, policy, recipe and source/output input objects.
      const producerTree = comparison.base_commit?.commit?.tree?.sha
      fail(SHA.test(producerTree ?? ""), "CERT_PRODUCER_TREE_MISSING")
      const tree = await get(`${repo}/git/trees/${producerTree}?recursive=1`)
      fail(tree.sha === producerTree && tree.truncated === false, "CERT_PRODUCER_TREE_INCOMPLETE")
      const producerObjects = new Map(tree.tree.map(item => [item.path, item]))
      for (const input of [...closure.controls, ...closure.files]) {
        const expected = expectedObjects.get(input.path), observed = producerObjects.get(input.path)
        fail(expected && observed?.type === "blob" && observed.mode === expected.mode && observed.sha === expected.oid, "CERT_PRODUCER_INPUT_IMPLEMENTATION_CHANGED")
      }
      // Artifact listing may omit workflow_run: use the authoritative object.
      const fullArtifact = await get(`${repo}/actions/artifacts/${artifact.id}`)
      const bytes = await artifactBytes(context.repository, artifact.id, token, remaining)
      fail(`sha256:${digest(bytes)}` === fullArtifact.digest && bytes.length === fullArtifact.size_in_bytes, "CERT_ARCHIVE_DIGEST_CHANGED")
      const restored = unpackEvidence(bytes)
      const provenance = validateProvenance({ run, artifact: fullArtifact, comparison, branch }, { repository: context.repository,
        repositoryId: expectedRepository.repositoryId, repositoryOwnerId: expectedRepository.repositoryOwnerId,
        sha, component: closure.component, ...restored })
      verifyComponentEvidence(restored.evidence, restored.resultBytes, closure)
      return { ...restored, provenance }
    } catch { /* A miss, expiry, altered output or unavailable trust service runs the real check. */ }
  }
  return { miss: "NO_MATCHING_TRUSTED_BASELINE" }
}

export async function runWorkspaceCheck(root, sha, output, { token, context = githubContext(), runtime = runtimeInputs(), restore = restoreTrustedComponent } = {}) {
  const source = cleanSource(root, sha)
  fail(!existsSync(output), "CERT_FRESH_OUTPUT_DIRECTORY_REQUIRED")
  const closure = componentClosure(root, sha, "workspace-contract", runtime)
  verifyWorkingInputs(root, [...closure.controls, ...closure.files])
  let cached
  try { cached = await restore(root, sha, closure, context, token) } catch { cached = { miss: "TRUST_SERVICE_UNAVAILABLE" } }
  let evidence, resultBytes, evidenceBytes, disposition, provenance
  if (cached.evidence) {
    verifyComponentEvidence(cached.evidence, cached.resultBytes, closure)
    fail(cached.provenance && cached.provenance.artifactDigest?.startsWith("sha256:"), "CERT_TRUST_ANCHOR_MISSING")
    ;({ evidence, resultBytes, evidenceBytes, provenance } = cached)
    disposition = "REUSED_VERIFIED_COMPONENT"
  } else {
    const actual = spawnSync(process.execPath, WORKSPACE_COMMAND.slice(1), {
      cwd: root, env: ENVIRONMENT, encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024,
    })
    fail(actual.status === 0 && !actual.error, "CERT_WORKSPACE_CHECK_FAILED")
    resultBytes = Buffer.from(JSON.stringify({ schema: "finnor.component-result.v1", command: WORKSPACE_COMMAND, result: "PASS", exitCode: 0, stdoutDigest: digest(actual.stdout), stderrDigest: digest(actual.stderr) }) + "\n")
    const outputDigest = digest(resultBytes)
    evidence = { schema: "finnor.component-evidence.v1", component: "workspace-contract", source, closure,
      inputDigest: closure.inputDigest, outputDigest,
      contentIdentity: digest({ component: "workspace-contract", inputDigest: closure.inputDigest, outputDigest }),
      result: "PASS", producer: context, completedAt: new Date().toISOString() }
    evidenceBytes = Buffer.from(JSON.stringify(evidence, null, 2) + "\n")
    provenance = { mode: context.githubActions ? "CURRENT_RUN_ARTIFACT_REQUIRED" : "LOCAL_EXECUTION_NOT_RELEASE_AUTHORITY", ...context }
    disposition = "RAN_FRESH"
  }
  cleanSource(root, sha)
  verifyWorkingInputs(root, [...closure.controls, ...closure.files])
  // The evidence's original source is immutable. This new statement proves its
  // inclusion under today's exact source/tree; it never rewrites that evidence.
  const inclusion = { schema: "finnor.component-inclusion.v1", component: "workspace-contract", sourceCommit: sha, sourceTree: source.tree,
    componentInputDigest: closure.inputDigest, contentIdentity: evidence.contentIdentity,
    originalEvidenceSha256: digest(evidenceBytes), originalSourceCommit: evidence.source.sha,
    artifactFiles: [{ path: "result.json", sha256: digest(resultBytes) }], closureProven: closure.proof.proven,
    disposition, missReason: cached.miss ?? null, trustedProvenance: provenance, releaseRun: context }
  mkdirSync(output, { recursive: true, mode: 0o700 })
  writeFileSync(join(output, "evidence.json"), evidenceBytes, { mode: 0o600 })
  writeFileSync(join(output, "result.json"), resultBytes, { mode: 0o600 })
  writeJson(join(output, "inclusion.json"), inclusion)
  return inclusion
}

export function verifyIncludedComponent(root, sha, directory, context) {
  const evidence = readJson(join(directory, "evidence.json")), inclusion = readJson(join(directory, "inclusion.json"))
  const resultBytes = readFileSync(join(directory, "result.json"))
  // Verification can run on another machine. Recompute committed inputs against
  // the authenticated producer's executable descriptor, never relabel it with
  // the consumer's kernel/Node bytes.
  const closure = componentClosure(root, sha, "workspace-contract", evidence.closure.execution)
  fail(inclusion.schema === "finnor.component-inclusion.v1" && inclusion.component === "workspace-contract"
    && inclusion.sourceCommit === sha && inclusion.sourceTree === git(root, ["rev-parse", `${sha}^{tree}`])
    && inclusion.componentInputDigest === closure.inputDigest && sameRun(inclusion.releaseRun, context), "CERT_INCLUSION_SOURCE_MISMATCH")
  fail(inclusion.originalEvidenceSha256 === fileDigest(join(directory, "evidence.json"))
    && inclusion.contentIdentity === evidence.contentIdentity && inclusion.originalSourceCommit === evidence.source.sha
    && canonical(inclusion.artifactFiles) === canonical([{ path: "result.json", sha256: digest(resultBytes) }]), "CERT_INCLUSION_EVIDENCE_MISMATCH")
  if (inclusion.disposition === "REUSED_VERIFIED_COMPONENT") {
    verifyComponentEvidence(evidence, resultBytes, closure)
    fail(inclusion.closureProven && inclusion.trustedProvenance.repository === context.repository
      && inclusion.trustedProvenance.workflowPath === ".github/workflows/production-release.yml"
      && /^sha256:[a-f0-9]{64}$/.test(inclusion.trustedProvenance.artifactDigest), "CERT_INCLUSION_TRUST_MISSING")
  } else {
    fail(inclusion.disposition === "RAN_FRESH" && evidence.source.sha === sha && sameRun(evidence.producer, context)
      && evidence.result === "PASS" && evidence.outputDigest === digest(resultBytes)
      && evidence.inputDigest === closure.inputDigest && canonical(evidence.closure) === canonical(closure), "CERT_FRESH_EVIDENCE_MISMATCH")
    verifyComponentEvidence(evidence, resultBytes, closure, { requireReusable: false })
  }
  return { evidence, inclusion, result: JSON.parse(resultBytes) }
}

export function assembleCertificate(root, sha, needs, components, context = githubContext(), now = Date.now()) {
  const source = cleanSource(root, sha), policy = loadPolicy(root, sha)
  releaseContext(context, sha, canonicalRepository(root, sha))
  for (const name of policy.requiredFreshGates) fail(needs[name]?.result === "success", `CERT_GATE_${name}_NOT_SUCCESS`)
  fail(needs["release-profile"]?.outputs?.source_sha === sha, "CERT_PROFILE_SHA_MISMATCH")
  const profile = needs["release-profile"].outputs.release_profile
  fail((profile === "LEGACY_VERIFIED_MARKER_ABSENT" && needs["phase-w-release-gate"]?.result === "skipped")
    || (profile === "PHASE_W_FULL_PRD" && needs["phase-w-release-gate"]?.result === "success"), "CERT_PHASE_W_REQUIRED")
  fail(components.length === 1 && components[0].inclusion.component === "workspace-contract", "CERT_REQUIRED_COMPONENT_MISSING")
  const plan = makePlan(root, sha)
  return { schema: "finnor.incremental-release-certification.v1", ...source, runId: context.runId, runAttempt: context.runAttempt,
    repository: context.repository, repositoryId: context.repositoryId, repositoryOwnerId: context.repositoryOwnerId,
    result: "PASS", issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + policy.maximumCertificateAgeSeconds * 1000).toISOString(),
    producer: context, gates: Object.fromEntries([...policy.requiredFreshGates, "phase-w-release-gate"].map(name => [name, needs[name]])),
    releaseProfile: profile, componentPlanDigest: digest(plan), plan, components,
    qualification: "EXACT_SHA_SOURCE_GATES_PASSED_PACKAGING_AND_DEPLOYMENT_REQUIRE_THEIR_OWN_SEALS" }
}

export function verifyCertificate(root, sha, certificate, { context = githubContext(), requireGithubContext = false, now = Date.now() } = {}) {
  const policy = loadPolicy(root, sha)
  fail(certificate.schema === "finnor.incremental-release-certification.v1" && certificate.result === "PASS"
    && certificate.sha === sha && certificate.tree === git(root, ["rev-parse", `${sha}^{tree}`]), "CERT_RELEASE_SOURCE_MISMATCH")
  const expectedRepository = canonicalRepository(root, sha)
  releaseContext(certificate.producer, sha, expectedRepository)
  fail(certificate.repository === certificate.producer.repository && certificate.runId === certificate.producer.runId
    && certificate.repositoryId === expectedRepository.repositoryId && certificate.repositoryOwnerId === expectedRepository.repositoryOwnerId
    && certificate.runAttempt === certificate.producer.runAttempt, "CERT_RELEASE_PRODUCER_MISMATCH")
  const issued = Date.parse(certificate.issuedAt), expiry = Date.parse(certificate.expiresAt)
  fail(Number.isFinite(issued) && Number.isFinite(expiry) && issued <= now + 60_000 && now < expiry
    && expiry - issued === policy.maximumCertificateAgeSeconds * 1000, "CERT_RELEASE_STALE")
  for (const name of policy.requiredFreshGates) fail(certificate.gates[name]?.result === "success", "CERT_RELEASE_GATE_MISSING")
  const profile = certificate.gates["release-profile"]?.outputs
  fail(profile?.source_sha === sha && profile.release_profile === certificate.releaseProfile, "CERT_PROFILE_SHA_MISMATCH")
  fail((certificate.releaseProfile === "LEGACY_VERIFIED_MARKER_ABSENT" && certificate.gates["phase-w-release-gate"]?.result === "skipped")
    || (certificate.releaseProfile === "PHASE_W_FULL_PRD" && certificate.gates["phase-w-release-gate"]?.result === "success"), "CERT_PHASE_W_REQUIRED")
  fail(DIGEST.test(certificate.componentPlanDigest) && certificate.components?.length === 1
    && certificate.componentPlanDigest === digest(certificate.plan)
    && canonical(certificate.plan) === canonical(makePlan(root, sha, undefined, certificate.plan.execution)), "CERT_COMPONENT_PLAN_MISSING")
  const included = certificate.components[0]
  fail(included.inclusion.sourceCommit === sha && included.inclusion.sourceTree === certificate.tree
    && sameRun(included.inclusion.releaseRun, certificate.producer)
    && included.evidence.contentIdentity === included.inclusion.contentIdentity
    && included.evidence.result === "PASS", "CERT_COMPONENT_BINDING_MISSING")
  const closure = componentClosure(root, sha, "workspace-contract", included.evidence.closure.execution)
  const resultBytes = Buffer.from(JSON.stringify(included.result) + "\n")
  verifyComponentEvidence(included.evidence, resultBytes, closure, { requireReusable: included.inclusion.disposition === "REUSED_VERIFIED_COMPONENT" })
  fail(included.inclusion.component === "workspace-contract" && included.inclusion.componentInputDigest === closure.inputDigest
    && ["RAN_FRESH", "REUSED_VERIFIED_COMPONENT"].includes(included.inclusion.disposition), "CERT_COMPONENT_BINDING_MISSING")
  if (included.inclusion.disposition === "RAN_FRESH") fail(included.evidence.source.sha === sha
    && sameRun(included.evidence.producer, certificate.producer), "CERT_FRESH_EVIDENCE_MISMATCH")
  if (requireGithubContext) { releaseContext(context, sha, expectedRepository); fail(sameRun(certificate.producer, context), "CERT_CROSS_RUN_RELEASE") }
  return { status: "VALIDATED", sha, certificateTrust: requireGithubContext ? "SAME_RUN_GITHUB_ARTIFACT_REQUIRED" : "AUTHENTICATED_TRANSPORT_REQUIRED", packagingCertified: false, deploymentCertified: false }
}

export function packageIdentity({ artifact, imageRef, imageId }) {
  if (artifact) {
    fail(!imageRef && !imageId, "CERT_PACKAGE_INPUT_AMBIGUOUS")
    return { type: "file", name: basename(artifact), sha256: fileDigest(artifact), bytes: statSync(artifact).size }
  }
  fail(IMAGE.test(imageRef ?? "") && /^sha256:[a-f0-9]{64}$/.test(imageId ?? ""), "CERT_IMMUTABLE_IMAGE_REQUIRED")
  return { type: "image", ref: imageRef, imageId }
}
export function bindPackage(root, sha, certificatePath, args) {
  cleanSource(root, sha)
  const certificate = readJson(certificatePath)
  verifyCertificate(root, sha, certificate, { requireGithubContext: args.requireGithubContext })
  fail(["frontend", "runtime"].includes(args.kind) && ["linux-x64", "linux-arm64"].includes(args.architecture), "CERT_PACKAGE_KIND_OR_ARCHITECTURE")
  fail(args.architecture === `${process.platform}-${process.arch}`, "CERT_PACKAGE_BUILDER_ARCHITECTURE")
  const output = packageIdentity(args)
  return { schema: "finnor.certified-package.v1", sourceCommit: sha, sourceTree: certificate.tree,
    releaseCertificateSha256: fileDigest(certificatePath), kind: args.kind, architecture: args.architecture,
    output, outputDigest: digest(output), releaseRun: certificate.producer,
    qualification: "EXACT_SHA_PACKAGE_INCLUSION_DEPLOYMENT_REQUIRES_LIVE_READBACK" }
}
export function verifyPackage(root, sha, certificatePath, seal, args) {
  const certificate = readJson(certificatePath)
  verifyCertificate(root, sha, certificate, { requireGithubContext: args.requireGithubContext })
  fail(seal.schema === "finnor.certified-package.v1" && seal.sourceCommit === sha && seal.sourceTree === certificate.tree
    && seal.releaseCertificateSha256 === fileDigest(certificatePath) && seal.kind === args.kind && seal.architecture === args.architecture
    && ["frontend", "runtime"].includes(seal.kind) && ["linux-x64", "linux-arm64"].includes(seal.architecture)
    && sameRun(seal.releaseRun, certificate.producer), "CERT_PACKAGE_INCLUSION_MISMATCH")
  const output = packageIdentity(args)
  fail(canonical(seal.output) === canonical(output) && seal.outputDigest === digest(output), "CERT_PACKAGE_OUTPUT_CHANGED")
  return { status: "VERIFIED_PACKAGE_INCLUSION", sha, kind: seal.kind, architecture: seal.architecture, outputDigest: seal.outputDigest, deploymentCertified: false }
}

/** Standalone verification has an authenticated remote trust anchor. Offline
 * verify-certificate checks structure/content only; same-run workflow consumers
 * receive the file directly from their required certification job instead.
 */
export async function verifyPublishedCertificate(root, sha, certificatePath, { runId, artifactId, token }) {
  const certificate = readJson(certificatePath)
  verifyCertificate(root, sha, certificate)
  fail(token && /^\d+$/.test(String(runId)) && /^\d+$/.test(String(artifactId)), "CERT_AUTHENTICATED_PROVENANCE_REQUIRED")
  const repository = certificate.repository, repo = `/repos/${repository}`
  const expectedRepository = canonicalRepository(root, sha)
  const [run, artifact, branch] = await Promise.all([
    githubGet(`${repo}/actions/runs/${runId}`, token),
    githubGet(`${repo}/actions/artifacts/${artifactId}`, token),
    githubGet(`${repo}/branches/main`, token),
  ])
  fail(branch.name === "main" && branch.protected === true && run.status === "completed" && run.conclusion === "success"
    && run.event === "push" && run.path === ".github/workflows/production-release.yml" && run.head_branch === "main"
    && run.head_repository?.full_name === repository && run.repository?.full_name === repository && run.head_sha === sha
    && String(run.repository.id) === expectedRepository.repositoryId && String(run.head_repository.id) === expectedRepository.repositoryId
    && String(run.repository.owner?.id) === expectedRepository.repositoryOwnerId
    && String(run.id) === certificate.runId && String(run.run_attempt) === certificate.runAttempt, "CERT_PUBLISHED_PRODUCER_MISMATCH")
  fail(artifact.id === Number(artifactId) && !artifact.expired
    && artifact.name === `release-certification-${sha}-${run.id}-${run.run_attempt}`
    && artifact.workflow_run?.id === run.id && artifact.workflow_run?.head_sha === sha
    && artifact.workflow_run?.repository_id === run.repository.id && artifact.workflow_run?.head_repository_id === run.repository.id
    && /^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? ""), "CERT_PUBLISHED_ARTIFACT_MISMATCH")
  const archive = await artifactBytes(repository, artifactId, token)
  fail(`sha256:${digest(archive)}` === artifact.digest && archive.length === artifact.size_in_bytes, "CERT_ARCHIVE_DIGEST_CHANGED")
  const actual = unpackArtifact(archive, ["certification.json"])["certification.json"]
  fail(digest(actual) === fileDigest(certificatePath), "CERT_PUBLISHED_CERTIFICATE_CHANGED")
  return { schema: "finnor.authenticated-certification.v1", status: "VERIFIED", sha, repository, runId: String(run.id),
    runAttempt: String(run.run_attempt), artifactId: artifact.id, artifactDigest: artifact.digest,
    certificateSha256: digest(actual), packagingCertified: false, deploymentCertified: false }
}

function argumentsFor(argv) {
  const command = argv.shift(), options = {}
  while (argv.length) {
    const key = argv.shift()
    fail(/^--[a-z][a-z-]*$/.test(key), "CERT_ARGUMENT")
    fail(!(key in options), "CERT_DUPLICATE_ARGUMENT")
    options[key] = key === "--require-github-context" ? true : argv.shift()
    fail(options[key] !== undefined, "CERT_ARGUMENT_VALUE")
  }
  return { command, options }
}
export async function main(argv = process.argv.slice(2)) {
  const { command, options: a } = argumentsFor([...argv])
  const allowed = new Set(["--repository", "--sha", "--output", "--baseline-sha", "--component", "--needs-json", "--components-dir", "--certificate", "--require-github-context", "--kind", "--architecture", "--artifact", "--image-ref", "--image-id", "--seal", "--run-id", "--artifact-id"])
  fail(Object.keys(a).every(key => allowed.has(key)), "CERT_UNKNOWN_ARGUMENT")
  const root = resolve(a["--repository"] ?? ROOT), sha = a["--sha"]
  fail(SHA.test(sha ?? ""), "CERT_FULL_SHA_REQUIRED")
  let result
  if (command === "plan") {
    cleanSource(root, sha)
    result = makePlan(root, sha, a["--baseline-sha"])
  } else if (command === "run-check") {
    fail(a["--component"] === "workspace-contract" && isAbsolute(a["--output"] ?? ""), "CERT_COMPONENT_OR_OUTPUT")
    result = await runWorkspaceCheck(root, sha, a["--output"], { token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN })
  } else if (command === "assemble") {
    const context = githubContext()
    const component = verifyIncludedComponent(root, sha, a["--components-dir"], context)
    result = assembleCertificate(root, sha, JSON.parse(a["--needs-json"]), [component], context)
  } else if (command === "verify-certificate") {
    result = verifyCertificate(root, sha, readJson(a["--certificate"]), { requireGithubContext: a["--require-github-context"] === true })
  } else if (command === "verify-published-certificate") {
    result = await verifyPublishedCertificate(root, sha, a["--certificate"], { runId: a["--run-id"], artifactId: a["--artifact-id"], token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN })
  } else if (command === "bind-package" || command === "verify-package") {
    const args = { kind: a["--kind"], architecture: a["--architecture"], artifact: a["--artifact"], imageRef: a["--image-ref"], imageId: a["--image-id"], requireGithubContext: a["--require-github-context"] === true }
    result = command === "bind-package" ? bindPackage(root, sha, a["--certificate"], args) : verifyPackage(root, sha, a["--certificate"], readJson(a["--seal"]), args)
  } else throw new Error("CERT_UNKNOWN_COMMAND")
  if (a["--output"] && command !== "run-check") writeJson(a["--output"], result)
  console.log(JSON.stringify(result))
  return result
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(JSON.stringify({ status: "REFUSED", code: /^CERT_[A-Z0-9_-]+$/.test(error.message) ? error.message : "CERT_VERIFICATION_FAILED" })); process.exitCode = 1 })
}
