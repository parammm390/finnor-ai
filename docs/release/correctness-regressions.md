# Correctness regression commands

Select the row whose observed result would change if the reported defect returned. If an existing driver already exercises that failure, reuse its result or rerun it at the affected revision. The five groups below cover different failures. Each driver writes inputs, observed results, source identity or qualification limits, and a rerun command to its output folder. Use fresh evidence folders outside the repository. The prior architecture reports describe the pre-repair source; they are retained historical evidence.

| Issue | Command | Verification scope |
|---|---|---|
| Concurrent private session memory | From `finnor-os`: `npm run verify:memory -- --out <directory>` | Real disposable Redis; concurrent shared-client and eight-process appends, principal isolation, exact JSON values, cap, deduplication, TTL and corrupt-data refusal. Requires loopback `REDIS_URL` and `FINNOR_TEST_REDIS_DISPOSABLE=1`. |
| Named operation delivery | From root: `node scripts/audits/verify-capability-proxy.mjs --out <existing-directory>` | Real proxy, matcher and installed NextRequest over loopback; every actual named operation, unknown-operation denial, no-caller denial and current generated catalogue. Upstream business results are fixtures. |
| Browser OAuth transport | From `finnor-os`: `npm run verify:oauth-proxy -- --out <directory>` | Chromium, real Google start/callback owner, one-time PostgreSQL state and connection rows; explicit local auth, provider and secret-store adapters. Includes missing/tampered/foreign/replayed state and redirect refusal. No real OAuth consent or cloud effect. |
| Nested lease renewal | From `finnor-os`: `npm run verify:job-heartbeats -- --out <directory>` | Actual job queue, compute permits, real elapsed lease periods, serial renewals, retirement, expiry and successor fencing in disposable PostgreSQL. |
| On-demand HEAVY worker | From `finnor-os`: `node --import=tsx scripts/audits/verify-heavy-worker-drain.mts --out <directory>` | The regular worker command with `--drain-heavy` runs the registered retention handler under the restricted worker role. Covers empty exit, class and due-time isolation, bounded admission, process death inside the handler and durable recovery. |
| Installed on-demand HEAVY worker | From `finnor-os`: `node scripts/release/build-bounded-worker.mjs` followed by `node --import=tsx scripts/audits/verify-heavy-worker-drain.mts --compiled --out <directory>` | Runs the same replay through the image's `node apps/worker/dist/bounded-runtime/worker.js --drain-heavy` entry. Verifies that ownership expiration during module loading prevents handler dispatch. |
| Scheduled-tool correctness | From `finnor-os`: `npm run verify:tenant-probe -- --out <directory>` and `npm run verify:planner-eval -- --out <directory>`; from root: `node scripts/audits/verify-k6-probe.mjs --k6 <executable> --out <directory>` | Actual native tenant routes and CLI; complete 41-case planner/compiler run with local provider adapter and deliberately bad proposals; actual k6 runtime with positive and negative protocol controls. These results do not certify live model quality or staging performance. |

Run disposable checks with a minimal environment. Do not pass production connection strings, owner-transport configuration, cloud credentials or provider credentials to fixture drivers. The native database helper creates an isolated PostgreSQL instance. Tenant and OAuth checks use the application role. The queue proof explicitly uses the separate finnor_worker role, with administrator access limited to fixture setup and expiry challenges.

## Scheduled jobs

`planner-live-evals.yml` invokes `eval:planner:live` with an explicit Groq route, pacing, and the `GROQ_API_KEY` Actions secret. It evaluates current Core/Private Equity candidate plans through the actual planner and compiler, requiring all 41 labeled cases and a provider call per case. It performs no business execution or database seeding. A local fixture pass establishes that the evaluator detects wrong or rejected output. The provider-backed score comes from the configured live job.

`tenant-isolation-nightly.yml` calls the current read-only PE root probe. Configure distinct tenant JWTs and these **current** marker secrets:

- `TENANT_PROBE_STAGING_MARKER_ROOT_REF`
- `TENANT_PROBE_PRODUCTION_MARKER_ROOT_REF`

Each is JSON such as `{"entityType":"external_organization","entityId":"<UUID>"}` for an independently provisioned root visible to tenant A and absent from tenant B. Retired household marker secrets cannot qualify the current PE runtime. Existing environment URL, JWT and deployment-protection secrets remain step-scoped. Missing configuration fails the job and produces a failed evidence artifact.

`k6-nightly-lite.yml` uses the current action intake, Work readback, attention and exact effect confirmation contracts. Configure a dedicated disposable staging tenant and:

- `K6_STAGING_FIXTURE_DEAL_ID`
- `K6_STAGING_FIXTURE_WORKSTREAM_ID`

Set both fixture UUIDs as Actions variables or secrets. A configured secret takes precedence. The corresponding Deal and Workstream must belong to the disposable staging tenant. Configure `K6_STAGING_BASE_URL`, `K6_STAGING_TENANT_ID`, and `K6_STAGING_AUTH_BEARER_TOKEN` as Actions secrets. The caller must be that tenant's owner. The script refuses canonical production origins and a target whose release metadata does not identify staging. It creates only synthetic run-labeled Findings for approval, checks that the effect belongs to the Work it created, and confirms its exact reviewed hash.

Both jobs report empty required settings by name in the run summary and retain a `BLOCKED` preflight artifact. The live commands only run after preflight succeeds.

Provider live quality, real tenant JWT visibility and actual staging load results require those configured scheduled jobs to run on the final committed source. Local fixture proofs do not replace them. No scheduled live run, deployment, new secret provisioning or production mutation is performed by the regression commands above.

## Release and type checking

The retained legacy release aliases are documented in [legacy-command-aliases.md](legacy-command-aliases.md). They invoke actual canonical release checks. The mutation inventory still fails closed on unclassified release/governance paths and retains the same seven production writer mechanisms.

Backend TypeScript checking now includes audit `.mts` drivers. Microsoft live-test source kinds are narrowed through the actual provider capability catalogue; unsupported Nango source kinds are refused rather than cast to Microsoft kinds. If an iCloud placeholder prevents a canonical check from reading a source file, record that limitation explicitly. An available-source compiler result cannot be presented as the unmodified full command.

## Historical property tests

Run `node scripts/audits/historical-regression-properties.mjs` from the repository root for coverage totals. Add `--json` for every commit reachable from HEAD, its linked tests and its changed test files. Add `--all-refs` to include locally fetched branches. Commit subjects are search clues. One commit can fix several defects, and older fixes can have uninformative subjects.

| Behavior | Local command |
|---|---|
| Work intake, retry, employee visibility, cancellation, queue and cursor ordering | In `finnor-os`, run `npx vitest run tests/integration/historical-work.property.test.ts tests/unit/historical-values.property.test.ts`. The integration suite starts disposable PostgreSQL and records inputs, results and seeds. Set `FINNOR_PROPERTY_SEED` to replay a Work run. |
| Backup JSON and PostgreSQL array fidelity | In `finnor-os`, run `npx vitest run tests/integration/backup-restore.test.ts` against the disposable integration database. The property restores generated records from current and older dumps and checks transaction rollback. |
| Migration ordering and bundle parity | In `finnor-os`, run `npx vitest run tests/unit/historical-migrations.property.test.ts`. |
| Financial returns and committee vote cutoffs | In `finnor-os`, run `npx vitest run tests/unit/underwriting-return-domain.test.ts tests/unit/private-equity-p5-ic-aggregation.test.ts`. |
| Field-test accounting and historical ledger reads | In `finnor-os`, run `npx vitest run tests/integration/field-test-attribution-ledger.e2e.test.ts`. |
| Instruction delivery, SSE and investigation refresh | From the root, run `npm run test:unit -- src/components/centropy/runtime/instruction-delivery.property.test.ts src/components/centropy/thread/use-investigation.test.ts`. |
| Source manifests, path portability, CI verdicts and property retention | From the root, run `node --test scripts/guards/*.e2e.test.mjs scripts/release/pr-verdict-policy.test.mjs`. |

Put `// Regression: <fix SHA>` above the named property for an existing fix. For a new fix in the same commit, put `// Regression property` above its test and include a `Regression-property: path/to/file.test.ts#exact test title` trailer in the commit message. CI checks declared code fixes against the merge base and reports removal of a previously linked fix's last property. For renamed trailer-linked tests, link the original fix SHA above the replacement test. The full inventory is attached to the history check.

The inventory also records pre-fix Git blobs for identifiable source repairs. CI flags a change that restores all their old executable files together, including additions and deletions, when that exact state was absent at the merge base. This check catches byte-for-byte rollbacks. Reimplementing the same mistake in different code requires a behavioral property.

For the GitHub-wide inventory, fetch PR heads with `git fetch --no-tags --filter=blob:none origin '+refs/pull/*/head:refs/finnor-audit/pull/*'` and run `node scripts/audits/historical-regression-properties.mjs --github-history --json`. The inventory includes branch-only and closed-PR commits. Add `--require-linked-fixes` to exit unsuccessfully while any detected possible fix has no behavioral property. Commit counts alone cannot establish that every defect in a multi-fix commit has a test.
