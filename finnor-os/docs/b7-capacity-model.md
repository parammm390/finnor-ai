# B7 capacity model

The [current staging workflow](../../.github/workflows/k6-nightly-lite.yml) checks its fixture configuration before sending traffic. A missing fixture ID stops preflight. For a measurement, inspect the k6 summary, completed scenario counts and threshold outcomes for the recorded run.

The historical nightly-lite load profile was 5 inbound events/s, 20 read-model VUs, 5 approval attempts/minute, for 60 seconds. Use the k6 summary from the staging run for its actual rates.

| Workload | July 2026 measurements | Capacity conclusion |
|---|---|---|
| Full target: 50 events/s, 200 reads, 20 approvals/min | `docs/load-test-2026-07-19.md` recorded 86.39% HTTP failures on the deployed staging target, with p95 pinned at k6's 60s timeout. | **Not certified.** This records the failed July workload. It does not establish the maximum sustainable rate. |
| Nightly lite: 5 events/s, 20 reads, 5 approvals/min | GitHub Actions [run 30175293800](https://github.com/parammm390/JARVIS/actions/runs/30175293800), 2026-07-25: 60s against the isolated Preview tenant. Inbox p95 **11.21s** (threshold <500ms); read-model p95 **18.65s** (threshold <800ms); **68.66%** HTTP failures (206/300). Raw summary artifact: `k6-nightly-lite-summary` / artifact id `8624039486`. | **Not certified.** The Preview database connection pool saturated; Vercel logs record `timeout exceeded when trying to connect`. This is an observed capacity ceiling and regression baseline, not a green claim. |

Database connections limited the July Preview experiment. A diagnosis for a later release requires measurements from that release. Any “green” scorecard must be based on an observed staging workflow artifact and compare its p95/error rate to the k6 thresholds, not merely on a successful workflow launch. Run 30175293800 meets the observation requirement but fails both thresholds; it must remain visible until a later measured remediation run succeeds.
