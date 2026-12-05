# Second provider refusal at the actual capability checkpoint

The normal native Shinka path first reserves its logical Shinka submission and
then requests Modal children. The ledger sorts a child's requirements as Modal,
then Shinka. Exhausting Modal on that path therefore exercises a refusal of the
first sorted requirement. The direct ledger integration test separately covers
a second-requirement refusal, but cannot establish the signed handler boundary.

This additional finite case replaces only `executeShinka` with a controlled
adapter through Vitest's existing module substitution. Signed HTTP authentication,
source freezing, authority decisions, `JobQueue`, `runCapabilityProvider`,
`executeCapabilityRun`, `remoteCheckpoint`, claim checks and PostgreSQL all run
their ordinary code. No provider budget row is manually seeded or modified.

The caps remain Shinka **1 submission** and Modal **8 submissions** throughout:

1. An earlier signed run commits the real Shinka checkpoint, sends one request
   to the controlled loopback provider, and records its acceptance through the
   real checkpoint settlement. That settled debit exhausts Shinka.
2. A fresh signed run's controlled adapter requests a Modal child at its first
   checkpoint. The actual owner creates both budget requirements. Canonical
   order processes Modal first, creating a new grant allocation, counter,
   reservation, marker and dispatch link, then refuses exhausted Shinka.
3. The driver witness records successful database writes and the savepoint
   rollback. Independent snapshots require every earlier quota/debit row to be
   unchanged, with no Modal row or refused dispatch left behind. The controlled
   provider must receive no request for the refused run.

Both original accepted deadlines, request digests, authority decision IDs and
actual delivery claims are exported. Current claim, principal and authority
checks execute before the reservation. A quota refusal ends that checkpoint
before its final run update, exactly as in production; the earlier successful
run also exercises the committed deadline-fenced update. The fixture does not
claim native optimizer execution, a live provider, guest execution, token usage
or known money. The native Shinka qualification remains a separate case.

From `finnor-os`, using the qualified Node runtime, set
`BUDGET_SECOND_REFUSAL_OUTPUT` to a fresh private directory and run:

```sh
node verification/budget-ledger/run-second-provider-refusal.mjs
python3 verification/budget-ledger/reconcile-second-provider-refusal.py "$BUDGET_SECOND_REFUSAL_OUTPUT" --output "$BUDGET_SECOND_REFUSAL_OUTPUT/independent-reconciliation"
```

The runner creates a separate disposable PostgreSQL instance and saves before
and after source hashes. Detailed SQL, identifiers and provider journals belong
in the private proof archive. Publish source and a controlled-fixture aggregate
summary only. This correctness case must not run beside a CPU measurement.
