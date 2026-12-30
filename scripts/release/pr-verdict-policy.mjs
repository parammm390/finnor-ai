import { readGit } from "./worktree-state.mjs"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

export function writeChangedFilesEvidence({ path, files, head, base }) {
  const body = JSON.stringify({ schema: "finnor.pr-changed-files.v1", head, base, files }) + "\n"
  writeFileSync(path, body, { flag: "wx" })
  return createHash("sha256").update(body).digest("hex")
}

export function readChangedFilesEvidence({ path, expectedSha256, head, base }) {
  const body = readFileSync(path)
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 ?? "") || createHash("sha256").update(body).digest("hex") !== expectedSha256) throw Error("changed-file evidence digest mismatch")
  const manifest = JSON.parse(body.toString("utf8"))
  if (manifest.schema !== "finnor.pr-changed-files.v1" || manifest.head !== head || manifest.base !== base || !/^[a-f0-9]{40}$/.test(head ?? "") || !/^[a-f0-9]{40}$/.test(base ?? "")) throw Error("changed-file evidence identity mismatch")
  if (!Array.isArray(manifest.files) || manifest.files.some(path => typeof path !== "string")) throw Error("changed-file evidence is invalid")
  return manifest.files
}

// Treat build graphs and database shape as shared inputs. In particular,
// the worker bundles selected UI files from outside the backend directory.
const newManager = path => /(^|\/)(?:bun\.lockb?|pnpm-lock\.yaml|yarn\.lock)$/.test(path)

function sharedInput(path) {
  return /(^|\/)(?:tsconfig(?:\.[^/]+)?\.json|package-lock\.json|[^/]*schema\.(?:sql|prisma|graphql|json|ts))$/.test(path)
    || /(^|\/)(?:schemas|migrations)\//.test(path)
    || path.startsWith(".github/workflows/")
}

const workerInputs = new Set([
  "src/components/centropy/canvas/CanvasDocument.tsx",
  "src/components/centropy/canvas/CapitalProgramPanel.tsx",
  "src/components/centropy/canvas/ElicitationProtocolReview.tsx",
  "src/components/centropy/canvas/EnterpriseApplicationPanel.tsx",
  "src/components/centropy/canvas/IdentifiedSystemPanel.tsx",
  "src/components/centropy/canvas/InteractionProtocolPanel.tsx",
  "src/components/centropy/canvas/LearnedPolicyPanel.tsx",
  "src/components/centropy/canvas/application-client.ts",
  "src/components/centropy/canvas/canvas-compose.ts",
  "src/components/centropy/canvas/canvas-contract.ts",
  "src/components/centropy/canvas/elicitation-protocol-view.ts",
  "src/lib/centropy/capability-manifest.generated.json",
  "scope-r/r3-incentive-rule-synthesis/verification-plan.json",
])

export function classifyPullRequestFiles(files) {
  const shared = files.some(sharedInput) || files.some(newManager)
  return {
    backend: shared || files.some(path => workerInputs.has(path)) || files.some((path) => path === ".dockerignore" || path.startsWith("vendor/") || path.startsWith("finnor-os/") || path.startsWith("scripts/release/") || path.startsWith("scripts/project-z/") || path.startsWith("scope-z/") || path.startsWith("docs/centropy/project-z") || path.startsWith("infra/") || path.startsWith(".github/workflows/") || /^(package(?:-lock)?\.json|JARVIS-CREDENTIALS-LEDGER\.md|\.gitleaks\.toml)$/.test(path)),
    root: shared || files.some((path) => /^finnor-os\/(apps\/api\/app\/api\/|packages\/(shared-types|domain-plugins)\/)/.test(path) || /^(src\/|public\/|e2e\/|vendor\/|scripts\/|package(?:-lock)?\.json$|next\.config|next-env\.d\.ts$|tsconfig|(?:playwright|vitest|eslint|postcss|tailwind)\.config|instrumentation(?:-client)?\.[cm]?[jt]s$|\.eslintrc)/.test(path) || path.startsWith(".github/workflows/")),
    dependencies: files.some((path) => /(^|\/)(?:bun\.lockb?|pnpm-lock\.yaml|yarn\.lock)$/.test(path) || path === ".github/workflows/security.yml" || path === "scripts/release/verify-dependency-scan.mjs"
      || /(^|\/)(package(?:-lock)?\.json|(?:[^/]+-)?requirements(?:[-_.][^/]+)?\.(?:txt|lock)|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|Dockerfile(?:\.[^/]+)?)$/.test(path)
      || /(^|\/)\.cargo\/config(?:\.toml)?$/.test(path) || path.startsWith("vendor/")),
  }
}

export function encodeChangedFiles(files) {
  return Buffer.from(JSON.stringify(files), "utf8").toString("base64")
}

export function requiresSourceChecks(files, { backend, root }) {
  return backend || root || files.some(path =>
    /^(?:packages|app|components|styles|scope-postz)\//.test(path) ||
    path === "scope-frontier5/x1-institutional-programme-compiler/verification-plan.json" ||
    ["README.md", "AGENTS.md", "docs/release/system-contract-map.md", "docs/release/private-equity-phase4.md"].includes(path))
}

export function decodeChangedFiles(value) {
  if (!value) return []
  const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8"))
  if (!Array.isArray(parsed) || parsed.some((path) => typeof path !== "string")) throw new Error("changed-file evidence is invalid")
  return parsed
}

export function evaluateRequiredPrVerdict({ draft = false, files, classifyResult, sourceResult, backendApplicable, backendResult, rootApplicable, rootResult, dependencyApplicable, securityResult, replayResult, readinessResult }) {
  const requiredOrNa = (applicable, result) => applicable
    ? { applicability: "REQUIRED", result }
    : { applicability: "N/A", result: "not_applicable" }
  const runtime = (applicable, result) => draft && applicable && result === "skipped"
    ? { applicability: "ON_READY_FOR_REVIEW", result: "deferred" }
    : requiredOrNa(applicable, result)
  const verdict = {
    schema: draft ? "finnor-draft-feedback.v1" : "finnor-pr-verdict.v1",
    changedFiles: files,
    gates: {
      classify: { applicability: "REQUIRED", result: classifyResult },
      source: requiredOrNa(requiresSourceChecks(files, { backend: backendApplicable, root: rootApplicable }), sourceResult),
      backend: runtime(backendApplicable, backendResult),
      root: runtime(rootApplicable, rootResult),
      gitleaks: { applicability: "REQUIRED_EVERY_PR", result: securityResult },
      dependencies: requiredOrNa(dependencyApplicable, securityResult),
      replay: runtime(backendApplicable, replayResult),
      readiness: runtime(backendApplicable, readinessResult),
    },
  }
  const failures = []
  // Run all checks first. The existing pinned scanner cannot certify a new package manager.
  if (files.some(newManager)) failures.push("Register the new lockfile in security.yml and verify-dependency-scan.mjs before enabling it")
  // A dropped job output is read as false by the caller. It cannot turn a
  // mandatory gate into N/A when the SHA-bound manifest says otherwise.
  const scope = classifyPullRequestFiles(files)
  if (scope.backend !== backendApplicable || scope.root !== rootApplicable
      || scope.dependencies !== dependencyApplicable) failures.push("scope disagrees with changed files")
  if (verdict.gates.classify.result !== "success") failures.push("scope classification")
  if (verdict.gates.source.applicability === "REQUIRED" && sourceResult !== "success") failures.push("source checks")
  if (verdict.gates.backend.applicability === "REQUIRED" && verdict.gates.backend.result !== "success") failures.push("backend")
  if (verdict.gates.root.applicability === "REQUIRED" && verdict.gates.root.result !== "success") failures.push("root")
  if (verdict.gates.gitleaks.result !== "success") failures.push("universal security/gitleaks")
  if (verdict.gates.replay.applicability === "REQUIRED" && replayResult !== "success") failures.push("Dealer Zero replay")
  if (verdict.gates.readiness.applicability === "REQUIRED" && readinessResult !== "success") failures.push("release readiness")
  verdict.verdict = failures.length ? "FAIL" : draft ? "DRAFT_FEEDBACK_ONLY" : "PASS"
  return { verdict, failures }
}
export function changedPullRequestFiles({ base, head, cwd = process.cwd() }) {
  if (![base, head].every(value => /^[0-9a-f]{40}$/.test(value ?? ""))) throw new Error("PR diff requires full commit SHAs")
  const git = args => readGit(args, cwd)
  const mergeBase = git(["merge-base", base, head]).trim()
  // Disable rename folding so moving code into docs retains the deleted code
  // path. NUL separation preserves spaces, newlines and non-ASCII filenames.
  return git(["diff", "--no-renames", "--name-only", "-z", "--diff-filter=ACDMRT", mergeBase, head]).split("\0").filter(Boolean)
}
