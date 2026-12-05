# Failed provider checkpoint accounting

This is an offline measurement correction. The nine executed replay files,
frozen workload, application code, v3 analyzer and prior outputs remain unchanged.
The same v4 analyzer must be applied to both sources before comparing results.

The frozen profiler identifies a successful provider checkpoint from its
`PROVIDER_DISPATCH` event and charges its complete transaction to admission.
A budget refusal occurs before that event. Its transaction still executes the
job claim, user and authority fences, connection context, budget work, and outer
rollback. Version 3 charged the budget statements but disclosed the other work
under handler and transaction categories. That was incomplete for the requested
full admission boundary.

Version 4 recognizes the actual failed checkpoint structure:

1. One transaction and backend begin the checkpoint, with successful job claim,
   active owner and authority-revision reads locked `FOR SHARE`.
2. The `provider_budget_dispatch` savepoint is followed by an attempted insert
   into `finnor_os.provider_budget_dispatches` and the reservation/cap reads.
3. Only the observed budget relations and advisory locks occur inside that
   block. This includes first-budget writes before a later budget refuses.
4. The block rolls back to the same savepoint, releases it, and ends with an
   outer rollback. No dispatch or accepted event is present.

Every statement in that complete failed checkpoint is charged to admission,
including context and fences before the savepoint. Exact receipt IDs, statement
hashes, boundary witnesses and every allocation change are emitted into the
private correction audit. Unknown forms using the real savepoint owner abort
the audit rather than silently leaving cost outside admission. Read-only
references, unrelated savepoint owners and successful checkpoints are not
mistaken for failed checkpoints.

The correction also retains all v3 behavior: the actual write target determines
selected-completion settlement, and the complete first-admission CTE and its
context are admission. It checks total database CPU, sample counts, query counts,
accounting counts and exact debit-ledger bytes against the original frozen
analysis. Input bytes are hashed in both passes. The original logs and original
results are preserved; corrected results require a fresh output directory.

Run `python3 verification/budget-ledger/test-offline-attribution-v4.py` for finite
positive, negative, actual-CTE compatibility and full protocol-cost conservation
checks. Run the analyzer with a raw replay directory and a new derived directory.
Recalculate every relevant baseline and candidate using the same analyzer hash;
previous v3 ratios must not be presented as the final inclusive result.

The existing read and lock qualifications remain: leading `SELECT` counts omit
read-bearing `WITH` statements; buffer attribution retains mixed and unmatched
SQL shapes. Explicit lock return-to-transaction-end intervals include client
time, omit implicit locks, and do not establish actual wait duration. The
correction changes accounting scope only; it adds no workload or performance
optimization and makes no claim about unmeasured provider billing.
