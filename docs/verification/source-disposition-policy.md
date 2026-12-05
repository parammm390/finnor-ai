# Source disposition: existing retention policy and reachable owners

## Pinned basis and scope

The discovery baseline is `df81c1dbc073de7e28fd7e02e628c6b218d3e02c`.
This inventory describes the code at that revision, followed by the explicitly
identified repairs in this change. It is not evidence of a deployed production
policy or of a particular customer's legal requirements.

The entry point is
[`purgeTenantRetention`](../../finnor-os/apps/worker/src/handlers/purge-retention.ts).
The registered `purge_retention` worker invokes it every 24 hours per tenant.
Its physical delivery contract is `HEAVY`, tenant-scoped, coalescible and locally
idempotent. The handler uses a single database transaction. A failed attempt
rolls back all of its changes; queue recovery owns the original delivery.

## Current disposition and preservation matrix

| Owner | Eligibility at the baseline | Removed or scrubbed | Retained |
| --- | --- | --- | --- |
| `calls` | `created_at` older than the `messages` cutoff; no class hold and no active `call` hold | Transcript, phone numbers, recording URL; raw JSON becomes `{}` | Row identity, timestamps and other fields |
| `messages` | `sent_at` older than `messages` cutoff; no class hold and no active `message` hold | Whole eligible row | Other messages |
| `jobs` | Completed, old completion time, exact payload `tenantId`; no class/job hold; no wake claim | Whole eligible job | Wake-linked causal evidence; other statuses |
| `computer_artifacts` | Old creation time; no `computer_artifact_content` class hold | `content` and `storage_ref` become null | ID, run/step identity, MIME, hash, size, metadata and timestamp |
| `llm_calls` | Old creation time; no `model_records` class hold | Whole eligible row | Other rows |
| `operational_deltas` | More than seven days old, independently of business retention | Invalidation rows | Tenant sequence cursor; old clients must resync |
| `action_log`, `business_events`, decision receipts | Explicitly excluded | Nothing | Audit/event history and receipt evidence; receipts keep their owner's existing finalization/update lifecycle |
| `inbox_events` | Explicitly excluded | Nothing | Provider IDs/hashes for reconciliation |

`tenant_data_retention_policies` defaults to 90 days and permits 30–3,650 days.
`tenant_retention_policies` overrides individual classes with 1–3,650 days and
`legal_hold`. Active resource holds have `released_at IS NULL`. The current
resource-type constraint allows `call`, `message`, `job`, `work`, `m4_search` and
`p3_checkpoint`. It does not provide a generic source/document/chunk hold type.

The purge has no existing authority to erase semantic embeddings, evidence source
versions or chunks, document versions, document content, artifact IR, Work
evidence, research hits or conversation memory. A document being archived, a
source being superseded and a byte payload becoming retention-eligible are
different rules. This change does not invent a document retention period.

## Source-linked memory producers

[`ingestMemory`](../../finnor-os/packages/memory/src/ingest.ts) is best-effort and
is called through two production source owners:

| Source | Exact identity | Content and version boundary |
| --- | --- | --- |
| Finalized receipt | `receipt:<receiptId>` | Receipt objective plus finalized actual result; provenance carries receipt, action and workflow run IDs. Historical receipt itself is retained. |
| Materialized Office/PDF artifact | `artifact:<documentId>` | Exact `documentVersionId`; text from IR nodes, capped at 1,048,576 characters; semantic hash and untrusted-evidence provenance. |

See the
[`receipt ingestion owner`](../../finnor-os/packages/workflow-runtime/src/memory-ingest.ts)
and
[`artifact materialization owner`](../../finnor-os/apps/worker/src/handlers/materialize-artifact-version.ts).
Semantic ingestion stores active/superseded embeddings. Supersession is not byte
erasure. Versioned semantic retrieval checks the current document head.

The separate
[`evidence corpus`](../../finnor-os/packages/memory/src/evidence.ts)
owns immutable source versions, bounded chunks and reproducible research hits.
It is distinct from both the semantic embeddings store and the operational event
ledger. There was no source-retention/disposition mutation API in that package at
the pinned baseline.

## Recovery and legal holds with existing owners

### Counterexample search payloads

[`purgeExpiredPayloads`](../../finnor-os/packages/private-equity/src/counterexample-search/store.ts)
erases expired M4 encrypted payloads in batches of at most 128, with `FOR UPDATE
SKIP LOCKED`. Search holds, associated Work holds and the `m4_evidence` class hold
block erasure. Record hashes, search metadata, events and allocations remain.
The database independently guards deletion in
[`0166`](../../finnor-os/packages/db/migrations/0166_m4_counterexample_search.sql).

### Branch checkpoints

The
[`checkpoint owner`](../../finnor-os/packages/private-equity/src/branch-fabric/checkpoint.ts)
reports `RECORDED`, `REVOKED`, `EXPIRED`, `ERASED` or `UNAVAILABLE`. Owner revocation
preserves the encrypted bytes until permitted cleanup. Cleanup is bounded to 128
payloads and permits erasure after expiry or explicit revocation, subject to
checkpoint, Work and class holds. Immutable history and accounting liabilities
remain. The database independently guards deletion in
[`0167`](../../finnor-os/packages/db/migrations/0167_p3_checkpoint_lifecycle.sql).

Checkpoint restore rechecks current input and Work basis, rights revision, owner,
branch/generation, original binding, result/check origin, revocation, expiry,
ciphertext authentication and hashes. It has no direct document-version foreign
key: source/owner bindings are incorporated in its input/scenario digest. A new
source dependency claim must prove that link; it cannot be inferred from the
word "checkpoint". A hold preserves bytes but grants no read or restore right.

### Logical database snapshots

[`backup.ts`](../../finnor-os/packages/db/backup.ts) enumerates all base tables and
reads their rows. At baseline its dump has no schema-wide repeatable-read
transaction. Restore truncates the dump's table set and inserts with
`session_replication_role=replica`, so ordinary triggers do not reconstruct
lineage or enforce post-snapshot dispositions during the load.

The baseline restores copied rules and copied content together, with no
independently current disposition journal, restore filter or admission check.
The old snapshot therefore cannot itself prove later restrictions are enforced.

Actual callers are the logical restore drill and integration test. Comments that
call this an active production `backup_db` pipeline are stale: Scope 2 runtime
certification explicitly forbids registering that retired job and requires its
old handler file to remain absent. No deployed backup provider is claimed here.

## Retention repairs in this change

The handler takes the shared source-disposition protocol's **write** fence before
policy reads. Policy and hold mutations use that protocol too. One database
timestamp defines every data-class cutoff and the seven-day operational window.
The disposition revision and actual cleanup records commit with the mutation.
An interrupted transaction publishes neither its rule cut nor partial erasure.
The purge journal also records its exact millisecond server cutoff, matching
the existing JavaScript Date-based retention owner. Recovery replays the
seven-day operational-delta deletion from that cutoff through the existing
indexed purge function, then rotates the replay cursor scope. Operational
invalidations use this time-window replay, not per-row UUID tombstones.

The completed-job predicate still uses the original exact JSON payload tenant
match. Newer jobs also have a durable `tenant_id`; the old comment claiming that
column was absent was corrected. A durable tenant mismatch fails closed.

Completed jobs now remain if referenced by any of the current FK owners:

- `work_wake_claims`;
- `job_delivery_attempts`;
- `compute_resource_leases`;
- `p3_requests`;
- `p3_resource_intents`;
- `capability_runs`;
- `legacy_provider_job_retirement_dispositions`.

At baseline only wake claims were excluded, so an eligible completed job with a
delivery/recovery child could abort the entire purge with a foreign-key failure.
No cascading delete is introduced. A narrowly scoped, security-definer Boolean
function detects preservation without granting the worker access to another
employee's private P3/capability rows. It verifies the exact current tenant,
returns no child content and has only explicit application/worker execution grants.
Journal and lineage writer functions also explicitly revoke permissive default
execution grants. Foreign keys remain
an independent fail-closed barrier for a racing or newly added reference owner.

An active Work hold now protects a computer artifact through the actual
tenant-constrained foreign-key chain `computer_artifacts.run_id` →
`computer_runs.work_id`. Unbound artifacts do not acquire a guessed Work.

The index migration adds pending-scrub partial indexes for calls and computer
artifact content, an exact completed-job payload tenant/time index, an active
hold index, and missing job-reference indexes. Existing message-time,
LLM-time, wake-key and delivery-history indexes are reused. These indexes are
storage and write-maintenance costs and must be included in comparison results.

### Current-rights admission for logical recovery

The new
[`0210 rights fence`](../../finnor-os/packages/db/migrations/0210_source_disposition_rights_fence.sql)
records a monotonic tenant epoch when named authorization owners insert/delete
rows or change the explicitly listed authorization fields. The inventory covers
canonical employee status and role, native authority revision/roles/grants,
Work participant and instruction ownership, mutable receipt/action/run Work
links, private conversation ownership,
identity account/profile and team/location bindings, tenant vertical, provider
source scopes and their evidence bindings, PE source links used by generated
exports, and X1 source grants, mandates and subject consent. Document ownership
and provider identity participate separately from archive/current-head rules.

This is a newly introduced dependency tracker, not an assertion that the native
authority revision already covered those owners. In particular, changing a Work
participant or disabling an integration source scope did not necessarily change
the preexisting `authority_states` row. Application and worker roles can read
their tenant epoch; explicit DML revocation removes permissive schema defaults,
so those roles cannot reset the tracker to make an older snapshot look current.

The trigger takes the exclusive source-disposition transaction fence before
publishing its epoch. Recovery holds the shared fence on the independent live
authority through target commit. The
[`rights admission check`](../../finnor-os/packages/db/source-disposition-restore-rights.ts)
requires the new snapshot metadata and one exact current epoch lookup per tenant.
A changed or unavailable authority refuses restoration with
`RESTORE_CURRENT_RIGHTS_REQUIRED`; it does not silently copy old grants or build
a second authorization graph. A snapshot taken before this migration also
refuses admission. Grant and consent expiry dates retain their absolute values,
and existing readers continue to evaluate their clock-based validity predicates.

The current recovery implementation acquires those shared fences before loading
the target snapshot and holds them throughout the load. Source disposition and
named authorization writers for the affected tenants wait until target commit;
other shared readers can continue. The wait can therefore grow with the entire
snapshot, even though disposition filtering uses indexes. No online-restore
throughput or latency guarantee is established by this implementation or its
small correctness fixture.

Routine non-authorization fields do not increment this epoch. Creating a new
authorization-bearing Work, source or grant does increment it; recovery then
requires a current snapshot. There is no authority-graph refresh in this change.
The epoch adds an indexed metadata write to each tracked mutation. Its restore
counter reports epoch rows returned, not physical database/index row visits;
physical work must be measured separately by the performance harness.

### Composite Work reads

The Work detail route reads its aggregate, current financial review and outcome
pack through existing owner transactions. Holding a separate pooled transaction
around those owners would exhaust a one-connection pool. Instead, the route now
brackets each complete response attempt with two short `READ COMMITTED` cuts.
Each cut acquires the shared source fence and reads the canonical active employee
and Work participant predicate together with both disposition and rights epochs.
Only equal epochs admit the assembled response. A committed revoke/regrant or
archive/unarchive also changes the monotonic epochs, so restoring the same final
row values does not admit an older intermediate result.

Reconciliation stays before these read attempts. A change causes the entire
response to be recomputed, up to three attempts, then an uncached 409. A current
visibility denial remains 404. The bracket covers the desk view, aggregate,
mixed-source review, outcome pack and valuation download, including early
response branches. It does not add a result cache, an authorization TTL, or a
new grant; exact resource and time-bound authorization remains with each existing
owner. Each cut adds two indexed epoch lookups and a visibility read.

### Snapshot integrity and serialized payloads

The new
[`snapshot seal owner`](../../finnor-os/packages/db/source-snapshot-seal.ts)
hashes the captured logical snapshot and stores its ID/hash with the independent
live authority. The
[`seal table`](../../finnor-os/packages/db/migrations/0211_source_snapshot_seals.sql)
is administrative, immutable and excluded from the data snapshot. Recovery
rejects an unrecognized or modified snapshot before publishing restored data;
a copied rights epoch alone is not proof of its original contents. This receipt
depends on the independent authority remaining available. It is not an external
backup provider, a cryptographic signature, or a production disaster-recovery
deployment.

The authority must also be a different database. Recovery compares PostgreSQL's
cluster system identifier and database OID, so a second TCP listener or a Unix
socket cannot make the target appear independent. If either connection lacks
permission to read that canonical identity, recovery fails closed; connection
addresses are never a fallback. Different databases in one cluster remain
supported. A physical clone with the same cluster identifier and database OID is
conservatively refused.

The logical snapshot uses a connection-local temporal parser so PostgreSQL
microseconds survive capture and JSON serialization. Restore consults actual
column types before reconstructing serialized bytea Buffers and validates their
shape and every byte. A Buffer-shaped JSONB value remains JSONB. Normal arrays
and generated columns retain their separate restore handling. The source replay
must serialize the snapshot before restore and compare actual recovered bytes,
not only row counts or in-memory JavaScript values.

These changes do not make the existing logical dump a universal lossless
serializer: native `pg` JSON parsing still does not distinguish SQL NULL from a
JSON null result, and arbitrary JSON numerics outside JavaScript's exact range
need a separate lossless representation. The exactness claim for this task is
bounded to the exercised corpus and independently read source payloads. Full
snapshot capture/load and its digest remain proportional to the entire snapshot;
indexed disposition admission/filtering is a separate cost.

### Current private recovery owners

Document dispositions and authorization epochs do not describe every private
recovery owner. A checkpoint can be revoked or have its ciphertext erased while
the document epoch stays unchanged. Restoring its earlier payload and omitting
its revocation would incorrectly recreate access. The same issue applies to
M4 payload lifecycle, producer currentness and outstanding worker liabilities.
These owners have no proven document-version replay contract in this change.

The
[`private recovery admission guard`](../../finnor-os/packages/db/source-disposition-restore-recovery.ts)
therefore compares their actual current rows with the sealed snapshot on the
independent live authority. This is a restore-only check. It adds no trigger,
counter, transaction wrapper or lock to ordinary private-owner writes.

| Comparison scope | Exact SQL owners |
| --- | --- |
| P3 evidence, checkpoint bytes, revocations and resource obligations | `p3_artifacts`, `p3_requests`, `p3_checkpoint_payloads`, `p3_checkpoint_revocations`, `p3_resource_intents` |
| M4 lifecycle, evidence, encrypted bytes and accounting | `m4_searches`, `m4_records`, `m4_payloads`, `m4_events`, `m4_allocations` |
| P4 retained acquisition, runtime and derivation material | `p4_acquisition_attempts`, `p4_runtime_manifests`, `p4_queries`, `p4_handles`, `p4_plans`, `p4_derivations`, `p4_dependencies`, `p4_nodes`, `p4_witnesses`, `p4_checks`, `p4_attempt_events` |
| M3 query state, publications and associated retained evidence | `m3_queries`, `m3_events`, `m3_publications`, `m3_dependencies`, `m3_branch_reviews` |
| Current producer state when any of the preceding material exists | The material's `works`, all of those Works' `work_inputs` and `work_plan_revisions`, their `input_received`/`recovery_input_received` events, and all `p4_source_revisions` in the protected tenants |
| Durable worker admission and resource liabilities | Exact P3/M4 head/resource `job_id` references, both current and captured P4/M3 jobs matching the actual query/principal/tenant/type contracts, their `job_delivery_attempts`, and every `compute_resource_leases` row in the protected tenants plus directly linked job leases |

The material comparison runs even when the snapshot contains no such rows. A
first checkpoint, search, publication or liability created after an empty
snapshot is therefore a change, rather than evidence that the old empty result
is still current. The native resource owners do not consistently populate
`job_id`, so the lease comparison conservatively includes the protected tenant's
whole lease history. It does not infer a resource owner from a query identifier.
The P4/M3 job check compares membership on both sides, including a newly queued
job for an otherwise unchanged query. These broader comparisons can require a
new snapshot after an unrelated change within the same protected tenant.

Recovery first acquires the existing tenant source shared fences, then obtains
`SHARE` table locks with `NOWAIT` on the 26 named material tables. If any material
exists, it also obtains those locks on the eight producer/worker tables. An
already active writer causes `RESTORE_CURRENT_RECOVERY_REQUIRED` with reason
`current_recovery_busy`; recovery rolls back and releases the acquired locks.
It never waits for those table locks while holding the source fence, avoiding a
new wait cycle with an owner that already holds a row and is waiting for that
fence. New writers wait once the maintenance locks are held. The locks remain
through target commit and cover whole tables across tenants, even though row
comparisons select only the protected scope. Read-only queries can continue;
this is not an online restore latency claim.

Exact comparison uses query-local temporal parsers matching snapshot capture,
byte-buffer normalization and order-independent whole-row hashes. It preserves
duplicate multiplicity and rejects a changed row, missing table or incompatible
row shape. Private rows must not disappear through principal-scoped RLS:
`row_security=off` makes an insufficient maintenance authority fail instead of
accepting an apparently empty result. A changed owner gives reason
`current_recovery_changed` and requires a current snapshot. Recovery does not
copy a newer encrypted object into an older snapshot or discard a revocation to
make the snapshot pass.

Both the live source and target also compare the sealed snapshot's complete
`_migrations` name/checksum set against their current migration history. The
guard requires nonempty, unique names with valid source SHA-256 values, takes
the existing migration owner's shared advisory lock without waiting, and locks
the migration tracker table with `SHARE NOWAIT` through publication. Missing or
mismatched coverage fails closed. This verifies the repository's reviewed
migration history; out-of-band schema edits are not certified by that history.
It adds no new migration or private-owner epoch format.

An artifact-only snapshot without these protected owner rows can still apply
the supported document/archive and retention overlay. A snapshot containing
producer material requires its current producer rows to match; the guard does
not pretend that replica-mode document replay also ran P4 invalidation triggers.
External M1 filesystem publications, encryption keys, processes and runtime
resources remain with their existing live owners. Exact SQL comparison is not
a general physical recovery or point-in-time recovery guarantee.

This safety check costs current owner reads, snapshot filtering/hashing, schema
coverage reads and maintenance lock duration. The returned-row counter is added
to `authorityRowsRead`; target migration rows are reported separately as
`targetSchemaRowsRead`. These are logical counts, not physical database row
visits. Query plans, scans, index work and elapsed maintenance time must be
charged separately. Full private history and tenant lease comparison can grow
linearly and cannot support an all-inclusive 100× scaling claim by themselves.

## Verification inventory and limits

[`data-retention.test.ts`](../../finnor-os/tests/integration/data-retention.test.ts)
covers eligible/held jobs, unchanged delivery and lease records, a principal-private
P3 reference, repeated cleanup, exact held payload preservation, active resource
holds and class hold/release. It also creates a real unmatched inbox event through
`receiveInboxEvent`, ages that event and its open reconciliation case beyond the
retention window, and compares every stored field after an effective purge and a
duplicate replay. The existing computer-execution integration covers
an exact active Work hold through the real run/Work foreign keys, then
content/locator scrubbing after release with immutable hash/metadata preservation. The existing
heavy-worker-drain replay exercises the registered worker and process recovery.

The separate
[`encrypted-source-recovery.test.ts`](../../finnor-os/tests/integration/encrypted-source-recovery.test.ts)
uses actual signed P3 prepare/submit/checkpoint/revoke owners and the registered
native worker/checker. Its independent readback verifies the decrypted state,
exact held ciphertext, immutable artifact history, owner refusal after
revocation, and erasure after hold release. A restore racing an uncommitted
owner revocation receives the nonwaiting busy refusal and leaves target bytes
unchanged. A fresh revoked-and-held snapshot restores its exact ciphertext and
hold while the restored owner still refuses resume. Earlier empty, pre-revoke
and pre-erasure snapshots refuse admission. The
[readback receipt](../retention/evidence/correctness/encrypted-recovery-readback.json)
records the measured payload hash and dispositions. This exercises P3; it does
not claim an independently executed encrypted M4 or external M1 recovery drill.

Passing those checks alone does not establish every consumer readback, freshness,
the 100× row-visit target, or old-snapshot recovery. Those require the paired
source-disposition replay and its independent receipts. Performance results must
include downstream cleanup, restore filtering, new indexes and lineage cost.
