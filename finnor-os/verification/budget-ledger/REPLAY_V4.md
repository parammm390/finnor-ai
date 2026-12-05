# Inclusive admission CPU comparison

This guide describes the current reproduction procedure. It supplements the
frozen `REPLAY.md`; it does not change the nine frozen replay files or the
workload. It is a new documentation revision after source recovery, not an
execution receipt. A result qualifies only the exact recorded source cuts and
the environment in which both builds actually ran.

## Sources and execution

Use the pinned release Node version in
`../../../infra/deployment/release-toolchain.json`, the locked dependencies,
and the same PostgreSQL build for both sources. The selected main comparison
source is `df81c1dbc073de7e28fd7e02e628c6b218d3e02c`. The older baseline named
inside the frozen fixture remains historical metadata; the actual measured
source revision, tree and file inventory are recorded by each execution.
Do not rewrite the fixture to substitute a revision or reuse an earlier
environment's CPU measurement as the other half of a new comparison.

Prepare an isolated checkout of that baseline. Copy the following files from
the candidate into its `finnor-os/verification/budget-ledger` directory, and
verify complete byte equality before and after execution:

- `REPLAY.md`
- `replay.mts`
- `query-profiler.mts`
- `frozen-recovery-fixture.json`
- `recovery-revision.json`
- `analyze-replay.py`
- `test-profiler.py`
- `compare-replays.py`
- `compress-evidence.py`

Freeze and record the candidate source before running either measured build.
Use distinct new output directories. Stop other qualification workloads during
each measured replay, and run the two builds serially with the same resource
limits. Do not add an unmeasured warm-up, change concurrency, relax deadlines,
raise quotas, suppress refusals, or enable smoke mode in a scored comparison.

The commands below run from the corresponding checkout's `finnor-os` directory.
Set `NODE22` to the pinned executable and `BUDGET_RAW_OUTPUT` to that build's
fresh private evidence directory. The runner creates its own local PostgreSQL
cluster and controlled transports; it does not require live provider keys.

```sh
python3 verification/budget-ledger/test-profiler.py
BUDGET_REPLAY_OUTPUT="$BUDGET_RAW_OUTPUT" "$NODE22" --max-old-space-size=512 --max-semi-space-size=16 --import=tsx verification/budget-ledger/replay.mts
python3 verification/budget-ledger/analyze-replay.py "$BUDGET_RAW_OUTPUT"
python3 verification/budget-ledger/compress-evidence.py "$BUDGET_RAW_OUTPUT/postgres.log"
python3 verification/budget-ledger/compress-evidence.py "$BUDGET_RAW_OUTPUT/queries.jsonl"
```

Require the real route outcomes, ordinary runtime roles, source validation and
independent accounting audit to pass. Preserve failed runs and their warnings;
they cannot enter the qualified comparison. The file inventory establishes
source stability, not a dynamic module-load trace.

## Apply the same inclusive attribution to both builds

The frozen profiler's labels are insufficient for two current shapes: selected
logical completion reads the attempt ledger while writing settlement, and a
refused provider checkpoint ends before its dispatch event exists. The complete
first-admission data-modifying CTE and its transaction context also belong in
admission. `offline-attribution-v4.py` handles these cases without changing raw
SQL, CPU observations, workload outcomes or debit rows. Its exact source SHA256
is `79d219146626cb7339f5e63c74521e58adb6ef40eb8d48550d4a17ec6916dbba`.

Run the candidate's versioned analyzer on both complete raw directories. Set
`BUDGET_BASELINE_RAW` and `BUDGET_CANDIDATE_RAW` to their recorded outputs,
`BUDGET_BASELINE_V4` and `BUDGET_CANDIDATE_V4` to new derived directories, and
`BUDGET_COMPARISON` to the comparison JSON destination.

```sh
python3 verification/budget-ledger/test-offline-attribution-v4.py
python3 verification/budget-ledger/offline-attribution-v4.py "$BUDGET_BASELINE_RAW" "$BUDGET_BASELINE_V4"
python3 verification/budget-ledger/offline-attribution-v4.py "$BUDGET_CANDIDATE_RAW" "$BUDGET_CANDIDATE_V4"
python3 verification/budget-ledger/compare-replays.py "$BUDGET_BASELINE_V4" "$BUDGET_CANDIDATE_V4" "$BUDGET_COMPARISON"
```

Both derived audits must identify the same analyzer hash and frozen reconciler.
Require conservation of all backend CPU, query and sample counts, identical
accounting counts and byte-identical debit exports. V4 includes the complete
failed checkpoint transaction: connection context, claim and authority fences,
budget reads and writes, locks, savepoint rollback and outer rollback. An unknown
shape owned by the real checkpoint savepoint fails the audit.

Keep original outputs alongside the derived correction audit, buffer attribution
audit and comparison. Large derived logs can be compressed with the same
round-trip verifier after analysis. Never discard unresolved receipt matches or
replace a failed audit with an application-reported total.

## Fixed denominator and interpretation

The requested comparison contains 1,000 busy-tenant model dispatches and eight
accepted capability submissions: 1,008 correctly authorized, on-time dispatches.
The 100 model calls in the small control are reported separately. The additional
whole-fixture result has a denominator of 1,108 and must be labeled separately.
All four quota refusals and every attempted admission stay in the measured
work, even though they add no successful dispatch to the denominator.

The busy tenant starts with 250,000 completed logical calls totaling 750,000
tokens under the unchanged 1,000,000-token threshold. Model concurrency is four;
capability concurrency is one, with 12 offers under the hard submission cap of
eight. Model and capability deadlines remain 15 and 60 seconds. The controlled
model returns two input and one output token per callback. Actual money and
unobserved physical behavior behind custom callbacks remain unknown.

The requested gate is baseline admission database CPU per correct dispatch
divided by candidate admission database CPU per correct dispatch, at least 100,
with identical legitimate admission counts, quota refusals and deadline success.
`requestedAcceptance` reports that gate. The frozen comparator also reports
stricter component checks under `gates`; those are separate results and must not
be relabeled as the weighted requirement. Report each provider/model component
and the small control even if the requested aggregate passes.

Report settlement and all-handler CPU separately, including retries, refusal
work, physical attempt journals, held debits, remaining grants and reclamation.
Read-bearing `WITH` statements are omitted by a leading-`SELECT` count, so retain
the full query and buffer evidence. Explicit lock return-to-transaction-end
intervals include client time, can overstate locks released at a savepoint, omit
implicit locks, and do not measure exact lock wait time. These limits do not
justify dropping those intervals or the associated CPU.

The separate signed fault, native Shinka/Modal, LLM rollover and second-budget
refusal cohorts qualify accounting behavior. They do not change the frozen
performance denominator. Reconcile the selected candidate and fault cohorts
using `CONSOLIDATED_LEDGER.md`; keep token quantities, submission debits and
provider-observed money in their respective columns.
