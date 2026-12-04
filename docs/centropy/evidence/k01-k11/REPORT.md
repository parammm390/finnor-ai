# K01–K11: measured queue and transaction changes

## Result and decision

At the highest repeated load, 128 offers/second, the final candidate verified **1,878 correct on-time results per arrival minute**, compared with **920** at baseline: **2.041×**. Results verified inside that minute increased from **514 to 1,735**, or **3.375×**.

**The requested 100× result under the original production contract is not established.** The implementation and three complete local curves are delivered. Original numerical interactive p95 and tenant-service budgets, the digest business deadline, production resource allocation and external provider quota were unavailable. Aggregate physical memory was not capped, and this native workload does not exercise model/provider or shared-governor capacity.

The repository is parammm390/finnor-ai; its README identifies Centropy as FINNOR's Private Equity infrastructure. K01–K11 names this workstream. No authoritative definition of eleven original K cases was recovered.

## Provenance and what changed

| Revision | Measured commit | Change |
| --- | --- | --- |
| Baseline | dca4921324fe138b5f44bdf81a7ac208d624aef4 | Original queue and transaction owner |
| Iteration 1 | 80f7f6ce621e3160cc2c6de7eb5f5c3f7738df6a | Eligible-tenant shortlist, generation-aware idle-cache invalidation, transaction-local ORM promotion, grouped transaction setup |
| Final candidate | 5c179da3616ce5e11438d018d7b1184a0fd5a697 | One narrow ordered candidate scan, locking the same winning tenant before full-row retrieval |

All three revisions replayed the same 10,230 scheduled offers with identical executed harness hashes and recorded local limits. That is 30,690 offer observations across three source revisions, not three independent replications of one revision. The manifest hash is 05c015fa9fa38c7acf0d1c8c3e9e564821dd6e6e2ac05b8524d8fca74a2a801a. The schedule hash is a44d4bc2a2e2e04bc4af8bc59e03ffeb3719847c62a608a9fb755c9a9f295cdd.

The detailed change rationale and test mapping are in [IMPLEMENTATION.md](IMPLEMENTATION.md). The [final source audit](final-source-audit.json) additionally binds packages/db/index.ts, which the original frozen harness did not hash. Any subsequent type-only harness cleanup is separately recorded; the raw executed-source hashes are retained.

## Saturation curves

Cohort/min divides on-time results from the offered cohort by its original 60-second arrival duration, including eligible verification during drain. Window/min counts only on-time results verified inside that arrival minute. Neither finite statistic alone proves sustainable capacity.

| Offered/s | Baseline cohort/min | Iteration 1 cohort/min | Final cohort/min | Final/baseline | Baseline window/min | Final window/min |
| --- | --- | --- | --- | --- | --- | --- |
| 0.5 | 30 | 30 | 30 | 1.000× | 30 | 30 |
| 2 | 120 | 120 | 120 | 1.000× | 120 | 120 |
| 8 | 260 | 260 | 260 | 1.000× | 259 | 258 |
| 32 | 650 | 650 | 650 | 1.000× | 611 | 636 |
| 128 | 920 | 1,682 | 1,878 | 2.041× | 514 | 1,735 |

![Measured baseline and final curves](comparison/saturation-curves.png)

### Drain and remaining work

| Offered/s | Revision | Elapsed through censor, s | Drain, s | On-time/elapsed minute | Active jobs at censor |
| --- | --- | --- | --- | --- | --- |
| 0.5 | Baseline | 60.188 | 0.169 | 29.9 | 0 |
| 2 | Baseline | 60.004 | 0.003 | 120.0 | 0 |
| 8 | Baseline | 61.708 | 1.708 | 252.8 | 0 |
| 32 | Baseline | 62.950 | 2.945 | 619.5 | 0 |
| 128 | Baseline | 121.009 | 60.922 | 456.2 | 496 |
| 0.5 | Final | 60.004 | 0.004 | 30.0 | 0 |
| 2 | Final | 60.004 | 0.003 | 120.0 | 0 |
| 8 | Final | 61.307 | 1.308 | 254.5 | 0 |
| 32 | Final | 61.828 | 1.826 | 630.8 | 0 |
| 128 | Final | 65.066 | 5.020 | 1,731.8 | 0 |

The comparison JSON also retains the first/final 15-second backlog summaries, arrival-window unresolved counts, pending client promises, queue-age samples and actual quota phases. A clean boundary checks tracked clients and canonical jobs; it does not independently prove cancellation of every disconnected API invocation.

## Every offer reconciled

Only independent expected-result verification before the original offered scoring deadline counts as correct on time. A successful admission or worker log is insufficient. Correct results verified later are late; other categories remain explicit.

| Offered/s | Revision | On time | Late | Incorrect | Expired | Rejected | Unfinished |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0.5 | Baseline | 30 | 0 | 0 | 0 | 0 | 0 |
| 2 | Baseline | 120 | 0 | 0 | 0 | 0 | 0 |
| 8 | Baseline | 260 | 0 | 0 | 0 | 220 | 0 |
| 32 | Baseline | 650 | 0 | 0 | 0 | 1270 | 0 |
| 128 | Baseline | 920 | 404 | 0 | 522 | 4825 | 1009 |
| 0.5 | Final | 30 | 0 | 0 | 0 | 0 | 0 |
| 2 | Final | 120 | 0 | 0 | 0 | 0 | 0 |
| 8 | Final | 260 | 0 | 0 | 0 | 220 | 0 |
| 32 | Final | 650 | 0 | 0 | 0 | 1270 | 0 |
| 128 | Final | 1878 | 0 | 0 | 0 | 5802 | 0 |

The raw baseline classifier labeled 14 timed-out action requests incorrect after independent readback still showed pending actions with no rejection audit. A narrow rule frozen before the first candidate reclassifies those as unfinished. The same rule applies to every revision; it adds no success and changes no timing field. Raw ledgers and curves remain unchanged, and the comparison records every reclassified offer. Unfinished means no verified terminal result at the recorded observation boundary; it does not infer cancellation or eventual completion.

## Tails and tenant service at every load

Latency is conditional on a verified correct result, including late results. Rejected, expired and unresolved offers remain in the outcome denominator rather than receiving invented latency values. These read/action tails are separate from the mixed-class plot and are not certification of an unavailable original p95 budget.

| Offered/s | Read p95 baseline/final, ms | Action p95 baseline/final, ms | Interactive p99 baseline/final, ms | Claim p95 baseline/final, ms | Driver lag p95 baseline/final, ms |
| --- | --- | --- | --- | --- | --- |
| 0.5 | 196.0 / 58.0 | 581.0 / 122.0 | 581.0 / 122.0 | 1,790.0 / 1,899.0 | 4.0 / 5.0 |
| 2 | 438.0 / 29.0 | 620.0 / 127.0 | 915.0 / 226.0 | 2,013.0 / 1,958.0 | 203.0 / 2.0 |
| 8 | 85.0 / 51.0 | 214.0 / 119.0 | 245.0 / 157.0 | 1,914.0 / 2,006.0 | 3.0 / 2.0 |
| 32 | 7,866.5 / 912.5 | 13,756.0 / 2,208.0 | 13,805.2 / 2,291.0 | 4,398.8 / 2,272.8 | 226.2 / 16.8 |
| 128 | 18,767.4 / 6,969.4 | 49,066.4 / 12,424.8 | 49,172.4 / 12,538.2 | 103,758.9 / 4,086.0 | 123.9 / 24.4 |

The initial heavy/small capability pair tests actual waiting overlap and service. It arrives before the later overload, so that pair alone cannot establish sustained tenant fairness. Full tenant counts and tails are shown below; class-by-tenant p50/p95/p99/max and every failure category are retained in the comparison.

| Offered/s | Revision | Heavy on time/offered | Small on time/offered | Small verified p95, ms | Small waits while heavy active | Initial small capability on time |
| --- | --- | --- | --- | --- | --- | --- |
| 0.5 | Baseline | 20/20 | 4/4 | 2,236.0 | True | True |
| 2 | Baseline | 85/85 | 11/11 | 2,534.0 | True | True |
| 8 | Baseline | 124/344 | 40/40 | 1,840.0 | True | True |
| 32 | Baseline | 143/1381 | 123/155 | 10,412.5 | True | True |
| 128 | Baseline | 207/5528 | 74/616 | 49,172.4 | True | True |
| 0.5 | Final | 20/20 | 4/4 | 1,415.0 | True | True |
| 2 | Final | 85/85 | 11/11 | 998.0 | True | True |
| 8 | Final | 124/344 | 40/40 | 1,155.0 | True | True |
| 32 | Final | 143/1381 | 123/155 | 2,061.5 | True | True |
| 128 | Final | 211/5528 | 131/616 | 12,301.1 | True | True |

BACKGROUND digests each represent one original obligation for a distinct tenant. This avoids counting idempotent same-tenant/day repeats as new completions, but does not reproduce a heavy BACKGROUND tenant competing with a small BACKGROUND tenant.

### Class service and tails at every point

| Offered/s | Class | Baseline on time/offered | Final on time/offered | Baseline verified p95, ms | Final verified p95, ms | Final verified p99, ms |
| --- | --- | --- | --- | --- | --- | --- |
| 0.5 | Signed read | 12/12 | 12/12 | 196.0 | 58.0 | 58.0 |
| 0.5 | Signed action | 9/9 | 9/9 | 581.0 | 122.0 | 122.0 |
| 0.5 | Learning digest | 6/6 | 6/6 | 1,905.0 | 2,018.0 | 2,018.0 |
| 0.5 | Native capability | 3/3 | 3/3 | 2,236.0 | 2,060.0 | 2,060.0 |
| 2 | Signed read | 48/48 | 48/48 | 438.0 | 29.0 | 54.0 |
| 2 | Signed action | 36/36 | 36/36 | 620.0 | 127.0 | 226.0 |
| 2 | Learning digest | 24/24 | 24/24 | 2,046.0 | 1,984.0 | 2,090.0 |
| 2 | Native capability | 12/12 | 12/12 | 3,471.0 | 1,921.0 | 1,921.0 |
| 8 | Signed read | 82/192 | 82/192 | 85.0 | 51.0 | 128.0 |
| 8 | Signed action | 62/144 | 62/144 | 214.0 | 119.0 | 177.0 |
| 8 | Learning digest | 96/96 | 96/96 | 2,056.0 | 2,076.0 | 2,098.0 |
| 8 | Native capability | 20/48 | 20/48 | 1,888.0 | 2,526.0 | 2,915.0 |
| 32 | Signed read | 134/768 | 133/768 | 7,866.5 | 912.5 | 1,095.8 |
| 32 | Signed action | 100/576 | 100/576 | 13,756.0 | 2,208.0 | 2,310.8 |
| 32 | Learning digest | 384/384 | 384/384 | 3,443.2 | 2,179.2 | 2,425.8 |
| 32 | Native capability | 32/192 | 33/192 | 18,315.0 | 4,783.0 | 4,796.5 |
| 128 | Signed read | 106/3072 | 171/3072 | 18,767.4 | 6,969.4 | 7,665.3 |
| 128 | Signed action | 131/2304 | 129/2304 | 49,066.4 | 12,424.8 | 12,883.6 |
| 128 | Learning digest | 639/1536 | 1536/1536 | 104,259.3 | 3,559.8 | 6,519.6 |
| 128 | Native capability | 44/768 | 42/768 | 65,837.6 | 15,503.9 | 17,885.2 |

The class-specific on-time counts at the highest point are: digests 639 to 1,536; reads 106 to 171; signed actions 131 to 129; capabilities 44 to 42. The gain is concentrated in digests, not a uniform class-by-class increase. Unchanged fixed-window policies can admit different cohorts when processing crosses window boundaries; output mix and refusal counts must remain visible.

Low-load class tails also do not uniformly improve. The table retains every point, including native-capability p95 increasing at 8 offers/second. These are single-run observations, with small samples at low load and the original two-second idle poll.

## Contention removed at its owner

The first binding constraint was the retained API admission policy: both baseline and iteration 1 first refused work at 8 offers/second. That policy was not relaxed. At greater load, database round trips, ORM construction during scoped work, pool waits and the serial claim-selection path added avoidable delay.

Iteration 1 removed repeated relational-schema construction for explicit operations and grouped parameter-free transaction setup while retaining separate tenant verification. It also invalidated stale local empty-queue observations and shortlisted eligible tenants. Its complete curve still showed 48.8 seconds of BACKGROUND claim-select work completing inside the highest 60-second arrival window, motivating the second owner change.

The final query selects each tenant's same ordered job using narrow scheduling columns, locks the winner using the unchanged outer fairness and inflight rules, then fetches the full job in the same SQL statement. Downstream guarded claim writes and delivery fences remain unchanged. Required material-state and event-wake locks remain in place. The compute governor remains unchanged: its ordered policy locks and subsequent fresh count statement protect against over-admission.

The following span distributions include operations whose completion event falls inside the arrival window. They exclude operations completing during drain; SQL elapsed is not exclusive CPU or exact lock-held time.

| Offered/s | Span | Baseline p95, ms | Iteration 1 p95, ms | Final p95, ms |
| --- | --- | --- | --- | --- |
| 32 | api-harness:pg.pool.acquire | 1,624.7 | 244.9 | 101.9 |
| 32 | api-harness:pg.transaction | 746.3 | 252.0 | 206.1 |
| 32 | background:queue.claim.select | 30.3 | 7.9 | 7.2 |
| 32 | background:handler.end | 240.8 | 62.9 | 68.0 |
| 32 | heavy:handler.end | 1,779.3 | 860.6 | 853.5 |
| 128 | api-harness:pg.pool.acquire | 4,298.1 | 2,189.7 | 1,685.0 |
| 128 | api-harness:pg.transaction | 832.7 | 444.2 | 378.9 |
| 128 | background:queue.claim.select | 597.7 | 209.7 | 7.0 |
| 128 | background:handler.end | 206.5 | 78.5 | 61.0 |
| 128 | heavy:handler.end | 1,623.8 | 1,528.1 | 870.5 |

## Exact controlled local envelope

| Resource | All measured revisions |
| --- | --- |
| Runtime | Node 22.22.3; Python 3.12.16; DuckDB 1.4.5 |
| Workers | 2 processes: BACKGROUND concurrency 2; HEAVY concurrency 1 |
| API/load driver/verifier | 1 process; observer uses one dedicated PostgreSQL client |
| CPU | Inherited affinity to CPUs 0 and 1; no exclusive CPU reservation or recovered production CPU quota |
| Node memory setting | 512 MiB V8 old space per Node process |
| Aggregate physical memory | No enforced aggregate cap available; unchanged old-space settings are not a physical-memory guarantee |
| PostgreSQL | 18.4; max_connections=40; identical migration sequence |
| PostgreSQL memory | shared_buffers=128 MiB; work_mem=4 MiB; maintenance_work_mem=64 MiB |
| PostgreSQL parallelism | 8 worker processes; 8 parallel workers; 2 workers per gather, sharing the same affinity |
| Pool settings | Observed max 10 per pool; distinct pool-instance count unverified; PostgreSQL global cap enforced |
| Native capability | DuckDB one engine thread; 128MB engine memory limit |
| Polling/observation | Original 2,000 ms idle poll; 100 ms requested outcome-observer interval |
| API quotas | 120/minute per fixed IP and tenant; capability additionally 20/minute per tenant |
| Model/provider/governor | Unexercised in this native mix; external provider quota unknown |

Full receipts include PostgreSQL settings, runtime and source hashes, actual worker readiness, observed pool configuration and CPU affinity. The 4 GiB effective-cache setting is a planner estimate. Process-family RSS can double-count shared pages and miss short-lived descendants; process CPU intervals are available, while overlapping handler CPU windows are not exclusive CPU measurements. PostgreSQL wait/blocker samples are instantaneous observations, not exact lock-duration traces. See [RESOURCE_OBSERVATIONS.json](RESOURCE_OBSERVATIONS.json) for independently aggregated CPU coverage and sampled resource observations across all three revisions.

## Workload and deadlines

No comparable measured arrival trace was recovered. The authorized fallback is fixed at every point: 40% signed private-thread reads, 30% signed rejection of distinct pending actions, 20% real scheduled learning digests, and 10% supported native DuckDB capability runs. All points last 60 seconds at 0.5, 2, 8, 32 and 128 offers/second. No business handler or expected outcome is mocked.

Independent checks require exact thread content; the expected action status, actor, reason, one audit and no business effect; the exact digest finding from five failed and five completed source actions; and exact DuckDB rows/columns, source bytes, tenant/principal, engine version, query/result digests and completed job. Signed explicit rejection does not qualify planner-backed action creation or a model request.

The planned clock is open loop, with driver lag retained. Client/scoring ceilings are 20 seconds for reads and 60 seconds for actions and capabilities, anchored to scheduled offer time. The capability's later admission-anchored owner deadline cannot extend scoring. Digest scoring uses an explicitly proposed local 60-second deadline. Proxy timeouts are not an original interactive p95 SLO.

The signed fixture verifies HMAC tokens with bypass disabled and uses real restricted roles and handler owners. It does not include production Supabase/Next.js transport and does not propagate client abort into the owner request. Actual quota phases are recorded; requests delayed into another fixed window may have different admission-window membership despite identical configured limits. Runtime-log audits found no emitted fallback messages in the audited runs; that is not an independent counter dump.

The frozen heavy tenant receives about 90% of signed offers. Sustaining the entire mix therefore requires about 0.72T heavy signed admissions for T items/minute. The retained 120/minute policy gives a conditional full-mix steady-state bound near 166.7 items/minute. This is not a bound on finite cohorts across resets, or on aggregate goodput when signed requests are refused while digests continue. See [MEASUREMENT_LIMITS.md](MEASUREMENT_LIMITS.md) for the full assumptions and qualifications.

## Validation and reproduction

The final measured production revision passed 44/44 focused tests with no skips, the backend TypeScript check, the existing 100,001-job indexed-plan/four-class-progress check, and the machine-local-path guard. The regression cases cover queue cache races, scoped selection, tenant fairness, concurrent claims, restricted-role RLS, same-transaction ORM promotion, rollback/context cleanup, deadline enforcement and atomic multi-policy governor capacity. These are recorded in [verification/gates.json](verification/gates.json).

The standalone benchmark TypeScript check also passed after the documented type-only annotation; emitted JavaScript is identical to the measured harness. The large-backlog gate uses trivial handlers and only four claims; it is diagnostic evidence, not a throughput curve. Its functional database connection cap is 240 and is separate from the measured replay's 40. The complete 75-case certification and live AWS qualification were not run. Each measured revision has one sequential curve; no run-to-run variance or statistical significance is established.

Use the [replay README](../../../../finnor-os/scripts/benchmarks/k01-k11/README.md) with the pinned runtimes and manifest. Replay each source checkout separately with CPUs 0 and 1, Node old space 512 MiB and the same Python environment. Exit zero without COMPLETE.json is not success. Analyze with analyze-k01-k11.py and render this report with render-k01-k11-report.py. The [experiment protocol](EXPERIMENT.md) and [measurement limits](MEASUREMENT_LIMITS.md) explain denominator and interpretation rules.

## Delivered evidence

- [Final comparison and provenance](comparison/comparison.json), [readable measured tables](comparison/MEASURED.md), [CSV outcome ledger](comparison/outcome-ledger.csv), [PNG curve](comparison/saturation-curves.png) and [SVG curve](comparison/saturation-curves.svg).
- [Combined ledger for all 30,690 revision observations (CSV, gzip)](all-revisions-outcome-ledger.csv.gz), retaining original outcome and reconciliation reason, with [per-revision totals and raw-ledger hashes](ALL_REVISIONS.json). The [publication packaging receipt](PUBLICATION_PACKAGING.json) records the original/decompressed CSV and compressed-file hashes.
- Raw outcome ledgers: [baseline](baseline/outcome-ledger.jsonl), [iteration 1](candidate/outcome-ledger.jsonl), [final candidate](candidate-final/outcome-ledger.jsonl). Reconciled baseline/final copies are in comparison; originals remain unchanged.
- Exact envelope receipts: [baseline](baseline/resource-envelope.json), [iteration 1](candidate/resource-envelope.json), [final](candidate-final/resource-envelope.json).
- [First complete comparison](iteration-1-comparison/comparison.json) and all three raw curve files, point boundaries, offers, queue ages, process samples, SQL/transaction/handler spans, auth transport observations and run receipts in the adjacent revision directories.
- Large raw streams may be losslessly gzip-compressed after measurement; decompressed hashes and artifact hashes are retained. The analyzer accepts spans.jsonl or spans.jsonl.gz. Raw outcome ledgers remain directly readable.
