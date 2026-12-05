# Fresh source-disposition replay

## Result and evidence scope

This is a **new measurement with a new disposable corpus**, executed after the
publication loss documented in the [incident record](evidence/correctness/publication-transfer-incident.json).
It preserves the original results in the [historical run report](run-report.md).
It does not reconstruct the four missing original raw captures.

The fresh recurring-purge comparison reproduced **1,274 → 318 executor-visible
scan visits** at 1× history and **100,274 → 318** at 100× history. The latter is
**315.327× fewer visits** for that subtest. Baseline and candidate retained
exactly equal results at each size, including the active hold. The fresh signed
financial regression passed and independently exposed the surviving mixed-source
result after withdrawal. All three fresh sets of captured execution plans are
provided through the [trace transport manifest](evidence/replay/trace-transports.json).
The [fresh machine-readable summary](evidence/replay/fresh-summary.json) retains
the complete cost ledger and scope qualifications.

**The all-inclusive 100× objective remains NOT ESTABLISHED.** The full snapshot
copy, source/target verification, index and lineage maintenance, and consumer
journey remain charged below. Recovery has no behavior-equivalent pre-change
baseline in these measurements, and the consumer journey is a single fresh
candidate execution rather than a paired scale comparison.

## Frozen source and measurement identities

The [pre-execution provenance](evidence/replay/source-provenance.json) identifies
the actual frozen candidate tree. Its 57 recorded runtime, test and harness
SHA-256 values independently match both the recovered files and the
[original candidate manifest](evidence/correctness/candidate-files.json).

| Identity | Value |
| --- | --- |
| Baseline commit | `df81c1dbc073de7e28fd7e02e628c6b218d3e02c` |
| Frozen candidate tree used by the replay | `7690f8bd1df630760762efd3ec45d03a35dd1146` |
| Published commit containing that candidate tree | [`b9a1c636b1c06645cd1b5f3536927decce616529`](https://github.com/parammm390/finnor-ai/commit/b9a1c636b1c06645cd1b5f3536927decce616529) |
| Pre-execution provenance timestamp, as recorded in UTC | `2026-12-05T19:56:20.807978+00:00` |
| Paired purge tag prefix | `retention_recap_` |
| Recovery tag prefix | `retention_restore_` |
| Signed consumer tag | `retention_consumers_all_1` |
| PostgreSQL / Node | `18.4` / `v22.22.3` |

The provenance also records `candidateHeadAtStart` as
`7b46f606621a1523e45c37157ef93d97a7330714`. That local checkpoint resolves to the
earlier recovered 99-file tree `2bfb1c5a5ba784bb3a2ebdbc0fa86c0f0cf37441`; it is
not the complete frozen working-tree identity. Likewise, the legacy candidate
description and empty `candidateFileSha256` in the
[paired environment receipt](evidence/replay/paired/environment.json) do not
supersede the explicit tree and 57-file hash map in the pre-execution provenance.
These distinctions are preserved rather than rewriting the driver receipts.

The paired scans used the same administrative measurement role on both revisions
to enable `auto_explain`. They are not restricted-worker latency measurements.
The fresh server had `fsync=on`, `max_wal_size=1024`,
`shared_buffers=16384`, `track_io_timing=off`, and
`auto_explain,pg_stat_statements` preloaded. The signed consumer regression used
the application authorization path. No new mounted-browser or provider-level
performance claim follows from these cost runs.

## One source cohort at both sizes

The existing `office-document.docx` and `office-header-footer.docx` corpus files
entered through artifact ingestion and then source-linked memory ingestion.
The [seed](evidence/replay/paired/seed-1.json),
[artifact extension](evidence/replay/paired/extend-1.json), and
[100× growth receipt](evidence/replay/paired/grow-100.json) establish one frozen
source cohort. The larger seed appends only unrelated retained history. Baseline
and candidate clone the same seed at each size, with ordinary triggers enabled.

| Source | Document ID | Exact version ID | Native byte SHA-256 |
| --- | --- | --- | --- |
| Affected source | `02c9787f-5ad5-4c7f-9666-84ce5155dd5f` | `5459b4bf-8d3c-4693-bd06-681143fb633e` | `fba1c76b66ff30982e5281941ca1111eaeaeb092abb6dfbe1730bed3774f40b6` |
| Unrelated retained source | `bc3252c5-8277-43d3-86b3-27c95b221132` | `6303671d-13d4-4028-a913-cd8b169b4e9a` | `5a4cb270680d1365688073e4816be98c2ab1a7ba2921d86cb3efadca97a72d27` |

The tenant is `11111111-3333-4333-8333-111111111111`. Both sizes contain the same
nine affected jobs, eight affected download artifacts, two immutable source
versions, and eleven memory chunks. Eight jobs are eligible for deletion. The
ninth, `96577af7-b0e7-6848-b938-7a15d9e54d84`, remains under the active
“Active source investigation” hold. The unrelated cohort grows from **1,000 to
100,000 jobs** and from **1,000 to 100,000 artifacts**. The retained artifacts
belong to their own action/run and the distinct second source.

Independent receipt comparison confirmed that affected job/artifact IDs, exact
source/version/hash tuples, all affected pre-change rows, and the hold are
identical across sizes. After each purge, the eight affected artifact rows remain
with `content=null` and `storage_ref=null`; the eight eligible jobs are absent;
the held job and its payload remain. Source versions and all eleven chunks are
unchanged. This is the existing retention disposition, not a new rule deleting
immutable source history.

### Exact retained readback

The complete retained records, counts and digests in
[baseline 1×](evidence/replay/paired/baseline-1.json),
[candidate 1×](evidence/replay/paired/candidate-1.json),
[baseline 100×](evidence/replay/paired/baseline-100.json), and
[candidate 100×](evidence/replay/paired/candidate-100.json) match between revisions
at each size. Only independently measured readback duration differs.

| Retained result | 1×, baseline = candidate | 100×, baseline = candidate |
| --- | ---: | ---: |
| Jobs | 1,001 | 100,001 |
| Artifact rows, including eight scrubbed rows | 1,008 | 100,008 |
| Immutable source versions | 2 | 2 |
| Memory chunks | 11 | 11 |
| Active holds | 1 | 1 |
| Rows returned by each exhaustive retained readback | 2,023 | 200,023 |

The retained source digest is
`b7324df257cc7b39fc843ffb59b2618b342e3fc9a075b73eeb1a0f8d63a2d857`, and the
purge readback's chunk digest is
`0e4e03f8a0405111e55b8d507461955abf429d2e15f2b10adcbb3fe8f462b6f9` at both
sizes and both revisions. Job and artifact digests differ between sizes because
the retained populations differ; their within-size equality is the required
comparison. Recovery uses its own documented row projections and digests.

## Purge cost and maintenance charges

The metric sums each relation scan's actual output, filtered rows and index
rechecks, multiplied by its actual loops, including nested SQL and triggers.
PostgreSQL can round per-loop averages. These are executor-visible scan visits,
not invisible MVCC tuples, B-tree comparisons, or a latency distribution. Bitmap
index entries and mutations are separate charges. Parent/child statement buffer
totals are not added because they overlap. See the
[paired summary](evidence/replay/paired/paired-row-visits.json) and
[complete paired plans](evidence/replay/paired/plan-traces.jsonl).

| History | Revision | Statements | Scan visits | Mutated rows | Instrumented purge ms | Cluster WAL bytes during purge |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1× | Baseline | 147 | 1,274 | 16 | 70.471 | 3,462,208 |
| 1× | Candidate | 222 | 318 | 34 | 76.328 | 21,312 |
| 100× | Baseline | 147 | 100,274 | 16 | 98.660 | 14,952 |
| 100× | Candidate | 222 | 318 | 34 | 82.185 | 21,720 |

The independently recomputed visit ratios are **4.006×** at 1× and **315.327×**
at 100×. The extra eighteen candidate mutations are sixteen disposition
tombstones, one disposition epoch row and one event row. They are included,
alongside the eight artifact updates and eight job deletions. There were zero
bitmap-index entries in these purge plans. WAL values are cluster-wide intervals;
the unusually large small-baseline value is retained rather than attributed to
the query alone. These single samples do not establish a latency speedup.

Exhaustive verification is also charged. Adding just the declared retained
readback rows to each purge's scan count yields **3,297 versus 2,341** at 1× and
**300,297 versus 200,341** at 100×—ratios of **1.408×** and **1.499×**. This is a
transparent partial ledger of scan visits plus returned verification rows, not
an all-inclusive performance metric. It already shows why the isolated purge
ratio must not be extended to the complete operation.

Candidate migration and backfill costs remain visible in
[migration 1×](evidence/replay/paired/migration-cost-1.json),
[migration 100×](evidence/replay/paired/migration-cost-100.json), and the
[driver steps](evidence/replay/paired/paired-steps.json):

| Candidate setup charge | 1× | 100× |
| --- | ---: | ---: |
| Migration step ms | 2,450.965 | 2,159.493 |
| Migration/backfill WAL bytes | 521,184 | 8,236,632 |
| Added index bytes after migration | 303,104 | 8,839,168 |
| Added database bytes after migration | 483,328 | 9,109,504 |
| Candidate minus baseline index bytes after purge | 335,872 | 8,871,936 |

Fixture preparation is not silently free: the seed-job interval reports 858,456
WAL bytes, the artifact-extension interval 1,698,632, and the 100× growth interval
248,502,096. The seed timer starts after initial native document and memory
ingestion; it is not a complete price for that ingestion. The signed consumer
measurement below includes its own actual fixture ingestion. No amortization
schedule or complete initial-ingestion baseline is assumed.

## Recovery from the earlier snapshot

The fresh recovery runs use the same two source identities and each corresponding
unpurged seed. The source is then archived and retention is applied before the
older snapshot is restored with current source authority. The
[1× receipt](evidence/replay/recovery/restore-1.json) and
[100× receipt](evidence/replay/recovery/restore-100.json) independently compare all
seven retained projections: jobs, artifacts, versions, chunks, holds, receipts
and documents. Every source/target count and digest matches at its own size.
There are no decision receipts in this cost corpus; their consumer behavior is
covered by separate correctness evidence rather than inferred from an empty
receipt projection.

Both restores replay two disposition events, apply sixteen tombstones, update
one source row and reset one realtime cursor. Current retrieval returns only
retained version `6303671d-13d4-4028-a913-cd8b169b4e9a`; exact historical retrieval
still returns affected version `5459b4bf-8d3c-4693-bd06-681143fb633e`. The active
hold and held job survive with matching digests. The owner reports 302 logical
authority rows and 281 migration rows for target schema admission at each size;
the physical executor counts below also include catalog work.

| Recovery charge | 1× | 100× |
| --- | ---: | ---: |
| Snapshot executor scan visits | 7,860 | 304,860 |
| Current-authority executor scan visits | 313 | 315 |
| Target catalog/admission scan visits | 15,137.04 | 15,139.04 |
| Target disposition-filter scan visits | 34 | 34 |
| Total target scan visits | 15,171.04 | 15,173.04 |
| Full rows serialized and loaded | 3,687 | 300,687 |
| Snapshot serialized bytes | 3,256,800 | 194,650,540 |
| Target mutated rows, including full load | 3,724 | 300,724 |
| Independent source plus target readback rows | 4,050 | 400,050 |
| Snapshot ms | 707.773 | 6,027.587 |
| Restore ms | 2,065.204 | 23,605.523 |
| WAL bytes during the measured restore interval | 5,446,040 | 224,617,480 |
| Final target index bytes | 16,318,464 | 58,580,992 |

The full snapshot loader has zero relation-scan visits in its recorded INSERT
plans; that does **not** make the copy free. Its loaded rows, mutations,
serialization, wall time, WAL and final index storage are separately charged.
Loaded rows are already included in target mutations and must not be counted
twice as distinct mutations. All recovery scan phases sum to **23,344.04** and
**320,348.04** visits. Adding the separately returned source/target verification
rows yields **27,394.04** and **720,398.04**, still excluding mutation work from
that particular sum.

Setup of the recovery databases is separately reported in the
[six completed driver steps](evidence/replay/recovery/recovery-steps.json).
Source migration WAL is 2,387,640 / 8,240,512 bytes; fresh target migration WAL is
45,202,792 / 45,216,912 bytes. The full restore-driver intervals report
5,647,288 / 224,648,976 bytes of WAL and contain the narrower restore intervals
above, so those overlapping WAL figures must not be added together. All six
steps exited zero. This remains a whole logical restore with a bounded
disposition filter, not a constant-cost backup/copy scheme.

## Fresh signed mixed-source consumer readback

The financial owner ran in a fresh migrated database and a separate tenant,
`7bd86ba1-7c50-4a52-b81b-6de5000bdfe9`. It is intentionally a separate consumer
fixture, not an enlargement of the purge cohort. The
[cost receipt](evidence/replay/consumers/consumers-1.json) records **one passed
test, zero failures**, with the unchanged test SHA-256
`a203284a33427702ce6ccd41bae398f6c1d4f5bc0ed81204f00b0222219541da`.

The [independent financial readback](evidence/replay/consumers/financial-readback.json)
records the native byte hashes and exact assertions for these sources:

| Source | Exact version | EBITDA assertion | Disposition in the comparison |
| --- | --- | ---: | --- |
| Management A | `452bd3a6-41af-4546-947e-fc70f79f5f64` | 20,000,000 USD | Archived while a read was in flight |
| Diligence B | `d38d36a0-51c7-4116-bbb8-e7dd77f61c7d` | 18,000,000 USD | Remains eligible |
| Reconciled C | `b42e46ee-45f2-4009-a98d-877192b002a1` | 19,000,000 USD | Remains eligible |

The comparison recomputes from A+B+C to **B+C**, retaining a useful EBITDA spread
of **1,000,000 USD** instead of the prior 2,000,000. The final and independently
repeated owner reads agree. Each exact version was parsed once across the archive
race; the eligible source assertions were reused without reparsing. The
comparison digest changes from
`caab9318c05493876a23c9479602052dd2149c4bfa9747c11a586fed001eced9` to
`6c9eef2055871822a10c891065b1b069b015eda6c3049c48c5707e248e9952c9`.

The signed Work response for `db081396-28b4-4f8c-ab5d-7e80bc7c71cb` returns 200
and exposes that same B+C `currentDocumentReview`. Its historical
`documentReview` remains `stale`; the saved outcome and original receipt digest
are unchanged. The Canvas response model contains the current comparison. The
old valuation export returns **409**, and a foreign employee receives **404**.
This is signed route and Canvas-model readback, not a claim of a new mounted
browser session.

Additional reached assertions establish that the archived source's authorized
historical download still returns 200 with original native bytes; a same-content
memory result recovers the surviving B source after its initially chosen source
is withdrawn; suspension between preflight and publication returns 404 for both
native document and Work reads; the Work body is absent on denial; and current
financial authority denies with `PE_ENTITY_NOT_FOUND`. Ten simultaneous
authorized reads, equal to the configured pool size, all complete with 200 and
matching native bytes, metadata versions and the IR cell value. These are current
authorization and freshness checks, with no new cache delay assumed.

| Whole fresh consumer journey charge | Observed |
| --- | ---: |
| Recorded statements | 7,160 |
| Executor-visible relation-scan visits | 17,790 |
| Bitmap-index entries, separately charged | 7,866 |
| Mutated rows | 699 |
| Instrumented duration, including startup | 19,495.174 ms |
| Cluster WAL bytes | 275,776 |

The [consumer plan summary](evidence/replay/consumers/paired-row-visits.json)
includes fixture ingestion, native parsing, authority changes, memory/cache work,
mixed-result recomputation and independent reads across tagged app/admin/worker
sessions. It is not a phase-only recomputation price or a 1×/100×
baseline/candidate comparison.

## Raw plan availability and independent audit

The fresh plan sets contain complete recorded Plan subtrees. Consumer/recovery
SQL text is previewed and hashed, with non-plan prefixes hashed separately; the
plan JSONL is not represented as a byte-for-byte copy of the PostgreSQL process
log. Capture boundaries retain the distinct process-log identities.

| Fresh plan set | Published transport | Decoded JSONL bytes | Plan entries | Decoded JSONL SHA-256 |
| --- | --- | ---: | ---: | --- |
| Paired purge | [Plain JSONL](evidence/replay/paired/plan-traces.jsonl) | 1,170,204 | 738 | `9674ade8fc0661ef2bcbbcbe77b6ba5df8883059b4ae031b9d46667f121a2604` |
| Recovery | [Base64 of exact gzip](evidence/replay/recovery/plan-traces.jsonl.gz.b64) | 113,273,161 | 102,716 | `2bf549d41b3e96a3ea2e6e93c70241782bba585f6701e3515effab860556ccfc` |
| Signed consumers | [Base64 of exact gzip](evidence/replay/consumers/plan-traces.jsonl.gz.b64) | 17,506,401 | 7,160 | `f30ec0229b485c25d1310554e41aded53b516aa33580401c99ef2d951a874936` |

The exact compressed recovery file is 928,071 bytes with SHA-256
`f5a8a2d080c963974bd8eb19333d4b61747e2abdf0a8018efaf2de93ea451df5`; the exact
compressed consumer file is 1,150,017 bytes with SHA-256
`348553e4635973cbe761f026f18bf5cfdc1ea389542c45f1b652c153a45a294d`.
Their ASCII transports contain 1,253,710 and 1,553,532 bytes respectively.
The [manifest](evidence/replay/trace-transports.json) records all transport,
compressed and decoded identities. Decode base64, verify the gzip hash,
decompress, then verify the JSONL hash before using those captures.

An independent file-only audit parsed every fresh entry and recomputed the scan
metric and bitmap-index entries recursively. All eleven run tags and every
per-relation total matched their summaries exactly. It also independently
compared the paired retained objects, recovery source/target digests, cohort
identities, consumer assertion sets and mutation totals from the receipts. No
additional database scans were needed for this audit.

For example, from the repository root, this verifies the published transports
and recomputes their per-tag scan totals without a database:

```python
import base64, gzip, hashlib, json
from collections import defaultdict
from pathlib import Path

root = Path("docs/retention/evidence/replay")
manifest = json.loads((root / "trace-transports.json").read_text())

def visits(node):
    own = 0
    if "Scan" in node.get("Node Type", "") and "Relation Name" in node:
        own = node.get("Actual Loops", 0) * sum(node.get(k, 0) for k in (
            "Actual Rows", "Rows Removed by Filter", "Rows Removed by Index Recheck"))
    return own + sum(visits(child) for child in node.get("Plans", []))

for capture in manifest["traces"]:
    data = (root / capture["phase"] / capture["transportFile"]).read_bytes()
    assert hashlib.sha256(data).hexdigest() == capture["transportSha256"]
    if capture["transportFile"].endswith(".b64"):
        data = base64.b64decode(b"".join(data.split()), validate=True)
        assert hashlib.sha256(data).hexdigest() == capture["gzipSha256"]
        data = gzip.decompress(data)
    assert len(data) == capture["decodedJsonlBytes"]
    assert hashlib.sha256(data).hexdigest() == capture["decodedJsonlSha256"]
    lines = data.splitlines()
    assert len(lines) == capture["planCount"]
    totals = defaultdict(float)
    for line in lines:
        trace = json.loads(line)
        totals[trace["tag"]] += visits(trace["explain"]["Plan"])
    print(capture["phase"], dict(totals))
```

## Relationship to the original results and remaining limits

The fresh purge statement, visit and mutation counts equal the original reported
counts. The native source file hashes also agree, while the fresh generated
document/version IDs and retained-result digests have their own identities.
Equal aggregate counts do not recover the missing original plan bytes.

The fresh recovery snapshot scans, filter visits, full loaded-row counts and
mutation counts also reproduce the original reported quantities. Its target and
authority scans are each twenty visits lower at both sizes. Comparing the
per-relation receipts attributes the entire difference to `pg_database`: the
fresh cluster visits 11 / 13 catalog rows where the original visited 31 / 33.
That is a cluster-state difference, not a new implementation speedup.

The original signed consumer run reported 95,311 visits; this fresh run reports
17,790. The fresh database lacks accumulated prior-suite history, and the bitmap
access paths also differ. Those executions are not a controlled performance
pair. Their figures remain separately labeled; no speedup is inferred. Timing,
WAL, catalog populations and I/O settings likewise retain their actual new
values instead of being forced to match the historical receipts.

This fresh replay re-executes the paired purge, logical restore and signed
financial consumer journeys. It does not claim a fresh rerun of every original
integration, encrypted P3 hold/revocation or worker-kill drill. Those scoped
readbacks remain available in the [historical evidence inventory](evidence/README.md).
The four original missing captures remain unavailable, and their original
row-visit aggregates still cannot be independently recomputed from full original
plans. The fresh captures provide independently recomputable evidence for this
new run only.

The implemented recurring purge meets the isolated visit target at 100× history
on this corpus; the 1× comparison improves by 4.006× rather than 100×.
The complete charged operation does not have a demonstrated 100× improvement:
whole-copy recovery and exhaustive readback scale with retained history,
maintenance and consumer costs remain material, and a behavior-equivalent
all-inclusive baseline has not been established.
