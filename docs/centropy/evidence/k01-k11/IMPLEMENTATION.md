# K01–K11 implementation and correctness boundaries

This note explains the production changes and their validation. Saturation curves, outcome reconciliation, resource measurements, and the final replay result belong in the accompanying results report. Passing a correctness gate or improving a query plan does not establish the requested 100× end-to-end improvement.

## Revisions

| Revision | Commit | Role |
| --- | --- | --- |
| Baseline | `dca4921324fe138b5f44bdf81a7ac208d624aef4` | Original production implementation used for the baseline replay. |
| Iteration 1 | `80f7f6ce621e3160cc2c6de7eb5f5c3f7738df6a` | Eligible-tenant shortlist, generation-aware idle cache, transaction-local ORM construction, and batched transaction setup. |
| Final candidate | `5c179da3616ce5e11438d018d7b1184a0fd5a697` | Adds narrow per-tenant job candidates and a locked selection CTE; frozen target of the final replay. |

The production changes are confined to [queue.ts](../../../../finnor-os/apps/worker/src/queue.ts) and [packages/db/index.ts](../../../../finnor-os/packages/db/index.ts). The replay harness and probes are separate benchmark code. The final candidate does not change the compute governor, database schema, resource-policy capacities, API limits, provider quota, worker count, worker concurrency, or queue polling interval.

## Queue selection

### Baseline and iteration 1

The baseline `CLASS_CLAIM_SQL` starts from durable `compute_tenant_claim_state` rows. A lateral query finds each tenant's first compatible, due, queued job. The outer query applies the tenant inflight limit and fairness order, then locks one tenant state row with `FOR UPDATE OF s SKIP LOCKED`. Historical fairness rows remain after a tenant's queue empties, so those rows can cause candidate searches that yield no work.

Iteration 1 first materializes the distinct tenant keys having a compatible, due, queued job in the statement's snapshot. Joining this shortlist to the durable state table avoids searching inactive tenants. It retains the original lateral job selection and all original ordering and locking conditions. No historical cursor is deleted or reset.

Tracing the complete iteration-1 curve identified substantial remaining time in serialized claim selection. The shortlist still left a separate lateral candidate search for each eligible tenant. This motivated the second queue change; the final replay determines its effect on verified outcomes.

### Final candidate

The final `CLASS_CLAIM_SQL` has three stages within one SQL statement:

1. `tenant_candidates AS MATERIALIZED` uses `DISTINCT ON (eligible.tenant_key)` to retain one candidate per tenant. It carries only the job ID, tenant key, due time, and priority. The queued/due/class/type/protocol predicates precede selection. After `tenant_key`, its ordering terms are exactly the original per-tenant terms: aged status, aged due time, priority descending, due time, and job ID.
2. `selected_candidate AS MATERIALIZED` joins these candidates to the durable tenant state. It retains the original running-count limit and outer fairness order, then takes the original `FOR UPDATE OF s SKIP LOCKED` lock and `LIMIT 1`.
3. The outer query fetches the chosen job's full row by ID. Payloads are not carried through per-tenant candidate materialization.

All three stages share one statement snapshot. The transaction continues to hold the selected tenant state lock while the queue performs its existing conditional job update, cursor update, delivery-attempt insert, and commit. A competing job change must still satisfy the later status, protocol, workload-class, ownership, and fencing checks; the rewrite does not replace those checks with a candidate-list assertion.

### Fairness and exact scope

The final query retains the explicit `__global__` tenant bucket. Priority aging, priority ordering within a tenant, the outer priority bands, `last_claimed_at` ordering, tenant-key tie breaking, and the running-count limit are unchanged. This preserves the selection policy; it does not independently establish an original production fairness latency budget.

An exact staging `claimScope` is applied in `tenant_candidates` **before** `DISTINCT ON`. Otherwise, a higher-priority neighboring job could become the tenant's representative and suppress the requested original job. The existing SQL replacement still has one `WHERE eligible.workload_class=$2` target. The new regression supplies both a higher-priority job in the same tenant and a higher-priority job in another tenant; only the requested original job may run.

The cutover shared lock, epoch checks, compatibility checks, claim token/fence, delivery ledger, lease renewal, shutdown handling, and conditional completion updates remain in their existing owners.

## Generation-aware idle-cache invalidation

A failed claim can mean that a tenant is temporarily at its inflight limit, rather than that no queued work exists. The baseline caches an empty result for two seconds. Without invalidation, local enqueue or handler settlement could make work eligible while that cached result continued to suppress the next claim.

`invalidateEmptyCache()` advances a local availability generation and clears the cached-empty timestamp. It runs after a successful enqueue insert, successful recovery changes, handler settlement, and handler registration. Database mutations invalidate after their writes commit. Duplicate enqueue attempts that insert nothing do not report new availability.

`tick()` captures the generation before building the compatibility list and before waiting for the process claim gate. An empty result is cached only if the generation still matches. This prevents an older database result from overwriting a newer enqueue, registration, or settlement signal. The final settlement block invalidates even if heartbeat shutdown throws; it does not grant a lease or bypass a failed settlement write.

This change does not notify another process or interrupt a slot already sleeping in the original polling loop. The two-second idle polling interval remains unchanged.

## Transaction ownership and ORM construction

### Preserve the scoped client while reducing construction work

The baseline already defers ORM construction until first use, but its first explicit operation constructs Drizzle with the full relational schema. Repeating that construction inside short tenant transactions adds CPU and connection occupancy, including when the transaction holds a material-state lock.

`transactionDb()` now first constructs `drizzle(client)` for explicit table operations. Access to `query`, `_`, or `transaction` promotes the same local target to `drizzle(client, { schema })`. Every top-level reflection and mutation trap also promotes first, so freezing, descriptors, deletion, and prototype operations cannot leave the object requiring structural promotion after it becomes nonextensible.

The proxy identity and `scopedOrmClients` WeakMap binding remain unchanged. Both forms use the same scoped PostgreSQL client. No relational instance, authorization result, tenant state, or business result is cached across transactions. The same-client `transactionClient()` and material-lock owner port remain available.

### Batch setup without weakening context or deadlines

`withTenantClientTransaction()` sends the existing parameter-free `BEGIN`, `SET LOCAL search_path`, and `SET LOCAL statement_timeout` statements in one client call. Tenant and optional user settings share a parameterized call. The separate `current_setting('app.tenant_id', true)` verification remains before caller SQL. Isolation and read-only options are retained; commit, rollback, and release remain explicit.

The existing [execution deadline wrapper](../../../../finnor-os/packages/db/execution-deadline.ts) recognizes the grouped statement's initial `BEGIN`. It then re-arms the remaining server statement budget before the next setup query. Deadline expiry continues to use bounded cleanup and discard the timed-out client. No business deadline is extended by the batching change.

## Locks intentionally retained

The signed rejection path reaches two meaningful advisory-lock owners:

- `pe_v3_material_write_fence()` in [the closing migration](../../../../finnor-os/packages/db/migrations/0173_v3_autonomous_transaction_closure.sql) serializes material changes with closing publication and provider egress. Its triggers cover authority decisions, domain actions, and other material tables.
- `lockTenantWorkEventFabricTx()` in [event-fabric.ts](../../../../finnor-os/packages/db/event-fabric.ts) takes the material lock and the tenant event-fabric lock. Event ingestion, wait creation, wake claims, and timeout arbitration use this ordering to avoid lost wakes.

These locks are not a redundant per-request authority bootstrap. They remain intact. In particular, observing no currently visible closing programme or event wait would not justify bypassing the corresponding lock: creation can be concurrent. The implementation reduces work and round trips around the protected operations instead.

## Compute governor

[compute-governor.ts](../../../../finnor-os/packages/db/compute-governor.ts) is unchanged. The frozen supported DuckDB workload does not exercise governed remote provider invocations, so its curves cannot establish a governor throughput improvement.

The policy lock remains a separate statement before active-lease counting. Combining lock acquisition and dependent counts into one statement can retain a snapshot taken before a competing grant commits, even if the lock is obtained later. Preserving the existing lock-then-fresh-count sequence protects atomic capacity admission, mandatory resource keys, tenant limits, interactive reserve, and lease fences. The added contention regression guards this invariant without claiming performance evidence.

## Validation and its limits

The coordinated gates passed 43 focused cases for iteration 1 and 44 for the final candidate, including the new exact-scope case. Backend TypeScript validation and the existing 100,001-job query-plan/load gate also passed. The relevant tests are in [scope3-compute-plane.test.ts](../../../../finnor-os/tests/integration/scope3-compute-plane.test.ts) and [scope3-compute-load.test.ts](../../../../finnor-os/tests/integration/scope3-compute-load.test.ts).

| Coverage | Guarantee exercised |
| --- | --- |
| Explicit-to-relational use, including frozen and reflected ORM objects | Actual restricted-role RLS; same backend PID and transaction ID; same-client owner access; clean pooled context and subsequent tenant isolation. |
| Callback failure and hostile cross-tenant insert | PostgreSQL RLS refusal, rollback of preceding writes, and no leaked tenant/user/timeout state. |
| Grouped setup with a short execution deadline | A real three-second sleep rejects under a 500 ms execution budget; a clean tenant transaction remains usable afterward. This is a regression check, not an interactive latency percentile. |
| Empty probe, concurrent enqueue, and settlement | New local availability survives cached or delayed empty results; a freed inflight slot can be claimed again. |
| Exact scoped claim | Only the requested lower-priority original job executes; both higher-priority neighbors remain queued with zero attempts. |
| Multi-policy contention | One complete grant at capacity one, no partial losing grant, and increasing successor fences. |
| Retained claim tests | Concurrent claim boundaries, aged-peer fairness, fresh priority, global buckets, cutover, and shutdown races. |

The 100,001-job gate uses actual PostgreSQL plans and controlled claims with trivial handlers. It verifies query-plan and claim properties; it does not measure real-handler end-to-end throughput. Only the frozen open-loop replays and independently verified outcome ledgers support that comparison.

Remaining limitations include the cost of sorting and materializing candidates for large eligible backlogs, unchanged serialized claim admission and idle polling, and the absence of repeated randomized runs or statistical confidence intervals. These changes do not create an original production p95 budget or resource contract where one was unavailable. The results report must therefore keep local measured improvements separate from any claim that all original production requirements have been met.
