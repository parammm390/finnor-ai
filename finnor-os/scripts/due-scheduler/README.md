# Durable scan scheduling qualification

The worker's scheduler now queries deadline and eligibility state and publishes
ordinary queue jobs under the existing `proactive-scheduler` lease. SQL checks
the exact owner, token, and fence before enqueue. Idempotency keys survive a
leadership transfer. Both the existing queue claim and the scheduled handler
still apply their current authority and recovery rules.
The enqueue function runs as a non-login role with access to deadline and
eligibility columns. Application and worker logins keep their existing row
policies and have no membership in the scheduler role.

| Registered scan | Trigger and owning state |
| --- | --- |
| `scan_approval_expiry` | Indexed pending-action deadline. Action and policy writes maintain it transactionally. The handler locks the action and rechecks its immutable revision or current supported legacy rule. |
| `recover_objectives` | Indexed objective wake, expired objective lease, and waiting-event deadline. The regular recovery pass also admits runnable and approval-blocked objectives when the current delivery is missing. |
| `recover_computer_tasks` | Nonterminal run at its hard deadline or without a live delivery, terminal waiting parent, or unreleased provider session. Recovery still interprets the original worker and provider evidence. |
| `scan_epistemic_freshness_v2` | Current graph control with an indexed proposition deadline. |
| `recover_epistemic_changes_v2` | An accepted, unfinished change with no live delivery. |
| `refresh_epistemic_graph_v2` | Changed graph structure epoch or unfinished shadow verification. |
| `scan_dlq_triage` | Open letters whose current family counts can change their dispositions. |
| `scan_watchdog` | Active workflow, unfinalized receipt, pending approval, or possibly abandoned provider operation. The watchdog owns its age thresholds and reconciliation. |
| `scan_integration_health` | Existing communication binding, on its original periodic window. |
| `scan_connection_health` | Active profile with a required connection, on its original periodic window. |
| `sync_sources` | Connection for an owned source adapter. The existing owner checks scope cadence, permissions, and provider evidence. |
| `maintain_integration_subscriptions` | Verified scope needing provisioning, expired or due subscription, or disabled scope awaiting cleanup. Discovery and dispatch share the owning subscription's renewal and lease timestamps. |
| `scan_reliability_alerts` | Hourly rolling thresholds, provider circuits, and secret-store health. |
| `project_read_models` | Hourly projection refresh and missed invalidation recovery. |
| `learning_digest` | Daily history window and governed learning proposals. |
| `purge_retention` | Daily policy age checks and protected hold handling. |
| `daily_scorecard` | Daily snapshot and upsert. |

Committed deadline owners wake an elected PostgreSQL listening session. Known
deadlines arm a single timer. The session heartbeat checks the connection
every 30 seconds. A wake acquires the existing durable scheduler lease for
the admission transaction and releases it in that transaction. The regular
sweep still runs after a lost notification and retains the original cutoff,
repair, and older-binary paths. When the listener is unavailable the worker
can use its regular durable leadership lease.

The background scheduler can complete a bounded set of database-only scans
inside their admission transaction. Each original job key has a delivery
attempt, the incremented job fence, and the scheduler fence. A busy queue,
restricted or ambiguous input, real provider, or unsafe proof leaves the job
for its ordinary worker. Projection and readiness outputs are computed from
the verified inputs. The retention handler can finish an empty sweep after
checking all default-policy sources. Configured retention policies and due
records use the existing hold-aware owner. The qualification checks the
resulting projection contents against the canonical read models.

## Reproduce

Freeze the baseline revision, dependency locks, CPU allocation and PostgreSQL
settings. Copy `replay.mts` and `../s7/native-owner-database.mjs` into the same
locations in the baseline checkout. Run each command from its checkout's
`finnor-os` directory.

```sh
node --import=tsx scripts/due-scheduler/replay.mts baseline "$BASELINE"
node --import=tsx scripts/due-scheduler/replay.mts candidate "$CANDIDATE"
node --import=tsx scripts/due-scheduler/check-boundaries.mts "$BOUNDARIES"
node --import=tsx scripts/due-scheduler/check-database-scans.mts "$DATABASE_SCANS"
node --import=tsx scripts/due-scheduler/compare.mts "$BASELINE" "$CANDIDATE" "$BOUNDARIES" "$EVIDENCE"
```

The replay uses the existing disposable database builder, real scan
registrations and both background and heavy class queue claims. It models 96
quarter-hour sweeps and accounts for interleaved 30-second polls. The
PostgreSQL process tree's user and system CPU includes the candidate migrations
on seeded data, legacy lease renewals or listening-session heartbeats, enqueue,
index repair, owner writes, and scan execution. The rehearsal of a completed baseline sweep
uses a disposable SELECT policy on its two eligibility tables because the
original unscoped lookup sees zero tenants under the restricted worker login.
The candidate uses its original worker privileges. The frozen fixture has zero
Microsoft scopes. The pinned baseline's subscription scan attempts are still
charged and its array-cast quarantines remain in the ledger. The candidate
boundary run separately exercises the corrected discovery query with a
configured scope. Interactive samples use the signed Work discovery route.
Work appends use the durable intake owner. The boundary run verifies approval
before expiry, a missed index update, a polling recovery without a producer
wake, a lease handoff after enqueue, policy revision preservation, and recovery
of the original objective iteration.
