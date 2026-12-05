# Employee Desk Work history

The same disposable PostgreSQL 16.15 service handled both runs with 128 MiB of shared buffers and 4 MiB of work memory. Four clients used the production `transitionWorkTx` writer to grow each assignment from 64 to 6,400 canonical events. The benchmark called the actual `GET /api/works/:id?view=desk` handler with the restricted application role and timed through JSON parsing. It measured 300 opens per assignment and history size in five windows after 20 warmups.

| Assignment | Original 64-event p95 | Original 6,400-event p95 | Candidate 6,400-event p95 | Candidate body / original small-history range |
| --- | ---: | ---: | ---: | --- |
| Diligence, with repeated citations, observations, and malformed records | 14.67 ms | 104.91 ms | **12.99 ms** | **1,535 B** / 1,522–1,564 B |
| Treasury, with ordinary Work events | 10.44 ms | 11.13 ms | **10.01 ms** | **783 B** / 773–833 B |

The original small-history p95 ceilings across the five windows were 15.06 ms and 12.06 ms. The body ranges came from actual brief snapshots at 36–64 events. The response still carries the exact five event sequences and types. A two-to-four-digit sequence increase adds ten bytes when the five event types stay the same.

## PostgreSQL reads

At 6,400 events per assignment, the original evidence query examined all 12,800 Work rows for each brief. It kept 3,199 rows for diligence and zero for treasury. The first expression-index experiment helped latency but still filtered about 800 old citations and sorted 2,400 valid events as the application role. The stored keys let PostgreSQL use the source comparison as an index condition under row-level security.

| Evidence query | Original shared-buffer hits | Candidate shared-buffer hits | Original execution | Candidate execution |
| --- | ---: | ---: | ---: | ---: |
| Diligence | 436 | 11 | 88.03 ms | 0.09 ms |
| Treasury | 436 | 4 | 0.96 ms | 0.06 ms |

The plans recorded zero physical blocks read in this warmed run. The candidate seeks to up to 51 cited source IDs. The 51st signals truncation. It returns the last valid citation and the highest valid recorded version per selected source, with earliest-sequence tie breaking. A separate index probe detects malformed evidence. The same repeatable-read transaction supplies recent events and current review eligibility.

## Writes and recovery

| Measurement | Original | Candidate |
| --- | ---: | ---: |
| 12,416 committed appends, four writers | 50.15 s | 51.83 s |
| Append p95 | 18.26 ms | 18.58 ms |
| WAL generated during append phase | 35.08 MB | 36.42 MB |

The populated migration took 164 ms including migration bookkeeping. Adding stored columns rewrites the event table once and blocks writes during that migration. The candidate reopened both original 6,400-event assignments and matched the independent expected briefs and canonical event counts. The three indexes took 29 ms total to rebuild with `REINDEX INDEX CONCURRENTLY` and occupied 1,032,192 bytes in the test database. Briefs matched again after the rebuilds. The six Employee Desk tests passed, including the 100× run, malformed and capped evidence, and the staged review-eligibility snapshot.

The [retained proof](employee-desk-history-proof.json) includes independent expected briefs for both stages, event sequences observed during commits, and plan and buffer counters. The [workflow](https://github.com/parammm390/finnor-ai/actions/runs/46840574153) contains the raw plans and timing samples.

## Reproduce

Use the same disposable, loopback PostgreSQL instance for both passes. Run from `finnor-os` after installing locked dependencies. On a PostgreSQL instance without the managed platform extensions, set `FINNOR_TEST_MANAGED_EXTENSIONS=omit`.

1. Check out `1730a3417a735fb6451a03b77426e2b915e3072e` in a separate worktree and copy in the candidate's `tests/integration/employee-desk.test.ts`. Set `EMPLOYEE_DESK_HISTORY_PROOF_PATH` to an absolute path for the baseline JSON. Run `npx vitest run tests/integration/employee-desk.test.ts -t '100×'`.
2. On the candidate, set `EMPLOYEE_DESK_PRE_UPGRADE_PROOF_PATH` to that baseline JSON and set `EMPLOYEE_DESK_HISTORY_PROOF_PATH` to a new absolute path. Run `npx vitest run tests/integration/employee-desk.test.ts` against the same populated database.
