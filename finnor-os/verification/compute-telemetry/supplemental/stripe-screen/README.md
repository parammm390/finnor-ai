# Supplemental 8/4/2-stripe component screen

## Result and decision

The complete sealed screen finished all eight cohorts in **96.151 seconds**, with **20.750 seconds** of accumulated fixture/bootstrap setup. Every cohort stayed below its fixed 15-second work bound. Production, the original eight-stripe benchmark, and the original failed native-tail result remain unchanged. **No stripe count was promoted.**

All **768 historical publications** and **384 current-time publications** matched their independent canonical snapshots. Every current publication completed a real fenced write and passed the post-commit database proof/lease check and conservative monotonic deadline. There were no scalar errors, failed claim attempts, degraded or silent publications, retries, expired fenced writes, or post-commit discards. All six maintained-cohort repair overlaps were observed. Each cohort offered 240 claims; empty outcomes were retained.

Both smaller-stripe variants **failed the claim-p99 hold in the first paired order**. They passed that comparison in the reverse order. The combined evidence does not establish the required claim-p99 hold. Four stripes consistently reduced historical read/timer CPU, but that component saving does not qualify the total-cost target.

The screen reports `COMPLETE_SCREEN_ONLY`: this means that the bounded experiment and accounting completed, not that a performance acceptance gate passed. The frozen original 1M native-tail failure remains **2,232.073 ms canonical → 2,294.760 ms maintained**.

## Paired outcomes

Order 1 was canonical → 8 → 4 → 2. Order 2 was 2 → 4 → 8 → canonical. The order and workload were sealed before execution.

| Order | Cohort | Read/timer CPU for 96 publications | Claim p99, all 240 offers | Claim p99, successful claims | Publication p99, 48 offers | Claimed / empty / failed |
|---|---|---:|---:|---:|---:|---:|
| 1 | Canonical | 637.712 ms | 177.411 ms | 177.411 ms | 268.262 ms | 207 / 33 / 0 |
| 1 | 8 stripes | 302.518 ms | 222.802 ms | 246.967 ms | 349.196 ms | 199 / 41 / 0 |
| 1 | 4 stripes | 254.036 ms | 199.676 ms | 199.676 ms | 266.928 ms | 205 / 35 / 0 |
| 1 | 2 stripes | 257.190 ms | 190.767 ms | 190.767 ms | 235.968 ms | 203 / 37 / 0 |
| 2 | Canonical | 796.154 ms | 233.406 ms | 233.406 ms | 298.431 ms | 200 / 40 / 0 |
| 2 | 8 stripes | 284.940 ms | 236.219 ms | 236.219 ms | 287.076 ms | 205 / 35 / 0 |
| 2 | 4 stripes | 236.873 ms | 172.768 ms | 172.768 ms | 247.583 ms | 202 / 38 / 0 |
| 2 | 2 stripes | 275.043 ms | 204.221 ms | 204.221 ms | 216.971 ms | 206 / 34 / 0 |

Four stripes reduced the read/timer component by **16.0% and 16.9%** against eight stripes. Two stripes reduced it by **15.0% and 3.5%**, and did not improve on four stripes in either order. The first-order claim-p99 regressions against canonical were approximately **12.6% for four stripes** and **7.5% for two stripes**. They remain failures; order sensitivity does not waive them.

| Order | Cohort | Added source CPU against canonical | Charged added maintenance/background CPU | Bootstrap CPU, all three fresh phase databases | All measured PostgreSQL CPU |
|---|---|---:|---:|---:|---:|
| 1 | 8 stripes | 866.516 ms | 204.718 ms | 578.527 ms | 11,520.706 ms |
| 1 | 4 stripes | 717.183 ms | 197.680 ms | 668.314 ms | 11,130.171 ms |
| 1 | 2 stripes | 681.955 ms | 477.241 ms | 568.829 ms | 12,278.500 ms |
| 2 | 8 stripes | 1,011.423 ms | 124.716 ms | 642.204 ms | 12,423.153 ms |
| 2 | 4 stripes | 617.131 ms | 97.696 ms | 559.854 ms | 11,258.448 ms |
| 2 | 2 stripes | 736.019 ms | 0 ms | 787.963 ms | 11,637.632 ms |

The last two-stripe maintenance difference was −42.231 ms and was charged as zero. These are component-screen accounting figures. The source phase deliberately concentrates 2,000 job transitions, plus 200 no-op heartbeats and their two setup transitions, rather than reproducing the full day's write frequency. Three separate migrations create isolated publication/capture/native phase databases. These frequencies must not be presented as a production deployment cost or extrapolated into the 100× gate.

## Scope against the selected deployment contract

The original native tail and this supplemental screen exercise different boundaries:

| Boundary | Original frozen native tail | Supplemental shared-pool screen |
|---|---|---|
| Claim program | Actual unchanged `CLASS_CLAIM_SQL` and durable job/fairness transaction | Same claim program and transaction |
| Offered claims | 240, one global claim stream, alternating classes | 240, 60/class, selected 4/6/4/2 handler streams across 2/3/2/2 tasks |
| Connections | Separate persistent claim and telemetry clients | One connection per task; elected task-0 publisher shares its handler pool |
| Telemetry path | Actual advance/read SQL alongside claims | Complete unchanged collector, real lease/fenced-write owners, commit, proof/lease recheck, monotonic acceptance |
| Current publications | Read latency samples; no complete fenced publisher | 48 offers/cohort, 12/class, all accepted and independently checked |
| Independent native oracle | Outside the native-tail measured path | Exact same-statement bounded source capture; asynchronous replay in a separate physical cluster |
| Repair | One observed maintained repair overlap | One observed maintained repair overlap per cohort |

The supplemental path addresses task-pool admission, full publication work and freshness. Its oracle capture adds a charged read to the locked collector statement and may extend that critical section. Its 20k-row population and offered publication schedule differ from the frozen native tail; it cannot replace or relabel that result.

Each native phase began with all jobs queued and already due. Only queued→running→completed changes were offered. The snapshot query captured every running/completed row for its class in the same SQL snapshot, with a hard maximum of 60 source IDs. Per-class oracle queues replayed those immutable captures in order. No JavaScript registration set, later source query, or canonical source-lock barrier determined snapshot membership. Immutable contribution keys/timestamps and total source cardinality were checked before and after. Empty claims and all attempted latencies remain in the receipt, alongside successful-claim quantiles.

Readiness was refreshed before each bounded native phase. The least remaining publication proof budget was **4,650.818 ms**. The existing scale-in floor assertion held wherever running work or realtime connections were present. This populated-queue screen adds no independent empty-queue floor qualification; the original dedicated safety scenarios remain the evidence for that boundary.

## Accounting and preservation

All PostgreSQL processes beneath the measured postmaster were counted continuously. The separate canonical cluster used different data files, buffers, CPUs and process counters. Every cohort retained its connections until the enclosing CPU boundary closed; there were no observed process exits or negative conservation residuals. Common template/clone costs and fixture lifecycle exclusions are explicitly recorded. All process counters, phases, snapshots, source captures, claim attempts, publication attempts and errors are preserved.

The raw ledger SHA-256 is:

`9d0475d229d2a41e3cc42b44a1d4e21c6309a7619ece2b83e25581b43b8c05f4`

The driver SHA-256 is:

`0ac6a5a344b705709fc04f6f2cc7fa67137202f438e5c507e3f6c7aee888ad6b`

The driver static-seal SHA-256 is:

`e7ef2a7ef9bf6edfcb425c848d406a75e2a32cf9709a7af595cc94269088576f`

`ledger.json.gz` preserves the complete ledger bytes. `source-and-raw.tar.gz` preserves the original `telemetry-runtime/stripe-candidates/` layout, all eight cohort receipts, the driver, prepared variants, patches, preparation scripts, static seals, plans, and runtime package manifests. The console log is excluded from the public archive because it contains a machine-local output path; every raw JSON outcome is retained. `manifest.json` records each relative archive path, exact source hash and byte count. `summary.json` is derived only from that raw ledger and retains successful/all-attempt quantiles and scalar/control outcomes.

To reproduce, extract the archive alongside a `finnor-ai` checkout whose guarded source hashes match the archived preparation manifest, install the pinned runtime package lock, and run the archived static checks first. The archived `DRIVER_README.md` contains the exact command and prerequisites. Actual execution also requires the immutable completed original main ledger and its finalized tail/live-hook evidence. This archive contains no database credentials for a real service or external deployment.

## Required next gate

No successor cleared both paired claim gates here, so there is no claim qualification to advance. If a later combined candidate is chosen for evaluation, freeze a separate **1M selected-contract paired native gate** before execution: identical baseline/candidate source seed, 240 offered claims and publication opportunities, selected task/handler limits, shared max1 pools, unchanged claim SQL and durable writes, full fenced publication, current readiness cadence, exact same-statement source capture, asynchronous independent canonical verification, visible empty/error/retry/discard outcomes, and all-process CPU. Preserve the original failed gate alongside it. A bounded reverse order should be included if feasible; limits and acceptance comparisons must be fixed before seeing results. That proposal is not permission to substitute this screen for the full unchanged candidate pressure/cost replay.
