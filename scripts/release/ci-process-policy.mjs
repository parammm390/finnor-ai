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
  const required = ["workspace", "types", "inventory", "drift", ...(backend ? ["shards", "backend"] : []), ...(root ? ["lint"] : [])]
  return required.filter(name => outcomes[name] !== "success")
}

export function workflowJob(text, name) {
  return text.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|(?![\\s\\S]))`, "m"))?.[1] ?? ""
}

export function verifyCiProcess(root) {
  const directory = join(root, ".github/workflows")
  const workflows = Object.fromEntries(readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).map(name => [name, readFileSync(join(directory, name), "utf8")]))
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
  const projectZ = workflowJob(ci, "project-z-public")
  const projectZ4 = workflowJob(ci, "project-z-public-z4")
  const projectZAssets = workflowJob(ci, "project-z-native-assets")
  const projectZOwner = workflowJob(ci, "project-z-owner-smoke")
  const imageCheck = workflowJob(ci, "worker-image")
  const workerCacheWorkflow = workflows["worker-build-cache.yml"] ?? ""
  const workerCache = workflowJob(workerCacheWorkflow, "warm-worker-cache")
  require(/cache-from: \|\n {12}type=gha,scope=finnor-worker-\$\{\{ runner\.arch \}\}\n {12}type=gha,scope=finnor-worker-r2-\$\{\{ runner\.arch \}\}/.test(imageCheck)
    && imageCheck.includes("cache-to: ${{ github.event_name != 'pull_request' && format('type=gha,mode=max,scope=finnor-worker-{0}', runner.arch) || '' }}"),
    "the worker smoke must read shared build caches without exporting a cache on pull requests")
  require(/^  push:\n    branches: \[main\]\n    paths:\n      - \.github\/workflows\/worker-build-cache\.yml\n      - \.dockerignore\n      - finnor-os\/Dockerfile\.worker\n      - finnor-os\/scripts\/r2\/build-native\.py$/m.test(workerCacheWorkflow)
    && workerCache.includes("if: ${{ github.ref == 'refs/heads/main' }}")
    && workerCache.includes("runs-on: ubuntu-latest") && imageCheck.includes("runs-on: ubuntu-latest")
    && workerCache.includes("target: r2-scientific-build") && workerCache.includes("outputs: type=cacheonly")
    && workerCache.includes("cache-to: type=gha,mode=max,scope=finnor-worker-r2-${{ runner.arch }}"),
    "main must warm the shared native worker cache without waiting on release or publishing an image")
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
  const verdict = workflowJob(pr, "verdict")
  require(verdict.includes("always()") && /needs: \[classify, source, backend, root, security, replay, readiness\]/.test(verdict), "stable PR verdict must consume every applicable result, even after failure")
  require(workflowJob(pr, "readiness").includes("uses: ./.github/workflows/release-readiness.yml"), "production readiness must be rehearsed before merge")
  const readiness = workflows["release-readiness.yml"] ?? ""
  require(readiness.includes("release:scope4-digital-twin") && readiness.includes("release:scope5-epistemic-impact") && readiness.includes("rehearse-historical-upgrade.ts"), "shared readiness must retain both certifications and historical upgrades")
  const readinessWrapper = workflowJob(production, "readiness-release-gate")
  require(readinessWrapper.includes("uses: ./.github/workflows/release-readiness.yml") && readinessWrapper.includes("canonical_source: true") && !/^\s+gate:/m.test(readinessWrapper), "production must call the entire shared readiness path once for canonical main")
  const certificates = workflowJob(readiness, "phase5-readiness")
  require(certificates.includes("certification: [scope4, scope5]") && certificates.includes("fail-fast: false") && certificates.includes("${{ matrix.certification }}"), "independent readiness certifications must run in two complete, isolated matrix jobs")
  const sourceWorkflow = workflows["source-checks.yml"] ?? ""
  require(workflowJob(sourceWorkflow, "validate").includes('incremental-certification.mjs plan --sha "$GITHUB_SHA"')
    && workflowJob(sourceWorkflow, "governance").includes("node --test scripts/release/incremental-certification.test.mjs")
    && workflowJob(sourceWorkflow, "governance").includes("node --test scripts/release/certification-benchmark.test.mjs")
    && workflowJob(sourceWorkflow, "governance").includes("python3 -B finnor-os/scripts/project-z/z4/test_ci_native.py"),
    "source checks must resolve exact-source closures and exercise evidence rejection controls")
  for (const name of ["source", "governance"]) {
    require(/needs: validate\b/.test(workflowJob(sourceWorkflow, name)), `${name}: workflow validation must precede parallel source/governance work`)
  }
  require(workflowJob(sourceWorkflow, "governance").includes("npm run test:release") && !workflowJob(sourceWorkflow, "source").includes("npm run test:release"), "governance fixtures must run once in parallel with source checks")
  const source = workflowJob(sourceWorkflow, "source")
  require(source.includes('incremental-certification.mjs run-check --component workspace-contract --sha "$GITHUB_SHA"')
    && source.includes("name: component-workspace-contract-${{ github.run_id }}-${{ github.run_attempt }}")
    && source.includes("if-no-files-found: error")
    && sourceWorkflow.includes("value: ${{ jobs.source.outputs.workspace_evidence_artifact }}"),
    "the reusable workspace check must retain its verified output and exact-source inclusion")
  require(source.includes('import { sourceCheckFailures } from "./scripts/release/ci-process-policy.mjs"') && source.includes("const failures = sourceCheckFailures(") && source.includes("id: aggregate") && source.includes("if: ${{ always() }}"), "independent source diagnostics must end in a fail-closed aggregate")
  require(source.includes("npm run build:inputs:check || status=1"), "source gate must verify generated build stamps and replay custody before image work")
  for (const name of ["shards", "workspace", "backend", "types", "inventory", "lint", "drift"]) {
    require(source.includes(`id: ${name}`) && source.includes(`steps.${name}.outcome`), `source aggregate must consume ${name} outcome`)
  }
  require(/name: required-pr-verdict\b/.test(verdict), "protected main requires the unchanged required-pr-verdict name")
  const tests = workflowJob(ci, "test")
  require(tests.includes("shard: [1, 2, 3]") && tests.includes("--shard=${{ matrix.shard }}/3") && tests.includes("fail-fast: false"), "backend must execute all three independent test shards")
  require(tests.includes("services:") && tests.includes("postgres:") && tests.includes("redis:"), "each backend shard must own its disposable database and Redis")
  require(!tests.includes("release:pe-p7-workforce-learning") && workflowJob(ci, "phase7").includes("release:pe-p7-workforce-learning"), "P7 certification must run once, outside the shard matrix")
  const certification = workflowJob(production, "post-merge-certification")
  const certificationNeeds = certification.match(/needs:\s*\[([^\]]+)\]/)?.[1].split(",").map(value => value.trim()) ?? []
  for (const name of ["source-release-gate", "backend-release-gate", "security-release-gate", "root-release-gate", "readiness-release-gate"]) {
    require(certificationNeeds.includes(name) && certification.includes(`needs.${name}.result`), `production certification must require ${name}`)
  }
  const certifyAt = certification.indexOf('test "$SELECTED_SOURCE_SHA" = "$GITHUB_SHA"')
  const assembleAt = certification.indexOf('incremental-certification.mjs assemble --sha "$GITHUB_SHA" --needs-json "$NEEDS_JSON"')
  require(certification.includes("ref: ${{ github.sha }}")
    && certification.includes("NEEDS_JSON: ${{ toJSON(needs) }}")
    && certification.includes("name: ${{ needs.source-release-gate.outputs.workspace_evidence_artifact }}")
    && certification.includes('--components-dir "$RUNNER_TEMP/certification-components"')
    && certifyAt >= 0 && assembleAt > certifyAt
    && certification.includes("name: release-certification-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}")
    && certification.includes("if-no-files-found: error")
    && !certification.includes("continue-on-error: true"),
    "post-merge certification must assemble and retain a fresh exact-SHA certificate after all original gates pass")
  for (const name of ["security-release-gate", "readiness-release-gate"]) {
    const gate = workflowJob(production, name)
    require(!/^ {4}if:/m.test(gate), `${name}: freshness-bound release checks cannot be skipped by a component cache`)
  }
  require(/cancel-in-progress: false/.test(production) && !/cancel-in-progress: true/.test(production), "production mutations must not be cancelled by a newer push")
  // A skipped optional ancestor otherwise makes Actions skip a certified release.
  const certified = "!cancelled() && needs.post-merge-certification.result == 'success'"
  const certifiedFor = target => `!cancelled() && needs.release-target.outputs.target == '${target}' && needs.post-merge-certification.result == 'success'`
  const jobCondition = job => job.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1]
  const target = workflowJob(production, "release-target")
  const canonicalRef = "github.ref == 'refs/heads/main'"
  require(/^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n\n/m.test(production),
    "production release must trigger on main pushes and allow manual dispatch without inputs")
  require(target.includes("permissions: {}") && !/environment:|secrets\./.test(target)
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
  require(ec2Stage.includes("needs: [release-target, post-merge-certification, frontend-artifact]")
    && jobCondition(ec2Stage) === `${certifiedFor("ec2")} && needs.frontend-artifact.result == 'success'`
    && ec2Stage.includes("role-to-assume: ${{ vars.FINNOR_EC2_STAGE_ROLE_ARN }}")
    && /^ {4}environment: production$/m.test(ec2Stage)
    && /^ {6}FINNOR_ENVIRONMENT: production$/m.test(ec2Stage)
    && ec2Stage.includes("production-mutation-guard.mjs issue")
    && ec2Stage.includes("scripts/release/stage-ec2-release.mjs")
    && ec2Stage.includes("command_id: ${{ steps.stage.outputs.command_id }}")
    && ec2Stage.includes("web_sha256: ${{ steps.stage.outputs.web_sha256 }}")
    && ec2Stage.includes("needs.frontend-artifact.outputs.artifact_name"),
    "EC2 staging must use protected main authorization and the certified frontend archive")
  const ec2Deploy = workflowJob(production, "ec2-deploy")
  const canaryPlanAt = ec2Deploy.indexOf("node scripts/release/verify-supplier-canary-team.mjs")
  const canaryPrepareAt = ec2Deploy.indexOf('node scripts/release/deploy-production.mjs "$component" --prepare-only')
  const canaryPublishAt = ec2Deploy.indexOf('node scripts/release/deploy-production.mjs "$component" --deploy-only')
  const canaryVerifyAt = ec2Deploy.indexOf("verify-supplier-canary-release.mjs")
  const ec2PreflightAt = ec2Deploy.indexOf("activate-ec2-release.mjs --preflight-only")
  const ec2SecretAt = ec2Deploy.indexOf("--secret-id finnor/prod/migrations-database-url")
  const ec2MigrationAt = ec2Deploy.indexOf("npm run release:migrate:production -- --ec2")
  const switchAt = ec2Deploy.indexOf('scripts/release/activate-ec2-release.mjs >>')
  require(ec2Deploy.includes("needs: [release-target, post-merge-certification, runtime-arm64-artifact, ec2-stage]")
    && jobCondition(ec2Deploy) === `${certifiedFor("ec2")} && needs.runtime-arm64-artifact.result == 'success' && needs.ec2-stage.result == 'success'`
    && ec2Deploy.includes("role-to-assume: ${{ vars.FINNOR_EC2_ACTIVATE_ROLE_ARN }}")
    && /^ {4}environment: production$/m.test(ec2Deploy)
    && /^ {6}FINNOR_ENVIRONMENT: production$/m.test(ec2Deploy)
    && ec2Deploy.includes("production-mutation-guard.mjs issue")
    && ec2Deploy.includes("for component in supplierCanaryApp supplierCanaryAuth")
    && canaryVerifyAt >= 0 && canaryPlanAt > canaryVerifyAt && canaryPrepareAt > canaryPlanAt
    && canaryPublishAt > canaryPrepareAt && ec2PreflightAt > canaryPublishAt
    && ec2SecretAt > ec2PreflightAt && ec2MigrationAt > ec2SecretAt && switchAt > ec2MigrationAt
    && ec2Deploy.includes("role-to-assume: ${{ vars.FINNOR_EC2_STAGE_ROLE_ARN }}")
    && ec2Deploy.includes("FINNOR_PREFLIGHT_EVIDENCE=$evidence")
    && !ec2Deploy.includes("continue-on-error:")
    && ec2Deploy.includes('verify_canary "$component" "$url"')
    && ec2Deploy.includes('verify_canary "$component" "$alias"')
    && ec2Deploy.includes("${{ needs.ec2-stage.outputs.command_id }}")
    && ec2Deploy.includes("${{ needs.ec2-stage.outputs.web_sha256 }}")
    && ec2Deploy.includes("FINNOR_RUNTIME_IMAGE_REF: ${{ needs.runtime-arm64-artifact.outputs.image_ref }}")
    && ec2Deploy.includes("FINNOR_RUNTIME_IMAGE_ID: ${{ needs.runtime-arm64-artifact.outputs.image_id }}"),
    "Virginia activation must consume the verified stage command and exact certified ARM64 runtime, preflight, and migrate in protected CI")
  const deployment = workflowJob(production, "release")
  require(deployment.includes("needs: [release-target, post-merge-certification, runtime-artifact]")
    && jobCondition(deployment) === `${certifiedFor("legacy")} && needs.runtime-artifact.result == 'success'`
    && deployment.includes("RUNTIME_IMAGE: ${{ needs.runtime-artifact.outputs.image_ref }}")
    && deployment.includes('docker pull "$RUNTIME_IMAGE"'),
    "production authority must wait for certification and consume the verified runtime image by digest")
  const delivery = workflowJob(production, "production-delivery")
  require(jobCondition(delivery) === `always() && ${canonicalRef}`
    && delivery.includes("needs: [release-target, post-merge-certification, release, ec2-stage, ec2-deploy]")
    && delivery.includes("TARGET_RESULT: ${{ needs.release-target.result }}")
    && delivery.includes("CERTIFICATION_RESULT: ${{ needs.post-merge-certification.result }}")
    && delivery.includes("DEPLOY_RESULT: ${{ needs.release.result }}")
    && delivery.includes("EC2_DEPLOY_RESULT: ${{ needs.ec2-deploy.result }}"),
    "production delivery must check certification and deployment even when deployment was skipped")
  require(delivery.includes('read("/api/release")') && delivery.includes('read("/api/centropy/health")'),
    "production delivery must read back the public frontend and proxied API")
  const commandLine = (job, command) => job.split("\n").find(line => line.includes(`incremental-certification.mjs ${command} `)) ?? ""
  for (const [name, job, build, architecture] of [
    ["frontend package", frontendArtifact, "bash scripts/release/build-standalone-frontend.sh", "linux-arm64"],
    ["runtime package", runtimeArtifact, "bash scripts/release/smoke-worker-image.sh", "linux-x64"],
    ["ARM64 runtime package", armBuilder, "bash scripts/release/smoke-worker-image.sh", "linux-arm64"],
  ]) {
    const verification = commandLine(job, "verify-certificate"), binding = commandLine(job, "bind-package")
    require(verification.includes("--require-github-context") && binding.includes("--require-github-context")
      && binding.includes(`--architecture ${architecture}`)
      && job.indexOf(verification) < job.indexOf(build) && job.indexOf(binding) > job.indexOf(build),
      `${name}: verify the current run's certificate before building and seal the exact output afterward`)
  }
  for (const [name, job, architecture] of [
    ["EC2 staging", ec2Stage, "linux-arm64"], ["EC2 activation", ec2Deploy, "linux-arm64"], ["legacy release", deployment, "linux-x64"],
  ]) {
    const verification = commandLine(job, "verify-package")
    require(verification.includes("--require-github-context") && verification.includes(`--architecture ${architecture}`)
      && job.includes("name: ${{ needs.post-merge-certification.outputs.certificate_artifact }}")
      && job.indexOf(verification) < job.indexOf("production-mutation-guard.mjs issue"),
      `${name}: verify the precise package seal before obtaining deployment authority`)
  }
  require(armRelease.includes("certification_artifact: ${{ needs.post-merge-certification.outputs.certificate_artifact }}")
    && armBuilder.includes('test "$CERTIFICATION_ARTIFACT" = "release-certification-$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"')
    && ec2Deploy.includes("name: ${{ needs.runtime-arm64-artifact.outputs.certification_artifact }}")
    && deployment.includes("name: ${{ needs.runtime-artifact.outputs.certification_artifact }}"),
    "published runtime packages and deployment must share the current exact-SHA certificate custody")
  require(!/run-p8-production-water-retirement\.mjs|release:scope5:rollout/.test(production), "software release must leave separately protected effects off")
  require(!/^  pull_request:/m.test(workflows["dealer-zero-replay.yml"] ?? ""), "Dealer Zero PR replay must be called by the stable verdict")
  for (const [file, text] of Object.entries(workflows)) {
    for (const [, ref] of text.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)$/gm)) require(ref.startsWith("./.github/workflows/") || /@[0-9a-f]{40}$/i.test(ref), `${file}: mutable action ${ref}`)
  }

  // Display names explain purpose; stable protection and receipt identities remain.
  const stableNames = new Set(["required-pr-verdict", "w2-pair-verdict",
    "notify-ci-completion", "post-merge-certification",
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
    && w1Episode.includes('schema: "finnor.w1.finite-outcome.v1"')
    && w1Episode.includes("OWNER_NOT_STARTED_OR_RECEIPT_MISSING")
    && w1Episode.includes("terminal-summary.json")
    && w1Episode.includes("console.log(JSON.stringify(summary))"),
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
    const report = workflowJob(text, "completion-receipt")
    require(report.includes("needs: verdict")
      && report.includes("uses: ./.github/workflows/ci-completion.yml")
      && report.includes('gate: "' + label + '"')
      && report.includes("result: ${{ needs.verdict.result }}"),
      file + ": completed results must use the existing source-bound receipt")
    require((workflows["ci-completion.yml"] ?? "").includes('"' + label + '"'),
      file + ": reporter must accept the declared result identity")
  }

  return { workflows: Object.keys(workflows).sort(), failures }
}
