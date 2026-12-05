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

## Reproduce the evidence

Run from `finnor-os` with the repository's Node dependencies installed:

```bash
node --import=tsx scripts/compute-telemetry/verify.mts
node --import=tsx scripts/compute-telemetry/verify-collector.mts
node --import=tsx scripts/compute-telemetry/verify-storage.mts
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
publications at each tick. It applies the same source transitions and heartbeat
updates on both revisions. It charges migration/bootstrap, one forced full
repair, additional write cost, timed advancement, durable publication and lease
SQL, vacuum and checkpoint work. Oracle cost is separately visible.

The CPU measure is Linux scheduled CPU nanoseconds from PostgreSQL processes,
not query elapsed time. Negative paired write/maintenance deltas are charged as
zero rather than used as an unearned credit. Claim latency is a separate
concurrent replay of the existing claim SQL and durable claim transaction.

### Evidence scope

The fixture loads the real compute classification, claim fencing, fairness and
control definitions and the complete new migration. Its omitted unrelated
business schema and handlers are listed in the receipt. Logical publication
time is accelerated through a historical interval; this is not a 24-hour live
Fargate trial. Current-time fencing tests exercise real PostgreSQL lock waits
and deadlines separately. Real HTTP drain tests use controlled authentication,
source and heartbeat adapters. Production CloudWatch propagation, managed
database behavior and a full installed release remain separate qualification
steps. The measured ledger, rather than the algorithm's asymptotic complexity,
decides whether the 100× total CPU and unchanged claim-tail targets are met.
