# Independently consolidated debit ledger

`consolidate-ledgers.py` reconstructs one debit ledger from the raw tables and
controlled provider observations for the frozen handler trace, the signed fault
cases, the native Shinka/Modal protocol case and both LLM rollover variants.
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
  --output NEW_OUTPUT_DIRECTORY
```

The program requires a new output directory. Runtime exports and the generated
ledgers contain detailed identifiers and are delivered privately. Source and
reproduction instructions belong in the repository.

## Outputs and units

| File | Meaning |
| --- | --- |
| `debit-ledger.csv` | One row per token-attempt record or submission reservation, with immutable owner, first attempt, UTC day and applicable cap. Input and output tokens are separate columns; submission quantities never enter those columns. |
| `attempt-ledger.csv` | Every model attempt and provider operation journal in the selected cuts, including operations sharing an existing debit and the explicitly rehydrated historical operation. |
| `provider-observations.csv` | Controlled model callbacks, native model HTTP POSTs, usage GETs, provider creates/reads and every official Modal SDK RPC, separately typed and linked to accounting identities where supported by evidence. |
| `grant-capacity.csv` | Allocated, bound, free and reclaimed submission capacity, with the original grant day and cap. Free credit is distinct from a held consumption debit. |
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

Twelve finite corruptions must fail: a duplicate model attempt, invented actual
charge, changed cap, missing provider create, missing atomic budget link, lost
free grant capacity, substituted Work, substituted settlement tenant, unrelated
grant provider, unrelated HTTP readback identity, changed owner kind, and a
contradictory Modal settlement identity. These mutate memory only; retained
evidence remains unchanged.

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
