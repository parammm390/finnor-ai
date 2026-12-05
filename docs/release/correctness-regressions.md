# Correctness regression commands

The [correctness regression job](../../.github/workflows/ci.yml) has the runnable fixture commands. Its artifacts record inputs, observations and how to repeat each check. Use fresh output directories and the disposable Redis, PostgreSQL and provider fixtures required by each driver.

| New verification in the current base | Command | Scope |
|---|---|---|
| On-demand HEAVY worker | From `finnor-os`: `node --import=tsx scripts/audits/verify-heavy-worker-drain.mts --out <directory>` | The regular worker command with `--drain-heavy` runs the registered retention handler under the restricted worker role. Covers empty exit, class and due-time isolation, bounded admission, process death inside the handler and durable recovery. |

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
