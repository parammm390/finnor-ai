# Measured local replay comparison

These are controlled local observations. The original production p95, physical resource envelope, scheduled digest deadline and external provider quota are unavailable; the 100× target is not qualified.

`Cohort/min` includes correct on-time results verified during drain and divides by the fixed arrival interval. `Window/min` counts only results verified during that interval. Growing backlog or a large drain prevents interpreting cohort goodput as sustainable capacity.

The same frozen reconciliation rule classifies timed-out actions observed still pending with no rejection audit as unfinished. Original raw ledgers remain unchanged; no success or timing is added. Counts below use the reconciled ledgers.

| Offered/s | Baseline cohort/min | Candidate cohort/min | Ratio | Baseline window/min | Candidate window/min | Baseline / candidate 429s |
|---:|---:|---:|---:|---:|---:|---:|
| 0.5 | 30.0 | 30.0 | 1.000× | 30.0 | 30.0 | 0 / 0 |
| 2 | 120.0 | 120.0 | 1.000× | 120.0 | 119.0 | 0 / 0 |
| 8 | 260.0 | 260.0 | 1.000× | 259.0 | 258.0 | 220 / 220 |
| 32 | 650.0 | 650.0 | 1.000× | 611.0 | 642.0 | 1270 / 1270 |
| 128 | 920.0 | 1,682.0 | 1.828× | 514.0 | 982.0 | 4825 / 5801 |

## Baseline: exhaustive outcomes and tails

| Offered/s | On time | Late | Incorrect | Expired | Rejected | Unfinished | Verified p95 ms | Claim p95 ms | Driver lag p95 ms |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.5 | 30 | 0 | 0 | 0 | 0 | 0 | 1,905.0 | 1,790.0 | 4.0 |
| 2 | 120 | 0 | 0 | 0 | 0 | 0 | 2,037.0 | 2,013.0 | 203.0 |
| 8 | 260 | 0 | 0 | 0 | 220 | 0 | 1,942.0 | 1,914.0 | 3.0 |
| 32 | 650 | 0 | 0 | 0 | 1270 | 0 | 12,830.0 | 4,398.8 | 226.2 |
| 128 | 920 | 404 | 0 | 522 | 4825 | 1009 | 99,849.1 | 103,758.9 | 123.9 |

Latency quantiles describe verified results; rejected, expired and unverified offers remain in the outcome columns and denominator.

## Candidate: exhaustive outcomes and tails

| Offered/s | On time | Late | Incorrect | Expired | Rejected | Unfinished | Verified p95 ms | Claim p95 ms | Driver lag p95 ms |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.5 | 30 | 0 | 0 | 0 | 0 | 0 | 1,571.0 | 1,464.0 | 8.0 |
| 2 | 120 | 0 | 0 | 0 | 0 | 0 | 1,836.0 | 2,019.0 | 2.0 |
| 8 | 260 | 0 | 0 | 0 | 220 | 0 | 2,024.0 | 1,991.0 | 2.0 |
| 32 | 650 | 0 | 0 | 0 | 1270 | 0 | 3,266.2 | 2,181.8 | 9.5 |
| 128 | 1682 | 197 | 0 | 0 | 5801 | 0 | 69,915.9 | 71,348.1 | 31.4 |

Latency quantiles describe verified results; rejected, expired and unverified offers remain in the outcome columns and denominator.
