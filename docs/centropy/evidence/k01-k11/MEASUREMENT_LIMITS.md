# Measurement limits and interpretation

This note qualifies the [controlled replay protocol](EXPERIMENT.md) and its
derived comparisons. It was written after the baseline and first candidate
completed. It does not modify the executed harness, raw outcomes, raw curves,
deadlines or offered schedule. Later candidate iterations require their own
receipts; their existence does not turn earlier observations into repeated
measurements of one revision.

The experiment measures a defined local workload with actual signed handlers,
canonical queue execution and independent expected-result checks. It does not
establish the requested 100× result under an original production contract. The
missing contracts and the distinctions below remain material even if a local
implementation change improves measured goodput.

## Planned open-loop offers and actual delivery

The [frozen driver](../../../../finnor-os/scripts/benchmarks/k01-k11/run.mts)
computes offer times before execution. The next scheduled offer never waits for
a preceding response, claim, handler or verification. This is an open-loop
**planned** schedule, and lateness does not move an item's scoring deadline.

The load generator, signed route host and verifier share one process within the
fixed local CPU allocation. When that process is late, it dispatches overdue
offers in catch-up batches. The same offsets therefore do not prove identical
actual arrivals at the server. `driverLagMs` measures scheduled-offer-to-dispatch
delay; HTTP request-start probes can distinguish subsequent server arrival.
Both are different from the intended mean offered rate.

For example, the [baseline curve](baseline/saturation-curve.json) records driver
lag p95/max of 226.25/819 ms at 32 offers/sec and approximately 123.94/320.13 ms
at 128 offers/sec. These delays are included in offered-item latency and remain
part of this local experiment. A backend capacity claim must not silently treat
the planned clock as an independently generated, exact server-arrival clock.

The reported comparison is consequently between the same preplanned trace under
the same recorded local limits, with measured delivery jitter. It is not a
measurement with an external load generator excluded from the resource budget.

## Quota-window alignment and local fallback

The [manifest](baseline/manifest.json) targets 1,000 ms into a 60,000 ms fixed
quota window. The baseline's [actual start receipts](baseline/point-events.jsonl)
record phases of 1,001, 1,004, 1,001, 1,002 and 1,004 ms. Report the same target
phase and the observed alignment error; do not describe millisecond timestamps
as identical without comparing the actual receipts for each revision.

A 60-second arrival interval beginning about one second into a minute crosses a
quota reset about 59 seconds after its start. Its requests can therefore consume
allowances from more than one fixed window. A finite cohort's admissions are not
necessarily bounded by one nominal 120-request allowance, and exceeding that
number in a cohort does not by itself show a quota violation.

The real [rate limiter](../../../../finnor-os/apps/api/lib/rate-limit.ts) selects
the window when each check begins, before awaiting its database operation.
[Authentication](../../../../finnor-os/apps/api/lib/auth.ts) checks the IP bucket
before bearer verification and the tenant bucket afterward; the capability
route adds its own check. These checks can fall in different windows when work
waits. Identical offer offsets and configured limits do not imply identical
admission-window membership. Delayed processing and drain can also cross later
resets. Such effects are part of the observed application behavior, rather than
permission to extend offered-item deadlines.

`NODE_ENV=test` permits the limiter to fall back to process-local counters for
some durable-counter failures. Run-owner review of the completed baseline and
first candidate runtime logs found no fallback messages. This is negative log
evidence, not an independent audit of every counter increment. Retained logs and
their receipt hashes support that observation; the absence of fallback in one
completed run must not be assumed for an additional iteration. The configured
PostgreSQL path alone is insufficient evidence that fallback never occurred.

## Client deadlines are not owner cancellation

The client abort budgets and scoring ceilings retain the current proxy's 20 s
read and 60 s write values. However, the
[disposable signed transport](../../../../finnor-os/scripts/frontier5/x1/authenticated-api-fixture.mts)
constructs a fresh `Request` without forwarding the incoming connection's abort
signal. A harness client timeout therefore does not cancel the actual API owner
through that fixture. The replay does not reproduce full browser/Next.js proxy
transport or its cancellation propagation.

The supported claim is that client waiting and scoring use the retained ceilings
from original offer time. It is not a claim that all corresponding server work
stops at that deadline. The capability owner's separate admission-anchored
deadline is recorded in the admission receipts and never extends the stricter
offered-item scoring deadline. The digest's 60 s deadline is explicitly proposed
for this local qualification; no original digest business deadline was recovered.

## Point boundaries and unresolved outcomes

The boundary gate checks settled tracked client promises and the absence of
canonical jobs in `queued` or `running` state. The
[boundary receipts](baseline/point-boundaries.jsonl) record those observations.
They do not independently establish that every API invocation or transaction
associated with an aborted client has ended. Completed records and database
state also accumulate between load points: a clean active-work boundary is not
a fresh database per point.

`unfinished` means that the recorded evidence does not verify the expected
terminal result at its observation boundary. It includes accepted jobs still
active at censoring and transport failures without a verified terminal result.
It must not be paraphrased as proof that every such item was still executing at
the final censor, or as proof that it never eventually completed.

The [frozen reconciliation rule](reconciliation-rule.json), implemented in the
[separate grader](../../../../finnor-os/scripts/benchmarks/k01_k11_reconcile.py),
also classifies narrowly specified timed-out actions observed still pending with
zero rejection audits as unfinished. The raw classifier's timestamp is an
observation/classification time for those rows, not a verified business terminal
time. The rule preserves raw categories and all timing fields, applies equally
to both revisions, and never adds a success. The raw ledger remains authoritative
for what was observed; a derived category cannot supply a missing later result.

## Latency tails and their denominators

Verified-result latency is conditional on an independently verified result. Its
sample includes both on-time and late correct results, and excludes rejected,
expired and unverified offers. It is not an all-offer interactive p95. Claim
latency is likewise conditional on observing a claim; work still unclaimed at
censoring does not acquire an invented finite claim latency.

Read and action tails must be shown separately, with their sample counts and all
offered-item outcome counts. A combined interactive view can supplement those
class views. An aggregate of reads, actions, digests and capabilities cannot
substitute for the original interactive budget. In particular, a falling
conditional p95 does not establish better service if the verification fraction
also falls or more offers are rejected.

The all-offer on-time fraction, deadline misses and unresolved count remain
necessary denominators. The original numerical interactive p95 budget was not
available, so these observations cannot certify its preservation.

## Fairness coverage

The initial heavy and small capability offers arrive at offsets 0 and 10 ms.
The actual overlap predicate establishes whether the small tenant was waiting
while the heavy handler was active and subsequently received service. It checks
the requested scenario, rather than inferring it from a successful request.

That pair arrives before the later overload develops. Passing it does not prove
sustained fairness throughout a saturated point. The baseline pair passes at all
five loads, but at 128 offers/sec the small tenant group has only 74 of 616 offers
verified correct on time, approximately 12%, with conditional verified p95 of
approximately 49.2 s. The pair predicate must therefore be accompanied by service
fractions, misses and tails for the full tenant group at each load, including
separate read/action results.

BACKGROUND has different coverage: each digest is a distinct original obligation
for a distinct tenant. This prevents an already-digested tenant/day retry from
being counted as new work, but does not create a heavy BACKGROUND tenant with a
large backlog competing against a small BACKGROUND tenant. The tenant mix is
proposed and frozen, not measured production demand. No original numerical
fairness budget was recovered.

## Finite-cohort, arrival-window and elapsed goodput

These denominators answer different questions:

| Metric | Numerator and denominator | Interpretation limit |
| --- | --- | --- |
| Correct on-time cohort per arrival minute | All offered-cohort results verified before their own deadlines, divided by the planned arrival duration | Includes eligible verification during drain; does not establish sustained capacity |
| Correct on-time within arrival window | Results both on time and verified by the planned arrival-window end, divided by that duration | Still a finite run with startup, burst and quota-window effects |
| Correct on-time per elapsed minute through censoring | On-time cohort results divided by elapsed time from point start through censoring | Includes observation/drain time, but excludes setup and alignment between points |

The baseline's highest point illustrates why all three matter: it records 920
correct on-time cohort results, 514 verified inside the arrival window, 121,009 ms
elapsed through censoring, and 496 canonical jobs still active at that censor.
The cohort rate alone is not a stable service rate. Preserve elapsed duration,
drain, arrival-end unfinished work, active jobs at censoring and initial/final
backlog observations alongside the plotted curves.

An oldest-offered-age sample includes time since the scheduled offer. It must not
be relabeled as time spent exclusively inside PostgreSQL's durable queue. The
ledger's queue and claim timestamps provide the narrower observations where they
are available.

## Span distributions, CPU and lock interpretation

The [analysis script](../../../../finnor-os/scripts/benchmarks/analyze-k01-k11.py)
selects SQL, pool-acquisition and transaction events whose completion timestamp
falls inside the arrival window. Operations that begin during arrivals and
finish during drain are excluded from those distributions. Label these as
window-completion samples, rather than complete offered-cohort latency tails.
This selection can omit the longest waits at overload.

SQL elapsed time includes driver queue, transport, server execution and possible
locks. It is not exclusive server CPU or exact lock-held duration. PostgreSQL
wait/blocker probes are instantaneous samples, not an exhaustive lock-duration
trace. SQL category names are heuristic and do not by themselves prove ownership
of a claim transaction. Handler CPU windows are process-shared and can overlap;
they must not be summed as exclusive per-handler CPU.

Process-family RSS samples double-count shared pages and may miss short-lived
Python descendants. They are neither private-memory totals nor proven peaks.
Observation and load-generation overhead consume the same local allocation in
both revisions; verification time includes the observer's own delay.

## Resource, provider and scope limits

The recorded local settings include two worker processes, BACKGROUND concurrency
2, HEAVY concurrency 1, inherited affinity to CPUs 0 and 1, 512 MiB V8 old space
per Node process and PostgreSQL's actual global `max_connections=40` cap. They
do not establish the original production allocation. CPU affinity is not an
exclusive CPU reservation, and a V8 old-space ceiling is not an enforced
aggregate physical-memory cap. No such aggregate cap was available.

The observed pool maximum is 10. The number of distinct pool instances per
process is not directly verified, so a resource receipt's fixed-pool topology
describes the intended configuration. The enforced PostgreSQL global cap is a
separate, observed limit.

The concrete actions are signed explicit rejections; they are not planner-backed
action creation. The capability is native DuckDB over fixed immutable CSV input.
This mix makes no remote model/provider call and does not exercise the shared
compute governor's permits. External quota, provider saturation, model latency
and governor contention are therefore unqualified. Missing provider measurements
must not be presented as fictitious zero-latency provider work.

No comparable production arrival trace or repository definition of eleven
pre-existing K01–K11 cases was recovered. K01–K11 is the task label for this
workstream. Neither a real-handler replay nor passing separate functional tests
establishes that eleven unspecified original certification cases passed.

## A conditional steady-state policy bound

For a sustained repetition of the full frozen mix, 80% of items require signed
API admission. In the long-run tenant pattern, approximately 90% of those belong
to the heavy tenant/IP. Completing the entire mix at rate `T` items/minute would
therefore require approximately `0.8 × 0.9 × T = 0.72T` heavy signed admissions.
The retained 120/minute IP and tenant limit implies approximately
`T ≤ 120 / 0.72 = 166.7 items/minute` under those assumptions.

This is a policy bound for retaining the complete mix and tenant distribution
in steady state. It is not a bound on every finite cohort, whose quota checks
can span resets, or on arbitrary aggregate goodput when signed requests are
refused while digests continue completing. The exact small-sample tenant counts
also differ from the asymptotic 90/10 pattern. A larger digest-dominated aggregate
does not establish preserved interactive service or a 100× improvement under all
the requested constraints.

The baseline first loses all-offer service through unchanged 429 admission limits
at 8 offers/sec. Additional implementation contention appears at greater load.
Distinguish an immutable admission constraint from a removable implementation
contention source when explaining an optimization.

## Repeatability and the strength of a conclusion

Each measured source revision has one replay unless independent repetitions are
explicitly listed. Successive source iterations are not replicates of the same
revision. The results provide no run-to-run variance estimate, confidence
interval, random-order crossover or independent production replication. Exact
input hashes and consistent settings improve reproducibility but do not remove
host noise or establish statistical significance.

Use the [first derived comparison](iteration-1-comparison/comparison.json), its
raw-input and grader receipts, and subsequent separately identified comparisons
as observed local results. Report the constrained 100× target as unproven unless
the original SLO/resource/provider contracts and an adequate qualifying replay
are actually available. None of the limits in this note authorizes relabeling an
unverified item as a success or relaxing a deadline, quota or fairness condition.
