# K01–K11 real-handler open-loop qualification

This is an executable **local qualification**, not evidence that the original
production SLO or a 100× improvement has been achieved. The original interactive
p95 budget, comparable production arrival trace, production CPU/memory allocation,
and external provider quota are unavailable. `manifest.local.json` records those
gaps rather than inventing values. The 20s read and 60s write ceilings are taken
from `src/app/api/centropy/[...path]/proxy-config.ts`; the 60s digest deadline is a
proposed local deadline. The interactive ceiling is not a p95 budget.

## Frozen work and independent oracles

| Share | Actual entry point and owner | Independently checked end result |
| --- | --- | --- |
| 40% | Signed `GET /api/threads/:id`, real bearer verification and RLS | Exact seeded private thread, message identifier, role, sequence, and literal content |
| 30% | Signed `POST /api/actions/:id/reject`, real orchestrator authority/audit transaction | A distinct pending `record_finding` is rejected exactly once, with the expected human actor and reason in one durable rejection audit, and no business effect |
| 20% | Actual `JobQueue.enqueue('learning_digest', ...)`, canonical BACKGROUND claim and real `learningDigest` | Exactly one finding with independently specified 5-failed/5-completed totals, 50% failure rate, exact summary, and no learning proposal |
| 10% | Signed capability submission, canonical HEAVY claim, real capability owner and native Python DuckDB | Exact two rows, columns, source tuples and byte digest, pinned DuckDB version, query digest, independently recomputed canonical result digest, correct tenant/principal and completed canonical job |

Signed action rejection is the proposed mix's concrete action. It does not stand
in for a planner-backed action creation or a remote model request. A correctly
executed user-requested rejection is a successful action; the ledger's `rejected`
category means refused admission, such as an HTTP 429.

The existing `scripts/frontier5/x1/authenticated-api-fixture.mts` provides the
disposable local Supabase transport. Tokens are actually HMAC verified;
`AUTH_DEV_BYPASS=0`. Real API owners perform their own authentication, authority,
tenant scoping, and database work. No business handler, model, provider response,
sleep job, or completion is mocked. This transport is local and does not measure
production Supabase latency. Secrets and bearer tokens are not written to ledgers.

Each digest offer is a unique original scheduled obligation with a distinct
seeded tenant. This prevents already-digested same-tenant/day retries from being
counted as new work. This tenant distribution is explicitly proposed, not a
measured production distribution. Heavy and small interactive tenants each have
their own real signed identity and stable client IP. The first heavy capability
and first small capability arrive at offsets 0ms and 10ms; their original slots
are vacated, preserving the exact 40/30/20/10 count at every point. The result
records whether the small tenant actually waited while the heavy handler was
active; it does not infer fairness from aggregate success.

## Fixed resource topology

Run each revision separately with exactly the same manifest, pinned runtime,
CPU affinity and interpreter. The API/harness is one process. There are exactly
two worker processes: BACKGROUND concurrency 2 and HEAVY concurrency 1. Every
Node process has `--max-old-space-size=512`. The original queue's 2000ms idle poll
is retained. Each real local pool has max 10; the observer uses one existing
dedicated admin connection. PostgreSQL `max_connections=40` includes all of
these connections. The harness records actual PostgreSQL settings and worker
readiness, and rejects an affinity mismatch against the manifest's CPUs 0,1.

The V8 old-space ceiling is not a physical memory ceiling. The environment has
no enforced aggregate physical memory allocation available for this task.
`process-family.jsonl` samples Node, PostgreSQL, and observable Python descendants
using `/proc`. Its RSS sum double-counts shared pages, misses processes that start
and exit between samples, and is neither peak physical memory nor an enforced
limit. CPU ticks are actual process counters; they are not exclusive handler CPU.

The API quotas are unchanged: the default 120 requests/minute per IP and tenant,
and 20 capability submissions/minute per tenant. No quota is raised to hide a
binding admission limit. Point starts align to a fixed minute-window phase.
Clients retain two fixed IP addresses; no per-request IP rotation occurs.
The offered work makes no remote model/provider call. An unexpected external
fetch is recorded and refused rather than silently receiving a fake response.
This mix therefore does not qualify external provider throughput or the shared
compute governor's permit capacity. The native DuckDB owner has its own real
child-process cap, one engine thread and a 128MB DuckDB memory limit.

## Execution

From each checkout's `finnor-os` directory, with its own dependencies installed:

```sh
FINNOR_CAPABILITY_PYTHON=/absolute/path/to/pinned-venv/bin/python \
  taskset -c 0,1 /absolute/path/to/node22 \
  --max-old-space-size=512 --import=tsx \
  scripts/benchmarks/k01-k11/run.mts \
  --manifest scripts/benchmarks/k01-k11/manifest.local.json \
  --out /absolute/path/to/empty-evidence-directory --label baseline
```

Pin `duckdb==1.4.5`, as required by the repository's analytics requirements.
Embedded PostgreSQL is TCP only because this execution environment disallows
Unix socket creation. The program uses top-level awaited startup, a live watchdog,
an explicit success marker, and a failure artifact. **Exit zero without
`COMPLETE.json` is never a successful run.**

Copy this entire directory unchanged into the baseline checkout as untracked
benchmark support, and execute each checkout's own `run.mts`. This ensures that
the probes patch that checkout's actual `pg` module, not another copy. Compare
the recorded harness hashes, manifest hash, schedule hash, actual pools,
PostgreSQL settings, runtime versions, and CPU affinity before comparing curves.
Never run baseline and candidate curves concurrently on the same CPUs.

`--freeze-only` writes the manifest and deterministic schedule without starting
the runtime. For a smoke check, create a separate manifest with one point,
`offersPerSecond=4`, `durationMs=5000`, and `alignToWindow=false`. Its 20 offers
still exercise all four classes and the heavy/small capability burst. A smoke
is not a saturation curve. Never change a manifest between the baseline and
candidate while presenting them as the same replay.

## Clock, reconciliation, and observations

Every item's deadline is anchored at its **scheduled offer time**, before any
driver lag, auth, API admission, queue wait or observation. The driver follows
the frozen clock without waiting for any prior completion. HTTP abort signals
use the remaining original 20s/60s budget. The actual capability owner's
`timeoutMs=60000` deadline is anchored at admission; that separate, later
deadline is recorded in `capability-admissions.jsonl`. Scoring never extends the
original offered deadline to match it.

A successful HTTP admission is not a completed capability or digest. Only an
independently verified expected result counts. An item verified after its
original offered deadline is `late`; an incorrect terminal result is `incorrect`;
known deadline cancellation is `expired`; refused admission is `rejected`;
and work without a verified terminal result at the explicit observation censor
is `unfinished`. Every offer has exactly one final ledger row. Successful
verification latency, deadline misses and every other outcome count are reported
together, so latency quantiles cannot hide rejected or unfinished offers.

The throughput denominator is the **original arrival interval**, even when
observation continues during bounded drain. Drain does not create extra offers
or extend deadlines. Successful-on-time cohort throughput from a finite run is
reported as such; it is not a claim of indefinite sustainable capacity.

Artifacts include:

- `schedule.json`: exact offered work, class, tenant, identifiers, offsets and
  deadlines, with manifest and schedule hashes.
- `offers.jsonl` and `outcome-ledger.jsonl`: all offers and one exhaustive final
  outcome each, with admission, queue, handler, verification and deadline times.
- `saturation-curve.json`: overall, per-class and per-tenant counts, on-time
  completion rates, verified p50/p95/p99/max, driver lag, claim tails, and
  observed heavy/small overlap at every load point.
- `spans.jsonl`: identical baseline/candidate SQL category and fingerprint,
  real pool acquisition, transaction duration, queue claim context, handler
  wall-time/process-shared CPU, and sampled PostgreSQL waits/blockers.
- `queue-age.jsonl`: offered/pending/queued age samples by class.
- `resource-envelope.json`, `process-family.jsonl`, `worker-events.jsonl`:
  exact configured/measured envelope and real worker lifecycle.
- `http-results.jsonl`, `capability-admissions.jsonl`, `fixtures.jsonl`, and
  `signed-transport.jsonl`: bounded audit evidence without credentials.
- `COMPLETE.json` or `FAILED.json`: explicit run disposition.

SQL elapsed time includes driver queue, network, execution and locks; it is not
exact server CPU or lock-held time. `pg_stat_activity`/`pg_blocking_pids` are
instantaneous samples, not exhaustive lock-duration events. Handler CPU windows
are process-shared and can overlap. Disjoint process CPU intervals may be summed;
overlapping handler CPU windows must not be summed as exclusive work.

The observer's work consumes the same fixed envelope in both revisions and its
SQL is labeled. Observation latency is included in verification time. These
limits must remain visible in any report based on the files.

## Recorded delivery provenance

The baseline, first candidate and final candidate were executed with the same
six harness files. Their exact bytes and SHA-256 values are preserved in
[executed-harness](../../../../docs/centropy/evidence/k01-k11/executed-harness/SHA256.json).
The delivered source subsequently adds an explicit `unknown[]` annotation to
`carryIn` so the standalone benchmark TypeScript check passes. Installed esbuild
emits identical JavaScript before and after that annotation; the
[type-only cleanup receipt](../../../../docs/centropy/evidence/k01-k11/harness-type-only-cleanup.json)
records both source hashes, compiler version/options and the emitted-code hash.
For exact historical source-hash reproduction, copy the preserved six files into
this directory in each measured checkout before running.

Large raw streams may be losslessly compressed after measurement. The analyzer
accepts either `spans.jsonl` or `spans.jsonl.gz`; raw outcome ledgers remain plain
JSONL. The final report, every curve, source audits, complete outcome ledgers and
resource receipts are under
[the evidence directory](../../../../docs/centropy/evidence/k01-k11/REPORT.md).
