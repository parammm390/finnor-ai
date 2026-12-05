# Maintained compute pressure

This change replaces the repeated eligible/running queue aggregates in
`finnor-os/apps/worker/src/telemetry.ts` with durable transition contributions.
Jobs, handler compatibility, compute cutover, release readiness and the elected
publisher remain their existing authorities. It does not change job admission,
claim fairness, handler dispatch, provider quotas or the pressure formula.

The baseline is commit `df81c1dbc073de7e28fd7e02e628c6b218d3e02c`. The selected
deployment in `infra/deployment/production.contract.json` is AWS ECS Fargate.
`infra/aws/finnor-production.yaml` takes the maximum pressure in each minute;
scale-in requires ten consecutive datapoints below 0.2, and missing datapoints
are non-breaching. Pressure 1 therefore preserves the existing unsafe-scale-in
floor. The four workload classes retain their configured targets and task bounds.

## Measured acceptance status

The current source selects **four stripes, a plain one-pass bootstrap, and named
control programs with a post-lock renewal-expiry proof** for a new qualification
run. This selection is experimental; its full paired CPU and native-claim gates
are pending. The previously measured eight-stripe cohort remains immutable below.

The complete four-stripe 10,000-job cohort now matches all 5,760 paired
publications. Fully charged attributed CPU is 16.177 seconds versus the saved
canonical 52.318 seconds (3.234x); the strict all-database comparison is
23.441 versus 59.582 seconds (2.542x). Main read p99 improves to 16.972 ms,
but native claim p99 is **24.471 versus 23.767 ms, a 2.96% regression**.
That claim gate remains failed. Forty historical proof-budget shortfalls remain
visible. The million-job cohort is still running, so no final successor cost
ratio or production acceptance is claimed. The compact
[`10,000-job summary`](../../finnor-os/verification/compute-telemetry/candidate-four-10000-summary.json)
records these exact accounting bases.

Before scoring, the actual-control-then-live-pool smoke matched all 48
historical snapshots, verified four acquisitions, 48 fenced writes and 96
renewals across eight cold plan caches, and then passed the max-one-connection
current-time qualifier in the same process. Its 149 core and four fault
canonical comparisons matched, with no late healthy result. The
[`preflight packet`](../../finnor-os/verification/compute-telemetry/supplemental/candidate-four-preflight/README.md)
preserves every raw check and the type-only bridge proving identical emitted
JavaScript between the smoke runner and the final typed runner. This smoke
establishes harness behavior, not a shortened performance score.

The complete eight-stripe protocol-v3 result **does not meet the requested
100x total-cost or native-claim p99 gates**. All 11,520 historical paired
publications match exactly, and the million-row current-time safety checks
pass. This remains a draft implementation pending performance qualification
and the generated-input publication blocker described below. The source,
pressure journals, raw process counters, native samples and fault outcomes are
retained even where they fail a gate.

| Gate or measurement | 10,000 jobs | 1,000,000 jobs |
| --- | ---: | ---: |
| Exact paired historical publications | 5,760 / 5,760 | 5,760 / 5,760 |
| Fully charged attributed telemetry CPU, canonical → maintained | 52.318 s → 22.693 s | 3,886.779 s → 54.453 s |
| Attributed CPU reduction | 2.305x | **71.378x — fails 100x** |
| Strict all-database CPU, with no source-work credit | 59.582 s → 29.957 s | 3,895.033 s → 62.707 s |
| Strict CPU reduction | 1.989x | **62.114x — fails 100x** |
| Native claim p99, canonical → maintained | 23.767 ms → 45.719 ms | 2,232.073 ms → 2,294.760 ms |
| Native claim p99 held | **No** | **No; +2.81%** |
| Main aggregate-read p99, canonical → maintained | 29.028 ms → 21.213 ms | 1,412.122 ms → 26.766 ms |
| Aggregate-read p99 during native claims | 17.188 ms → 32.356 ms | 1,089.885 ms → 11.972 ms |
| Historical reads exceeding their recorded proof budget | 40 | 108 |

The last row is retained explicitly: historical exact-cut replay is not a
claim that every observation could have been emitted as a live healthy metric.
The separate real-time acceptance path rejects or retries expired evidence.
Neither the faster read alone nor the runner's older incremental-maintenance
metric is the total-cost acceptance result.

### Million-row CPU ledger

CPU is summed scheduled PostgreSQL process time, not elapsed wall time. These
are the complete recorded phases of the original eight-stripe run; seconds are
rounded here, with nanosecond counters and full precision in the artifacts.

| Charged component | Canonical CPU seconds | Maintained CPU seconds |
| --- | ---: | ---: |
| Queue read and timed eligibility | 3,881.720 | 24.685 |
| Full migration, added index and initial aggregation | 0 | 14.683 |
| Forced canonical repair and verification | 0 | 4.946 |
| Added source-transition and heartbeat phase allocation | 0 | 3.626 |
| Full vacuum, analyze and checkpoint | 1.285 | 0.974 |
| Durable publication writes | 1.170 | 2.089 |
| Lease renewals | 2.370 | 2.445 |
| Lease acquisition and cold publisher takeover | 0.056 | 0.058 |
| Other/background process CPU | 0.178 | 0.947 |
| **Fully charged attributed telemetry total** | **3,886.779** | **54.453** |
| Common source-phase allocation, restored for the strict bound | 8.254 | 8.254 |
| **Strict all-database total** | **3,895.033** | **62.707** |

The actual maintained source-transition/heartbeat phase used 11.880 CPU seconds;
subtracting at most the paired baseline phase's 8.254 seconds leaves 3.626 seconds
of charged added work. This is a disclosed phase allocation, with the limitation
explained in the accounting method below. The strict result takes no such credit.

### Current-time safety and additional cost

The million-row live qualifier retained 1,001,474 physical jobs. Across 133 core
opportunities it accepted 132 healthy results and produced one expected degraded
pressure-1 result for positive old-worker connection evidence. All 153 collected
snapshots matched the physically independent canonical oracle. Five expired
fenced writes and 15 expired postcommit results were rejected; no healthy result
was accepted beyond its database or conservative monotonic deadline.

All 121 dense opportunities were accepted healthy. Their complete acceptance
p99 was 59.091 ms; all core opportunities had p99 159.904 ms. Nineteen additional
transactions and their extra final checks cost 56.144 CPU ms. Projecting that
measured retry rate onto the fixed 5,760-publication schedule adds 2.673 CPU
seconds, giving 68.039x attributed reduction or 59.575x under the strict bound.
That is a labeled stress-rate projection, not another measured 24-hour schedule.

The additional natural-lease-expiry, successor and real backend-interruption
phase produced three healthy results, one degraded pressure-1 result and one
expired-owner silence. Its four collected snapshots matched canonical state.
Both stale healthy and stale degraded writes were rejected, and recovery used a
different PostgreSQL backend. The terminated backend's unreadable CPU tail is
bounded explicitly: fault CPU lies between 65.865 and 975.889 ms. The entire core
live interval used 1,206.119 CPU ms. These supplemental costs remain separate
from the historical ledger and can be added without double-counting nested
retry measurements. They do not turn a failing cost gate into a pass.

The complete audit is
[`paired-integrity.json`](../../finnor-os/verification/compute-telemetry/paired-integrity.json).
[`paired-complete-artifacts.json`](../../finnor-os/verification/compute-telemetry/paired-complete-artifacts.json)
binds the raw and compressed ledgers, pressure rows, native tail and live/fault
receipts by SHA-256. Bootstrap, smaller stripe counts and control-query reuse
are being evaluated separately; none is part of these immutable measurements.

### Supplemental component measurements

The separately metered bootstrap profile found 9.005 CPU seconds in the new
70,295,552-byte time index and 4.578 seconds in the four initial reconciliations.
Each reconciliation scanned the entire source relation, retained one class,
and estimated roughly 250,000 groups where only eight existed. Its sorted
aggregation spilled 18,152–25,952 KiB. The exact native claim query used the
same tenant-due bitmap access path before and after installation. This profile
therefore supplies a concrete grouping-cost hypothesis; it does not establish
the cause of the earlier native-p99 regression. The source-preserving profile,
plans and counters are bound by the
[`bootstrap archive manifest`](../../finnor-os/verification/compute-telemetry/bootstrap-profile-evidence/manifest.json).

The counterbalanced 20,000-job stripe screen completed eight cohorts. All 768
historical comparisons and 384 complete current publications matched canonical
state. Four stripes reduced read-and-timer CPU by 16.0–16.9% against eight in
both orders. Two stripes gave no consistent additional benefit. Both successors
failed the canonical claim-p99 gate in the first order, and passed it in the
reverse order; neither result has been erased or promoted into a full workload
qualification. All 1,920 claim offers, including 293 empty results, remain in the
[`stripe-screen packet`](../../finnor-os/verification/compute-telemetry/supplemental/stripe-screen/README.md).

The separate control screen used the actual helper functions with unchanged
SQL and bound parameters. Naming both publication and renewal programs reduced
that component's all-process CPU by 55.59% and 52.49% in reversed orders. Each
block offered 1,152 writes, 2,304 renewals and four cold successors. After six
preconditioning calls, generic-plan reuse still rejected expired proofs,
publication-conflict waits crossing deadlines, expired leases and stale owners;
the current successor succeeded. This component's additional clock reads,
takeover cadence and helper calls differ from the original cost-only replay,
so its gain is not substituted into the main ledger. Complete outcomes and
scope are in the
[`control-query-reuse packet`](../../finnor-os/verification/compute-telemetry/supplemental/control-query-reuse/README.md).

The full million-row bootstrap screen then measured six fresh cohorts. Plain
one-pass initialization used 9.982 CPU seconds including the index and settling
checkpoint, compared with 13.578 seconds for the unchanged migration. The initial
aggregation itself fell from 4.311 to 1.605 seconds; all thirty canonical,
generation and settings checks passed. Added statistics and a reordered time
index did not establish a total-cost improvement and are not selected. This was
one sequential component screen, not a repeated latency qualification. Its
complete charged costs and exact source variants are in the
[`bootstrap-screen packet`](../../finnor-os/verification/compute-telemetry/bootstrap-screen-checkpoint/README.md).

A subsequent real leadership test exposed a case outside the control screen:
a renewal began while valid, waited on an unchanged locked lease row past its
old expiry, then resumed with the same fence. This established expired-gap
resumption, not simultaneous publishers. The production renewal now materializes
and locks the exact owner row before evaluating its old expiry; heartbeat and
new TTL are assigned only after that proof. Cold and warmed-generic regressions
reject the blocked expired renewal, retain absent authority, admit a successor
with a higher fence, and preserve a renewal that completes while still valid.
The named query identifier hashes these final SQL bytes. The before-failure
receipt and after-fix results are retained in the
[`renewal-expiry packet`](../../finnor-os/verification/compute-telemetry/supplemental/renewal-expiry-lock-wait/README.md).
The earlier control component savings are not substituted for a measurement of
this changed renewal program.

## Exact inputs and time

| Input | Preserved predicate |
| --- | --- |
| Eligible jobs | Requested class, queued, `run_at <= source cut`, non-missing tenant, supported **type and protocol**, required epoch no greater than the current compute epoch, authoritative cutover. |
| Oldest eligible age | Exact PostgreSQL microsecond difference between that cut and the earliest eligible `run_at`; zero for an empty set. |
| Running jobs | Every `running` job in the class, including unsupported protocols, old epochs and expired leases. Only its durable disposition removes the floor. |
| Ready workers | Matching service class, current release and migration head, both worker and release heartbeats strictly newer than cut minus 45 seconds, non-draining, non-null task ARN. |
| Canonical realtime connections | The original sum over the release-qualified ready capacity set. |
| Safety evidence outside capacity | Positive realtime connection evidence on an old, draining or stale worker prevents a healthy pressure below 1. Readiness expiry does not establish that its sockets disconnected. |

`observedAt` is the database source cut, retaining six fractional digits. It is
not the time Node happened to finish the query. A healthy proof expires at the
earliest relevant queued eligibility boundary, ready-worker expiry or five
seconds after its source cut. The publication write checks that deadline against
the database clock. External metric emission also uses a conservative monotonic
deadline, starting before collection, so clock skew or a delayed commit cannot
extend proof validity. A normal crossed boundary retries a fresh cut within the
same publication tick; exhausted retries retain degraded pressure.

## Durable aggregate owner

Migration `0207_compute_telemetry_aggregate.sql` installs contribution rows keyed
by class, stable UUID shard, job type, protocol version and required compute epoch.
Four lock stripes per class allow independent transition writers while bounding
each dimension's timed count and minimum refreshes to four contribution rows.
Initial migration scans all four workload classes in one atomic grouping pass.
It requires all sixteen fresh stripes to be uninitialized at generation zero,
validates transition capture under the source lock, and installs one common cut
at generation one. Runtime reconciliation remains class-scoped.
Statement transition triggers apply grouped old/new contributions in the same
transaction as INSERT, UPDATE or DELETE. Lease-only heartbeats and other updates
that do not affect a contribution leave the counters unchanged. Rollback removes
both the job mutation and its contribution.

The canonical jobs table also supplies the time index. The existing class claim
index reads only queued rows newly due since the last maintained cut. A partial
index ordered by contribution key and exact `run_at` finds the replacement
minimum when the previous minimum is claimed, cancelled, rescheduled or deleted.
There is no second per-job queue table, approximate time bucket, or per-due-job
rewrite. Timed advancement adds grouped contributions and advances the durable
cut even though no source job row changed.

The transition programs are specialized and planned once per database session.
The migration generates the three programs from one reviewed template. Its
UPDATE program materializes one full join of the old/new transition relations:
a plan warmed by a one-row claim must not turn a later bulk update into a
quadratic join.

The aggregate SELECT is a named prepared program whose name contains a hash of
its SQL bytes. The advance function uses a measured generic plan for its bounded
index range. The selected Fargate task definitions keep their existing maximum
of **one database connection per worker**, with a 45-second idle timeout so
30-second heartbeats preserve those plans between minute publications. Task
counts, CPU, memory and database connection limits stay the same. Application
and serverless connection settings are unchanged. A reconnect rebuilds the
programs from source; cached plans are a performance property, never a continuity
or authorization proof.

### Snapshot and concurrency contract

The collector deliberately uses **READ COMMITTED**. It acquires all class lock
stripes before advancing timed eligibility. The next statement sees writers
that committed while it waited. The final aggregate and heartbeat inputs share
one SQL snapshot; the stripe locks remain held through the fenced durable
publication write and commit.

REPEATABLE READ before acquiring those locks is unsafe here: a writer can lock
an unchanged stripe row, commit a newly due job, and remain invisible to the
collector's older snapshot. Advancing past that job could then lose its timed
contribution permanently. The database maintenance functions reject that
isolation mode, and a real pending-writer regression exercises this failure.

No allocated sequence is treated as a committed continuity frontier. Trigger
installation, initialized stripes, format, generation, cut consistency and
nonnegative counter constraints establish the maintained contract. Runtime
application roles cannot directly mutate the projection or alter its triggers.

## Reconciliation and failure

A bounded publication cannot proceed with missing continuity, an invalid count,
a reversed cut or more newly due rows than its advancement budget. Reconciliation
takes the canonical jobs relation lock before rebuilding the requested class,
so an in-flight source writer finishes its trigger before the rebuild reads it.
The original canonical query then checks the rebuilt aggregate in the same SQL
statement snapshot. Only a matching result commits. Lock and statement timeouts
bound the repair; failed repair leaves the existing degraded signal.

The current production advance budget is 4,096 newly due job rows per class per
publication attempt. This is an explicit resource bound, not a sampling limit:
the collector never publishes a partially advanced count. Bootstrap, due work,
reconciliation, additional transition writes and maintenance all belong in the
paired cost ledger.

`TRUNCATE jobs` invalidates the aggregate. Ordinary COPY/INSERT/UPDATE/DELETE
capture runs with ALWAYS triggers. A full consistent database restore carries
the source and projection together; a missing projection requires repair.

Privileged administrative maintenance has an explicit contract: invalidate the
affected class before bypassing capture, and rebuild it from canonical jobs
before re-enabling healthy publication. Checking that triggers are enabled now
cannot prove that an administrator did not disable them, change rows and
re-enable them between observations. This implementation does not claim that
guarantee or require an unverified managed-database event-trigger privilege.
Perform such maintenance under the jobs relation lock in one transaction; a
rollback must restore the source, capture state and projection together.

## Publisher ownership and realtime drain

Healthy and degraded durable publications require the matching class lease,
owner, token, fence and a live database expiry. The writer locks the lease row
and checks expiry after any wait. It checks again after a publication-row
conflict wait. A successor cannot take over while that publication transaction
holds the lease lock. Local leadership also has a monotonic expiry; a hanging
renewal cannot preserve authority indefinitely. Renewal itself obtains the exact
owner row lock before checking its existing expiry, so a lock wait cannot revive
an already expired ownership interval. Its new heartbeat and TTL are computed
after that check. Publication and renewal use SQL-hash-named prepared programs;
acquisition retains its original fencing semantics.

The existing canonical connection scalar excludes old or draining workers. The
new safety guard preserves that scalar for exact comparisons but refuses a low
healthy publication when positive connection evidence exists outside the ready
set. This is an explicit conservative correction to an existing safety gap;
the ledger must not disguise it as equality to the old unsafe low publication.

Graceful drain closes new admission and requests already awaiting authentication
or initial replay. The heartbeat owner records draining state and revokes
readiness, then records a final zero only after response-close cleanup observes
zero streams. A stalled response keeps its positive evidence. The existing
110-second process stop still applies; it does not wait beyond its deadline for
a socket or fabricate a zero. After an ungraceful death with no final zero,
positive stale evidence remains unresolved and conservatively prevents scale-in
until authoritative lifecycle evidence or an explicit operator reconciliation
resolves it. Merely waiting 45 seconds is not sufficient.

Database failure cannot become a healthy zero. A process that still has bounded
local authority may emit the existing degraded pressure of 1 when its database
write fails. A known stale owner stays silent. Missing CloudWatch datapoints
retain the selected deployment's non-breaching scale-in behavior.

The collector and repair owner also capture asynchronous PostgreSQL client
errors between statements. They retain the first connection failure, reject a
callback that returns after connection loss, and destroy the failed client at
release. The scoped error listener remains until the pool restores its idle
listener. Real backend termination checks cover rollback, fresh-connection
recovery and listener cleanup. The new publication fence applies to the new
publisher implementation; the tests do not claim that it retroactively fences
an older unmodified binary. The selected deployment's drain and retirement
contract remains necessary during a rolling release.

## Reproduce the evidence

Run from `finnor-os` with the repository's Node dependencies installed:

```bash
node --import=tsx scripts/compute-telemetry/verify.mts
node --import=tsx scripts/compute-telemetry/verify-collector.mts
node --import=tsx scripts/compute-telemetry/verify-storage.mts
node --import=tsx scripts/compute-telemetry/verify-live-boundaries.mts
node node_modules/vitest/vitest.mjs run tests/unit/compute-control-leadership.test.ts tests/unit/compute-telemetry-sse-drain.test.ts
node --import=tsx scripts/compute-telemetry/verify-candidate-contracts.mts --output=verification/compute-telemetry/local-contract-receipt
```

The original protocol-v3 cost program is retained with its executed source in
the bootstrap-profile archive. Its legacy inline control extraction deliberately
fails early against the new module-level descriptors. Reproduce the current
contender against the immutable baseline with the versioned successor runner:

```bash
node --import=tsx scripts/compute-telemetry/paired-candidate-cost.mts \
  --output=verification/compute-telemetry/local-candidate \
  --baseline-ledger=verification/compute-telemetry/paired-ledger.json.gz \
  --baseline-sha256=0eaa3115d2ae8d30466d79a78cf9a442fab7c0a194e3523cd3310156441d3ff3 \
  --label=four-stripe-one-pass-post-lock-renewal
```

Use new output names. The successor preserves the original canonical cost and
native-tail receipts as historical comparisons, checks their exact bytes and
protocol, and runs a fresh physical canonical oracle for every new candidate
publication. It executes the actual fixed control helpers on the four class
backends and their four cold takeover backends. Exact control invocation counts,
prepared-plan generations and per-process CPU conservation are audited. The
original source-phase allocation and strict no-credit bound stay comparable;
additional candidate source-backend counters are supplementary. This is not a
new contemporaneous randomized canonical/candidate comparison.

The scripts create and remove disposable local PostgreSQL instances. The
publication-fencing integration test additionally accepts a disposable
`DATABASE_URL`:

```bash
node node_modules/vitest/vitest.mjs run tests/integration/compute-telemetry-publication.test.ts
```

The paired runner writes its protocol before scoring: 10,000 and 1,000,000 jobs,
equal class shares, half initially eligible, half delayed across 24 hours with
exact microsecond times, 64 tenants, 1,440 minute ticks and all four class
publications at each tick. Protocol version 3 uses separate PostgreSQL instances
for the measured revision and independent canonical oracle. Both receive the
same exact source trace. The measured instance is pinned to four CPUs; the
oracle uses four different CPUs. Oracle work neither warms the measured
PostgreSQL buffer pool nor enters its process CPU counters.

Each tick performs four real durable job transitions and eight worker/release
heartbeat pairs, representing the selected 30-second worker heartbeat cadence.
The source job IDs are frozen in canonical `run_at,id` order before scoring.
Every replay rechecks status, class, tenant, type, protocol, epoch and exact due
time. Native claim selection is measured separately with the verbatim existing
`CLASS_CLAIM_SQL` plus its durable job/fairness transaction, concurrent with
telemetry. The repair contention sample must observe a real blocked writer;
both p99 and the maximum delay remain visible.

The ledger charges timed advancement, aggregate reads, complete bootstrap,
forced reconciliation, added transition/heartbeat writes, elected-owner lease
SQL, fenced durable publication, cold publisher takeover, full-database
VACUUM/ANALYZE and checkpoint. Whole-process CPU counters span the complete
revision, including background work while the oracle finishes. Component
intervals explain cost; subtracting oracle intervals cannot remove delayed
checkpointer or WAL-writer work. Automatic vacuum and parallel query/maintenance
workers are disabled in both fixtures, and explicit maintenance is charged.
Both fixtures use the same declared 256 MB WAL bound and 128 MB shared buffers.

The CPU measure is scheduled CPU nanoseconds from every PostgreSQL process,
including asynchronous I/O workers. It uses the first field of
[`/proc/<pid>/schedstat`](https://kernel.org/doc/html/latest/scheduler/sched-stats.html);
elapsed time and run-queue wait are separate measurements. The headline cost
charges **all** measured maintenance and background CPU to both revisions. Let
`B` and `M` be their continuous cluster CPU, and `WB` and `WM` their measured
source-transition and heartbeat phase CPU. Baseline telemetry costs
`B - WB`; maintained telemetry costs `bootstrap + M - min(WM, WB)`. This removes
at most the paired baseline source-phase allocation and never credits a negative
added-write delta. It includes shared source vacuum and checkpoint work.
Those phase intervals meter all PostgreSQL processes, so they cannot isolate
delayed telemetry background work retrospectively. The ledger therefore also
reports a stricter all-database comparison, `B / (bootstrap + M)`, with no
common-source credit. Each 100x gate names the accounting basis it uses.
The runner's original incremental-maintenance calculation is retained as a
separately labeled metric, not the headline acceptance result.

Raw counter snapshots and a conservation audit expose the accounting. Pressure
rows are appended as JSONL; each complete revision is checkpointed before native
claim-tail work. Committed gzip artifacts preserve the raw bytes and have both
raw and compressed SHA-256 checksums. The independent audit reads either form.

### Evidence scope

The fixture loads the real compute classification, claim fencing, fairness and
control definitions and the complete new migration. Its omitted unrelated
business schema and handlers are listed in the receipt. Logical publication
time is accelerated through a historical interval; this is not a 24-hour live
Fargate trial. Each pressure row is exact at its recorded source cut. The ledger
also records proof lifetime and observations whose read duration exceeded that
lifetime. Historical rows are never emitted as healthy live metrics. The
current-time control replay measures SQL cost and cannot by itself establish
that those historical rows would have passed a live publication deadline. The
paired publication p99 is aggregate-read latency. Native claim-tail samples
overlap that aggregate transaction; they do not claim to overlap the complete
fenced publisher transaction. The live hook separately measures the complete
collector, fenced write, commit and final freshness acceptance.

Current-time fencing and collector tests separately exercise real PostgreSQL
lock waits and deadlines. A supplemental live hook runs against the million-row
candidate after its historical cost and native claim-tail checkpoints, and
records retries, writes, CPU, accepted/degraded outcomes and freshness. Its
source additions and failure phases are separate from the frozen cost trace.
Real HTTP drain tests use controlled authentication, source and heartbeat
adapters. Production CloudWatch propagation, managed database behavior and a
full installed release remain separate qualification steps. The measured ledger,
rather than asymptotic complexity, decides the CPU and claim-tail gates.

## Correctness evidence

The selected four-stripe source passed the sealed
[`candidate contract gate`](../../finnor-os/verification/compute-telemetry/candidate-four-contracts-sealed/summary.json):
47 assertions across the seven test files, including the new real PostgreSQL
renewal-lock-wait regression. Its 18 transition groups, seven collector cases
and three storage groups also pass, including 1,004 canonical storage comparisons.
All 277 bundled migration entries equal their SQL files byte-for-byte. The
receipt binds 29 direct production, test and fixture sources at both ends of the
run; a pre-existing output directory is refused. These functional results do
not substitute for the pending full performance qualification.

`finnor-os/verification/compute-telemetry/verification-receipt.json` identifies the
source tree and hashes the original eight-stripe result files. That candidate
has 46 passing tests across seven files: 22 existing full-schema compute-plane
integration cases, six real publication-fencing cases, three existing pressure
contract cases, 13 lease/publisher/real-HTTP drain cases, and two full-schema
runtime-role cases. The complete 277-migration lineage and seed were exercised.
The five selected-deployment release-policy cases also pass.

Separate SQL/collector checks cover 18 transition scenarios with 31 canonical
publications, seven production collector cases, 1,004 seeded comparisons of all
canonical dimensions and minima, and a warmed-plan 10,000-row bulk update.
The app-role regression includes the historical default EXECUTE grant: new
maintenance functions are explicitly revoked from both runtime roles before
the narrow worker grants. Real application enqueue and worker collection pass
through the actual RLS boundary.

The 10,000-row live safety receipt records 139 opportunities: 136 healthy,
two degraded at pressure 1, and one expired-owner silence. All 151 independent
same-statement canonical comparisons matched. Eleven expired fenced writes
were rejected and one postcommit expiration obtained a fresh cut. No accepted
healthy event exceeded its database or monotonic deadline. Its dense window
offered 121 publications at 50 ms intervals and accepted all 121; 32 near-term
arrivals were spaced 172,800 microseconds apart. Observed p50 was 11.272 ms and
p99 was 74.602 ms, including canonical verification and the final database
clock/lease check. This is a live safety fixture, not a million-row CPU result.

The strict isolated collector typecheck passes with `strict` and
`noUncheckedIndexedAccess`; `static-guards.json` records its exact two-file scope.
The whole-project TypeScript process on the original host was killed with exit
137 before diagnostics under a 4 GiB Node heap limit. Later GitHub source jobs
ran the full backend compiler without diagnostics, then failed their generated
source-input checks. The wrapper does not print a standalone compiler exit code;
that clean output does not turn the failed aggregate CI job into a pass.

The seven affected inventories and source manifests were regenerated through
their existing owners. The private review packet's `source-generators.json`
records the official migration bundler, six source generators and all
17 unchanged source-input checks passing with the pinned Node 22.22.3 and
tsx 4.23.13 loader: 24 successful commands. The stale bundle caught after the
new SQL selection and its correction remain in that private receipt.
No generator or guard was weakened. GitHub automatic approval review rejected
publishing the X3 manifest as a broad source-metadata disclosure, including after
verification that its paths were already public and only two existing hashes
changed. The complete generated fix is prepared locally; the dependent generated
chain remains unpublished. The complete seven-file patch and its checksums are
preserved in the private generated-input review packet. The draft PR's required source checks therefore
remain blocked, independently of the performance qualification.

## Earlier attempts and recovery

`prior-run-observations.json` preserves reported values from the earlier
64-stripe experiment. The completed 10,000-job comparison matched 5,760 pressure
rows and reported 1.69x lower charged CPU, but claim p99 increased from 60.3 ms
to 125.9 ms. Repeated diagnostic tails also failed that gate. The million-row
canonical schedule completed, and the maintained replay reached 1,320 of 1,440
ticks without a mismatch before the execution host was replaced. Its final
total cost and claim-tail result were not recovered.

The original raw files were lost. Their retained summaries are incident records,
not replacement raw evidence. Source was restored from already-uploaded GitHub
objects and all functional receipts were regenerated. Version 3 also corrects
the old harness's shared oracle cache/background-CPU attribution and heartbeat
cadence limitations. The eight-stripe candidate reduces measured timed-minimum
fanout while retaining independent writer stripes; the same final performance
gates still apply.
