# Independently consolidated debit ledger

This is a newly reviewed documentation revision for the recovered v2 auditor,
whose complete source has SHA256
`750e0d1d7779323dd72d08864bf8c05919f27ee344570757ef9dbdfb921d7505`.
It was checked against that source. It does not reproduce the unavailable
earlier expanded guide or serve as a new execution receipt.

`consolidate-ledgers.py` reconstructs one debit ledger from the raw tables and
controlled provider observations for the frozen handler trace, the signed fault
cases, the native Shinka/Modal protocol case, both LLM rollover variants, and
the separate second-provider refusal fixture. These are six cohorts, supplied
through five input directories because the rollover directory contains two
variants.
It imports neither application accounting code nor the scenario auditors. Each
scenario must already have passed its separate audit; its independently written
debit CSV is compared only after raw rows have been reconstructed.

Run the individual auditors first, then supply their evidence directories:

```sh
python3 verification/budget-ledger/consolidate-ledgers.py \
  --replay REPLAY_DIRECTORY \
  --signed SIGNED_FAULT_DIRECTORY \
  --native NATIVE_SHINKA_DIRECTORY \
  --rollover LLM_QUALIFICATION_DIRECTORY \
  --second-refusal SECOND_PROVIDER_REFUSAL_DIRECTORY \
  --output NEW_OUTPUT_DIRECTORY
```

The program requires a new output directory. Runtime exports and the generated
ledgers contain detailed identifiers and are delivered privately. Source and
reproduction instructions belong in the repository.

Supply one selected qualification cut for each input. In particular, use either
the direct-app rollover qualification or its CI-role equivalent, not both as
additional consumption. Retain predecessor runs as historical evidence without
adding the same scenario twice to the final ledger.

## Input cuts

| Input | Raw evidence used |
| --- | --- |
| `--replay` | Database exports and the controlled model/provider journals, with the separately reconciled replay debit CSV. |
| `--signed` | Final raw database tables, provider request journal, and signed scenario cases. The prior-day rehydrated run is explicitly identified. |
| `--native` | Final database tables, model journal, and all observed official Modal SDK RPCs. The separate native scenario audit establishes the engine execution qualification. |
| `--rollover` | The `normal` and `settlement-fallback` provider journals and final snapshots after resumed nonurgent completion. Each retains its own accepted day and logical completion day. |
| `--second-refusal` | Before-seed, after-seed and after-refusal tables; actual driver query parameters/results; provider HTTP request/response; signed run cases; runtime role and environment records. |

## Outputs and units

| File | Meaning |
| --- | --- |
| `debit-ledger.csv` | One row per token-attempt record or submission reservation, with immutable owner, first attempt, UTC day and applicable cap. Input and output tokens are separate columns; submission quantities never enter those columns. |
| `attempt-ledger.csv` | Every model attempt and provider operation journal in the selected cuts, including operations sharing an existing debit and the explicitly rehydrated historical operation. |
| `provider-observations.csv` | Controlled model callbacks, native model HTTP POSTs, usage GETs, provider creates/reads and every official Modal SDK RPC, separately typed and linked to accounting identities where supported by evidence. |
| `grant-capacity.csv` | Allocated, bound, free and reclaimed submission capacity, with the original grant day and cap. Free credit is distinct from a held consumption debit. |
| `second-budget-refusal.csv` | The separate denied dispatch, including the first provider's actual transient allocation and debit, the exhausted second budget, rollback, and zero durable first-provider consumption. This row is not an admitted attempt or a committed debit. |
| `money-observations.csv` | Actual money evidence, with currency `USD` separate from the associated budget unit. Empty amounts mean unknown. No configured token rate is treated as an actual charge. |
| `reconciliation.json` | Input and output hashes, exact auditor hash, per-cohort counts, retained limitations and results of corrupt-data counterexamples. |

`owner_attempt_kind` explains each `owner_attempt_id`: a model may carry a Work
planner attempt or a capability delivery claim token; a provider operation is
joined to its actual `job_delivery_attempts.id`. `claim_token` is also retained
explicitly. The rehydrated prior-day fixture does not invent a missing historical
delivery identity.

One provider operation can require more than one budget. One submission debit
can also support several distinct operations: Modal create and stdin journals
share the sandbox debit, and nested Modal operations retain the Shinka run debit.
The attempt and debit tables therefore have deliberately different row counts.
Never sum those counts as if both were submission charges.

For model rows, the captured cap has unit `completed_tokens`. The accepted UTC
day identifies the physical attempt; the separate logical completion day
identifies the existing completed-usage policy projection. The ledger does not
turn that threshold policy into a hard token reservation quota.

## Independent checks

The auditor joins Work/planner and run/job/claim/fence identities, verifies
settlement tenant identity, requires every dispatch's requested budget set to
match its debit links, checks the original accepted day and cap, and verifies
that a provider's acceptance settles only its own budget. Bound grants must
match reservation tenant, provider, metric, unit, day and cap. Each grant and
daily quota balance is reconstructed from raw quantities.

Controlled provider observations must bind to the exact attempt and remote ID.
Modal sandbox identifiers must agree between create/stdin RPCs and every known
accepted settlement for that operation. Model usage is compared with the
observed callback or HTTP usage and selected logical receipt. Duplicate debit
and attempt identities are rejected both within and across cohorts.

Daily submission capacity must equal opening balances plus non-adopted,
unreleased debit quantities plus unused grant quantities. Adopted quantities
must fit within the recorded opening balance. Each grant's allocated capacity
must equal its bound debit quantities plus free capacity plus explicitly
reclaimed capacity. These equations prevent an identity marker, an opening
balance, and its adopted debit from becoming three additive charges.

### Second-provider refusal

This fixture has constant Shinka cap 1 and Modal cap 8. A signed seed run consumes
and settles the one Shinka submission. A fresh signed run then reaches a Modal
child checkpoint whose requested budgets are ordered Modal first, Shinka
second. The checker requires evidence that the Modal counter allocation, eight
new grants, grant consumption, first debit, identity marker and dispatch link
actually executed before the Shinka counter read reported 1 of 1 used.

The transient dispatch must match the exact run, job, claim token, claim fence,
worker, operation, reservation keys, original accepted UTC day and requested
caps. Its ordered writes and rollback must use the same observed worker
connection. The checker locates the enclosing `BEGIN` and requires its first
transaction-ending boundary to be `ROLLBACK` after the budget savepoint was
rolled back and released. A later unrelated rollback cannot mask a prior
commit.

All seven budget/counter tables must remain identical between after-seed and
after-refusal. The seed's settled debit remains present, and the HTTP journal
must contain only its one accepted POST. The response's optimizer run ID and
request digest must match the seed's provider-state evidence; no provider
request ID is fabricated. Both signed runs must retain their authority decision,
request digest, job binding and original deadline, with one delivery each.
The refused dispatch has no final admitted attempt, debit, provider POST or
stranded new capacity. The final checkpoint deadline compare-and-set is not
reached on this refusal branch; it must not be reported as executed.

Only the optimizer adapter is replaced in this additional fixture. Signed API
entry, queue claim, capability runner, authority checks and checkpoint
transactions remain real. It is labeled `CONTROLLED_ENGINE_HTTP_FIXTURE`, not
native optimizer execution. Its rolled-back row belongs only in
`second-budget-refusal.csv`; other trace and native-scenario refusals remain in
their own measured scenario reports.

### Finite corrupted-evidence controls

Seventeen corruptions must fail before the program writes a successful ledger:

- A duplicate model attempt, invented actual charge, changed submission cap,
  missing provider create, missing atomic budget link, or lost free grant credit.
- A substituted Work, settlement tenant, grant provider, HTTP readback identity,
  provider owner kind, or Modal settlement identity.
- A missing second-budget rollback, first-budget write reported as unexecuted,
  invented send for the refused run, commit before a later rollback, or changed
  refused operation.

These controls mutate memory only. Retained raw evidence remains unchanged.
They are finite checks for the selected contracts, not a claim that every
possible corruption is detected.

## Scope limits

These are controlled verification cohorts. Custom model callbacks expose no
independent evidence of hidden physical sends or retries. The native Modal
fixture observes the official SDK's loopback protocol without running a guest
VM or establishing a live bill. Native Shinka execution is established by its
separate source-pinned scenario audit; consolidation verifies its accounting
identities and linked protocol observations.

The provider GET journal records received requests, not response bodies. A
received GET is linked to the same remote identity; any stronger result claim
must come from the corresponding scenario readback evidence. Prior-day recovery
uses an explicitly rehydrated historical journal. Model rollover uses a prior-day
admission clock cut with actual HTTP and PostgreSQL, not literal real-time
midnight passage.

The combined cut contains selected completed model calls. An unexpected held,
fallback or no-send model attempt makes this finite checker fail rather than
silently disappear. The additional focused integration tests are separate
qualification evidence, not additional rows in the frozen handler/fault cohorts.

Passing this accounting audit does not establish the CPU target. Performance
uses the separately frozen workload, matched source cuts, full transaction cost
allocation and the same versioned offline CPU analyzer on both builds.
