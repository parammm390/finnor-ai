# Native Shinka budget qualification

This source prepares a separate correctness run. It is not part of the database CPU replay and must not execute during that replay's exclusive measurement window. A source commit is not a passing qualification receipt.

The harness reuses the original S3 model fit, S4 policy synthesis and S5 allocation fixture to create separate development and holdout problems. It runs the installed Shinka engine at commit `8adc053a2ce4511ad2ac310e004c530a73fb974a`. A preflight compares every installed Shinka Python source file with the corresponding pinned Git object and checks Modal SDK version `1.6.2`.

Modal is an explicit loopback gRPC fixture using the official SDK. It records the actual protocol requests and returns labelled synthetic results. It never executes the candidate program or its bootstrap. This qualification does not establish live Modal billing, guest isolation, or native method admission. The original S5 checker remains outside the fixture.

## Required runtime

Use the project's Node 22 runtime with its installed dependencies. Supply these environment variables before running:

- `FINNOR_CAPABILITY_PYTHON`: Python interpreter containing the pinned Shinka package and official Modal SDK.
- `FINNOR_SHINKA_SOURCE_DIR`: Git checkout whose HEAD is the pinned Shinka commit. The installed package's Python files must match that commit.
- `FINNOR_S3_PYTHON`: Python interpreter for the existing S3/S4 owner fixture. It defaults to `FINNOR_CAPABILITY_PYTHON`.
- `FINNOR_S5_PYTHON`: Python interpreter for the existing S5 owner fixture. It defaults to `FINNOR_S3_PYTHON`.
- `FINNOR_NATIVE_BUDGET_OUTPUT`: optional fresh output directory. The default is `verification/budget-ledger/results/native-shinka-budget`. An existing directory is refused so an earlier receipt is not overwritten.

The harness installs nothing. After the exclusive CPU window has closed, run from `finnor-os`:

```sh
node --import=tsx verification/budget-ledger/native-shinka-budget.mts
python3 verification/budget-ledger/reconcile-native-shinka.py verification/budget-ledger/results/native-shinka-budget
```

If a custom output directory is supplied, pass that same directory to the reconciler.

## Cases and accounting

Fixture setup uses the original owner fixture's development headers. Both Shinka capability intakes and reads use `browserHttpFixture` with `AUTH_DEV_BYPASS=0`. API work runs as `finnor_app`; each exact accepted job is claimed and executed through the real queue as `finnor_worker`. The raw role observations, signed refusals and foreign-owner read are exported.

The first Shinka run has a daily Shinka cap of 2 and a Modal cap of 100, with disjoint grants enabled. Its finite case requires four sandbox evaluations and one model proposal. Each sandbox has separate create and stdin attempt journals but only one Modal capacity debit. A stdin SDK operation may produce multiple protocol chunks; the reconciler counts each raw request and maps it to its one durable stdin operation.

The second Shinka run keeps the Shinka cap at 2 and changes Modal's cap to 4. The existing four sandboxes already exhaust that quota. Its logical Shinka attempt is admitted; new Modal child reservations must refuse without another create or stdin send, and the refused child's attempt journal must not commit. The Shinka debit remains unresolved. The refused run's model proposal count is observed, not assumed.

An atomic refusal can roll back its attempted reclamation of free grants from the previous cap. The harness therefore exports separate `after-success`, `after-refusal`, and `after-reclamation` snapshots. Only after preserving the refused state does it explicitly reclaim proven unused Modal grant capacity in a separate transaction. Every driver query in that reclamation transaction is recorded, including transaction and tenant-context work. The harness asserts that no debit row changes during this cleanup.

The provider query witness records actual budget SQL and transaction/savepoint boundaries without replacing the production driver or reservation implementation. Its rejected inserts and rollback records allow the independent reconciler to distinguish refused attempts from committed dispatches.

## Evidence and limits

The output contains the native dataset and owner receipts, installed-source pin evidence, signed intake/readback records, provider protocol journal, model adapter journal, SQL witness, all provider accounting tables, legacy aggregate counters and opening balances, LLM accounting tables, capability runs/events, and queue deliveries. Before/after source hashes bind the run to the recorded source cut.

The independent Python reconciler reads those raw exports and writes its own debit ledger and reconciliation report. It does not accept the harness's summary counters as accounting evidence.

Submission capacity, model tokens and money remain separate. The local model adapter does not report token usage or provider charges, so those fields remain unknown. Its adapter-facing owner fields remain absent because production removes internal accounting metadata before invoking an adapter; separately labelled harness context and the actual trace ID support ownership reconciliation. No provider request ID or hidden physical delivery is invented.

Persist the complete raw output and independent reconciliation with the source revision before treating a passing status as a delivered qualification. Missing raw files cannot be replaced with a historical summary.
