# Incremental release certification: cost and deployment evidence

The 1/100 total-runner-CPU target remains unverified. The retained data separates actual hosted job wall time, locally measured process CPU, and trusted release certification. A fast partial check is not sufficient evidence for the target.

## Source and measurement basis

The inspected production workflow is `parammm390/finnor-ai`, the repository whose README identifies the product as FINNOR/Centropy. The clean local build baseline is `e85a17d4f682bc63976907057e4c1f566996ce3e`, tree `b6cbd68930b8ced70d417e07dd97aca09da3d8ae`. Local builds use Linux x64, Node 22.22.3 and npm 10.9.8. The npm version was read from the actual hosted source-check and worker-image logs. Production EC2 packages require Linux ARM64; local x64 results cannot qualify that architecture.

The local baseline is a separate clean Git worktree. Locked dependency installs are actual `npm ci` executions, with a new dedicated package cache for the pinned cold attempt. Previous node_modules directories are not used as a scored install. Failed attempts remain in the ledger. The earlier npm 11.19.1 setup attempt has a different runner profile and is not a comparable pinned measurement.

## Actual repeated work

[Historical PR run 47437595912](https://github.com/parammm390/finnor-ai/actions/runs/47437595912), head `94b333c3fd24b38684ce275cfd0a7a408242813a`, supplies the retained observation in [hosted-check-audit.json](evidence/incremental-certification/hosted-check-audit.json). This successful pull-request run exercised shared production prerequisites; it was not a merged-release certification, and its OSV job was skipped. It contains 27 explicit successful locked-dependency install steps taking 478 cumulative step-wall seconds. There is also a locked backend install inside the Docker build and installs inside the production artifact builder; those are not silently counted as zero. The sum of successful job durations is 6,479 seconds. These are elapsed job/step measurements, **not runner CPU seconds**.

| Actual job or step | Observed wall seconds | Repetition visible in shared workflow owners |
| --- | ---: | --- |
| Source consistency job | 244 | Both root and backend locked graphs, generated inventories, backend/root types |
| Source root dependency install | 13 | 590 packages; frontend jobs install the root graph again |
| Source backend dependency install | 23 | 439 packages; shards, native checks, readiness and image work install it again |
| Three backend test jobs | 323 / 453 / 573 | Each owns a separate database and repeats its backend install |
| Build locked Z4 proof binaries | 112 | Exact native producer is rebuilt for the requested source identity |
| Production artifact job | 251 | Frontend, API, supplier canary app/auth builds and emitted API custody checks |
| Frontend job | 222 | Both locked graphs, unit/browser checks, another standalone frontend build |
| Cached worker-image job | 2,281 | Cache retrieval, backend install, image build and installed runtime smoke |
| Worker image build | 1,598 | Docker performs another 439-package backend install (34 seconds in its log) |
| Installed worker image smoke | 456 | Four compute classes and the existing installed owner checks |

The image job restored 249,782,262 bytes of npm cache and then executed its 22-second backend install. Cache availability does not make installs or transfer free. The artifact builder log records frontend, API, emitted-native-custody, supplier-canary-app and supplier-canary-auth stages. Raw hosted CPU counters were not emitted by these jobs, so no CPU speedup is derived from their timestamps.

The changed production EC2 graph has at least **28 reachable explicit `npm ci` invocations**: source 2; owner 2; Z1–Z3 6; Z4 2; backend shards 3; S4 1; P7 2; correctness 2; readiness 3; frontend tests 2; frontend packaging 2; ARM runtime 1. Installs invoked inside the production artifact builder's Vercel install commands are additional. This is a static count of the full success path, distinct from the 27 observed successful steps in the historical run above.

The existing PR classifier and the merged-release workflow have different scopes. Running the actual `classifyPullRequestFiles` function gives:

| Isolated edit | PR selection | Merged-release work in the inspected workflow |
| --- | --- | --- |
| `src/components/marketing/PrivateEquityPublicPage.tsx` | Root checks | Source, backend, frontend, security, readiness, fresh certification and packaging |
| `finnor-os/apps/worker/src/handlers/release-probe.ts` | Backend checks | The same complete merged-release graph |
| `finnor-os/packages/shared-types/src/index.ts` | Backend and root checks | The same complete merged-release graph |
| Z4 `rust-toolchain.toml` | Backend and dependency security checks | The same complete merged-release graph |

This table records inspected workflow reachability, not four completed production measurements. In `production-release.yml`, the source, backend, root, security and readiness calls do not use the PR path classifier. Each feeds `post-merge-certification`. The standalone frontend is then built again on ARM64, and the ARM64 API/worker image is built and smoked separately. The legacy image path already disables the duplicate backend image job with `run_worker_image: false`.

There is a real cross-component dependency: `finnor-os/apps/api/next.config.mjs` traces selected frontend canvas sources, `WorldWorkRecord.tsx`, proxy routes, root configuration and locks into native/API source custody. Some native source stamps bind UI inputs. Therefore a general "web-only" prefix is not proof that API, worker or native evidence remains valid. Unknown closures require execution.

## Current merged-release blocker

[Merged-main release run 47444010969](https://github.com/parammm390/finnor-ai/actions/runs/47444010969), at the baseline SHA, failed in `Check production deployment configuration`. Its log identifies these unset repository Actions variables:

- `FINNOR_EC2_STAGE_ROLE_ARN`
- `FINNOR_EC2_ACTIVATE_ROLE_ARN`
- `FINNOR_EC2_STAGE_ACCOUNT`
- `FINNOR_EC2_STAGE_INSTANCE`
- `FINNOR_EC2_STAGE_BUCKET`
- `FINNOR_EC2_STAGE_DOCUMENT_VERSION`
- `FINNOR_EC2_ACTIVATE_DOCUMENT_VERSION`

Source certification and certified packaging were skipped in that run. No production configuration or deployment was changed for this experiment.

## Cost instrumentation

`scripts/release/certification-benchmark.mjs` provides `run`, `note`, `runner-start`, `runner-finish`, `verify-packaging` and `summarize`.

`run` records POSIX child user and system CPU, Python meter CPU, Node wrapper CPU, elapsed time, peak child RSS, source commit/tree, runner profile, actual architecture, and command identity. It executes the provided argv without an interpolating shell. Nonzero exits and timeouts are retained. It does not label CPU consumed by an external Docker daemon, remote builder, service or GitHub action as measured child CPU.

An exclusive Linux cgroup v2 interval is required for a total-runner-CPU result. Use runner hooks or an equivalent exclusive runner boundary to sample before setup/checkout and after post-actions/cache upload. The cgroup must include the runner, its Docker daemon/build processes, databases and other services. `runner-start` requires explicit `--exclusive-runner --services-in-scope` declarations; a shared cgroup is not a valid experiment. `runner-finish` rejects a changed cgroup identity, reboot or reset counter. This local environment does not expose the required cgroup counters.

All of checkout, toolchain installation, dependency installs, cache transfer, build, checks, security, readiness, assembly and verification must be accounted. A genuinely unused phase can be an explained `note --status not-applicable`; a skipped required check cannot. Invoke `verify-packaging` on both the actual frontend archive and runtime image. It calls the release owner's `verify-package` with SHA, certificate, seal, architecture, actual output and `--require-github-context`; hashing a receipt filename is insufficient.

For example, after actual artifact production in a trusted workflow:

```bash
node scripts/release/certification-benchmark.mjs verify-packaging \
  --ledger "$RUNNER_TEMP/cost.jsonl" --revision "$GITHUB_SHA" \
  --scenario warm-incremental --change web --label verify-frontend \
  --runner-profile ubuntu-24.04-arm-node22.22.3 \
  --certificate "$RUNNER_TEMP/certificate.json" \
  --package-seal "$RUNNER_TEMP/frontend-seal.json" \
  --kind frontend --architecture linux-arm64 --artifact "$RUNNER_TEMP/frontend.tar.gz"
```

Summaries keep process CPU separate from runner CPU and explain missing coverage. They compute the 0.01 ratio only when a clean full and warm incremental run have the same commit, tree, change case, runner profile and frontend/runtime target architecture sets, complete runner accounting, and successful actual package verification. They reject overlapping intervals on one runner, intervals reporting less CPU than their covered commands, and inconsistent trees within one exact-SHA case. Failure/timeout costs remain in the denominator. The `cold-full` and `warm-full` labels in an incomplete ledger describe intended cases, not assertions that a full release completed.

## Measured cold and warm local build subset

[local-build-cost-comparison.json](evidence/incremental-certification/local-build-cost-comparison.json) gives the exact ledger record IDs behind this single matched pair. [local-cost-summary.json](evidence/incremental-certification/local-cost-summary.json) retains the failed attempts and marks every case incomplete. Both builds used the same clean baseline commit and pinned toolchain profile. The warm case reused the populated npm cache and existing build caches, while performing actual locked installs and the production builds again.

| Matched phase | Cold process CPU s | Warm process CPU s | Cold elapsed s | Warm elapsed s |
| --- | ---: | ---: | ---: | ---: |
| Root locked install | 32.394 | 38.654 | 26.614 | 31.163 |
| Backend locked install | 34.555 | 44.780 | 30.875 | 29.520 |
| Standalone frontend build | 127.369 | 33.528 | 45.874 | 21.919 |
| API source stamps | 2.641 | 1.560 | 1.767 | 0.920 |
| API production build | 433.194 | 536.696 | 288.405 | 386.517 |
| Clean frontend archive | 4.344 | 5.509 | 3.989 | 5.211 |
| Archive SHA/build-ID verification | 1.193 | 0.990 | 0.917 | 0.869 |
| **Matched subset total** | **635.689** | **661.717** | **398.440** | **476.119** |

The warm subset consumed **1.04095 times** the cold subset's process CPU, about **4.1% more** in this single observation. The frontend build became cheaper; the API and install work outweighed that saving. The API's `next.config.mjs` explicitly uses an in-memory production server Webpack cache, so a subsequent build still recompiles it. This is a local full-build subset comparison, not a measured warm incremental certification result or an estimate of total runner CPU.

Additional costs remain explicit:

| Additional measured work | Process CPU s | Treatment |
| --- | ---: | --- |
| Cold setup, recovery and superseded attempts | 83.297 | Includes 72.150 seconds of failed commands and the superseded post-serve archive/verification |
| Warm local cache archive and restore | 24.148 | A real 434,596,413-byte local cache archive/restore; hosted upload/download is unmeasured |
| Earlier npm 11 setup | 31.364 | Different toolchain profile; excluded from the matched pair |
| All disposable readback attempts and incomplete-receipt rejection | 117.291 | Includes both intermediate PASS receipts, the failed startup, and the final verified-copy run |
| Removal of the six owned runtime cache files | 0.203 | Separate artifact-recovery operation |

All pinned cold baseline attempts total **718.986 process CPU seconds**; all pinned warm baseline attempts total **685.865 seconds**. Those totals contain different additional work and must not be presented as a qualified speedup. Packaging here is a frontend archive with observed SHA256 and build ID, without a trusted package seal or ARM64 runtime image. The full runner ratio and `targetMet` remain `null`.

The canonical frontend file-content/mode digest is `0c1a785667bd1aef903d932dd4a36cbe235c0371ca135690577a02b280750eb8` for both the pre-serve cold output and the warm output: 2,443 files. Their archive SHA256 values differ; tar metadata is part of archive byte identity. A new release proof must bind the actual selected archive, even when component file content is unchanged. The first local server run wrote six route-cache files into its serving directory. Those exact owned files were removed, the original canonical content digest was restored and verified, and a clean cold archive was produced. The matched table uses the corrected archive/verification; the original operations remain additional attempts. The disposable helper now serves a verified copy and checks the source frontend and API digests after child shutdown.

## Local evidence and reproducibility

[local-cost-ledger.jsonl](evidence/incremental-certification/local-cost-ledger.jsonl) retains every measured attempt. The first frontend build exposed a sparse checkout: the tracked Satoshi font files had not been materialized. The complete source tree was then materialized, the failed generated output removed, and the original standalone builder rerun. This cost remains visible. The first API build reached the `tsx` CLI, whose Unix IPC socket is unavailable in this environment. The same source-stamp programs can run through the supported `node --import tsx` loader before the same Next production build; that environmental difference is explicit.

`scripts/release/certification-disposable.mjs` requires clean exact-SHA source, an existing standalone frontend and a compiled API with matching Next build IDs. It creates its own loopback PostgreSQL database, applies the actual migration chain, and uses the repository's existing disposable extension seam. It starts a verified copy of the built frontend and the compiled API on loopback, reads both `/api/release` endpoints and the website, and checks the original `createWorker()` registry and `release_probe` handler through the real REALTIME queue. The worker executes original TypeScript through `node --import tsx`; this is not a packaged container-worker test. A separate SQL connection reads the completed job and delivery attempt. A second probe carrying the wrong SHA must be refused. No external authentication or provider action is required. The receipt separately records local deployment, cleanup and absence of certified-release authority.

The [completed disposable readback](evidence/incremental-certification/disposable-readback.json) is **PASS** for the exact baseline SHA `e85a17d4f682bc63976907057e4c1f566996ce3e`, not a deployment of the later incremental-certification feature candidate. Both built release endpoints returned HTTP 200 with that SHA and `finnor-e85a17d4f682`; `/centropy` returned HTTP 200. The original REALTIME queue completed the matching `release_probe` once, and an independent SQL read observed the completed delivery attempt. The same handler rejected a probe for forty zeroes; it remained queued for retry after its failed first attempt. The receipt binds the frontend and API output trees and both dependency locks. All child services and the database stopped, and the owned temporary cluster was removed. The source artifacts' digests were then checked again, after shutdown, and remained unchanged. This final run, including staging-copy verification and cleanup, consumed **33.853 measured process CPU seconds** over **24.523 elapsed seconds**. It is explicitly `certifiedRelease: false` and `providerDeploymentProof: false`.

The [initial PASS receipt](evidence/incremental-certification/disposable-readback-initial-pass.json) and [first copy-based PASS receipt](evidence/incremental-certification/disposable-readback-copy-initial-pass.json) remain separately available. Only the final receipt has all post-stop artifact and cleanup flags needed to qualify the local readback. Following that completed run, code review tightened the finalization guard: PASS is assigned only after cleanup and identity checks, and `beforeExit` requires the completed timestamp and every cleanup/identity flag. This small final guard change was syntax checked and linted; the positive run already demonstrated each required completion flag, and no duplicate service run was performed solely for moving that assignment.

The first local database start failed because this environment disallows Unix sockets. The embedded database package's exit hook then returned zero before the initial FAIL receipt could finalize. That [incomplete receipt](evidence/incremental-certification/disposable-readback-incomplete.json) and 2.093-CPU-second attempt remain retained, never accepted as a successful deployment. An explicit receipt verification also rejected it with a nonzero exit, retained in the ledger. The helper now disables PostgreSQL Unix sockets, uses loopback TCP, records progress, preserves a nonzero incomplete verdict, and handles cleanup when a failed child has already exited. A process exit code alone is not a deployment receipt.

The local build/readback and partial cost results do not replace the remaining ARM64 packaging, full cold/warm workflow, freshness-bound security/readiness and trusted certification measurements. The report must retain that distinction until those runs complete.
