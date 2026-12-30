# Instruction compute evidence

## Current routing and evidence

- [Action intake](../apps/api/app/api/actions/route.ts) uses the [typed route policy](../packages/orchestration/src/instruction-routing.ts) before planner-only admission. The orchestrator can also admit sourced analysis that needs a bounded model, so a read-only result alone does not establish zero model calls. The deterministic lane now refuses model entry and execution-lane drift rather than falling back to a planner. Recovery of a bound read uses the original Work input and exact typed-request digest; a digest is not a permission grant.
- The predeclared repetitive-read cohort is the existing canonical company-revenue and stock-quote requests, repeated for the **same authenticated Work input**. A hit is a committed original reply, not an instruction-text cache. The [replay owner](../packages/orchestration/src/economic-read-replay.ts) matches exact Work/input/execution and typed request. The [native reader](../packages/private-equity/src/economic-reads/reader.ts) rechecks the exact current version witnesses, interpretation, access, and eligibility, using the original read purpose. Revocation, changed facts or versions, and unverifiable custody cannot yield a hit. No cross-Work cache or permission shortcut was added; a hit still incurs the native recheck.
- [Provider reservations](../packages/tools/src/provider-budget.ts) represent admitted capacity, not provider delivery or spend. [Model adapters](../packages/tools/src/llm.ts) and the compute governor already bound invocation. Receipt events distinguish observed adapters, failed or refused attempts, model-reported tokens and configured rate-card estimates. They do not infer wire delivery from SDK admission or price missing usage at zero.

## Reading the receipt

The instruction_compute_receipt event is emitted once per handled action or retry HTTP request via the existing structured log sink. It contains no prompts, source contents, credentials, or user-supplied idempotency keys. Join using tenant, Work, input and instruction identifiers, and the query or Objective result ID when one exists. Do not equate HTTP success, a reuse hit, or query completion with independent acceptance.

Use selectedLane for offered-route counts and executedLane for the actual intake lane, durableSubmitted for Objective handoffs, and the retry endpoint to count explicit retry requests. A null workerStarted value is not zero; work after the HTTP response requires joining downstream attempts and worker billing. Model attempts count adapter admissions, not physical network deliveries; modelRetries counts additional adapter attempts within one wrapped model call. Budget rows carry requested and granted units, separately from model usage and rates. A null configuredModelCostUsd means cost is unknown, including incomplete usage. Fast-route mismatches count detected conflicts, not all wrong answers.

## Benchmark before expanding reuse

Fix the named cohort, source versions, principals, deadline and rate card **before** replay. Exercise a cold original, an exact unchanged hit, a changed-source refusal and a grant-revocation refusal. Compare independently verified answers and refusals against the versioned source, across offered cases including failed and missed cases. Compute mistaken-route rate using independent labels over all offered deterministic rows and break out admission refusals; the runtime mismatch field is supporting evidence, not the oracle. Report intake p50/p95 from receipt durations and intake-to-acceptance p50/p95 and deadline share from independent acceptance timestamps. Price all offered cases (model, provider/source, compute/worker, retry, and review labor) before dividing by independently accepted cases. Present full-mix costs separately. Missing downstream metering, acceptance labels, or rate-card inputs leave fully loaded cost unknown. No installed latency baseline or 100× improvement is established by controlled tests.

## Centropy compute vocabulary

An employee asking which conditions still block a deal and a bot keeping that deal ready to close can use the same facts. The first needs one authorized answer. The second needs durable Work that survives waits and can prove the conditions were met. Count each original obligation once, even if several sessions try it.

| Boundary | What to count | What has to stay true |
| --- | --- | --- |
| [Instruction routing](../packages/orchestration/src/instruction-routing.ts) | QUERY, CONVERSATION, ATOMIC_EFFECT and OBJECTIVE are request routes. The receipt records the actual lane and any replay. | A direct query can still require a provider. A scope error or timeout cannot buy a more powerful run. |
| [Memory](../packages/memory/src/semantic.ts) and [evidence](../packages/memory/src/evidence.ts) | Source versions, chunks, distinct embedding inputs, cache hits, batches and transport retries are different counts. | Repeated text can reuse a vector inside the same tenant and model. Preserve source order, version, rights and citations. |
| [Mission compute](../packages/orchestration/src/compute-admission.ts) | The fallback is the best feasible choice now. Price each investigation against it after delay, displacement, verification and fees. | Compare the available choices at the time each outcome arrives. A favorable estimate cannot spend tokens, contact someone or claim profit. |
| [Workforce](../packages/orchestration/src/workforce-runtime.ts) and [objective](../packages/orchestration/src/objective-loop.ts) | A bot owns a responsibility. A Work input, a plan, an assignment and a delivery attempt have separate identities. | Keep the original deadline, evidence and approval through a restart. A wait can release a worker slot while the obligation remains open. |
| [Queue](../apps/worker/src/queue.ts) and [compute registry](../packages/db/compute-contract.ts) | REALTIME, INTERACTIVE, BACKGROUND and HEAVY classify trusted jobs. Count due age, queue delay, active slots, retries and expired claims by class and tenant. | Preserve per-tenant limits, protected jobs and aging. Measure delayed and refused work alongside completions. |
| [Resource permits](../packages/db/compute-governor.ts), [provider quotas](../packages/tools/src/provider-budget.ts) and [token ledger](../packages/db/model-budget.ts) | A lease limits simultaneous use. A provider reservation allocates units. A token hold covers an attempted call until reliable usage arrives. | Unresolved exposure survives UTC midnight. Charge known usage to its admission day and count failed attempts. A missing price stays unknown. |
| [Acceptance](../packages/orchestration/src/objective-success.ts) and [observation](../apps/worker/src/handlers/observe-external-effect.ts) | Distinguish an answer, a dispatched effect, a verified result and a [recognized financial gain](../packages/private-equity/src/enterprise-economic-attribution.ts). | Keep late work, negative controls and unknown delivery visible. Reconcile before any further dispatch. |

The [release workflow](../../.github/workflows/production-release.yml) selects the Virginia EC2 route or the explicitly enabled legacy route. Check the deployed revision and delivery receipt before attributing a change to AWS. Keep host size, pool and worker limits, rate cards and model selection fixed for a comparison.

## Where to look on the existing AWS host

For the AI-enabled Virginia route, [activation](../../infra/aws/finnor-virginia-origin/prepare-activation.py) starts one worker per class with the [release contract](../../infra/deployment/production.contract.json) settings below. These are configuration values. The [host guide](../../infra/aws/finnor-virginia-origin/README.md) records a point-in-time memory observation. Current utilization requires a fresh measurement.

| Class | Concurrent jobs per worker | Memory limit | Oldest eligible job target | Backlog target per healthy worker |
| --- | ---: | ---: | ---: | ---: |
| REALTIME | 2 | 1 GiB | 15 s | 2 |
| INTERACTIVE | 2 | 2 GiB | 60 s | 4 |
| BACKGROUND | 2 | 1 GiB | 900 s | 8 |
| HEAVY | 1 | 4 GiB | 1,800 s | 1 |

The seven slots share the host with the web, API, realtime gateway and supporting services. A slot can wait on a connection, lock, provider or approval while the CPU is idle. The four-slot SQL replay below exercises a separate test configuration.

1. Check the release and migration head, worker heartbeats and [telemetry](../apps/worker/src/telemetry.ts) in `FINNOR/ComputePlane` by `Environment` and `ServiceClass`. Treat missing, degraded or stale publications as unknown. The [API pressure reader](../apps/api/lib/backpressure.ts) counts due, compatible jobs and sums live model lease units. A released lease and a future retry contribute zero.
2. If `OldestEligibleAgeSeconds` rises with low `RunningJobs`, inspect `FreshRunningTasks`, protocol and epoch compatibility, backoff, claim failures and tenant limits. If workers are busy and the host is idle, sample pool checkout, lock waits, provider latency and quota deferrals separately. Do not widen concurrency while waiting on a serialized writer.
3. If host utilization rises, correlate per-process CPU and memory with EC2 CPU credit balance and surplus credit charges on burstable instances. Inspect database plans and temporary writes over the same window. Check employee p95, missed required jobs and the least-served tenant before allowing more optional work. `ScalePressure` includes live jobs and connections that protect against scale-in, so a value of one alone cannot identify a bottleneck.

## What a 100× result would mean

Start with the same employee responsibilities, rights and incoming schedule. Freeze the mix before comparing revisions. Track the bottleneck from signed intake through selection, queueing, retrieval, inference, verification, review and destination observation. Attribute wait time separately from time spent on CPU, SQL and network calls. A faster stage that used 5% of the original critical path can save at most 5% of total time. Do not multiply ratios from different stages.

| Question | Measure on the same offered population |
| --- | --- |
| How much work fits on the existing fleet? | Independently verified, on-time original assignments per provisioned vCPU-hour. Include idle, restarted and failed worker time. Report by tenant and workload class alongside employee-read p95. |
| How much does a result cost? | Verified on-time results per dollar of total spend, including allocated EC2 and database cost, storage, traffic, models, sources, retries and review. Also report model attempts and physical requests per metered model dollar when known. Reconcile receipts to the same billing window. |
| How fast is the outcome? | Time from scheduled admission to independent acceptance, with p50, p95, completion share and misses together. Keep source waits and human approval delays. A deadline with no accepted results has no latency percentile. |
| Did the answer or action improve? | Correct outcomes by the original deadline, wrong or unauthorized outcomes, missed opportunities, harmful retries, reversals and late or blocked controls. Use blind review or an independent native record. A 100× error reduction requires a positive baseline error rate and enough cases to distinguish the rates. |

An example from the [mission test](../tests/unit/mission-compute.test.ts) has a buyer who may move to day two. The extra capacity would allow a second sale worth $17,000 with probability 0.6. The test costs $2,000, leaving $8,200 of expected value. The planner used to spend the search allowance on 256 observations that left the available choices unchanged. It now solves each distinct set of legal choices once per admission, still prices every route and still refuses an oversized search. This is a decision in a synthetic fixture. Business impact needs the actual transaction, comparison and finance recognition.

## Reproduce the comparison

Use the pinned release Node version and locked dependencies in each checkout. From `finnor-os`, run the same [local benchmark](../scripts/audits/verify-compute-efficiency.mts) on both revisions. For an older checkout, copy only the benchmark to the same relative path. Compare its printed SHA-256, role, PostgreSQL version and fixture counts. Run sequentially on an idle machine.

```sh
node --import=tsx scripts/audits/verify-compute-efficiency.mts
node --test scripts/compute-scheduling/*.test.mjs
npm run release:scope3:focused
npm run release:scope3:load
```

The benchmark creates a disposable database, uses the restricted application role for reads and verifies budget totals, pressure signals, query text and vector order. The pressure fixture has 100,000 released leases and no active leases. Budget, pressure and builder percentiles use 30 samples after three warmups. The builder loop sends no SQL. For each embedding mix, seven independent cache namespaces each get one cold and one warm call. These runs measure inputs to a local adapter. A real provider can batch, truncate, retry or bill these differently.

Run the [signed week](../tests/integration/outcome-pack-week.test.ts) in each checkout against a **fresh disposable** PostgreSQL database with commit timestamps enabled. Set `DATABASE_URL` to that database, leave `ADMIN_DATABASE_URL` unset, and set `RUN_DIR` to an empty evidence directory outside the checkout. Keep evidence private. Use identical database settings across the pair.

```sh
npm run db:migrate
FINNOR_OUTCOME_WEEK_EVIDENCE="$RUN_DIR" FINNOR_OUTCOME_WEEK_GATE=1 \
  node_modules/.bin/vitest run --no-file-parallelism tests/integration/outcome-pack-week.test.ts
```

If the gate fails, retain its failure. Once each run has written a timeline, use the [diagnostic scorer](../scripts/compute-scheduling/score-week.mjs) with `node scripts/compute-scheduling/score-week.mjs "$BASE_DIR" "$CANDIDATE_DIR"`. It checks the frozen inputs, rejects missing or duplicate Work, and counts on-time completions that also passed the signed read and independent truth check. SQL counts come from the fixture's application client instrumentation. Its frozen planner supplies no AWS or model billing data.

### Signed week observation

The first local comparison used PostgreSQL 18.4, Node 22.22.3, four worker slots, a two-second poll and the fixture's restart. Both revisions offered the same 120 assignments with freeze SHA-256 `5c6a5d6faaa9b84bf13c401c9ddf55183bb8503a2109208299db2656eba81ee0`. The baseline shared CPU with a typecheck. The candidate was measured before the pressure-reporting change. These are diagnostic observations with different background load. Neither run passed the deadline gate.

| Observation | Base `bfb1dc4` | Candidate `211f8ff` |
| --- | ---: | ---: |
| Signed intake acknowledgements | 102/120 | 120/120 |
| All fixture faults, including intake | 22 | 0 |
| Successful employee reads | 480/480 | 480/480 |
| Work records readable by the employee | 120/120 | 120/120 |
| Eligible results verified by deadline | 0/90 | 4/90 |
| Late or blocked controls completed | 0/30 | 0/30 |
| Instrumented SQL calls | 118,885 | 231,460 |
| Linked jobs that failed with an expired deadline | 76 | 88 |

Two requests, one dependency and one closing-readiness assignment finished on time in the candidate. The other 86 eligible assignments missed. Failed jobs can repeat within one assignment. The base on PostgreSQL 17.12 in a container also missed all 90 eligible deadlines and had 24 intake timeouts. A smaller SQL count can reflect an unfinished run. The next comparison should separate queue delay, time waiting on tenant locks, and closing verification work on an otherwise idle host before deciding which stage to change.

## Deployment considerations

Migration 0237 adds a partial index for unresolved model usage. Settled history drops out of the daily scan. The index build can block ledger writes, so measure it against representative table size in a quiet window. Migration 0238 changes only how the current Work input is looked up within the closing snapshot and aborts on an unexpected definition. Both bound lock acquisition to two seconds and each statement to fifteen seconds. If a bound trips, inspect contention before retrying. Older application code can read both changes. Use the normal release procedure for rollback and a reviewed forward migration for any database reversal.
