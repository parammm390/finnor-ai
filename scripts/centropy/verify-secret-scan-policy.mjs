import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const binary = resolve(process.argv[2] ?? join(root, ".centropy-certification/tooling/gitleaks-8.24.3/gitleaks"))
const config = join(root, ".gitleaks.toml")
const output = resolve(process.argv[3] ?? join(root, "docs/centropy/evidence/release-candidate-secret-scan/policy.proof.json"))
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const version = spawnSync(binary, ["version"], { encoding: "utf8" })
if (version.status !== 0 || version.stdout.trim() !== "8.24.3") throw new Error("Use the release's pinned Gitleaks 8.24.3 binary")
const temporary = mkdtempSync(join(tmpdir(), "centropy-secret-policy-"))
const reference = "dac03595-1793-4796-a744-a7c0c7dc2d35"
const authoredNegative = ["gf9A3mR7", "zQ2xP6cV", "8bN4kH1s", "D0uW5eTj"].join("")
const authoredAwsId = ["AKIA", "6S8V4PQ3ZN9X2R7T"].join("")
const evidencePath = "docs/centropy/evidence/probe.json"
const m1Path = "finnor-os/scripts/m1/run-e2e.mts"
const p4Path = "finnor-os/scripts/p4/frontier-comparison.mts"
const predicatesPath = "finnor-os/packages/private-equity/src/program-synthesis/owners.ts"
const x1PlanPath = "finnor-os/packages/private-equity/src/program-synthesis/plan.ts"
const x1PlanIdentity = ["p1", "institution", "responsibility", "v1"].join("-")
const peerPath = "scope-x-phase/acceptance/x2-merge-dispositions.md"
const peerCommit = "f496c86af698a5c5ea35971e7b1838ff151a9c98"
const peerMetadata = `Authentic peer:\n\`${peerCommit}\`\n`
const m4Path = "finnor-os/scripts/m4/run-e2e.mts"
const candidatePath = "finnor-os/packages/private-equity/src/capital-program/v2-owners.ts"
const r2AuthPath = "finnor-os/scripts/r2/run-owner.mts"
const r6ModelPath = "finnor-os/scripts/r6/run-e2e.mts"
const r8OwnerPath = "finnor-os/scripts/r8/run-owner.mts"
const schedulePath = "finnor-os/packages/orchestration/src/mission-capacity.ts"
const scheduleKey = ["capacity", "schedule"].join("/")
const y3CheckerPath = "finnor-os/packages/private-equity/src/interaction-synthesis/checker.py"
const y3ContinuationPremise = ["Y3", "CONTINUATION", "ORDER", "PREMISE"].join("_")
const y3ContinuationCheck = `need(key in choices, "${y3ContinuationPremise}")\n`
const r3DigestPaths = ["scope-r/r3-incentive-rule-synthesis/handoff/README.md", "scope-r/r3-incentive-rule-synthesis/status.md"]
const r3ApiDigest = sha("Authored public R3 API source digest fixture")
const r3WorkerDigest = sha("Authored public R3 worker source digest fixture")
const r4SourcePaths = ["producer", "checker"].map(name => `finnor-os/packages/epistemic-runtime/src/identification-plan/${name}.py`)
const r4BrowserPath = "finnor-os/scripts/r4/browser.mts"
const r4ApiPin = ["ad107d01a61c9ba1df2c71ca8e128851c6", "f3b1fee3f9377d5159c34d6b0e50c4"].join("")
const r4AuthMode = ["DISPOSABLE", "RS256", "NO", "BYPASS"].join("_")
const migrationsPath = "docs/release/completed-release-2026-10-08/migration-allocation.json"
const prosePaths = ["scope-pm/completion-c/all-ten-gates.json", "scope-pm/completion-c/all-ten-requirements.json"]
const y5PreparationPath = "scope-postx/y5-uniform-algorithm-discovery/preparation.json"
const y5DigestField = ["official", "Release", "Api", "Digest"].join("")
const y5ReleaseDigest = sha("Authored public Y5 Lean release digest fixture")
const json = (value) => JSON.stringify(value, null, 2) + "\n"
const credential = (field = "apiKey", value = authoredNegative) => `const ${field} = '${value}';\n`
const objectFixture = (name, field, value, spacing = "") => `const ${name}={${field}:${spacing}'${value}'};\n`
const approvalPredicate = "S6_EXACT_APPROVAL_AND_CREDENTIAL_EGRESS"
const observationPredicate = "S6_INDEPENDENT_OBSERVATION"
const predicateFixture = (value = observationPredicate) => `const proposal={remainingPredicates:['${approvalPredicate}','${value}']};\n`
const observationSemantics = "observed/available/known"
const cpuModel = "m1-cpu-boundary"
const revocationModel = "m1-live-revocation"
const duplicateReference = "m4-idempotency"
const proposalCandidate = "m3-nonconsequential-proposal"
const r2Refresh = ["r2", "disposable"].join("-")
const r6Model = ["r6", "synthetic", "mechanics"].join("-")
const r8PublicationKey = ["r8", "publish", "fault"].join("-")
const migrationPins = {
  ["0141_restricted_digest_projection_access.sql"]: "45f4832a2e63eecbab99ccb8ef38c47491ce5f4afef2d6e935df87c090b41aab",
  ["0085_phase1_identity_access_fabric.sql"]: "59f49a2e99bb4c495091e8647e903767f0daf098b6bd7ad1878421e2bd37a982",
  ["0088_staging_os_keychain_auth_profiles.sql"]: "da578eb5b1aeaf158fa568eb3ead7e3b7d64ca92ef8df523297e9dbca77ce57a",
  ["0079_tenant_credential_references.sql"]: "a8b237e21706c24856c625d0bd6a4c1bc6979c86fab7fbb6c625a923fac660ba",
}
const z2PublicationKey = ["z2", "published"].join("-")
const z5RecordedDigest = ["466a0147bd8fc949b0ee4b438591c5a8289", "1127a0471a85b8e2fef31bcf2791d"].join("")
const zMetadata = [
  { name: "z2-public-publication-key", path: "finnor-os/packages/private-equity/src/project-z/z2-coalitions/worker.ts", fields: ["event_key"], baselineCount: 1, bytes: `SELECT id FROM events WHERE event_key='${z2PublicationKey}'\n` },
  { name: "z0-public-api-preimage", path: "finnor-os/scripts/project-z/z0/integration-preimages.json", fields: ["api.ts"], baselineCount: 1, bytes: json({ "finnor-os/packages/private-equity/src/application-semantics/api.ts": "daa82aa0f3e822afed38b0a729ad77c807807dd2706906b56f476485e1c10837" }) },
  ...["backend-types-13-timing.json", "process-e2e-04-timing.json"].map((name, index) => ({ name: `z5-public-api-source-${index}`, path: `scope-z/phase-evidence/z5/${name}`, fields: ["api.ts"], baselineCount: 1, bytes: json({ "finnor-os/packages/private-equity/src/project-z/z5-institution-linker/api.ts": "c7cdd7578fb07199ce9ae05f21683aeeaf4667cb8d3439783c7a616dc9734abe" }) })),
  { name: "z5-public-openapi-client", path: "scope-z/phase-evidence/z5/client-check-01.log", fields: ["OpenAPI client"], baselineCount: 1, bytes: `CENTROPY OpenAPI client: ${z5RecordedDigest}\n` },
]
const metadata = [
  { name: "m1", path: m1Path, fields: ["modelKey"], baselineCount: 2, bytes: objectFixture("first", "modelKey", cpuModel) + objectFixture("second", "modelKey", revocationModel) },
  { name: "p4", path: p4Path, fields: ["modelKey"], baselineCount: 4, bytes: ["consumer", "consumer", "incumbent", "incumbent"].map((kind, index) => objectFixture(`model${index}`, "modelKey", `p4-frontier-${kind}`, " ")).join("") },
  { name: "predicates", path: predicatesPath, fields: ["remainingPredicates"], baselineCount: 1, bytes: predicateFixture() },
  { name: "m4", path: m4Path, fields: ["idempotencyKey"], baselineCount: 3, bytes: Array.from({ length: 3 }, (_, index) => objectFixture(`request${index}`, "idempotencyKey", duplicateReference)).join("") },
  { name: "candidate", path: candidatePath, fields: ["candidateKey"], baselineCount: 1, bytes: objectFixture("candidate", "candidateKey", proposalCandidate) },
  { name: "r2-disposable-refresh", path: r2AuthPath, fields: ["refresh_token"], baselineCount: 1, bytes: objectFixture("session", "refresh_token", r2Refresh) },
  { name: "r6-synthetic-model", path: r6ModelPath, fields: ["modelKey"], baselineCount: 1, bytes: `const model={modelKey: "${r6Model}"};\n` },
  { name: "r8-publication-fixture", path: r8OwnerPath, fields: ["idempotencyKey"], baselineCount: 1, bytes: objectFixture("request", "idempotencyKey", r8PublicationKey) },
  ...r3DigestPaths.map((path, index) => ({ name: `r3-public-digest-${index}`, path, fields: ["API", "worker"], baselineCount: 1, bytes: `API sha256:${r3ApiDigest} and worker sha256:${r3WorkerDigest}\n` })),
  ...r4SourcePaths.map((path, index) => ({ name: `r4-public-source-pin-${index}`, path,
    fields: ["algorithm/identify/api.py"], baselineCount: 1, bytes: json({ "algorithm/identify/api.py": r4ApiPin }) })),
  { name: "r4-auth-boundary-enum", path: r4BrowserPath, fields: ["authentication"], baselineCount: 1,
    bytes: `const fixture={authentication: "${r4AuthMode}"};\n` },
  { name: "migration-pins", path: migrationsPath, fields: Object.keys(migrationPins), baselineCount: 4, bytes: json(migrationPins) },
  ...prosePaths.map((path, index) => ({ name: `prose-${index}`, path, fields: ["verbatim"], baselineCount: 1, bytes: json({ verbatim: `Retain instrument/source revision, token semantics, ${observationSemantics} time, provenance.` }) })),
  { name: "x1-historical-plan", path: x1PlanPath, fields: ["candidateKey"], baselineCount: 1,
    bytes: objectFixture("candidate", "candidateKey", x1PlanIdentity) },
  { name: "y3-continuation-premise", path: y3CheckerPath, fields: ["key in choices"], baselineCount: 1, bytes: y3ContinuationCheck },
  { name: "y5-release-digest", path: y5PreparationPath, fields: [y5DigestField], baselineCount: 1, bytes: json({ [y5DigestField]: y5ReleaseDigest }) },
  { name: "capacity-schedule", path: schedulePath, fields: ["key"], baselineCount: 1, bytes: `return { key: "${scheduleKey}", activity: "capacity" }` },
  ...zMetadata,
]
const scans = []
const historyScans = []
const emptyIgnore = join(temporary, "empty-gitleaksignore")
const scannerOptions = ["--redact=100", "--no-banner", "--ignore-gitleaks-allow", `--gitleaks-ignore-path=${emptyIgnore}`, "--log-level=error"]

// Keep default policy, configured matches and configured clean inputs in
// separate invocations. Each invocation has an independently known exit code.
// The full file identity (including the fixture name) owns each finding.
const batches = new Map()
function scan(name, path, bytes, policy, expectedCount, fields = []) {
  const expectedExit = expectedCount ? 1 : 0
  const key = policy + "-" + expectedExit
  const directory = join(temporary, key)
  const fixturePath = join(directory, name, path)
  mkdirSync(dirname(fixturePath), { recursive: true })
  writeFileSync(fixturePath, bytes, { flag: "wx" })
  const summary = { fixture: name, path, policy, inputSha256: sha(bytes), inputBytes: Buffer.byteLength(bytes), fields, expectedFindingCount: expectedCount }
  if (!batches.has(key)) batches.set(key, { directory, policy, expectedExit, files: new Map() })
  batches.get(key).files.set(fixturePath, { summary, findings: [] })
  scans.push(summary)
  return summary
}

function verifyBatches() {
  for (const [key, { directory, policy, expectedExit, files }] of batches) {
    const report = join(temporary, key + ".json")
    const result = spawnSync(binary, ["dir", directory, ...scannerOptions, "--report-format=json", "--report-path=" + report,
      ...(policy === "configured" ? ["--config=" + config] : [])], { encoding: "utf8", timeout: 30_000 })
    if (result.error || result.status !== expectedExit) throw new Error("Unexpected scanner exit for " + key + ": " + result.status)
    const rows = JSON.parse(readFileSync(report, "utf8"))
    if (!Array.isArray(rows)) throw new Error("Invalid scanner report for " + key)
    for (const finding of rows) {
      if (typeof finding?.RuleID !== "string" || !finding.RuleID) throw new Error("Missing scanner rule identity")
      const owner = files.get(finding.File)
      if (!owner) throw new Error("Unexpected finding outside the fixture inventory")
      owner.findings.push(finding)
    }
    for (const { summary, findings } of files.values()) {
      // All members require the same exit. Record the observed process status.
      summary.exitCode = result.status
      summary.findingCount = findings.length
      summary.ruleIds = [...new Set(findings.map(item => item.RuleID))].sort()
      if (findings.length !== summary.expectedFindingCount) throw new Error("Policy verification failed: " + JSON.stringify(summary))
    }
  }
}

function git(directory, args, input) {
  const result = spawnSync("git", ["-C", directory, ...args], { input, encoding: "utf8", timeout: 30_000 })
  if (result.status !== 0) throw new Error(`Temporary Git fixture failed for ${args[0]}, exit ${result.status}`)
  return result.stdout.trim()
}

function historyProbe(name, placement) {
  const directory = join(temporary, `history-${name}`)
  mkdirSync(directory)
  git(directory, ["init", "--quiet"])
  const author = git(root, ["var", "GIT_AUTHOR_IDENT"])
  const committer = git(root, ["var", "GIT_COMMITTER_IDENT"])
  // Import the same complete snapshots and explicit parent edges in a single
  // Git process. Read back real commit IDs before checking the history scan.
  const stream = []
  const marks = join(temporary, name + ".marks")
  const files = { [m1Path]: metadata[0].bytes }
  let next = 0
  const data = bytes => "data " + Buffer.byteLength(bytes) + "\n" + bytes
  const object = (parents, label) => {
    const mark = ":" + ++next
    stream.push("commit refs/heads/scanner-proof", "mark " + mark, "author " + author,
      "committer " + committer, data(label + "\n"))
    parents.forEach((parent, i) => stream.push((i === 0 ? "from " : "merge ") + parent))
    stream.push("deleteall")
    for (const [path, bytes] of Object.entries(files)) stream.push("M 100644 inline " + path, data(bytes))
    stream.push("")
    return mark
  }
  let base = object([], "Authored scanner proof base")
  let head = base
  let introduced
  for (let number = 1; number <= 34; number++) {
    files["history-sequence.txt"] = `Authored proof step ${number}\n`
    if (number === 1) {
      files[x1PlanPath] = objectFixture("candidate", "candidateKey", x1PlanIdentity)
      files[peerPath] = peerMetadata
    }
    if (placement === "late" && number === 34) files["late-credential.ts"] = credential()
    head = object([head], `Authored scanner proof step ${number}`)
    if (placement === "late" && number === 34) introduced = head
  }
  const linearHead = head
  const savedFiles = { ...files }
  if (placement === "side-parent") files["side-credential.ts"] = credential()
  files["side-marker.txt"] = "Authored side-parent proof\n"
  let side = object([base], "Authored side-parent scanner proof")
  if (placement === "side-parent") introduced = side
  for (const path of Object.keys(files)) delete files[path]
  Object.assign(files, savedFiles)
  if (placement === "merge-only") files["merge-credential.ts"] = credential()
  files[y3CheckerPath] = y3ContinuationCheck
  head = object([linearHead, side], "Authored merge scanner proof")
  if (placement === "merge-only") introduced = head
  git(directory, ["fast-import", "--quiet", "--export-marks=" + marks], stream.join("\n"))
  const ids = new Map(readFileSync(marks, "utf8").trim().split("\n").map(line => line.split(" ")))
  if (ids.size !== next) throw new Error("Incomplete scanner commit inventory")
  base = ids.get(base)
  head = ids.get(head)
  side = ids.get(side)
  if (introduced) introduced = ids.get(introduced)
  if (git(directory, ["rev-parse", "refs/heads/scanner-proof"]) !== head) throw new Error("Wrong scanner fixture tip")
  git(directory, ["symbolic-ref", "HEAD", "refs/heads/scanner-proof"])
  const range = `${base}..${head}`
  const commits = git(directory, ["rev-list", range]).split("\n")
  const firstParent = git(directory, ["rev-list", "--first-parent", range]).split("\n")
  const report = join(temporary, `history-${name}.json`)
  const result = spawnSync(binary, ["git", directory, ...scannerOptions, `--config=${config}`, `--log-opts=-m ${range}`, "--report-format=json", `--report-path=${report}`], { encoding: "utf8", timeout: 30_000 })
  if (![0, 1].includes(result.status)) throw new Error(`History scanner failed for ${name}, exit ${result.status}`)
  const findings = JSON.parse(readFileSync(report, "utf8"))
  const expectedExit = placement ? 1 : 0
  const foundAtIntroduction = placement ? findings.some((finding) => finding.Commit === introduced) : findings.length === 0
  const summary = { fixture: name, placement: placement ?? "allowed-metadata", range, commitCount: commits.length, firstParentCount: firstParent.length, introducedCommit: introduced ?? null, sideParentIncluded: commits.includes(side), logOptions: `-m ${range}`, inputSha256: sha(json(files)), exitCode: result.status, findingCount: findings.length, ruleIds: [...new Set(findings.map((finding) => finding.RuleID))].sort(), introductionDetected: foundAtIntroduction, findings: findings.map((finding) => ({ ruleId: finding.RuleID, path: finding.File, line: finding.StartLine, commit: finding.Commit })) }
  historyScans.push(summary)
  if (commits.length !== 36 || !commits.includes(side) || result.status !== expectedExit || !foundAtIntroduction) throw new Error(`Complete history verification failed: ${JSON.stringify(summary)}`)
  if (placement === "side-parent" && firstParent.includes(introduced)) throw new Error("Side-parent fixture does not challenge first-parent omission")
}

try {
  writeFileSync(emptyIgnore, "")
  const business = { executionKey: reference, idempotencyKey: reference, templateKey: "centropy_ic_default_v1", versionKey: "centropy-growth-bps-e2e-v2" }
  scan("business", evidencePath, json(business), "default", 4, Object.keys(business))
  scan("business", evidencePath, json(business), "configured", 0, Object.keys(business))
  scan("credential", evidencePath, json({ accessToken: reference, apiKey: authoredNegative }), "configured", 2, ["accessToken", "apiKey"])
  for (const fixture of metadata) {
    scan(fixture.name, fixture.path, fixture.bytes, "default", fixture.baselineCount, fixture.fields)
    scan(fixture.name, fixture.path, fixture.bytes, "configured", 0, fixture.fields)
    scan(`${fixture.name}-wrong-path`, `unrelated/${fixture.name}.txt`, fixture.bytes, "configured", fixture.baselineCount, fixture.fields)
    scan(`${fixture.name}-same-path-credential`, fixture.path, credential(), "configured", 1, ["apiKey"])
    const sameLine = fixture.bytes.trimEnd().replaceAll("\n", " ") + " " + credential()
    scan(`${fixture.name}-same-line-credential`, fixture.path, sameLine, "configured", 1, [...fixture.fields, "apiKey"])
  }
  scan("capacity-altered-value", schedulePath, credential("key"), "configured", 1, ["key"])
  scan("capacity-wrong-field", schedulePath, credential("apiKey", scheduleKey), "configured", 1, ["apiKey"])
  scan("y3-continuation-altered-value", y3CheckerPath, `need(key in choices, "${authoredNegative}")\n`, "configured", 1, ["key in choices"])
  scan("y3-continuation-wrong-field", y3CheckerPath, credential("apiKey", y3ContinuationPremise), "configured", 1, ["apiKey"])
  for (const path of [m1Path, p4Path]) scan(`model-value-${path === m1Path ? "m1" : "p4"}`, path, credential("modelKey"), "configured", 1, ["modelKey"])
  scan("model-wrong-field", m1Path, credential("apiKey", cpuModel), "configured", 1, ["apiKey"])
  scan("predicate-altered-value", predicatesPath, predicateFixture(authoredNegative), "configured", 1, ["remainingPredicates"])
  scan("runtime-idempotency-not-exempt", predicatesPath, credential("idempotencyKey"), "configured", 1, ["idempotencyKey"])
  scan("m4-altered-idempotency", m4Path, credential("idempotencyKey"), "configured", 1, ["idempotencyKey"])
  scan("m4-runtime-uuid-not-exempt", m4Path, `const idempotencyKey = '${reference}';\n`, "configured", 1, ["idempotencyKey"])
  scan("candidate-altered-value", candidatePath, credential("candidateKey"), "configured", 1, ["candidateKey"])
  scan("x1-plan-altered-value", x1PlanPath, credential("candidateKey"), "configured", 1, ["candidateKey"])
  scan("x1-plan-wrong-field", x1PlanPath, credential("apiKey", x1PlanIdentity), "configured", 1, ["apiKey"])
  scan("peer-metadata", peerPath, peerMetadata, "default", 1, ["Authentic peer"])
  scan("peer-metadata", peerPath, peerMetadata, "configured", 0, ["Authentic peer"])
  scan("peer-wrong-path", "unrelated/peer.md", peerMetadata, "configured", 1, ["Authentic peer"])
  scan("peer-same-path-credential", peerPath, credential(), "configured", 1, ["apiKey"])
  scan("peer-adjacent-credential", peerPath, peerMetadata + credential(), "configured", 1, ["Authentic peer", "apiKey"])
  scan("peer-same-line-credential", peerPath, peerMetadata.trimEnd() + " " + credential(), "configured", 1, ["Authentic peer", "apiKey"])
  scan("peer-altered-value", peerPath, peerMetadata.replace(peerCommit, authoredNegative), "configured", 1, ["Authentic peer"])
  scan("peer-wrong-field", peerPath, credential("apiKey", peerCommit), "configured", 1, ["apiKey"])
  scan("r2-refresh-altered-value", r2AuthPath, objectFixture("session", "refresh_token", authoredNegative), "configured", 1, ["refresh_token"])
  scan("r6-model-altered-value", r6ModelPath, credential("modelKey"), "configured", 1, ["modelKey"])
  scan("r6-model-wrong-field", r6ModelPath, credential("apiKey", r6Model), "configured", 1, ["apiKey"])
  scan("r8-publication-altered-value", r8OwnerPath, credential("idempotencyKey"), "configured", 1, ["idempotencyKey"])
  scan("r8-publication-wrong-field", r8OwnerPath, credential("apiKey", r8PublicationKey), "configured", 1, ["apiKey"])
  for (const [index, path] of r4SourcePaths.entries()) {
    scan(`r4-source-pin-altered-${index}`, path, json({ "algorithm/identify/api.py": authoredNegative }), "configured", 1, ["algorithm/identify/api.py"])
    scan(`r4-source-pin-wrong-field-${index}`, path, credential("apiKey", r4ApiPin), "configured", 1, ["apiKey"])
  }
  scan("r4-auth-mode-altered", r4BrowserPath, credential("authentication"), "configured", 1, ["authentication"])
  scan("r4-auth-mode-wrong-field", r4BrowserPath, credential("apiKey", r4AuthMode), "configured", 1, ["apiKey"])
  scan("y5-release-digest-altered-value", y5PreparationPath, json({ [y5DigestField]: authoredNegative }), "configured", 1, [y5DigestField])
  scan("y5-release-digest-wrong-field", y5PreparationPath, credential("apiKey", y5ReleaseDigest), "configured", 1, ["apiKey"])
  for (const name of Object.keys(migrationPins)) scan(`migration-altered-${name}`, migrationsPath, json({ [name]: authoredNegative }), "configured", 1, [name])
  scan("prose-altered-value", prosePaths[0], json({ verbatim: `token semantics, ${authoredNegative} time` }), "configured", 1, ["verbatim"])
  const aws = scan("default-aws-rule-active", m1Path, `const aws_access_key_id = '${authoredAwsId}';\n`, "configured", 1, ["aws_access_key_id"])
  verifyBatches()
  if (!aws.ruleIds.includes("aws-access-token")) throw new Error("Default AWS credential detector was not preserved")
  historyProbe("allowed-metadata")
  historyProbe("late-commit", "late")
  historyProbe("side-parent", "side-parent")
  historyProbe("merge-only", "merge-only")
  const proof = { schema: "centropy.secret-scan-policy-proof/v2", status: "PASS", capturedAt: new Date().toISOString(), scannerVersion: version.stdout.trim(), binarySha256: sha(readFileSync(binary)), configurationSha256: sha(readFileSync(config)), verifierSha256: sha(readFileSync(fileURLToPath(import.meta.url))), steps: ["Show default rules detect each exact authored metadata match", "Show only exact path and detector-match pairs are permitted", "Reject wrong-path copies, same-path and same-line credentials, changed fields and changed values", "Show runtime idempotency keys and the default AWS credential detector remain scanned", "Exercise the actual -m base-to-head command with more than 30 ancestors, a side parent and a merge-only introduction"], scans, historyScans, secretValuesPersisted: false, reproduce: "node scripts/centropy/verify-secret-scan-policy.mjs <pinned-gitleaks-8.24.3-path> <proof-output-path>", limitation: "Authored local scanner fixtures and temporary Git objects; no real credential, repository commit, external certification, fresh dependency install, or production build is claimed." }
  mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, JSON.stringify(proof, null, 2) + "\n")
  console.log(JSON.stringify({ status: proof.status, scannerVersion: proof.scannerVersion, policyProbeCount: scans.length, historyScans, output }))
} finally { rmSync(temporary, { recursive: true, force: true }) }
