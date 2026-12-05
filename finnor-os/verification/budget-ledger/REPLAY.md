# Budget ledger replacement replay

This directory qualifies a newly recovered implementation. The original source
tree, frozen input file and per-debit export disappeared before publication. Its
saved CPU archive is historical evidence. No original performance or correctness
result qualifies this replacement tree.

`recovery-revision.json` identifies the second recovery of the replacement
harness. The published source checkpoint survived; unpublished conservation
checks were rebuilt as new code. The prior smoke receipts are unavailable and
do not qualify this revision. The fixture bytes and workload remain unchanged.

The replacement workload is fixed in `frozen-recovery-fixture.json`. It uses the
actual signed action and capability routes, ordinary `finnor_app` and
`finnor_worker` SQL roles, and the real job queue and fenced capability handler.
The model transport and Parallel HTTP endpoint are controlled fixtures. Every
provider callback/create is journaled independently from database accounting.
This does not establish live provider billing, model quality, or a production
deployment result.

## Reproduce

Run from `finnor-os` with Node 22 and the repository dependencies installed. Use
fresh output directories; the query and PostgreSQL log recorders refuse existing
files. Run each measured build alone, with other qualification processes stopped.

```sh
python3 verification/budget-ledger/test-profiler.py
BUDGET_REPLAY_OUTPUT=verification/budget-ledger/results/candidate node --max-old-space-size=512 --max-semi-space-size=16 --import=tsx verification/budget-ledger/replay.mts
python3 verification/budget-ledger/analyze-replay.py verification/budget-ledger/results/candidate
python3 verification/budget-ledger/compress-evidence.py verification/budget-ledger/results/candidate/postgres.log
```

For the baseline, copy only these replay/analysis files to an isolated checkout of
`138d5969c455947318a3954118a828dc98277d4d`, use the same Node/dependencies and run
the same command with a distinct output directory. The fixture records the
resource limits. `BUDGET_REPLAY_SMOKE=1` reduces conversation requests to four
per population; smoke results cannot enter the scored comparison.

```sh
python3 verification/budget-ledger/compare-replays.py BASELINE_OUTPUT CANDIDATE_OUTPUT COMPARISON_JSON
```

The replay hashes every tracked application/package source file and every replay
file before running, rechecks at completion, and refuses qualification if any
measured source changed. The source commit, dirty patch hash, fixture hash,
runtime and effective PostgreSQL settings accompany the result.

## Accounting and measurement

The independent reconciler imports no production accounting code. It joins model
usage/request identities and provider acceptances to durable debits, settlements,
selected logical calls, signed Work/readback results and worker delivery attempts.
Tokens, submissions and actual money have separate CSV fields. An absent provider
charge remains blank/unknown. Baseline rows are identified as logical receipts
only; the old system has no equivalent physical debit ledger.

Database CPU is PostgreSQL backend user plus system `getrusage` from
`log_statement_stats`. Parse, bind and execute samples are matched to driver
receipts by exact SQL tag, backend PID and execution order. Prepared statement
names do not establish receipt identity. All context, transaction and verification
queries in accounting-only transactions are charged to that accounting phase.
For capability dispatch and accepted checkpoints, the complete transaction,
including authority and deadline fences, is charged to admission/settlement.
Other shared transaction costs remain visible separately. The analyzer fails on
missing, duplicate or unmatched CPU evidence.

`pg_stat_statements` snapshots record actual buffer reads and hits. Only top-level
statements are counted, preventing duplicate nested-function accounting. SQL
shapes shared across categories and context/setup statements are disclosed
separately. Explicit lock intervals measure lock return to transaction completion;
they include client time, omit implicit locks, and are not exact wait time.
A rollback to a savepoint can release locks earlier than the reported interval.

The HTTP fixture loads Next routes through CommonJS while the `.mts` runner uses
ESM. It installs the identical controlled model transport in both registries.
The capability phase uses the real worker SQL role for queue execution and the
application role for signed intake/readback, closing pools at the sequential role
boundary in both builds. Connection/setup effects remain in the measured trace.

The final audit asserts that provider quota counters equal their legacy opening
balances plus fresh unreleased debits and unused grants. Legacy-adopted debits
overlap their opening balance. It also checks each grant's capacity and legacy
reservation markers. A full canonical completed-call aggregate, read after the
scored phases, checks the model projection and frozen historical token totals.

Settlement, every provider attempt, retries, held consumption and unused grants
are reported independently of admission CPU. The requested acceptance criterion
uses admission database CPU per correctly authorized dispatch across the frozen
busy-tenant model and capability phases, while holding quotas, legitimate
admissions and deadlines. The comparison also reports each budget path and the
small control separately. Its additional conservative overall gate requires both
budget paths to meet 100× and the small control to avoid regression; this is
explicitly stricter than the user's weighted busy-trace requirement. A weighted
improvement never implies that each component improved by the same factor.

Raw evidence compression verifies the complete uncompressed SHA-256 and byte
count after decompression before removing the original file. PostgreSQL clusters
are stopped at replay exit; cluster data may then be removed after verifying the
exact stopped instance and preserving exports/logs.
