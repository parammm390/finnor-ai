# Lease renewal after an unchanged row-lock wait

The original renewal could restore local authority after its previous lease expired. The fixed owner rejects that renewal after acquiring the lease row lock. Focused verification passed **16 tests in three files**, including an actual PostgreSQL regression for both a cold named statement and a statement warmed by six successful renewals into a generic plan.

## The observed failure

The before probe used the actual `startComputeControlLeadership` timer with a 15-second lease. A separate transaction held `SELECT FOR UPDATE` without updating the tuple. Automatic renewal began while the lease remained valid, waited until the old database expiry had passed, and resumed before its request-start-plus-TTL deadline. The probe recorded the blocker PID, unchanged `xmin`/`ctid`/expiry, database clock and local leadership state.

| Observation | Original unnamed query | Earlier named-query proposal |
| --- | --- | --- |
| Renewal started before old expiry | Yes | Yes |
| Old local authority expired while blocked | Yes | Yes |
| Renewal returned an updated row after unlock | 1 row | 1 row |
| Local authority resumed without a new acquisition | Yes | Yes |
| Fence changed during that resumption | No | No |

The generic-plan proposal had five custom executions and one generic execution before the blocked renewal. These observations demonstrate resumption across an expired lease gap. They do not demonstrate simultaneous owners or an unsafe pressure publication. The exact before receipt is retained in `before-observation.json.gz`; its uncompressed SHA-256 is `0f4b1cebda679b27577b15d0ebf240a120b28526b5a1d643b57331279d2a40af`.

## Fix and actual regression

`COMPUTE_CONTROL_RENEW_QUERY` first locks the matching lease row in a materialized CTE. The outer update checks that row's previous expiry after the lock wait, while preserving lease name, owner, token and fence predicates. A timely renewal assigns its heartbeat and new TTL after this proof. Acquisition is byte-identical to the original owner. Renewal and publication use SQL-hash-named descriptors; publication SQL is unchanged.

The new regression uses the actual owner, actual automatic renewal timer, actual database lock and current database time. It proves an expired renewal returns zero rows, leaves expiry unchanged, and leaves `isLeader()` false with `currentLease()` null. A successor receives the next fence, the former owner cannot renew, and a still-live renewal delayed by a lock succeeds with its full TTL assigned after unlock. Both cold and generic cases run against private one-connection owner pools; no lease response or timer is mocked.

| Source | SHA-256 |
| --- | --- |
| Original owner | `b0c9c10d75ec528a101f8f3e2fc9f71ecd169e91a6be076849007c921cd3bf38` |
| Earlier named proposal | `f95527bd8fee2e41c65e28a1c3cba6aec2df78455f5725d07ce2dc4bea1e490f` |
| Fixed owner | `23a0c7dbc2e7c4710dfe68fe137d9ca772123538a825d159211a8e4cfec25494` |
| Fixed renewal SQL | `ef873ae52135b3bb403d0d6c90ab46a8d41787807fd7e7f849566065621d741d` |
| Unchanged publication SQL | `1bb5079211e7768b9209ad9bc8accdfe758490053869526785d929b7fc8ab5a7` |

## Receipts and reproduction

`after-tests.json` preserves all assertions, outcomes and durations from the passing Vitest report. Only its three host-specific test filenames were normalized to project-relative paths. The original raw report's SHA-256 is `627c3d9dfb51955429050ae15dfa26b0e6f86f004572fe0ebbc09854ccdb7158`; the normalization and complete source hashes are recorded in `summary.json`.

The executed command was `taskset -c 6-7 node --import=tsx verify-renewal-fix.mts`. The wrapper starts a disposable PostgreSQL instance, runs the two unit files and the publication integration file inside the same network namespace, requires exit zero, and tears down the database. The seven integration cases include the new two-mode renewal regression. The exact wrapper, fixed owner, tests, before probe and both before owners are preserved in `sources.json.gz`. Relative import locations reproduce their original source layout; runtime dependencies and the complete repository are outside this compact source bundle.

`checksums.json` binds each delivered artifact, including the logical uncompressed payload hashes. This package qualifies the lease-expiry behavior. The earlier `../control-query-reuse/` screen measured the old renewal SQL; its paired savings are not a measurement of this fixed query. The successor full ledger must execute the fixed helpers to establish their cost.
