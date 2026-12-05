# Centropy SSE shared-tail fanout (review implementation)

## Provenance and acceptance

This branch is a **reconstruction** of the earlier local SSE fanout development because
its original source commit was not published and the retained 92 MB evidence archive
contains readback ledgers, not the source tree. Do **not** relabel earlier candidate
measurements as measurements of this branch. The 100x end-to-end active-session
target and no-worse business-read p99 remain **unproven** for this branch.

Historical source: baseline commit
afc09eb9c0bb3d6cbbd9d42d1aebd5935f7f5136;
original *unpublished* measured candidate commit
1e12b3f93819f849a456886a2f570408e96b366c.
The archived candidate source SHA-256 for its gateway and fanout files differs
from this reconstructed version. The full independent source-oracle and subscriber
ledger is retained as "sse-fanout-readback-evidence.zip" in the linked ChatGPT
conversation's Library; it is not included in this GitHub source commit.

| Historical matched 128-session trial (30 seconds) | Before | Earlier local candidate |
| --- | ---: | ---: |
| Exact signed-session readbacks | 128/128 | 128/128 |
| Gateway SQL statements | 61,266 | 5,477 |
| Gateway process CPU seconds | 30.00 | 5.51 |
| Commit-to-SSE p99 milliseconds | 734 | 36 |
| Commit-to-authenticated-business-read p99 milliseconds | 925 | 883 |

The earlier 512-session candidate delivered its required frames and business
records but failed the two-second business-read screen at 3.289 seconds p99.
Those numbers are **historical context, not this PR's performance verdict**.

## Data-flow and invariants

- One TenantDeltaFanout per tenant on each gateway (one existing protocol; the
  current durable scope UUID is additionally checked on every admission).
- The only shared material is the committed operational invalidation envelope:
  no business rows, credentials, provider handles or user-scoped results.
- Reconnect starts at the authenticated client's Last-Event-ID. A server's
  last-written position is only local flow-control state and is never trusted
  as the client's resume position.
- Admission validates cursor syntax, scope UUID, durable high-water, retention
  floor and transactionally maintained deletion generation before HTTP 200.
- After subscription, the gateway re-reads the durable tail, closing the
  initial read-before-subscribe race. NOTIFY only wakes the reader, and a
  one-second bounded poll reconciles missed LISTEN notifications/restarts.
- Recent suffixes use a replay window capped at 2,048 frames and 1 MiB per
  tenant tail. Older suffixes use the existing canonical cursor reader, with
  at most four simultaneous replays and 256 waiting replays.
- Middle-row retention deletes invalidate buffer coverage even if min(seq)
  and high-water do not change. Scope changes issue resync; expired cursors
  take the canonical resync path.
- Each socket respects Node's write result, pauses on drain pressure, caps
  application writable output at 65,536 bytes and disconnects a stall at
  15 seconds. A disconnected client can safely replay from *its own*
  observed cursor.
- The existing authenticated API hydration path is deliberately unchanged;
  every business read must still check current authorization.

### Required migration ordering

Migration 0207_operational_delta_retention_generation.sql must be applied
**before** the new gateway is deployed. The generated migrations bundle is
updated in this change. The table's row-level read policy follows the existing
per-transaction app.tenant_id RLS guard. A DELETE statement bumps a per-tenant
retention generation transactionally, rather than relying on a NOTIFY.

### Irreducible bytes

For each eligible subscriber, each operational_delta frame still transmits
UTF8(JSON.stringify(delta)) + UTF8(delta.cursor) + 38 bytes. The older fixture's
typical frame was 449 bytes, excluding HTTP/TCP/TLS, heartbeats, reconnect and
business hydration bytes. Shared tailing removes duplicated database reads and
frame encoding, **not** the bytes that must reach each authorized subscriber.
Kernel socket queues and authenticated API read cost remain separately billable.

## Verification before readiness

Run the new deterministic shared-tail unit regression, the existing real
PostgreSQL/HTTP SSE integration suite, schema/bundle checks and the backend
TypeScript check. The previous source tree and its real GoTrue capacity harness
cannot be reproduced from the archived measurement ZIP alone.

Required fresh acceptance work: identical real signed open-loop schedules on
pristine parent and this PR candidate; 30-second steady stream, reconnect
burst with four cursor ages, stalled reader, missed NOTIFY, gateway restart,
retention middle deletion, role/tenant change, and expired cursor. Verify every
client's ordered suffix against an independent committed-row oracle, plus each
authenticated business readback. Record SQL calls, gateway and API process CPU,
pool waits, queued bytes, kernel TX bytes, delivered bytes, fallback hydration,
p99 commit-to-visible and dropped/extra frames at every load point. Do not claim
100x sessions unless the full test reaches at least 100 times the proven
baseline capacity without worsening the deadline, tenant isolation or p99.

The historical ledger archive can inform the oracle and the test setup but is
**not** a substitute for measuring the code on this branch.
