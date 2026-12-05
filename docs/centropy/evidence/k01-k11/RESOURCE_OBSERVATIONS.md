# Resource observations for the three controlled replays

All three recorded local envelopes match on the compared fields, including CPU affinity, worker concurrency, PostgreSQL settings, harness hashes and native-engine limits. This does not establish the missing original production envelope or an aggregate physical-memory cap.

## Recorded limits

- Two worker processes: BACKGROUND with two slots and HEAVY with one slot; one API/harness process. Node 22.22.3, 512 MiB V8 old-space per Node process.
- CPUs 0 and 1; PostgreSQL 18.4 with max_connections=40, 128 MiB shared buffers, 4 MiB work_mem and 64 MiB maintenance_work_mem. The three intended application pools each have max 10, but actual distinct pool-object counts were not instrumented.
- DuckDB 1.4.5: one thread and a 128MB engine limit. Local API defaults remain 120 requests/minute per IP and tenant and 20 capability admissions/minute per tenant.
- No aggregate physical-memory ceiling or original production CPU quota was available. PostgreSQL effective_cache_size=4 GiB is a planner estimate, not allocated memory.

## Arrival-window CPU and sampled RSS

CPU includes only complete, disjoint process.resource_interval counter windows whose reconstructed bounds fall inside the original 60-second arrival window. Each process mean divides its CPU seconds by its included interval duration. Combined Node cores divide included CPU seconds by the full 60 seconds, without extrapolating missing boundary intervals. PostgreSQL, Python and esbuild CPU are excluded.

| Run | Offers/s | API mean cores | Background mean cores | Heavy mean cores | Combined included Node cores / 60 s | Process-time coverage | Maximum sampled family RSS sum (MiB) | Family samples |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 0.5 | 0.115 | 0.018 | 0.040 | 0.172 | 98.66% | 1645.7 | 60 |
| baseline | 2 | 0.162 | 0.042 | 0.027 | 0.226 | 97.39% | 1696.4 | 60 |
| baseline | 8 | 0.208 | 0.058 | 0.028 | 0.289 | 98.44% | 1893.8 | 60 |
| baseline | 32 | 0.439 | 0.205 | 0.042 | 0.675 | 98.40% | 2618.7 | 56 |
| baseline | 128 | 0.531 | 0.222 | 0.032 | 0.768 | 98.29% | 2998.1 | 57 |
| candidate | 0.5 | 0.077 | 0.014 | 0.013 | 0.101 | 98.43% | 1512.5 | 60 |
| candidate | 2 | 0.105 | 0.014 | 0.013 | 0.129 | 97.85% | 1520.7 | 60 |
| candidate | 8 | 0.206 | 0.041 | 0.017 | 0.259 | 98.42% | 1706.9 | 60 |
| candidate | 32 | 0.362 | 0.106 | 0.021 | 0.481 | 98.43% | 2220.0 | 60 |
| candidate | 128 | 0.524 | 0.186 | 0.021 | 0.724 | 98.75% | 2641.2 | 60 |
| candidate-final | 0.5 | 0.078 | 0.019 | 0.023 | 0.119 | 98.44% | 1494.8 | 60 |
| candidate-final | 2 | 0.110 | 0.014 | 0.011 | 0.133 | 98.41% | 1555.8 | 60 |
| candidate-final | 8 | 0.171 | 0.035 | 0.017 | 0.219 | 98.41% | 1648.7 | 60 |
| candidate-final | 32 | 0.354 | 0.117 | 0.022 | 0.488 | 98.67% | 2230.2 | 59 |
| candidate-final | 128 | 0.530 | 0.293 | 0.021 | 0.824 | 97.99% | 2583.7 | 59 |

These RSS figures are the largest sums among available samples. They double-count shared pages, omit processes missed between samples and can be reduced by missing status reads. They are neither actual physical-memory peaks nor enforced limits. Per-process sampled RSS, sample gaps, missing reads, observed process identities and affinities are retained in RESOURCE_OBSERVATIONS.json.

The CPU counters are disjoint by construction; their UTC boundaries are reconstructed from an emission timestamp and monotonic duration. Sampling/emission delay and millisecond rounding produce apparent timestamp overlaps; the largest observed adjacent overlap was 67.365 ms. Containment uses the recorded reconstruction, not an operating-system scheduling trace. No overlapping handler or HTTP CPU windows were summed.

## Provider, governor and connection coverage

- baseline: 0 external-fetch events during arrival windows; 0 outside those windows; governor query categories during arrivals {}. All observed non-null process affinities match CPUs 0 and 1: true. Maximum sampled current-database pg_stat_activity rows including the observer: 22.
- candidate: 0 external-fetch events during arrival windows; 0 outside those windows; governor query categories during arrivals {}. All observed non-null process affinities match CPUs 0 and 1: true. Maximum sampled current-database pg_stat_activity rows including the observer: 19.
- candidate-final: 0 external-fetch events during arrival windows; 0 outside those windows; governor query categories during arrivals {}. All observed non-null process affinities match CPUs 0 and 1: true. Maximum sampled current-database pg_stat_activity rows including the observer: 18.

Global fetch guards are not an operating-system network audit. Outside-window event details remain in the JSON. No provider quota, model runtime or shared compute-governor permit saturation is qualified by this local native workload. Database activity rows may include background backend types; their maximum is not a peak client-connection count. The enforced PostgreSQL connection cap is 40.

## Provenance

RESOURCE_OBSERVATIONS.json records relative paths, byte sizes and SHA-256 hashes for every consumed raw file, exact formulas and interval coverage, per-point process metrics, source revisions, and the full configuration comparison. Original manifests, curves, ledgers and raw samples were not modified.

After derivation, the large spans streams were losslessly gzip-compressed. Input hashes still describe the original uncompressed bytes; [RAW_STREAM_COMPRESSION.json](RAW_STREAM_COMPRESSION.json) records delivered paths, compressed hashes and verified decompressed hashes.
