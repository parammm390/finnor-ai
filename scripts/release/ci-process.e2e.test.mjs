import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { changedPullRequestFiles, classifyPullRequestFiles, evaluateRequiredPrVerdict } from "./pr-verdict-policy.mjs"
import { createCiProcessVerifier, ownerExportPath, sourceCheckFailures, verifyCiProcess, workflowJob } from "./ci-process-policy.mjs"
import { verifyTestExecution } from "./verify-test-execution.mjs"
import { readGit } from "./worktree-state.mjs"
import { verifyLiveEc2Frontend } from "./stage-ec2-release.mjs"
import { verifyEc2Origins } from "./verify-ec2-origins.mjs"
import { observedRuntimeReadiness } from "./production-readiness-policy.mjs"
import { expectedRelease, loadContract } from "./release-policy.mjs"
import { collectDeliveryObservations, verifyObservedDelivery } from "./verify-observed-delivery.mjs"

test("Vitest success requires the planned files and executed assertions", () => {
  const directory = tmpdir()
  const required = "tests/integration/keyset-pagination.test.ts"
  const optional = "tests/integration/scope3-compute-load.test.ts"
  const replay = "tests/integration/microsoft365-sync-replay.test.ts"
  const shard = "1/3"
  const inventory = { schema: "finnor.ci-shard-coverage.v1", status: "PASS", lists: [{ shard, files: [required, optional, replay] }] }
  const row = (file, ...statuses) => ({
    name: join(directory, file), status: "passed", assertionResults: statuses.map((status, index) => ({ status, title: `case ${index + 1}` })),
  })
  const skipped = row(optional, "skipped")
  const skippedReplay = row(replay, "skipped")
  const passed = row(required, "passed")
  const report = { success: true, testResults: [passed, skipped, skippedReplay], numPassedTests: 1, numPendingTests: 2, numTotalTests: 3 }
  const verify = (report, env = {}) => verifyTestExecution({ directory, env, inventory, report, shard })
  assert.deepEqual(verify(report).optional, [
    { file: optional, optIn: "FINNOR_SCOPE3_CERTIFICATION", cases: 1 },
    { file: replay, optIn: "D01_REPLAY_OUTPUT", cases: 1 },
  ])
  assert.throws(() => verify(report, { D01_REPLAY_OUTPUT: directory }), /microsoft365-sync-replay.*was skipped/)
  assert.throws(() => verify(report, { FINNOR_SCOPE3_CERTIFICATION: "1" }), /scope3-compute-load.*was skipped/)
  assert.throws(() => verify({ ...report, testResults: [row(required, "skipped"), skipped, skippedReplay] }), /keyset-pagination.*was skipped/)
  assert.throws(() => verify({ ...report, testResults: [row(required, "passed", "skipped"), skipped, skippedReplay] }), /keyset-pagination.*was skipped/)
  assert.throws(() => verify({ ...report, testResults: [row(required), skipped, skippedReplay] }), /no successful assertion evidence/)
  assert.throws(() => verify({ ...report, testResults: [skipped, skippedReplay] }), /differ from the execution plan/)
  assert.throws(() => verify({ ...report, testResults: [passed, passed, skipped, skippedReplay] }), /Multiple Vitest results/)
  assert.throws(() => verify({ ...report, numPassedTests: 2 }), /passed count disagrees/)
})

test("the operating-week replay requires execution when an evidence directory is supplied", () => {
  const directory = tmpdir()
  const required = "tests/integration/keyset-pagination.test.ts"
  const replay = "tests/integration/outcome-pack-week.test.ts"
  const shard = "3/3"
  const row = (file, status) => ({ name: join(directory, file), status: "passed", assertionResults: [{ status }] })
  const input = { directory, shard,
    inventory: { schema: "finnor.ci-shard-coverage.v1", status: "PASS", lists: [{ shard, files: [required, replay] }] },
    report: { success: true, testResults: [row(required, "passed"), row(replay, "skipped")],
      numPassedTests: 1, numPendingTests: 1, numTotalTests: 2 } }
  assert.equal(verifyTestExecution({ ...input, env: {} }).skipped, 1)
  assert.throws(() => verifyTestExecution({ ...input, env: { FINNOR_OUTCOME_WEEK_EVIDENCE: directory } }), /outcome-pack-week.*was skipped/)
})

const root = fileURLToPath(new URL("../..", import.meta.url))
const records = []
const requiredCases = [
  "actual-release-session-handler-closure",
  "same-arm64-native-builder",
  "production-target-preflight",
  "production-dispatch-prerequisites",
  "virginia-bootstrap-control-file",
  "virginia-protected-slot-preparation",
  "virginia-staged-frontend-access",
  "virginia-api-slot-identity",
  "production-delivery-job-results",
  "virginia-certified-origin-readback",
  "virginia-migration-secret",
  "actual-image-owner-process-collection",
  "real-git-diff",
  "stable-verdict",
  "git-process-deadline",
  "actual-workflow-graph",
  "source-diagnostics-aggregate",
  "real-owner-export-containment",
  "both-workspace-installs",
  "hosted-image-space",
  "standalone-dealer-comparison",
]
const startedAt = new Date().toISOString()
test.after(() => {
  const evidence = process.env.FINNOR_CI_PROCESS_EVIDENCE_DIR
  if (!evidence) return
  const files = ["scripts/release/ci-image-space.sh", "scripts/release/ci-install-workspaces.sh", "finnor-os/scripts/replay-dealer-zero.ts", "scripts/release/ci-process.e2e.test.mjs", "scripts/release/pr-verdict-policy.mjs", "scripts/release/ci-process-policy.mjs", "scripts/release/worktree-state.mjs", "infra/aws/finnor-ec2-activate.json", "infra/aws/finnor-virginia-origin/compose.yaml", "infra/aws/finnor-virginia-origin/control.py", "infra/aws/finnor-virginia-origin/prepare-activation.py", ...readdirSync(join(root, ".github/workflows")).filter(name => /\.ya?ml$/.test(name)).sort().map(name => `.github/workflows/${name}`)]
  const inputs = Object.fromEntries(files.map(path => [path, createHash("sha256").update(readFileSync(join(root, path))).digest("hex")]))
  const observed = new Set(records.map(record => record.case))
  const complete = records.length === requiredCases.length && requiredCases.every(name => observed.has(name))
  const receipt = { schema: "finnor.ci-process-e2e.v1", status: complete ? "PASS" : "FAIL", startedAt, finishedAt: new Date().toISOString(), inputs, records, rerun: "FINNOR_CI_PROCESS_EVIDENCE_DIR=/absolute/new/evidence node --test scripts/release/ci-process.e2e.test.mjs", applicationTestsExecuted: false }
  mkdirSync(evidence, { recursive: true })
  writeFileSync(join(evidence, "process-e2e.json"), `${JSON.stringify(receipt, null, 2)}\n`)
})

test("actual release sessions fit STS and cover CloudFormation ECS replacement handlers", () => {
  const workflow = readFileSync(join(root, ".github/workflows/production-release.yml"), "utf8")
  const runtimeArtifact = workflowJob(workflow, "runtime-artifact")
  assert.match(runtimeArtifact, /needs: \[release-target, post-merge-certification, backend-release-gate\]/)
  assert.doesNotMatch(runtimeArtifact, /FINNOR_LEGACY_DEPLOY_ENABLED|VERCEL_TOKEN|configure-aws-credentials|environment: production|id-token: write/)
  const smoke = runtimeArtifact.indexOf("bash scripts/release/smoke-worker-image.sh")
  const publish = runtimeArtifact.indexOf("bash scripts/release/publish-runtime-image.sh")
  assert.ok(smoke >= 0 && publish > smoke, "the exact runtime image must pass the owner smoke before publication")
  const policies = text => [...text.matchAll(/inline-session-policy: >-\n\s+(\{[^\n]+\})/g)].map(match => match[1])
  const serialized = policies(workflow)
  const ec2Policies = policies(workflowJob(workflow, "ec2-deploy"))
  assert.equal(serialized.length, 6)
  assert.equal(ec2Policies.length, 2)
  assert.deepEqual(JSON.parse(ec2Policies[1]).Statement, [{
    Effect: "Allow", Action: "secretsmanager:GetSecretValue",
    Resource: "arn:aws:secretsmanager:us-east-1:147192460071:secret:finnor/prod/migrations-database-url-??????",
  }, {
    Effect: "Allow", Action: ["secretsmanager:GetSecretValue", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"],
    Resource: "arn:aws:secretsmanager:us-east-1:147192460071:secret:finnor/prod/worker-database-url-??????",
  }])
  const ec2Deploy = workflowJob(workflow, "ec2-deploy")
  const phases = ["release:migrate:production -- --ec2", "node scripts/release/ec2-worker-credential.mjs", "node scripts/release/activate-ec2-release.mjs"]
  const positions = phases.map(phase => ec2Deploy.lastIndexOf(phase))
  assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2])
  for (const policy of serialized) assert.ok(policy.length <= 2048, `STS session policy is ${policy.length} characters`)
  const compute = JSON.parse(serialized.at(-1))
  const actions = compute.Statement.flatMap(statement => [statement.Action].flat())
  const required = ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition", "ecs:DeregisterTaskDefinition", "ecs:TagResource", "ecs:UntagResource", "ecs:ListTagsForResource", "iam:GetRole", "iam:PassRole", "ecs:DescribeServices", "ecs:UpdateService", "ecs:DescribeServiceDeployments", "ecs:ListServiceDeployments", "ecs:StopServiceDeployment"]
  for (const action of required) assert.ok(actions.includes(action), `missing CloudFormation handler permission ${action}`)
  const cleanup = compute.Statement.filter(statement => [statement.Action].flat().includes("ecs:DeregisterTaskDefinition"))
  assert.equal(cleanup.length, 1)
  assert.equal(cleanup[0].Resource, "*")
  assert.deepEqual(cleanup[0].Condition, { StringEquals: { "aws:CalledViaFirst": "cloudformation.amazonaws.com", "aws:CalledViaLast": "cloudformation.amazonaws.com" } })
  assert.ok(!actions.some(action => /^(iam:(?:Put|Create|Attach|Update|Delete)|ec2:(?!Describe)|ecs:\*)/.test(action)))
  records.push({ case: "actual-release-session-handler-closure", sessionLengths: serialized.map(policy => policy.length), requiredActions: required, directDeregistrationNotGranted: true, actualCloudFormationExecutionProven: false })
})

test("certified main publishes the same native ARM64 image qualified on pull requests", () => {
  const workflow = readFileSync(join(root, ".github/workflows/production-release.yml"), "utf8")
  const qualification = readFileSync(join(root, ".github/workflows/arm64-runtime-qualification.yml"), "utf8")
  const release = workflowJob(workflow, "runtime-arm64-artifact")
  const pr = workflowJob(qualification, "native-runtime")
  const owner = "./.github/workflows/arm64-runtime-build.yml"
  assert.ok(release.includes("uses: " + owner))
  assert.ok(pr.includes("uses: " + owner))
  assert.match(release, /revision: \$\{\{ github.sha \}\}/)
  assert.match(release, /publish: true/)
  assert.doesNotMatch(qualification, /packages: write|publish: true/)
  assert.deepEqual(verifyCiProcess(root).failures, [])
  records.push({ case: "same-arm64-native-builder", releaseCommit: "github.sha", publishesFromPullRequest: false })
})

test("production dispatch uses the exact main history and can publish only from main", () => {
  const security = readFileSync(join(root, ".github/workflows/security.yml"), "utf8")
  const historyRange = security.match(/          (if \[\[ -n "\$PR_BASE_SHA"[\s\S]+?\n          fi)\n/)?.[1]
  const guardRange = security.match(/          (if \[\[ "\$EVENT_NAME" == "workflow_dispatch"[\s\S]+?\n          fi)\n/)?.[1]
  assert.ok(historyRange && guardRange)
  const publisher = readFileSync(join(root, "scripts/release/publish-runtime-image.sh"), "utf8")
    .split("node scripts/release/verify-release.mjs")[0]
  const { canonicalGit } = JSON.parse(readFileSync(join(root, "infra/deployment/production.contract.json"), "utf8"))
  const observations = []
  const directory = mkdtempSync(join(tmpdir(), "finnor-dispatch-"))
  try {
    const git = (...args) => readGit(args, directory).trim()
    git("init", "--quiet", "--initial-branch=main")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "base")
    const previous = git("rev-parse", "HEAD")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "main")
    const head = git("rev-parse", "HEAD")
    const contractPath = "infra/deployment/production.contract.json"
    mkdirSync(join(directory, dirname(contractPath)), { recursive: true })
    cpSync(join(root, contractPath), join(directory, contractPath))
    const env = { ...process.env, EVENT_NAME: "workflow_dispatch", PR_BASE_SHA: "", PR_HEAD_SHA: "", BASE_SHA: "", HEAD_SHA: head,
      FINNOR_COMMIT_SHA: head, FINNOR_BUILD_ID: "fixture", GHCR_TOKEN: "fixture", RUNNER_TEMP: directory, GITHUB_OUTPUT: "/dev/null",
      GITHUB_REPOSITORY: canonicalGit.repository, GITHUB_REPOSITORY_ID: String(canonicalGit.repositoryId),
      GITHUB_REPOSITORY_OWNER_ID: String(canonicalGit.repositoryOwnerId), GITHUB_SHA: head, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" }
    for (const ref of ["refs/heads/main", "refs/heads/topic", "refs/tags/main"]) {
      const fixture = { ...env, RELEASE_REF: ref, GITHUB_REF: ref, GITHUB_EVENT_NAME: "workflow_dispatch" }
      const run = script => spawnSync("bash", ["-ec", script], { cwd: directory, env: fixture, encoding: "utf8", timeout: 1000 })
      const scan = run(historyRange + '\n[[ "$base" == ' + previous + ' && "$head" == "$HEAD_SHA" ]]')
      const guards = run(guardRange + '\n[[ "$BASE_SHA" == ' + previous + ' ]]')
      const publish = run(publisher)
      const allowed = ref === "refs/heads/main"
      for (const result of [scan, guards, publish]) assert.equal(result.status, allowed ? 0 : 1, result.stderr)
      observations.push({ ref, allowed })
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  records.push({ case: "production-dispatch-prerequisites", observations, registryContacted: false })
})

test("production target preflight fails before builds when the deployment is unconfigured", () => {
  const workflow = readFileSync(join(root, ".github/workflows/production-release.yml"), "utf8")
  const preflight = workflowJob(workflow, "release-target")
  const script = preflight.match(/^ {8}run: \|\n([\s\S]*)/m)?.[1].replace(/^ {10}/gm, "")
  assert.ok(script)
  const bindings = {
    FINNOR_EC2_STAGE_ROLE_ARN: "arn:aws:iam::147192460071:role/stage-role",
    FINNOR_EC2_ACTIVATE_ROLE_ARN: "arn:aws:iam::147192460071:role/release/activate-role",
    FINNOR_EC2_STAGE_ACCOUNT: "147192460071",
    FINNOR_EC2_STAGE_INSTANCE: "i-00000000000000001",
    FINNOR_EC2_STAGE_BUCKET: "finnor-fixture",
    FINNOR_EC2_STAGE_DOCUMENT_VERSION: "1",
    FINNOR_EC2_ACTIVATE_DOCUMENT_VERSION: "2",
  }
  const keys = Object.keys(bindings)
  const empty = Object.fromEntries(keys.map(key => [key, ""]))
  const cases = [
    { name: "no configuration", bindings: empty, missing: keys },
    { name: "complete Virginia configuration", bindings, target: "ec2" },
    { name: "legacy publication retired", bindings: empty, legacy: "true", invalid: "Legacy publication is retired" },
    { name: "conflicting targets", bindings, legacy: "true" },
    ...keys.map(key => ({ name: `missing ${key}`, bindings: { ...bindings, [key]: "" }, missing: [key] })),
    { name: "old Virginia account", bindings: { ...bindings, FINNOR_EC2_STAGE_ACCOUNT: "236550433442" }, invalid: "FINNOR_EC2_STAGE_ACCOUNT" },
    ...["FINNOR_EC2_STAGE_ROLE_ARN", "FINNOR_EC2_ACTIVATE_ROLE_ARN"].map(key => ({
      name: `old account in ${key}`,
      bindings: { ...bindings, [key]: bindings[key].replace("147192460071", "236550433442") },
      invalid: key,
    })),
  ]
  const directory = mkdtempSync(join(tmpdir(), "finnor-target-preflight-"))
  try {
    const output = join(directory, "out")
    for (const fixture of cases) {
      writeFileSync(output, "")
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8", timeout: 1000, env: {
        ...process.env, ...fixture.bindings, GITHUB_OUTPUT: output, FINNOR_LEGACY_DEPLOY_ENABLED: fixture.legacy ?? "",
      } })
      assert.equal(result.status, fixture.target ? 0 : 1, fixture.name + " " + result.stdout + result.stderr)
      assert.equal(readFileSync(output, "utf8"), fixture.target ? `target=${fixture.target}\n` : "", fixture.name)
      for (const missing of fixture.missing ?? []) assert.ok(result.stdout.includes(missing), fixture.name)
      if (fixture.invalid) assert.ok(result.stdout.includes(fixture.invalid), fixture.name)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
  records.push({ case: "production-target-preflight", checks: cases.map(({ name, target }) => ({ name, target: target ?? null })) })
})

test("Virginia bootstrap prepares the control file for the certified activation inputs", () => {
  const result = execFileSync("python3", ["-B", "-c", `
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import control

with TemporaryDirectory() as directory:
    state = Path(directory)
    control.CONFIG = state
    control.STATE = state
    commit = "b" * 40
    checksum = "c" * 64
    common = {"migrationHead": "head.sql"}
    previous = dict(common, commitSha="a" * 40, api="127.0.0.1:13100", frontend="127.0.0.1:13000", realtime="127.0.0.1:18090")
    candidate = dict(common, commitSha=commit, api="127.0.0.1:23100", frontend="127.0.0.1:23000", realtime="127.0.0.1:28090")
    baseline = {"slot": previous, "body": {"ok": True}}
    (state / "previous-readiness.json").write_text(json.dumps(baseline))
    slot = state / "frontend-slots" / f"{commit}-{checksum}"
    slot.mkdir(parents=True)
    (slot / "receipt.json").write_text(json.dumps({"commitSha": commit, "sha256": checksum,
        "relativeDirectory": str(slot.relative_to(state) / "standalone"), "treeSha256": "d" * 64}))
    control.initial_config(previous)
    control.prepare(previous, candidate, SimpleNamespace(frontend_sha=checksum, web_sha="e" * 64,
        image_digest="sha256:" + "f" * 64, image_id="sha256:" + "0" * 64, api_container="candidate-api"))
    print(json.dumps([json.loads((state / "caddy.json").read_text()),
        json.loads((state / "prepared-activation.json").read_text())]))
`], { cwd: join(root, "infra/aws/finnor-virginia-origin"), encoding: "utf8" })
  const [caddy, control] = JSON.parse(result)
  assert.equal(caddy.admin.listen, "unix//admin/admin.sock")
  assert.equal(control.adminSocket, "/var/lib/finnor-release/caddy-admin/admin.sock")
  const routes = caddy.apps.http.servers.production.routes
  for (const role of ["frontend", "realtime"]) {
    const route = routes.find(route => route.match[0].host[0] === control.plan.hosts[role])
    assert.equal(route.handle[0]["@id"], control.plan.ids[role])
    assert.equal(route.handle[0].upstreams[0].dial, control.plan.previous[role])
    assert.notEqual(control.plan.previous[role], control.plan.candidate[role])
  }
  assert.equal(control.plan.schema, "finnor.ec2-traffic.v1")
  assert.deepEqual(control.previousReadiness, { ok: true })
  assert.equal(control.apiContainer, "candidate-api")
  assert.equal(control.staged.frontendSlot.treeSha256, "d".repeat(64))
  records.push({ case: "virginia-bootstrap-control-file", schema: control.plan.schema })
})

test("Virginia frontend can read the private root-owned staged tree without write access", () => {
  const compose = readFileSync(join(root, "infra/aws/finnor-virginia-origin/compose.yaml"), "utf8")
  const frontend = compose.split("\n  frontend:\n")[1]
  assert.match(frontend, /^    user: "0:0"$/m)
  assert.match(frontend, /^        read_only: true$/m)
  assert.match(frontend, /^    cap_drop: \[ALL\]$/m)
  assert.match(frontend, /^    security_opt: \[no-new-privileges:true\]$/m)
  records.push({ case: "virginia-staged-frontend-access", mount: "read-only", uid: 0 })
})

test("the protected SSM command prepares both slots from the verified staged source before switching", () => {
  const doc = JSON.parse(readFileSync(join(root, "infra/aws/finnor-ec2-activate.json"), "utf8"))
  const run = doc.mainSteps[0].inputs.runCommand.join("\n")
  const locked = run.indexOf("fcntl.flock")
  const authenticated = run.indexOf("if remaining:")
  const prepare = run.indexOf("'python3', str(root / 'infra/aws/finnor-virginia-origin/prepare-activation.py')")
  const cleanup = run.indexOf("'--cleanup'")
  assert.ok(locked >= 0 && locked < authenticated && authenticated < prepare && prepare < cleanup)
  const workflow = readFileSync(join(root, ".github/workflows/production-release.yml"), "utf8")
  const activate = workflowJob(workflow, "ec2-deploy")
  assert.match(activate, /^    environment: production$/m)
  assert.ok(activate.indexOf("activate-ec2-release.mjs --preflight-only") < activate.indexOf("release:migrate:production -- --ec2"))
  assert.throws(() => readFileSync(join(root, "src/app/api/ready/route.ts")), { code: "ENOENT" })
  assert.match(readFileSync(join(root, "scripts/release/activate-prepared-ec2-release.mjs"), "utf8"),
    /requestEc2Origin\(origin, "\/api\/ready"/)
  const prepareScript = join(root, "infra/aws/finnor-virginia-origin/prepare-activation.py")
  execFileSync("python3", ["-B", "-c", `
import json, runpy, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]).parent))
prepare = runpy.run_path(sys.argv[1])
artifact_id = prepare["artifact_identity"]
matches = prepare["preparation_matches"]
args = ["a" * 40, "b" * 64, "sha256:" + "c" * 64, "sha256:" + "d" * 64, "e" * 64, "f" * 64]
record = {"plan": {"candidate": {"commitSha": args[0]}}, "staged": {
    "webSha256": args[1], "imageDigest": args[2], "imageId": args[3],
    "frontendSlot": {"relativeDirectory": f"frontend-slots/{args[0]}-{args[4]}/standalone", "treeSha256": args[5]},
}}
assert matches(record, *args)
for index, original in enumerate(args):
    changed = args.copy()
    changed[index] = original[:-1] + "0"
    assert not matches(record, *changed)
    assert artifact_id(*args) != artifact_id(*changed)
cleanup = prepare["cleanup_superseded"]
control = prepare["control"]
with tempfile.TemporaryDirectory() as directory:
    records = Path(directory)
    commit = args[0]
    slots = []
    for index, artifact in enumerate(["1" * 64, "2" * 64, "3" * 64]):
        names = tuple(f"finnor-{commit[:12]}-{artifact[:16]}-{role}" for role in control.ORIGINS)
        record = prepare["slot_record"](commit, "migration.sql", (11000+index, 12000+index, 13000+index), names)
        (records / f"{commit}-{artifact}.json").write_text(json.dumps(record))
        slots.append(record)
    previous, candidate, stale = slots
    plan = {"previous": previous["slot"], "candidate": candidate["slot"]}
    def routing(slot):
        return {"production": {"routes": [{"match": [{"host": [host]}], "handle": [{
            "@id": control.IDS[role], "handler": "reverse_proxy", "upstreams": [{"dial": slot[role]}],
        }]} for role, host in control.HOSTS.items()]}}
    removed = []
    def docker(*args):
        if args[0] == "ps":
            return args[3].removeprefix("name=^/").removesuffix("$")
        assert args[:2] == ("rm", "-f")
        removed.append(args[2])
    cleanup.__globals__["docker"] = docker
    try:
        cleanup(records, plan, routing(previous["slot"]))
    except RuntimeError:
        pass
    else:
        raise AssertionError("Cleanup should refuse while the previous slot is live")
    assert not removed
    restore = prepare["restore_on_failure"]
    restarted = []
    restore.__globals__["caddy"] = lambda method: (routing(candidate["slot"]), None)
    def restore_docker(*args):
        if args[0] == "start":
            restarted.append(args[1])
        else:
            docker(*args)
    restore.__globals__["docker"] = restore_docker
    assert not restore(previous["slot"], ["candidate-worker"], ["previous-worker"])
    assert not removed and not restarted
    restore.__globals__["caddy"] = lambda method: (routing(previous["slot"]), None)
    assert restore(previous["slot"], ["candidate-worker"], ["previous-worker"])
    assert removed == ["candidate-worker"] and restarted == ["previous-worker"]
    removed.clear()
    cleanup.__globals__["docker"] = docker
    cleanup(records, plan, routing(candidate["slot"]))
    assert set(removed) == set(stale["containers"].values())
    assert len(list(records.glob("*.json"))) == 2
    wait = prepare["wait_for_reclaimed_memory"]
    from unittest.mock import patch, Mock
    low = prepare["InsufficientMemory"]("still low")
    with patch.dict(wait.__globals__, require_memory=Mock(side_effect=[low, None])), patch("time.sleep") as sleep:
        wait(8192)
        sleep.assert_called_once_with(1)
    with patch.dict(wait.__globals__, require_memory=Mock(side_effect=low)), patch("time.sleep") as sleep:
        try:
            wait(8192)
        except prepare["InsufficientMemory"]:
            assert sleep.call_count == 5
        else:
            raise AssertionError("Never start the candidate below the memory limit")
    park = prepare["park_idle_standby"]
    receipt = records.parent / (records.name + "-receipt.json")
    try:
        receipt.write_text(json.dumps({"plan": plan}))
        stopped = []
        running = [*previous["containers"].values(), *candidate["containers"].values()]
        def capacity_docker(*args, **kwargs):
            if args[0] == "ps":
                return chr(10).join(running)
            assert args[0] == "stop" and args[-1] in previous["containers"].values()
            stopped.append(args[-1])
        park.__globals__.update(docker=capacity_docker, caddy=lambda _: (routing(candidate["slot"]), None),
                                established_connections=lambda _: False)
        parked = []
        park(records, receipt, previous["slot"], parked)
        assert not parked
        running.append(previous["containers"]["api"][:-3] + "worker-heavy")
        park(records, receipt, candidate["slot"], parked)
        assert not parked
        running.pop()
        park.__globals__["established_connections"] = lambda _: True
        try:
            park(records, receipt, candidate["slot"], parked)
        except RuntimeError as error:
            assert "open connections" in str(error)
        else:
            raise AssertionError("Connected standby must be preserved")
        assert not stopped and not parked
        park.__globals__["established_connections"] = lambda _: False
        changed = Mock(side_effect=[(routing(candidate["slot"]), None), (routing(previous["slot"]), None)])
        with patch.dict(park.__globals__, caddy=changed):
            try:
                park(records, receipt, candidate["slot"], parked)
            except RuntimeError as error:
                assert "routing changed" in str(error)
            else:
                raise AssertionError("Must stop on a concurrent routing change")
        assert stopped == parked == [previous["containers"]["frontend"]]
        restart = Mock()
        with patch.dict(restore.__globals__, docker=restart):
            assert restore(candidate["slot"], [], parked)
            restart.assert_called_once_with("start", parked[0])
        stopped.clear()
        parked.clear()
        park(records, receipt, candidate["slot"], parked)
        assert stopped == parked and set(parked) == set(previous["containers"].values())
        assert len(list(records.glob("*.json"))) == 2
    finally:
        receipt.unlink(missing_ok=True)
`, prepareScript])
  records.push({ case: "virginia-protected-slot-preparation", locked: true, stagedSource: true })
})

test("Virginia API keeps slot-specific provenance and hands off one host heartbeat", () => {
  const compose = readFileSync(join(root, "infra/aws/finnor-virginia-origin/compose.yaml"), "utf8")
  const api = compose.split("\n  frontend:\n")[0]
  const lines = api.split("\n")
  assert.ok(lines.includes('      FINNOR_DEPLOYMENT_ID: "${FINNOR_INSTANCE_ID:?}-${FINNOR_API_CONTAINER:?}"'))
  assert.ok(lines.includes('      FINNOR_API_INSTANCE_ID: "${FINNOR_INSTANCE_ID:?}-api"'))
  assert.match(api, /healthcheck:\s+test: .*\/api\/health'/)
  assert.doesNotMatch(api, /\/api\/ready/)
  const instance = "i-0123456789abcdef0"
  const prepareScript = join(root, "infra/aws/finnor-virginia-origin/prepare-activation.py")
  const identities = JSON.parse(execFileSync("python3", ["-B", "-c", `
import json, runpy, sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]).parent))
prepare = runpy.run_path(sys.argv[1])
def container(deployment_id):
    return {"Config": {"Env": ["FINNOR_DEPLOYMENT_ID=" + deployment_id]}}
first = prepare["frontend_deployment_id"](container(sys.argv[2] + "-frontend"))
second = prepare["frontend_deployment_id"](container(first))
print(json.dumps([first, second]))
`, prepareScript, instance], { encoding: "utf8" }))
  for (const [index, deploymentId] of identities.entries()) {
    verifyLiveEc2Frontend({ service: "finnor-frontend", environment: "production", traceable: true,
      deploymentId, commitSha: String(index + 1).repeat(40) }, instance)
  }
  assert.throws(() => verifyLiveEc2Frontend({ service: "finnor-frontend", environment: "production",
    traceable: true, deploymentId: "finnor-111111111111-frontend" }, instance), /configured EC2 host/)
  records.push({ case: "virginia-api-slot-identity", deploymentBinding: "host and slot", heartbeatBinding: "host", healthcheck: "liveness only" })
})

test("production delivery proves one exclusive target from fresh independent readbacks", async t => {
  const workflow = readFileSync(join(root, ".github/workflows/production-release.yml"), "utf8")
  const delivery = workflowJob(workflow, "production-delivery")
  assert.match(delivery, /run: node scripts\/release\/verify-observed-delivery\.mjs --output/)
  const contract = loadContract()
  const commitSha = "a".repeat(40)
  const previousSha = "b".repeat(40)
  const instance = "i-0123456789abcdef0"
  const now = Date.parse("2026-10-01T10:00:00Z")
  const observedAt = new Date(now - 1_000).toISOString()
  const migrationHead = contract.release.requiredMigrationHead
  const priorCompatible = { commitSha: previousSha, migrationHead }
  const identity = { ...expectedRelease(commitSha), traceable: true }
  async function observe(target) {
    const ec2 = target === "ec2"
    const providerProfile = ec2 ? "bedrock-mantle" : "bedrock-iam"
    const api = { ...identity, service: "finnor-api",
      deploymentId: ec2 ? "finnor-aaaaaaaaaaaa-1234567890abcdef-api" : "dpl_api" }
    const { worker } = contract.topology
    const runtime = observedRuntimeReadiness({ ok: true, provenance: api, checks: {
      runtimeRelease: { ok: true, detail: { releaseShas: [commitSha] } },
      runtimeEpoch: { ok: true },
      workerFleet: { ok: true, detail: {
        computeClassCounts: { REALTIME: 1, INTERACTIVE: 1, BACKGROUND: 1, HEAVY: 1 },
        computePlacements: [ec2 ? `ec2:147192460071:${worker.region}:${instance}` : `ecs:${worker.region}:${worker.accountId}`],
        oldestComputeHeartbeatAt: observedAt,
      } },
      migrations: { ok: true, detail: migrationHead },
      productAuthority: { ok: true, detail: { finalPeGateRequired: true } },
      modelRoutes: { ok: true, detail: { configured: true, providerProfile, mantleModels: [{ ok: true }] } },
    } }, 200, observedAt)
    const bodies = {
      "/api/release": { ...identity, service: "finnor-frontend", deploymentId: ec2 ? instance + "-frontend" : "dpl_web" },
      "/api/centropy/health": { ok: true, release: commitSha, provenance: api },
      "/healthz": { ok: true, realtime: true, capabilities: ["jobs", "realtime", "sse"], target,
        release: { ...identity, service: "finnor-worker" } },
    }
    return collectDeliveryObservations({ contract, commitSha, instance, runtime,
      read: async (_, path) => ({ observedAt, status: 200, body: bodies[path] }) })
  }
  const ec2 = await observe("ec2")
  const legacy = await observe("legacy")
  const ec2Config = { legacyEnabled: "false", ec2Configured: true }
  const legacyConfig = { legacyEnabled: "True", ec2Configured: false }
  const success = { target: "success", certification: "success", legacy: "skipped", stage: "success", activation: "success" }
  const proofs = [
    ["stage only", {}, { activation: "skipped" }, "activation", "ec2"],
    ["activation failed", {}, { activation: "failure" }, "activation", "ec2"],
    ["Virginia delivered", {}, {}, null],
    ["both participants reported success", {}, { legacy: "success" }, "configuration", "unselected deploy"],
    ["legacy configured alongside EC2", { configuration: { ...ec2Config, legacyEnabled: "true" } }, {}, "configuration", "target"],
    ["missing certification", {}, { certification: "failure" }, "certification", "source certification"],
    ["missing Virginia stage", {}, { stage: "skipped" }, "staging", "EC2 stage"],
    ["missing deploy configuration", {}, { target: "failure" }, "configuration", "target selection"],
    ["legacy delivered", { target: "legacy", configuration: legacyConfig, observations: legacy },
      { stage: "skipped", legacy: "success", activation: "skipped" }, null],
    ["no readbacks despite success", { observations: {} }, {}, "readback", "frontend"],
    ["unexpected component", { observations: { ...ec2, legacyWorker: ec2.worker } }, {}, "readback", "unexpected components"],
    ["stale worker", { observations: { ...ec2, worker: { ...ec2.worker, observedAt: new Date(now - 91_000).toISOString() } } },
      {}, "freshness", "worker"],
    ["wrong revision", { observations: { ...ec2, realtime: { ...ec2.realtime, commitSha: previousSha } } }, {}, "readback", "realtime"],
    ["wrong target profile", { observations: { ...ec2, worker: legacy.worker } }, {}, "readback", "worker"],
    ["wrong migration head", { observations: { ...ec2, policySchema: { ...ec2.policySchema, migrationHead: "old.sql" } } },
      {}, "readback", "policySchema"],
    ["wrong model provider", { observations: { ...ec2, aiProvider: { ...ec2.aiProvider, providerProfile: "bedrock-iam" } } },
      {}, "readback", "aiProvider"],
  ]
  for (const [name, input, jobs, stage, component] of proofs) {
    const result = verifyObservedDelivery({ contract, commitSha, priorCompatible, now, target: "ec2",
      configuration: ec2Config, observations: ec2, jobs: { ...success, ...jobs }, ...input })
    assert.equal(result.verdict, stage ? "not_delivered" : "delivered", name)
    assert.equal(result.firstFailure?.stage ?? null, stage, name)
    assert.equal(result.firstFailure?.component, component, name)
    assert.deepEqual(result.priorCompatible, priorCompatible)
    assert.deepEqual(result.intended, {
      commitSha, target: input.target ?? "ec2", migrationHead,
      providerProfile: input.target === "legacy" ? "bedrock-iam" : "bedrock-mantle",
    })
  }
  const evidence = mkdtempSync(join(tmpdir(), "finnor-observed-delivery-"))
  t.after(() => rmSync(evidence, { recursive: true, force: true }))
  const output = join(evidence, "receipt.json")
  const summary = join(evidence, "summary.md")
  const failed = spawnSync(process.execPath, ["scripts/release/verify-observed-delivery.mjs", "--output", output], {
    cwd: root, encoding: "utf8", env: { GITHUB_SHA: commitSha, RELEASE_TARGET: "ec2", EC2_CONFIGURED: "true",
      TARGET_RESULT: "success", CERTIFICATION_RESULT: "success", DEPLOY_RESULT: "skipped",
      EC2_STAGE_RESULT: "success", EC2_DEPLOY_RESULT: "failure", GITHUB_STEP_SUMMARY: summary,
      EC2_DELIVERY_READBACK: JSON.stringify({ priorCompatible }) },
  })
  assert.equal(failed.status, 1, failed.stderr)
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).firstFailure,
    { stage: "activation", component: "ec2", expected: "success", observed: "failure" })
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).priorCompatible, priorCompatible)
  assert.match(readFileSync(summary, "utf8"), /Production delivery: not_delivered/)
  records.push({ case: "production-delivery-job-results", checks: proofs.map(([name]) => name) })
})

test("Virginia validates the release identity of the actual frontend, API and realtime origins", async () => {
  const commitSha = "a".repeat(40)
  const identity = { commitSha, environment: "production", traceable: true, source: "github-actions",
    buildId: "finnor-aaaaaaaaaaaa", version: "0.1.0+aaaaaaaaaaaa" }
  const endpoints = {
    "frontend/api/release": ["finnor-frontend", release => release],
    "frontend/api/centropy/health": ["finnor-api", provenance => ({ ok: true, release: commitSha, provenance })],
    "realtime/healthz": ["finnor-worker", release => ({ ok: true, realtime: true, release })],
  }
  const read = (badPath, fields) => async (origin, path) => {
    const target = origin + path
    const [service, body] = endpoints[target]
    return body({ ...identity, service, ...(target === badPath ? fields : {}) })
  }
  const receipt = await verifyEc2Origins(commitSha, read(), { certified: true })
  assert.deepEqual(receipt.origins, Object.keys(endpoints))
  await assert.rejects(verifyEc2Origins(commitSha, read("frontend/api/release", { source: "aws-bootstrap-uncertified" }),
    { certified: true }), /frontend\/api\/release: .*certified build identity/)
  await assert.rejects(verifyEc2Origins(commitSha, read("frontend/api/centropy/health", { buildId: "stale" }),
    { certified: true }), /frontend\/api\/centropy\/health: .*certified build identity/)
  await assert.rejects(verifyEc2Origins(commitSha, read("realtime/healthz", { version: "stale" }),
    { certified: true }), /realtime\/healthz: .*certified build identity/)
  records.push({ case: "virginia-certified-origin-readback", origins: receipt.origins })
})

test("Virginia migration invokes the protected runner only with a retrieved owner URL", () => {
  const workflow = readFileSync(join(root, ".github/workflows/production-release.yml"), "utf8")
  const deploy = workflowJob(workflow, "ec2-deploy")
  const step = deploy.match(/name: Migrate production database[\s\S]*?^ {8}run: \|\n((?:^ {10}[^\n]*\n)+)/m)?.[1]
  assert.ok(step)
  const fixture = "postgres://postgres.project:fixture%21@pooler:5432/postgres"
  const provider = String.raw`aws() {
  [[ "$*" == '--region us-east-1 secretsmanager get-secret-value --secret-id finnor/prod/migrations-database-url --query SecretString --output text' ]] || return 8
  case "$SCENARIO" in
    denied) printf 'An error occurred (AccessDeniedException) for %s\n' "$FIXTURE" >&2; return 9 ;;
    empty) printf 'None\n' ;;
    multiline) printf '%s\nextra\n' "$FIXTURE" ;;
    *) printf '%s\n' "$FIXTURE" ;;
  esac
}
npm() {
  printf 'runner-called\n'
  [[ "$*" == 'run release:migrate:production -- --ec2' && "$MIGRATIONS_DATABASE_URL" == "$FIXTURE" && -z "$AWS_ACCESS_KEY_ID$AWS_SECRET_ACCESS_KEY$AWS_SESSION_TOKEN" ]] || return 7
  [[ "$SCENARIO" != migration-fails ]] || return 6
}
`
  const scenarios = ["denied", "empty", "multiline", "migration-fails", "success"]
  for (const scenario of scenarios) {
    const result = spawnSync("bash", ["-c", provider + step.replace(/^ {10}/gm, "")], {
      env: { ...process.env, FIXTURE: fixture, SCENARIO: scenario, AWS_ACCESS_KEY_ID: "fixture",
        AWS_SECRET_ACCESS_KEY: "fixture", AWS_SESSION_TOKEN: "fixture" },
      encoding: "utf8", timeout: 10_000,
    })
    assert.equal(result.status, { denied: 9, empty: 1, multiline: 1, "migration-fails": 6, success: 0 }[scenario])
    const invokesRunner = ["migration-fails", "success"].includes(scenario)
    assert.equal(result.stdout.includes("runner-called"), invokesRunner)
    assert.equal(result.stdout.includes("::add-mask::"), invokesRunner)
    if (scenario === "denied") assert.match(result.stderr, /::error title=Production migration credential::.*AccessDeniedException/)
    assert.ok(!result.stdout.includes(fixture) && !result.stderr.includes(fixture))
  }
  records.push({ case: "virginia-migration-secret", scenarios })
})

test("backend compiler and disposable migrations both vote in either schedule", () => {
  const workflow = readFileSync(join(root, ".github/workflows/source-checks.yml"), "utf8")
  const script = workflowJob(workflow, "source").split("id: backend")[1].split("run: |\n")[1].split("\n      - name:")[0]
  const commands = ["run-owners.mts", "run-integrated.mts", "check-signed-review.mts", "check-secret-refresh.mts",
    "check-work-wake-upgrade.mts", "typecheck", "constructor"]
  for (const memory of ["unknown", "16777216"]) for (const fail of ["none", ...commands]) {
    const directory = mkdtempSync(join(tmpdir(), "backend-check-"))
    try {
      const prefix = `record() { touch "$RUNNER_TEMP/$1"; [[ "$FAIL" != "$1" ]]; }
awk() { echo "$MEMORY"; }
nproc() { echo 4; }
timeout() {
  if [[ "$6" == scripts/r1/* && "$MEMORY" == 16777216 ]]; then
    for attempt in {1..100}; do [[ ! -f "$RUNNER_TEMP/typecheck" ]] || break; sleep .01; done
    [[ -f "$RUNNER_TEMP/typecheck" ]] || return 71
  fi
  record "$(basename "$6")"
}
npm() {
  if [[ "$MEMORY" == unknown && ! -f "$RUNNER_TEMP/run-owners.mts" ]]; then return 72; fi
  record "$2"
}
node() { record constructor; }
`
      const run = spawnSync("bash", ["-e", "-c", prefix + script], { cwd: directory, timeout: 5000,
        env: { FAIL: fail, MEMORY: memory, RUNNER_TEMP: directory } })
      assert.equal(run.status, fail === "none" ? 0 : 1, fail + run.stderr)
      assert.ok(existsSync(join(directory, "typecheck")) && existsSync(join(directory, "constructor")))
      if (fail === "none") assert.deepEqual(readdirSync(directory).sort(), [...commands].sort())
      else {
        assert.ok(existsSync(join(directory, fail)))
        assert.ok(run.stderr.toString().includes("Backend check " + fail + " exited with status 1"), fail)
      }
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
})

test("ARM64 preparation joins both processes and propagates every failed prerequisite", () => {
  const workflow = readFileSync(join(root, ".github/workflows/arm64-runtime-build.yml"), "utf8")
  const script = workflow.split("Build locked ARM64 proof tools alongside disposable database setup")[1]
    .split("run: |\n")[1].split("\n      - name:")[0]
  for (const fail of ["none", "ci", "db:bundle", "diff", "db:migrate", "setup:langgraph", "prepare"]) {
    const directory = mkdtempSync(join(tmpdir(), "arm-setup-"))
    try {
      mkdirSync(join(directory, "finnor-os"))
      const prefix = `record() { echo "$1" >> "$GITHUB_WORKSPACE/steps"; [[ "$FAIL" != "$1" ]]; }
npm() { if [[ "$1" == ci ]]; then record ci; else record "$2"; fi; }
git() { record "$1"; }
python3() { record "$3"; }
`
      const run = spawnSync("bash", ["-e", "-c", prefix + script], { cwd: directory, env: {
        FAIL: fail, FINNOR_COMMIT_SHA: "a".repeat(40), GITHUB_WORKSPACE: directory, RUNNER_TEMP: directory, Z4_TARGET: "arm" } })
      const steps = readFileSync(join(directory, "steps"), "utf8").trim().split("\n")
      assert.equal(run.status, fail === "none" ? 0 : 1, fail)
      assert.equal(steps.filter(step => step === "prepare").length, 1)
      const database = ["ci", "db:bundle", "diff", "db:migrate", "setup:langgraph"]
      assert.deepEqual(steps.filter(step => step !== "prepare"),
        database.includes(fail) ? database.slice(0, database.indexOf(fail) + 1) : database)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
})

test("native proof handoff accepts only this PR run and completed attempt numbers", () => {
  const job = workflowJob(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"), "project-z-native-assets")
  const script = job.split("id: identity")[1].split("run: |\n")[1].split("\n      - ")[0]
  const directory = mkdtempSync(join(tmpdir(), "native-artifact-"))
  try {
    for (const [event, value, valid] of [
      ["push", "", true], ["pull_request", "project-z-native-17-1", true], ["pull_request", "project-z-native-17-2", true],
      ["push", "project-z-native-17-1", false], ["pull_request", "project-z-native-18-1", false],
      ["pull_request", "project-z-native-17-3", false], ["pull_request", "project-z-native-17-0", false],
      ["pull_request", "project-z-native-17-1\nother=bad", false],
    ]) {
      const output = join(directory, "output")
      writeFileSync(output, "")
      const run = spawnSync("bash", ["-e", "-c", script], { env: { GITHUB_EVENT_NAME: event, PREPARED: value,
        GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2", GITHUB_OUTPUT: output } })
      assert.equal(run.status === 0, valid, event + value)
      assert.equal(readFileSync(output, "utf8"), valid ? "artifact_name=" + (value || "project-z-native-17-2") + "\n" : "")
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("actual image-owner shell collects independent R4 evidence and fails closed", () => {
  const smoke = readFileSync(join(root, "scripts/release/smoke-worker-image.sh"), "utf8")
  const start = smoke.indexOf("run_r3_owner() (\n")
  assert.ok(start > 0)
  const scenarios = ["pass", "primary-fails", "r3-case-fails", "r3-case-omitted", "r3-process-fails", "r4-process-fails", "r4-wrong-image"]
  const observations = []
  for (const [scenario, schedule] of scenarios.flatMap(scenario => ["parallel", "pair", "serial"].map(schedule => [scenario, schedule]))) {
    const directory = mkdtempSync(join(tmpdir(), "finnor-image-owner-process-"))
    const put = (path, value) => { const target = join(directory, path); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, JSON.stringify(value)) }
    const commit = "a".repeat(40), tree = "c".repeat(40), image = `sha256:${"b".repeat(64)}`
    try {
      put("finnor-os/scripts/r3/run-owner-e2e.mts", {})
      put("finnor-os/scripts/r4/run-integrated.mts", {})
      const cases = ["base-local-migration-upgrade-restart", "authenticated-owner-positive", "queued-original-and-r3-physical-restart"].map(id => ({ id, status: "PASS" }))
      if (scenario === "r3-case-fails") cases[1].status = "FAIL"
      if (scenario === "r3-case-omitted") cases.pop()
      put("evidence/linux-r3-runtime/installed/results.json", { results: [{ status: "PASS" }] })
      put("evidence/linux-r3-runtime/owner/results.json", { cases, qualification: "SYNTHETIC_ORIGINALS_REAL_HTTP_AUTH_SQL_WORKER_ORDINARY_OWNERS", protectedAgreement: false, protectedEffect: false })
      put("evidence/linux-r4-runtime/owner/results.json", { results: Array.from({ length: 5 }, () => ({ status: "PASS" })) })
      put("evidence/linux-r4-runtime/owner/freeze.json", { packagedSource: true, head: commit, tree,
        imageId: scenario === "r4-wrong-image" ? `sha256:${"d".repeat(64)}` : image })
      // Use independent fixture container transports and fixed capacity. The
      // checked-in shell starts, waits for and validates both actual subprocesses.
      const prefix = `set -euo pipefail
evidence=${JSON.stringify(join(directory, "evidence"))}
image_id=${image}
image="$image_id"
source_tree=${tree}
awk() { if [[ "$SCHEDULE" == parallel ]]; then echo 16777216; elif [[ "$SCHEDULE" == pair ]]; then echo 9437184; else echo 6291456; fi; }
nproc() { echo 4; }
run_primary_owner() (
  if [[ "$SCHEDULE" == parallel ]]; then
    for attempt in {1..100}; do [[ ! -f "$evidence/r4-started" ]] || break; sleep .01; done
    [[ -f "$evidence/r4-started" ]] || exit 83
    touch "$evidence/primary-overlap"
  fi
  touch "$evidence/primary-finished"
  if [[ "$SCENARIO" == primary-fails ]]; then exit 25; fi
)
docker() {
  [[ " $* " == *" $image_id "* ]] || return 80
  case "$*" in
    *scripts/r3/run-owner-e2e.mts*)
      if [[ "$SCHEDULE" != serial ]]; then
        for attempt in {1..100}; do [[ ! -f "$evidence/r4-started" ]] || break; sleep .01; done
        [[ -f "$evidence/r4-started" ]] || return 81
        touch "$evidence/overlap-observed"
      fi
      touch "$evidence/r3-finished"
      if [[ "$SCENARIO" == r3-process-fails ]]; then return 23; fi ;;
    *scripts/r4/run-integrated.mts*)
      touch "$evidence/r4-started"
      if [[ "$SCHEDULE" == serial && ! -f "$evidence/r3-finished" ]]; then return 82; fi
      if [[ "$SCENARIO" == r4-process-fails ]]; then return 24; fi ;;
  esac
  return 0
}
`
      const run = spawnSync("bash", ["-c", prefix + smoke.slice(start)], { cwd: directory,
        env: { ...process.env, SCENARIO: scenario, SCHEDULE: schedule, FINNOR_COMMIT_SHA: commit,
          FINNOR_BUILD_ID: "finnor-aaaaaaaaaaaa", FINNOR_VERSION: "0.1.0+aaaaaaaaaaaa" }, encoding: "utf8", timeout: 10000 })
      assert.equal(run.status, scenario === "pass" ? 0 : 1, `${scenario}: ${run.stderr}`)
      assert.ok(existsSync(join(directory, "evidence/r3-finished")), `${scenario} ${schedule} R3 executed`)
      assert.ok(existsSync(join(directory, "evidence/r4-started")), `${scenario} ${schedule} R4 executed`)
      assert.equal(existsSync(join(directory, "evidence/overlap-observed")), schedule !== "serial")
      assert.equal(existsSync(join(directory, "evidence/primary-overlap")), schedule === "parallel")
      assert.ok(existsSync(join(directory, "evidence/primary-finished")))
      assert.doesNotMatch(run.stdout, /INVALID_CONTINUATION/)
      observations.push({ scenario, schedule, exitCode: run.status, independentR4Reached: true, output: run.stderr })
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
  records.push({ case: "actual-image-owner-process-collection", smokeSha256: createHash("sha256").update(smoke).digest("hex"), observations, dockerTransportSubstituted: true, actualLinuxImageProven: false })
})

test("actual Git PR diff excludes base drift and retains deleted and renamed code paths", () => {
  const directory = mkdtempSync(join(tmpdir(), "finnor-ci-git-"))
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", timeout: 10_000 }).trim()
  const put = (path, bytes) => { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), bytes) }
  const commit = (message) => { git("add", "."); git("commit", "--quiet", "-m", message); return git("rev-parse", "HEAD") }
  try {
    git("init", "--quiet", "--initial-branch=main")
    git("config", "user.name", "FINNOR CI fixture")
    git("config", "user.email", "ci@example.invalid")
    put("src/renamed.ts", "export const original = 1\n")
    put("finnor-os/deleted.ts", "export const deleted = 1\n")
    const base = commit("base")
    git("checkout", "--quiet", "-b", "candidate")
    mkdirSync(join(directory, "docs"))
    git("mv", "src/renamed.ts", "docs/renamed.md")
    git("rm", "--quiet", "finnor-os/deleted.ts")
    put("docs/line\nbreak.md", "candidate\n")
    const head = commit("candidate")
    git("checkout", "--quiet", "main")
    put("public/base-only.txt", "base drift must not expand the PR\n")
    const movedBase = commit("base drift")
    const files = changedPullRequestFiles({ base: movedBase, head, cwd: directory })
    assert.deepEqual(files.sort(), ["docs/line\nbreak.md", "docs/renamed.md", "finnor-os/deleted.ts", "src/renamed.ts"].sort())
    assert.deepEqual(classifyPullRequestFiles(files), { backend: true, root: true, dependencies: false })
    assert.deepEqual(changedPullRequestFiles({ base, head: base, cwd: directory }), [])
    assert.throws(() => changedPullRequestFiles({ base: "main; exit 0", head, cwd: directory }), /full commit/)
    assert.throws(() => changedPullRequestFiles({ base: "a".repeat(40), head, cwd: directory }))
    records.push({ case: "real-git-diff", base, movedBase, head, observedFiles: files, renamedAndDeletedCodeRetained: true, baseDriftExcluded: true, invalidEndpointsRejected: true })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("stable verdict requires source checks and applicable Dealer Zero, including cancellation", () => {
  const input = { files: ["finnor-os/example.ts"], classifyResult: "success", sourceResult: "success", backendApplicable: true, backendResult: "success", rootApplicable: false, rootResult: "skipped", dependencyApplicable: false, securityResult: "success", replayResult: "success", readinessResult: "success" }
  assert.equal(evaluateRequiredPrVerdict(input).verdict.verdict, "PASS")
  for (const key of ["classifyResult", "sourceResult", "backendResult", "securityResult", "replayResult", "readinessResult"]) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(evaluateRequiredPrVerdict({ ...input, [key]: result }).verdict.verdict, "FAIL", `${key}/${result}`)
    }
  }
  const docsOnly = { ...input, backendApplicable: false, backendResult: "skipped", sourceResult: "skipped", replayResult: "skipped" }
  assert.equal(evaluateRequiredPrVerdict({ ...docsOnly, files: ["docs/architecture.md"] }).verdict.verdict, "PASS")
  assert.equal(evaluateRequiredPrVerdict({ ...docsOnly, files: ["README.md"] }).verdict.verdict, "FAIL")
  records.push({ case: "stable-verdict", successAccepted: true, applicableFailuresCancellationsAndSkipsRejected: 18, docsOnlyAccepted: true })
})

test("release Git reads succeed, refuse invalid repositories, and stop delayed subprocesses", () => {
  const directory = mkdtempSync(join(tmpdir(), "finnor-ci-git-deadline-"))
  try {
    assert.throws(() => readGit(["status", "--porcelain"], directory), /Git status failed/)
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: directory })
    assert.equal(readGit(["status", "--porcelain"], directory), "")
    const start = Date.now()
    const alias = `!exec "${process.execPath}" -e 'setTimeout(() => {}, 250)'`
    assert.throws(() => readGit(["-c", `alias.finnor-ci-delay=${alias}`, "finnor-ci-delay"], directory, { timeoutMs: 40 }), error => error.code === "ETIMEDOUT" && error.timedOut === true)
    const elapsedMs = Date.now() - start
    assert.ok(elapsedMs < 2_000, `Git deadline took ${elapsedMs}ms`)
    records.push({ case: "git-process-deadline", actualGitSuccess: true, invalidRepositoryRejected: true, timeoutMs: 40, observedMs: elapsedMs })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("actual process graph passes and damaged workflow copies are rejected", () => {
  assert.deepEqual(verifyCiProcess(root).failures, [])
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")
  const chromiumSetup = workflowJob(ci, "project-z-owner-smoke")
    .match(/name: Install and verify Chromium for the mounted transport test[\s\S]*?^        run: \|\n((?:^ {10}[^\n]*\n)+)/m)?.[1]
  assert.ok(chromiumSetup, "mounted transport requires a browser setup script")
  const syntax = spawnSync("bash", ["-n"], { input: chromiumSetup.replace(/^ {10}/gm, ""), encoding: "utf8" })
  assert.equal(syntax.status, 0, syntax.stderr)
  function editJob(text, id, find, replacement) {
    const original = workflowJob(text, id)
    assert.ok(original, `missing mutation target: ${id}`)
    const changed = original.replace(find, () => replacement)
    assert.notEqual(changed, original, `mutation missed its target in ${id}`)
    // An Actions shell body can contain $'...': it must never be interpreted as
    // String.replace's special "insert the rest of the input" substitution.
    const next = text.replace(original, () => changed)
    assert.equal(workflowJob(next, id), changed, `mutation landed outside ${id}`)
    return next
  }
  const certifiedJobDiagnostic = {
    "frontend-artifact": "EC2 frontend must build",
    "runtime-artifact": "certified runtime image must verify clean source",
    "runtime-arm64-artifact": "native ARM64 runtime only for certified main",
    "ec2-stage": "EC2 staging must use protected main authorization",
    "ec2-deploy": "Virginia activation must preflight",
    release: "production authority must wait for certification",
  }
  const mutations = [
    ["unreadable-workflow-title", "ci.yml", "workflow title must explain", text => text.replace(/^name:.*$/m, "name: backend-ci")],
    ["unnamed-workflow-job", "ci.yml", "descriptive job display name", text => text.replace(/^    name:.*\n/m, "")],
    ["supabase-migration-parity-optional", "ci.yml", "Supabase PostgreSQL 17 migration parity", text => editJob(text, "supabase-migration-parity", "    runs-on:", "    continue-on-error: true\n    runs-on:")],
    ["w1-integration-branch-omitted", "w1-owning-verification.yml", "existing owner verification must run on the integration branch", text => text.replace(", codex/zw-integration-quality-20261115", "")],
    ["w3-integration-branch-omitted", "w3-owning-verification.yml", "existing owner verification must run on the integration branch", text => text.replace(", codex/zw-integration-quality-20261115", "")],
    ["w1-controls-omitted", "w1-owning-verification.yml", "fail-closed terminal result", text => text.replace(", owning-regressions]", "]")],
    ["w3-publication-omitted", "w3-owning-verification.yml", "fail-closed terminal result", text => text.replace(", full-positive-and-publication,", ",")],
    ["w1-result-conditional", "w1-owning-verification.yml", "fail-closed terminal result", text => text.replace("if: ${{ always() }}", "if: ${{ success() }}")],
    ["w3-result-conditional", "w3-owning-verification.yml", "fail-closed terminal result", text => text.replace("if: ${{ always() }}", "if: ${{ success() }}")],
    ["draft-bypass", "pr-verdict.yml", "only from the event", text => text.replace(/IS_DRAFT: .*/, "IS_DRAFT: true")],
    ["draft-verdict-skipped", "pr-verdict.yml", "stable PR verdict", text => text.replace("always()", "always() && false")],
    ["missing-ready", "phase-w-pr.yml", "review transitions", text => text.replace("ready_for_review, ", "")],
    ["disabled-qualification", "arm64-runtime-qualification.yml", "qualification must run", text => text.replace("!github.event.pull_request.draft", "false")],
    ["obsolete-reporter", "pr-verdict.yml", "retired PR 187", text => text.replace("  actions: read", "  actions: read\n  pr_number: 187")],
    ["arm-keep-state-always", "arm64-runtime-build.yml", "disposable PR runners", text => text.replace(/keep-state:.*/, "keep-state: true")],
    ["worker-no-builder-cleanup", "ci.yml", "disposable PR runners", text => text.replace("keep-state:", "cleanup: false\n          keep-state:")],
    ["arm-cache-export-on-pr", "arm64-runtime-build.yml", "ARM64 cache export", text => text.replace("inputs.publish && github.event_name", "github.event_name")],
    ["z0-colliding-artifacts", "project-z0-native.yml", "distinguish recovery modes", text => text.replace("format('-{0}', matrix.mode)", "''")],
    ["w1-missing-revocation", "phase-w-verification.yml", "all six adverse modes", text => text.replace("internal-revocation, ", "")],
    ["w1-conditional-positive", "w1-owning-verification.yml", "independent W1 native", text => editJob(text, "native-positive", "    uses:", "    if: false\n    uses:")],
    ["w1-misattributed-result", "phase-w-verification.yml", "independent W1 native", text => text.replace("needs.w1-owning-regressions.result", "needs.w1-native-positive.result")],
    ["w3-bypasses-compile", "phase-w-verification.yml", "successful fast compilation", text => text.replace("needs: w3-fast-owner", "needs: source-checks")],
    ["w3-misplaced-compile", "w3-owning-episode.yml", "fast journey must own", text => text.replace("inputs.episode == 'fast'", "inputs.episode == 'native'")],
    ["w2-control-without-preflight", "phase-w-verification.yml", "successful exact comparison", text => text.replace("needs: w2-compensation-positive", "needs: source-checks")],
    ["w2-missing-reader-policy", "w2-compensation-episode.yml", "must require verify-reader", text => text.replace("verify-reader-policy-plans.mts", "ignored.mts")],
    ["w2-conditional-comparison", "w2-compensation-episode.yml", "every episode", text => text.replace("        env:\n          FINNOR_COMPENSATION_EPISODE", "        if: false\n        env:\n          FINNOR_COMPENSATION_EPISODE")],
    ["w1-finite-outcome-omitted", "w1-owning-episode.yml", "W1 failures require a privacy-safe finite outcome", text => text.replace("name: Retain a finite W1 outcome", "name: Hide the W1 outcome")],
    ["w3-compiler-heap-regressed", "w3-owning-episode.yml", "bounded 3 GiB heap", text => text.replace("--max-old-space-size=3072", "--max-old-space-size=2048")],
    ["w3-finite-outcome-omitted", "w3-owning-episode.yml", "W3 failures require a privacy-safe finite outcome", text => text.replace("name: Retain a finite W3 outcome", "name: Hide the W3 outcome")],
    ["duplicate-main-trigger", "ci.yml", "not a duplicate Git trigger", text => text.replace("  workflow_call:", "  push:\n    branches: [main]\n  workflow_call:")],
    ["worker-cache-export-on-pr", "ci.yml", "worker smoke must read shared build caches", text => text.replace("github.event_name != 'pull_request' && format('type=gha,mode=max,scope=finnor-worker-{0}'", "format('type=gha,mode=max,scope=finnor-worker-{0}'")],
    ["worker-cache-producer-not-on-main", "worker-build-cache.yml", "main must warm locked worker stages", text => text.replace("branches: [main]", "branches: [other]")],
    ["worker-cache-producer-uses-wrong-scope", "worker-build-cache.yml", "main must warm locked worker stages", text => text.replace("cache-to: type=gha,mode=max,scope=finnor-worker-", "cache-to: type=gha,mode=max,scope=finnor-worker-other-")],
    ["worker-cache-releases-miss-locked-inputs", "production-release.yml", "worker smoke must read shared build caches", text => text.replace("type=gha,scope=finnor-worker-dependencies-", "type=gha,scope=finnor-worker-other-")],
    ["unguarded-image-work", "pr-verdict.yml", "expensive PR work must wait for source checks", text => text.replace("needs: [classify, source]", "needs: classify")],
    ...["frontend-artifact", "runtime-artifact", "ec2-stage", "ec2-deploy", "release"].map(job => [
      `skip-certified-${job}`, "production-release.yml", certifiedJobDiagnostic[job], text => editJob(text, job, "!cancelled()", "success()"),
    ]),
    ["stage-without-successful-frontend", "production-release.yml", "EC2 staging must use protected main authorization", text => text.replace("needs.frontend-artifact.result == 'success'", "true")],
    ["arm64-release-without-certification", "production-release.yml", "native ARM64 runtime only for certified main", text => editJob(text, "runtime-arm64-artifact", "needs.post-merge-certification.result == 'success'", "true")],
    ["arm64-publish-without-smoke", "arm64-runtime-build.yml", "compiled owner smoke", text => text.replace("bash scripts/release/smoke-worker-image.sh", "true")],
    ["arm64-publish-from-pr", "arm64-runtime-qualification.yml", "without registry write authority", text => text.replace("contents: read", "packages: write")],
    ["deploy-without-successful-runtime", "production-release.yml", "production authority must wait for certification", text => text.replace("needs.runtime-artifact.result == 'success'", "true")],
    ["ec2-without-database-migration", "production-release.yml", "Virginia activation must preflight", text => text.replace("npm run release:migrate:production -- --ec2", "true")],
    ["ec2-migration-without-preflight", "production-release.yml", "Virginia activation must preflight", text => text.replace("activate-ec2-release.mjs --preflight-only", "activate-ec2-release.mjs")],
    ["ec2-stage-uses-x64-build", "production-release.yml", "EC2 frontend must build", text => editJob(text, "frontend-artifact", "runs-on: ubuntu-24.04-arm", "runs-on: ubuntu-latest")],
    ["ec2-stage-skips-certification", "production-release.yml", "EC2 staging must use protected main authorization", text => text.replace("needs: [release-target, post-merge-certification, frontend-artifact]", "needs: [release-target, frontend-artifact]")],
    ["ec2-stage-misses-protected-environment", "production-release.yml", "EC2 staging must use protected main authorization", text => editJob(text, "ec2-stage", /^    environment: production\n/m, "")],
    ["ec2-stage-misses-guard-environment", "production-release.yml", "EC2 staging must use protected main authorization", text => editJob(text, "ec2-stage", "FINNOR_ENVIRONMENT: production", "FINNOR_ENVIRONMENT: preview")],
    ["frontend-build-omits-verified-production-auth", "production-release.yml", "EC2 frontend must build", text =>
      text.replace('node scripts/release/verify-production-browser-auth.mjs >> "$GITHUB_ENV"', "true")],
    ["ec2-stage-counted-as-deploy", "production-release.yml", "production delivery must check certification and deployment", text => text.replace("DEPLOY_RESULT: ${{ needs.release.result }}", "DEPLOY_RESULT: ${{ needs.ec2-stage.result }}")],
    ["ec2-stage-counted-as-activation", "production-release.yml", "production delivery must check certification and deployment", text => text.replace("EC2_DEPLOY_RESULT: ${{ needs.ec2-deploy.result }}", "EC2_DEPLOY_RESULT: ${{ needs.ec2-stage.result }}")],
    ...["runtime-arm64-artifact", "ec2-deploy"].map(name => [
      `${name}-without-staging`, "production-release.yml", certifiedJobDiagnostic[name], text => editJob(text, name, "needs.ec2-stage.result == 'success'", "true"),
    ]),
    ["production-source-checks-before-target", "production-release.yml", "production configuration must be checked before source checks", text => editJob(text, "source-release-gate", "needs: release-target", "needs: []")],
    ["production-dispatch-with-inputs", "production-release.yml", "default-off dispatch inputs", text => text.replace("  workflow_dispatch:", "  workflow_dispatch:\n    inputs: {}")],
    ["recovery-granted-on-push", "production-release.yml", "recovery preparation must keep protected staging", text => text.replace("FINNOR_EC2_RECOVER_EXISTING_ORIGIN: ${{ github.event_name == 'workflow_dispatch' && inputs.recover_existing_origin }}", "FINNOR_EC2_RECOVER_EXISTING_ORIGIN: true")],
    ["production-dispatch-off-main", "production-release.yml", "production configuration must be checked before source checks", text => text.replace("if: ${{ github.ref == 'refs/heads/main' }}", "if: ${{ true }}")],
    ["production-dispatch-skips-dependency-scan", "production-release.yml", "same dependency scan as pushes", text => text.replace("run_dependency_scan: true", "run_dependency_scan: false")],
    ["ec2-activation-depends-on-vercel-canaries", "production-release.yml", "Virginia activation must preflight", text => editJob(text, "ec2-deploy", "      - name: Preflight the staged Virginia release",
        "      - run: node scripts/release/verify-supplier-canary-release.mjs supplierCanaryApp\n      - name: Preflight the staged Virginia release")],
    ["ec2-activation-uses-amd64", "production-release.yml", "Virginia activation must preflight", text => text.replace("FINNOR_RUNTIME_IMAGE_ID: ${{ needs.runtime-arm64-artifact.outputs.image_id }}", "FINNOR_RUNTIME_IMAGE_ID: ${{ needs.runtime-artifact.outputs.image_id }}")],
    ["release-omits-validated-z4-artifact", "production-release.yml", "certified runtime image must verify clean source", text => text.replace("needs.backend-release-gate.outputs.z4_native_artifact", "github.run_attempt")],
    ["release-native-installer-dirties-the-checkout", "production-release.yml", "certified runtime image must verify clean source", text =>
      text.replace("python3 -B finnor-os/scripts/project-z/z4/ci-native.py install", "python3 finnor-os/scripts/project-z/z4/ci-native.py install")],
    ["worker-omits-validated-z4-artifact", "ci.yml", "source-bound Z4 proof binaries", text => editJob(text, "worker-image", "needs.project-z-native-assets.outputs.artifact_name", "github.run_attempt")],
    ["worker-builds-the-pr-merge-instead-of-the-native-source", "ci.yml", "same exact current source", text => editJob(text, "worker-image", "ref: ${{ github.event.pull_request.head.sha || github.sha }}", "ref: ${{ github.sha }}")],
    ["production-misses-security", "production-release.yml", "production certification must require security-release-gate", text => text.replace(", security-release-gate", "")],
    ["delivery-skips-deploy-result", "production-release.yml", "production delivery must check certification and deployment", text => text.replace("DEPLOY_RESULT: ${{ needs.release.result }}", "DEPLOY_RESULT: success")],
    ["delivery-skipped-with-deploy", "production-release.yml", "production delivery must check certification and deployment", text => editJob(text, "production-delivery", /^    if: .*\n/m, "")],
    ["overlapping-production-mutations", "production-release.yml", "production mutations share a non-cancelling lock", text => editJob(text, "ec2-deploy", "group: finnor-production-release", "group: finnor-production-RELEASE")],
    ["delivery-dispatch-off-main", "production-release.yml", "production delivery must check certification and deployment", text => editJob(text, "production-delivery", "always() && github.ref == 'refs/heads/main'", "always()")],
    ["production-cancelled", "production-release.yml", "production mutations must not be cancelled", text => text.replace("cancel-in-progress: false", "cancel-in-progress: true")],
    ["missing-selection-fixture", "ci.yml", "signed mandate selection fixture", text => text.replace("export FINNOR_04_EMBEDDED=1", "export FINNOR_04_EMBEDDED=0")],
    ["missing-test-shard", "ci.yml", "all three independent test shards", text => text.replace("shard: [1, 2, 3]", "shard: [1, 2]")],
    ["s4-unpinned-interpreter", "ci.yml", "pinned interpreter and complete hash-locked scientific runtime", text => text.replaceAll("3.12.13", "3.14.4")],
    ["s4-unhashed-dependencies", "ci.yml", "pinned interpreter and complete hash-locked scientific runtime", text => text.replace("pip sync --require-hashes --only-binary :all:", "pip sync --only-binary :all:")],
    ["s4-backend-identity-omitted", "ci.yml", "actual Python, NumPy, SciPy and HiGHS identity", text => text.replace("assert sys.version.split()[0] == '3.12.13'", "pass")],
    ["s4-original-owner-omitted", "ci.yml", "complete original owner and replay path", text => text.replace("python3 scripts/s4/run-local.py", "true # original owner omitted")],
    ["s4-owner-conditional", "ci.yml", "complete original owner and replay path", text => text.replace("  operating-profit:\n", "  operating-profit:\n    if: false\n")],
    ["lost-migration-exit", "source-checks.yml", "Every backend migration", text => text.replace('wait "$migrations" || status=1', 'wait "$migrations" || true')],
    ["lost-full-typecheck", "source-checks.yml", "Every backend migration", text => text.replace('npm run typecheck || report_failure typecheck "$?"', "true")],
    ["early-assets-without-validation", "source-checks.yml", "Early native preparation", text => text.replace("pr-native-assets:\n    needs: validate", "pr-native-assets:")],
    ["early-assets-without-preparation", "source-checks.yml", "Early native preparation", text => text.replace("ci-native.py prepare", "ci-native.py omitted")],
    ["cross-run-artifact", "ci.yml", "PR native reuse", text => text.replace("$GITHUB_RUN_ID", "$OTHER_RUN_ID")],
    ["missing-artifact-handoff", "pr-verdict.yml", "PR native reuse", text => text.replace("needs.source.outputs.pr_native_artifact", "other")],
    ["missing-z4-native-build", "ci.yml", "fail-closed locked build producer", text => text.replace("ci-native.py prepare", "ci-native.py omitted")],
    ["wrong-z4-producer-output", "ci.yml", "native consumers must verify and install", text => text.replaceAll("needs.project-z-native-assets.outputs.artifact_name", "github.run_attempt")],
    ["wrong-z4-source", "ci.yml", "same exact current source", text => text.replaceAll("ref: ${{ github.event.pull_request.head.sha || github.sha }}", "ref: main")],
    ["missing-z4-install-validation", "ci.yml", "native consumers must verify and install", text => text.replaceAll("ci-native.py install", "ci-native.py unchecked")],
    ["missing-public-z4", "ci.yml", "independent public phase", text => text.replace("--phase=z4", "--phase=z3")],
    ["source-bypasses-workflow-validation", "source-checks.yml", "workflow validation must precede", text => text.replace("needs: validate", "needs: []")],
    ["missing-readiness-certification", "release-readiness.yml", "independent readiness certifications", text => text.replace("certification: [scope4, scope5]", "certification: [scope4]")],
    ["readiness-backend-only", "release-readiness.yml", "install and await both locked workspaces", text => text.replace("npm ci &", "true &")],
    ["readiness-ignored-install", "release-readiness.yml", "install and await both locked workspaces", text => text.replace('wait "$backend_install" || status=1', 'wait "$backend_install" || true')],
    ["missing-source-aggregate", "source-checks.yml", "fail-closed aggregate", text => text.replace("sourceCheckFailures", "ignoredSourceFailures")],
    ["missing-generated-source-chain", "source-checks.yml", "full generated chain", text => text.replace("npm run release:generated:check", "true")],
    ["source-lint-discards-exit-code", "source-checks.yml", "source lint must consume", text => text.replace('test "$LINT_EXIT_CODE" = 0', "true")],
    ["missing-economic-constructor-check", "source-checks.yml", "full generated chain", text => text.replace("node --import=tsx scripts/y1/build-constructor.mts --check || report_failure", "true || report_failure")],
    ["missing-backend-execution-proof", "ci.yml", "observed Vitest results", text => text.replace("node ../scripts/release/verify-test-execution.mjs", "echo")],
  ]
  // Keep every mutation on disk and run the real verifier against all workflows.
  // Restore the original bytes between cases instead of rebuilding the whole mirror.
  const diagnostics = {}
  const verifyMirror = createCiProcessVerifier()
  const directory = mkdtempSync(join(tmpdir(), "finnor-ci-workflow-mutations-"))
  try {
    cpSync(join(root, ".github/workflows"), join(directory, ".github/workflows"), { recursive: true })
    assert.deepEqual(verifyMirror(directory).failures, [], "the isolated mirror must pass unmodified")
    for (const [name, file, expected, mutate] of mutations) {
      const path = join(directory, ".github/workflows", file)
      const before = readFileSync(path, "utf8")
      const after = mutate(before)
      assert.notEqual(before, after, `mutation ${name} must change its input`)
      // Warm a pristine parse. The lock mutation preserves both size and mtime,
      // so a metadata-only parse cache would incorrectly reuse the old job.
      const sameMetadata = name === "overlapping-production-mutations"
      if (sameMetadata) {
        assert.equal(Buffer.byteLength(before), Buffer.byteLength(after))
        utimesSync(path, 1_700_000_000, 1_700_000_000)
        assert.deepEqual(verifyMirror(directory).failures, [])
      }
      writeFileSync(path, after)
      if (sameMetadata) utimesSync(path, 1_700_000_000, 1_700_000_000)
      try {
        const { failures } = verifyMirror(directory)
        diagnostics[name] = failures
        assert.ok(failures.some(failure => failure.includes(expected)),
          `${name}: expected ${expected}; got ${JSON.stringify(failures)}`)
      } finally { writeFileSync(path, before) }
    }
    assert.deepEqual(verifyMirror(directory).failures, [], "the restored mirror must pass")
  } finally { rmSync(directory, { recursive: true, force: true }) }
  records.push({ case: "actual-workflow-graph", baselineAccepted: true, rejectedMutations: mutations.map(([name]) => name), diagnostics })
})

test("actual source diagnostic aggregate rejects all failed or omitted required checks", () => {
  const names = ["shards", "backend", "types", "inventory", "lint", "drift"]
  const outcomes = Object.fromEntries(names.map(name => [name, "success"]))
  assert.deepEqual(sourceCheckFailures({ backend: true, root: true, outcomes }), [])
  let rejected = 0
  for (const name of names) for (const result of ["failure", "cancelled", "skipped", undefined]) {
    assert.deepEqual(sourceCheckFailures({ backend: true, root: true, outcomes: { ...outcomes, [name]: result } }), [name])
    rejected++
  }
  assert.deepEqual(sourceCheckFailures({ backend: false, root: false, outcomes: { ...outcomes, shards: "skipped", backend: "skipped", lint: "skipped" } }), [])
  assert.ok(sourceCheckFailures({ backend: true, root: true, outcomes: {} }).length === names.length)
  records.push({ case: "source-diagnostics-aggregate", allRequiredAccepted: true, negativeOutcomesRejected: rejected, onlyInapplicableSkipsAccepted: true, missingOutcomesRejected: true })
})

test("real owner-export paths reject traversal, absolute targets and escaping symlinks", () => {
  const directory = mkdtempSync(join(tmpdir(), "finnor-ci-owner-export-"))
  const owner = join(directory, "owner")
  try {
    mkdirSync(join(owner, "src"), { recursive: true })
    writeFileSync(join(owner, "src/index.ts"), "export const candidate = true\n")
    writeFileSync(join(directory, "outside.ts"), "export const outside = true\n")
    symlinkSync(join(directory, "outside.ts"), join(owner, "src/escaped.ts"))
    assert.equal(ownerExportPath(owner, "./src/index.ts"), realpathSync(join(owner, "src/index.ts")))
    const rejected = ["../outside.ts", "./../outside.ts", join(directory, "outside.ts"), "./src/escaped.ts", "./src/../../outside.ts", "./src\\\\index.ts"]
    for (const target of rejected) assert.throws(() => ownerExportPath(owner, target))
    records.push({ case: "real-owner-export-containment", exactCandidateAccepted: true, invalidTargetsRejected: rejected.length, escapingSymlinkRejected: true })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("locked workspace installation waits for both exits and propagates either failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "finnor-install-"))
  try {
    writeFileSync(join(dir, "npm"), `#!/bin/bash
set -eu
case "$*" in
  "ci --no-audit --no-fund") side=root; other=backend; code=$ROOT_CODE ;;
  "ci --prefix finnor-os --no-audit --no-fund") side=backend; other=root; code=$BACKEND_CODE ;;
  *) exit 91 ;;
esac
touch "$DIR/$side"
for i in {1..100}; do
  if [[ -f "$DIR/$other" ]]; then
    echo "$side" >> "$DIR/completed"
    exit "$code"
  fi
  sleep 0.01
done
exit 92
`, { mode: 0o700 })
    for (const [first, second] of [[0, 0], [1, 0], [0, 2], [1, 2]]) {
      const run = mkdtempSync(join(dir, "run-"))
      const result = spawnSync("bash", ["scripts/release/ci-install-workspaces.sh"], {
        cwd: root, timeout: 5000, encoding: "utf8",
        env: { PATH: dir + ":/usr/bin:/bin", DIR: run, ROOT_CODE: String(first), BACKEND_CODE: String(second) },
      })
      assert.equal(result.status, first || second ? 1 : 0, result.stderr)
      assert.deepEqual(readFileSync(join(run, "completed"), "utf8").trim().split("\n").sort(), ["backend", "root"])
    }
    records.push({ case: "both-workspace-installs", passed: true })
  } finally { rmSync(dir, { force: true, recursive: true }) }
})

test("image cleanup runs only on small or unmeasured hosted runners", () => {
  const dir = mkdtempSync(join(tmpdir(), "finnor-disk-"))
  try {
    writeFileSync(join(dir, "df"), '#!/bin/bash\necho header\necho "fs 0 0 $FREE_KIB 0 /"\n', { mode: 0o700 })
    writeFileSync(join(dir, "sudo"), '#!/bin/bash\necho cleanup-requested\nexit "$CLEANUP_CODE"\n', { mode: 0o700 })
    for (const [runner, free, cleanup, code] of [
      ["self-hosted", "0", false, 0], ["github-hosted", "83886080", false, 0],
      ["github-hosted", "83886079", true, 0], ["github-hosted", "unknown", true, 0],
      ["github-hosted", "0", true, 1],
    ]) {
      const result = spawnSync("bash", ["scripts/release/ci-image-space.sh"], {
        cwd: root, timeout: 5000, encoding: "utf8",
        env: { PATH: dir + ":/usr/bin:/bin", RUNNER_ENVIRONMENT: runner, FREE_KIB: free, CLEANUP_CODE: String(code) },
      })
      assert.equal(result.stdout.includes("cleanup-requested"), cleanup)
      assert.equal(result.status, code, result.stderr)
    }
    records.push({ case: "hosted-image-space", passed: true })
  } finally { rmSync(dir, { force: true, recursive: true }) }
})

test("pinned Node executes the actual Dealer Zero comparator without installing packages", () => {
  const workflow = readFileSync(join(root, ".github/workflows/dealer-zero-replay.yml"), "utf8")
  const job = workflowJob(workflow, "receipt-diff")
  assert.doesNotMatch(job, /npm ci|npx /)
  assert.match(job, /run: node --experimental-strip-types scripts\/replay-dealer-zero\.ts/)
  const dir = mkdtempSync(join(tmpdir(), "finnor-replay-"))
  try {
    cpSync(join(root, "finnor-os/scripts/replay-dealer-zero.ts"), join(dir, "compare.ts"))
    const receipt = { action: "credit", expected: 7, actual: 7 }
    for (const [candidate, equal] of [
      [JSON.stringify([receipt, receipt]), true],
      [JSON.stringify([receipt]), false],
      [JSON.stringify([receipt, { ...receipt, actual: 8 }]), false],
      ["", false], ["[", false],
    ]) {
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "compare.ts"], {
        cwd: dir, timeout: 5000, encoding: "utf8", env: {
          DEALER_ZERO_REPLAY_BASELINE: JSON.stringify([receipt, receipt]), DEALER_ZERO_REPLAY_CANDIDATE: candidate,
        },
      })
      assert.equal(result.status, equal ? 0 : 1, result.stderr)
      if (candidate.length > 1) assert.equal(JSON.parse(result.stdout).equal, equal)
    }
    records.push({ case: "standalone-dealer-comparison", passed: true })
  } finally { rmSync(dir, { force: true, recursive: true }) }
})

test("Lighthouse never replaces a failed sample with another draw", () => {
  const directory = mkdtempSync(join(tmpdir(), "audit-samples-"))
  try {
    writeFileSync(join(directory, "npx"), `#!/bin/bash
set -eu
echo sample >> count
path=\${!#}
if [[ "$path" == *run-1.json ]]; then
  case "$FAULT" in
    crash) exit 1 ;;
    incomplete) echo '{}' > "\${path#*=}"; exit 0 ;;
  esac
fi
echo '{"categories":{"performance":{"score":0.91},"accessibility":{"score":0.96}},"audits":{"cumulative-layout-shift":{"numericValue":0}}}' > "\${path#*=}"
`, { mode: 0o700 })
    for (const fault of ["crash", "incomplete", "none"]) {
      writeFileSync(join(directory, "count"), "")
      const run = spawnSync(process.execPath, [join(root, "scripts/lighthouse-gate.mjs"), "http://127.0.0.1", "fixture"], {
        cwd: directory, env: { PATH: directory + ":/usr/bin:/bin", FAULT: fault }, encoding: "utf8", timeout: 5000,
      })
      assert.equal(run.status, fault === "none" ? 0 : 1, run.stderr)
      assert.equal(readFileSync(join(directory, "count"), "utf8"), "sample\n".repeat(3))
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
