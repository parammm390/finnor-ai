import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { assembleCertificate, bindPackage, cleanSource, componentClosure, digest, fileDigest, makePlan, runWorkspaceCheck, runtimeInputs, verifyCertificate, verifyComponentEvidence, verifyIncludedComponent, verifyPackage, verifyPublishedCertificate } from "./incremental-certification.mjs"

const originalRoot = fileURLToPath(new URL("../..", import.meta.url))
const policyPath = "infra/deployment/incremental-certification.json"
const nativePath = "finnor-os/packages/epistemic-runtime/native/z4-execution-proof"
const controls = [policyPath, "infra/deployment/production.contract.json", "scripts/release/incremental-certification.mjs", ".github/workflows/source-checks.yml", ".github/workflows/production-release.yml", "infra/deployment/release-toolchain.json"]
function command(root, executable, args) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}
const git = (root, ...args) => command(root, "git", args)
function put(root, path, value) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value) }
const commit = root => { git(root, "add", "-A"); git(root, "commit", "--quiet", "-m", "fixture change"); return git(root, "rev-parse", "HEAD") }
function context(sha, runId = "100") {
  return { githubActions: true, refProtected: true, repository: "example/centropy", repositoryId: "20", repositoryOwnerId: "30", runId, runAttempt: "1", sha,
    ref: "refs/heads/main", event: "push", workflowRef: "example/centropy/.github/workflows/production-release.yml@refs/heads/main" }
}
function needs(sha) {
  return { "source-release-gate": { result: "success" }, "backend-release-gate": { result: "success" },
    "security-release-gate": { result: "success" }, "readiness-release-gate": { result: "success" }, "root-release-gate": { result: "success" },
    "release-profile": { result: "success", outputs: { source_sha: sha, release_profile: "LEGACY_VERIFIED_MARKER_ABSENT" } },
    "phase-w-release-gate": { result: "skipped" } }
}
function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), "finnor-certification-test-")), root = join(parent, "repo")
  mkdirSync(root)
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  git(root, "init", "--quiet")
  git(root, "config", "user.name", "Certification fixture")
  git(root, "config", "user.email", "fixture@example.invalid")
  for (const path of [...controls, "scripts/generate-workspace-contract.mjs"]) {
    mkdirSync(dirname(join(root, path)), { recursive: true }); copyFileSync(join(originalRoot, path), join(root, path))
  }
  const toolchain = JSON.parse(readFileSync(join(root, "infra/deployment/release-toolchain.json")))
  const contract = JSON.parse(readFileSync(join(root, "infra/deployment/production.contract.json")))
  contract.canonicalGit = { ...contract.canonicalGit, repository: "example/centropy", repositoryId: "20", repositoryOwnerId: "30" }
  put(root, "infra/deployment/production.contract.json", JSON.stringify(contract))
  toolchain.nodeVersion = process.version.slice(1)
  put(root, "infra/deployment/release-toolchain.json", JSON.stringify(toolchain))
  put(root, "finnor-os/apps/api/lib/workspace-config.ts", "export const workspace = { version: 1 };\n")
  command(root, process.execPath, ["scripts/generate-workspace-contract.mjs"])
  put(root, "src/app/page.tsx", "export default function Page() { return 'first'; }\n")
  put(root, "finnor-os/apps/worker/src/handler.ts", "export const handler = 1;\n")
  put(root, "finnor-os/packages/shared-types/src/contract.ts", "export const version = 1;\n")
  put(root, `${nativePath}/Cargo.lock`, "# locked fixture\n")
  put(root, `${nativePath}/src/main.rs`, "fn main() {}\n")
  put(root, "finnor-os/scripts/project-z/z4/toolchain-pins.json", '{"compiler":"1"}\n')
  return { parent, root, sha: commit(root) }
}
const fresh = (f, output, runId = "100") => runWorkspaceCheck(f.root, f.sha, join(f.parent, output), { context: context(f.sha, runId), restore: async () => ({ miss: "TEST_NO_BASELINE" }) })

test("content identity survives a web edit but each release gets its own inclusion", async t => {
  const f = fixture(t), base = f.sha
  await fresh(f, "first")
  const first = JSON.parse(readFileSync(join(f.parent, "first/evidence.json")))
  put(f.root, "src/app/page.tsx", "export default function Page() { return 'second'; }\n")
  f.sha = commit(f.root)
  await fresh(f, "second", "101")
  const second = JSON.parse(readFileSync(join(f.parent, "second/evidence.json")))
  assert.notEqual(first.source.sha, second.source.sha)
  assert.equal(first.contentIdentity, second.contentIdentity)
  const plan = makePlan(f.root, f.sha, base)
  assert.equal(plan.components.find(item => item.id === "workspace-contract").unchanged, true)
  assert.equal(plan.components.find(item => item.id === "z4-native").disposition, "RERUN_UNPROVEN_CLOSURE")
  assert.equal(plan.components.find(item => item.id === "security").disposition, "RUN_FRESH")
  assert.throws(() => verifyIncludedComponent(f.root, f.sha, join(f.parent, "first"), context(f.sha, "101")), /CERT_INCLUSION_SOURCE_MISMATCH/)
})

test("generated contract changes expire its evidence; native compiler pin expires native input identity", t => {
  const f = fixture(t), base = f.sha
  const before = makePlan(f.root, base)
  put(f.root, "scripts/generated/workspace-contract.ts", "// changed generated schema\n")
  f.sha = commit(f.root)
  const schema = makePlan(f.root, f.sha, base)
  assert.equal(schema.components.find(item => item.id === "workspace-contract").disposition, "RERUN_INPUT_CHANGED")
  assert.deepEqual(schema.components.find(item => item.id === "workspace-contract").expiredInputs, ["scripts/generated/workspace-contract.ts"])
  assert.equal(schema.components.find(item => item.id === "z4-native").unchanged, true)
  const schemaSha = f.sha
  put(f.root, "finnor-os/scripts/project-z/z4/toolchain-pins.json", '{"compiler":"2"}\n')
  f.sha = commit(f.root)
  const pin = makePlan(f.root, f.sha, schemaSha)
  assert.equal(pin.components.find(item => item.id === "z4-native").unchanged, false)
  assert.equal(pin.components.find(item => item.id === "workspace-contract").unchanged, true)
  assert.notEqual(before.components.find(item => item.id === "runtime-package").inputDigest, pin.components.find(item => item.id === "runtime-package").inputDigest)
})

test("new nested native source, fixture, dependency lock, mode, compiler settings and architecture invalidate", t => {
  const f = fixture(t), initial = componentClosure(f.root, f.sha, "z4-native")
  put(f.root, `${nativePath}/src/nested/input.rs`, "pub const VALUE: u8 = 1;\n")
  f.sha = commit(f.root)
  assert.notEqual(componentClosure(f.root, f.sha, "z4-native").inputDigest, initial.inputDigest)
  const backend = componentClosure(f.root, f.sha, "backend-tests")
  put(f.root, "finnor-os/tests/fixtures/oracle.json", '{"expected":"independent"}\n')
  put(f.root, "finnor-os/package-lock.json", '{"lockfileVersion":3}\n')
  put(f.root, "finnor-os/tsconfig.json", '{"compilerOptions":{"strict":true}}\n')
  f.sha = commit(f.root)
  assert.notEqual(componentClosure(f.root, f.sha, "backend-tests").inputDigest, backend.inputDigest)
  const beforeMode = componentClosure(f.root, f.sha, "workspace-contract")
  chmodSync(join(f.root, "scripts/generate-workspace-contract.mjs"), 0o755)
  f.sha = commit(f.root)
  assert.notEqual(componentClosure(f.root, f.sha, "workspace-contract").inputDigest, beforeMode.inputDigest)
  const runtime = runtimeInputs()
  assert.notEqual(componentClosure(f.root, f.sha, "workspace-contract", runtime).inputDigest,
    componentClosure(f.root, f.sha, "workspace-contract", { ...runtime, architecture: "linux-other" }).inputDigest)
})

test("a changed recipe cannot declare its newly added reads proven", t => {
  const f = fixture(t)
  const recipe = join(f.root, "scripts/generate-workspace-contract.mjs")
  writeFileSync(recipe, readFileSync(recipe, "utf8") + "\nawait readFile('/unmodelled-input', 'utf8');\n")
  f.sha = commit(f.root)
  const closure = componentClosure(f.root, f.sha, "workspace-contract")
  assert.equal(closure.proof.proven, false)
  assert.equal(makePlan(f.root, f.sha).components.find(item => item.id === "workspace-contract").disposition, "RERUN_UNPROVEN_CLOSURE")
})

test("dirty source, symlink replacement and hidden assume-unchanged edits cannot be labelled committed", async t => {
  const f = fixture(t)
  put(f.root, "src/app/page.tsx", "dirty\n")
  assert.throws(() => cleanSource(f.root, f.sha), /CERT_DIRTY_SOURCE/)
  git(f.root, "checkout", "--", "src/app/page.tsx")
  git(f.root, "update-index", "--assume-unchanged", "finnor-os/apps/api/lib/workspace-config.ts", "scripts/generated/workspace-contract.ts")
  put(f.root, "finnor-os/apps/api/lib/workspace-config.ts", "export const workspace = { version: 2 };\n")
  command(f.root, process.execPath, ["scripts/generate-workspace-contract.mjs"])
  assert.equal(git(f.root, "status", "--porcelain"), "")
  await assert.rejects(fresh(f, "hidden"), /CERT_WORKTREE_INPUT_MISMATCH/)
  git(f.root, "update-index", "--no-assume-unchanged", "finnor-os/apps/api/lib/workspace-config.ts", "scripts/generated/workspace-contract.ts")
  git(f.root, "checkout", "--", "finnor-os/apps/api/lib/workspace-config.ts", "scripts/generated/workspace-contract.ts")
  const target = join(f.parent, "source.ts")
  copyFileSync(join(f.root, "finnor-os/apps/api/lib/workspace-config.ts"), target)
  rmSync(join(f.root, "finnor-os/apps/api/lib/workspace-config.ts"))
  symlinkSync(target, join(f.root, "finnor-os/apps/api/lib/workspace-config.ts"))
  await assert.rejects(fresh(f, "symlink"), /CERT_DIRTY_SOURCE|CERT_INPUT_SYMLINK/)
})

test("wrong output bytes, asserted success, content digest, and unproven closure are refused", async t => {
  const f = fixture(t)
  await fresh(f, "evidence")
  const evidence = JSON.parse(readFileSync(join(f.parent, "evidence/evidence.json")))
  const result = readFileSync(join(f.parent, "evidence/result.json")), closure = componentClosure(f.root, f.sha, "workspace-contract")
  assert.equal(verifyComponentEvidence(evidence, result, closure), evidence.contentIdentity)
  assert.throws(() => verifyComponentEvidence(evidence, Buffer.from("altered"), closure), /CERT_COMPONENT_OUTPUT_CHANGED/)
  assert.throws(() => verifyComponentEvidence({ ...evidence, result: "FAIL" }, result, closure), /CERT_COMPONENT_RESULT/)
  assert.throws(() => verifyComponentEvidence({ ...evidence, contentIdentity: "0".repeat(64) }, result, closure), /CERT_COMPONENT_IDENTITY_CHANGED/)
  assert.throws(() => verifyComponentEvidence(evidence, result, { ...closure, proof: { proven: false } }), /CERT_REUSE_UNPROVEN_OR_FRESH/)
})

function transport(t, f, directory, producerSha, targetSha, runId, alter = value => value) {
  const paths = ["evidence.json", "result.json", "inclusion.json"]
  const zipPath = join(f.parent, `archive-${runId}.zip`)
  command(f.parent, "python3", ["-I", "-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:\n for n in ('evidence.json','result.json','inclusion.json'): z.write(sys.argv[2]+'/'+n,n)", zipPath, directory])
  const bytes = readFileSync(zipPath), id = Number(runId)
  const treeSha = git(f.root, "rev-parse", `${producerSha}^{tree}`)
  const tree = git(f.root, "ls-tree", "-rz", "--full-tree", producerSha).split("\0").filter(Boolean).map(record => {
    const [meta, path] = record.split("\t"), [mode, type, sha] = meta.split(" ")
    return { path, mode, type, sha }
  })
  let metadata = {
    branch: { name: "main", protected: true },
    run: { id, run_attempt: 1, status: "completed", conclusion: "success", event: "push", head_branch: "main", head_sha: producerSha,
      path: ".github/workflows/production-release.yml", repository: { id: 20, owner: { id: 30 }, full_name: "example/centropy" }, head_repository: { id: 20, full_name: "example/centropy" } },
    artifact: { id: 25, name: `component-workspace-contract-${id}-1`, digest: `sha256:${digest(bytes)}`, size_in_bytes: bytes.length, expired: false,
      workflow_run: { id, head_sha: producerSha, head_branch: "main", repository_id: 20, head_repository_id: 20 } },
    comparison: { status: "ahead", base_commit: { sha: producerSha, commit: { tree: { sha: treeSha } } }, merge_base_commit: { sha: producerSha }, commits: [{ sha: targetSha }] },
    producerTree: { sha: treeSha, truncated: false, tree },
  }
  metadata = alter(metadata)
  let compareRead = false, storageRead = false
  const request = async (url, init = {}) => {
    const text = String(url), path = new URL(url).pathname
    if (text === "https://artifacts.example.invalid/archive.zip") {
      assert.equal(init.headers?.Authorization, undefined, "bearer credential must not follow storage redirect")
      storageRead = true; return new Response(bytes)
    }
    assert.equal(init.headers.Authorization, "Bearer fixture-token")
    let value
    if (path.endsWith("/branches/main")) value = metadata.branch
    else if (path.endsWith("/actions/workflows/production-release.yml/runs")) value = { workflow_runs: [metadata.run] }
    else if (path.endsWith(`/actions/runs/${id}/artifacts`)) value = { artifacts: [metadata.artifact] }
    else if (path.endsWith(`/actions/runs/${id}`)) value = metadata.run
    else if (path.includes("/compare/")) { assert.equal(path.split("/compare/")[1], `${producerSha}...${targetSha}`); compareRead = true; value = metadata.comparison }
    else if (path.includes("/git/trees/")) value = metadata.producerTree
    else if (path.endsWith("/actions/artifacts/25/zip")) return new Response(null, { status: 302, headers: { location: "https://artifacts.example.invalid/archive.zip" } })
    else if (path.endsWith("/actions/artifacts/25")) value = metadata.artifact
    else throw new Error(`Unexpected endpoint ${path}`)
    return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } })
  }
  t.mock.method(globalThis, "fetch", request)
  return { metadata, observed: () => ({ compareRead, storageRead }), evidenceBytes: readFileSync(join(directory, paths[0])), resultBytes: readFileSync(join(directory, paths[1])), inclusion: JSON.parse(readFileSync(join(directory, paths[2]))) }
}

test("real archive verifier supports repeated trusted warm reuse with fresh exact-SHA inclusions", async t => {
  const f = fixture(t), firstSha = f.sha
  await fresh(f, "first", "100")
  put(f.root, "src/app/page.tsx", "second web edit\n"); f.sha = commit(f.root)
  const firstTransport = transport(t, f, join(f.parent, "first"), firstSha, f.sha, "100")
  const second = await runWorkspaceCheck(f.root, f.sha, join(f.parent, "second"), { context: context(f.sha, "200"), token: "fixture-token" })
  assert.equal(second.disposition, "REUSED_VERIFIED_COMPONENT")
  assert.deepEqual(firstTransport.observed(), { compareRead: true, storageRead: true })
  assert.equal(second.sourceCommit, f.sha)
  assert.equal(second.originalSourceCommit, firstSha)
  const secondSha = f.sha
  put(f.root, "src/app/page.tsx", "third web edit\n"); f.sha = commit(f.root)
  transport(t, f, join(f.parent, "second"), secondSha, f.sha, "200")
  const third = await runWorkspaceCheck(f.root, f.sha, join(f.parent, "third"), { context: context(f.sha, "300"), token: "fixture-token" })
  assert.equal(third.disposition, "REUSED_VERIFIED_COMPONENT")
  assert.equal(third.originalSourceCommit, firstSha)
  assert.equal(third.trustedProvenance.runId, "200")
  verifyIncludedComponent(f.root, f.sha, join(f.parent, "third"), context(f.sha, "300"))
})

test("failed, fork, wrong-workflow, expired, unauthenticated, altered and divergent baselines require a fresh run", async t => {
  const f = fixture(t), base = f.sha
  await fresh(f, "first")
  put(f.root, "src/app/page.tsx", "updated\n"); f.sha = commit(f.root)
  const cases = [
    value => { value.run.conclusion = "failure"; return value },
    value => { value.run.head_repository.full_name = "fork/centropy"; return value },
    value => { value.run.repository.id = 21; return value },
    value => { value.run.event = "pull_request"; return value },
    value => { value.run.path = ".github/workflows/untrusted.yml"; return value },
    value => { value.artifact.expired = true; return value },
    value => { value.artifact.digest = `sha256:${"0".repeat(64)}`; return value },
    value => { value.comparison.status = "diverged"; return value },
    value => { value.branch.protected = false; return value },
    value => { value.artifact.workflow_run.head_sha = "0".repeat(40); return value },
    value => { value.producerTree.tree.find(item => item.path === "scripts/release/incremental-certification.mjs").sha = "0".repeat(40); return value },
    value => { value.producerTree.truncated = true; return value },
  ]
  for (const [index, alter] of cases.entries()) {
    transport(t, f, join(f.parent, "first"), base, f.sha, "100", alter)
    const result = await runWorkspaceCheck(f.root, f.sha, join(f.parent, `refused-${index}`), { context: context(f.sha, "201"), token: "fixture-token" })
    assert.equal(result.disposition, "RAN_FRESH", `case ${index}`)
  }
})

test("fresh release certificate requires every original gate, exact merged SHA, phase qualification and current main context", async t => {
  const f = fixture(t)
  await fresh(f, "evidence")
  const component = verifyIncludedComponent(f.root, f.sha, join(f.parent, "evidence"), context(f.sha))
  const valid = assembleCertificate(f.root, f.sha, needs(f.sha), [component], context(f.sha))
  assert.equal(verifyCertificate(f.root, f.sha, valid, { context: context(f.sha), requireGithubContext: true }).packagingCertified, false)
  for (const gate of ["source-release-gate", "backend-release-gate", "security-release-gate", "readiness-release-gate", "root-release-gate"]) {
    const altered = needs(f.sha); altered[gate].result = "skipped"
    assert.throws(() => assembleCertificate(f.root, f.sha, altered, [component], context(f.sha)), /NOT_SUCCESS/)
  }
  const wrongProfile = needs(f.sha); wrongProfile["release-profile"].outputs.source_sha = "0".repeat(40)
  assert.throws(() => assembleCertificate(f.root, f.sha, wrongProfile, [component], context(f.sha)), /CERT_PROFILE_SHA_MISMATCH/)
  const phase = needs(f.sha); phase["release-profile"].outputs.release_profile = "PHASE_W_FULL_PRD"
  assert.throws(() => assembleCertificate(f.root, f.sha, phase, [component], context(f.sha)), /CERT_PHASE_W_REQUIRED/)
  assert.throws(() => assembleCertificate(f.root, f.sha, needs(f.sha), [component], { ...context(f.sha), event: "pull_request" }), /CERT_PROTECTED_MAIN_CONTEXT_REQUIRED/)
  assert.throws(() => assembleCertificate(f.root, f.sha, needs(f.sha), [component], { ...context(f.sha), repository: "fork/centropy" }), /CERT_CANONICAL_REPOSITORY_MISMATCH/)
  assert.throws(() => verifyCertificate(f.root, f.sha, valid, { now: Date.parse(valid.expiresAt) }), /CERT_RELEASE_STALE/)
  assert.throws(() => verifyCertificate(f.root, f.sha, valid, { context: context(f.sha, "200"), requireGithubContext: true }), /CERT_CROSS_RUN_RELEASE/)
  const changed = structuredClone(valid); changed.plan.components[0].disposition = "SKIP"
  assert.throws(() => verifyCertificate(f.root, f.sha, changed), /CERT_COMPONENT_PLAN_MISSING/)
})

test("package seals bind precise bytes or image digest, architecture, source and certificate", async t => {
  const f = fixture(t)
  await fresh(f, "evidence")
  const component = verifyIncludedComponent(f.root, f.sha, join(f.parent, "evidence"), context(f.sha))
  const certificate = assembleCertificate(f.root, f.sha, needs(f.sha), [component], context(f.sha))
  const certificatePath = join(f.parent, "certification.json"), artifact = join(f.parent, "frontend.tar.gz")
  writeFileSync(certificatePath, JSON.stringify(certificate, null, 2) + "\n")
  writeFileSync(artifact, "independently known package bytes")
  const args = { artifact, kind: "frontend", architecture: `${process.platform}-${process.arch}` }
  const seal = bindPackage(f.root, f.sha, certificatePath, args)
  assert.equal(seal.output.sha256, fileDigest(artifact))
  verifyPackage(f.root, f.sha, certificatePath, seal, args)
  writeFileSync(artifact, "substituted package bytes")
  assert.throws(() => verifyPackage(f.root, f.sha, certificatePath, seal, args), /CERT_PACKAGE_OUTPUT_CHANGED/)
  assert.throws(() => verifyPackage(f.root, f.sha, certificatePath, { ...seal, architecture: "linux-other" }, args), /CERT_PACKAGE_INCLUSION_MISMATCH/)
  const image = { imageRef: `ghcr.io/example/runtime@sha256:${"1".repeat(64)}`, imageId: `sha256:${"2".repeat(64)}`, kind: "runtime", architecture: args.architecture }
  const imageSeal = bindPackage(f.root, f.sha, certificatePath, image)
  assert.throws(() => verifyPackage(f.root, f.sha, certificatePath, imageSeal, { ...image, imageId: `sha256:${"3".repeat(64)}` }), /CERT_PACKAGE_OUTPUT_CHANGED/)
  assert.throws(() => bindPackage(f.root, f.sha, certificatePath, { ...image, imageRef: "ghcr.io/example/runtime:latest" }), /CERT_IMMUTABLE_IMAGE_REQUIRED/)
})

test("standalone release verification authenticates the archive and successful exact-SHA producer", async t => {
  const f = fixture(t)
  await fresh(f, "evidence")
  const component = verifyIncludedComponent(f.root, f.sha, join(f.parent, "evidence"), context(f.sha))
  const certificate = assembleCertificate(f.root, f.sha, needs(f.sha), [component], context(f.sha))
  const path = join(f.parent, "certification.json"), archivePath = join(f.parent, "certification.zip")
  writeFileSync(path, JSON.stringify(certificate, null, 2) + "\n")
  command(f.parent, "python3", ["-I", "-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z: z.write(sys.argv[2],'certification.json')", archivePath, path])
  const bytes = readFileSync(archivePath)
  const run = { id: 100, run_attempt: 1, status: "completed", conclusion: "success", event: "push", path: ".github/workflows/production-release.yml", head_branch: "main", head_sha: f.sha,
    repository: { id: 20, owner: { id: 30 }, full_name: "example/centropy" }, head_repository: { id: 20, full_name: "example/centropy" } }
  const artifact = { id: 25, name: `release-certification-${f.sha}-100-1`, expired: false, digest: `sha256:${digest(bytes)}`, size_in_bytes: bytes.length,
    workflow_run: { id: 100, head_sha: f.sha, repository_id: 20, head_repository_id: 20 } }
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const parsed = new URL(url)
    if (parsed.hostname === "artifacts.example.invalid") { assert.equal(init.headers?.Authorization, undefined); return new Response(bytes) }
    const route = parsed.pathname
    if (route.endsWith("/zip")) return new Response(null, { status: 302, headers: { location: "https://artifacts.example.invalid/certificate.zip" } })
    const value = route.endsWith("/branches/main") ? { name: "main", protected: true } : route.endsWith("/runs/100") ? run : artifact
    return new Response(JSON.stringify(value))
  })
  const options = { runId: "100", artifactId: "25", token: "fixture-token" }
  assert.equal((await verifyPublishedCertificate(f.root, f.sha, path, options)).status, "VERIFIED")
  run.conclusion = "failure"
  await assert.rejects(verifyPublishedCertificate(f.root, f.sha, path, options), /CERT_PUBLISHED_PRODUCER_MISMATCH/)
  run.conclusion = "success"
  artifact.digest = `sha256:${"0".repeat(64)}`
  await assert.rejects(verifyPublishedCertificate(f.root, f.sha, path, options), /CERT_ARCHIVE_DIGEST_CHANGED/)
  await assert.rejects(verifyPublishedCertificate(f.root, f.sha, path, { ...options, token: null }), /CERT_AUTHENTICATED_PROVENANCE_REQUIRED/)
})

test("source hidden from Git cannot change during trusted restore and receive fresh inclusion", async t => {
  const f = fixture(t)
  await fresh(f, "evidence")
  const evidenceBytes = readFileSync(join(f.parent, "evidence/evidence.json")), evidence = JSON.parse(evidenceBytes)
  const resultBytes = readFileSync(join(f.parent, "evidence/result.json")), output = join(f.parent, "race")
  const restore = async () => {
    git(f.root, "update-index", "--assume-unchanged", "finnor-os/apps/api/lib/workspace-config.ts")
    put(f.root, "finnor-os/apps/api/lib/workspace-config.ts", "export const workspace = { altered: true };\n")
    return { evidence, evidenceBytes, resultBytes, provenance: { artifactDigest: `sha256:${"1".repeat(64)}` } }
  }
  await assert.rejects(runWorkspaceCheck(f.root, f.sha, output, { context: context(f.sha), token: "fixture-token", restore }), /CERT_WORKTREE_INPUT_MISMATCH/)
  assert.equal(existsSync(output), false)
})
