# Employee Desk Work history

The brief is `GET /api/works/:id?view=desk`. The benchmark invokes its real route handler and PostgreSQL code as `finnor_app` on a disposable database. It times the handler through JSON body parsing. It raises the fixture's rate-limit ceiling and retains the database counter.

The first run used the original projection on PostgreSQL 18.4 with 64 MB shared buffers, 4 MB work memory, 30 connections, and JIT off. Four clients appended through `transitionWorkTx`. Each assignment grew from 64 to 6,400 canonical events.

| Assignment | Original p95 at 64 events | Original p95 at 6,400 events | Original evidence plan at 6,400 events |
| --- | ---: | ---: | --- |
| Diligence with citations, observations, and invalid history | 17.42–19.57 ms | 147.84–155.04 ms | 12,800 rows examined, 434 shared-buffer hits, 124.04 ms |
| Treasury with ordinary events | 11.99–14.72 ms | 14.49–17.53 ms | 12,800 rows examined, 434 shared-buffer hits, 1.54 ms |

The first index experiment timed the diligence brief at 16.07–19.42 ms at 6,400 events. The employee-role plan still filtered about 800 citations and sorted 2,400 valid events. Its source comparison stayed outside the index condition under row-level security. The candidate stores validated source and version keys on `work_events` so the brief can use plain indexed keys. It probes the first 51 cited source IDs, selects the latest valid citation by sequence and the highest valid version with earliest-sequence tie breaking, and probes for a malformed evidence event. The existing recent-event and approval reads run in the same snapshot.

In the first index experiment, the 12,416-write phase took 61.18 s against 60.91 s in the original run. Append p95 was 24.54 ms against 23.96 ms. WAL increased from 33.90 MB to 36.68 MB. The three concurrent index rebuilds took 0.67 s in total. These are measurements of the first index experiment. The stored-key candidate rewrites the canonical event table once during the transactional migration, which blocks writers during the rewrite. PostgreSQL subsequently maintains its keys and indexes in the event transaction.

The preliminary response-byte envelope was exceeded by 4 bytes for diligence and 10 bytes for treasury. The brief preserves numeric sequence and the five event types, so increasing the sequence from two to four digits adds up to ten bytes with the same events. The repeatable benchmark samples the small-history envelope across different recent-event mixes and records exact byte counts for each assignment.

## Reproduce

Use the same disposable, loopback PostgreSQL instance for both passes. Run from `finnor-os` after installing locked dependencies. On a PostgreSQL without the managed platform extensions, set `FINNOR_TEST_MANAGED_EXTENSIONS=omit`.

1. Check out `1730a3417a735fb6451a03b77426e2b915e3072e` in a separate worktree and copy the candidate's `tests/integration/employee-desk.test.ts` into it. Set `EMPLOYEE_DESK_HISTORY_PROOF_PATH` to the absolute path for the baseline JSON. Run `npx vitest run tests/integration/employee-desk.test.ts -t '100×'`.
2. On the candidate, set `EMPLOYEE_DESK_PRE_UPGRADE_PROOF_PATH` to that baseline JSON and set `EMPLOYEE_DESK_HISTORY_PROOF_PATH` to a new path. Run `npx vitest run tests/integration/employee-desk.test.ts` against that same database. The candidate upgrades the existing baseline records, verifies the retained briefs and event counts, and repeats the 100× exercise.
3. Compare each assignment's large-history p95 and byte sizes against its original small-history envelope. The JSON contains latency samples, raw PostgreSQL plans and buffers, independent expected briefs from fixtures and canonical reads, sequences observed while writes were committing, WAL and append timing, and rebuild timing.

The original run and first index experiment completed locally. The execution workspace became unavailable before the stored-key candidate completed. Its runtime, upgrade and rebuild measurements remain open.
