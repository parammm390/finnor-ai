# Named control-query component screen

This supplemental screen found a repeatable control-query CPU saving and passed
its real PostgreSQL boundary checks. It does not qualify the complete telemetry
cost target, job-claim p99, or a promoted production revision.

| Counterbalanced repetition | Existing helper CPU | Named publication CPU | Named publication + renewal CPU | Combined reduction |
| --- | ---: | ---: | ---: | ---: |
| Forward | 1,777.266 ms | 1,385.890 ms | 789.296 ms | 55.59% |
| Reverse | 1,520.889 ms | 1,137.710 ms | 722.505 ms | 52.49% |

Each block offered exactly 1,152 durable writes, 2,304 renewals, eight actual grants
and four releases, with four cold successor backends halfway through. Retired
backends stayed alive through the CPU counter boundary. All six blocks completed;
there were no failed offered calls, pool errors or incomplete process counters.
The complete screen and teardown took 29.010 seconds.

SQL text, bound-value expressions, lease fences and deadline predicates were
byte-identical to the actual owner. Acquisition remained unchanged. The proposal
added SQL-hash-derived per-backend query names for publication, and optionally
renewal. PostgreSQL retained plan_cache_mode=auto.

After six actual writes and renewals in each semantic fixture, the named queries
had five custom plans and one generic plan. All three cohorts then rejected a
publication-row lock wait that crossed its proof deadline, rejected a lease-row
lock wait that crossed a natural 15-second lease expiry, rejected expired renewal
and stale-owner writes, and accepted a cold successor with fence 1→2. Those were
actual PostgreSQL waits. Preconditioning cost 26.250 ms CPU and boundary work
cost 563.864 ms CPU were separate from the performance comparison; semantic setup
cost 46.232 ms CPU. The receipt retains the before/after plan counts and clocks.

Repeating this exact component block five times suggests only 3.99–4.94 seconds
of control CPU savings at 5,760 writes/11,520 renewals. That repeats this fixture's
cold-grant frequency; it is not a measured full-run saving. The original main
runner batched its control phases and used a handwritten literal 90-second
renewal query. A successor must execute the actual exported helpers and rerun
its complete cost and tail qualification before making a total-cost claim.

The payloads were explicitly labeled control markers. No aggregate pressure
output or external metric emission was claimed. Initial fixture setup, observer
clock reads, prepared-plan diagnostics, vacuum/checkpoint, failed/incomplete work
and the separate semantic intervals remain visible in the complete ledger.

Files:

- [summary.json](summary.json) contains the compact observations and limitations.
- [ledger.json.gz](ledger.json.gz) contains the complete, unchanged raw ledger.
- [prepared-source-bundle.json.gz](prepared-source-bundle.json.gz) contains the
  sealed proposal sources, baseline copy, exact reversible patches and protocol.
- [prepared-manifest.json](prepared-manifest.json) binds owner, SQL, value and plan bytes.
- [static-receipt.json](static-receipt.json) records the pre-run source checks.
- [checksums.json](checksums.json) binds the delivered files and decompressed ledger.

No production source was changed or promoted by this screen. The first shell
launch stopped before Node/PostgreSQL because its log directory did not exist;
the directory was created and the unchanged sealed command then ran once.
