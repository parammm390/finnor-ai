# Source disposition verification report

The separately labeled [fresh replay report](replay-report.md) records new purge,
recovery and signed consumer executions with their own corpus and captured plans.
The measurements and identities in this report remain the original historical run.

## Result and acceptance boundary

The implementation adds exact source-version dependencies, a current-read
disposition boundary, mixed-source recomputation, and admission/filtering for the
repository's logical recovery owner. The original locally measured recurring-purge subtest exceeded a
100× reduction at 100× unrelated history: **100,274 → 318 measured
executor-visible scan visits, or 315.33× fewer**. Its exact retained readback matched
the pinned baseline at both corpus sizes.

**The all-inclusive 100× objective is not established.** Whole-snapshot capture,
loading, schema admission and exhaustive verification remain charged work. The
baseline had no behavior-equivalent safe recovery filter, and the signed
consumer journey is not a matched baseline/candidate scaling experiment. These
facts prevent turning the purge ratio into an end-to-end performance claim.
No production latency percentile, deployment, external-provider deletion,
mounted-browser validation or universal disaster-recovery guarantee is claimed.

The discovery baseline is
`df81c1dbc073de7e28fd7e02e628c6b218d3e02c`. The
[architecture](README.md) and [policy inventory](../verification/source-disposition-policy.md)
explain each existing owner and its allowed mutations. Original receipts and
readbacks accompany the numbers below; four complete original execution-plan
captures are unavailable after the publication incident described next.

## Publication incident and evidence status

The original local measurement executions, plan parsing and retained-result
validation completed before publication. Two GitHub blob creator calls remained
pending for 3,705.7 seconds and 3,869.7 seconds before interruption without a
response. During publication, executor scratch storage reset; the resumed agents
found the original raw files and their temporary payload stores absent. Blob
lookups using the four known original Git SHA-1 values returned 404 Not Found.

The [evidence availability record](evidence/README.md) and
[incident inventory](evidence/correctness/publication-transfer-incident.json)
identify the missing captures by path, byte count and known hash. **The original
row-visit aggregates cannot now be independently recomputed from their complete
execution-plan trees.** Their numeric receipts, source IDs, historical manifests,
readbacks and tests are preserved without rewriting them as fresh measurements.
An identical reconstructed Git tree identifier describes metadata only and does
not recover missing blob contents. No synthetic replacement traces were created.

A separately labeled fresh paired replay is separate work. This report asserts
no passing outcome from it and does not combine its future measurements with the
historical results below. A new replay cannot retroactively supply the original
raw captures.

## Corpus and measurement identity

The final paired run starts from one disposable seed. The 100× database is cloned
from that seed and receives only unrelated retained history. Each size is then
cloned for the pinned baseline and candidate. Affected sources, immutable
versions, affected row IDs, timestamps and active hold are therefore identical
across implementations and sizes. Ordinary fixture-write triggers remain enabled.

| Corpus member | 1× history | 100× history |
| --- | ---: | ---: |
| Unrelated, retained completed jobs | 1,000 | 100,000 |
| Unrelated, already-scrubbed computer artifacts | 1,000 | 100,000 |
| Old eligible jobs | 8 | 8 |
| Active held job | 1 | 1 |
| Old eligible artifact payloads | 8 | 8 |
| Real Office sources / semantic chunks | 2 / 11 | 2 / 11 |

The retained artifact cohort has a separate action/run and distinct second-source
bytes and hash. It does not reuse the affected source's ownership chain. Source
document `aa20b98d-5fc3-465c-bee2-1d92eec359ac`, exact version
`a14cb7b3-dff2-4273-af14-8247a1494071`, is the withdrawn source in the recovery
replay. The surviving source is document
`02746637-2b1c-4071-b61d-b8851ee6e129`, version
`dd6e9034-b869-4388-95ea-97b0f2bedfba`.

The final paired environment is PostgreSQL 18.4, Node 22.22.3, `fsync=on`, with
`auto_explain` and `pg_stat_statements` preloaded. Both instrumented revisions use
the same administrator/superuser/BYPASSRLS role to capture nested plans.
Independent correctness tests use restricted application and worker roles. The
performance sample is not a production worker-role latency result.

The [measurement manifest](evidence/final-corpus/environment.json) records exact
file SHA-256 identities at that run. Later authorization and restore fixes have
separate correctness identities; this historical manifest is deliberately not
rewritten. The measured purge handler, source-disposition helper, memory owners
and migrations 0207–0211 still match those hashes.

## Paired recurring purge result

| Measurement | Baseline 1× | Candidate 1× | Baseline 100× | Candidate 100× |
| --- | ---: | ---: | ---: | ---: |
| Executor-visible scan visits, including nested statements | 1,274 | 318 | 100,274 | 318 |
| Computer artifact scan visits | 1,008 | 8 | 100,008 | 8 |
| Physical mutation rows | 16 | 34 | 16 | 34 |
| Instrumented purge duration, one sample, ms | 52.091 | 80.811 | 99.879 | 50.234 |
| Independent retained readback rows returned | 2,023 | 2,023 | 200,023 | 200,023 |
| Phase cluster WAL LSN delta, bytes | 262,368 | 18,792 | 330,856 | 330,288 |

All four runs delete the same eight eligible jobs and scrub the same eight
artifact payloads. The held job, unrelated retained history, source versions,
chunks and artifact metadata remain. Job and artifact digests match exactly
between baseline and candidate at each size. The candidate's additional 18
mutations pay for its epoch/event/tombstone records; they are not hidden from the
comparison. The ratio is 4.01× at 1× history and 315.33× at 100× history.

The metric sums scan output and rows removed by filters/rechecks, multiplied by
actual loops, across captured top-level and nested plans. It does not count
invisible MVCC tuples or individual B-tree comparisons. PostgreSQL rounds some
per-loop averages. Mutation rows, index storage and WAL are separate measures.
Parent and nested buffer counters are not added because that would double-count
nested work. WAL deltas are cluster-wide observations during each phase, not
query-exclusive bytes. Single instrumented timing samples are not latency
distributions and the smaller candidate sample is slower.

Sources: [scan summary](evidence/final-corpus/paired-row-visits.json),
[original plan availability](evidence/README.md#unavailable-original-captures),
[baseline 1×](evidence/final-corpus/baseline-1.json),
[candidate 1×](evidence/final-corpus/candidate-1.json),
[baseline 100×](evidence/final-corpus/baseline-100.json), and
[candidate 100×](evidence/final-corpus/candidate-100.json).

The earlier [jobs-only negative experiment](evidence/jobs-only/README.md) is
retained: its baseline already had an effective completion-time index and visits
went from 258 to 285, not down by 100×. That exploratory experiment is not the
same-ID paired proof above and does not support a scaling claim.

## Independent surface readback

The [concrete surface receipt](evidence/correctness/surface-readback.json) records
the actual signed-route bodies, exact version/chunk identities, byte and IR
hashes, current retrieval results, retained receipt citations and active hold
rows. This correctness fixture has its own IDs; it is not relabeled as the
paired scaling corpus.

Its withdrawn source is document `91e9962f-b2d1-4d74-ac3b-71db39251e54`, exact
version `c4bc443e-ad86-42c6-9b7b-31da6753b143`. The eligible source is document
`a1d1f7fb-29b9-4d62-a240-8a578c3262c3`, version
`999d2b4b-8122-49c1-9bc0-ca3d75e1ec65`.

| Reachable surface | Observed readback after archive |
| --- | --- |
| Semantic retrieval | Initial mixed result has 11 chunks. Current, cached-current and assembled memory-snapshot reads each return the same 10 eligible-source chunks. |
| Exact historical retrieval | The withdrawn source's exact-version query still returns its one retained chunk. |
| Embedding cache | The withdrawn source's retained cache association has identical before/after SHA-256 `88425424c60c1a995f89d42f95ca471a731ecd37832c9df097ad73ad193dc0ae`; current-use filtering remains effective. Receipt-memory cache also remains. |
| Authorized native export | Downloaded bytes match original SHA-256 `fba1c76b66ff30982e5281941ca1111eaeaeb092abb6dfbe1730bed3774f40b6`. Archive alone did not authorize erasure or deny a historical read. |
| Artifact IR | Before/after node SHA-256 is exactly `82eeb1db95c2d276e922e1bb1c5d12169289d385ce451413d25b883b0ba43d82`. |
| Work and receipt evidence | Signed owner Work and receipt reads return 200 with the exact historical citation. A foreign employee receives 404 for the receipt. |
| Current employee rights | After suspension, signed native and receipt reads return 403. Retained history does not retain the employee's former right. |
| Active hold | The completed job's full before/after row is equal and its resource hold has `released_at=null`. |
| Version dependency lookup | The same exact version resolves to native bytes, IR, receipt citation ordinal, shared-cache association and semantic chunk, with recorded content hashes. |
| Fresh reader processes | Two different processes independently return no current withdrawn-source hits, the same historical chunk and the same native byte hash. This is distinct from the real worker-kill drill. |

The serialized old-snapshot fixture independently reads the restored target. It
returns ten current eligible chunks and one explicit historical withdrawn-source
chunk, with identical original/restored native bytes. A held timestamp retains
all six fractional digits, and a Buffer-shaped JSON value remains JSON. The
unmatched inbox row and open reconciliation case survive exactly. Expired
operational deltas are absent, a recent delta remains, and old browser cursor
scopes receive 409 before a fresh mutation is observed under the new scope.

The recovery authority test also connects to the same physical database through
two real local TCP listeners with different observed server addresses. Restore
rejects that pair using equal cluster system identifiers and database OIDs before
loading data. The same-URL case and a controlled, explicitly denied identity-read
privilege also refuse. Public function privileges are observed and restored by
the disposable fixture; their default is not assumed. No Unix-socket execution
is claimed because the environment could not create one.

### A mixed result remains useful

The separate [financial readback](evidence/correctness/financial-readback.json)
uses three actual registered workbooks with 2025 annual USD EBITDA assertions at
`Financials!C2`: management 20,000,000; diligence 18,000,000; reconciled
19,000,000. The initial comparison's spread is 2,000,000.

Management document `8f022cd0-820d-49de-9762-af4a8f9edb46`, version
`f5a99da1-9a02-4b86-b3f9-007daece16e9`, is archived while a reader is in flight.
The returned comparison is recomputed from the exact diligence and reconciled
versions, retaining 18,000,000 and 19,000,000 and a spread of **1,000,000**. An
independent repeated owner read agrees. Each unchanged exact source is parsed
once during this race, while retry authorization and native-byte rereads remain.

The signed Work response preserves the saved final outcome, marks its previous
comparison stale, and returns the two-source current comparison. Its old entry
multiple is not applied to the changed evidence. The stale valuation download
returns 409. A signed historical management-workbook download remains byte-exact
and returns 200 for the authorized owner. A foreign employee receives 404.

The same journey verifies that a withdrawn same-content source does not hide an
eligible alternative through hash deduplication: the refreshed and independently
read chunk IDs agree. A current native-read suspension returns 404 without the
document; a suspension during final Work assembly returns 404 with no Work body.
Ten simultaneous native/metadata/IR reads fill the configured ten-connection pool
and all finish with 200, with exact native bytes and the original IR cell value.
The renderer check is a real server-rendered component test, not a mounted
browser session.

### An active hold preserves real encrypted recovery evidence

The [encrypted recovery readback](evidence/correctness/encrypted-recovery-readback.json)
comes from a real signed P3 prepare/submit, the registered branch queue, a native
application run and its independent checker. The actual job completes in one
attempt. The checker verifies the changed `C_01` fee of 2,000 cents and the
unchanged `C_010` fee of 20,000 cents; no completed branch or checkpoint row is
fabricated for the fixture.

Checkpoint `7c4c7b47-73c5-4d81-8eb7-5eff8c2b2419` contains 4,391 encrypted bytes
with SHA-256
`5e3461507abd06ec9924558f0d40b1fd00b8d18c63b5a717ef45673525ff812f`.
Independent AES-GCM decryption authenticates the payload and verifies its
plaintext digest against the actual completed branch state.

| Checkpoint transition | Independently observed result |
| --- | --- |
| First private object after an empty snapshot | Old snapshot refuses with `current_recovery_changed`. |
| Active Work hold, unchanged snapshot | Restore preserves the complete encrypted payload exactly. |
| Owner revocation paused after its real INSERT, before commit | Restore refuses with `current_recovery_busy`; prior target ciphertext is unchanged. |
| Revoked while held | Resume returns 409 `CHECKPOINT_REVOKED`; purge removes zero payloads; ciphertext and original history remain. |
| Snapshot taken before revocation | Restore refuses with `current_recovery_changed`. |
| Fresh revoked, held snapshot | Target reads `REVOKED`, resume still returns 409, the hold is active, ciphertext is identical and all 25 captured historical artifacts match. |
| Hold released, existing owner purge invoked | One payload is erased, zero ciphertext rows remain, historical/accounting records remain, and the older held snapshot refuses admission. |

Executing this real path exposed an existing branch-worker defect: it registered
the native heartbeat with `Math.min(...[])` before acquiring leases, producing
`Infinity`. The queue correctly rejected that duration and left the branch
unexecuted. The change registers the heartbeat immediately after acquiring the
required native lease and unregisters it before cleanup, using the actual lease
lifetime. Early failed receipts are retained as failed evidence; the final
encrypted test passes after this owner correction and a test-only concurrency
barrier fix for the database wrapper's `QueryConfig` form.

A later qualification attempt stopped before checkpoint creation with
`DESCENDANT_TEARDOWN_UNCONFIRMED`. The native owner preserved its refusal and
queued delivery state. Its disposable database had already been removed, so no
same-episode cleanup or retry is claimed. One separate, isolated run with the
unchanged native safety checks then completed all encrypted recovery assertions.
The negative run remains in the evidence. These runs do not establish general
native-runtime availability or prove that the teardown refusal was repaired.

## Costs beyond the purge statement

### Indexes, lineage and migration

| Candidate migration/backfill cost | 1× history | 100× history |
| --- | ---: | ---: |
| Additional index bytes | 303,104 | 8,839,168 |
| Phase cluster WAL LSN delta, bytes | 529,696 | 10,541,416 |
| Driver process duration, including startup, ms | 1,165.086 | 1,726.695 |

These are costs of installing the candidate migrations against each seed,
including initial dependency backfill. They are not subtracted from purge work.
Index maintenance is charged through actual mutation counts, index storage and
WAL; no exact physical index-probe total is claimed.

Sources: [1× migration](evidence/final-corpus/migration-cost-1.json),
[100× migration](evidence/final-corpus/migration-cost-100.json), and
[driver steps](evidence/final-corpus/paired-steps.json).

### Signed consumers and downstream recomputation

The independently instrumented signed financial/Work journey performs 7,160
captured statements, 95,311 scan visits and 699 physical mutation rows. Its
13,649.086 ms driver time includes fixture creation, ingestion, test startup,
native parsing, rights changes, recomputation, and independent assertions. Its
phase cluster WAL delta is 1,824,584 bytes. These are charged whole-journey costs,
not an isolated request latency or a baseline/candidate speedup. This database
also contains accumulated correctness-fixture history; this journey has no
matched 1×/100× cohort or baseline and cannot support a scaling ratio.

The journey includes 15 source-consumer inserts, one disposition-epoch insert
and five updates, six disposition-event inserts, one rights-epoch insert and 174
updates, two embedding inserts and one shared-cache insert. The in-flight archive
race parses each of three exact native sources once; retrying still rereads bytes
and authorization. This is reuse inside one invocation, not a persistent byte
cache or reduced read freshness.

Sources: [consumer receipt](evidence/consumers/consumers-1.json),
[consumer scan summary](evidence/consumers/paired-row-visits.json), and
[original consumer-plan availability](evidence/README.md#unavailable-original-captures).

### Recovery and verification

Recovery's final measured ledger and independent source/target digests are in
[1× recovery](evidence/recovery/restore-1.json),
[100× recovery](evidence/recovery/restore-100.json),
[phase scan accounting](evidence/recovery/paired-row-visits.json), and
[original recovery-plan availability](evidence/README.md#unavailable-original-captures).
The costs include capture, serialization/seal hashing, current authority reads,
schema coverage, all restored rows, disposition replay, target mutation/index
work and exhaustive readback. They must all remain visible in any performance
claim. A zero scan count for an INSERT-from-values plan does not make those
inserted rows free.

| Final recovery cost | 1× history | 100× history |
| --- | ---: | ---: |
| Snapshot rows / fully inserted target rows | 3,687 | 300,687 |
| Serialized snapshot bytes | 2,914,956 | 194,297,055 |
| Snapshot executor-visible scan visits | 7,860 | 304,860 |
| Live-authority scan visits / captured statements | 333 / 44 | 335 / 44 |
| Target catalog/schema-admission scan visits | 15,157.04 | 15,159.04 |
| Target disposition-filter scan visits | 34 | 34 |
| Target load statements, including nested validators | 1,056 | 100,144 |
| All target mutation rows | 3,724 | 300,724 |
| Final target index bytes | 16,318,464 | 58,580,992 |
| Phase cluster WAL LSN delta, bytes | 6,902,048 | 235,722,840 |
| Instrumented capture duration, one sample, ms | 434.472 | 4,817.834 |
| Instrumented restore duration, one sample, ms | 1,127.588 | 17,944.353 |
| Independent readback rows returned, each of source and target | 2,025 | 200,025 |

The source authority's returned-row counter is 302: 281 migration-coverage rows
and 21 disposition rows. The measured physical source scans additionally charge
31/33 `pg_database` catalog visits for canonical identity, yielding 333/335 total
visits. Target coverage separately returns 281 migration rows. The private recovery
owners are empty in this scaling corpus: their current comparison is still run,
but no private-history scaling claim follows. Across both sizes, two disposition
events, sixteen actual tombstones, one document archive and one cursor reset are
applied. Source/target digests match for every independently read retained owner.
The catalog fractional value reflects PostgreSQL's rounded per-loop averages.
The 624-table full load remains proportional to snapshot size.

An earlier capture ran out of space during the large target load. That incomplete
measurement was rejected. Owned raw logs were losslessly compressed and obsolete
disposable replay databases removed while preserving the frozen seeds. The table
above comes entirely from the subsequent complete replay, with both sizes
recreated and their retained readbacks verified. That local run recorded a full raw capture of
181,680,950 bytes with SHA-256
`ef2eab5d1b5645260420bcfbbdadd7bc378f30317cc86b8259dd3e5a8cf2a7e2`.
These are retained historical capture metadata, not a claim that the original
plans remain available. The later publication loss is separate from the earlier
disk-space interruption; the full original plan capture cannot now be used to
independently recompute the recovery aggregates in this report.

Restore uses independent live authority and preserves its read fences until
target commit. Protected recovery owners have a restore-only NOWAIT table-lock
admission gate; active writers cause refusal instead of an unsafe wait. Successful
admission blocks writes to those tables for the restore maintenance window,
including other tenants. This is a real availability cost, not an online restore
guarantee. Exact protected material and producer state are compared to the sealed
snapshot; changed checkpoint revocation, erasure or accounting history requires
a current snapshot. The comparison is intentionally conservative.

## Executed correctness and restart checks

The [integration receipt](evidence/correctness/integration-tests.json) records
50 distinct passing tests across eight selected suites. It preserves the original
combined run's failed encrypted case and records the later passing encrypted
rerun, rather than relabeling an earlier run as wholly successful.

| Selected integration suite | Passed | What it establishes here |
| --- | ---: | --- |
| Source disposition | 6 | Exact lineage/surface readback, held source evidence, concurrent ingestion, read fencing, fresh-process reads and serialized old-snapshot recovery. |
| Financial source disposition | 1 | Real mixed-source recomputation, signed Work/native/IR/export reads, equal-content refill, current rights and full-pool completion. |
| Encrypted source recovery | 1 | Real worker/checker checkpoint, authenticated bytes, hold/revoke/erase and current recovery admission. |
| Data retention | 4 | Existing class rules, active holds, referenced jobs, exact inbox/reconciliation preservation and duplicate replay. |
| Backup/restore | 1 | Existing logical round trip through the new admission owner. |
| Artifact OS | 24 | Existing artifact/version, binding, provider-truth and authority regressions. |
| Employee Work visibility | 12 | Existing employee-scoped Work/instruction route and approval visibility checks. |
| Computer execution fabric, selected Work-hold case | 1 | Actual run-to-Work hold preservation; 24 other tests explicitly excluded by the name filter. |

The [unit, renderer and compiler receipt](evidence/correctness/unit-and-typechecks.json)
adds 12 passing memory/planner unit cases, two passing actual AnswerCanvas
server-rendering cases, and successful full root and finnor-os typechecks. The
backend compiler includes the new retention harness scripts. Receipt provenance
distinguishes observed compiler exits, original test-result hashes and later
collection-time source hashes. This is 64 selected passing tests across the
recorded successful runs, not a claim that every repository test or every
qualification attempt passed.

The [final worker-drain receipt](evidence/correctness/heavy-worker-drain.json)
binds contemporaneous SHA-256 hashes of the production worker, queue, purge
handler, source helper, migration bundle, migrations 0207–0211 and audit script.
The actual HEAVY worker is killed with SIGKILL while the retention transaction is
blocked after earlier statements. The interrupted delivery becomes `lease_lost`;
the successor completes under fence 2. Graceful drain, class/due-time isolation
and the 16-plus-1 durable batch boundary also pass. The full verification replay
takes 72,328.789 ms, including setup and subprocesses; no row-visit speedup is
attributed to this drill. The [earlier receipt](evidence/correctness/heavy-worker-drain-original.json)
is preserved with its original, narrower source-hash coverage.

The [final candidate file manifest](evidence/correctness/candidate-files.json)
records the changed source, test and harness bytes collected for correctness.
The [resolved findings](evidence/correctness/resolved-findings.json) preserve the
real heartbeat failure and the test barrier failure with their evidence hashes.

## Interpretation and remaining qualifications

Current source withdrawal does not authorize arbitrary destruction of historical
evidence. Archive excludes the source from current retrieval and comparisons;
exact historical native bytes, IR, receipt citations and shared vector data stay
subject to their existing authorization. Holds preserve evidence and do not
grant access. Purge operates only on existing data classes and retains protected
receipt, inbox, reconciliation and recovery-reference records.

There is no invalidation TTL or accepted stale interval in the new read contract.
Fenced reads linearize before or after the disposition commit; composite reads
recheck monotonic epochs before returning. A change during assembly retries or
refuses. This establishes tested consistency, not an unchanged p95/p99 latency
or throughput claim.

The selected logical recovery implementation requires its independent authority
to survive. It does not provision an external journal/backup service, implement
full point-in-time recovery, replay arbitrary later business records, or repair
every parser/chunker upgrade. M1 filesystem custody and external encryption keys
remain outside a SQL dump. Native JSON decoding is not a universal lossless
SQL-NULL/JSON-null or arbitrary-precision-number format. External memory-provider
deletion and pgvector/HNSW recall were not verified by these fixtures. The real
encrypted drill exercises P3; no independently executed M4 or external M1
recovery drill is claimed.

The original recurring-purge receipts and implementation remain reviewable.
Independent recomputation of the original row-visit aggregates from their full
plans is unavailable. A fresh replay must publish separate evidence and cannot
replace the missing historical bytes. The broader
all-inclusive 100× performance gate remains unqualified and must not be presented
as passed by this change.
