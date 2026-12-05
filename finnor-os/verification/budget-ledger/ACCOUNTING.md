# Budget accounting contract

This change keeps two existing admission policies and gives their actual
dispatches durable accounting. The measurement report and independently
reconciled debit exports qualify only their named source and frozen workload.

## Units and owners

| Record | Unit | Meaning |
| --- | --- | --- |
| `llm_usage_daily.completed_tokens` | Input plus output tokens | Indexed projection of completed logical `llm_calls`, retaining their original completion-day admission policy. |
| `llm_usage_attempts` | One physical native transport attempt, or one explicitly labelled custom-adapter invocation | Original Work/run, owner attempt, logical call, ordinal, accepted UTC day, applicable cap and provider identity. Unknown usage is nullable. |
| `llm_usage_settlements` | Provider-observed tokens and separately reported USD | Append-only, idempotent evidence. Actual money is not the configured-rate estimate. |
| `provider_budget_reservations` | Provider submissions | One quota debit, potentially shared by several physical operations of the same logical owner. |
| `provider_budget_dispatches` and `provider_budget_dispatch_debits` | Exact admitted operation and its debit links | Every admitted operation is journaled, without charging a shared reservation again. |
| `provider_budget_grants` | Preallocated submission capacity | Capacity already charged to the hard quota; remaining credit can be consumed by other workers. |
| `provider_budget_opening_balances` | Legacy submission quantities | Historical counter amounts without invented historical owners, provider receipts or money. |

An acknowledgement of a submission establishes a submission count. It does not
establish token usage or a financial charge. Provider charge evidence is stored
separately and remains unknown in fixtures that do not return it. The old
`llm_calls.cost_usd` configured-price estimate retains that limited meaning.

## LLM path

The routed `complete()` boundary reads the applicable cap and the indexed daily
projection. A configured budget refuses non-urgent work when completed usage
has reached the threshold, or when a completed logical call has unknown usage.
Urgent calls retain their quota bypass; an absent budget row retains the
unlimited policy. In-flight reservations are not converted into an invented
token estimate or a new hard token quota.
Calls admitted below the threshold can complete after it has been reached,
preserving the existing concurrency and overshoot behavior.

Physical attempts retain their accepted UTC day even when a response arrives
after midnight. Logical `llm_calls` retain their original completion-time
timestamp. A pre-midnight attempt that completes with unknown usage after
midnight therefore blocks that completion day's nonurgent calls, as before.
The projection's historical `accepted_day` column name does not change the
meaning of the logical history timestamp it indexes.

For a stable first adapter, one statement reads the policy and conditionally
records that exact first intent in the same transaction. The statement commits
before adapter validation, native governor acquisition or transport. It never
holds a connection while another governor transaction needs the pool. The native
OpenAI-compatible, Bedrock and Groq paths and ordinary custom adapters use this
path. Adapter getters and Proxy traps are not evaluated to anticipate a dispatch;
unsupported metadata retains the existing separate path. Composite health
selection stays at its original boundary. Later fallback attempts remain separate
reservations, and an anticipated identity is consumed only on an exact match.

The same completed-usage snapshot governs refusal and urgency. Refusal creates
no intent. A configured adapter or governor can refuse after an intent commits;
if the process witnesses no transport entry, settlement records zero as NOT_SENT.
Worker loss retains the unresolved intent even when it was waiting for governance.
The earlier insert also performs its existing ownership foreign-key checks before
adapter configuration and governance; this is not a claim that every invalid-owner
error retains its former precedence. No authority or foreign key is weakened.

Each wrapped invocation captures a private immutable accounting identity before
admission awaits: tenant, Work/run, owner attempt, source, action, trace and
purpose. Nested owner/source objects are copied. Reservations, settlement and
fallback logical receipts always use that original binding. Changing identity
before adapter or transport entry refuses the send and settles any witnessed
unentered intent as NOT_SENT under its original tenant. The final native entry
check also runs after an awaited owner callback. A caller mutation after wire
entry cannot redirect settlement or turn an accepted response into a retry.
Urgency keeps its existing policy-decision behavior and is not part of this
identity comparison. New wrapped calls explicitly scope their accounting even
when tenantless; raw Composite members retain their enclosing invocation.

Identity metadata must be ordinary data that can be captured without invoking
accessors or Proxy traps. Unsupported identity metadata encounters the existing
budget gate first, then refuses before adapter entry. This restriction does not
invoke new getters before a quota refusal. Adapter-name metadata that cannot be
anticipated still uses the separate reservation path with an immutable call
binding.

Admission paths use prepared transaction-local context and generic plans for
their fixed indexed queries. Every call rebinds and verifies tenant context and
rereads current usage and policy. Planning settings reset on commit or rollback.
The execution-deadline owner still handles the explicit timeout statement. No
usage, authorization result, or prepared-statement warm-up is moved outside
measured admission work. The entire combined statement and transaction envelope
are admission cost, regardless of the raw profiler's historical SQL label.

Before transport entry, an attempt is persisted with a unique physical ID and
ordinal under the logical call. Native transports capture usage from their own
response. Custom adapters have an explicit delivery-unknown boundary; shared
`lastUsage` during overlapping custom calls is not accepted as attributable
usage. Direct, tenantless or externally injected transports outside this routed
boundary are outside its qualification.

Normal call sites pass their stored Work, capability/computer/programme run, and
actual planner or worker delivery identity where available. A caller without
an existing Work/run creates an immutable invocation run. Recall/compaction
source scope is represented by a digest, not a fabricated Work ID. Work and
domain-action foreign keys include the tenant.

The selected logical completion and physical evidence settle in one transaction.
Failed fallback attempts remain visible but do not enter the legacy completed
logical-call threshold. A settlement write failure after a successful response
does not authorize a provider retry: the pre-send reservation remains. A late
usage receipt can enrich an application-selected logical completion; it cannot
invent a successful application result after worker loss.

Repeated evidence is a no-op. Conflicting known tokens, request IDs or exact
decimal money are rejected. A zero-consumption disposition requires a witnessed
local no-send boundary. An existing transport-entered unknown disposition or a
provider request ID cannot be contradicted by a later local no-send claim.
Provider error, worker death, lease expiry and UTC
rollover do not prove zero consumption. Durable pre-send accounting requires an
available database, including for urgent dispatches.

## Capability dispatch and multiple budgets

`remoteCheckpoint()` still checks the existing principal, source authority,
job claim, fence and original deadline. For `PROVIDER_DISPATCH`, its transaction
also calls `reserveProviderBudgetsTx()` and writes the existing remote checkpoint.
The provider send follows the committed checkpoint.

The reservation API sorts budget identities and locks consistently. A savepoint
contains every new dispatch journal, grant debit, counter increment, marker and
reservation. If any required provider budget refuses, all new changes for that
dispatch roll back. An existing earlier debit is retained because the earlier
operation may already have consumed it.

Shinka has one logical submission debit per run. Each new Modal sandbox also
needs its own Modal submission debit. A Modal dispatch binds both budgets
atomically. Modal create and stdin operations have separate attempt journals
but share one sandbox capacity debit. Reusing a logical debit preserves its
original cap; each new operation also records its own requested policy.

Late acceptance settles the original provider attempt. It grants no new
dispatch, read, publication or business-success authority. Settlement selects
only the actual dispatched provider, so a Modal acknowledgement cannot settle
the Shinka optimizer's debit. An interrupted optimizer can therefore remain
held after its already accepted sandboxes settle.

Only a trusted adapter's proved no-send disposition can release a new debit.
It cannot release a debit shared with another unresolved attempt or an adopted
legacy marker whose historical consumption is unavailable. A duplicate exact
dispatch returns reconciliation-required behavior at the capability boundary;
it does not resend.

## Disjoint hard-quota grants

Central allocation is the default. The fleet-level
`FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS=1` mode allocates a bounded portion of
the daily hard quota into several independent grant rows. Subsequent workers
can consume those rows without updating the daily counter on every admission.
The grant is durable database state, not credit cached in a process.

`SKIP LOCKED` lets a worker use another available grant. If all available credit
is temporarily locked, the slow path waits before deciding that the quota is
exhausted. Multi-budget dispatches retain common bucket lock ordering to avoid
inverting locks with a larger reservation. Disjoint mode does not promise to
remove every lock from every dispatch.

Unused credit and uncertain consumption have different dispositions. Only
unused grant credit can be reclaimed. Cap-change reclamation inside a refused
reservation's savepoint rolls back with that reservation; an explicit later
reclamation can recover proven-unused credit. Measurements must retain both the
pre-reclamation stranded capacity and the cleanup work.

The independent conservation check, per tenant/provider/metric/accepted day, is:

```
daily allocation = opening balance
                 + active non-adopted reservation quantities
                 + remaining free grant capacity
```

Adopted legacy reservations overlap the opening balance. They are not added
again. Grant capacity separately reconciles to remaining, reclaimed and consumed
allocations; released debits remain in history.

## Migration and rollback

Drain legacy capability budget writers before applying 0208, and keep them
stopped until the ledger-aware release takes over. A table lock makes the
opening snapshot consistent with in-flight writes; it does not turn a legacy
binary that resumes after migration commit into a ledger writer.

0207 locks `llm_calls` while building the canonical daily projection and
installing its maintenance trigger. Existing inserts, updates and deletes keep
the projection exact. 0208 locks `api_rate_limits` before copying its opening
balance and installing protection against releases of ledger-owned consumption.
Both run in the existing transactional migration owner. Backfill and lock costs
belong in the migration evidence, separately from recurring admission cost.

Enable disjoint grants only after the old fleet is drained. Before disabling
that mode or rolling back to a central-only writer, quiesce admissions, reclaim
only unused grants, and verify that remaining free credit is zero. Preserve all
attempts, settlements and unresolved reservations. Never reset counters, drop
the accounting tables, or refund ambiguous consumption to make a rollback fit.

## Qualification boundaries

The frozen replay uses signed owner routes, real Work and capability handlers,
the real queue and fences, and ordinary application/worker database roles.
Provider transports are controlled fixtures whose journals are independent of
the database export. Native Shinka qualification additionally uses the pinned
optimizer, official Modal SDK protocol and the original allocation checker;
its loopback Modal service does not run a guest VM or submitted code.

Backend user plus system CPU is measured independently of request latency.
Admission includes required accounting context and checkpoint fences; settlement,
other handler work, retries, refusals, grants and unresolved consumption remain
visible. Explicit lock intervals run from lock return to transaction completion;
they include client time and are not a precise measurement of PostgreSQL wait
time or of every implicit lock.

The inclusive v4 attribution also charges the complete failed provider checkpoint
transaction to admission, including claim and authority fences before the budget
savepoint. Apply the same versioned correction to both measured builds and require
CPU, query, sample and debit conservation. `REPLAY_V4.md` describes the current
reproduction procedure without modifying the frozen workload or its nine files.

The requested busy-trace ratio, each component's ratio, and the small control
are reported separately. An aggregate result cannot establish a provider-path
speedup, a live billing result, or an end-to-end service speedup.
