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
Eight lock stripes per class allow independent transition writers while bounding
each dimension's timed count and minimum refreshes to eight contribution rows.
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
renewal cannot preserve authority indefinitely.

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
node --import=tsx scripts/compute-telemetry/paired-pressure-cost.mts
```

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

`finnor-os/verification/compute-telemetry/verification-receipt.json` identifies the
source tree and hashes the fresh result files. The current eight-stripe candidate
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
their existing owners. `source-generators.json` records passing evidence for all
17 source-input checks, including two loader-related failures in the initial
local check and their successful retries with the repository's pinned loader.
No generator or guard was weakened. GitHub automatic approval review rejected
publishing the X3 manifest as a broad source-metadata disclosure, including after
verification that its paths were already public and only two existing hashes
changed. The complete generated fix is prepared locally; the dependent generated
chain remains unpublished. The draft PR's required source checks therefore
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
