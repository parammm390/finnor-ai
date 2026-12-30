import { readFileSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"

export function ownerExportPath(packageRoot, target) {
  if (typeof target !== "string" || !target.startsWith("./") || target.includes("\\")) throw new Error("Owner exports require a package-relative target")
  const owner = realpathSync(packageRoot)
  const inside = path => {
    const rel = relative(owner, path)
    return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
  }
  const lexical = resolve(owner, target)
  if (!inside(lexical)) throw new Error("Owner export escapes its package")
  const physical = realpathSync(lexical)
  if (!inside(physical)) throw new Error("Owner export symlink escapes its package")
  return physical
}

export function sourceCheckFailures({ backend, root, outcomes }) {
  const required = ["types", "inventory", "drift", ...(backend ? ["shards", "backend"] : []), ...(root ? ["lint"] : [])]
  return required.filter(name => outcomes[name] !== "success")
}

export function workflowJob(text, name) {
  return text.match(new RegExp(`^  ${name}:[ \\t]*(?:#[^\\r\\n]*)?\\r?\\n([\\s\\S]*?)(?=^  [\\w-]+:|(?![\\s\\S]))`, "m"))?.[1] ?? ""
}

export function verifyCiProcess(root, options) {
  return createCiProcessVerifier()(root, options)
}

export function createCiProcessVerifier() {
  let previous = new Map()
  return (root, { productionConcurrencyGroup = "finnor-production-release" } = {}) => {
    const directory = join(root, ".github/workflows")
    const workflows = Object.fromEntries(readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).map(name => [name, readFileSync(join(directory, name), "utf8")]))
    // Re-read every file. Only identical decoded text can reuse a parsed job block;
    // retain one checkout's inputs, never a decision, a path timestamp, or a run result.
    const blocks = new Map(Object.values(workflows).map(text => [text, previous.get(text) ?? new Map()]))
    previous = blocks
    const job = (text, name) => {
      const byName = blocks.get(text)
      if (!byName) return workflowJob(text, name)
      if (!byName.has(name)) byName.set(name, workflowJob(text, name))
      return byName.get(name)
    }
    return verifyWorkflowSet(workflows, job, productionConcurrencyGroup)
  }
}

function verifyWorkflowSet(workflows, workflowJob, productionConcurrencyGroup) {
  const failures = []
  const require = (condition, message) => { if (!condition) failures.push(message) }
  const ci = workflows["ci.yml"] ?? ""
  const operatingProfit = workflowJob(ci, "operating-profit")
  require(operatingProfit.length > 0 && !/^ {4}if:/m.test(operatingProfit)
    && operatingProfit.includes("python3 scripts/s4/run-local.py"),
    "S4 must execute the complete original owner and replay path unconditionally")
  require(operatingProfit.includes("ghcr.io/astral-sh/uv:0.10.9@sha256:10902f58a1606787602f303954cea099626a4adb02acbac4c69920fe9d278f82")
    && operatingProfit.includes('python install 3.12.13')
    && operatingProfit.includes('venv --python 3.12.13')
    && operatingProfit.includes('pip sync --require-hashes --only-binary :all:')
    && operatingProfit.includes('scripts/r4/numerical-requirements.lock'),
    "S4 requires the pinned interpreter and complete hash-locked scientific runtime")
  require(operatingProfit.includes("assert sys.version.split()[0] == '3.12.13'")
    && operatingProfit.includes("('2.3.3', '1.16.2', '1.8.0')")
    && operatingProfit.includes('FINNOR_S3_PYTHON=$RUNNER_TEMP/s4-python/bin/python'),
    "S4 must verify the actual Python, NumPy, SciPy and HiGHS identity before owner execution")
  const pr = workflows["pr-verdict.yml"] ?? ""
  const production = workflows["production-release.yml"] ?? ""
  const migrationParity = workflowJob(ci, "supabase-migration-parity")
  require(migrationParity.includes("pgvector/pgvector:pg17@sha256:")
    && migrationParity.includes("bash scripts/release/test-supabase-migration-parity.sh")
    && !/^\s+(?:if|continue-on-error):/m.test(migrationParity)
    && workflowJob(pr, "backend").includes("uses: ./.github/workflows/ci.yml")
    && workflowJob(production, "backend-release-gate").includes("uses: ./.github/workflows/ci.yml"),
    "Supabase PostgreSQL 17 migration parity must run in both required backend gates")
  const projectZ = workflowJob(ci, "project-z-public")
  const projectZ4 = workflowJob(ci, "project-z-public-z4")
  const projectZAssets = workflowJob(ci, "project-z-native-assets")
  const projectZOwner = workflowJob(ci, "project-z-owner-smoke")
  const imageCheck = workflowJob(ci, "worker-image")
  const workerCacheWorkflow = workflows["worker-build-cache.yml"] ?? ""
  const workerCache = workflowJob(workerCacheWorkflow, "warm-worker-cache")
  const cacheStages = [
    ["r2-scientific-build", "r2"],
    ["capability-scientific", "capabilities"],
    ["workspace-dependencies", "dependencies"],
  ]
  const cacheImports = ["finnor-worker", ...cacheStages.map(([, scope]) => `finnor-worker-${scope}`)]
    .map(scope => `            type=gha,scope=${scope}-` + "${{ runner.arch }}")
    .join("\n")
  require(imageCheck.includes("cache-from: |\n" + cacheImports)
    && workflowJob(production, "runtime-artifact").includes("cache-from: |\n" + cacheImports)
    && imageCheck.includes("cache-to: ${{ github.ref == 'refs/heads/main' && format('type=gha,mode=max,scope=finnor-worker-{0}', runner.arch) || '' }}"),
    "the worker smoke must read shared build caches without exporting a cache on pull requests")
  require(/^  push:\n    branches: \[main\]\n    paths:/m.test(workerCacheWorkflow)
    && [".github/workflows/worker-build-cache.yml", ".dockerignore", "finnor-os/Dockerfile.worker",
      "finnor-os/Dockerfile.worker.dockerignore", "finnor-os/scripts/r2/build-native.py",
      "finnor-os/package-lock.json"].every(path => workerCacheWorkflow.includes(`      - ${path}\n`))
    && workerCache.includes("if: ${{ github.ref == 'refs/heads/main' }}")
    && workerCache.includes("runs-on: ubuntu-latest") && imageCheck.includes("runs-on: ubuntu-latest")
    && cacheStages.every(([stage, scope]) => workerCache.includes(`- stage: ${stage}\n            scope: ${scope}\n`))
    && workerCache.includes("target: ${{ matrix.stage }}") && workerCache.includes("outputs: type=cacheonly")
    && workerCache.includes("cache-to: type=gha,mode=max,scope=finnor-worker-${{ matrix.scope }}-${{ runner.arch }}")
    && !/(?:push|load): true|packages: write/.test(workerCacheWorkflow),
    "main must warm locked worker stages without waiting on release or publishing an image")
  require(projectZOwner.includes("node scripts/project-z/run-native-ci.mjs")
    && projectZOwner.length > 0 && !/^ {4}if:/m.test(projectZOwner)
    && !/AUTH_DEV_BYPASS/.test(projectZOwner),
    "Project Z real owner transport must be required, isolated and without auth bypass")
  require(projectZ.includes("node scripts/project-z/run-ci.mjs")
    && projectZ.includes("phase: [z1, z2, z3]") && projectZ.includes("fail-fast: false")
    && projectZ4.includes("node scripts/project-z/run-ci.mjs --phase=z4")
    && projectZ4.length > 0 && !/^ {4}if:/m.test(projectZ4),
    "Project Z must execute every declared independent public phase process")
  require(projectZAssets.includes("ci-native.py prepare") && projectZAssets.includes("if-no-files-found: error")
    && projectZAssets.includes("artifact_name: ${{ steps.identity.outputs.artifact_name }}")
    && !/^ {4}if:/m.test(projectZAssets), "Z4 test assets require a fail-closed locked build producer")
  for (const [name, job] of [["owner", projectZOwner], ["public Z4", projectZ4]]) {
    require(job.includes("needs: project-z-native-assets")
      && job.includes("needs.project-z-native-assets.outputs.artifact_name")
      && job.includes("ci-native.py install") && job.includes('--expected-sha "$SOURCE_SHA"'),
      `${name}: native consumers must verify and install the successful producer artifact`)
  }
  for (const job of [projectZAssets, projectZOwner, projectZ4, imageCheck]) {
    require(job.includes("ref: ${{ github.event.pull_request.head.sha || github.sha }}"),
      "Native producer and consumers must use the same exact current source")
  }
  require(projectZ4.includes("ci-assets-e2e.mjs"), "Native artifact corruption controls must execute")
  require(projectZ.length > 0 && !/^ {4}if:/m.test(projectZ),
    "Project Z required backend/release check must not be optional")
  for (const file of ["ci.yml", "security.yml", "marketing-ci.yml", "source-checks.yml", "release-readiness.yml"]) {
    require(!/^  (?:push|pull_request):/m.test(workflows[file] ?? ""), `${file}: reusable checks must have one caller, not a duplicate Git trigger`)
  }
  for (const name of ["backend", "root", "replay", "readiness"]) {
    require(/needs: \[classify, source\]/.test(workflowJob(pr, name)), `${name}: expensive PR work must wait for source checks`)
  }
  for (const file of ["pr-verdict.yml", "arm64-runtime-qualification.yml", "phase-w-pr.yml"]) {
    const trigger = workflows[file]?.split("permissions:")[0]
    require(trigger?.includes("types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]"),
      file + ": review transitions must re-evaluate this revision")
  }
  const verdict = workflowJob(pr, "verdict")
  require(verdict.includes("      IS_DRAFT: ${{ github.event.pull_request.draft }}\n")
    && verdict.includes('            draft: process.env.IS_DRAFT === "true",\n'),
    "draft feedback must come only from the event")
  for (const [file, id, child] of [
    ["phase-w-pr.yml", "qualify", "phase-w-verification.yml"],
    ["arm64-runtime-qualification.yml", "native-runtime", "arm64-runtime-build.yml"],
  ]) {
    const route = workflowJob(workflows[file] ?? "", id)
    require(route.includes("    if: ${{ !github.event.pull_request.draft }}\n")
      && route.includes("    uses: ./.github/workflows/" + child + "\n"),
      file + ": qualification must run on every applicable ready PR")
  }
  require(verdict.includes("    if: ${{ always() }}\n") && /needs: \[classify, source, backend, root, security, replay, readiness\]/.test(verdict), "stable PR verdict must consume every applicable result, even after failure")
  require(workflowJob(pr, "readiness").includes("uses: ./.github/workflows/release-readiness.yml"), "production readiness must be rehearsed before merge")
  const readiness = workflows["release-readiness.yml"] ?? ""
  require(readiness.includes("release:scope4-digital-twin") && readiness.includes("release:scope5-epistemic-impact") && readiness.includes("rehearse-historical-upgrade.ts"), "shared readiness must retain both certifications and historical upgrades")
  const readinessWrapper = workflowJob(production, "readiness-release-gate")
  require(readinessWrapper.includes("uses: ./.github/workflows/release-readiness.yml") && readinessWrapper.includes("canonical_source: true") && !/^\s+gate:/m.test(readinessWrapper), "production must call the entire shared readiness path once for canonical main")
  const certificates = workflowJob(readiness, "phase5-readiness")
  require(certificates.includes("certification: [scope4, scope5]") && certificates.includes("fail-fast: false") && certificates.includes("${{ matrix.certification }}"), "independent readiness certifications must run in two complete, isolated matrix jobs")
  const installBoth = [
    "if: ${{ matrix.certification == 'scope4' }}", "run: |",
    'status=0', 'npm ci &', 'root_install=$!', 'npm ci --prefix finnor-os &', 'backend_install=$!',
    'wait "$root_install" || status=1', 'wait "$backend_install" || status=1', 'exit "$status"',
  ].join("\n")
  require(certificates.split("\n").map(line => line.trim()).join("\n").includes(installBoth),
    "readiness must install and await both locked workspaces before checking shared contracts")
  const sourceWorkflow = workflows["source-checks.yml"] ?? ""
  const earlyAssets = workflowJob(sourceWorkflow, "pr-native-assets")
  require(earlyAssets.includes("needs: validate") && earlyAssets.includes("if: ${{ github.event_name == 'pull_request' && inputs.backend && inputs.prepare_pr_assets }}")
    && earlyAssets.includes("ref: ${{ github.event.pull_request.head.sha || github.sha }}")
    && earlyAssets.includes('ci-native.py prepare --repository "$GITHUB_WORKSPACE" --expected-sha "$SOURCE_SHA"')
    && earlyAssets.includes("if-no-files-found: error") && earlyAssets.includes("persist-credentials: false")
    && sourceWorkflow.includes("value: ${{ jobs.pr-native-assets.outputs.artifact_name }}"),
    "Early native preparation requires validated PR source and strict artifact output")
  require(workflowJob(pr, "source").includes("prepare_pr_assets: ${{ !github.event.pull_request.draft }}")
    && workflowJob(pr, "backend").includes("pr_native_artifact: ${{ needs.source.outputs.pr_native_artifact }}")
    && projectZAssets.split("if: ${{ inputs.pr_native_artifact == '' }}").length === 4
    && projectZAssets.includes('test "$GITHUB_EVENT_NAME" = pull_request')
    && projectZAssets.includes('"${BASH_REMATCH[1]}" == "$GITHUB_RUN_ID"')
    && projectZAssets.includes('"${BASH_REMATCH[2]}" -le "$GITHUB_RUN_ATTEMPT"'),
    "PR native reuse must be scoped to the producer run with an independent release build")
  for (const name of ["source", "governance"]) {
    require(/needs: validate\b/.test(workflowJob(sourceWorkflow, name)), `${name}: workflow validation must precede parallel source/governance work`)
  }
  require(workflowJob(sourceWorkflow, "governance").includes("npm run test:release") && !workflowJob(sourceWorkflow, "source").includes("npm run test:release"), "governance fixtures must run once in parallel with source checks")
  const source = workflowJob(sourceWorkflow, "source")
  require(source.includes('import { sourceCheckFailures } from "./scripts/release/ci-process-policy.mjs"') && source.includes("const failures = sourceCheckFailures(") && source.includes("id: aggregate") && source.includes("if: ${{ always() }}"), "independent source diagnostics must end in a fail-closed aggregate")
  require(source.includes("if ! npm run release:generated:check; then")
    && source.includes("node --import=tsx scripts/y1/build-constructor.mts --check || report_failure constructor"),
    "source gate must require the full generated chain and the economic constructor check before image work")
  require(["scripts/r1/run-owners.mts runtime-migrations", "scripts/r4/run-integrated.mts --migration-only",
    "check-signed-review.mts", "check-secret-refresh.mts", "check-work-wake-upgrade.mts", "run_migrations &",
    'wait "$signed_read" || report_failure check-signed-review.mts', "npm run typecheck || report_failure typecheck"].every(step => source.includes(step))
    && source.split('wait "$migrations" || status=1').length === 3,
    "Every backend migration and full typecheck must complete before image work")
  require(source.includes('npm run lint > "$lint_log" 2>&1')
    && source.includes('wait "$lint_pid" || lint_status=$?')
    && source.includes("LINT_EXIT_CODE: ${{ steps.inventory.outputs.lint_exit_code }}")
    && source.includes('test "$LINT_EXIT_CODE" = 0'),
    "source lint must consume the result of the actual root lint process")
  for (const name of ["shards", "backend", "types", "inventory", "lint", "drift"]) {
    require(source.includes(`id: ${name}`) && source.includes(`steps.${name}.outcome`), `source aggregate must consume ${name} outcome`)
  }
  require(verdict.includes("name: ${{ github.event.pull_request.draft && 'Draft PR feedback' || 'required-pr-verdict' }}"), "protected main requires the unchanged required-pr-verdict name")
  const tests = workflowJob(ci, "test")
  require(tests.includes("shard: [1, 2, 3]") && tests.includes("--shard=${{ matrix.shard }}/3") && tests.includes("fail-fast: false"), "backend must execute all three independent test shards")
  const inventoryAt = tests.indexOf("node ../scripts/release/verify-test-shards.mjs")
  const actualTestsAt = tests.indexOf("npm test --", inventoryAt)
  const verificationAt = tests.indexOf("node ../scripts/release/verify-test-execution.mjs", actualTestsAt)
  require(inventoryAt >= 0 && actualTestsAt > inventoryAt && verificationAt > actualTestsAt
    && tests.slice(actualTestsAt, verificationAt).includes('--outputFile.json="$FINNOR_CI_PROCESS_EVIDENCE_DIR/vitest.json" || test_status=$?')
    && tests.indexOf('exit "$test_status"', verificationAt) > verificationAt,
    "each shard must verify the observed Vitest results against the installed execution plan")
  const setup = tests.slice(inventoryAt, actualTestsAt)
  require(setup.includes("tests/integration/mandate-selection.test.ts")
    && ["FINNOR_04_S3_PYTHON=", "FINNOR_04_S5_PYTHON=", "FINNOR_04_EMBEDDED=1"].every(flag => setup.includes("export " + flag)),
    "provision the signed mandate selection fixture before backend tests")
  require(tests.includes("services:") && tests.includes("postgres:") && tests.includes("redis:"), "each backend shard must own its disposable database and Redis")
  require(!tests.includes("release:pe-p7-workforce-learning") && workflowJob(ci, "phase7").includes("release:pe-p7-workforce-learning"), "P7 certification must run once, outside the shard matrix")
  const certification = workflowJob(production, "post-merge-certification")
  const certificationNeeds = certification.match(/needs:\s*\[([^\]]+)\]/)?.[1].split(",").map(value => value.trim()) ?? []
  for (const name of ["source-release-gate", "backend-release-gate", "security-release-gate", "root-release-gate", "readiness-release-gate"]) {
    require(certificationNeeds.includes(name) && certification.includes(`needs.${name}.result`), `production certification must require ${name}`)
  }
  require(/cancel-in-progress: false/.test(production) && !/cancel-in-progress: true/.test(production), "production mutations must not be cancelled by a newer push")
  // A skipped optional ancestor otherwise makes Actions skip a certified release.
  const certified = "!cancelled() && needs.post-merge-certification.result == 'success'"
  const certifiedFor = target => `!cancelled() && needs.release-target.outputs.target == '${target}' && needs.post-merge-certification.result == 'success'`
  const jobCondition = job => job.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1]
  const target = workflowJob(production, "release-target")
  const canonicalRef = "github.ref == 'refs/heads/main'"
  const normalDeployment = "inputs.stage_existing_origin_only != true"
  const prepDispatch = "github.event_name == 'workflow_dispatch' && inputs.stage_existing_origin_only"
  const recoveryDispatch = "github.event_name == 'workflow_dispatch' && inputs.recover_existing_origin"
  const existingStage = "github.event_name == 'workflow_dispatch' && (inputs.stage_existing_origin_only || inputs.recover_existing_origin)"
  require(/^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n    inputs:\n      stage_existing_origin_only:\n        description: "[^"\n]+"\n        type: boolean\n        default: false\n      recover_existing_origin:\n        description: "[^"\n]+"\n        type: boolean\n        default: false\n\n/m.test(production),
    "production release must trigger on main and accept existing-host preparation and recovery only as default-off dispatch inputs")
  require(!target.includes("target=legacy") && target.includes("target=ec2") && target.includes("permissions: {}") && !/environment:|secrets\./.test(target)
    && jobCondition(target) === canonicalRef
    && workflowJob(production, "release-profile").includes("needs: release-target")
    && workflowJob(production, "source-release-gate").includes("needs: release-target")
    && certificationNeeds.includes("release-target")
    && jobCondition(certification) === "!cancelled() && needs.release-target.result == 'success'",
    "production configuration must be checked before source checks or certification without production authority")
  require(workflowJob(production, "security-release-gate").includes("run_dependency_scan: true"),
    "manually dispatched production releases must run the same dependency scan as pushes")
  const runtimeArtifact = workflowJob(production, "runtime-artifact")
  const installNativeImageInputs = /^ +(?:run: )?python3 -B finnor-os\/scripts\/project-z\/z4\/ci-native\.py install [^\n]* --image-context$/m
  const verifyAfterNativeInstall = runtimeArtifact.lastIndexOf("node scripts/release/verify-release.mjs")
  const smokeAt = runtimeArtifact.indexOf("bash scripts/release/smoke-worker-image.sh")
  const publishAt = runtimeArtifact.indexOf("bash scripts/release/publish-runtime-image.sh")
  require(runtimeArtifact.includes("needs: [release-target, post-merge-certification, backend-release-gate]")
    && jobCondition(runtimeArtifact) === `${certifiedFor("legacy")} && needs.backend-release-gate.result == 'success'`
    && runtimeArtifact.includes("needs.backend-release-gate.outputs.z4_native_artifact")
    && installNativeImageInputs.test(runtimeArtifact)
    && verifyAfterNativeInstall > runtimeArtifact.search(installNativeImageInputs) && verifyAfterNativeInstall < smokeAt
    && runtimeArtifact.includes("FINNOR_REQUIRE_Z4_ASSETS=1")
    && !/FINNOR_LEGACY_DEPLOY_ENABLED|VERCEL_TOKEN|configure-aws-credentials|environment: production|id-token: write/.test(runtimeArtifact)
    && smokeAt >= 0 && publishAt > smokeAt,
    "the certified runtime image must verify clean source after native installation, pass the owner smoke, and publish without production credentials")
  require(ci.includes("value: ${{ jobs.project-z-native-assets.outputs.artifact_name }}")
    && imageCheck.includes("needs: project-z-native-assets")
    && imageCheck.includes("needs.project-z-native-assets.outputs.artifact_name")
    && installNativeImageInputs.test(imageCheck) && imageCheck.includes("FINNOR_REQUIRE_Z4_ASSETS=1"),
    "both release and PR images must consume the source-bound Z4 proof binaries without creating bytecode in the checkout")
  const armWorkflow = workflows["arm64-runtime-build.yml"] ?? ""
  const armBuilder = workflowJob(armWorkflow, "native-runtime")
  const armPrWorkflow = workflows["arm64-runtime-qualification.yml"] ?? ""
  const armPr = workflowJob(armPrWorkflow, "native-runtime")
  const armRelease = workflowJob(production, "runtime-arm64-artifact")
  const armOwner = "uses: ./.github/workflows/arm64-runtime-build.yml"
  const armSmoke = armBuilder.indexOf("bash scripts/release/smoke-worker-image.sh")
  const armPublish = armBuilder.indexOf("bash scripts/release/publish-runtime-image.sh arm64")
  require(armBuilder.includes("runs-on: ubuntu-24.04-arm") && armBuilder.includes("platforms: linux/arm64")
    && armBuilder.includes("FINNOR_WORKER_PREBUILT_IMAGE_ID: ${{ steps.image.outputs.imageid }}")
    && armBuilder.includes("if: ${{ success() && inputs.publish }}")
    && armSmoke >= 0 && armPublish > armSmoke
    && !/environment: production|id-token: write/.test(armBuilder),
    "ARM64 publication must use the exact native image and pass the compiled owner smoke without production authority")
  require(armPr.includes(armOwner) && armPr.includes("revision: ${{ github.event.pull_request.head.sha }}")
    && armPrWorkflow.includes("contents: read") && !/packages: write|publish: true/.test(armPrWorkflow),
    "ARM64 pull request qualification must use the release builder without registry write authority")
  require(armRelease.includes(armOwner) && armRelease.includes("needs: [release-target, post-merge-certification, ec2-stage]")
    && jobCondition(armRelease) === `${certifiedFor("ec2")} && needs.ec2-stage.result == 'success'`
    && armRelease.includes("revision: ${{ github.sha }}")
    && armRelease.includes("publish: true") && armRelease.includes("packages: write")
    && !/environment: production|id-token: write/.test(armRelease),
    "release CI must publish the native ARM64 runtime only for certified main")
  const frontendArtifact = workflowJob(production, "frontend-artifact")
  const browserAuthAt = frontendArtifact.indexOf('node scripts/release/verify-production-browser-auth.mjs >> "$GITHUB_ENV"')
  const frontendBuildAt = frontendArtifact.indexOf("bash scripts/release/build-standalone-frontend.sh")
  require(frontendArtifact.includes("runs-on: ubuntu-24.04-arm")
    && jobCondition(frontendArtifact) === certified
    && frontendArtifact.includes("needs: [post-merge-certification]")
    && browserAuthAt >= 0 && frontendBuildAt > browserAuthAt
    && !/environment: production|id-token: write/.test(frontendArtifact),
    "EC2 frontend must build on the certified ARM64 runner with the verified browser authentication settings and without production credentials")
  const ec2Stage = workflowJob(production, "ec2-stage")
  const stageAuthorizationAt = ec2Stage.indexOf("production-mutation-guard.mjs issue")
  const canaryPreflightAt = ec2Stage.indexOf("node scripts/release/ec2-suppliers.mjs")
  const stageAt = ec2Stage.indexOf("scripts/release/stage-ec2-release.mjs")
  require(ec2Stage.includes("needs: [release-target, post-merge-certification, frontend-artifact]")
    && jobCondition(ec2Stage) === `${certifiedFor("ec2")} && needs.frontend-artifact.result == 'success'`
    && ec2Stage.includes("role-to-assume: ${{ vars.FINNOR_EC2_STAGE_ROLE_ARN }}")
    && /^ {4}environment: production$/m.test(ec2Stage)
    && /^ {6}FINNOR_ENVIRONMENT: production$/m.test(ec2Stage)
    && !/vercel|continue-on-error:|deploy-production\.mjs/i.test(ec2Stage)
    && ["APP_ACCESS", "AUTH_ACCESS", "PASSWORD"].every(key => ec2Stage.split("secrets.FINNOR_SUPPLIER_" + key + " }}").length === 3)
    && stageAuthorizationAt >= 0 && canaryPreflightAt > stageAuthorizationAt && stageAt > canaryPreflightAt
    && ec2Stage.includes("command_id: ${{ steps.stage.outputs.command_id }}")
    && ec2Stage.includes("web_sha256: ${{ steps.stage.outputs.web_sha256 }}")
    && ec2Stage.includes("needs.frontend-artifact.outputs.artifact_name"),
    "EC2 staging must use protected main authorization, check canary prerequisites, and consume the certified frontend archive")
  const ec2Deploy = workflowJob(production, "ec2-deploy")
  const ec2AuthorizationAt = ec2Deploy.indexOf("production-mutation-guard.mjs issue")
  const ec2PreflightAt = ec2Deploy.indexOf("activate-ec2-release.mjs --preflight-only")
  const ec2SecretAt = ec2Deploy.indexOf("--secret-id finnor/prod/migrations-database-url")
  const ec2MigrationAt = ec2Deploy.indexOf("npm run release:migrate:production -- --ec2")
  const switchAt = ec2Deploy.indexOf('scripts/release/activate-ec2-release.mjs >>')
  require(ec2Deploy.includes("needs: [release-target, post-merge-certification, runtime-arm64-artifact, ec2-stage]")
    && jobCondition(ec2Deploy) === `${normalDeployment} && ${certifiedFor("ec2")} && needs.runtime-arm64-artifact.result == 'success' && needs.ec2-stage.result == 'success'`
    && ec2Deploy.includes("role-to-assume: ${{ vars.FINNOR_EC2_ACTIVATE_ROLE_ARN }}")
    && /^ {4}environment: production$/m.test(ec2Deploy)
    && /^ {6}FINNOR_ENVIRONMENT: production$/m.test(ec2Deploy)
    && ec2AuthorizationAt >= 0 && ec2PreflightAt > ec2AuthorizationAt
    && ec2SecretAt > ec2PreflightAt && ec2MigrationAt > ec2SecretAt && switchAt > ec2MigrationAt
    && ec2Deploy.includes("role-to-assume: ${{ vars.FINNOR_EC2_STAGE_ROLE_ARN }}")
    && ec2Deploy.includes("FINNOR_PREFLIGHT_EVIDENCE=$evidence")
    && !/continue-on-error:|vercel|supplier.?canar|deploy-production\.mjs/i.test(ec2Deploy)
    && ec2Deploy.includes("${{ needs.ec2-stage.outputs.command_id }}")
    && ec2Deploy.includes("${{ needs.ec2-stage.outputs.web_sha256 }}")
    && ec2Deploy.includes("${{ needs.runtime-arm64-artifact.outputs.image_ref }}")
    && ec2Deploy.includes("${{ needs.runtime-arm64-artifact.outputs.image_id }}"),
    "Virginia activation must preflight and migrate in protected CI using the certified ARM64 runtime and no Vercel dependency")
  const deployment = workflowJob(production, "release")
  require(deployment.includes("needs: [release-target, post-merge-certification, runtime-artifact]")
    && jobCondition(deployment) === `${normalDeployment} && ${certifiedFor("legacy")} && needs.runtime-artifact.result == 'success'`
    && deployment.includes("RUNTIME_IMAGE: ${{ needs.runtime-artifact.outputs.image_ref }}")
    && deployment.includes('docker pull "$RUNTIME_IMAGE"'),
    "production authority must wait for certification and consume the verified runtime image by digest")
  const prepReceipt = workflowJob(production, "ec2-recovery-prepared")
  require(ec2Stage.includes(`FINNOR_EC2_EXISTING_ORIGIN_ONLY: ${'$'}{{ ${existingStage} }}`)
    && ec2Deploy.includes(`FINNOR_EC2_RECOVER_EXISTING_ORIGIN: ${'$'}{{ ${recoveryDispatch} }}`)
    && jobCondition(prepReceipt) === `always() && ${canonicalRef} && ${prepDispatch}`
    && prepReceipt.includes("permissions: {}")
    && !/environment:|secrets\.|continue-on-error:/.test(prepReceipt)
    && prepReceipt.includes('"$STAGE_RESULT" == success')
    && prepReceipt.includes('"$IMAGE_RESULT" == success')
    && prepReceipt.includes('"$ACTIVATE_RESULT" == skipped')
    && prepReceipt.includes('"$LEGACY_RESULT" == skipped'),
    "recovery preparation must keep protected staging and cannot count activation or legacy deploy as preparation")
  const delivery = workflowJob(production, "production-delivery")
  const productionMutationLock = `    concurrency:\n      group: ${productionConcurrencyGroup}\n      cancel-in-progress: false\n`
  require(!/^concurrency:/m.test(production) && [ec2Stage, ec2Deploy, deployment].every(job => job.includes(productionMutationLock)),
    "certification must run independently while production mutations share a non-cancelling lock")
  require(jobCondition(delivery) === `${normalDeployment} && always() && ${canonicalRef}`
    && delivery.includes("needs: [release-target, post-merge-certification, release, ec2-stage, ec2-deploy]")
    && delivery.includes("TARGET_RESULT: ${{ needs.release-target.result }}")
    && delivery.includes("CERTIFICATION_RESULT: ${{ needs.post-merge-certification.result }}")
    && delivery.includes("DEPLOY_RESULT: ${{ needs.release.result }}")
    && delivery.includes("EC2_DEPLOY_RESULT: ${{ needs.ec2-deploy.result }}"),
    "production delivery must check certification and deployment even when deployment was skipped")
  require(delivery.includes('node scripts/release/verify-observed-delivery.mjs --output "$RUNNER_TEMP/observed-delivery.json"')
    && delivery.includes("EC2_DELIVERY_READBACK: ${{ needs.ec2-deploy.outputs.delivery_readback }}")
    && delivery.includes("LEGACY_DELIVERY_READBACK: ${{ needs.release.outputs.delivery_readback }}")
    && delivery.includes("path: ${{ runner.temp }}/observed-delivery.json"),
    "production delivery must enforce and retain the receipt from independent runtime and public readbacks")
  require(!/run-p8-production-water-retirement\.mjs|release:scope5:rollout/.test(production), "software release must leave separately protected effects off")
  require(!/^  pull_request:/m.test(workflows["dealer-zero-replay.yml"] ?? ""), "Dealer Zero PR replay must be called by the stable verdict")
  for (const [file, text] of Object.entries(workflows)) {
    for (const [, ref] of text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)$/gm)) require(ref.startsWith("./.github/workflows/") || /@[0-9a-f]{40}$/i.test(ref), `${file}: mutable action ${ref}`)
  }

  // Display names explain purpose; stable protection and receipt identities remain.
  const stableNames = new Set(["required-pr-verdict", "w2-pair-verdict",
    "post-merge-certification",
    "original-owner (${{ matrix.mode }})"])
  for (const [file, text] of Object.entries(workflows)) {
    const title = text.match(/^name:\s*(.+)$/m)?.[1] ?? ""
    require(/[A-Za-z].*\s+[A-Za-z]/.test(title),
      file + ": workflow title must explain its purpose in plain language")
    const jobs = text.slice(text.indexOf("\njobs:") + 1)
    for (const [, id] of jobs.matchAll(/^  ([\w-]+):\n/gm)) {
      const name = workflowJob(text, id).match(/^    name:\s*(.+)$/m)?.[1]?.replace(/^["']|["']$/g, "") ?? ""
      require(stableNames.has(name) || /[A-Za-z].*\s+[A-Za-z]/.test(name),
        file + "/" + id + ": add a descriptive job display name")
    }
  }
  const w1Episode = workflows["w1-owning-episode.yml"] ?? ""
  require(w1Episode.includes("name: Retain a finite W1 outcome")
    && w1Episode.includes("node finnor-os/scripts/postz-w1/finite-outcome.mjs")
    && ["steps.preflight.outcome", "steps.owner.outcome", "steps.preservation.outcome", "steps.preservation.outputs.tree"]
      .every(step => w1Episode.includes(step))
    && w1Episode.includes('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"')
    && w1Episode.includes("git status --porcelain=v1 --untracked-files=all"),
    "W1 failures require a privacy-safe finite outcome with exact mode and case identities")
  const w3Episode = workflows["w3-owning-episode.yml"] ?? ""
  require(w3Episode.includes("node --max-old-space-size=3072 finnor-os/node_modules/typescript/bin/tsc -p finnor-os/scripts/postz/w3/tsconfig.json"),
    "W3 complete owner compilation requires the bounded 3 GiB heap qualified for this source graph")
  require(w3Episode.includes("name: Retain a finite W3 outcome")
    && w3Episode.includes('schema: "finnor.w3.finite-outcome.v1"')
    && w3Episode.includes("OWNER_NOT_STARTED_OR_RESULT_MISSING")
    && w3Episode.includes("terminal-summary.json")
    && w3Episode.includes("console.log(JSON.stringify(summary))")
    && !w3Episode.includes("console.log(JSON.stringify(terminal))"),
    "W3 failures require a privacy-safe finite outcome without printing retained private diagnostics")

  for (const [file, label, required] of [
    ["w1-owning-verification.yml", "W1 result - economic orchestration and recovery",
      "needs: [source-checks, native-positive, owning-regressions]"],
    ["w3-owning-verification.yml", "W3 result - fulfillment and publication",
      "needs: [fast-owner, full-positive-and-publication, cold-installed-and-mounted]"],
  ]) {
    const text = workflows[file] ?? ""
    require(text.split("\njobs:")[0].includes("codex/zw-integration-quality-20261115"),
      file + ": existing owner verification must run on the integration branch")
    const terminal = workflowJob(text, "verdict")
    require(terminal.includes(required) && terminal.includes("if: ${{ always() }}")
      && terminal.includes('Object.values(results).every(result => result === "success")'),
      file + ": all original owner and adverse checks require a fail-closed terminal result")
    require(terminal.includes(label), file + ": retain the original result identity")
  }

  for (const [file, text] of Object.entries(workflows)) {
    require(!/ci-completion\.yml|^ +pr_number: 187$|^ +completion-receipt:$/m.test(text),
      file + ": retired PR 187 reporting must not return")
  }
  require(armBuilder.includes("cache-from: type=gha,scope=finnor-worker-ARM64")
    && armBuilder.includes("cache-to: ${{ inputs.publish && github.event_name != 'pull_request' && github.ref == 'refs/heads/main' && 'type=gha,mode=max,scope=finnor-worker-ARM64' || '' }}"),
    "ARM64 cache export requires main publication")
  for (const build of [imageCheck, armBuilder]) {
    const setup = build.split(/^      - /m).find(step => step.includes("uses: docker/setup-buildx-action@"))
    require(setup?.includes("keep-state: ${{ github.event_name == 'pull_request' && runner.environment == 'github-hosted' }}")
      && !setup.includes("cleanup:"), "BuildKit state may only remain on disposable PR runners with builder cleanup")
  }
  // All dependency installs are cold. Only the four reviewed BuildKit
  // producers may publish persistent state, on the default branch.
  const exports = new Map([
    ["ci.yml", imageCheck], ["production-release.yml", runtimeArtifact],
    ["arm64-runtime-build.yml", armBuilder], ["worker-build-cache.yml", workerCache],
  ])
  require(runtimeArtifact.includes("cache-to: ${{ github.ref == 'refs/heads/main' && format('type=gha,mode=max,scope=finnor-worker-{0}', runner.arch) || '' }}"),
    "Production worker cache writes require main")
  for (const [file, workflow] of Object.entries(workflows)) {
    const writes = workflow.match(/^ +cache-to:/gm) ?? []
    require(writes.length === Number(exports.has(file)) && !/uses:\s*actions\/cache(?:\/save)?@/i.test(workflow),
      file + ": unexpected cache writer")
    for (const step of workflow.split(/^      - /m)) {
      const action = step.match(/^(?:        )?uses: (\S+)@/m)?.[1]
      if (action === "actions/setup-node") require(/^          package-manager-cache: false$/m.test(step)
        && !/^ +cache:/m.test(step), file + ": setup-node must not upload npm caches")
      if (action === "docker/setup-buildx-action") require(/^          cache-binary: false$/m.test(step), "Disable implicit buildx cache writes")
      if (action === "docker/setup-qemu-action") require(/^          cache-image: false$/m.test(step), "Disable implicit QEMU cache writes")
    }
  }
  const z0 = workflowJob(workflows["project-z0-native.yml"] ?? "", "original-owner")
  require(z0.split("\n").some(line => line.includes("name: native-lifecycle-") && line.includes("format('-{0}', matrix.mode)")),
    "Z0 lifecycle artifacts must distinguish recovery modes")

  for (const [file, prefix, verdict] of [
    ["phase-w-verification.yml", "w1-", "native-controlled-dev"],
    ["w1-owning-verification.yml", "", "verdict"],
  ]) {
    const text = workflows[file] ?? ""
    const positive = workflowJob(text, prefix + "native-positive")
    const controls = workflowJob(text, prefix + "owning-regressions")
    const terminal = workflowJob(text, verdict)
    const episode = "uses: ./.github/workflows/w1-owning-episode.yml"
    require(positive.includes(episode) && positive.split("\n").includes("      mode: native")
      && controls.includes(episode) && controls.includes("mode: ${{ matrix.mode }}")
      && controls.includes("mode: [abc, internal-read-standing, internal-pressure, internal-revocation, internal-sequential, internal-drift]")
      && controls.includes("fail-fast: false") && !/^    (?:if|continue-on-error|needs):/m.test(positive + controls)
      && terminal.includes("needs." + prefix + "native-positive.result")
      && terminal.includes("needs." + prefix + "owning-regressions.result"),
      file + ": require independent W1 native and all six adverse modes before qualification")
  }

  const w3Compile = w3Episode.split(/^      - /m).find(step => step.includes("typescript/bin/tsc"))
  require(w3Compile?.includes("if: ${{ inputs.episode == 'fast' }}") && !w3Compile.includes("continue-on-error:"),
    "W3 fast journey must own complete compilation")
  const w3Call = "uses: ./.github/workflows/w3-owning-episode.yml"
  for (const [file, text] of Object.entries(workflows)) {
    const pair = file === "phase-w-verification.yml" ? ["w3-fast-owner", "w3-native-and-publication"]
      : file === "w3-owning-verification.yml" ? ["fast-owner", "full-positive-and-publication"] : null
    require(text.split(w3Call).length - 1 === (pair ? 2 : 0), file + ": unpaired W3 episode")
    if (!pair) continue
    const fast = workflowJob(text, pair[0]), full = workflowJob(text, pair[1])
    require(fast.includes(w3Call) && fast.includes("episode: fast") && full.includes(w3Call)
      && full.split("\n").includes("    needs: " + pair[0]) && full.includes("episode: [native, publication]")
      && full.includes("episode: ${{ matrix.episode }}") && full.includes("fail-fast: false")
      && !/^    (?:if|continue-on-error):/m.test(fast + full),
      file + ": W3 native and publication require successful fast compilation")
  }

  const episode = "uses: ./.github/workflows/w2-compensation-episode.yml"
  const pairs = new Map([
    ["phase-w-verification.yml", ["w2-compensation-positive", "w2-compensation-controls"]],
    ["w2-atomic-settlement-verification.yml", ["exact", "controls"]],
    ["w123-native-verification.yml", ["workforce-compensation-positive", "workforce-compensation"]],
  ])
  for (const [file, text] of Object.entries(workflows)) {
    const calls = text.split(episode).length - 1
    require(calls === (pairs.has(file) ? 2 : 0), file + ": unpaired W2 comparison")
  }
  for (const [file, [first, rest]] of pairs) {
    const text = workflows[file] ?? ""
    const exact = workflowJob(text, first), controls = workflowJob(text, rest)
    require(exact.includes(episode) && exact.includes("episode: after-exact")
      && controls.includes(episode) && controls.includes("episode: ${{ matrix.episode }}")
      && controls.split("\n").includes("    needs: " + first) && controls.includes("fail-fast: false")
      && !/^    (?:if|continue-on-error):/m.test(controls) && !/^    continue-on-error:/m.test(exact)
      && ["before-exact", "after-wrong-amount", "after-wrong-payee", "after-wrong-receipt"].every(name => controls.includes(name)),
      file + ": W2 controls require the same run's successful exact comparison")
  }
  const w2 = workflowJob(workflows["w2-compensation-episode.yml"] ?? "", "run")
  const steps = w2.split(/^      - /m)
  for (const command of ["tsconfig.native.json", "verify-reader-policy-plans.mts", "verify-workforce-completion.mjs"]) {
    require(steps.some(step => step.includes(command) && step.includes("if: ${{ inputs.episode == 'after-exact' }}")
      && !step.includes("continue-on-error:")), "W2 positive run must require " + command)
  }
  require(steps.some(step => step.includes("run-compensation-pair.py --episode") && !/^        (?:if|continue-on-error):/m.test(step)),
    "W2 must execute the original comparison in every episode")

  return { workflows: Object.keys(workflows).sort(), failures }
}
