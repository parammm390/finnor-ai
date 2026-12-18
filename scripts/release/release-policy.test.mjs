import assert from "node:assert/strict"
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, utimesSync, mkdirSync, rmSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { worktreeStatus } from "./worktree-state.mjs"
import test from "node:test"
import { requireReleaseActionPin } from "./release-action-pin.mjs"
import { workflowJob } from "./ci-process-policy.mjs"
import {
  assertAlbTargetsHealthy,
  assertAwsTarget,
  assertAwsWorkerHealth,
  assertCanonicalRelease,
  assertEcsDeploymentStable,
  assertFreshAwsPreflight,
  assertImmutableEcrRelease,
  assertMigrationLineage,
  HISTORICAL_PRODUCTION_MIGRATIONS,
  assertRuntimeParity,
  assertWorkerHeartbeat,
  expectedRelease,
  loadContract,
} from "./release-policy.mjs"

const contract = loadContract()
const sha = "a".repeat(40)
const expected = expectedRelease(sha)

test("the protected stage role can read the migration connection and provision only the worker connection", () => {
  const template = JSON.parse(execFileSync(process.execPath, [
    new URL("render-ec2-stage-stack.mjs", import.meta.url).pathname,
  ], { encoding: "utf8" }))
  const { StageRole, ActivationRole } = template.Resources
  const [trust] = StageRole.Properties.AssumeRolePolicyDocument.Statement
  assert.deepEqual(trust.Condition.StringEquals, {
    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub": "repo:parammm390@221117685/finnor-ai@1306076635:environment:production",
  })
  const secretPermissions = role => role.Properties.Policies
    .flatMap(policy => policy.PolicyDocument.Statement)
    .filter(statement => JSON.stringify(statement.Action).includes("secretsmanager:"))
  assert.deepEqual(secretPermissions(StageRole), [{
    Effect: "Allow",
    Action: "secretsmanager:GetSecretValue",
    Resource: { "Fn::Sub": "arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:finnor/prod/migrations-database-url-??????" },
    Condition: { StringEquals: { "aws:RequestedRegion": { Ref: "AWS::Region" } } },
  }, {
    Effect: "Allow",
    Action: ["secretsmanager:GetSecretValue", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue"],
    Resource: { "Fn::Sub": "arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:finnor/prod/worker-database-url-??????" },
    Condition: { StringEquals: { "aws:RequestedRegion": { Ref: "AWS::Region" } } },
  }])
  assert.deepEqual(secretPermissions(ActivationRole), [])
})

test("source checks ignore timestamp-only build changes but reject real edits and untracked directories", () => {
  const directory = mkdtempSync(join(tmpdir(), "finnor-git-regression-"))
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" })
  try {
    git("init", "--quiet")
    writeFileSync(join(directory, "asset.txt"), "original\n")
    git("add", ".")
    git("-c", "user.name=Release Test", "-c", "user.email=release@test.invalid", "commit", "-qm", "fixture")
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(directory, "asset.txt"), later, later)
    assert.equal(worktreeStatus(directory), "")
    writeFileSync(join(directory, "asset.txt"), "modified\n")
    assert.match(worktreeStatus(directory), /asset\.txt/)
    git("add", "asset.txt")
    assert.match(worktreeStatus(directory), /asset\.txt/)
    mkdirSync(join(directory, "evidence"))
    writeFileSync(join(directory, "evidence", "sample.txt"), "fixture")
    assert.match(worktreeStatus(directory), /\?\? evidence\//)
    assert.doesNotMatch(worktreeStatus(directory), /sample\.txt/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("production history is accepted only with forward repair; unknown and newer migrations fail", () => {
  const head = "0126_pe_underwriting_runtime.sql"
  const repo = ["0104_core_vertical_runtime_boundary.sql", "0109_atomic_water_runtime_retirement.sql", head]
  assert.doesNotThrow(() => assertMigrationLineage(HISTORICAL_PRODUCTION_MIGRATIONS, repo, head))
  assert.doesNotThrow(() => assertMigrationLineage(repo, repo, head))
  assert.throws(() => assertMigrationLineage(["0108_unknown.sql"], repo, head), /absent/)
  assert.throws(() => assertMigrationLineage(["0127_future.sql"], [...repo, "0127_future.sql"], head), /head/)
  assert.throws(() => assertMigrationLineage(HISTORICAL_PRODUCTION_MIGRATIONS, ["0108_candidate.sql"], "0108_candidate.sql"), /newer|forward repair/)
  assert.throws(() => assertMigrationLineage(HISTORICAL_PRODUCTION_MIGRATIONS, ["0110_future.sql"], "0110_future.sql"), /forward repair/)
})

test("the Phase 8 production contract adds four independently required compute services without dropping either PE supplier canary", () => {
  const worker = contract.topology.worker
  assert.equal(worker.provider, "aws-ecs-fargate")
  assert.equal(worker.accountId, "147192460071")
  assert.equal(worker.region, "us-east-1")
  assert.equal(worker.clusterName, "finnor-production")
  assert.equal(worker.serviceName, "finnor-worker")
  assert.equal(worker.sseGatewayUrl, "https://realtime.finnorai.com")
  const migrations = readdirSync(new URL("../../finnor-os/packages/db/migrations/", import.meta.url))
    .filter(name => name.endsWith(".sql")).sort()
  assert.equal(contract.release.requiredMigrationHead, migrations.at(-1))
  assert.ok(!contract.release.mutationAuthorization.allowedOperations.includes("product-authority-update"))
  assert.ok(!contract.release.mutationAuthorization.allowedOperations.includes("epistemic-impact-activate"))
  assert.deepEqual(contract.release.requiredComponents, ["frontend", "api", "computeRealtime", "computeInteractive", "computeBackground", "computeHeavy", "supplierCanaryApp", "supplierCanaryAuth"])
  assert.equal(new Set(Object.values(contract.topology.computePlane.classes).map((profile) => profile.serviceName)).size, 4)
  assert.equal(contract.topology.supplierCanaryApp.portalRole, "app")
  assert.equal(contract.topology.supplierCanaryAuth.portalRole, "auth")
  assert.ok(contract.forbiddenActiveProviders.includes("azure"))
  assert.doesNotMatch(JSON.stringify(worker), /azure|systemd|RunCommand|cloudapp\.azure/i)
})

test("canonical release and AWS target guards fail closed", () => {
  assert.throws(() => assertCanonicalRelease({ head: sha, remoteMain: "b".repeat(40), dirty: "" }), /canonical remote main/)
  const target = { accountId: "147192460071", region: "us-east-1", clusterName: "finnor-production", serviceName: "finnor-worker", taskFamily: "finnor-worker", ecrRepository: "finnor-worker" }
  assert.doesNotThrow(() => assertAwsTarget(contract, target))
  assert.throws(() => assertAwsTarget(contract, { ...target, region: "eu-west-1" }), /AWS region/)
})

test("ECR, freshness, ECS, and ALB guards reject unsafe evidence", () => {
  const digest = `sha256:${"1".repeat(64)}`
  assert.equal(assertImmutableEcrRelease({ repository: { imageTagMutability: "IMMUTABLE" }, image: { imageDigest: digest, imageTags: [sha] }, expectedCommitSha: sha, expectedDigest: digest }), digest)
  assert.throws(() => assertImmutableEcrRelease({ repository: { imageTagMutability: "MUTABLE" }, image: { imageDigest: digest, imageTags: [sha] }, expectedCommitSha: sha }), /mutable/)
  const evidence = { ok: true, checkedAt: new Date(1_000).toISOString(), commitSha: sha, remoteMain: sha, contractSha256: "hash" }
  assert.equal(assertFreshAwsPreflight(evidence, { commitSha: sha, contractHash: "hash", now: 2_000 }), 1_000)
  assert.throws(() => assertFreshAwsPreflight({ ...evidence, contractSha256: "wrong" }, { commitSha: sha, contractHash: "hash", now: 2_000 }), /fresh/)
  const arn = "arn:aws:ecs:us-east-1:147192460071:task-definition/finnor-worker:2"
  assert.doesNotThrow(() => assertEcsDeploymentStable({ desiredCount: 1, runningCount: 1, pendingCount: 0, deployments: [{ status: "PRIMARY", taskDefinition: arn }] }, arn, 1))
  assert.throws(() => assertEcsDeploymentStable({ desiredCount: 1, runningCount: 1, pendingCount: 0, deployments: [] }, arn, 1), /stable/)
  assert.doesNotThrow(() => assertAlbTargetsHealthy([{ TargetHealth: { State: "healthy" } }]))
  assert.throws(() => assertAlbTargetsHealthy([]), /healthy/)
})

test("worker health and heartbeat guards bind the exact certified P7 release", () => {
  const body = { ok: true, realtime: true, capabilities: ["jobs", "orchestration", "realtime", "sse"], release: expected }
  assert.doesNotThrow(() => assertAwsWorkerHealth({ status: 200, body, expected }))
  assert.throws(() => assertAwsWorkerHealth({ status: 200, body: { ...body, release: { ...expected, commitSha: "b".repeat(40) } }, expected }), /exact release/)
  const heartbeat = { releaseSha: sha, buildId: expected.buildId, version: expected.version, releaseSource: expected.source, environment: expected.environment, migrationHead: contract.release.requiredMigrationHead, deploymentId: `ecs:finnor-production:finnor-worker:${sha}`, capabilities: body.capabilities, ageSeconds: 10 }
  assert.doesNotThrow(() => assertWorkerHeartbeat(heartbeat, expected, contract.release.requiredMigrationHead))
  assert.throws(() => assertWorkerHeartbeat({ ...heartbeat, deploymentId: "azure:old" }, expected, contract.release.requiredMigrationHead), /heartbeat/)
})

test("release action references follow the toolchain pin without allowing mutable or mixed refs", () => {
  const uses = "aws-actions/configure-aws-credentials"
  const bumpedSha = "b".repeat(40)
  const toolchain = { actions: [{ uses, sha: bumpedSha }] }
  const workflow = `    - uses: "${uses}@${bumpedSha}" # v6.3.0\n`
  assert.equal(requireReleaseActionPin(workflow, uses, toolchain), 0)
  for (const ref of ["v6.3.0", "a".repeat(40), bumpedSha + "c"]) {
    assert.throws(() => requireReleaseActionPin(`${workflow}    - uses: ${uses}@${ref}\n`, uses, toolchain), /must use/)
  }
  assert.throws(() => requireReleaseActionPin(`# - uses: ${uses}@${bumpedSha}\n`, uses, toolchain), /must use/)
  assert.throws(() => requireReleaseActionPin(workflow, uses, { actions: [{ uses, sha: "v6.3.0" }] }), /full commit SHA/)
})

test("existing-host preparation and recovery are default-off on canonical main", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/production-release.yml", import.meta.url), "utf8")
  assert.match(workflow, /^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n    inputs:\n      stage_existing_origin_only:\n        description: "[^"\n]+"\n        type: boolean\n        default: false\n      recover_existing_origin:\n        description: "[^"\n]+"\n        type: boolean\n        default: false\n\n/m)
  assert.match(workflow, /^  release-target:\n    name: [^\n]+\n    if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/m)
})

test("active release workflow uses the governed four-class AWS compute cutover", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/production-release.yml", import.meta.url), "utf8")
  assert.doesNotMatch(workflow, /azure\/login|AZURE_|deploy-azure|RunCommand|cloudapp\.azure/i)
  assert.ok(requireReleaseActionPin(workflow, "aws-actions/configure-aws-credentials") >= 0)
  const smoke = readFileSync(new URL("./smoke-worker-image.sh", import.meta.url), "utf8")
  assert.match(workflow, /bash scripts\/release\/smoke-worker-image\.sh/)
  assert.match(smoke, /docker build/)
  assert.match(workflow, /docker push/)
  assert.match(workflow, /deploy-aws-compute-plane\.mjs/)
  const computeSessionPolicy = workflow.match(/- name: Authenticate exact AWS project with GitHub OIDC for ECS[\s\S]*?inline-session-policy: >-\s*([^\n]+)/)?.[1]
  assert.ok(computeSessionPolicy, "compute deployment must use a scoped AWS session")
  assert.ok(computeSessionPolicy.length <= 2048, "the inline STS session policy must fit AWS's 2,048-character limit")
  const computePolicy = JSON.parse(computeSessionPolicy)
  const computeStatements = computePolicy.Statement
  const computeActions = computeStatements.flatMap((statement) => Array.isArray(statement.Action) ? statement.Action : [statement.Action])
  assert.ok(computeActions.length > 0)
  assert.ok(computeActions.every((action) => typeof action === "string" && !action.endsWith(":*")), "the deploy session must enumerate every AWS action")
  for (const statement of computeStatements.filter((entry) => entry.Resource === "*")) {
    const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action]
    if (actions.length === 1 && actions[0] === "ecs:DeregisterTaskDefinition") {
      assert.deepEqual(statement.Condition, { StringEquals: { "aws:CalledViaFirst": "cloudformation.amazonaws.com", "aws:CalledViaLast": "cloudformation.amazonaws.com" } }, "unscopable task cleanup is allowed only through CloudFormation")
      continue
    }
    assert.ok(actions.every((action) => action === "ecr:GetAuthorizationToken" || /:(?:Describe|List)[A-Za-z]+$/.test(action)), `wildcard resource is restricted to read-only discovery actions: ${actions.join(", ")}`)
  }
  const computeResources = computeStatements.flatMap((statement) => Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource])
  assert.ok(computeResources.some((resource) => resource?.endsWith(":stack/finnor-production/*")), "CloudFormation is restricted to the production stack")
  assert.match(JSON.stringify(computePolicy), /"ecs:cluster":"arn:aws:ecs:us-east-1:147192460071:cluster\/finnor-production"/, "task listing is restricted to the production cluster")
  assert.ok(computeResources.includes("arn:aws:ecs:us-east-1:147192460071:*finnor-*"), "compact session retains the exact ECS project, Region and FINNOR namespace; exact resource-type/cluster restrictions remain in the base role")
  const historicalRolePolicy = JSON.parse(readFileSync(new URL("../../docs/release/evidence/ci-process-repair-2026-10-16/cfn-dependency-read-role-policy.json", import.meta.url), "utf8"))
  const scopedEcsResources = new Set([
    "arn:aws:ecs:us-east-1:601804670058:service/finnor-production/finnor-*",
    "arn:aws:ecs:us-east-1:601804670058:task-definition/finnor-*:*",
    "arn:aws:ecs:us-east-1:601804670058:service-deployment/finnor-production/finnor-*/*",
    "arn:aws:ecs:us-east-1:601804670058:task/finnor-production/*",
  ])
  for (const entry of historicalRolePolicy.Statement) {
    const writes = [entry.Action].flat().filter(action => action.startsWith("ecs:") && !/:(?:Describe|List)/.test(action))
    if (!writes.length || writes.every(action => action === "ecs:DeregisterTaskDefinition")) continue
    assert.ok([entry.Resource].flat().every(resource => scopedEcsResources.has(resource)), "the base role keeps every ECS write in the original exact cluster/resource-type scopes")
  }
  assert.ok(!computeActions.some(action => action.startsWith("ecr:") && !action.startsWith("ecr:Describe")), "the compute session must not publish or mutate ECR")
  for (const action of ["ec2:DescribeSubnets", "ec2:DescribeVpcs", "ec2:DescribeSecurityGroups", "ecs:DescribeClusters", "ecr:DescribeRepositories", "elasticloadbalancing:DescribeTargetGroupAttributes", "elasticloadbalancing:DescribeLoadBalancers", "elasticloadbalancing:DescribeLoadBalancerAttributes", "elasticloadbalancing:DescribeCapacityReservation", "elasticloadbalancing:DescribeTags"]) {
    assert.ok(computeActions.includes(action), `CloudFormation dependency read closure must include ${action}`)
  }
  const iamActions = computeActions.filter((action) => action.startsWith("iam:"))
  assert.ok(iamActions.every((action) => action === "iam:PassRole" || action === "iam:GetRole"), "the deployment session can only look up/pass ECS task roles, not mutate IAM")
  assert.ok(computeStatements.filter(entry => [entry.Action].flat().includes("iam:GetRole")).every(entry => [entry.Resource].flat().includes("arn:aws:iam::147192460071:role/finnor-*")), "role lookup intersects the exact approved base-policy task and deployment metadata roles; PassRole remains separate")
  const changeRead = computeStatements.find(entry => [entry.Action].flat().includes("cloudformation:DescribeChangeSet"))
  assert.ok(changeRead && !changeRead.Condition && [changeRead.Resource].flat().includes("arn:aws:cloudformation:us-east-1:147192460071:stack/finnor-production/*"), "change-set inspection is an independently stack-scoped read")
  for (const action of ["cloudformation:CreateChangeSet", "cloudformation:ExecuteChangeSet"]) {
    const entry = computeStatements.find(statement => [statement.Action].flat().includes(action))
    assert.deepEqual(entry.Condition, { StringLike: { "cloudformation:ChangeSetName": ["finnor-compute-*", "arn:aws:cloudformation:us-east-1:147192460071:changeSet/finnor-compute-*/*"] } })
    assert.equal(entry.Resource, "arn:aws:cloudformation:us-east-1:147192460071:stack/finnor-production/*")
  }
  const ecrSessionPolicy = workflow.match(/- name: Authenticate exact AWS project with GitHub OIDC for ECR[\s\S]*?inline-session-policy: >-\s*([^\n]+)/)?.[1]
  assert.ok(ecrSessionPolicy, "worker image publication must use a scoped AWS session")
  const ecrPolicy = JSON.parse(ecrSessionPolicy)
  assert.ok(ecrSessionPolicy.length <= 2048)
  assert.ok(ecrPolicy.Statement.some((statement) => statement.Action === "ecr:GetAuthorizationToken" && statement.Resource === "*"))
  assert.ok(ecrPolicy.Statement.some((statement) => Array.isArray(statement.Action) && statement.Action.includes("ecr:PutImage") && statement.Resource === "arn:aws:ecr:us-east-1:147192460071:repository/finnor-worker"))
  const computeTemplate = readFileSync(new URL("../../infra/aws/finnor-production.yaml", import.meta.url), "utf8")
  assert.match(computeTemplate, /Sid: LogGroupLookup, Effect: Allow, Action: logs:DescribeLogGroups, Resource: '\*'/)
  assert.match(computeTemplate, /Sid: ComputeScalingTags[\s\S]{0,240}application-autoscaling:TagResource[\s\S]{0,120}application-autoscaling:UntagResource[\s\S]{0,180}scalable-target\/\*/)
  for (const path of ["preflight-production.mjs", "deploy-aws-compute-plane.mjs"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8")
    assert.match(source, /UPDATE_ROLLBACK_COMPLETE/, `${path} must accept a stable stack after a governed rollback`)
  }
  const deployStage = workflow.match(/deploy_stage\(\) \{([\s\S]*?)\n          \}/)?.[1]
  assert.ok(deployStage, "production workflow must define the compute deploy stage")
  for (const argument of ["preflight-evidence", "database-env", "image-digest"]) {
    assert.match(deployStage, new RegExp(`--${argument}=\\"\\$FINNOR_[A-Z_]+\\"`))
  }
  assert.doesNotMatch(workflow, /deploy-aws-worker\.mjs/)
  const readinessWorkflow = readFileSync(new URL("../../.github/workflows/release-readiness.yml", import.meta.url), "utf8")
  assert.match(workflow, /uses: \.\/\.github\/workflows\/release-readiness\.yml/)
  assert.match(readinessWorkflow, /release:scope4-digital-twin\b/)
  assert.match(readinessWorkflow, /release:scope5-epistemic-impact\b/)
  const legacy = workflowJob(workflow, "release")
  assert.match(legacy, /deploy-production\.mjs supplierCanaryApp/)
  assert.match(legacy, /deploy-production\.mjs supplierCanaryAuth/)
  assert.doesNotMatch(workflowJob(workflow, "ec2-deploy"), /vercel|supplier.?canar|deploy-production\.mjs/i)
  assert.doesNotMatch(workflow, /run-p8-production-water-retirement\.mjs|release:scope5:rollout/)
  assert.match(workflow, /Verify final PE product authority readiness/)
  assert.match(readinessWorkflow, /phase5-readiness/)
  for (const envName of [
    "VERCEL_FRONTEND_AUTOMATION_BYPASS_SECRET",
    "VERCEL_API_AUTOMATION_BYPASS_SECRET",
    "VERCEL_SUPPLIER_CANARY_APP_AUTOMATION_BYPASS_SECRET",
    "VERCEL_SUPPLIER_CANARY_AUTH_AUTOMATION_BYPASS_SECRET",
  ]) assert.match(workflow, new RegExp(envName))
  assert.doesNotMatch(workflow, /FINNOR_CORE_CERTIFICATION_FILE=|release:certify -- core/)
})

test("supplier canary builds are isolated from the finnor-os workspace lockfile", () => {
  const deployScript = readFileSync(new URL("./deploy-production.mjs", import.meta.url), "utf8")
  assert.match(deployScript, /isolateCanaryBuild = appName\.startsWith\("supplierCanary"\)/)
  assert.match(deployScript, /mkdtempSync\(join\(tmpdir\(\), "finnor-vercel-canary-"\)\)/)
  assert.match(deployScript, /cpSync\(appDir, buildDir, \{\s*recursive: true/)
  assert.match(deployScript, /worktreeStatus\(repoRoot\)/)
  assert.match(deployScript, /vercel", \["build"[\s\S]*buildDir/)
  assert.match(deployScript, /vercel", deployArgs, buildDir, withVercelToken\(withoutSecrets\(env\)\)/)
})

test("Vercel release authentication is explicit and redacted", () => {
  const deployScript = readFileSync(new URL("./deploy-production.mjs", import.meta.url), "utf8")
  const workflow = readFileSync(new URL("../../.github/workflows/production-release.yml", import.meta.url), "utf8")
  assert.match(deployScript, /runAuthenticatedVercel/)
  assert.match(deployScript, /VERCEL_TOKEN: vercelToken/)
  assert.match(deployScript, /run\("vercel", \["pull", "--yes", "--environment=production"\], pullDir, withVercelToken\(withoutSecrets\(env\)\)\)/)
  assert.match(deployScript, /run\("vercel", deployArgs, buildDir, withVercelToken\(withoutSecrets\(env\)\)\)/)
  assert.doesNotMatch(deployScript, /--token/)
  assert.match(workflow, /vercel-auth\.mjs pull --yes --environment=production/)
  assert.doesNotMatch(workflow, /vercel pull[^\n]*--token/)
  const legacyAuthentication = workflow.indexOf("Verify pinned Vercel CLI authentication before legacy deployment")
  assert.ok(legacyAuthentication > 0 && legacyAuthentication < workflow.indexOf("Load the certified runtime image by digest"))
  assert.match(workflow, /deploy-production\.mjs supplierCanaryApp --prepare-only/)
  assert.match(workflow, /deploy-production\.mjs supplierCanaryAuth --prepare-only/)
})

test("isolated supplier canary builds preserve canonical Vercel routing", () => {
  const deployScript = readFileSync(new URL("./deploy-production.mjs", import.meta.url), "utf8")
  const canaryConfig = JSON.parse(readFileSync(new URL("../../finnor-os/apps/supplier-canary/vercel.json", import.meta.url), "utf8"))
  assert.ok(Array.isArray(canaryConfig.rewrites) && canaryConfig.rewrites.length > 0)
  assert.ok(canaryConfig.rewrites.some((rewrite) => rewrite.source === "/(.*)" && rewrite.destination === "/api/index.mjs"))
  assert.match(deployScript, /let buildConfig = \{ installCommand: app\.installCommand \}/)
  assert.match(deployScript, /if \(isolateCanaryBuild\)/)
  assert.match(deployScript, /JSON\.parse\(readFileSync\(join\(appDir, "vercel\.json"\), "utf8"\)\)/)
  assert.match(deployScript, /\.\.\.canonicalConfig, installCommand: app\.installCommand/)
})

test("supplier canary verification honors Vercel deployment protection", () => {
  const verifier = readFileSync(new URL("./verify-supplier-canary-release.mjs", import.meta.url), "utf8")
  const protection = readFileSync(new URL("./vercel-protection.mjs", import.meta.url), "utf8")
  assert.match(verifier, /vercelProtectionHeaders\(component\)/)
  assert.match(protection, /VERCEL_SUPPLIER_CANARY_APP_AUTOMATION_BYPASS_SECRET/)
  assert.match(protection, /VERCEL_SUPPLIER_CANARY_AUTH_AUTOMATION_BYPASS_SECRET/)
  assert.match(protection, /x-vercel-protection-bypass/)
})

test("Water retirement waits for rolling ECS heartbeat overlap before freeze", () => {
  const retirement = readFileSync(new URL("./run-p8-production-water-retirement.mjs", import.meta.url), "utf8")
  assert.match(retirement, /const freshBefore = await readFreshRuntimeRows\(\)/)
  assert.match(retirement, /awaitPreCutoverFleet\(currentSurfaces, Number\(authorityBefore\.epoch\)\)/)
  assert.match(retirement, /strict all-role, single-release assertion below/)
  assert.doesNotMatch(retirement, /assertCompatibleRuntimeRows\(freshBefore,/)
})

test("runtime parity requires the embedded orchestrator and exact migration", () => {
  const observed = {
    frontend: { ...expected, traceable: true },
    api: { ...expected, traceable: true },
    computeRealtime: { ...expected, traceable: true, capabilities: ["jobs", "realtime", "sse"] },
    computeInteractive: { ...expected, traceable: true, capabilities: ["jobs", "orchestration"] },
    computeBackground: { ...expected, traceable: true, capabilities: ["jobs", "recovery"] },
    computeHeavy: { ...expected, traceable: true, capabilities: ["jobs", "computer"] },
    supplierCanaryApp: { ...expected, traceable: true },
    supplierCanaryAuth: { ...expected, traceable: true },
    migrationHead: contract.release.requiredMigrationHead,
  }
  assert.doesNotThrow(() => assertRuntimeParity(contract, expected, observed))
  assert.throws(() => assertRuntimeParity(contract, expected, { ...observed, migrationHead: "0108_operating_product_closure.sql" }), /migration head/)
})

// Regression: 8fcd8a1c f42e29f9 d109716c ad0830d7
test("every required component must match the release identity across every field before parity passes", () => {
  const fields = ["commitSha", "buildId", "version", "environment", "source", "traceable"]
  const components = contract.release.requiredComponents
  const exact = () => ({
    ...Object.fromEntries(components.map(component => [component, { ...expected, traceable: true }])),
    computeInteractive: { ...expected, traceable: true, capabilities: [contract.topology.orchestrator.requiredCapability] },
    migrationHead: contract.release.requiredMigrationHead,
  })
  assert.doesNotThrow(() => assertRuntimeParity(contract, expected, exact()))
  for (const component of components) {
    for (let mask = 1; mask < 2 ** fields.length; mask++) {
      const evidence = exact()
      for (const [index, field] of fields.entries()) if (mask & (1 << index)) {
        evidence[component][field] = field === "traceable" ? false : "other-build"
      }
      assert.throws(() => assertRuntimeParity(contract, expected, evidence), /release parity failed/)
    }
    const missing = exact()
    delete missing[component]
    assert.throws(() => assertRuntimeParity(contract, expected, missing), /missing release evidence/)
  }
})

// Regression: 85e23a2e
test("every historical migration is accepted only with its forward repair across applied subsets and orderings", () => {
  const repair = "0109_atomic_water_runtime_retirement.sql"
  const present = ["0101_original.sql", "0130_current.sql"]
  for (const retired of HISTORICAL_PRODUCTION_MIGRATIONS) {
    const population = [present[0], retired, "0104_unknown.sql", "0999_future.sql"]
    for (let mask = 0; mask < 16; mask++) for (const repaired of [false, true]) {
      const applied = population.filter((_, index) => mask & (1 << index))
      const repository = repaired ? [...present, repair] : present
      const allowed = !(mask & 12) && (!(mask & 2) || repaired)
      for (const order of [applied, [...applied].reverse(), [...applied, ...applied]]) {
        const check = () => assertMigrationLineage(order, repository, present[1])
        if (allowed) assert.doesNotThrow(check)
        else assert.throws(check)
      }
    }
  }
})
