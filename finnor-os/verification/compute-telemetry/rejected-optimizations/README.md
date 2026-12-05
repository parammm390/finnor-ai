# Supplemental rejected optimization probes

**Neither proposal was applied.** Both passed their small correctness checks,
but neither demonstrated improved claim-update latency. The production migration
remains the eight-stripe version with SHA-256
`c77ae52987605ca824c40fbdaf3e7b4f01388a276cbd30f588801afe6af8418e`.
These results supplement the frozen paired ledger; they do not replace its CPU,
native claim-tail, freshness, or exact-publication gates.

## Scope and timing

Each probe used its own disposable PostgreSQL 18.4 cluster. Both Node and
PostgreSQL were pinned to **CPU 8 only**. The probes overlapped the scored
million-row canonical cost replay, before its native-tail phase; that overlap
is recorded explicitly rather than treated as an isolated-host measurement.

| Proposal | Run window on 5 December 2026, IST | Total duration | Canonical comparisons, original / proposed |
| --- | --- | ---: | ---: |
| Single-row branch | 19:47:02.234–19:47:08.464 | 6.23 s | 19 / 21 |
| Selective minima in the generic program | 19:50:57.411–19:51:04.127 | 6.72 s | 30 / 30 |

The raw receipts retain UTC timestamps and CPU-affinity settings. Each cost
sample performed **1,000 queued-to-running and 1,000 running-to-completed status
updates**, then separately measured 200 no-op lease heartbeats. The updates use
the paired harness's status-transition shape. The unchanged native selector and
fairness write were exercised in correctness cases separately. The component
timings exclude native selection, full worker dispatch, migration/bootstrap,
repair, and other PostgreSQL processes. They therefore cannot establish total
telemetry CPU or native claim p99. [Recorded method and hashes](summary.json)

## Observed results

| Component | Single-row: original → proposed | Selective minima: original → proposed |
| --- | ---: | ---: |
| Serving-backend CPU, 2,000 transitions | 1,672.26 → 1,570.29 ms | 1,648.50 → 1,826.57 ms |
| Queued-to-running median | 1.0546 → 1.1843 ms | 1.0247 → 1.1345 ms |
| Queued-to-running p99 | 4.8946 → 5.8932 ms | 3.5123 → 4.1985 ms |
| Running-to-completed median | 0.9560 → 0.6788 ms | 0.9399 → 0.9871 ms |
| Running-to-completed p99 | 3.0848 → 1.5808 ms | 3.3201 → 5.0617 ms |
| Serving-backend CPU, 200 no-op heartbeats | 81.76 → 58.90 ms | 61.17 → 70.95 ms |

Sources: [single-row receipt](single-row-result.json) and
[selective-minimum receipt](selective-minimum-result.json).

The single-row proposal reduced combined transition CPU by 6.10%, with the
benefit concentrated in completion and no-op updates. Its claim-update median
increased by 12.30%. The generic selective-minimum proposal increased combined
transition CPU by 10.80% and claim-update median by 10.72%. Neither result
supports promoting its patch to fix the failed native claim-tail gate.

Each proposal has only one paired component run. There are no confidence
intervals or counterbalanced repetitions. In the second proposal, no-op query
logic was unchanged, yet its measured CPU varied. Small differences therefore
cannot be cleanly attributed to SQL alone; the decision is that a benefit was
**not established**, rather than a claim of statistically proven degradation.

## What was checked and rejected

The [single-row patch](single-row.patch) added a bounded inspection of at most
two narrow old/new transition rows. Unchanged single-row queued-to-running and
running-to-completed changes used direct counter updates; other changes retained
the existing generic path. It sought a replacement minimum only when a removed
job had the cached minimum. Its additional missing-rollup case invalidated the
stripe while allowing the source transition, followed by canonical repair.

The [selective-minimum patch](selective-minimum.patch) kept the generic program,
added minimum-added/minimum-removed timestamps to its grouped delta, and joined
the current locked rollup. It retained unaffected minima, used an added earlier
time directly, and sought replacements for removed heads. Missing rollups kept
the original counter-constraint rollback behavior.

Both probes checked exact minima with duplicate timestamps, claims that were
future relative to the durable cut, completion, no-op heartbeats, rollback,
native selection/fairness, and timed advancement. The second also checked
earlier insertions, eligible/future rescheduling, deletion, protocol-key moves,
and the existing missing-rollup repair behavior. Neither proposal was promoted
through the full warmed-bulk, runtime-role, native-tail, or all-cost gate.
The patches are retained only as rejected experiment evidence. Their complete
SQL and receipt hashes are in [summary.json](summary.json).

## Limits of the native-tail attribution

The retained 10,000-row native-tail receipts report p99 increasing from
**23.7667 ms to 45.7192 ms**. The forced repair at sample 120 has a concrete
blocking observation: `repairOverlapObserved=true`, repair duration 27.118 ms,
and claim duration 41.578 ms. The corresponding baseline claim took 11.962 ms.
The [repair owner](../../../packages/db/migrations/0207_compute_telemetry_aggregate.sql)
takes `SHARE` on `jobs`; the subsequent claim `UPDATE` needs `ROW EXCLUSIVE`.
The [tail harness](../../../scripts/compute-telemetry/paired-pressure-cost.mts)
observed the writer's lock wait before releasing that repair transaction.
[Original receipt](../paired-10000-canonical-native-tail.json.gz),
[maintained receipt](../paired-10000-maintained-native-tail.json.gz).

That explains one tail event, but not the whole p99 increase. Sample 231 took
45.719 ms while its concurrent telemetry read took 2.140 ms; sample 111 took
151.888 ms with a 2.452 ms read. Sample 38 took 175.171 ms alongside a 158.775 ms
read, which is consistent with overlap but does not establish its cause. The
receipts do not contain ordinary-outlier lock and execution-plan attribution.
No claim that the new minimum index caused these outliers, or that a new covering
claim index would fix them, follows from this evidence. The measured native
claim gate remains failed for this 10,000-row pair.

## Unmeasured design note

A transactional contribution outbox could move aggregate locking and minimum
reads off the source transition path. It would require a new continuity protocol:
a pre-commit sequence cannot be treated as a committed watermark, and folding
events and timed eligibility must share one exact snapshot. Preserving the
current source-job fence through publication would also require a commit barrier
or equivalent validation. Append, fold, deletion, cleanup, and repair costs would
all need measurement. No outbox implementation or performance claim is included.
