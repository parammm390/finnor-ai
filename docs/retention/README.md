# Versioned source disposition

This change starts from `purgeTenantRetention` and the real artifact-to-memory
producer at baseline `df81c1dbc073de7e28fd7e02e628c6b218d3e02c`. The disposable
corpus uses the repository's Office files and the registered financial workbook
contract. No customer corpus, production deployment, provider deletion, or
production disaster-recovery installation is asserted.

The [policy inventory](../verification/source-disposition-policy.md) identifies
the existing owners and their preservation rules. The
[verification report](run-report.md) records measured results, measured cost
accounting and remaining qualification limits. Implementation and a passing
isolated check are not interchangeable with that evidence.

The [evidence availability record](evidence/README.md) and
[publication incident](evidence/correctness/publication-transfer-incident.json)
identify four original raw plan captures lost during interrupted publication.
Their original aggregate receipts and readbacks remain, but the complete original
plans are unavailable. Those row-visit aggregates cannot now be independently
recomputed from the full plans. Any fresh paired replay is separately labeled;
this document does not claim that replay has passed.

## What a disposition means

| Change | Current-use result | Historical and held material |
| --- | --- | --- |
| Archive a document | Exclude that document from current semantic retrieval and current financial comparisons; regroup surviving eligible sources | Explicit exact-version reads remain governed by their existing owner authorization; bytes, IR, citations and shared vectors are retained |
| Move the current document head | Current retrieval follows the exact new version | An old-version ingestion retry cannot supersede the new version's chunks; historical version reads remain possible |
| Purge an eligible retention class | Apply its existing scrub/delete operation, with one cutoff and transactional journal | Holds, referenced recovery/delivery jobs, historical receipts and reconciliation records retain their existing protection |
| Release a hold | The next eligible purge may apply the existing class rule | Release alone does not invent another erasure policy or erase historical receipts |
| Revoke current access | The normal read owner evaluates current employee, Work, resource and source authority | A retained byte, receipt, hold or lineage edge grants no access |

`computer_artifacts` content is a different owner from immutable
`document_version_contents`. Scrubbing a run's old downloaded payload does not
authorize erasing the document version from which it came. Likewise, the separate
Core Evidence store, M4 encrypted payloads and P3 checkpoints retain their own
policies. Their names are not evidence of an exact document-version dependency.

## Exact dependency identity

[`source_version_consumers`](../../finnor-os/packages/db/migrations/0208_source_disposition.sql)
keys each dependency by tenant, document, immutable version, consumer kind,
consumer ID and part key. It stores the content or anchor hash when that owner
has one. The forward key answers an exact-version impact query; reverse indexes
support a consumer lookup without scanning unrelated retained history.

The tracked owners are semantic chunks, shared embedding-cache associations,
native artifact bytes, IR snapshots, bindings and their exact-version targets,
lineage edges, comments, publication base/local/readback versions, and explicitly
versioned receipt citations. An embedding-cache vector can have several source
associations. Withdrawing one source therefore does not delete another source's
usable vector. Receipt citation ordinals and artifact anchors preserve the part
boundary of a mixed result.

The receipt adapter accepts existing explicit document-version references. It
does not infer a historical version from a title or from arbitrary Work JSON.
Receipt ingestion has its own historical namespace, `receipt:<receiptId>`, with
receipt/action/workflow provenance. Follow the exact-version receipt edge, then
the existing indexed tenant/source-document chunk lookup, to trace that
namespace. Those chunks remain historical receipt memory under the existing
tenant-scoped semantic policy; they are not certified current document evidence.
The human phase-6 conversation context already disables that legacy tenant-wide
semantic index. The signed receipt route's Work checks do not retrofit principal
authorization into internal tenant-only semantic APIs.
Tracking metadata is tenant-isolated and readable by the application; only the
owner triggers/functions can write it. The migrations explicitly revoke both
table DML and function execution inherited from permissive schema defaults.
There is one charged initial backfill, followed by incremental owner writes.

## The read point and concurrent writers

[`lockSourceDispositionTx`](../../finnor-os/packages/db/source-disposition.ts)
uses a tenant-scoped shared/exclusive PostgreSQL transaction advisory lock. A
reader acquires the shared side **before** its owning reads in `READ COMMITTED`.
Archive, current-head, policy and hold changes acquire the exclusive side and
publish their revision and event in the same commit. The purge takes the write
side before reading policy, records one server clock rounded to the precision
the existing JavaScript cutoff calculations preserve, and commits its actual
tombstones with cleanup.

A reader already holding the fence can finish at the earlier authorized point.
A later reader waits for the writer and observes the committed rule. There is
no invalidation TTL or permitted stale-serving interval. This is a consistency
property; a throughput or latency percentile claim requires its own load test.
The fence is deliberately coarse per tenant, so contention is a cost to measure
before deployment.

Remote embedding work does not hold a database transaction open. Ingestion
checks source eligibility before that work and rechecks under the fence before
publishing chunks. Sorted source/version locks serialize publication within the
correct version namespace. Retrying an older version can refresh that historical
namespace without superseding a newer version.

Memory snapshots and operating context recheck the bounded PG result set after
asynchronous assembly. If a member has become ineligible, current retrieval
refills the result before deduplication, including an eligible alternative with
the same content hash. The external-memory provider remains a separate owner;
these checks do not assert deletion of external provider copies.

## Mixed financial results and Work

[`reviewFinancialDocuments`](../../finnor-os/packages/private-equity/src/document-financial-review.ts)
captures the root, current bindings and exact source catalog in one statement
under the fence, authorizes the root and selected resources, and reads native
bytes from the existing artifact owner. It rechecks current membership and
authority after parsing. A changed source set causes a bounded retry and a new
comparison built from the surviving sources. Exact per-source parsing is reused
inside that one authorized invocation; a retry still rereads bytes and pays for
the current checks.

Work retains its saved final outcome and receipt. When the basis changes, the
saved comparison is marked stale and a separate current document-evidence
result is returned. The existing renderer shows that current evidence using its
exact source references. It does not attach the saved valuation to the changed
basis. The stale valuation-brief export remains refused. Exact historical native
downloads continue through their current authorization owner.

The receipt route evaluates active employee status and both direct and legacy
DomainAction Work visibility together with the returned receipt in one query.
Its response is private and uncached. Retention of the receipt does not retain
an employee's former Work access.

The complete Work response, including a valuation download, is bracketed by
current Work visibility and the monotonic source/rights epochs. An intervening
change causes bounded recomputation; a final access denial returns no retained
Work body. Each cut releases its connection before composite owner reads, so
the route does not hold a transaction while acquiring another pooled client.

Native downloads, artifact metadata and artifact inspection GETs acquire their
shared fence before rechecking the current employee and specialized artifact
authorization. The selected bytes, IR, context and exact-version metadata use
that same database client through the owner helpers. The current role is read
from the user record. A signed identity captured before suspension is not reused
as permission after that suspension commits. Mutation endpoints retain their
existing owners and are not wrapped in an outer read transaction.

## Recovery from a pre-change logical snapshot

The existing logical dump/drill owner now captures a consistent snapshot and
stores an independent seal of its exact serialized body. The seal table is not
part of the data dump. Restoring to another database requires the live source
authority to recognize that seal and provide current disposition and rights
metadata. An old dump cannot certify its own current permissions.

Authority separation uses PostgreSQL's canonical cluster system identifier and
database OID. The maintenance connections must be able to read both values;
missing privileges refuse recovery. Equal pairs are rejected even when the two
connections use different network listeners. Distinct databases in the same
cluster remain supported. A physical clone that preserves both identifiers is
conservatively refused as an authority/target pair.

Recovery holds shared source fences on that independent authority through the
target commit. An indexed journal-tail read supplies subsequent archive,
head, policy, hold and actual scrub/delete changes. These are applied before the
target transaction becomes visible. Operational invalidations have no resource
UUID: their existing indexed time-window cleanup is replayed using the exact
recorded purge cutoff. The tail's memory and replay work scale with changes since
the snapshot; this implementation does not batch or page that tail. The restored
cursor receives a new scope, so a browser's
pre-recovery cursor is explicitly refused instead of silently waiting for a
rewound sequence to catch up.

These fences are acquired before the whole target load. Disposition and named
rights writers for the affected tenants wait during that load; shared readers
can continue. Writer latency can therefore grow with total snapshot size.
Online production restore and latency guarantees remain unqualified.

The separate current-rights epoch tracks named authorization-bearing mutations,
including inserted grants and changed Work participants. If those rights changed,
recovery requires a current snapshot; it does not load old grants and hope a
later cleanup repairs them. An unavailable authority, altered snapshot, missing
journal tail, unsupported old snapshot, missing current source version or
disposed job with retained references refuses admission. An active hold
preserves recoverable evidence and confers no read permission.

Private checkpoints, counterexample payloads and cached P4/M3 results do not have
an exact document-version replay contract. Their existing revocation, erasure,
producer and accounting records cannot be rolled back merely because a copied
source epoch looks current. The
[recovery admission owner](../../finnor-os/packages/db/source-disposition-restore-recovery.ts)
therefore compares the sealed snapshot with current rows from 26 named material
owners. This comparison also detects the first private object created after an
empty snapshot. When such material exists, it compares the relevant Work/input
basis, P4 source revisions, exact referenced/query-owned jobs, delivery records
and resource leases. Changed material requires a current snapshot instead of
guessing how to replay another owner's lifecycle.

This gate uses restore-only `SHARE NOWAIT` table locks after the shared source
fences. An active writer causes a typed refusal and releases the transaction;
the gate does not wait while holding an inverted owner lock order. A successful
restore holds those table locks until target commit, so they block writes across
tenants for the maintenance window. Normal producers receive no new broad lock
protocol. Both source and target must have exactly the sealed migration
name/checksum set, checked under the existing migration lock protocol. Arbitrary
out-of-band DDL is unsupported. The row comparisons, migration coverage reads and
lock contention are charged recovery costs.

The live independent authority is a required component, not a backup provider
provisioned by this change. Total loss of that authority is outside this logical
restore implementation. Capture, hashing and loading still process the whole
snapshot; they are charged separately from indexed disposition filtering. The
serializer preserves tested bytea and timestamp precision, including serialized
Buffers and Buffer-shaped JSON. It is not a universal lossless JSON-number/NULL
format for arbitrary database contents. The exercised artifact materialization
owner preserves immutable `(version, parser_schema, semanticHash)` identity.
Recovery of a future parser/chunker upgrade that replaces same-version semantic
chunks is not implemented by archive/head replay and requires its own versioned
migration contract.

## Reproduction owners

The new integration tests are automatically discovered by the existing Vitest
suite and its checked shard partition. Run against an isolated, explicitly
disposable PostgreSQL database using the repository's Node 22 runtime:

```sh
cd finnor-os
node node_modules/vitest/vitest.mjs run \
  tests/integration/source-disposition.test.ts \
  tests/integration/financial-source-disposition.test.ts \
  tests/integration/data-retention.test.ts \
  tests/integration/backup-restore.test.ts \
  tests/integration/encrypted-source-recovery.test.ts \
  tests/integration/computer-execution-fabric.test.ts
```

The [paired driver](../../finnor-os/scripts/retention/paired-cost.mts) requires a
separate baseline checkout at the pinned revision, an administrator connection
to a disposable PostgreSQL instance, and `auto_explain` plus
`pg_stat_statements` preloaded. It creates only databases with the required
`finnor_retention_cost_` prefix. It creates one corpus, clones it for the larger
history, appends only unrelated retained rows, and then clones each size for
baseline and candidate. Ordinary triggers stay enabled during fixture writes.

```sh
node --import=tsx scripts/retention/paired-cost.mts \
  --baseline "$FINNOR_BASELINE_OS" \
  --output "$FINNOR_RETENTION_EVIDENCE" \
  --prefix finnor_retention_cost_proof \
  --group retention_proof_
node --import=tsx scripts/retention/summarize-cost.mts \
  "$FINNOR_POSTGRES_LOG" "$FINNOR_RETENTION_EVIDENCE" retention_proof_
```

`DATABASE_URL` must name that disposable instance. Use a new unused prefix per
run. The driver does not delete existing databases. Its exhaustive independent
readback compares retained payload hashes, exact source/version identities,
eligible mutations and the active hold. Raw nested execution plans, mutation
counts, WAL and index storage must accompany any row-visit result. The earlier
jobs-only negative experiment is retained because the pinned baseline already
had an effective completion-time index.

The original publication does not currently satisfy that complete-plan evidence
requirement: its four unavailable captures are listed in the
[evidence status](evidence/README.md#unavailable-original-captures). These commands
identify reproduction owners, not a way to reconstruct missing historical bytes.
A new run must preserve and publish its own plans and report its own measurements.
