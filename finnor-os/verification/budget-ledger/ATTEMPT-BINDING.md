# Capability acceptance binds to the original dispatch

`settleCapabilityBudgetCheckpointTx` resolves a reservation by tenant, capability run, provider, operation, and accepted request digest. It deliberately does not substitute the claim of a later polling worker for the original dispatch claim. The dispatch row itself stores the exact original claim token, job, fence, and immutable accepted day; settlement uses its original `attempt_id`.

## Why the current handlers produce at most one candidate

A provider dispatch checkpoint calls `assertCurrentClaim`, verifies current authority, inserts the reservation, and persists the remote marker under the run's current `worker_claim_token` in one transaction. The provider call is reached only after that transaction commits. An expired or replaced claim cannot commit a new dispatch; a failed final run update rolls its reservation back.

Recovery in `claimRun` turns a RUNNING run with a `dispatching` marker into UNKNOWN. It also makes Shinka and GEPA non-resumable after any remote state. The remaining adapters enforce these operation-specific transitions:

| Adapter | What permits a new operation | What recovery can do after a marker |
| --- | --- | --- |
| Parallel submission | Empty remote state | An unaccepted marker becomes UNKNOWN. An accepted remote ID permits reads, never another create. |
| PageIndex document | Empty entries and empty remote state | An accepted document ID permits tree reads. An invalid or dispatching marker cannot submit again. |
| PageIndex chat | Empty remote state at adapter entry | Any interrupted state requires reconciliation. Each uninterrupted document chat has its own index ID and ordinal. |
| Modal create | Empty remote state | Recovery cannot recreate a sandbox from its dispatching marker. |
| Modal stdin | An acknowledged sandbox in `awaiting_input` | The distinct `stdin` operation commits `input_may_have_left` before sending. A later worker can observe that sandbox but cannot resend stdin. |
| Shinka | Empty original optimizer state | The optimizer is non-resumable after a marker. Each sequential evaluation receives a new physical UUID; create and stdin have distinct operation names and share one capacity debit. The pinned engine runs with one evaluation job. |
| GEPA and provider controls | Their original operation-specific initial state | The durable accepted or dispatching state prevents a repeated side effect. Read-only controls acquire no submission debit. |

If a create acknowledgement arrives after the dispatching worker loses its lease, the stale-claim branch can append that fact and settle the original dispatch. It cannot change the run's current remote state or acquire new dispatch authority. A newer worker sees the committed marker and cannot create a competing candidate for that same operation. If a valid later worker advances Modal from create to stdin, those operation names remain different, so the old create acknowledgement still selects only the create attempt.

## Evidence and limits

The source boundary for this reasoning is `execution.ts`, `job-claim.ts`, `budget-accounting.ts`, the Parallel/PageIndex/Modal adapters, and `shinka-execution.ts`. The signed fault qualification physically kills a worker after a committed reservation and after provider acceptance, then runs canonical lease recovery. Its raw dispatch and delivery exports allow checking one committed operation against multiple delivery attempts. Native Shinka qualification separately exports every create/stdin operation and its original claim.

The existing release test `late-accepted-receipt-is-reconstructible-after-lease-loss` exercises the real stale-receipt branch. Its existence is a source-level observation; this document does not claim that the entire release suite was rerun as part of the budget qualification.

This is an invariant of the current capability handlers, not a new uniqueness constraint in the generic provider ledger. Direct administrative mutation of accepted remote state or a future adapter that retries an identical operation would require revisiting it. The generic ledger supports explicit distinct attempts, and its latest-row lookup must not be treated as permission to resend an unresolved capability operation. No production change was made from this audit alone.
